import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { step_operations } from "../../src/agent/loop.js";
import { run_claim } from "../../src/runtime/run_lifecycle.js";
import { open_database } from "../../src/store/db.js";
import { create_core_fixture_for_tests, reserve_port_for_tests, run_entry_for_tests, wait_for_for_tests } from "../scenarios/core-fixture.js";

const measure_base = process.env.HRAFN_CRASH_FENCE_BASELINE === "1";
const timeout_ms = 180_000;
const role_entry = "src/bootstrap/role-process.ts";

test("Core SIGKILL separates first read, Run takeover and idempotent writes", { timeout: measure_base ? 220_000 : 30_000 }, async t => {
  const app = await create_core_fixture_for_tests(t);
  const model = "isolated-crash-model";
  const text = "Please remember my synthetic discussion preference.";
  const answer = "The discussion preference was saved once.";
  const tool_args = { target: { kind: "create" }, sources: [{ kind: "current_input" }], quote: text, content: text };
  const requests: { response: ServerResponse; body: string }[] = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    requests.push({ response, body: Buffer.concat(chunks).toString() });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  t.after(async () => {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  });
  const tool_port = await reserve_port_for_tests();
  const tool_token = randomUUID();
  // This drill exercises redispatch of a saved non-streaming request. A dispatched
  // stream cannot be replayed after Core dies (covered in session-stream).
  const tool_env = { TOOL_RUNTIME_PORT: String(tool_port), TOOL_RUNTIME_TOKEN: tool_token, HRAFN_SESSION_MESSAGES_STREAM: "false" };
  const original = await app.start(tool_env, role_entry);
  const agent = run_entry_for_tests(role_entry, ["--roles=agent"], { ...tool_env, HRAFN_DB_PATH: app.db,
    HOME: dirname(app.db), TEST_MODEL_KEY: randomUUID(), TEST_MODEL: model,
    TEST_MODEL_URL: `http://127.0.0.1:${address.port}`, TEST_MODEL_TIMEOUT: String(timeout_ms) });
  t.after(async () => { agent.child.kill("SIGKILL"); await agent.finished; });
  const created = await app.api("/v1/sessions", { method: "POST", id: randomUUID(), body: { name: "Crash fence discussion" } });
  assert.equal(created.status, 200);
  const { session_ref } = z.object({ session_ref: z.uuid() }).parse(await created.json());
  const query = `scope=session:${session_ref}`;
  const input_id = "crash-fence-same-key";
  const receipt = z.object({ event_ref: z.uuid(), scope_ref: z.uuid(), seq: z.int() });
  async function send() {
    const response = await app.api(`/v1/messages?${query}`, { method: "POST", id: input_id, body: { text } });
    assert.equal(response.status, 201);
    return receipt.parse(await response.json());
  }
  const first = await send();
  using sql = new DatabaseSync(app.db, { readOnly: true, timeout: 1000 });
  const lease = sql.prepare(`SELECT r.id run_ref,r.claim_generation,r.lease_owner,r.lease_expires_at lease_expires_at_ms
    FROM agent_runs r JOIN inbox_events e ON e.run_id=r.id WHERE e.id=?`);
  const calls = sql.prepare(`SELECT id,status,request_json FROM model_calls WHERE step_id IN
    (SELECT id FROM agent_steps WHERE run_id=?) ORDER BY rowid`);
  const tools = sql.prepare(`SELECT id,model_call_id,claim_generation,idempotency_key,canonical_call_id,status FROM tool_calls
    WHERE input_id=? AND tool_name='record_memory' ORDER BY rowid`);
  const scope = { kind: "session", session_ref, scope_ref: first.scope_ref };
  async function internal(path: string, body: object) {
    return fetch(`http://127.0.0.1:${tool_port}${path}`, { method: "POST", body: JSON.stringify(body),
      headers: { authorization: `Bearer ${tool_token}`, "content-type": "application/json" }, signal: AbortSignal.timeout(4000) });
  }
  async function access(claim: ReturnType<typeof run_claim.parse>) {
    const { scope, run_ref, claim_generation } = claim;
    const response = await internal("/v1/session/access", { scope, run_ref, claim_generation });
    assert.equal(response.status, 200);
    return z.object({ core_instance: z.uuid(), allowed: z.literal(true) }).parse(await response.json()).core_instance;
  }
  function respond(index: number, content: object[], stop_reason: string) {
    requests[index]!.response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
      id: `model_${index}`, type: "message", role: "assistant", model, content, stop_reason, stop_sequence: null,
      usage: { input_tokens: 2, output_tokens: 1 },
    }));
  }
  const memory = (id: string) => ({ type: "tool_use", id, name: "record_memory", input: tool_args });
  await wait_for_for_tests(() => requests.length === 1, 10_000);
  respond(0, [memory("original-memory")], "tool_use");
  await wait_for_for_tests(() => requests.length === 2, 10_000);
  const original_tool = tools.all(first.event_ref)[0]!;
  const inputs = sql.prepare("SELECT id,source_event_id FROM inbox_events WHERE scope_id=? AND kind='user_message' ORDER BY seq");
  const original_inputs = inputs.all(first.scope_ref);
  assert.deepEqual(original_inputs.filter(input => input.source_event_id === input_id).map(input => input.id), [first.event_ref]);
  assert.equal(original_tool.status, "succeeded");
  assert.ok(original_tool.idempotency_key);
  const old_claim = run_claim.parse({ ...lease.get(first.event_ref), scope });
  const model_call_ref = z.uuid().parse(calls.all(old_claim.run_ref)[1]?.id);
  const old_instance = await access(old_claim);
  assert.ok(old_claim.lease_expires_at_ms - Date.now() > 170_000);

  const started = performance.now();
  const elapsed = () => Math.round(performance.now() - started);
  assert.ok(original.child.kill("SIGKILL"));
  assert.equal((await original.finished).signal, "SIGKILL");
  const restarted = app.launch(tool_env, role_entry);
  const ready = wait_for_for_tests(() => restarted.stdout.includes('"kind":"core_ready"'), 10_000).then(elapsed);
  const receipt_path = `/v1/receipts/${input_id}?${query}`;
  let first_read_ms = 0;
  for (;;) {
    const response = await app.api(receipt_path).catch((error: unknown) => {
      if (error instanceof TypeError) return undefined;
      throw error;
    });
    if (response?.ok) {
      assert.deepEqual(receipt.parse(await response.json()), first);
      first_read_ms = elapsed();
      break;
    }
    await response?.body?.cancel();
    assert.ok(elapsed() < 10_000, "restart did not serve the original receipt");
    await delay(20);
  }
  const core_ready_ms = await ready;
  t.diagnostic(JSON.stringify({ baseline: measure_base, core_ready_ms, first_read_ms,
    old_lease_remaining_ms: old_claim.lease_expires_at_ms - Date.now() }));
  const replay_started = performance.now();
  assert.deepEqual(await send(), first);
  const same_key_ingress_replay_ms = Math.round(performance.now() - replay_started);
  const stale = { claim: old_claim, core_instance: old_instance, model_call_ref };
  assert.equal((await internal("/v1/model/invoke", stale)).status, 403);
  const wait_ms = measure_base ? timeout_ms + 10_000 : 10_000;
  await wait_for_for_tests(() => Number(lease.get(first.event_ref)?.claim_generation) > old_claim.claim_generation, wait_ms);
  const claim_takeover_ms = elapsed();
  const new_claim = run_claim.parse({ ...lease.get(first.event_ref), scope });
  assert.equal(new_claim.run_ref, old_claim.run_ref);
  assert.equal(new_claim.claim_generation, old_claim.claim_generation + 1);
  assert.equal(new_claim.lease_owner, old_claim.lease_owner, "the original Agent should survive a Core-only crash");
  assert.equal(Date.now() >= old_claim.lease_expires_at_ms, measure_base);
  await wait_for_for_tests(() => requests.length === 3, 10_000);
  const model_redispatch_ms = elapsed();
  assert.equal(JSON.parse(requests[1]!.body).stream, false);
  assert.equal(requests[2]!.body, requests[1]!.body);
  assert.equal(calls.all(old_claim.run_ref)[1]?.id, model_call_ref);
  const new_instance = await access(new_claim);
  assert.notEqual(new_instance, old_instance);
  assert.equal((await internal("/v1/model/invoke", { ...stale, core_instance: new_instance })).status, 403);
  assert.equal((await internal("/v1/model/invoke", { ...stale, claim: new_claim })).status, 403);
  const stale_tool = { kind: "session_tool", tool_name: "record_memory", args: tool_args,
    host: { scope, run_ref: old_claim.run_ref, claim_generation: old_claim.claim_generation,
      input_ref: first.event_ref, model_call_ref: original_tool.model_call_id, tool_call_ref: original_tool.id } };
  for (const core_instance of [old_instance, new_instance]) {
    assert.equal((await internal("/v1/tools", { ...stale_tool, host: { ...stale_tool.host, core_instance } })).status, 403);
  }
  const db = await open_database(app.db);
  try {
    const late_reply = step_operations.record_model_reply.input.parse({ claim: old_claim, model_call_ref,
      reply: { response_json: "{}", tools: [] } });
    await assert.rejects(db.execute("record_model_reply", late_reply), /Invalid or expired Run claim/);
    await assert.rejects(db.execute("renew_run_claim", { claim: old_claim, lease_ms: timeout_ms }), /Invalid or expired Run claim/);
  } finally { await db.close(); }
  assert.deepEqual(tools.all(first.event_ref), [original_tool]);
  assert.equal(requests.length, 3);
  const tool_replay_started = performance.now();
  respond(2, [memory("replayed-memory")], "tool_use");
  await wait_for_for_tests(() => tools.all(first.event_ref)[1]?.status === "succeeded");
  const same_key_tool_replay_ms = Math.round(performance.now() - tool_replay_started);
  await wait_for_for_tests(() => requests.length === 4, 10_000);
  respond(3, [{ type: "text", text: answer }], "end_turn");
  const result_path = `/v1/results/${input_id}?${query}`;
  const result_schema = z.object({ state: z.string(), text: z.string().optional() });
  let result;
  for (;;) {
    const response = await app.api(result_path);
    assert.equal(response.status, 200);
    result = result_schema.parse(await response.json());
    if (result.state === "reply") break;
    assert.ok(elapsed() < model_redispatch_ms + 10_000, "resumed Run did not produce a reply");
    await delay(20);
  }
  const recovered_write_ms = elapsed();
  assert.equal(result.text, answer);
  assert.deepEqual(await send(), first);
  assert.deepEqual(result_schema.parse(await (await app.api(result_path)).json()), result);
  const [canonical, alias, ...extra] = tools.all(first.event_ref);
  assert.deepEqual(canonical, original_tool);
  assert.deepEqual(extra, []);
  assert.ok(alias);
  assert.deepEqual([alias.canonical_call_id, alias.idempotency_key, alias.status, alias.claim_generation],
    [original_tool.id, null, "succeeded", new_claim.claim_generation]);
  assert.deepEqual(inputs.all(first.scope_ref), original_inputs);
  assert.equal(sql.prepare("SELECT count(*) n FROM jobs WHERE run_id=? AND kind='session_driver'").get(old_claim.run_ref)?.n, 1);
  assert.equal(sql.prepare("SELECT count(*) n FROM context_records WHERE session_id=? AND kind='memory'").get(session_ref)?.n, 1);
  assert.equal(sql.prepare("SELECT count(*) n FROM order_attempts").get()?.n, 0);
  assert.equal(requests.length, 4);
  t.diagnostic(JSON.stringify({ claim_takeover_ms, model_redispatch_ms, recovered_write_ms, same_key_ingress_replay_ms,
    same_key_tool_replay_ms, claim_generations: [old_claim.claim_generation, new_claim.claim_generation],
    stale_model_tool_and_sql_denied: true, user_inputs: 1, session_drivers: 1, canonical_memory_effects: 1,
    tool_aliases: 1, order_attempts: 0, provider_requests: requests.length }));
});

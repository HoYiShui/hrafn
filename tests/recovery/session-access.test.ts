import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { z } from "zod";
import type { ToolBatch } from "../../src/agent/loop.js";
import { parse_session_reply } from "../../src/contracts/conversation.js";
import type { RunClaim } from "../../src/runtime/run_lifecycle.js";
import { run_transaction } from "../../src/store/db-connection.js";
import { database_operations } from "../../src/store/db-operations.js";
import { session_operations } from "../../src/tool_runtime/session.js";
import { create_core_fixture_for_tests, reserve_port_for_tests, run_entry_for_tests, wait_for_for_tests } from "../scenarios/core-fixture.js";
import { chat_id, create_telegram_fixture_for_tests, topic_id } from "../scenarios/telegram-fixture.js";

const source = "telegram:123";
const target = { channel: "telegram", chat_id: String(chat_id), topic: { kind: "topic", topic_id: String(topic_id) } };
const first = "42";
const second = "43";
const private_text = "second sender private text";
const read = { type: "tool_use", id: "read", name: "build_session_context", input: {} };
const disposition = { type: "tool_use", id: "finish", name: "record_input_processing", input: {
  kind: "done", basis: "original answer", outcome: { kind: "reply", reply: { content: "obsolete answer" } } } };

function setup_for_tests(t: TestContext, path?: string) {
  const db = new DatabaseSync(path ?? ":memory:", { timeout: 1000 });
  t.after(() => db.close());
  if (!path) db.exec(readFileSync(new URL("../../src/store/schema.sql", import.meta.url), "utf8"));
  const operations = { ...database_operations, ...session_operations };
  function execute<R>(operation: { mode: "read" | "write"; run(db: DatabaseSync, args: unknown): R }, args: unknown) {
    return run_transaction(db, operation.mode, 1, undefined, () => operation.run(db, args));
  }
  function command(operation: object, user_id?: string, request_id: string = randomUUID()) {
    const origin = user_id ? { channel: "telegram", source, user_id, target, raw: "synthetic" } : { channel: "http" };
    const receipt = execute(operations.record_session_command, { operation, origin, request_id, now: Date.now() });
    assert.equal(receipt.kind, "receipt");
    return z.looseObject({ state: z.string(), session_ref: z.uuid() }).parse(JSON.parse(receipt.json).result);
  }
  const { session_ref } = command({ kind: "create", args: { name: "Recovery" } }, first);
  const scope_ref = z.uuid().parse(db.prepare("SELECT id FROM conversation_scopes WHERE session_id=?").get(session_ref)?.id);
  const post = (body: unknown, user?: string, request_id?: string) => command({ kind: "command", session_ref, command: body }, user, request_id);
  const approve = post({ kind: "account_bind", account_ref: "demo-empty" }).approve;
  function send(id: string, text: string) {
    const result = execute(operations.record_inbound_event, { received_at: Date.now(),
      authorization: { scope_ref, source, principal: { kind: "user", id } },
      event: { kind: "user_message", source_event_id: randomUUID(), payload_json: JSON.stringify({ target, text }) } });
    assert.equal(result.kind, "accepted");
    return result.event_ref;
  }
  const claim_work = () => execute(operations.claim_scope_work, { scope_ref, lease_owner: randomUUID(), lease_ms: 60000 });
  function claim() {
    const work = claim_work();
    assert.ok(work);
    return work;
  }
  const channels = (users: string[], core_instance: string = randomUUID()) => ({ core_instance, api_enabled: true,
    telegram: { source, chats: [target.chat_id], users } });
  const core = channels([first, second]);
  const work = ({ scope, run_ref, claim_generation }: RunClaim) => ({ scope, run_ref, claim_generation });
  function access(claim: RunClaim, server = core) {
    return execute(operations.get_session_access, { ...server, work: work(claim) });
  }
  function interrupt_access(claim: RunClaim) {
    const { mode, run } = operations.get_session_access;
    run_transaction(db, mode, 1, undefined, () => {
      const grant = run(db, { ...channels([]), work: work(claim) });
      assert.equal(grant.allowed, false);
      assert.equal(db.prepare("SELECT status FROM tool_calls").get()?.status, "failed");
      throw new Error("synthetic interruption");
    });
  }
  function prepare(claim: RunClaim, grant = access(claim)) {
    return execute(operations.prepare_run_step, { claim, model: { provider: "anthropic", model: "synthetic", access: grant } });
  }
  function reply(claim: RunClaim, content: object[]) {
    const step = prepare(claim);
    assert.equal(step.kind, "model");
    const response_json = JSON.stringify({ model: "synthetic", role: "assistant", type: "message", id: randomUUID(),
      usage: { input_tokens: 5, output_tokens: 8 }, stop_reason: "tool_use", content });
    const batch = execute(operations.record_model_reply, { claim, model_call_ref: step.model_call_ref,
      reply: { response_json, tools: parse_session_reply(response_json).tools } });
    assert.ok(batch);
    return batch;
  }
  function register(claim: RunClaim, batch: ToolBatch, index: number, server = core) {
    const call = batch.tools[index];
    assert.ok(call);
    const request = { kind: "session_tool", tool_name: call.tool_name, args: JSON.parse(call.args_json),
      host: { ...work(claim), core_instance: server.core_instance, input_ref: batch.input.active_input_ref,
        tool_call_ref: call.tool_call_ref, model_call_ref: batch.model_call_ref } };
    execute(operations.register_session_tool, { ...server, request });
    return request;
  }
  const commit = (request: object, server = core) => execute(operations.commit_session_tool, { ...server, request });
  const complete = (claim: RunClaim, batch: ToolBatch) => execute(operations.record_step_completion, { claim, model_call_ref: batch.model_call_ref });
  const result = (event_ref: string) => execute(operations.get_client_result, { event_ref, scope_ref });
  const withdraw = (input_ref: string, user: string) => post({ kind: "withdraw_text", input_ref }, user);
  function assert_stopped() {
    assert.deepEqual(execute(operations.scan_ready_scopes, undefined), []);
    assert.equal(claim_work(), null);
    assert.equal(db.prepare("SELECT count(*) n FROM agent_runs WHERE status='running'").get()?.n, 0);
    assert.equal(db.prepare("SELECT count(*) n FROM outbox_messages WHERE json_extract(content_json,'$.text')='obsolete answer'").get()?.n, 0);
    for (const table of ["account_bindings", "order_attempts", "orders"]) {
      assert.equal(db.prepare(`SELECT count(*) n FROM ${table}`).get()?.n, 0);
    }
  }
  return { db, claim, channels, access, interrupt_access, prepare, reply, register, commit, complete, send, result, withdraw,
    post, approve, assert_stopped };
}

for (const follower of [false, true]) {
  test(`Session revocation after registration leaves explicit recovery for ${follower ? "both senders" : "the sender"}`, t => {
    const app = setup_for_tests(t);
    const a = app.send(first, "first input");
    const b = follower && app.send(second, private_text);
    const old = app.claim();
    const batch = app.reply(old, [disposition]);
    const request = app.register(old, batch, 0);
    const saved = app.db.prepare("SELECT id,request_json,response_json,input_checkpoint_id,status FROM model_calls").get();
    const binding = app.db.prepare("SELECT id,run_id,incorporated_checkpoint_id FROM inbox_events WHERE run_id IS NOT NULL ORDER BY seq");
    const original = binding.all();
    const restarted = app.channels([second]);
    assert.throws(() => app.commit(request, restarted), /Expired core instance/);
    app.db.prepare("UPDATE agent_runs SET lease_expires_at=? WHERE id=?").run(Date.now(), old.run_ref);
    const claim = app.claim();
    assert.equal(claim.run_ref, old.run_ref);
    assert.throws(() => app.access(old, restarted), /Invalid or expired Run claim/);
    assert.throws(() => app.commit(request), /Invalid or expired Run claim/);
    const grant = app.access(claim, restarted);
    assert.equal(grant.allowed, false);
    assert.deepEqual(grant.receipts, []);
    app.prepare(claim, grant);
    const call = app.db.prepare("SELECT status,input_id FROM tool_calls WHERE id=?").get(request.host.tool_call_ref);
    assert.equal(call?.status, "failed");
    assert.equal(call.input_id, a);
    assert.equal(saved?.status, "succeeded");
    assert.deepEqual(app.db.prepare("SELECT id,request_json,response_json,input_checkpoint_id,status FROM model_calls").get(), saved);
    assert.deepEqual(binding.all(), original);
    const failure = app.result(a);
    assert.equal(failure?.state, "failed");
    assert.match(String(failure.notice), /\/withdraw /);
    app.assert_stopped();
    assert.equal(app.post(app.approve, undefined, "before").reason, "pending_text");
    assert.equal(app.withdraw(a, second).reason, "not_withdrawable");
    assert.equal(app.withdraw(a, first).state, "withdrawn");
    if (b) {
      assert.equal(app.post(app.approve).reason, "pending_text");
      const other = app.result(b);
      assert.equal(other?.state, "failed");
      assert.match(String(other.notice), /\/withdraw /);
      assert.equal(app.withdraw(b, second).state, "withdrawn");
    }
    assert.equal(app.post(app.approve, undefined, "before").reason, "pending_text");
    app.assert_stopped();
  });
}

test("Session recovery keeps an ordinary input_not_eligible receipt distinct from a revoked registration", t => {
  const app = setup_for_tests(t);
  const a = app.send(first, "ineligible disposition");
  const claim = app.claim();
  const batch = app.reply(claim, [disposition]);
  const request = app.register(claim, batch, 0);
  const rejection = { kind: "rejected", reason: "input_not_eligible" };
  app.db.prepare("UPDATE tool_calls SET status='failed',error_json=?,finished_at=created_at WHERE id=?")
    .run(JSON.stringify(rejection), request.host.tool_call_ref);
  const grant = app.access(claim, app.channels([first]));
  assert.equal(grant.allowed, true);
  assert.deepEqual(grant.receipts.map(receipt => receipt.outcome), [rejection]);
  assert.equal(app.prepare(claim, grant).kind, "tools");
  assert.equal(app.complete(claim, batch), "completed");
  const next = app.prepare(claim);
  assert.equal(next.kind, "model");
  assert.equal(next.input.active_input_ref, a);
  assert.equal(app.result(a)?.state, "pending");
});

for (const alias of [false, true]) {
  test(`Session remembers a revoked ${alias ? "alias" : "registration"} across lost denial and renewed access`, t => {
    const app = setup_for_tests(t);
    const a = app.send(first, "preserve evidence");
    const old = app.claim();
    const unknown = { kind: "unknown", reason: "unavailable" };
    const evidence = { type: "tool_use", name: "record_evidence", id: "original", input: { kind: "evidence", content: {
      claim: "unverified report", sources: [{ kind: "current_input" }], event_time: unknown, published_time: unknown,
      acquired_time: unknown, market: { kind: "not_applicable", reason: "no quote" },
      verification: { kind: "unverified", limitations: "single report" }, assessments: [], dependents: [],
    } } };
    const batch = app.reply(old, [evidence, alias ? { ...evidence, id: "alias" } : read, disposition]);
    assert.equal(app.commit(app.register(old, batch, 0)).outcome.kind, "accepted");
    const original = app.db.prepare("SELECT * FROM tool_calls").get();
    const registered = app.register(old, batch, 1);
    const denied = app.channels([]);
    const grant = app.access(old, denied);
    assert.equal(grant.allowed, false);
    assert.deepEqual(grant.receipts, []);
    assert.deepEqual(app.access(old, denied), grant);
    assert.throws(() => app.commit(registered), /Revoked Session tool batch/);
    assert.throws(() => app.register(old, batch, 2), /Revoked Session tool batch/);
    app.db.prepare("UPDATE agent_runs SET lease_expires_at=? WHERE id=?").run(Date.now(), old.run_ref);
    const claim = app.claim();
    const restored = app.channels([first]);
    const retry = app.access(claim, restored);
    assert.equal(retry.allowed, false);
    assert.deepEqual(retry.receipts, []);
    assert.equal(app.prepare(claim, retry).kind, "blocked");
    assert.throws(() => app.commit(registered));
    assert.deepEqual(app.db.prepare("SELECT * FROM tool_calls WHERE id=?").get(original?.id ?? null), original);
    assert.equal(app.db.prepare("SELECT status FROM tool_calls WHERE id=?").get(registered.host.tool_call_ref)?.status,
      alias ? "succeeded" : "failed");
    assert.equal(app.db.prepare("SELECT count(*) n FROM context_records WHERE kind='evidence'").get()?.n, 1);
    assert.equal(app.withdraw(a, first).reason, "not_withdrawable");
    const done = app.post({ kind: "finish_text", input_ref: a }, first);
    assert.equal(done.state, "finished");
    assert.deepEqual(done.retained_refs, [app.db.prepare("SELECT id FROM context_records WHERE kind='evidence'").get()?.id]);
    app.assert_stopped();
  });
}

test("Restarted core rejects a saved disposition and agent sends only fresh text to the model", async t => {
  const tg = await create_telegram_fixture_for_tests(t, 123);
  const fixture = await create_core_fixture_for_tests(t);
  const tools = { TOOL_RUNTIME_PORT: String(await reserve_port_for_tests()), TOOL_RUNTIME_TOKEN: randomUUID() };
  const first_core = await fixture.start({ ...tools, ...tg.env });
  const app = setup_for_tests(t, fixture.db);
  const a = app.send(first, "original request");
  const b = app.send(second, private_text);
  const claim = app.claim();
  const batch = app.reply(claim, [{ type: "text", text: private_text }, disposition]);
  const post = (path: string, body: object) => fetch(`http://127.0.0.1:${tools.TOOL_RUNTIME_PORT}/v1/${path}`, {
    method: "POST", headers: { authorization: `Bearer ${tools.TOOL_RUNTIME_TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify(body), signal: AbortSignal.timeout(4000),
  });
  const { scope, run_ref, claim_generation } = claim;
  const response = await post("session/access", { scope, run_ref, claim_generation });
  const { core_instance } = z.object({ allowed: z.literal(true), core_instance: z.uuid() }).parse(await response.json());
  const request = app.register(claim, batch, 0, app.channels([first, second], core_instance));
  first_core.child.kill("SIGKILL");
  assert.equal((await first_core.finished).signal, "SIGKILL");
  await fixture.start({ ...tools, ...tg.env, TELEGRAM_ALLOWED_USER_IDS: first });
  const denied = await post("tools", request);
  assert.equal(denied.status, 403);
  await denied.body?.cancel();
  app.db.prepare("UPDATE agent_runs SET lease_expires_at=? WHERE id=?").run(Date.now(), run_ref);
  const fresh = app.send(first, "fresh message");
  const requests: string[] = [];
  const model = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push(Buffer.concat(chunks).toString());
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ model: "synthetic", role: "assistant", type: "message", id: randomUUID(),
      usage: { input_tokens: 5, output_tokens: 8 }, stop_reason: "end_turn", content: [{ type: "text", text: "fresh answer" }] }));
  });
  model.listen(0, "127.0.0.1");
  await once(model, "listening");
  const address = model.address();
  assert.ok(address && typeof address !== "string");
  const agent = run_entry_for_tests("src/bootstrap/main.ts", ["--roles=agent"], { ...tools, HRAFN_DB_PATH: fixture.db,
    ANTHROPIC_API_KEY: randomUUID(), LLM_MODEL: "synthetic", ANTHROPIC_BASE_URL: `http://127.0.0.1:${address.port}` });
  try {
    await wait_for_for_tests(() => [...tg.messages.values()].some(message => message.text === "fresh answer"), 8000);
    assert.equal(app.result(a)?.state, "failed");
    assert.equal(app.result(b)?.state, "failed");
    assert.equal(app.result(fresh)?.state, "reply");
    assert.equal(requests.length, 1);
    assert.match(String(requests[0]), /fresh message/);
    assert.doesNotMatch(String(requests[0]), /original request|second sender private text|obsolete answer/);
    assert.ok(!tg.calls.some(call => String(call.args.text).includes("obsolete answer")));
    assert.equal(app.post(app.approve).reason, "pending_text");
  } finally {
    agent.child.kill("SIGTERM");
    await agent.finished;
    model.close();
    model.closeAllConnections();
  }
});

test("Session completion after a lost denial cannot resume the rejected conversation", t => {
  const app = setup_for_tests(t);
  const a = app.send(first, "original question");
  const old = app.claim();
  const batch = app.reply(old, [read]);
  app.register(old, batch, 0);
  assert.equal(app.access(old, app.channels([])).allowed, false);
  app.complete(old, batch);
  assert.equal(app.result(a)?.state, "failed");
  app.assert_stopped();
  assert.equal(app.withdraw(a, first).state, "withdrawn");
});

test("Session revocation and the local registration roll back together on interruption", t => {
  const app = setup_for_tests(t);
  app.send(first, "rollback");
  const claim = app.claim();
  const batch = app.reply(claim, [read]);
  app.register(claim, batch, 0);
  assert.throws(() => app.interrupt_access(claim), /synthetic interruption/);
  assert.equal(app.db.prepare("SELECT status FROM tool_calls").get()?.status, "running");
  assert.equal(app.db.prepare("SELECT error_json FROM agent_runs").get()?.error_json, null);
  assert.equal(app.access(claim).allowed, true);
  const grant = app.access(claim, app.channels([]));
  assert.equal(grant.allowed, false);
  assert.equal(app.prepare(claim, grant).kind, "blocked");
  app.assert_stopped();
});

test("Session recovery never treats an unknown outcome as an aborted registration", t => {
  const app = setup_for_tests(t);
  const a = app.send(first, "unknown outcome");
  const claim = app.claim();
  const batch = app.reply(claim, [read]);
  const request = app.register(claim, batch, 0);
  app.db.prepare("UPDATE tool_calls SET status='response_lost',finished_at=created_at WHERE id=?").run(request.host.tool_call_ref);
  const before = app.db.prepare("SELECT * FROM tool_calls").get();
  assert.equal(app.prepare(claim, app.access(claim, app.channels([]))).kind, "blocked");
  assert.deepEqual(app.db.prepare("SELECT * FROM tool_calls").get(), before);
  assert.equal(app.withdraw(a, first).reason, "not_withdrawable");
  assert.equal(app.post(app.approve).reason, "pending_text");
  app.assert_stopped();
});

test("Session access rechecks the whole saved request before recovering a pending disposition", t => {
  const app = setup_for_tests(t);
  const a = app.send(first, "first input");
  const b = app.send(second, private_text);
  const claim = app.claim();
  const batch = app.reply(claim, [read, disposition]);
  assert.equal(app.commit(app.register(claim, batch, 0)).outcome.kind, "accepted");
  const grant = app.access(claim, app.channels([first]));
  assert.equal(grant.allowed, false);
  assert.deepEqual(grant.receipts, []);
  app.prepare(claim, grant);
  assert.deepEqual(app.db.prepare("SELECT status FROM tool_calls").all().map(row => row.status), ["succeeded"]);
  assert.equal(app.withdraw(a, first).state, "withdrawn");
  assert.equal(app.withdraw(b, second).state, "withdrawn");
  app.assert_stopped();
});

test("Session revocation of a visible sender after a read never resends the prior conversation", t => {
  const app = setup_for_tests(t);
  const a = app.send(first, "read context");
  const b = app.send(second, private_text);
  const claim = app.claim();
  const batch = app.reply(claim, [{ type: "text", text: private_text }, read]);
  assert.deepEqual(batch.input.visible_input_refs, [a, b]);
  assert.equal(app.commit(app.register(claim, batch, 0)).outcome.kind, "accepted");
  assert.equal(app.complete(claim, batch), "completed");
  const checkpoints = app.db.prepare("SELECT * FROM checkpoints ORDER BY sequence").all();
  const result = app.db.prepare("SELECT * FROM tool_calls").get();
  const next = app.prepare(claim, app.access(claim, app.channels([first])));
  assert.equal(next.kind, "blocked");
  assert.equal(app.result(a)?.state, "failed");
  assert.equal(app.result(b)?.state, "failed");
  assert.deepEqual(app.db.prepare("SELECT * FROM checkpoints ORDER BY sequence").all().slice(0, checkpoints.length), checkpoints);
  assert.deepEqual(app.db.prepare("SELECT * FROM tool_calls").get(), result);
  assert.equal(app.db.prepare("SELECT count(*) n FROM model_calls").get()?.n, 1);
  app.assert_stopped();
  assert.equal(app.withdraw(a, first).state, "withdrawn");
  assert.equal(app.post(app.approve).reason, "pending_text");
  assert.equal(app.withdraw(b, second).state, "withdrawn");
  app.assert_stopped();
});

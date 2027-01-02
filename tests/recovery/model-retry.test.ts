import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { api_principal } from "../../src/adapters/http/protocol.js";
import { append_checkpoint } from "../../src/agent/loop.js";
import { list_session_progress_events } from "../../src/runtime/session-progress-events.js";
import { steer_session_input } from "../../src/runtime/session-steering.js";
import { start_core_instance } from "../../src/bootstrap/core-lock.js";
import { route_model_invocation } from "../../src/bootstrap/model-invoker.js";
import { get_model_retry, get_turn_retry_delay_ms, has_pending_model_retry, record_model_retry } from "../../src/bootstrap/model-retry.js";
import { open_private_json } from "../../src/config/private-json.js";
import { parse_session_reply } from "../../src/contracts/conversation.js";
import { SessionPreviews } from "../../src/runtime/session-preview.js";
import { SessionGenerations } from "../../src/runtime/session-stop.js";
import { database_operations } from "../../src/store/db-operations.js";
import { bind_run_model } from "../../src/store/model-config.js";
import { read_schema_sql } from "../../src/store/schema-catalog.js";
import { session_operations } from "../../src/tool_runtime/session.js";

function setup_for_tests(t: TestContext, queue_second = false) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "model-retry-")));
  const db = new DatabaseSync(join(dir, "test.db"));
  const shutdown = new AbortController();
  t.after(() => { shutdown.abort(); db.close(); rmSync(dir, { recursive: true }); });
  db.exec(read_schema_sql());
  const instance = start_core_instance(db.location()!, shutdown.signal);
  const channels = { core_instance: instance.id, api_enabled: true, telegram: null };
  const op = { ...database_operations, ...session_operations };
  const created = op.record_session_command.run(db, { operation: { kind: "create", args: { name: "Retry" } },
    origin: { channel: "http" }, request_id: randomUUID(), now: Date.now(), simulate: false });
  assert.equal(created.kind, "receipt");
  const { session_ref } = JSON.parse(created.json).result;
  const scope_ref = db.prepare("SELECT id FROM conversation_scopes WHERE session_id=?").get(session_ref)?.id;
  const request_id = randomUUID();
  const input = op.record_inbound_event.run(db, { received_at: Date.now(), authorization: { scope_ref, source: "http", principal: api_principal },
    event: { kind: "user_message", source_event_id: request_id, payload_json: JSON.stringify({ text: "hello" }) } });
  assert.equal(input.kind, "accepted");
  const { event_ref } = input;
  function enqueue_input() {
    const next = op.record_inbound_event.run(db, { received_at: Date.now(),
      authorization: { scope_ref, source: "http", principal: api_principal },
      event: { kind: "user_message", source_event_id: randomUUID(), payload_json: JSON.stringify({ text: "next", ...(!queue_second && { steer_event_ref: event_ref }) }) } });
    assert.equal(next.kind, "accepted");
    return next.event_ref;
  }
  const queued = queue_second ? enqueue_input() : undefined;
  const claim_work = () => op.claim_scope_work.run(db, { scope_ref, lease_owner: randomUUID(), lease_ms: 300_000 })!;
  const claim = claim_work();
  const provider = { protocol: "messages" as const, base_url: "http://127.0.0.1:8080/", credential_ref: randomUUID(), timeout_ms: 5000 };
  const model = "synthetic";
  open_private_json(dir, "provider").create("local", { ...provider, name: "local", api_key: randomUUID(), enabled: true,
    version: 1, models: [{ model, max_tokens: 1024 }] });
  bind_run_model(db, claim.run_ref, false, () => ({ kind: "reference", selection: { ...provider, model, max_tokens: 1024 } }));
  const { scope, run_ref, claim_generation } = claim;
  const work = { scope, run_ref, claim_generation };
  function prepare(current = claim) {
    const access = op.get_session_access.run(db, { ...channels, work: { ...work, claim_generation: current.claim_generation } });
    const step = op.prepare_run_step.run(db, { claim: current, model: { provider: "anthropic", model, access, max_tokens: 1024 } });
    assert.ok(step.kind === "model" || step.kind === "resume_model");
    return step;
  }
  const step = prepare();
  const previews = new SessionPreviews();
  const generations = new SessionGenerations();
  const requests: string[] = [];
  const attempts: string[] = [];
  let response = () => new Response(null, { status: 503 });
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(url, provider.base_url + "v1/messages");
    requests.push(String(init.body));
    return response();
  });
  const start = previews.start.bind(previews);
  t.mock.method(previews, "start", (...args: Parameters<typeof start>) => {
    const current = start(...args);
    current.publish("draft");
    attempts.push(previews.get(event_ref)!.preview.attempt);
    return current;
  });
  async function invoke(current = claim, on_chunk?: Parameters<typeof route_model_invocation>[9]) {
    const body = { claim: current, core_instance: instance.id, model_call_ref: step.model_call_ref };
    return (await route_model_invocation(db, dir, { method: "POST", pathname: "/v1/model/invoke", has_query: false,
      search_params: new URLSearchParams(), signal: shutdown.signal, get_header: () => undefined,
      read_json: async () => body, read_json_text: async () => JSON.stringify(body) }, instance, true, generations, undefined, previews,
    undefined, on_chunk)).body;
  }
  function complete_tool(current: typeof step, text = false, steer_to?: string) {
    const response_json = JSON.stringify({ model, role: "assistant", type: "message", id: randomUUID(),
      usage: { input_tokens: 5, output_tokens: 8 }, stop_reason: text ? "end_turn" : "tool_use",
      content: text ? [{ type: "text", text: "Answer" }] : [{ type: "tool_use", id: randomUUID(), name: "list_watches", input: {} }] });
    if (steer_to) steer_session_input(db, claim.run_ref, event_ref, steer_to, Date.now());
    const batch = op.record_model_reply.run(db, { claim, model_call_ref: current.model_call_ref,
      reply: { response_json, tools: parse_session_reply(response_json).tools } });
    assert.ok(batch);
    const tool = batch.tools[0]!;
    if (steer_to) {
      assert.equal(tool.status, "skipped");
    } else {
      const request = { kind: "session_tool", tool_name: tool.tool_name, args: JSON.parse(tool.args_json), host: { ...work,
        core_instance: instance.id, input_ref: event_ref, tool_call_ref: tool.tool_call_ref, model_call_ref: current.model_call_ref } };
      op.register_session_tool.run(db, { ...channels, request });
      op.commit_session_tool.run(db, { ...channels, request });
    }
    assert.equal(op.record_step_completion.run(db, { claim, model_call_ref: current.model_call_ref }), "completed");
  }
  return { db, op, event_ref, queued, enqueue_input, claim_work, claim, prepare, step, requests, attempts, invoke, complete_tool,
    respond(next: typeof response) { response = next; },
    stop: () => op.stop_session_input_if_current.run(db, { session_ref, request_id, event_ref: event_ref }) };
}

test("Core retries the original request twice, rechecks the deadline and claim after takeover, then fences Stop", async t => {
  const f = setup_for_tests(t);
  const { db, step, claim, requests, attempts } = f;
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  for (let i = 1; i <= 2; i++) {
    assert.deepEqual(await f.invoke(), { kind: "retry", retry_at_ms: now });
    assert.equal(get_model_retry(db, claim.run_ref, step.step_ref)?.attempt, i);
  }
  f.respond(() => new Response(null, { status: 429, headers: { "retry-after": "4" } }));
  const wait = { kind: "retry", retry_at_ms: now + 4000 };
  assert.deepEqual(await f.invoke(), wait);
  assert.equal(get_model_retry(db, claim.run_ref, step.step_ref)?.total_failures, 1);
  assert.equal(f.op.release_agent_run_claims.run(db, { lease_owner: claim.lease_owner }), 1);
  const next = f.claim_work();
  assert.equal(next.run_ref, claim.run_ref);
  assert.ok(next.claim_generation > claim.claim_generation);
  await assert.rejects(f.invoke());
  assert.deepEqual(f.prepare(next), { ...step, kind: "resume_model" });
  assert.deepEqual(list_session_progress_events(db, claim.run_ref, f.event_ref, [], {}).map(event => event.reason),
    ["request", "request", "turn"]);
  assert.deepEqual(await f.invoke(next), wait);
  assert.equal(requests.length, 3);
  now += 4000;
  assert.deepEqual(await f.invoke(next), { kind: "retry", retry_at_ms: now + 4000 });
  assert.equal(f.stop(), "stopped");
  now += 4000;
  await assert.rejects(f.invoke(next));
  assert.equal(requests.length, 4);
  assert.equal(new Set(requests).size, 1);
  assert.equal(new Set(attempts).size, 4);
  assert.equal(db.prepare("SELECT count(*) n FROM model_calls").get()?.n, 1);
});

test("empty streams wait 500 ms and stop after the third, independent of Turn failures", async t => {
  const f = setup_for_tests(t);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  f.respond(() => new Response(""));
  for (let i = 1; i <= 2; i++) {
    const wait = { kind: "retry", retry_at_ms: now + 500 };
    assert.deepEqual(await f.invoke(), wait);
    now += 499;
    assert.deepEqual(await f.invoke(), wait);
    assert.equal(f.requests.length, i);
    now++;
  }
  assert.deepEqual(await f.invoke(), { kind: "response_lost" });
  const state = get_model_retry(f.db, f.claim.run_ref, f.step.step_ref);
  assert.equal(state?.empty_streams, 3);
  assert.equal(state?.total_failures, 0);
  assert.equal(has_pending_model_retry(f.db, f.claim.run_ref, f.step.step_ref), false);
  await f.invoke();
  assert.equal(f.requests.length, 3);
});

test("Core forwards real tool deltas without preview text, pings or provider content", async t => {
  const f = setup_for_tests(t);
  const stream = [
    { type: "message_start", message: { type: "message", role: "assistant", model: "synthetic", id: randomUUID(),
      content: [], usage: { input_tokens: 5, output_tokens: 0 } } },
    { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: randomUUID(), name: "list_watches", input: {} } },
    { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{" } },
    { type: "ping" },
    { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "}" } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 8 } },
    { type: "message_stop" },
  ].map(event => `data: ${JSON.stringify(event)}\n\n`).join("");
  f.respond(() => new Response(stream, { headers: { "content-type": "text/event-stream" } }));
  const chunks: unknown[] = [];
  const result = await f.invoke(f.claim, event => chunks.push(event));
  assert.equal(result.kind, "reply");
  const binding = { claim: f.claim, model_call_ref: f.step.model_call_ref, input_ref: f.event_ref };
  assert.deepEqual(chunks, [binding, binding]);
});

test("permanent errors never schedule another attempt", async t => {
  const f = setup_for_tests(t);
  f.respond(() => new Response(null, { status: 401 }));
  assert.deepEqual(await f.invoke(), { kind: "failed" });
  assert.equal(get_model_retry(f.db, f.claim.run_ref, f.step.step_ref), undefined);
});

test("steering during a provider failure prevents both scheduling and replay", async t => {
  const f = setup_for_tests(t);
  f.respond(() => {
    steer_session_input(f.db, f.claim.run_ref, f.event_ref, f.enqueue_input(), Date.now());
    return new Response(null, { status: 503 });
  });
  assert.deepEqual(await f.invoke(), { kind: "stopped" });
  assert.equal(get_model_retry(f.db, f.claim.run_ref, f.step.step_ref), undefined);
  assert.deepEqual(await f.invoke(), { kind: "stopped" });
  assert.equal(f.requests.length, 1);
});

for (const result of ["synthetic text", "skipped tool"]) {
  test(`auto continuation and ${result} preserve failures until explicit Turn recovery`, t => {
    const text = result === "synthetic text";
    const { db, claim, step, complete_tool, queued, enqueue_input, prepare } = setup_for_tests(t, text);
    const fail = (current = step) => record_model_retry(db, claim, current.step_ref, current.model_call_ref, "transient");
    fail();
    fail();
    assert.equal(fail().consecutive_failures, 1);
    const next = queued ?? enqueue_input();
    complete_tool(step, text, text ? undefined : next);
    append_checkpoint(db, claim.run_ref, step.step_ref, { version: 1, kind: "auto_continue" }, Date.now());
    const current = prepare();
    assert.equal(current.input.active_input_ref, next);
    assert.equal(fail(current).consecutive_failures, 1);
    append_checkpoint(db, claim.run_ref, current.step_ref, { version: 1, kind: "turn_recovered" }, Date.now());
    assert.equal(get_model_retry(db, claim.run_ref, current.step_ref), undefined);
    const fresh = fail(current);
    assert.equal(fresh.total_failures, 0);
    assert.equal(fresh.consecutive_failures, 0);
    assert.equal(fresh.attempt, 1);
  });
}

for (const limit of [6, 24]) {
  test(`Turn stops at ${limit} failures across persisted tool steps`, t => {
    const f = setup_for_tests(t);
    let step = f.step;
    const now = Date.now();
    t.mock.method(Date, "now", () => now);
    for (let i = 1; i <= limit; i++) {
      const fail = () => record_model_retry(f.db, f.claim, step.step_ref, step.model_call_ref, "transient");
      assert.equal(fail().layer, "request");
      assert.equal(fail().layer, "request");
      const state = fail();
      const streak = limit === 6 ? i : (i - 1) % 5 + 1;
      assert.equal(state.layer, "turn");
      assert.equal(state.consecutive_failures, streak);
      assert.equal(state.total_failures, i);
      assert.equal(state.retry_at_ms, i === limit ? null : now + 1000 * 2 ** (streak - 1));
      if (limit === 24 && i % 5 === 0) {
        f.complete_tool(step);
        step = f.prepare();
      }
    }
    const exhausted = record_model_retry(f.db, f.claim, step.step_ref, step.model_call_ref, "transient");
    assert.equal(exhausted.retry_at_ms, null);
    assert.equal(exhausted.total_failures, limit);
    assert.equal(get_turn_retry_delay_ms(6), 30_000);
    assert.equal(get_turn_retry_delay_ms(3, 500), 4000);
    assert.equal(get_turn_retry_delay_ms(3, 8000), 8000);
    assert.equal(get_turn_retry_delay_ms(3, 90_000), 30_000);
  });
}

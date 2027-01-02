import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { ServerResponse } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { z } from "zod";
import { create_core_fixture_for_tests, reserve_port_for_tests, start_agent_for_tests, wait_for_for_tests } from "../scenarios/core-fixture.js";
import { start_http_fixture_for_tests } from "../scenarios/http-fixture.js";

const model = "synthetic-session-queue";
const input = z.object({ input_ref: z.uuid(), active: z.boolean(), text: z.string() });
const request = z.object({ messages: z.tuple([z.object({ content: z.string() })]).rest(z.unknown()) });
const inbox_ref = z.object({ event_ref: z.uuid(), scope_ref: z.uuid() });
const response_fields = z.looseObject({});

function answer_for_tests(res: ServerResponse, reply: string | { name: string; input: object }, truncated = false) {
  const block = typeof reply === "string" ? { type: "text", text: reply } : { type: "tool_use", id: randomUUID(), ...reply };
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify({ model, role: "assistant", type: "message", id: randomUUID(),
    stop_reason: truncated ? "max_tokens" : block.type === "text" ? "end_turn" : "tool_use",
    usage: { input_tokens: 42, output_tokens: 12 }, content: [block] }));
}

// Each pair spends two continuations. A real read separates pairs and clears the partial answer.
const warmup = Array.from({ length: 5 }, () => ["promise", "length", "read"]).flat().slice(0, -1);
const exhausted_at = warmup.length + 100;
function advance_turn_for_tests(res: ServerResponse, index: number, save_evidence = false) {
  if (warmup[index] === "promise") return answer_for_tests(res, "我来核对提醒。");
  if (warmup[index] === "length") return answer_for_tests(res, "当前提醒的", true);
  if (save_evidence && index === exhausted_at - 1) {
    const unknown = { kind: "unknown", reason: "未提供" };
    return answer_for_tests(res, { name: "record_evidence", input: { kind: "evidence", content: {
      claim: "确认前需要核对", sources: [{ kind: "current_input" }], event_time: unknown, published_time: unknown,
      acquired_time: unknown, market: { kind: "not_applicable", reason: "无报价" },
      verification: { kind: "unverified", limitations: "只有当前陈述" }, assessments: [], dependents: [],
    } } });
  }
  answer_for_tests(res, { name: "tool_search", input: { query: "queue-budget" } });
}

async function setup_queue_for_tests(t: TestContext, on_request: (res: ServerResponse, index: number) => void) {
  const app = await create_core_fixture_for_tests(t);
  const requests: unknown[] = [];
  const port = await start_http_fixture_for_tests(t, (body, req, res) => {
    assert.equal(req.url, "/v1/messages");
    requests.push(JSON.parse(body));
    on_request(res, requests.length - 1);
  });
  const model_url = `http://127.0.0.1:${port}`;
  const tools = { TOOL_RUNTIME_PORT: String(await reserve_port_for_tests()), TOOL_RUNTIME_TOKEN: randomUUID() };
  let core = await app.start(tools);
  async function restart_core() {
    core.child.kill("SIGTERM");
    const result = await core.finished;
    assert.equal(result.status, 0, result.stderr);
    core = app.launch(tools);
    await wait_for_for_tests(() => core.stdout.includes('"kind":"core_ready"') || core.child.exitCode !== null, 30_000);
    assert.ok(core.stdout.includes('"kind":"core_ready"'));
  }
  const db = new DatabaseSync(app.db, { timeout: 1000 });
  t.after(() => db.close());
  async function start_agent() {
    await start_agent_for_tests(t, { ...tools, HRAFN_DB_PATH: app.db,
      TEST_MODEL_KEY: randomUUID(), TEST_MODEL: model, TEST_MODEL_URL: model_url, TEST_MODEL_TIMEOUT: "2000" }, 8000);
  }
  const new_session = await app.api("/v1/sessions", { method: "POST", body: { name: "Queue" }, id: randomUUID() });
  assert.equal(new_session.status, 200);
  const session = z.object({ session_ref: z.uuid() }).parse(await new_session.json()).session_ref;
  const scope = `?scope=session:${session}`;
  async function history() {
    const res = await app.api(`/v1/sessions/${session}/messages?limit=50`);
    assert.equal(res.status, 200);
    return z.object({ messages: z.array(z.object({ event_ref: z.uuid(), text: z.string(), result: response_fields })) }).parse(await res.json()).messages;
  }
  async function post(body: object, id: string = randomUUID()) {
    const res = await app.api(`/v1/sessions/${session}`, { method: "POST", id, body });
    assert.equal(res.status, 200);
    return response_fields.parse(await res.json());
  }
  async function send(id: string, text: string, steer_event_ref?: string) {
    const res = await app.api(`/v1/messages${scope}`, { method: "POST", id, body: { text, steer_event_ref } });
    assert.equal(res.status, 201);
    return inbox_ref.parse(await res.json()).event_ref;
  }
  async function result(id: string, progress = false) {
    const res = await app.api(`/v1/results/${id}${scope}${progress ? "&progress=1" : ""}`);
    assert.equal(res.status, 200);
    return response_fields.parse(await res.json());
  }
  async function stop(request_id: string, event_ref: string) {
    const res = await app.api(`/v1/sessions/${session}/messages/stop`, { method: "POST", body: { request_id, event_ref } });
    assert.equal(res.status, 200);
    return response_fields.parse(await res.json());
  }
  const state = (ref: string) => db.prepare("SELECT semantic_status FROM inbox_events WHERE id=?").get(ref)?.semantic_status;
  const visible = () => requests.map(body => z.object({ inputs: z.array(input) })
    .parse(JSON.parse(request.parse(body).messages[0].content)).inputs);
  const scope_ref = z.uuid().parse(db.prepare("SELECT id FROM conversation_scopes WHERE session_id=?").get(session)?.id);
  const recoveries = () => db.prepare(`SELECT state_json FROM checkpoints WHERE state_json->>'$.kind'='turn_recovered'`)
    .all().map(row => JSON.parse(String(row.state_json)));
  return { db, history, post, send, result, stop, restart_core, scope_ref, state, start_agent, visible, recoveries };
}

test("Session shows queued conflicting text together and admits late text at the next model boundary", async t => {
  let held: ServerResponse | undefined;
  const app = await setup_queue_for_tests(t, (res, index) => {
    if (index === 0) held = res;
    else answer_for_tests(res, `reply ${index + 1}`);
  });
  const approve = response_fields.parse((await app.post({ kind: "account_bind", account_ref: "demo-empty" })).approve);
  const first = await app.send("first", "同意绑定");
  const second = await app.send("second", "等等，撤回同意");
  await app.start_agent();
  await wait_for_for_tests(() => held !== undefined);
  const third = await app.send("third", "继续讨论，无需绑定");
  assert.equal((await app.post(approve)).reason, "pending_text");
  assert.equal(app.db.prepare("SELECT count(*) n FROM account_bindings").get()?.n, 0);
  assert.ok(held);
  answer_for_tests(held, "reply 1");
  await wait_for_for_tests(() => app.state(third) === "processed");
  const seen = app.visible();
  t.diagnostic(`visible=${JSON.stringify(seen.map(batch => batch.length))}`);
  assert.deepEqual(seen.map(batch => batch.map(row => row.input_ref)), [[first, second], [second, third], [third]]);
  assert.deepEqual(seen.map(batch => batch.filter(row => row.active).map(row => row.input_ref)), [[first], [second], [third]]);
  const persisted = app.db.prepare(`SELECT c.state_json,t.input_id FROM model_calls m JOIN checkpoints c ON c.id=m.input_checkpoint_id
    JOIN tool_calls t ON t.model_call_id=m.id ORDER BY c.sequence`).all();
  assert.deepEqual(persisted.map(row => row.input_id), [first, second, third]);
  assert.deepEqual(persisted.map(row => JSON.parse(z.string().parse(row.state_json))), seen.map(batch => ({ version: 1,
    kind: "run_input", visible_input_refs: batch.map(row => row.input_ref), active_input_ref: batch.find(row => row.active)?.input_ref })));
  assert.deepEqual(seen[0]?.map(row => row.text), ["同意绑定", "等等，撤回同意"]);
  for (const [index, id] of ["first", "second", "third"].entries()) {
    assert.equal((await app.result(id)).text, `reply ${index + 1}`);
  }
});

test("Session resumes incorporated follow-ups after explicit recovery of the failed active input", async t => {
  const app = await setup_queue_for_tests(t, (res, index) => {
    if (index >= 1) return answer_for_tests(res, "follow-up reply");
    res.writeHead(400, { "content-type": "application/json" });
    res.end('{"type":"error","error":{"type":"invalid_request_error","message":"synthetic failure"}}');
  });
  const approve = response_fields.parse((await app.post({ kind: "account_bind", account_ref: "demo-empty" })).approve);
  const first = await app.send("failed-active", "确认前需要核对");
  const second = await app.send("waiting-follow-up", "仍需回复这条问题");
  await app.start_agent();
  await wait_for_for_tests(() => !!app.db.prepare("SELECT 1 FROM agent_steps WHERE status='failed'").get());
  const original = app.db.prepare(`SELECT id,request_json,input_checkpoint_id,error_json FROM model_calls WHERE status='failed'`).get();
  assert.ok(original);
  const run = app.db.prepare("SELECT status FROM agent_runs WHERE scope_id=?");
  assert.equal(run.get(app.scope_ref)?.status, "queued");
  const failure = await app.result("failed-active");
  assert.equal(failure.state, "failed");
  assert.match(String(failure.notice), /withdraw_text/);
  const follower = app.db.prepare("SELECT run_id,incorporated_checkpoint_id FROM inbox_events WHERE id=?");
  const association = follower.get(second);
  assert.equal(association?.incorporated_checkpoint_id, original.input_checkpoint_id);
  assert.equal((await app.result("waiting-follow-up")).state, "pending");
  assert.equal((await app.post(approve)).reason, "pending_text");
  assert.equal((await app.post({ kind: "withdraw_text", input_ref: first })).state, "withdrawn");
  await wait_for_for_tests(() => app.state(second) === "processed" && run.get(app.scope_ref)?.status === "succeeded");
  assert.equal((await app.result("waiting-follow-up")).text, "follow-up reply");
  assert.deepEqual(follower.get(second), association);
  assert.deepEqual(app.db.prepare(`SELECT id,request_json,input_checkpoint_id,error_json FROM model_calls WHERE id=?`).get(original.id ?? null), original);
  assert.deepEqual(app.visible().map(batch => batch.map(row => row.input_ref)), [[first, second], [second]]);
  assert.equal(app.db.prepare("SELECT count(*) n FROM account_bindings").get()?.n, 0);
  assert.equal((await app.post(approve)).state, "active");
  assert.deepEqual(app.recoveries(), []);
});

for (const kind of ["withdraw_text", "finish_text"] as const) {
  test(`late stop preserves exhaustion and ${kind} resumes the bound follower once in the same Run`, async t => {
    await verify_queue_recovery_for_tests(t, kind);
  });
}

async function verify_queue_recovery_for_tests(t: TestContext, kind: "withdraw_text" | "finish_text") {
  const finish = kind === "finish_text";
  const app = await setup_queue_for_tests(t, (res, index) => {
    if (index >= exhausted_at) return answer_for_tests(res, "follow-up reply");
    advance_turn_for_tests(res, index, finish);
  });
  const binding = response_fields.parse((await app.post({ kind: "account_bind", account_ref: "demo-empty" })).approve);
  const first = await app.send("step-limited", "确认前需要核对");
  const second = await app.send("already-bound", "仍需回复这条问题");
  await app.start_agent();
  const failure_checkpoint = app.db.prepare(`SELECT f.id,r.status AS run_status,s.status AS step_status,
    f.state_json->>'$.reason' AS reason FROM checkpoints f JOIN agent_runs r ON r.id=f.run_id JOIN agent_steps s ON s.id=f.step_id
    WHERE f.state_json->>'$.kind'='session_input_failed' AND f.state_json->>'$.input_ref'=?`);
  await wait_for_for_tests(() => !!failure_checkpoint.get(first), 180_000);
  const checkpoint = failure_checkpoint.get(first);
  assert.partialDeepStrictEqual(checkpoint, { run_status: "queued", step_status: "succeeded", reason: "step_limit" });
  assert.equal(app.visible().length, exhausted_at);
  const continues = app.db.prepare(`SELECT sequence,state_json->>'$.reason' reason FROM checkpoints
    WHERE state_json->>'$.kind'='auto_continue' ORDER BY sequence`).all();
  assert.deepEqual(continues.map(row => row.reason), Array.from({ length: 5 }, () => ["promise", "length"]).flat());
  const tools = app.db.prepare(`SELECT count(*) n FROM tool_calls t JOIN model_calls m ON m.id=t.model_call_id
    JOIN checkpoints c ON c.id=m.input_checkpoint_id WHERE c.sequence>? AND t.input_id=? AND t.status='succeeded'
    AND t.tool_name IN ('tool_search','record_evidence')`).get(continues.at(-1)!.sequence!, first);
  assert.equal(tools?.n, 100);
  const member = app.db.prepare("SELECT run_id,incorporated_checkpoint_id FROM inbox_events WHERE id=?");
  const follower = member.get(second);
  assert.ok(follower?.run_id);
  assert.deepEqual(follower, member.get(first));
  const original = app.db.prepare(`SELECT state_json FROM checkpoints WHERE id=? AND run_id=?`)
    .get(follower.incorporated_checkpoint_id!, follower.run_id);
  assert.partialDeepStrictEqual(JSON.parse(String(original?.state_json)),
    { kind: "run_input", active_input_ref: first, visible_input_refs: [first, second] });
  const before = await app.history();
  assert.deepEqual(before.map(row => [row.event_ref, row.result.state]), [[first, "failed"], [second, "pending"]]);

  const failed = await app.result("step-limited", true);
  assert.equal(failed.state, "failed");
  assert.ok(String(failed.notice).includes(kind));
  assert.partialDeepStrictEqual(failed.progress, { turn_ref: follower.run_id, reply_ref: first });
  assert.partialDeepStrictEqual((await app.result("already-bound", true)).progress, { turn_ref: follower.run_id, reply_ref: second });
  assert.equal(response_fields.parse(failed.progress).can_stop, undefined);
  const stop = await app.stop("step-limited", first);
  assert.equal(stop.state, "inactive");
  assert.deepEqual(await app.result("step-limited", true), failed);
  assert.deepEqual(failure_checkpoint.get(first), checkpoint);
  assert.deepEqual(member.get(second), follower);
  assert.equal((await app.result("already-bound")).state, "pending");
  assert.equal((await app.post(binding)).reason, "pending_text");

  await app.restart_core();
  assert.deepEqual(await app.stop("step-limited", first), stop);
  assert.deepEqual(await app.result("step-limited", true), failed);
  assert.deepEqual(await app.history(), before);
  assert.deepEqual(member.get(second), follower);
  assert.equal((await app.post(binding)).reason, "pending_text");
  assert.deepEqual(app.recoveries(), []);
  const close = { kind, input_ref: first };
  const closed = await app.post(close, "close-first");
  assert.equal(closed.state, finish ? "finished" : "withdrawn");
  assert.deepEqual(await app.post(close, "close-first"), closed);
  const run = app.db.prepare("SELECT status FROM agent_runs WHERE id=?");
  await wait_for_for_tests(() => app.state(second) === "processed" && run.get(follower.run_id!)?.status === "succeeded");
  assert.equal((await app.result("already-bound")).text, "follow-up reply");
  assert.partialDeepStrictEqual((await app.result("already-bound", true)).progress,
    { turn_ref: follower.run_id, reply_ref: second, stage: "completed" });
  assert.deepEqual(member.get(second), follower);
  const seen = app.visible();
  assert.equal(seen.length, exhausted_at + 1);
  assert.deepEqual(seen.at(-1)?.map(row => row.input_ref), [second]);
  assert.equal((await app.post(close)).state, "refused");
  assert.deepEqual(app.recoveries(), [{ version: 1, kind: "turn_recovered", input_ref: second, previous: first }]);
  const history = await app.history();
  assert.deepEqual(history.map(row => row.event_ref), [first, second]);
  assert.partialDeepStrictEqual(history[0], { text: "确认前需要核对", result: { state: "no_reply" } });
  assert.partialDeepStrictEqual(history[1], { text: "仍需回复这条问题", result: { state: "reply", text: "follow-up reply" } });
  if (finish) {
    const record = app.db.prepare(`SELECT id FROM context_records WHERE kind='evidence' AND content_json->>'$.input_ref'=?`).get(first);
    assert.ok(record?.id);
    assert.deepEqual(closed.retained_refs, [record.id]);
  }
}

test("steering at the last model step cannot grant another Turn", async t => {
  let held: ServerResponse | undefined;
  const app = await setup_queue_for_tests(t, (res, index) => {
    if (index === exhausted_at - 1) held = res;
    else if (index < exhausted_at) advance_turn_for_tests(res, index);
    else answer_for_tests(res, "unexpected fresh budget");
  });
  const first = await app.send("original", "核对提醒");
  await app.start_agent();
  await wait_for_for_tests(() => !!held, 180_000);
  assert.ok(held);
  const next = await app.send("steer", "改为讨论风险", first);
  answer_for_tests(held, "旧方向的回答");
  const run = app.db.prepare(`SELECT r.id,r.status,r.error_json->>'$.kind' reason FROM agent_runs r
    JOIN inbox_events e ON e.run_id=r.id WHERE e.id=?`);
  const original = run.get(first);
  assert.ok(original?.id);
  assert.equal(run.get(next)?.id, original.id);
  const failures = app.db.prepare(`SELECT count(*) n FROM checkpoints WHERE run_id=? AND state_json->>'$.input_ref'=?
    AND state_json->>'$.kind'='session_input_failed' AND state_json->>'$.reason'='step_limit'`);
  const count = (ref: string) => Number(failures.get(original.id!, ref)?.n);
  await wait_for_for_tests(() => run.get(next)?.status === "failed" || count(next) > 0 || count(first) > 1 || app.state(next) === "processed");
  const result = await app.result("steer", true);
  t.diagnostic(JSON.stringify({ run: run.get(next)?.status, old_failures: count(first), steering_failures: count(next),
    steering_result: result.state, requests: app.visible().length, recoveries: app.recoveries().length }));
  assert.deepEqual(app.recoveries(), []);
  assert.equal(app.visible().length, exhausted_at);
  assert.equal(app.state(next), "pending");
  assert.equal(count(first), 0, "the exhausted Run failed the already processed steering source");
  assert.equal(app.state(first), "processed");
  assert.equal((await app.result("original")).state, "no_reply");
  assert.partialDeepStrictEqual(run.get(next), { status: "failed", reason: "step_limit" });
  assert.equal(result.state, "failed");
  assert.match(String(result.notice), /withdraw_text/);
  assert.partialDeepStrictEqual(result.progress, { turn_ref: original.id, reply_ref: next });
  assert.deepEqual((await app.history()).map(row => [row.event_ref, row.result.state]), [[first, "no_reply"], [next, "failed"]]);
  const close = { kind: "withdraw_text", input_ref: next };
  const closed = await app.post(close, "close-steer");
  assert.equal(closed.state, "withdrawn");
  assert.deepEqual(await app.post(close, "close-steer"), closed);
  assert.equal(app.state(next), "processed");
  assert.deepEqual((await app.history()).map(row => [row.event_ref, row.result.state]), [[first, "no_reply"], [next, "no_reply"]]);
  assert.equal(count(first), 0);
  assert.deepEqual(app.recoveries(), []);
  assert.equal(app.visible().length, exhausted_at);
});

test("Session bounds model visibility and excludes unverified user and Watch sources", async t => {
  let held: ServerResponse | undefined;
  const app = await setup_queue_for_tests(t, (res, index) => {
    if (index === 0) held = res;
    else answer_for_tests(res, "queued reply");
  });
  const approve = response_fields.parse((await app.post({ kind: "account_bind", account_ref: "demo-empty" })).approve);
  const seed = app.db.prepare(`INSERT INTO inbox_events (id,scope_id,seq,source,source_event_id,kind,payload_json,principal_json,
    schema_version,received_at,semantic_status) VALUES (?, ?, (SELECT max(seq)+1 FROM inbox_events WHERE scope_id=?),
    ?, ?, ?, ?, ?, 1, ?, 'pending')`);
  const watch = randomUUID();
  seed.run(watch, app.scope_ref, app.scope_ref, "core:follow", watch, "watch", '{"text":"unverified watch"}', null, Date.now());
  const refs: string[] = [];
  for (let i = 0; i < 8; i++) refs.push(await app.send(`queued-${i}`, `用户输入 ${i}`));
  const forged = randomUUID();
  seed.run(forged, app.scope_ref, app.scope_ref, "http", forged, "user_message", '{"text":"unverified user"}',
    '{"kind":"user","id":"unrecognized"}', Date.now());
  refs.push(await app.send("last-real", "用户输入 8"));
  await app.start_agent();
  await wait_for_for_tests(() => held !== undefined);
  assert.deepEqual(app.visible()[0]?.map(row => row.input_ref), refs.slice(0, 8));
  assert.equal((await app.post(approve)).reason, "pending_text");
  assert.ok(held);
  answer_for_tests(held, "queued reply");
  await wait_for_for_tests(() => refs.every(ref => app.state(ref) === "processed"));
  const seen = app.visible();
  assert.deepEqual(seen.map(batch => batch.find(row => row.active)?.input_ref), refs);
  assert.ok(seen.every(batch => batch.length <= 8 && batch.every(row => refs.includes(row.input_ref))));
  assert.equal(app.state(forged), "pending");
  assert.equal((await app.post(approve)).reason, "pending_text");
  assert.equal(app.db.prepare(`SELECT count(*) n FROM proposal_decisions WHERE outcome='accepted'`).get()?.n, 0);
});

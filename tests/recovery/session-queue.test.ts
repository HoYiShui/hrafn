import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { z } from "zod";
import { create_core_fixture_for_tests, reserve_port_for_tests, run_entry_for_tests, wait_for_for_tests } from "../scenarios/core-fixture.js";

const model = "synthetic-session-queue";
const input = z.object({ input_ref: z.uuid(), active: z.boolean(), text: z.string() });
const request = z.object({ messages: z.tuple([z.object({ content: z.string() })]).rest(z.unknown()) });
const inbox_ref = z.object({ event_ref: z.uuid(), scope_ref: z.uuid() });
const response_fields = z.looseObject({});

function answer_for_tests(res: ServerResponse, text: string) {
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify({ model, role: "assistant", type: "message", id: randomUUID(), stop_reason: "end_turn",
    usage: { input_tokens: 42, output_tokens: 12 }, content: [{ type: "text", text }] }));
}

async function setup_queue_for_tests(t: TestContext, on_request: (res: ServerResponse, index: number) => void) {
  const app = await create_core_fixture_for_tests(t);
  const requests: unknown[] = [];
  const errors: unknown[] = [];
  const server = createServer(async (req, res) => {
    try {
      assert.equal(req.url, "/v1/messages");
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      requests.push(JSON.parse(Buffer.concat(chunks).toString()));
      on_request(res, requests.length - 1);
    } catch (error) { errors.push(error); res.destroy(); }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const model_url = `http://127.0.0.1:${address.port}`;
  t.after(async () => {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
    assert.deepEqual(errors, []);
  });
  const tools = { TOOL_RUNTIME_PORT: String(await reserve_port_for_tests()), TOOL_RUNTIME_TOKEN: randomUUID() };
  let core = await app.start(tools);
  async function restart_core() {
    core.child.kill("SIGTERM");
    const result = await core.finished;
    assert.equal(result.status, 0, result.stderr);
    core = await app.start(tools);
  }
  const db = new DatabaseSync(app.db, { timeout: 1000 });
  t.after(() => db.close());
  async function start_agent() {
    const agent = run_entry_for_tests("src/bootstrap/main.ts", ["--roles=agent"], { ...tools, HRAFN_DB_PATH: app.db,
      TEST_MODEL_KEY: randomUUID(), TEST_MODEL: model, TEST_MODEL_URL: model_url, TEST_MODEL_TIMEOUT: "2000" });
    t.after(async () => { agent.child.kill("SIGTERM"); await agent.finished; });
    await wait_for_for_tests(() => agent.stdout.includes("agent_ready"), 8000);
  }
  const new_session = await app.api("/v1/sessions", { method: "POST", body: { name: "Queue" }, id: randomUUID() });
  assert.equal(new_session.status, 200);
  const session = z.object({ session_ref: z.uuid() }).parse(await new_session.json()).session_ref;
  const scope = `?scope=session:${session}`;
  async function post(body: object) {
    const res = await app.api(`/v1/sessions/${session}`, { method: "POST", id: randomUUID(), body });
    assert.equal(res.status, 200);
    return response_fields.parse(await res.json());
  }
  async function send(id: string, text: string) {
    const res = await app.api(`/v1/messages${scope}`, { method: "POST", id, body: { text } });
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
  return { db, post, send, result, stop, restart_core, scope_ref, state, start_agent, visible };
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
    res.writeHead(503, { "content-type": "application/json" });
    res.end('{"type":"error","error":{"type":"overloaded_error","message":"synthetic failure"}}');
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
});

test("a late stop leaves a step-limited input failed and its queued follower bound to the same Run", async t => {
  const app = await setup_queue_for_tests(t, (res, index) => {
    if (index >= 12) return answer_for_tests(res, "follow-up reply");
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ model, role: "assistant", type: "message", id: randomUUID(), stop_reason: "tool_use",
      usage: { input_tokens: 42, output_tokens: 12 }, content: [{ type: "tool_use", id: `watch-${index}`, name: "list_watches", input: {} }] }));
  });
  const binding = response_fields.parse((await app.post({ kind: "account_bind", account_ref: "demo-empty" })).approve);
  const first = await app.send("step-limited", "确认前需要核对");
  const second = await app.send("already-bound", "仍需回复这条问题");
  await app.start_agent();
  const failure_checkpoint = app.db.prepare(`SELECT f.id,r.status AS run_status,s.status AS step_status,
    f.state_json->>'$.reason' AS reason FROM checkpoints f JOIN agent_runs r ON r.id=f.run_id JOIN agent_steps s ON s.id=f.step_id
    WHERE f.state_json->>'$.kind'='session_input_failed' AND f.state_json->>'$.input_ref'=?`);
  await wait_for_for_tests(() => !!failure_checkpoint.get(first));
  const checkpoint = failure_checkpoint.get(first);
  assert.partialDeepStrictEqual(checkpoint, { run_status: "queued", step_status: "succeeded", reason: "step_limit" });
  assert.equal(app.visible().length, 12);
  const member = app.db.prepare("SELECT run_id,incorporated_checkpoint_id FROM inbox_events WHERE id=?");
  const follower = member.get(second);
  assert.ok(follower?.run_id);
  assert.deepEqual(follower, member.get(first));

  const failed = await app.result("step-limited", true);
  assert.equal(failed.state, "failed");
  assert.match(String(failed.notice), /withdraw_text/);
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
  assert.deepEqual(member.get(second), follower);
  assert.equal((await app.post(binding)).reason, "pending_text");
  assert.equal((await app.post({ kind: "withdraw_text", input_ref: first })).state, "withdrawn");
  await wait_for_for_tests(() => app.state(second) === "processed");
  assert.equal((await app.result("already-bound")).text, "follow-up reply");
  assert.deepEqual(member.get(second), follower);
  assert.deepEqual(app.visible().at(-1)?.map(row => row.input_ref), [second]);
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

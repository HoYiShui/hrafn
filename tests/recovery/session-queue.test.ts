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
  await app.start(tools);
  const db = new DatabaseSync(app.db, { timeout: 1000 });
  t.after(() => db.close());
  async function start_agent() {
    const agent = run_entry_for_tests("src/bootstrap/main.ts", ["--roles=agent"], { ...tools, HRAFN_DB_PATH: app.db,
      ANTHROPIC_API_KEY: randomUUID(), LLM_MODEL: model, ANTHROPIC_BASE_URL: model_url, LLM_TIMEOUT_MS: "2000" });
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
  async function result(id: string) {
    const res = await app.api(`/v1/results/${id}${scope}`);
    assert.equal(res.status, 200);
    return response_fields.parse(await res.json());
  }
  const state = (ref: string) => db.prepare("SELECT semantic_status FROM inbox_events WHERE id=?").get(ref)?.semantic_status;
  const visible = () => requests.map(body => z.object({ inputs: z.array(input) })
    .parse(JSON.parse(request.parse(body).messages[0].content)).inputs);
  return { db, post, send, result, state, start_agent, visible };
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
  assert.deepEqual(seen[0]?.map(row => row.text), ["同意绑定", "等等，撤回同意"]);
  for (const [index, id] of ["first", "second", "third"].entries()) {
    assert.equal((await app.result(id)).text, `reply ${index + 1}`);
  }
});

test("Session resumes incorporated follow-ups after explicit recovery of the failed active input", async t => {
  const app = await setup_queue_for_tests(t, (res, index) => {
    if (index >= 3) return answer_for_tests(res, "follow-up reply");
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
  const failure = await app.result("failed-active");
  assert.equal(failure.state, "failed");
  assert.match(String(failure.notice), /withdraw_text/);
  const follower = app.db.prepare("SELECT run_id,incorporated_checkpoint_id FROM inbox_events WHERE id=?");
  const association = follower.get(second);
  assert.equal(association?.incorporated_checkpoint_id, original.input_checkpoint_id);
  assert.equal((await app.result("waiting-follow-up")).state, "pending");
  assert.equal((await app.post(approve)).reason, "pending_text");
  assert.equal((await app.post({ kind: "withdraw_text", input_ref: first })).state, "withdrawn");
  await wait_for_for_tests(() => app.state(second) === "processed");
  assert.equal((await app.result("waiting-follow-up")).text, "follow-up reply");
  assert.deepEqual(follower.get(second), association);
  assert.deepEqual(app.db.prepare(`SELECT id,request_json,input_checkpoint_id,error_json FROM model_calls WHERE id=?`).get(original.id ?? null), original);
  assert.deepEqual(app.visible().map(batch => batch.map(row => row.input_ref)), [[first, second], [first, second], [first, second], [second]]);
  assert.equal(app.db.prepare("SELECT count(*) n FROM account_bindings").get()?.n, 0);
  assert.equal((await app.post(approve)).state, "active");
});

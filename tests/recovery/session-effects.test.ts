import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { z } from "zod";
import { create_core_fixture_for_tests, reserve_port_for_tests, run_entry_for_tests, wait_for_for_tests } from "../scenarios/core-fixture.js";

const model = "synthetic-session-effects";
const reply = "已取消观察";
const done = { kind: "done", basis: "收到观察取消回执", outcome: { kind: "reply", reply: { content: reply } } };
const tool = (name: string, id: string, input: object) => ({ type: "tool_use", id, name, input });
const text = (text: string) => ({ type: "text", text });
const watch_row = z.object({ status: z.string(), revision: z.int() });
const model_request = z.object({ messages: z.array(z.object({ role: z.string(), content: z.unknown() })) });
const tool_results = z.array(z.object({ type: z.literal("tool_result"), tool_use_id: z.string(), content: z.string(),
  is_error: z.literal(true).optional() }));
const rejection = JSON.stringify({ kind: "rejected", reason: "invalid_reference" });

function answer_for_tests(res: ServerResponse, content: (ReturnType<typeof tool> | ReturnType<typeof text>)[]) {
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify({ id: randomUUID(), type: "message", role: "assistant", model, content,
    stop_reason: content.some(block => block.type === "tool_use") ? "tool_use" : "end_turn",
    usage: { input_tokens: 42, output_tokens: 12 } }));
}

async function setup_for_tests(t: TestContext) {
  const app = await create_core_fixture_for_tests(t);
  const requests: { body: z.infer<typeof model_request>; response: ServerResponse }[] = [];
  const errors: unknown[] = [];
  const server = createServer(async (req, res) => {
    try {
      assert.equal(req.url, "/v1/messages");
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      requests.push({ body: model_request.parse(JSON.parse(Buffer.concat(chunks).toString())), response: res });
    } catch (error) {
      errors.push(error);
      res.destroy();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  t.after(async () => {
    const closed = new Promise<void>(resolve => server.close(() => resolve()));
    server.closeAllConnections();
    await closed;
    assert.deepEqual(errors, []);
  });
  const tools = { TOOL_RUNTIME_PORT: String(await reserve_port_for_tests()), TOOL_RUNTIME_TOKEN: randomUUID() };
  await app.start(tools);
  const db = new DatabaseSync(app.db, { timeout: 1000 });
  t.after(() => db.close());
  const post = async (path: string, body: object, id: string = randomUUID()) => {
    const res = await app.api(path, { method: "POST", body, id });
    assert.equal(res.status, 200);
    return z.looseObject({}).parse(await res.json());
  };
  const session = z.uuid().parse((await post("/v1/sessions", { name: "观察与待确认绑定" })).session_ref);
  const path = `/v1/sessions/${session}`;
  const send = (body: object, id?: string) => post(path, body, id);
  const system = await send({ kind: "system_version", content: { trading_logic: "观察趋势",
    entry_exit_conditions: "确认前低", position_management: "分批讨论" } });
  const system_version_ref = z.uuid().parse((await send(z.looseObject({}).parse(system.approve))).version_ref);
  const registered = await send({ kind: "register_watch", args: { kind: "create", draft: { kind: "observation",
    scope: { kind: "session", session_ref: session }, system_version_ref, purpose: "复查", condition: "前低",
    trigger: { kind: "review", due_at_ms: Date.now() + 60_000 } } } });
  const watch_ref = z.uuid().parse(registered.watch_ref);
  const watch = () => watch_row.parse(db.prepare("SELECT status,revision FROM watches WHERE id=?").get(watch_ref));
  await wait_for_for_tests(() => watch().status === "active");
  const draft = await send({ kind: "account_bind", account_ref: "demo-empty" });
  const approve = z.looseObject({}).parse(draft.approve);
  const id = "cancel-observation";
  const message = await app.api(`/v1/messages?scope=session:${session}`, { method: "POST", id, body: { text: "请先取消观察" } });
  assert.equal(message.status, 201);
  const { event_ref } = z.object({ event_ref: z.uuid() }).parse(await message.json());
  const agent = run_entry_for_tests("src/bootstrap/main.ts", ["--roles=agent"], { ...tools, HRAFN_DB_PATH: app.db,
    ANTHROPIC_API_KEY: randomUUID(), LLM_MODEL: model, ANTHROPIC_BASE_URL: `http://127.0.0.1:${address.port}`, LLM_TIMEOUT_MS: "4000" });
  t.after(async () => { agent.child.kill("SIGTERM"); await agent.finished; });
  const get_request = async (index: number) => {
    await wait_for_for_tests(() => requests.length > index);
    const request = requests[index];
    assert.ok(request);
    return request;
  };
  const result = async () => {
    const res = await app.api(`/v1/results/${id}?scope=session:${session}`);
    assert.equal(res.status, 200);
    return z.looseObject({ state: z.string() }).parse(await res.json());
  };
  const calls = () => db.prepare(`SELECT t.id,t.tool_name,t.status,t.idempotency_key,t.canonical_call_id
    FROM tool_calls t JOIN agent_steps s ON s.id=t.step_id JOIN json_each(s.tool_call_refs_json) j
      ON json_extract(j.value,'$.tool_call_ref')=t.id
    WHERE t.input_id=? ORDER BY s.step_index,j.key`).all(event_ref);
  return { db, approve, send, get_request, result, watch, watch_ref, event_ref, calls };
}

test("Session refuses a premature completion before cancellation and returns both results in order", async t => {
  const app = await setup_for_tests(t);
  const first = await app.get_request(0);
  const { revision } = app.watch();
  assert.equal(app.db.prepare("UPDATE watches SET revision=revision+1 WHERE id=? AND revision=?")
    .run(app.watch_ref, revision).changes, 1);
  const cancel = { kind: "observation", watch_ref: app.watch_ref, expected_revision: revision, reason: "用户要求取消" };
  answer_for_tests(first.response, [tool("record_input_processing", "early", done), tool("cancel_watch", "stale", cancel)]);
  const next = await app.get_request(1);
  const results = tool_results.parse(next.body.messages.at(-1)?.content);
  assert.deepEqual(results.map(result => result.tool_use_id), ["early", "stale"]);
  assert.deepEqual(results.map(result => result.is_error), [true, true]);
  assert.deepEqual(app.calls().map(call => call.status), ["failed", "failed"]);
  assert.deepEqual(app.watch(), { status: "active", revision: revision + 1 });
  assert.equal((await app.result()).state, "pending");
  const replies = () => app.db.prepare("SELECT content_json FROM outbox_messages WHERE dedupe_key=?")
    .all(`http:reply:${app.event_ref}`);
  assert.equal(replies().length, 0);
  const refused = await app.send(app.approve, "before-cancellation");
  assert.equal(refused.reason, "pending_text");
  assert.equal(app.db.prepare("SELECT count(*) n FROM account_bindings").get()?.n, 0);
  const explanation = "观察版本已变化，本次未取消。";
  answer_for_tests(next.response, [text(explanation)]);
  await wait_for_for_tests(() => replies().length === 1);
  assert.equal((await app.result()).text, explanation);
  assert.deepEqual(await app.send(app.approve, "before-cancellation"), refused);
});

for (const explicit of [true, false]) {
  test(`Session stale cancellation preserves the approval barrier before ${explicit ? "explicit" : "implicit"} completion`, async t => {
    const app = await setup_for_tests(t);
    const first = await app.get_request(0);
    const basis = z.object({ context: z.object({ watches: z.array(watch_row.extend({ watch_ref: z.uuid() })) }) })
      .parse(JSON.parse(z.string().parse(first.body.messages[0]?.content)));
    const observed = basis.context.watches.find(w => w.watch_ref === app.watch_ref);
    assert.ok(observed);
    // Advance the synthetic observation while the model is running, without introducing another input.
    assert.equal(app.db.prepare("UPDATE watches SET revision=revision+1 WHERE id=? AND revision=?")
      .run(app.watch_ref, observed.revision).changes, 1);
    const cancel = { kind: "observation", watch_ref: app.watch_ref, expected_revision: observed.revision, reason: "用户要求取消" };
    answer_for_tests(first.response, [tool("cancel_watch", "stale", cancel),
      explicit ? tool("record_input_processing", "early-done", done) : text(reply), tool("build_session_context", "read", {})]);
    await wait_for_for_tests(() => app.calls().length === (explicit ? 3 : 2)
      && app.calls().every(call => call.status === "failed" || call.status === "succeeded"));
    const pending = await app.result();
    const refusal = await app.send(app.approve, "early-approval");
    t.diagnostic(JSON.stringify({ state: pending.state, approval: refusal.reason ?? refusal.state,
      tools: app.calls().map(call => [call.tool_name, call.status]) }));
    assert.equal(pending.state, "pending");
    assert.equal(refusal.reason, "pending_text");
    assert.equal(app.db.prepare("SELECT count(*) n FROM account_bindings").get()?.n, 0);

    const next = await app.get_request(1);
    const results = tool_results.parse(next.body.messages.at(-1)?.content);
    assert.deepEqual(results.map(result => result.tool_use_id), explicit ? ["stale", "early-done", "read"] : ["stale", "read"]);
    assert.deepEqual(app.watch(), { status: "active", revision: observed.revision + 1 });

    if (explicit) {
      assert.equal(results[1]?.is_error, true);
      assert.equal(results[1]?.content, rejection);
      answer_for_tests(next.response, [tool("cancel_watch", "retry-stale", cancel), tool("cancel_watch", "retry-again", cancel)]);
      const retry = await app.get_request(2);
      assert.deepEqual(tool_results.parse(retry.body.messages.at(-1)?.content), ["retry-stale", "retry-again"].map(tool_use_id => ({
        type: "tool_result", tool_use_id, content: rejection, is_error: true,
      })));
      const current = { ...cancel, expected_revision: observed.revision + 1 };
      answer_for_tests(retry.response, [tool("cancel_watch", "current", current), tool("cancel_watch", "duplicate", current),
        tool("record_input_processing", "recovered-done", done)]);
    } else {
      const failure_visible = results[0]?.is_error === true;
      answer_for_tests(next.response, [text(failure_visible ? "观察版本已变化，本次未取消。" : reply)]);
    }
    await wait_for_for_tests(() => app.db.prepare("SELECT semantic_status FROM inbox_events WHERE id=?")
      .get(app.event_ref)?.semantic_status === "processed");
    assert.equal((await app.result()).text, explicit ? reply : "观察版本已变化，本次未取消。");
    assert.deepEqual(app.watch(), { status: explicit ? "cancelled" : "active", revision: observed.revision + (explicit ? 2 : 1) });
    const cancels = app.calls().filter(call => call.tool_name === "cancel_watch");
    assert.deepEqual(cancels.map(call => call.status), explicit
      ? ["failed", "failed", "failed", "succeeded", "succeeded"] : ["failed"]);
    if (explicit) {
      assert.equal(cancels[4]?.canonical_call_id, cancels[3]?.id);
      const finishes = app.calls().filter(call => call.tool_name === "record_input_processing");
      assert.deepEqual(finishes.map(call => [call.status, call.idempotency_key]), [
        ["failed", `session:${app.event_ref}:failed:${finishes[0]?.id}`], ["succeeded", `session:${app.event_ref}`],
      ]);
    }
    assert.equal(results[0]?.is_error, true);
    assert.equal(results[0]?.content, rejection);
    assert.equal(results.at(-1)?.is_error, undefined);
    assert.match(results.at(-1)?.content ?? "", /"context_json"/);
    assert.equal(app.db.prepare("SELECT count(*) n FROM outbox_messages WHERE dedupe_key=?").get(`http:reply:${app.event_ref}`)?.n, 1);
    assert.deepEqual(await app.send(app.approve, "early-approval"), refusal);
    assert.equal((await app.send(app.approve, "new-approval")).state, "active");
  });
}

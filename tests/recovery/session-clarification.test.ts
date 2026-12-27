import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { z } from "zod";
import { create_core_fixture_for_tests, reserve_port_for_tests, run_entry_for_tests, wait_for_for_tests } from "../scenarios/core-fixture.js";
import { record_topic_intent_for_tests } from "../scenarios/telegram-intent-fixture.js";
import { create_telegram_fixture_for_tests, telegram_message_for_tests, topic_id, user_id } from "../scenarios/telegram-fixture.js";

const model = "synthetic-session-clarification";
const fields = z.looseObject({});
const event = z.object({ event_ref: z.uuid() });
const model_request = z.object({ messages: z.tuple([z.object({ content: z.string() })]).rest(z.unknown()) });
const model_snapshot = z.object({ inputs: z.array(z.object({ input_ref: z.uuid(), active: z.boolean() })) });
const tool = (name: string, input: object) => ({ type: "tool_use", id: randomUUID(), name, input });
const text = (text: string) => ({ type: "text", text });

function reply_for_tests(res: ServerResponse, stop_reason: string, content: object[]) {
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify({ model, role: "assistant", type: "message", id: randomUUID(), stop_reason, content,
    usage: { input_tokens: 42, output_tokens: 12 } }));
}

async function start_clarification_fixture_for_tests(t: TestContext, telegram?: Awaited<ReturnType<typeof create_telegram_fixture_for_tests>>) {
  const fixture = await create_core_fixture_for_tests(t);
  const core_env = telegram?.env_for_database(fixture.db);
  const delivered: { active: string; visible: string[]; messages: unknown[]; response: ServerResponse }[] = [];
  const errors: unknown[] = [];
  const server = createServer(async (req, res) => {
    try {
      assert.equal(req.url, "/v1/messages");
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const { messages } = model_request.parse(JSON.parse(Buffer.concat(chunks).toString()));
      const { inputs } = model_snapshot.parse(JSON.parse(messages[0].content));
      const active = inputs.find(input => input.active);
      assert.ok(active);
      delivered.push({ active: active.input_ref, visible: inputs.map(input => input.input_ref), messages, response: res });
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
  let core = await fixture.start({ ...tools, ...core_env });
  async function restart_core() {
    core.child.kill("SIGTERM");
    assert.equal((await core.finished).status, 0);
    core = await fixture.start({ ...tools, ...core_env });
  }
  const db = new DatabaseSync(fixture.db, { timeout: 1000 });
  t.after(() => db.close());
  async function start_agent() {
    const agent = run_entry_for_tests("src/bootstrap/main.ts", ["--roles=agent"], { ...tools, HRAFN_DB_PATH: fixture.db,
      TEST_MODEL_URL: model_url, TEST_MODEL_KEY: randomUUID(), TEST_MODEL: model, TEST_MODEL_TIMEOUT: "6000" });
    t.after(async () => { agent.child.kill("SIGTERM"); await agent.finished; });
    await wait_for_for_tests(() => agent.stdout.includes("agent_ready"), 8000);
    return agent;
  }
  async function post(session: string, body: object, id = randomUUID().toString()) {
    const res = await fixture.api(`/v1/sessions${session && `/${session}`}`, { method: "POST", body, id });
    assert.equal(res.status, 200);
    return fields.parse(await res.json());
  }
  const session = z.uuid().parse((await post("", { name: "Synthetic clarification" })).session_ref);
  const scope = `?scope=session:${session}`;
  async function send(id: string, text: string) {
    const res = await fixture.api(`/v1/messages${scope}`, { method: "POST", id, body: { text } });
    assert.equal(res.status, 201);
    return event.parse(await res.json()).event_ref;
  }
  async function read(id: string, endpoint: "results" | "receipts") {
    const res = await fixture.api(`/v1/${endpoint}/${id}${scope}`);
    assert.equal(res.status, 200);
    return fields.parse(await res.json());
  }
  async function next_model_request() {
    await wait_for_for_tests(() => delivered.length > 0);
    const request = delivered.shift();
    assert.ok(request);
    return request;
  }
  const get_input = db.prepare(`SELECT semantic_status,run_id,incorporated_checkpoint_id,resolved_by_event_id,
    resolution_json,processing_json,clarification_json,clarification_message_id,resolved_at,processed_at FROM inbox_events WHERE id=?`);
  const run_status = db.prepare("SELECT status FROM agent_runs WHERE id=?");
  async function wait_for_input(ref: string, semantic_status: string, status = "succeeded") {
    await wait_for_for_tests(() => {
      const row = get_input.get(ref);
      return row?.semantic_status === semantic_status && run_status.get(row.run_id ?? null)?.status === status;
    });
    return z.uuid().parse(get_input.get(ref)?.run_id);
  }
  async function get_question(ref: string, proposal_ref: string) {
    const question = await next_model_request();
    assert.equal(question.active, ref);
    reply_for_tests(question.response, "tool_use", [tool("record_input_processing", { kind: "blocking_clarification",
      targets: [{ kind: "proposal", proposal_ref }], question: { content: "要改动绑定提案吗？" } })]);
    await wait_for_input(ref, "needs_clarification");
  }
  async function call_resolution(ref: string, calls: ReturnType<typeof tool>[]) {
    const request = await next_model_request();
    assert.equal(request.active, ref);
    reply_for_tests(request.response, "tool_use", calls);
    const continuation = await next_model_request();
    assert.equal(continuation.active, ref);
    const { content } = z.object({ content: z.array(z.object({ tool_use_id: z.string(), content: z.string() })) })
      .parse(continuation.messages[2]);
    assert.deepEqual(content.map(item => item.tool_use_id), calls.map(call => call.id));
    return { response: continuation.response, results: content.map(item => JSON.parse(item.content)) };
  }
  return { db, database: fixture.db, session, post, send, read, start_agent, restart_core, next_model_request, get_input,
    wait_for_input, get_question, call_resolution };
}

for (const [test_name, scenario] of [
  ["finishes a failed clarification answer", "standalone"],
  ["resumes an incorporated follow-up after finishing a failed clarification answer", "batch"],
  ["refuses a clarification backlink absent from the successful tool result", "mismatch"],
]) {
  test(`Session ${test_name}`, async t => {
    const app = await start_clarification_fixture_for_tests(t);
    const post = (body: object, id?: string) => app.post(app.session, body, id);
    const draft = await post({ kind: "account_bind", account_ref: "demo-empty" });
    const approve = fields.parse(draft.approve);
    const proposal_ref = z.uuid().parse(app.db.prepare("SELECT id FROM proposals WHERE session_id=?").get(app.session)?.id);
    const run_status = app.db.prepare("SELECT status FROM agent_runs WHERE id=?");
    const first_agent = await app.start_agent();
    async function open_clarification(id: string) {
      const ref = await app.send(id, "等等，先让我核对绑定提案");
      await app.get_question(ref, proposal_ref);
      return ref;
    }
    const a = await open_clarification("question-origin");
    const extra = scenario === "mismatch" ? await open_clarification("untouched-question-origin") : undefined;
    const question = await app.read("question-origin", "results");
    assert.equal(question.text, "要改动绑定提案吗？");
    assert.equal((await post({ kind: "finish_text", input_ref: a })).reason, "not_finishable");
    assert.equal((await post(approve, "open-clarification")).reason, "pending_text");

    first_agent.child.kill("SIGTERM");
    assert.equal((await first_agent.finished).status, 0);
    const c_requested = scenario === "batch";
    const explanation = c_requested ? "用户明确放弃原请求" : "用户明确说明无需修改绑定提案";
    const kind = c_requested ? "abandoned_request" : "clarified_without_change";
    const b = await app.send("answer", explanation);
    const receipt = await app.read("answer", "receipts");
    const c = c_requested ? await app.send("follower", "下一步怎么查绑定状态？") : undefined;
    await app.start_agent();
    const resolution = await app.next_model_request();
    assert.equal(resolution.active, b);
    assert.deepEqual(resolution.visible, c ? [b, c] : [b]);
    const resolution_args = { clarification_refs: [a], resolution: { kind, explanation } };
    const resolve = tool("record_clarification_resolution", resolution_args);
    const wrong_ref = tool(resolve.name, { ...resolution_args, clarification_refs: [a, randomUUID()] });
    const repeat = tool(resolve.name, resolution_args);
    reply_for_tests(resolution.response, "tool_use", [wrong_ref, resolve, repeat]);
    const continuation = await app.next_model_request();
    assert.equal(continuation.active, b);
    const output = z.object({ content: z.array(z.object({ tool_use_id: z.string(), content: z.string() })) }).parse(continuation.messages[2]);
    assert.deepEqual(output.content.map(item => item.tool_use_id), [wrong_ref.id, resolve.id, repeat.id]);
    assert.deepEqual(JSON.parse(z.string().parse(output.content[0]?.content)), { kind: "rejected", reason: "invalid_reference" });
    for (const item of output.content.slice(1)) assert.deepEqual(JSON.parse(item.content),
      { closures: [{ clarification_ref: a, resolved_by_input_ref: b }] });
    const closed = app.get_input.get(a);
    assert.partialDeepStrictEqual(closed, { semantic_status: "resolved", resolved_by_event_id: b });
    const persisted = app.db.prepare(`SELECT id,status,result_json FROM tool_calls WHERE input_id=? AND tool_name=?
      AND status='succeeded' AND canonical_call_id IS NULL`)
      .get(b, resolve.name);
    assert.ok(persisted);
    assert.equal(persisted.status, "succeeded");
    assert.deepEqual(JSON.parse(z.string().parse(persisted.result_json)), { closures: [{ clarification_ref: a, resolved_by_input_ref: b }] });
    assert.deepEqual(JSON.parse(z.string().parse(closed?.resolution_json)), { kind, explanation, tool_call_ref: persisted.id });
    assert.equal(app.db.prepare("SELECT count(*) n FROM tool_calls WHERE canonical_call_id=? AND status='succeeded'")
      .get(persisted.id ?? null)?.n, 1);

    const finish = { kind: "finish_text", input_ref: b };
    assert.equal((await post(finish, "premature-finish")).reason, "not_finishable");
    assert.equal((await post(approve, "before-truncation")).reason, "pending_text");
    reply_for_tests(continuation.response, "max_tokens", [text("回复被截断")]);
    const run = z.uuid().parse(app.get_input.get(b)?.run_id);
    await wait_for_for_tests(() => run_status.get(run)?.status === (c ? "queued" : "failed"));
    if (extra) {
      assert.equal(app.get_input.get(extra)?.semantic_status, "needs_clarification");
      const changed = app.db.prepare(`UPDATE inbox_events SET semantic_status='resolved',needs_clarification=0,
        resolved_by_event_id=?,resolution_json=?,resolved_at=?,processed_at=max(received_at,?) WHERE id=?`)
        .run(b, closed?.resolution_json ?? null, closed?.resolved_at ?? null, closed?.resolved_at ?? null, extra);
      assert.equal(changed.changes, 1);
      assert.equal((await post(finish)).reason, "not_finishable");
      assert.equal((await post({ kind: "withdraw_text", input_ref: b })).reason, "not_withdrawable");
      assert.equal((await post(approve)).reason, "pending_text");
      assert.equal(app.get_input.get(b)?.semantic_status, "pending");
      assert.deepEqual(app.get_input.get(a), closed);
      return;
    }
    assert.equal(app.get_input.get(b)?.semantic_status, "pending");
    const failure = await app.read("answer", "results");
    assert.equal(failure.state, "failed");
    const blocked = await post(approve, "blocked-after-truncation");
    assert.equal(blocked.reason, "pending_text");
    const withdrawn = await post({ kind: "withdraw_text", input_ref: b });
    assert.equal(withdrawn.reason, "not_withdrawable");
    if (c) {
      assert.equal(app.get_input.get(c)?.incorporated_checkpoint_id, app.get_input.get(b)?.incorporated_checkpoint_id);
      assert.equal((await app.read("follower", "results")).state, "pending");
    }
    const other = z.uuid().parse((await app.post("", { name: "Other synthetic session" })).session_ref);
    assert.equal((await app.post(other, finish)).reason, "not_finishable");
    const finished = await post(finish, "finish-answer");
    t.diagnostic(JSON.stringify({ follower: !!c, failure: failure.state, barrier: blocked.reason,
      withdrawal: withdrawn.reason, finish: finished.state, finish_reason: finished.reason }));
    assert.partialDeepStrictEqual(finished, { state: "finished", finished_input_ref: b, retained_refs: [a] });
    assert.match(String(failure.notice), /finish_text/);
    assert.ok(String(failure.notice).includes(a));
    assert.equal(blocked.pending_input_ref, b);
    assert.deepEqual(await post(finish, "finish-answer"), finished);
    assert.equal((await post(finish, "premature-finish")).reason, "not_finishable");
    assert.deepEqual(app.get_input.get(a), closed);
    assert.deepEqual(app.db.prepare("SELECT id,status,result_json FROM tool_calls WHERE id=?").get(persisted.id ?? null), persisted);
    assert.partialDeepStrictEqual(JSON.parse(z.string().parse(app.get_input.get(b)?.processing_json)),
      { kind: "finished_text", retained_refs: [a], outcome: { kind: "no_reply" } });
    assert.equal((await app.read("answer", "results")).state, "no_reply");
    assert.deepEqual(await app.read("answer", "receipts"), receipt);
    assert.deepEqual(await app.read("question-origin", "results"), question);
    if (c) {
      const follower = await app.next_model_request();
      assert.equal(follower.active, c);
      assert.deepEqual(follower.visible, [c]);
      assert.equal((await post(approve, "waiting-for-follower")).reason, "pending_text");
      reply_for_tests(follower.response, "end_turn", [text("从会话读取绑定状态")]);
      await wait_for_for_tests(() => app.get_input.get(c)?.semantic_status === "processed");
      assert.equal((await app.read("follower", "results")).text, "从会话读取绑定状态");
    }
    assert.deepEqual(await post(approve, "blocked-after-truncation"), blocked);
    assert.equal(app.db.prepare("SELECT count(*) n FROM account_bindings").get()?.n, 0);
    assert.equal((await post(approve, "fresh-approval")).state, "active");
  });
}

const explanation = "用户明确说明无需修改绑定提案";
const invalid_reference = { kind: "rejected", reason: "invalid_reference" };
const closure = (clarification_ref: string, resolved_by_input_ref: string) => ({ clarification_ref, resolved_by_input_ref });
const resolve_clarification = (clarification_refs: string[], basis = explanation, kind = "clarified_without_change") =>
  tool("record_clarification_resolution", { clarification_refs, resolution: { kind, explanation: basis } });

test("Session replays saved clarification closures across Runs and recovers only effects of the current input", async t => {
  const app = await start_clarification_fixture_for_tests(t);
  const post = (body: object) => app.post(app.session, body);
  const approve = fields.parse((await post({ kind: "account_bind", account_ref: "demo-empty" })).approve);
  const proposal_ref = z.uuid().parse(app.db.prepare("SELECT id FROM proposals WHERE session_id=?").get(app.session)?.id);
  const agent = await app.start_agent();
  const a = await app.send("first-question", "先核对绑定提案");
  await app.get_question(a, proposal_ref);
  const b = await app.send("first-answer", explanation);
  const first = await app.call_resolution(b, [resolve_clarification([a])]);
  assert.deepEqual(first.results, [{ closures: [closure(a, b)] }]);
  reply_for_tests(first.response, "end_turn", [text("已记录澄清")]);
  const original_run = await app.wait_for_input(b, "processed");
  const saved = app.get_input.get(a);
  const tool_calls = app.db.prepare(`SELECT id,canonical_call_id,status,result_json FROM tool_calls
    WHERE input_id=? AND tool_name='record_clarification_resolution' ORDER BY canonical_call_id IS NOT NULL`);
  const original_calls = tool_calls.all(b);
  assert.equal(original_calls.length, 1);
  const open = await app.send("second-question", "还有一处需核对");
  await app.get_question(open, proposal_ref);
  const other = await app.send("third-question", "另一项疑问仍待确认");
  await app.get_question(other, proposal_ref);
  const untouched = app.get_input.get(other);
  const count_effects = app.db.prepare(`SELECT (SELECT count(*) FROM context_records) records,
    (SELECT count(*) FROM outbox_messages m JOIN inbox_events e ON m.dedupe_key='http:reply:'||e.id
      WHERE json_type(e.payload_json,'$.text')='text') replies,
    (SELECT count(*) FROM account_bindings) bindings,
    (SELECT count(*) FROM inbox_events WHERE semantic_status='resolved') closures`);
  const effects = () => ({ ...count_effects.get() });
  const before = effects();

  agent.child.kill("SIGTERM");
  assert.equal((await agent.finished).status, 0);
  await app.restart_core();
  const c = await app.send("repeated-answer", explanation);
  await app.start_agent();
  const replay = await app.call_resolution(c, [resolve_clarification([open, a], "用户给出了不同解释"),
    resolve_clarification([a], explanation, "abandoned_request"), resolve_clarification([a, a]),
    resolve_clarification([a]), resolve_clarification([a])]);
  assert.deepEqual(replay.results, [invalid_reference, invalid_reference, invalid_reference,
    { closures: [closure(a, b)] }, { closures: [closure(a, b)] }]);
  const successes = tool_calls.all(c).filter(call => call.status === "succeeded");
  assert.equal(successes.length, 2);
  assert.equal(successes[1]?.canonical_call_id, successes[0]?.id);
  assert.deepEqual(effects(), before);
  assert.equal(app.get_input.get(open)?.semantic_status, "needs_clarification");
  assert.deepEqual(app.get_input.get(other), untouched);
  reply_for_tests(replay.response, "max_tokens", [text("回复被截断")]);
  assert.notEqual(await app.wait_for_input(c, "pending", "failed"), original_run);
  assert.match(String((await app.read("repeated-answer", "results")).notice), /withdraw_text/);
  assert.equal((await post(approve)).reason, "pending_text");
  assert.equal((await post({ kind: "finish_text", input_ref: c })).reason, "not_finishable");
  assert.partialDeepStrictEqual(await post({ kind: "withdraw_text", input_ref: c }), { state: "withdrawn", withdrawn_input_ref: c });
  assert.equal((await post(approve)).reason, "pending_text");
  assert.deepEqual(effects(), before);

  const d = await app.send("mixed-answer", explanation);
  const mixed = await app.call_resolution(d, [resolve_clarification([a, open]), resolve_clarification([open, a])]);
  assert.deepEqual(mixed.results, [{ closures: [closure(a, b), closure(open, d)] },
    { closures: [closure(open, d), closure(a, b)] }]);
  assert.partialDeepStrictEqual(app.get_input.get(open), { semantic_status: "resolved", resolved_by_event_id: d });
  assert.deepEqual(app.get_input.get(other), untouched);
  reply_for_tests(mixed.response, "max_tokens", [text("回复被截断")]);
  await app.wait_for_input(d, "pending", "failed");
  assert.equal((await post({ kind: "withdraw_text", input_ref: d })).reason, "not_withdrawable");
  assert.partialDeepStrictEqual(await post({ kind: "finish_text", input_ref: d }),
    { state: "finished", finished_input_ref: d, retained_refs: [open] });
  assert.equal((await post(approve)).reason, "pending_text");
  assert.deepEqual(app.get_input.get(other), untouched);
  assert.deepEqual(app.get_input.get(a), saved);
  assert.deepEqual(tool_calls.all(b), original_calls);
  assert.deepEqual(effects(), { ...before, closures: 2 });
});

test("Session refuses replay to another sender in the Topic and to the same sender in another Topic", async t => {
  const telegram = await create_telegram_fixture_for_tests(t);
  const app = await start_clarification_fixture_for_tests(t, telegram);
  const send = (id: number, input: string, user = user_id, thread = topic_id) =>
    telegram.updates.push(telegram_message_for_tests(id, input, { user, thread }));
  const get_topic_session = app.db.prepare("SELECT id FROM trading_sessions WHERE json_extract(route_json,'$.topic.topic_id')=?");
  record_topic_intent_for_tests(app.database, 1, "在这里核对绑定", { kind: "create", args: { name: "Original Topic" } });
  record_topic_intent_for_tests(app.database, 2, "另开讨论", { kind: "create", args: { name: "Another Topic" } }, topic_id + 1);
  assert.ok(get_topic_session.get(String(topic_id + 1)));
  const session = z.uuid().parse(get_topic_session.get(String(topic_id))?.id);
  await app.post(session, { kind: "account_bind", account_ref: "demo-empty" });
  const proposal_ref = z.uuid().parse(app.db.prepare("SELECT id FROM proposals WHERE session_id=?").get(session)?.id);
  const get_ref = app.db.prepare("SELECT id FROM inbox_events WHERE source='telegram:781' AND source_event_id=? AND kind='user_message'");
  async function send_input(id: number, input: string, user = user_id, thread = topic_id) {
    send(id, input, user, thread);
    await wait_for_for_tests(() => !!get_ref.get(String(id)));
    return z.uuid().parse(get_ref.get(String(id))?.id);
  }
  await app.start_agent();
  const a = await send_input(3, "先核对绑定提案");
  await app.get_question(a, proposal_ref);
  const b = await send_input(4, explanation);
  const original = await app.call_resolution(b, [resolve_clarification([a])]);
  assert.deepEqual(original.results, [{ closures: [closure(a, b)] }]);
  reply_for_tests(original.response, "end_turn", [text("已记录澄清")]);
  await app.wait_for_input(b, "processed");
  const saved = app.get_input.get(a);

  for (const [id, user, topic] of [[5, user_id + 1, topic_id], [6, user_id, topic_id + 1]] as const) {
    const ref = await send_input(id, explanation, user, topic);
    const replay = await app.call_resolution(ref, [resolve_clarification([a])]);
    assert.deepEqual(replay.results, [invalid_reference]);
    reply_for_tests(replay.response, "max_tokens", [text("回复被截断")]);
    await app.wait_for_input(ref, "pending", "failed");
    assert.deepEqual(app.get_input.get(a), saved);
  }
});

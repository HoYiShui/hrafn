import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { z } from "zod";
import { parse_session_reply } from "../../src/contracts/conversation.js";
import { create_core_fixture_for_tests, reserve_port_for_tests, run_entry_for_tests, wait_for_for_tests } from "../scenarios/core-fixture.js";
import { chat_id, create_telegram_fixture_for_tests, telegram_message_for_tests, topic_id, user_id } from "../scenarios/telegram-fixture.js";

const unknown = { kind: "unknown", reason: "未提供" };
const evidence = { kind: "evidence", content: { claim: "现货承接尚未核实", sources: [{ kind: "current_input" }],
  event_time: unknown, published_time: unknown, acquired_time: unknown, market: { kind: "not_applicable", reason: "无报价" },
  verification: { kind: "unverified", limitations: "只有当前陈述" }, assessments: [], dependents: [] } };
const model = "synthetic-session";
const usage = { input_tokens: 42, output_tokens: 12 };
const text = (text: string) => ({ type: "text", text });
const tool = (name: string, input: object, id: string = randomUUID()) => ({ type: "tool_use", name, input, id });
function answer(res: ServerResponse, content: object[], stop_reason = content.some(block => "id" in block) ? "tool_use" : "end_turn") {
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify({ model, role: "assistant", type: "message", id: randomUUID(), usage, content, stop_reason }));
}

test("Session evidence accepts only one current input and no assessments or dependents", () => {
  const parse = (fields: object) => parse_session_reply(JSON.stringify({ model, role: "assistant", type: "message",
    id: "message", usage, stop_reason: "tool_use", content: [tool("record_evidence", { ...evidence,
      content: { ...evidence.content, ...fields } })] }));
  assert.equal(parse({}).tools.length, 1);
  for (const fields of [{ sources: [] }, { sources: [...evidence.content.sources, ...evidence.content.sources] },
    { sources: [{ kind: "current_input", input_ref: randomUUID() }] }, { assessments: [{}] }, { dependents: [{}] }]) {
    assert.throws(() => parse(fields), z.ZodError);
  }
});

async function listen_for_tests(t: TestContext, callback: (body: string, path: string, res: ServerResponse) => Promise<void>) {
  const errors: unknown[] = [];
  const server = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      await callback(Buffer.concat(chunks).toString(), req.url ?? "", res);
    } catch (error) { errors.push(error); res.destroy(); }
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
  return String(address.port);
}

async function setup_for_tests(t: TestContext, respond: (body: string, res: ServerResponse) => void, extra: NodeJS.ProcessEnv = {}) {
  const app = await create_core_fixture_for_tests(t);
  const requests: string[] = [];
  const port = await listen_for_tests(t, async (body, path, res) => {
    assert.equal(path, "/v1/messages");
    for (const value of [app.token, env.TOOL_RUNTIME_TOKEN, env.ANTHROPIC_API_KEY]) assert.ok(!body.includes(value));
    requests.push(body);
    respond(body, res);
  });
  const tools = { TOOL_RUNTIME_PORT: String(await reserve_port_for_tests()), TOOL_RUNTIME_TOKEN: randomUUID() };
  const env = { ...tools, HRAFN_DB_PATH: app.db, ANTHROPIC_API_KEY: randomUUID(), LLM_MODEL: model,
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`, LLM_TIMEOUT_MS: "2000" };
  const core = await app.start({ ...tools, ...extra });
  const db = new DatabaseSync(app.db, { timeout: 1000 });
  t.after(() => db.close());
  async function start_agent(options: NodeJS.ProcessEnv = {}) {
    const agent = run_entry_for_tests("src/bootstrap/main.ts", ["--roles=agent"], { ...env, ...options });
    t.after(async () => { agent.child.kill("SIGTERM"); await agent.finished; });
    await wait_for_for_tests(() => agent.stdout.includes("agent_ready"), 8000);
    return agent;
  }
  async function post(session: string, body: object, id: string = randomUUID()) {
    const res = await app.api(`/v1/sessions${session && `/${session}`}`, { method: "POST", id, body });
    assert.equal(res.status, 200);
    return z.looseObject({}).parse(await res.json());
  }
  const create = async (name: string) => z.uuid().parse((await post("", { name })).session_ref);
  async function send(session: string, id: string) {
    const response = await app.api(`/v1/messages${session && `?scope=session:${session}`}`, { method: "POST", id, body: { text: id } });
    assert.equal(response.status, 201);
    return z.object({ event_ref: z.uuid(), scope_ref: z.uuid() }).parse(await response.json());
  }
  async function result(session: string, id: string) {
    const response = await app.api(`/v1/results/${id}${session && `?scope=session:${session}`}`);
    assert.equal(response.status, 200);
    return z.looseObject({ state: z.string(), event_ref: z.uuid() }).parse(await response.json());
  }
  const state = (id: string) => db.prepare("SELECT semantic_status FROM inbox_events WHERE source_event_id=?").get(id)?.semantic_status;
  return { ...app, db, core, tools, requests, start_agent, create, post, send, result, state };
}

test("Session and General progress independently and preserve the first confirmation refusal", async t => {
  let held: ServerResponse | undefined;
  const app = await setup_for_tests(t, (body, res) => {
    if (body.includes("slow-one") && !held) { held = res; return; }
    answer(res, [text(body.includes("fast-other") ? "B" : body.includes("general-only") ? "General" : "A2")]);
  });
  const a = await app.create("Alpha");
  const b = await app.create("Beta");
  const draft = await app.post(a, { kind: "account_bind", account_ref: "demo-empty" });
  const approval = z.looseObject({}).parse(draft.approve);
  const first = await app.send(a, "slow-one");
  assert.equal((await app.api(`/v1/results/slow-one?scope=session:${a}`)).status, 404);
  await app.start_agent();
  const start = performance.now();
  const other = await app.send(b, "fast-other");
  await app.send("", "general-only");
  await wait_for_for_tests(() => app.state("general-only") === "processed");
  const refusal = await app.post(a, approval, "early");
  assert.equal(refusal.reason, "pending_text");
  t.diagnostic(JSON.stringify({ general: app.state("general-only"), a: app.state("slow-one"), b: app.state("fast-other"),
    result: (await app.api(`/v1/results/slow-one?scope=session:${a}`)).status, calls: app.requests.length, barrier: refusal.reason }));
  await wait_for_for_tests(() => !!held && app.state("fast-other") === "processed", 1500);
  const elapsed = Math.round(performance.now() - start);
  assert.equal((await app.result(a, "slow-one")).state, "pending");
  assert.equal((await app.result(b, "fast-other")).event_ref, other.event_ref);
  assert.equal((await app.result(b, "fast-other")).text, "B");
  assert.equal((await app.result("", "general-only")).text, "General");
  await app.send(a, "second-one");
  assert.ok(held);
  answer(held, [text("A1")]);
  await wait_for_for_tests(() => app.state("second-one") === "processed");
  const result = await app.result(a, "slow-one");
  assert.equal(result.event_ref, first.event_ref);
  assert.equal(result.text, "A1");
  assert.equal((await app.result(a, "second-one")).text, "A2");
  assert.equal((await app.api(`/v1/results/slow-one?scope=session:${b}`)).status, 404);
  assert.deepEqual(await app.post(a, approval, "early"), refusal);
  assert.equal(app.db.prepare("SELECT count(*) n FROM account_bindings").get()?.n, 0);
  assert.equal(app.db.prepare("SELECT count(*) n FROM agent_runs WHERE scope_id=?").get(first.scope_ref)?.n, 1);
  assert.equal(app.requests.length, 4);
  for (const body of app.requests) assert.equal(["slow-one", "fast-other", "general-only"].filter(s => body.includes(s)).length, 1);
  assert.equal((await app.post(a, approval, "fresh")).state, "active");
  t.diagnostic(`independent_replies=2 calls=4 replies=4 elapsed_ms=${elapsed}`);
});

async function confirm_system_for_tests(app: Awaited<ReturnType<typeof setup_for_tests>>, session: string) {
  const draft = await app.post(session, { kind: "system_version", content: { trading_logic: "趋势讨论",
    entry_exit_conditions: "确认前低", position_management: "分批讨论" } });
  return z.uuid().parse((await app.post(session, z.looseObject({}).parse(draft.approve))).version_ref);
}

test("Telegram Session accepts only a delivered reminder from this bot and Topic and sends one reply", async t => {
  const tg = await create_telegram_fixture_for_tests(t, 781);
  const app = await setup_for_tests(t, (body, res) => answer(res, [text(body.includes("native-question") ? "native-answer" : "silent-watch")]), tg.env);
  const topic = (id: number, text: string) => telegram_message_for_tests(id, text, { thread: topic_id });
  tg.updates.push(topic(1, "/session native"));
  await wait_for_for_tests(() => tg.messages.size === 1);
  const session = z.uuid().parse(app.db.prepare("SELECT id FROM trading_sessions").get()?.id);
  const system_version_ref = await confirm_system_for_tests(app, session);
  await app.post(session, { kind: "register_watch", args: { kind: "create", draft: { kind: "observation",
    scope: { kind: "session", session_ref: session }, system_version_ref, purpose: "复查", condition: "前低",
    trigger: { kind: "review", due_at_ms: Date.now() + 500 } } } });
  const delivered = app.db.prepare(`SELECT result_remote_message_id remote,json_extract(content_json,'$.text') text
    FROM outbox_messages WHERE dedupe_key LIKE 'follow:%' AND status='sent'`);
  await wait_for_for_tests(() => !!delivered.get());
  const reminder = delivered.get();
  const parent = { message_id: Number(reminder?.remote), date: 1, chat: { id: chat_id }, is_topic_message: true,
    message_thread_id: topic_id, from: { id: 781, is_bot: true }, text: "untrusted-quote" };
  const reply = (id: number, change: object = {}) => {
    const update = topic(id, id === 8 ? "native-question" : "bad-reference");
    return { ...update, message: { ...update.message, reply_to_message: { ...parent, ...change } } };
  };
  tg.updates.push(reply(2, { from: { id: 782, is_bot: true } }), reply(3, { message_thread_id: topic_id + 1 }),
    reply(4, { chat: { id: -222 } }), reply(5, { from: { id: 781, is_bot: false } }), reply(6, { message_id: 999 }),
    reply(7, { message_id: 701 }), reply(8));
  await wait_for_for_tests(() => tg.calls.some(c => c.args.offset === 9));
  assert.equal(app.db.prepare(`SELECT count(*) n FROM inbox_events WHERE source='telegram:781'
    AND source_event_id IN ('2','3','4','5','6','7')`).get()?.n, 0);
  assert.equal(JSON.parse(String(app.db.prepare("SELECT payload_json FROM inbox_events WHERE source_event_id='8'").get()?.payload_json)).reply_to,
    reminder?.remote);
  const query = `/v1/results/${chat_id}:8?scope=session:${session}&telegram_user_id=${user_id}`;
  assert.equal((await app.api(query)).status, 404);
  await app.start_agent();
  await wait_for_for_tests(() => app.state("8") === "processed");
  await wait_for_for_tests(() => [...tg.messages.values()].some(m => m.text === "native-answer"));
  await wait_for_for_tests(() => app.db.prepare("SELECT status FROM outbox_messages WHERE dedupe_key LIKE 'telegram:pending:%'")
    .get()?.status === "cancelled");
  const messages = [...tg.messages.values()];
  assert.equal(messages.length, 3);
  assert.equal(messages[2]?.message_thread_id, topic_id);
  assert.equal(String(messages[2]?.chat_id), String(chat_id));
  assert.equal(app.requests.length, 2);
  const request = JSON.parse(String(app.requests.find(body => body.includes("native-question"))));
  const input = JSON.parse(request.messages[0].content).inputs.find((item: { active: boolean }) => item.active);
  assert.equal(input.reminder.text, reminder?.text);
  assert.doesNotMatch(JSON.stringify(request), /untrusted-quote|bad-reference/);
  const args = [`--request-id=${chat_id}:8`, "--scope", `session:${session}`, "--telegram-user", String(user_id)];
  const cli = await app.cli(["result", ...args]);
  assert.equal(cli.status, 0, cli.stderr);
  assert.partialDeepStrictEqual(JSON.parse(cli.stdout), { state: "reply", text: "native-answer", delivery: { status: "sent" } });
  assert.equal((await app.cli(["receipt", ...args])).status, 0);
  assert.equal((await app.cli(["result", ...args.slice(0, -1), "43"])).status, 9);
});

for (const truncated of [true, false]) {
  test(`Session ${truncated ? "truncation runs no tools" : "keeps evidence after a failed continuation"} and accepts later text`, async t => {
    const signed = { type: "thinking", thinking: "", signature: " +abc==\n" };
    const app = await setup_for_tests(t, (body, res) => {
      if (body.includes("later-user")) return answer(res, [text("new reply")]);
      if (body.includes('"tool_result"')) return answer(res, [], "end_turn");
      answer(res, [signed, tool("record_evidence", evidence, "first"), tool("record_evidence", evidence, "again")],
        truncated ? "max_tokens" : "tool_use");
    });
    const session = await app.create("Repair");
    const draft = await app.post(session, { kind: "account_bind", account_ref: "demo-empty" });
    const approve = z.looseObject({}).parse(draft.approve);
    const { event_ref: input_ref } = await app.send(session, "reported");
    const refusal = await app.post(session, approve, "blocked");
    const finish = { kind: "finish_text", input_ref };
    assert.equal((await app.post(session, finish, "premature")).reason, "not_finishable");
    await app.start_agent();
    await wait_for_for_tests(() => !!app.db.prepare("SELECT 1 FROM agent_runs WHERE status='failed'").get(), 7000);
    assert.equal(app.requests.length, truncated ? 1 : 4);
    assert.equal(app.db.prepare("SELECT count(*) n FROM tool_calls").get()?.n, truncated ? 0 : 2);
    assert.equal(app.db.prepare("SELECT count(*) n FROM context_records WHERE kind='evidence'").get()?.n, truncated ? 0 : 1);
    const failure = await app.result(session, "reported");
    assert.equal(failure.state, "failed");
    await app.send(session, "later-user");
    await wait_for_for_tests(() => app.state("later-user") === "processed");
    assert.equal((await app.result(session, "later-user")).text, "new reply");
    assert.equal((await app.post(session, approve)).reason, "pending_text");
    const withdrawn = await app.post(session, { kind: "withdraw_text", input_ref });
    if (truncated) {
      assert.equal(withdrawn.state, "withdrawn");
    } else {
      const record = app.db.prepare(`SELECT id,json_extract(content_json,'$.original') original,
        json_extract(content_json,'$.input_ref') origin FROM context_records WHERE kind='evidence'`).get();
      assert.equal(record?.origin, input_ref);
      assert.equal(record?.original, "reported");
      const continuation = z.object({ messages: z.array(z.object({ content: z.unknown() })) }).parse(JSON.parse(String(app.requests[1])));
      assert.deepEqual(z.array(z.unknown()).parse(continuation.messages[1]?.content)[0], signed);
      const results = z.array(z.object({ tool_use_id: z.string(), content: z.string() })).parse(continuation.messages[2]?.content);
      assert.deepEqual(results.map(r => r.tool_use_id), ["first", "again"]);
      for (const call of results) assert.equal(JSON.parse(call.content).record_ref, record?.id);
      assert.equal(withdrawn.reason, "not_withdrawable");
      assert.equal(app.state("reported"), "pending");
      assert.match(String(failure.notice), /finish_text/);
      assert.ok(String(failure.notice).includes(String(record?.id)));
      assert.equal((await app.post(session, finish, "premature")).reason, "not_finishable");
      assert.equal((await app.post(await app.create("Other"), finish)).reason, "not_finishable");
      assert.equal(app.state("reported"), "pending");
      const saved = await app.post(session, finish, "finish");
      assert.equal(saved.state, "finished");
      assert.deepEqual(saved.retained_refs, [record?.id]);
      assert.equal(saved.finished_input_ref, input_ref);
      assert.deepEqual(await app.post(session, finish, "finish"), saved);
      assert.equal((await app.post(session, finish)).state, "refused");
      assert.equal(app.db.prepare("SELECT count(*) n FROM context_records WHERE kind='evidence'").get()?.n, 1);
    }
    assert.equal((await app.result(session, "reported")).state, "no_reply");
    assert.deepEqual(await app.post(session, approve, "blocked"), refusal);
    assert.equal(app.db.prepare("SELECT count(*) n FROM account_bindings").get()?.n, 0);
    assert.equal((await app.post(session, approve, "fresh")).state, "active");
  });
}

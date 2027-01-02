import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { z } from "zod";
import { create_telegram_client } from "../../src/adapters/telegram/client.js";
import { poll_telegram } from "../../src/adapters/telegram/poll.js";
import { start_session_runtime } from "../../src/bootstrap/session-runtime.js";
import { run_outbox } from "../../src/delivery/outbox-worker.js";
import { open_database } from "../../src/store/db.js";
import { run_transaction } from "../../src/store/db-connection.js";
import { session_operations } from "../../src/tool_runtime/session.js";
import { markup, seed_topic_session_for_tests, build_topic_callback_for_tests } from "./topic-confirmation-fixture.js";
import { start_model_for_tests, tool } from "./watch-model-fixture.js";
import { create_core_fixture_for_tests, reserve_port_for_tests, run_entry_for_tests, wait_for_for_tests } from "./core-fixture.js";
import { chat_id, create_telegram_fixture_for_tests, telegram_callback_for_tests, telegram_message_for_tests,
  topic_id, user_id } from "./telegram-fixture.js";

test("the first two messages in a Topic reach Agent once across a restart", async t => {
  const tg = await create_telegram_fixture_for_tests(t);
  const f = await create_core_fixture_for_tests(t);
  const tools = { TOOL_RUNTIME_PORT: String(await reserve_port_for_tests()), TOOL_RUNTIME_TOKEN: randomUUID() };
  const env = { ...tg.env_for_database(f.db), ...tools };
  const core = await f.start(env);
  const model = await start_model_for_tests(t);
  const agent = run_entry_for_tests("src/bootstrap/main.ts", ["--roles=agent"], { ...tools, ...model.env, HRAFN_DB_PATH: f.db });
  t.after(async () => { agent.child.kill("SIGTERM"); await agent.finished; });
  await wait_for_for_tests(() => agent.stdout.includes("agent_ready"), 8000);
  async function send(id: number, text: string, thread = topic_id) {
    tg.updates.push(telegram_message_for_tests(id, text, { thread }));
    const request = await model.next(id - 1);
    const snapshot = JSON.parse(z.string().parse(request.body.messages[0]?.content));
    const inputs = z.array(z.object({ active: z.boolean(), text: z.string().optional() })).parse(snapshot.inputs);
    assert.deepEqual(inputs.filter(input => input.active).map(input => input.text), [text]);
    request.send([{ type: "text", text: `收到第 ${id} 句。` }], "end_turn");
    await wait_for_for_tests(() => tg.messages.size === id);
  }
  using db = new DatabaseSync(f.db, { readOnly: true });
  const sessions = db.prepare(`SELECT s.id,s.route_json,t.name,c.id scope_ref FROM trading_sessions s
    JOIN trading_systems t ON t.id=s.system_id JOIN conversation_scopes c ON c.session_id=s.id ORDER BY s.rowid`);
  const inbox = db.prepare("SELECT scope_id,semantic_status FROM inbox_events WHERE source_event_id=?");
  const no_trading_effects = () => {
    assert.equal(db.prepare("SELECT count(*) n FROM account_bindings").get()?.n, 0);
    assert.equal(db.prepare("SELECT count(*) n FROM proposal_decisions").get()?.n, 0);
  };

  await send(1, "先讨论趋势。");
  const original = sessions.all();
  assert.equal(original.length, 1);
  assert.ok(original[0]?.name);
  assert.equal(inbox.get("1")?.scope_id, original[0]?.scope_ref);

  await send(2, "再看看回撤。");
  await wait_for_for_tests(() => tg.calls.some(call => call.method === "getUpdates" && call.args.offset === 3));
  const second = inbox.get("2");
  assert.equal(second?.scope_id, original[0]?.scope_ref, "offset 3 must acknowledge a durable second input in the original scope");
  assert.equal(second?.semantic_status, "processed");
  const replies = [...tg.messages.values()];
  assert.equal(replies[1]?.message_thread_id, topic_id);
  assert.equal(replies[1]?.text, "收到第 2 句。");
  assert.equal(replies[1]?.reply_markup, undefined);
  assert.deepEqual(sessions.all(), original);
  assert.equal(db.prepare("SELECT count(*) n FROM trading_systems").get()?.n, 1);
  no_trading_effects();
  await wait_for_for_tests(() => db.prepare("SELECT count(*) n FROM outbox_messages WHERE status='sent'").get()?.n === 2);

  assert.equal(core.child.kill("SIGTERM"), true);
  assert.equal((await core.finished).status, 0);
  const after_restart = tg.calls.length;
  await f.start(env);
  await wait_for_for_tests(() => tg.calls.slice(after_restart).some(call => call.method === "getUpdates" && call.args.offset === 3));
  assert.deepEqual(inbox.get("2"), second);
  assert.equal(db.prepare("SELECT count(*) n FROM inbox_events").get()?.n, 2);
  assert.equal(db.prepare("SELECT count(*) n FROM outbox_messages WHERE status='sent'").get()?.n, 2);
  assert.equal(model.requests.length, 2);
  assert.equal(tg.messages.size, 2);
  const recovered = await f.cli(["result", `--request-id=${chat_id}:2`, "--scope", `session:${original[0]?.id}`,
    "--telegram-user", String(user_id)]);
  assert.equal(recovered.status, 0, recovered.stderr);
  assert.equal(JSON.parse(recovered.stdout).text, replies[1]?.text);

  const other_topic = topic_id + 1;
  await send(3, "另一个话题。", other_topic);
  const [first, other] = sessions.all();
  assert.deepEqual(first, original[0]);
  assert.ok(other?.name);
  assert.notEqual(other?.id, first?.id);
  assert.equal(inbox.get("3")?.scope_id, other?.scope_ref);
  const other_reply = [...tg.messages.values()][2];
  assert.equal(other_reply?.message_thread_id, other_topic);
  assert.equal(other_reply?.text, "收到第 3 句。");
  assert.equal(model.requests.length, 3);
  no_trading_effects();

  const { message, delivered, button } = topic_for_tests(tg, db);
  message(4, "请帮我绑定 demo-open");
  const request = await model.next(3);
  assert.ok(request.body.tools.some(({ name }) => name === "present_session_proposal"));
  request.send([tool("bind", "present_session_proposal", { draft: { kind: "account_bind", account_ref: "demo-open" } })]);
  const card = await delivered(/持仓和挂单，会影响/u);
  assert.match(String(card.args.text), /demo-open/u);
  assert.doesNotMatch(String(card.args.text), /\/(?:session|bind|system)\b/u);
  no_trading_effects();
  button(5, card);
  await delivered(/已独占 demo-open/u);
  assert.equal(db.prepare("SELECT session_id FROM account_bindings WHERE account_id='demo-open' AND status='active'").get()?.session_id, first?.id);
  assert.equal(db.prepare("SELECT count(*) n FROM proposal_decisions").get()?.n, 1);
});

test("Topic approval feedback identifies the original request and exact card after switching sessions", { timeout: 30_000 }, async t => {
  const tg = await create_telegram_fixture_for_tests(t);
  const app = await create_core_fixture_for_tests(t);
  const model = await start_model_for_tests(t);
  const tools = { TOOL_RUNTIME_PORT: String(await reserve_port_for_tests()), TOOL_RUNTIME_TOKEN: randomUUID() };
  const env = { ...tools, ...tg.env_for_database(app.db), HRAFN_PERSONAL_TELEGRAM: `781:${chat_id}:${user_id}` };
  const core = await app.start(env);
  app.launch({ ...tools, ...model.env }, undefined, "agent");

  const answer = (id: number, session: string, user = user_id) =>
    app.api(`/v1/results/${chat_id}:${id}?scope=session:${session}&telegram_user_id=${user}`);
  const receipt = z.object({ event_ref: z.uuid(), text: z.string(), reply_to: z.object({
    event_ref: z.uuid(), part: z.literal("reply"),
  }).optional() });
  async function read_result(id: number, session: string) {
    const response = await answer(id, session);
    assert.equal(response.status, 200);
    return receipt.parse(await response.json());
  }
  async function send_card(id: number, index: number, judgment: string, thread = topic_id) {
    tg.updates.push(telegram_message_for_tests(id, judgment, { thread }));
    const request = await model.next(index);
    request.send([tool(`arrangement-${id}`, "present_session_proposal", { independent: true,
      draft: { kind: "arrangement", arrangement: { judgment, capital: "不投入资金", risk: "仅记录讨论" } } })]);
    const find_card = () => [...tg.messages].find(([, args]) => String(args.text).includes(judgment));
    await wait_for_for_tests(() => !!find_card());
    const [remote, args] = find_card()!;
    assert.equal(args.message_thread_id, thread);
    const approve = markup.parse(args.reply_markup).inline_keyboard.flat().find(item => item.text === "确认");
    assert.ok(approve);
    return { remote, data: approve.callback_data };
  }
  function click_card(id: number, card: { remote: number; data: string }, thread = topic_id) {
    const update = telegram_callback_for_tests(id, user_id);
    const callback = update.callback_query;
    callback.data = card.data;
    callback.message.message_id = card.remote;
    callback.message.message_thread_id = thread;
    tg.updates.push(update);
  }
  const first = await send_card(101, 0, "记录甲方案");
  const second = await send_card(102, 1, "记录乙方案");
  const other = await send_card(103, 2, "记录相邻话题方案", topic_id + 1);
  const list = await app.api("/v1/sessions?navigation=1");
  assert.equal(list.status, 200);
  const { sessions } = z.object({ sessions: z.array(z.object({ session_ref: z.uuid() })) }).parse(await list.json());
  assert.equal(sessions.length, 2);
  async function read_messages(session: string) {
    const response = await app.api(`/v1/sessions/${session}/messages?limit=10`);
    assert.equal(response.status, 200);
    return z.object({ messages: z.array(z.object({ event_ref: z.uuid(), text: z.string() })) }).parse(await response.json()).messages;
  }
  const pages = await Promise.all(sessions.map(async ({ session_ref }) => ({ session_ref, messages: await read_messages(session_ref) })));
  const topic_page = pages.find(page => page.messages[0]?.text === "记录甲方案");
  const other_page = pages.find(page => page.messages[0]?.text === "记录相邻话题方案");
  assert.ok(topic_page && other_page);
  const { session_ref: topic, messages: original } = topic_page;
  const { session_ref: sibling, messages: sibling_page } = other_page;
  assert.deepEqual(original.map(event => event.text), ["记录甲方案", "记录乙方案"]);
  assert.deepEqual(sibling_page.map(event => event.text), ["记录相邻话题方案"]);

  // A cold Agent can leave a Topic input pending long enough for a receipt before its card.
  const cards = new Set([first.remote, second.remote, other.remote]);
  assert.equal(cards.size, 3);
  const receipts = new Map([...original, ...sibling_page].map(event => [
    `recover:withdraw_text:${event.event_ref}`, sibling_page.includes(event) ? topic_id + 1 : topic_id,
  ]));
  for (const [remote, args] of tg.messages) {
    if (cards.has(remote)) continue;
    const buttons = markup.parse(args.reply_markup).inline_keyboard.flat();
    assert.equal(buttons.length, 1);
    const action = buttons[0]!.callback_data;
    assert.ok(receipts.has(action));
    assert.equal(args.message_thread_id, receipts.get(action));
    assert.match(String(args.text), /收到.*放弃/u);
    receipts.delete(action);
  }
  using db = new DatabaseSync(app.db, { readOnly: true, timeout: 2000 });
  const decisions = db.prepare(`SELECT e.source_event_id update_id,e.kind,d.action,d.outcome
    FROM proposal_decisions d JOIN inbox_events e ON e.id=d.input_id ORDER BY e.source_event_id`);
  assert.deepEqual(decisions.all(), []);
  const follow = telegram_message_for_tests(104, "解释这张确认卡", { thread: topic_id });
  follow.message.message_id = 7104;
  const quoted_card = { ...follow.message, message_id: first.remote, from: { id: 781, is_bot: true } };
  const quoted_update = { ...follow, message: { ...follow.message, reply_to_message: quoted_card } };
  tg.updates.push(quoted_update);
  const text = "这张确认卡用于记录安排。";
  (await model.next(3)).send([{ type: "text", text }], "end_turn");
  const final_sends = () => tg.calls.filter(call => call.method === "sendMessage" && call.args.text === text);
  const get_quote = db.prepare(`SELECT e.id event_ref,e.kind,e.payload_json->>'reply_to' reply_to,
    e.payload_json->'dialogue_parent' dialogue_parent,m.status FROM inbox_events e
    LEFT JOIN outbox_messages m ON m.id=e.processing_json->>'message_ref'
    WHERE e.source='telegram:781' AND e.source_event_id='104'`);
  await wait_for_for_tests(() => get_quote.get()?.status === "sent");
  const quote = get_quote.get();
  assert.partialDeepStrictEqual(quote, { kind: "user_message", reply_to: String(first.remote), dialogue_parent: null });
  assert.deepEqual(decisions.all(), []);
  assert.equal(db.prepare("SELECT count(*) n FROM proposal_items WHERE approval_decision_id IS NOT NULL").get()?.n, 0);
  t.diagnostic(JSON.stringify({ source: "telegram:781", update_id: follow.update_id, message_id: follow.message.message_id,
    card_message_id: first.remote, quote, decisions: decisions.all(), sends: final_sends() }));
  assert.deepEqual(final_sends(), [{ method: "sendMessage", args: { chat_id: String(chat_id), message_thread_id: topic_id, text,
    reply_parameters: { message_id: follow.message.message_id, allow_sending_without_reply: true } } }]);

  const before_clicks = tg.messages.size;
  click_card(105, { ...first, remote: other.remote });
  click_card(106, second);
  click_card(107, first);
  await wait_for_for_tests(() => tg.messages.size === before_clicks + 3);
  const feedback = [...tg.messages.values()].slice(before_clicks);
  const [invalid, second_result, first_result] = await Promise.all([read_result(105, topic), read_result(106, topic), read_result(107, topic)]);
  assert.match(invalid.text, /原确认卡/u);
  assert.equal(invalid.reply_to, undefined);
  assert.equal(second_result.text, "已记录本次安排，未授权交易。");
  assert.equal(first_result.text, second_result.text);
  assert.ok(feedback.every(args => args.message_thread_id === topic_id));
  const refusals = feedback.filter(args => args.text === invalid.text);
  assert.deepEqual(refusals.map(args => args.reply_parameters), [undefined]);
  const approvals = feedback.filter(args => args.text === second_result.text);
  assert.deepEqual(new Set(approvals.map(args => args.reply_parameters)), new Set([
    { message_id: second.remote, allow_sending_without_reply: true },
    { message_id: first.remote, allow_sending_without_reply: true },
  ]));
  const accepted_decisions = decisions.all().filter(decision => decision.outcome === "accepted").map(row => ({ ...row }));
  assert.deepEqual(accepted_decisions, [
    { update_id: "106", kind: "user_callback", action: "approve", outcome: "accepted" },
    { update_id: "107", kind: "user_callback", action: "approve", outcome: "accepted" },
  ]);
  t.diagnostic(JSON.stringify({ source: "telegram:781", callbacks: [
    { update_id: 105, message_id: other.remote }, { update_id: 106, message_id: second.remote },
    { update_id: 107, message_id: first.remote },
  ], decisions: decisions.all(), sends: feedback.map(args => ({ method: "sendMessage", args })) }));
  assert.deepEqual(second_result.reply_to, { event_ref: original[1]!.event_ref, part: "reply" });
  assert.deepEqual(first_result.reply_to, { event_ref: original[0]!.event_ref, part: "reply" });
  assert.equal((await read_result(102, topic)).event_ref, second_result.reply_to?.event_ref);
  assert.equal((await answer(106, sibling)).status, 404);
  assert.equal((await answer(106, topic, 43)).status, 404);
  assert.deepEqual(await read_messages(sibling), sibling_page);

  assert.ok(core.child.kill("SIGTERM"));
  assert.equal((await core.finished).status, 0);
  const prior_sends = tg.calls.filter(call => call.method === "sendMessage").length;
  const prior_polls = tg.calls.length;
  await app.start(env);
  await wait_for_for_tests(() => tg.calls.slice(prior_polls).some(call => call.method === "getUpdates" && call.args.offset === 108));
  assert.deepEqual(await read_result(106, topic), second_result);
  assert.deepEqual(await read_result(107, topic), first_result);
  assert.deepEqual(await read_messages(topic), [...original, { event_ref: quote?.event_ref, text: follow.message.text }]);
  assert.equal(tg.calls.filter(call => call.method === "sendMessage").length, prior_sends);
  assert.equal(tg.messages.size, before_clicks + 3);
  t.diagnostic(JSON.stringify({ callback_restart_send_count: tg.calls.filter(call => call.method === "sendMessage").length - prior_sends }));
});

function topic_for_tests(tg: Awaited<ReturnType<typeof create_telegram_fixture_for_tests>>, db: DatabaseSync) {
  const path = z.string().parse(db.location());
  function seed(name: string, thread = topic_id, update = 1) {
    return seed_topic_session_for_tests(path, name, thread, user_id, update);
  }
  function intent(id: number, raw: string, command?: object, thread = topic_id, user = user_id) {
    const target = { channel: "telegram", chat_id: String(chat_id), topic: { kind: "topic", topic_id: String(thread) } };
    const session_ref = z.uuid().parse(db.prepare("SELECT id FROM trading_sessions WHERE route_json=?").get(JSON.stringify(target))?.id);
    const operation = command ? { kind: "command", session_ref, command } : { kind: "binding_status", session_ref };
    using writer = new DatabaseSync(path, { timeout: 1000 });
    const result = run_transaction(writer, "write", 1, undefined, () => session_operations.record_session_command.run(writer, {
      operation, now: Date.now(), request_id: String(id),
      origin: { channel: "telegram", source: `telegram:${tg.token.split(":")[0]}`, user_id: String(user), target, raw },
    }));
    assert.equal(result.kind, "receipt");
    return JSON.parse(result.json).result;
  }
  const bind = (id: number, account_ref = "demo-open") => intent(id, `想绑定 ${account_ref}`, { kind: "account_bind", account_ref });
  const unbind_account = (id: number, binding_ref: string) => intent(id, "我要解绑", { kind: "account_unbind", binding_ref });
  const lookup = (id: number, thread = topic_id, user = user_id) => intent(id, "我绑定了哪个账户？", undefined, thread, user);
  function message(id: number, text: string, thread = topic_id) {
    tg.updates.push(telegram_message_for_tests(id, text, { thread }));
  }
  async function delivered(pattern: RegExp, after = 0) {
    const find = () => [...tg.messages].find(([id, args]) => id > after && pattern.test(String(args.text)));
    await wait_for_for_tests(() => !!find());
    const match = find();
    assert.ok(match);
    const [id, args] = match;
    assert.equal(args.message_thread_id, topic_id);
    assert.equal(String(args.chat_id), String(chat_id));
    await wait_for_for_tests(() => !!db.prepare("SELECT 1 FROM outbox_messages WHERE status='sent' AND result_remote_message_id=?").get(String(id)));
    return { id, args };
  }
  function button(id: number, display: { id: number; args: Record<string, unknown> }, thread = topic_id, user = user_id) {
    const callback = telegram_callback_for_tests(id, user);
    const approve = markup.parse(display.args.reply_markup).inline_keyboard.flat().find(item => item.text === "确认");
    assert.ok(approve);
    callback.callback_query.data = approve.callback_data;
    callback.callback_query.message.message_id = display.id;
    callback.callback_query.message.message_thread_id = thread;
    tg.updates.push(callback);
  }
  return { seed, intent, bind, unbind_account, lookup, message, delivered, button };
}

test("Telegram only accepts the displayed button in its authorized Topic and replays it once", async (t) => {
  const tg = await create_telegram_fixture_for_tests(t);
  const f = await create_core_fixture_for_tests(t);
  const core = await f.start(tg.env_for_database(f.db));
  using db = new DatabaseSync(f.db, { readOnly: true });
  const { seed, intent, bind, unbind_account, message, delivered, button } = topic_for_tests(tg, db);
  tg.updates.push(telegram_message_for_tests(2, "无权限", { thread: topic_id + 1, user: 999 }));
  seed("topic-a");
  await wait_for_for_tests(() => tg.calls.some(call => call.method === "getUpdates" && call.args.offset === 3));
  assert.equal(db.prepare("SELECT 1 FROM inbox_events WHERE source_event_id='2'").get(), undefined);
  await delivered(/请选择.*账户/);
  const session = z.uuid().parse(db.prepare("SELECT id FROM trading_sessions").get()?.id);
  assert.equal(db.prepare("SELECT count(*) n FROM trading_systems").get()?.n, 1);
  bind(3);
  const display = await delivered(/持仓和挂单，会影响/);
  button(4, display, topic_id, 999);
  button(5, display, 1);
  button(6, { ...display, id: display.id + 42 });
  await delivered(/原确认卡/);
  assert.equal(db.prepare("SELECT count(*) n FROM proposal_decisions").get()?.n, 0);
  button(7, display);
  const reply = await delivered(/本话题已独占 demo-open（第 1 次绑定）。未授权交易。/u);
  const approved = db.prepare(`SELECT b.id,b.account_id,b.binding_generation,d.principal_json->>'$.id' actor,
    e.processing_json->>'$.result.binding_ref' receipt_ref FROM account_bindings b
    JOIN proposal_items i ON i.id=b.approval_item_id AND i.kind='account_bind'
    JOIN proposal_decisions d ON d.id=i.approval_decision_id AND d.outcome='accepted' AND d.action='approve'
    JOIN inbox_events e ON e.id=d.input_id AND e.source_event_id='7' WHERE b.session_id=? AND b.status='active'`).get(session);
  const binding = z.uuid().parse(approved?.id);
  assert.deepEqual({ ...approved }, { id: binding, account_id: "demo-open", binding_generation: 1, actor: String(user_id), receipt_ref: binding });
  assert.ok(!String(reply.args.text).includes(binding) && !String(reply.args.text).includes(session));
  const cli = await f.cli(["result", `--request-id=${chat_id}:7`, "--scope", `session:${session}`, "--telegram-user", String(user_id)]);
  assert.equal(cli.status, 0, cli.stderr);
  assert.equal(JSON.parse(cli.stdout).text, reply.args.text);
  intent(8, "首次设置趋势系统", { kind: "system_version", content: { trading_logic: "趋势", entry_exit_conditions: "观察回撤", position_management: "分批" } });
  button(9, await delivered(/首次确认系统/));
  const confirmed = await delivered(/已确认系统版本/);
  const version = z.uuid().parse(db.prepare("SELECT default_version_id FROM trading_sessions WHERE id=?").get(session)?.default_version_id);
  assert.equal(db.prepare("SELECT processing_json->>'$.result.version_ref' version FROM inbox_events WHERE source_event_id='9'").get()?.version, version);
  assert.ok(!String(confirmed.args.text).includes(version));
  unbind_account(10, binding);
  button(11, await delivered(/关闭新入场/));
  await delivered(/已释放/);
  assert.equal(db.prepare("SELECT status FROM account_bindings WHERE id=?").get(binding)?.status, "closed");
  core.child.kill("SIGTERM");
  await core.finished;
  const count = tg.messages.size;
  const restarted = await f.start(tg.env_for_database(f.db));
  bind(12, "demo-empty");
  const empty = await delivered(/合成快照为空/);
  assert.equal(tg.messages.size, count + 1);
  assert.equal(db.prepare("SELECT count(*) n FROM proposal_decisions").get()?.n, 3);
  assert.equal(db.prepare("SELECT count(*) n FROM system_versions").get()?.n, 1);
  assert.equal(db.prepare("SELECT count(*) n FROM account_bindings").get()?.n, 1);
  message(13, "我选 demo-empty");
  const notice = await delivered(/如果发错了，可以放弃这条消息。/u);
  const pending = z.uuid().parse(db.prepare("SELECT id FROM inbox_events WHERE source_event_id='13'").get()?.id);
  const action = `recover:withdraw_text:${pending}`;
  assert.doesNotMatch(String(notice.args.text), /\/withdraw/u);
  button(14, empty);
  const blocked = await delivered(/上一条消息还没处理完，这次确认没有生效。/u);
  assert.doesNotMatch(String(blocked.args.text), /\/withdraw/u);
  tg.updates.push(build_topic_callback_for_tests(tg, 15, notice.id, action, 43));
  await delivered(/不能放弃/);
  const cross_channel = await f.api(`/v1/sessions/${session}`, { method: "POST", id: "foreign",
    body: { kind: "withdraw_text", input_ref: pending } });
  assert.equal(z.object({ reason: z.string() }).parse(await cross_channel.json()).reason, "not_withdrawable");
  assert.equal(db.prepare("SELECT semantic_status FROM inbox_events WHERE id=?").get(pending)?.semantic_status, "pending");
  const refusal = db.prepare("SELECT processing_json FROM inbox_events WHERE source_event_id='14'").get();
  assert.partialDeepStrictEqual(JSON.parse(String(refusal?.processing_json)).result, { reason: "pending_text", pending_input_ref: pending });
  tg.updates.push(build_topic_callback_for_tests(tg, 16, notice.id, action));
  await delivered(/已放弃/);
  assert.equal(db.prepare("SELECT count(*) n FROM account_bindings").get()?.n, 1);
  const before_replay = tg.messages.size;
  restarted.child.kill("SIGTERM");
  assert.equal((await restarted.finished).status, 0);
  const last = Math.max(...tg.messages.keys());
  tg.updates.push(build_topic_callback_for_tests(tg, 17, notice.id, action));
  await f.start(tg.env_for_database(f.db));
  await delivered(/不能放弃/u, last);
  assert.equal(tg.messages.size, before_replay + 1);
  const original = await f.cli(["result", `--request-id=${chat_id}:14`, "--scope", `session:${session}`, "--telegram-user", String(user_id)]);
  assert.equal(original.status, 0, original.stderr);
  assert.equal(JSON.parse(original.stdout).text, blocked.args.text);
  button(18, empty);
  await delivered(/已独占 demo-empty/);
  assert.equal(db.prepare("SELECT count(*) n FROM account_bindings").get()?.n, 2);
});

test("Topic recovers a lost binding reply after SIGKILL and requires separate unbind approval", async t => {
  const tg = await create_telegram_fixture_for_tests(t);
  const f = await create_core_fixture_for_tests(t);
  const core = f.launch(tg.env_for_database(f.db), "src/bootstrap/role-process.ts");
  await wait_for_for_tests(() => core.stdout.includes('"kind":"core_ready"'));
  using db = new DatabaseSync(f.db, { readOnly: true });
  const { seed, bind, unbind_account, lookup, delivered, button } = topic_for_tests(tg, db);
  seed("recover");
  await delivered(/请选择/);
  bind(2);
  const display = await delivered(/持仓和挂单，会影响/);
  tg.hooks.set("sendMessage", (_call, response) => {
    tg.hooks.delete("sendMessage");
    response.destroy();
    return true;
  });
  button(3, display);
  const lost = db.prepare(`SELECT status,attempts FROM outbox_messages WHERE dedupe_key=
    (SELECT 'telegram:reply:'||id FROM inbox_events WHERE source_event_id='3')`);
  await wait_for_for_tests(() => lost.get()?.status === "response_lost");
  assert.ok(core.child.kill("SIGKILL"));
  assert.equal((await core.finished).signal, "SIGKILL");
  assert.equal(tg.messages.size, 2);
  await f.start(tg.env_for_database(f.db));
  button(4, display);
  const repeated = await delivered(/已处理/);
  const status = lookup(5);
  const bare = await delivered(/./, repeated.id);
  lookup(6);
  const current = await delivered(/./, bare.id);
  assert.equal(db.prepare("SELECT count(*) n FROM inbox_events WHERE semantic_status='pending'").get()?.n, 0);
  assert.doesNotMatch(String(repeated.args.text), /\/binding/u);
  const ref = z.uuid().parse(status.binding_ref);
  for (const status of [bare, current]) {
    assert.match(String(status.args.text), /当前绑定.*demo-open.*第 1 代/);
    assert.doesNotMatch(String(status.args.text), /\/unbind/u);
    assert.equal(status.args.reply_markup, undefined);
  }
  const binding = db.prepare("SELECT status FROM account_bindings WHERE id=?");
  assert.equal(binding.get(ref)?.status, "active");
  tg.updates.push(telegram_message_for_tests(7, "当前绑定？", { thread: topic_id, user: 999 }),
    telegram_message_for_tests(8, "当前绑定？", { thread: topic_id, chat: -999 }));
  seed("other", topic_id + 1, 9);
  lookup(10, topic_id + 1);
  await wait_for_for_tests(() => [...tg.messages.values()].some(m => m.message_thread_id === topic_id + 1 && /未绑定/.test(String(m.text))));
  await wait_for_for_tests(() => tg.calls.some(call => call.method === "getUpdates" && call.args.offset === 9));
  assert.equal(db.prepare("SELECT count(*) n FROM inbox_events WHERE source_event_id IN ('7','8')").get()?.n, 0);
  assert.equal([...tg.messages.values()].filter(m => m.message_thread_id === topic_id + 1
    && (String(m.text).includes(ref) || /当前绑定 demo-open/u.test(String(m.text)))).length, 0);
  unbind_account(11, ref);
  const unbind = await delivered(/关闭新入场/);
  assert.match(String(unbind.args.text), /解除本话题与 demo-open 的绑定/u);
  assert.ok(!String(unbind.args.text).includes(ref));
  const sealed = db.prepare(`SELECT i.intent_json->>'$.binding_ref' binding_ref FROM outbox_messages o
    JOIN proposal_view_items v ON v.view_id=o.view_id JOIN proposal_items i ON i.id=v.item_id
    WHERE o.result_remote_message_id=? AND i.kind='account_unbind'`).get(String(unbind.id));
  assert.equal(sealed?.binding_ref, ref);
  assert.equal(binding.get(ref)?.status, "active");
  const before_release = tg.calls.length;
  tg.hooks.set("sendMessage", async () => {
    tg.hooks.delete("sendMessage");
    lookup(13);
    button(14, unbind);
    await wait_for_for_tests(() => binding.get(ref)?.status === "closed", 3000);
    return false;
  });
  button(12, display);
  await delivered(/已处理/, unbind.id);
  const released = await delivered(/已释放/);
  assert.equal(binding.get(ref)?.status, "closed");
  lookup(15);
  const empty = await delivered(/未绑定/, released.id);
  assert.equal(db.prepare(`SELECT count(*) n FROM inbox_events e JOIN outbox_messages o
    ON o.id=json_extract(e.processing_json,'$.message_ref') WHERE e.source_event_id IN ('13','14') AND o.status='cancelled'`).get()?.n, 2);
  assert.equal(tg.calls.slice(before_release).filter(c => c.method === "sendMessage" && /本话题当前绑定|仍.*占用/.test(String(c.args.text))).length, 0);
  assert.ok(!String(empty.args.text).includes(ref));
  assert.equal(tg.calls.filter(c => c.method === "sendMessage" && /已独占/.test(String(c.args.text))).length, 1);
  assert.equal(lost.get()?.status, "response_lost");
  assert.equal(lost.get()?.attempts, 1);
});

test("Topic drops a queued binding lookup when the requesting user loses access", async t => {
  const tg = await create_telegram_fixture_for_tests(t);
  const f = await create_core_fixture_for_tests(t);
  const core = await f.start(tg.env_for_database(f.db));
  using db = new DatabaseSync(f.db, { readOnly: true });
  const { seed, bind, lookup, delivered, button } = topic_for_tests(tg, db);
  seed("access");
  bind(2);
  button(3, await delivered(/持仓和挂单，会影响/));
  const active = await delivered(/已独占/);
  tg.hooks.set("sendMessage", (_call, response) => {
    tg.hooks.delete("sendMessage");
    response.writeHead(429).end(JSON.stringify({ ok: false, error_code: 429, parameters: { retry_after: 2 } }));
    return true;
  });
  lookup(4);
  const queued_lookup = db.prepare(`SELECT status,attempts FROM outbox_messages WHERE dedupe_key=
    (SELECT 'telegram:reply:'||id FROM inbox_events WHERE source_event_id='4')`);
  await wait_for_for_tests(() => queued_lookup.get()?.attempts === 1 && queued_lookup.get()?.status === "queued");
  core.child.kill("SIGTERM");
  assert.equal((await core.finished).status, 0);
  await f.start({ ...tg.env_for_database(f.db), TELEGRAM_ALLOWED_USER_IDS: "43" });
  lookup(5, topic_id, 43);
  await delivered(/当前绑定.*demo-open/, active.id);
  await wait_for_for_tests(() => ["sent", "cancelled"].includes(String(queued_lookup.get()?.status)));
  assert.equal([...tg.messages.values()].filter(m => /当前绑定.*demo-open/.test(String(m.text))).length, 1);
  assert.equal(queued_lookup.get()?.status, "cancelled");
});

for (const revoked of [true, false]) {
  test(`Topic rechecks rate-limited Session replies after restart (sender ${revoked ? "revoked" : "allowed"})`, async t => {
    const tg = await create_telegram_fixture_for_tests(t);
    const f = await create_core_fixture_for_tests(t);
    const core = f.launch(tg.env_for_database(f.db), "src/bootstrap/role-process.ts");
    await wait_for_for_tests(() => core.stdout.includes('"kind":"core_ready"'));
    using db = new DatabaseSync(f.db, { readOnly: true });
    const { seed, bind, unbind_account, lookup, delivered, button } = topic_for_tests(tg, db);
    seed("original");
    await delivered(/请选择.*账户/u);
    const original = z.uuid().parse(db.prepare("SELECT id FROM trading_sessions").get()?.id);
    bind(2);
    button(3, await delivered(/持仓和挂单，会影响/u));
    const binding = await delivered(/已独占/u);
    const ref = z.uuid().parse(db.prepare("SELECT id FROM account_bindings").get()?.id);
    unbind_account(4, ref);
    const unbind = await delivered(/关闭新入场/u, binding.id);

    const requests = [
      { id: 6, thread: topic_id, reply: /已处理/u },
      { id: 7, thread: topic_id, reply: /持仓和挂单，会影响/u },
      { id: 8, thread: topic_id, reply: /原确认卡/u },
      { id: 9, thread: topic_id, reply: /可以放弃这条消息/u },
      { id: 10, thread: topic_id + 1, reply: /可以放弃这条消息/u },
    ];
    const release_notice = /已释放 demo-open（第 1 次绑定）。持仓和挂单保留，重新绑定需要另行确认。/u;
    const inbox_history = db.prepare(`SELECT id,payload_json,principal_json,processing_json,semantic_status
      FROM inbox_events WHERE CAST(source_event_id AS INTEGER) BETWEEN 6 AND 10 ORDER BY seq, id`);
    const outbox_history = db.prepare(`SELECT o.id,o.content_json,o.target_snapshot_json,o.dedupe_key FROM outbox_messages o
      JOIN inbox_events e ON o.dedupe_key IN ('telegram:reply:'||e.id,'telegram:pending:'||e.id)
      WHERE CAST(e.source_event_id AS INTEGER) BETWEEN 6 AND 10 ORDER BY CAST(e.source_event_id AS INTEGER)`);
    const reply_status = db.prepare("SELECT status,attempts FROM outbox_messages WHERE id=?");
    const release_status = db.prepare("SELECT status,attempts FROM outbox_messages WHERE dedupe_key LIKE 'binding:closed:%'");
    const rate_limited = new Set<string>();
    tg.hooks.set("sendMessage", ({ args }, response) => {
      const text = String(args.text);
      const key = JSON.stringify([args.message_thread_id, text]);
      if (rate_limited.has(key) || (!release_notice.test(text) && !requests.some(r => r.reply.test(text)))) return false;
      rate_limited.add(key);
      response.writeHead(429).end(JSON.stringify({ ok: false, error_code: 429, parameters: { retry_after: 4 } }));
      return true;
    });
    button(5, unbind);
    await wait_for_for_tests(() => db.prepare("SELECT status FROM account_bindings WHERE id=?").get(ref)?.status === "closed");
    const data = z.string().parse(markup.parse(unbind.args.reply_markup).inline_keyboard[0]?.[0]?.callback_data);
    const repeated = build_topic_callback_for_tests(tg, 6, unbind.id, data);
    const forged = build_topic_callback_for_tests(tg, 8, unbind.id, data);
    forged.callback_query.message.message_id += 999;
    tg.updates.push(repeated);
    await wait_for_for_tests(() => !!db.prepare("SELECT 1 FROM inbox_events WHERE source_event_id='6'").get());
    const proposal = bind(7);
    const updates = [repeated, forged, telegram_message_for_tests(9, "误发测试", { thread: topic_id }),
      telegram_message_for_tests(10, "另一个话题", { thread: topic_id + 1 })];
    tg.updates.push(...updates.slice(1));
    const queued = (row: ReturnType<typeof reply_status.get>) => row?.status === "queued" && row.attempts === 1;
    await wait_for_for_tests(() => {
      const history = outbox_history.all();
      return history.length === requests.length && history.every(row => queued(reply_status.get(z.uuid().parse(row.id)))) && queued(release_status.get());
    });
    assert.equal(rate_limited.size, requests.length + 1);
    assert.equal(db.prepare("SELECT status FROM account_bindings WHERE id=?").get(ref)?.status, "closed");
    const original_inbox = inbox_history.all();
    const original_outbox = outbox_history.all();
    assert.equal(core.child.kill("SIGKILL"), true);
    assert.equal((await core.finished).signal, "SIGKILL");
    const sent_before_restart = tg.messages.size;
    const calls_before_restart = tg.calls.length;
    tg.updates.length = 0;
    tg.hooks.delete("sendMessage");

    const restarted = await f.start(revoked ? { ...tg.env_for_database(f.db), TELEGRAM_ALLOWED_USER_IDS: "43" } : tg.env_for_database(f.db));
    lookup(11, topic_id, 43);
    await delivered(/本话题当前未绑定/u);
    const terminal = (row: ReturnType<typeof reply_status.get>) => row?.status === "sent" || row?.status === "cancelled";
    await wait_for_for_tests(() => original_outbox.every(row => terminal(reply_status.get(z.uuid().parse(row.id)))));
    const released = await delivered(release_notice);
    assert.ok(!String(released.args.text).includes(ref));
    const closed = db.prepare(`SELECT b.id FROM account_bindings b JOIN outbox_messages o ON o.dedupe_key='binding:closed:'||b.unbind_item_id
      WHERE b.session_id=? AND b.status='closed' AND o.result_remote_message_id=?`).get(original, String(released.id));
    assert.equal(closed?.id, ref);
    const received = [...tg.messages.values()].slice(sent_before_restart).filter(m => requests.some(r => r.reply.test(String(m.text))));
    assert.equal(received.length, revoked ? 0 : requests.length, "rate-limited Session replies delivered after restart");
    const retried = tg.calls.slice(calls_before_restart).filter(c => c.method === "sendMessage" && requests.some(r => r.reply.test(String(c.args.text))));
    assert.equal(retried.length, received.length);
    for (const [index, row] of original_outbox.entries()) {
      const request = requests[index];
      assert.ok(request);
      assert.equal(reply_status.get(z.uuid().parse(row.id))?.status, revoked ? "cancelled" : "sent");
      if (revoked) continue;
      const reply = received.find(m => m.message_thread_id === request.thread && request.reply.test(String(m.text)));
      assert.ok(reply);
      assert.equal(reply.message_thread_id, request.thread);
      assert.equal(String(reply.chat_id), String(chat_id));
      assert.equal(reply.text, JSON.parse(String(row.content_json)).text);
      if (request.id >= 9) {
        const input = db.prepare("SELECT id FROM inbox_events WHERE source_event_id=?").get(String(request.id));
        assert.equal(markup.parse(reply.reply_markup).inline_keyboard[0]?.[0]?.callback_data, `recover:withdraw_text:${input?.id}`);
      }
      if (request.id === 7) assert.equal(markup.parse(reply.reply_markup).inline_keyboard[0]?.length, 3);
    }
    assert.deepEqual(inbox_history.all(), original_inbox);
    assert.deepEqual(outbox_history.all(), original_outbox);

    assert.equal(restarted.child.kill("SIGTERM"), true);
    assert.equal((await restarted.finished).status, 0);
    const before_replay = tg.calls.length;
    tg.updates.splice(0, tg.updates.length, ...updates);
    await f.start(tg.env_for_database(f.db));
    await wait_for_for_tests(() => tg.calls.slice(before_replay).some(c => c.method === "getUpdates" && c.args.offset === 11));
    assert.deepEqual(bind(7), proposal);
    const last = Math.max(...tg.messages.keys());
    assert.equal(lookup(12, topic_id, 43).session_ref, original);
    const fresh = await delivered(/本话题当前未绑定/u, last);
    assert.doesNotMatch(String(fresh.args.text), /\/bind/u);
    assert.deepEqual(inbox_history.all(), original_inbox);
    assert.deepEqual(outbox_history.all(), original_outbox);
    assert.equal(tg.calls.slice(before_replay).filter(c => c.method === "sendMessage").length, 1);
    assert.equal(db.prepare("SELECT count(*) n FROM trading_sessions").get()?.n, 2);
  });
}

test("Topic cancels queued Session replies when their bot or Topic route changes", async t => {
  const tg = await create_telegram_fixture_for_tests(t);
  const next_bot = await create_telegram_fixture_for_tests(t, 782);
  const f = await create_core_fixture_for_tests(t);
  const core = await f.start(tg.env_for_database(f.db));
  using db = new DatabaseSync(f.db, { readOnly: true });
  const { seed, message, delivered } = topic_for_tests(tg, db);
  seed("original");
  await delivered(/请选择.*账户/u);
  const reply = db.prepare(`SELECT o.status,o.attempts FROM inbox_events e JOIN outbox_messages o
    ON o.dedupe_key IN ('telegram:reply:'||e.id,'telegram:pending:'||e.id) WHERE e.source_event_id=?`);
  function limit_next_send(fixture: typeof tg) {
    fixture.hooks.set("sendMessage", (_call, response) => {
      fixture.hooks.delete("sendMessage");
      response.writeHead(429).end(JSON.stringify({ ok: false, error_code: 429, parameters: { retry_after: 2 } }));
      return true;
    });
  }
  async function wait_for_retry(request: string) {
    await wait_for_for_tests(() => reply.get(request)?.status === "queued" && reply.get(request)?.attempts === 1);
  }
  async function wait_for_terminal(request: string) {
    await wait_for_for_tests(() => ["sent", "cancelled"].includes(String(reply.get(request)?.status)));
    assert.equal(reply.get(request)?.status, "cancelled");
  }

  limit_next_send(tg);
  message(2, "再解释一下");
  await wait_for_retry("2");
  assert.equal(core.child.kill("SIGTERM"), true);
  assert.equal((await core.finished).status, 0);
  const rotated = await f.start(next_bot.env_for_database(f.db));
  await wait_for_terminal("2");
  assert.equal(next_bot.calls.filter(c => c.method === "sendMessage").length, 0);
  assert.equal(next_bot.messages.size, 0);

  limit_next_send(next_bot);
  next_bot.updates.push(telegram_message_for_tests(3, "待处理文本", { thread: topic_id }));
  await wait_for_retry("3");
  assert.equal(rotated.child.kill("SIGTERM"), true);
  assert.equal((await rotated.finished).status, 0);
  const moved = topic_id + 1;
  using writer = new DatabaseSync(f.db);
  assert.equal(writer.prepare("UPDATE trading_sessions SET route_json=json_set(route_json,'$.topic.topic_id',?)")
    .run(String(moved)).changes, 1);
  const before_restart = next_bot.calls.length;
  await f.start(next_bot.env_for_database(f.db));
  await wait_for_terminal("3");
  assert.equal(next_bot.calls.slice(before_restart).filter(c => c.method === "sendMessage").length, 0);
  assert.equal(next_bot.messages.size, 0);
  next_bot.updates.push(telegram_message_for_tests(4, "继续讨论", { thread: moved }));
  await wait_for_for_tests(() => reply.get("4")?.status === "sent");
  const [lookup] = next_bot.messages.values();
  assert.equal(lookup?.message_thread_id, moved);
  assert.match(String(lookup?.text), /可以放弃这条消息/u);
  assert.equal(markup.parse(lookup?.reply_markup).inline_keyboard.flat().length, 1);
});

for (const state of ["closing", "active"] as const) {
  test(`Topic suppresses a rate-limited ${state} notice after release and rebinding`, async t => {
    const tg = await create_telegram_fixture_for_tests(t);
    const f = await create_core_fixture_for_tests(t);
    await using sessions = await start_session_runtime(f.db);
    const store = await open_database(f.db);
    using db = new DatabaseSync(f.db, { readOnly: true });
    const client = create_telegram_client(tg.token, tg.api_base);
    const access = { source: `telegram:${tg.token.split(":")[0]}`, chats: new Set([String(chat_id)]), users: new Set([String(user_id)]) };
    const shutdown = new AbortController();
    const loops = [poll_telegram(store, client, access, { connected: false, last_poll_at: null }, sessions, shutdown.signal),
      run_outbox(store, client, access, shutdown.signal)];
    const { seed, bind, unbind_account, lookup, delivered, button } = topic_for_tests(tg, db);
    const stale = state === "closing" ? /解绑处理中，demo-open（第 1 次绑定）仍由本话题占用/u : /已独占 demo-open（第 1 次绑定）/u;
    const notice = db.prepare(`SELECT o.status,o.next_attempt_at,json_extract(e.processing_json,'$.result.state') state
      FROM inbox_events e JOIN outbox_messages o ON o.id=json_extract(e.processing_json,'$.message_ref')
      WHERE e.source_event_id=?`);
    const request = state === "closing" ? "6" : "3";
    let rate_limited: string | undefined;
    tg.hooks.set("sendMessage", ({ args }, response) => {
      if (!stale.test(String(args.text))) return false;
      rate_limited = String(args.text);
      tg.hooks.delete("sendMessage");
      response.writeHead(429).end(JSON.stringify({ ok: false, error_code: 429, parameters: { retry_after: 2 } }));
      return true;
    });
    try {
      seed("retry");
      bind(2);
      const first = await delivered(/持仓和挂单，会影响/);
      button(3, first);
      if (state === "closing") await delivered(/已独占 demo-open（第 1 次绑定）/);
      else await wait_for_for_tests(() => notice.get(request)?.status === "queued" && rate_limited !== undefined);
      lookup(4);
      const active = await delivered(/当前绑定.*demo-open/);
      assert.doesNotMatch(String(active.args.text), /\/unbind/u);
      unbind_account(5, z.uuid().parse(db.prepare("SELECT id FROM account_bindings").get()?.id));
      button(6, await delivered(/关闭新入场/));
      await wait_for_for_tests(() => notice.get("6")?.state === "closing" && notice.get(request)?.status === "queued"
        && rate_limited !== undefined);
      const retry_at = z.int().parse(notice.get(request)?.next_attempt_at);
      if (state === "closing") {
        lookup(7);
        const closing = await delivered(/仍占用/);
        assert.doesNotMatch(String(closing.args.text), /\/unbind /);
      }
      loops.push(sessions.run_unbindings(shutdown.signal));
      const released = await delivered(/已释放 demo-open（第 1 次绑定）/);
      bind(8);
      button(9, await delivered(/持仓和挂单，会影响/, released.id));
      await delivered(/已独占 demo-open（第 2 次绑定）/);
      assert.ok(Date.now() < retry_at, "the second binding must arrive before the retry");
      await wait_for_for_tests(() => Date.now() >= retry_at && ["sent", "cancelled"].includes(String(notice.get(request)?.status)));
      const late = [...tg.messages].filter(([id, args]) => id > released.id && stale.test(String(args.text)));
      assert.equal(late.length, 0, "late first-generation notices");
      assert.equal(tg.calls.filter(c => c.method === "sendMessage" && c.args.text === rate_limited).length, 1);
      assert.equal(notice.get(request)?.status, "cancelled");
      assert.equal(notice.get("3")?.state, "active");
      assert.equal(notice.get("6")?.state, "closing");
      assert.deepEqual(db.prepare("SELECT status,binding_generation FROM account_bindings ORDER BY binding_generation").all()
        .map(r => [r.status, r.binding_generation]), [["closed", 1], ["active", 2]]);
    } finally {
      shutdown.abort();
      await Promise.allSettled(loops);
      await store.close();
    }
  });
}

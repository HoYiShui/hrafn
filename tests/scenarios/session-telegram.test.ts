import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { z } from "zod";
import { create_core_fixture_for_tests, wait_for_for_tests } from "./core-fixture.js";
import { chat_id, create_telegram_fixture_for_tests, telegram_callback_for_tests, telegram_message_for_tests,
  topic_id, user_id } from "./telegram-fixture.js";

const markup = z.object({ inline_keyboard: z.array(z.array(z.object({ text: z.string(), callback_data: z.string().max(64) }))) });

test("a second /session in the same Topic records a reply without creating another Session", async t => {
  const tg = await create_telegram_fixture_for_tests(t);
  const f = await create_core_fixture_for_tests(t);
  const core = await f.start(tg.env);
  using db = new DatabaseSync(f.db, { readOnly: true });
  const sessions = db.prepare(`SELECT s.id,s.route_json,t.name,c.id scope_ref FROM trading_sessions s
    JOIN trading_systems t ON t.id=s.system_id JOIN conversation_scopes c ON c.session_id=s.id ORDER BY t.name`);
  const inbox = db.prepare("SELECT scope_id,semantic_status FROM inbox_events WHERE source_event_id=?");
  const no_trading_effects = () => {
    assert.equal(db.prepare("SELECT count(*) n FROM account_bindings").get()?.n, 0);
    assert.equal(db.prepare("SELECT count(*) n FROM proposal_decisions").get()?.n, 0);
  };

  tg.updates.push(telegram_message_for_tests(1, "/session first", { thread: topic_id }));
  await wait_for_for_tests(() => tg.messages.size === 1);
  const original = sessions.all();
  assert.equal(original.length, 1);
  assert.equal(original[0]?.name, "first");

  tg.updates.push(telegram_message_for_tests(2, "/session accidental", { thread: topic_id }));
  await wait_for_for_tests(() => tg.calls.some(call => call.method === "getUpdates" && call.args.offset === 3));
  const second = inbox.get("2");
  assert.equal(second?.scope_id, original[0]?.scope_ref, "offset 3 must acknowledge a durable second input in the original scope");
  assert.equal(second?.semantic_status, "processed");
  await wait_for_for_tests(() => tg.messages.size === 2);
  const replies = [...tg.messages.values()];
  assert.equal(replies[1]?.message_thread_id, topic_id);
  assert.match(String(replies[1]?.text), /已存在.*first/u);
  assert.equal(replies[1]?.reply_markup, undefined);
  assert.deepEqual(sessions.all(), original);
  assert.equal(db.prepare("SELECT count(*) n FROM trading_systems").get()?.n, 1);
  no_trading_effects();
  await wait_for_for_tests(() => db.prepare("SELECT count(*) n FROM outbox_messages WHERE status='sent'").get()?.n === 2);

  assert.equal(core.child.kill("SIGTERM"), true);
  assert.equal((await core.finished).status, 0);
  const after_restart = tg.calls.length;
  await f.start(tg.env);
  await wait_for_for_tests(() => tg.calls.slice(after_restart).some(call => call.method === "getUpdates" && call.args.offset === 3));
  assert.deepEqual(inbox.get("2"), second);
  assert.equal(db.prepare("SELECT count(*) n FROM inbox_events").get()?.n, 2);
  assert.equal(db.prepare("SELECT count(*) n FROM outbox_messages").get()?.n, 2);
  assert.equal(tg.messages.size, 2);
  const recovered = await f.cli(["result", `--request-id=${chat_id}:2`, "--scope", `session:${original[0]?.id}`,
    "--telegram-user", String(user_id)]);
  assert.equal(recovered.status, 0, recovered.stderr);
  assert.equal(JSON.parse(recovered.stdout).text, replies[1]?.text);

  const other_topic = topic_id + 1;
  tg.updates.push(telegram_message_for_tests(3, "/session other", { thread: other_topic }));
  await wait_for_for_tests(() => tg.messages.size === 3);
  const [first, other] = sessions.all();
  assert.deepEqual(first, original[0]);
  assert.equal(other?.name, "other");
  assert.notEqual(other?.id, first?.id);
  assert.equal(inbox.get("3")?.scope_id, other?.scope_ref);
  const other_reply = [...tg.messages.values()][2];
  assert.equal(other_reply?.message_thread_id, other_topic);
  assert.match(String(other_reply?.text), /请选择.*账户/u);
  assert.equal([...tg.messages.values()].filter(reply => /已存在/u.test(String(reply.text))).length, 1);
  no_trading_effects();
});

test("Telegram only accepts the displayed button in its authorized Topic and replays it once", async (t) => {
  const tg = await create_telegram_fixture_for_tests(t);
  const f = await create_core_fixture_for_tests(t);
  const core = await f.start(tg.env);
  using db = new DatabaseSync(f.db, { readOnly: true });
  function message(id: number, text: string, thread = topic_id) {
    tg.updates.push(telegram_message_for_tests(id, text, { thread }));
  }
  async function delivered(pattern: RegExp) {
    const find = () => [...tg.messages].find(([, args]) => pattern.test(String(args.text)));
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
  tg.updates.push(telegram_message_for_tests(1, "/session forbidden", { thread: topic_id, user: 999 }));
  message(2, "/session topic-a");
  await delivered(/请选择.*账户/);
  const session = z.uuid().parse(db.prepare("SELECT id FROM trading_sessions").get()?.id);
  assert.equal(db.prepare("SELECT count(*) n FROM trading_systems").get()?.n, 1);
  message(3, "/bind demo-open");
  const display = await delivered(/持仓和挂单，会影响/);
  button(4, display, topic_id, 999);
  button(5, display, 1);
  button(6, { ...display, id: display.id + 42 });
  await delivered(/原展示/);
  assert.equal(db.prepare("SELECT count(*) n FROM proposal_decisions").get()?.n, 0);
  button(7, display);
  const reply = await delivered(/已独占/);
  const binding = z.uuid().parse(db.prepare("SELECT id FROM account_bindings WHERE session_id=?").get(session)?.id);
  assert.ok(String(reply.args.text).includes(binding));
  const cli = await f.cli(["result", `--request-id=${chat_id}:7`, "--scope", `session:${session}`, "--telegram-user", String(user_id)]);
  assert.equal(cli.status, 0, cli.stderr);
  assert.equal(JSON.parse(cli.stdout).text, reply.args.text);
  message(8, '/system {"trading_logic":"趋势","entry_exit_conditions":"观察回撤","position_management":"分批"}');
  button(9, await delivered(/首次确认系统/));
  await delivered(/已确认系统版本/);
  message(10, `/unbind ${binding}`);
  button(11, await delivered(/关闭新入场/));
  await delivered(/已释放/);
  assert.equal(db.prepare("SELECT status FROM account_bindings WHERE id=?").get(binding)?.status, "closed");
  core.child.kill("SIGTERM");
  await core.finished;
  const count = tg.messages.size;
  message(12, "/bind demo-empty");
  const restarted = await f.start(tg.env);
  const empty = await delivered(/合成快照为空/);
  assert.equal(tg.messages.size, count + 1);
  assert.equal(db.prepare("SELECT count(*) n FROM proposal_decisions").get()?.n, 3);
  assert.equal(db.prepare("SELECT count(*) n FROM system_versions").get()?.n, 1);
  assert.equal(db.prepare("SELECT count(*) n FROM account_bindings").get()?.n, 1);
  message(13, "我选 demo-empty");
  const notice = await delivered(/普通文本尚未处理/);
  assert.match(String(notice.args.text), /\/withdraw /);
  button(14, empty);
  const blocked = await delivered(/前序文本/);
  const pending = z.uuid().parse(db.prepare("SELECT id FROM inbox_events WHERE source_event_id='13'").get()?.id);
  assert.ok(String(blocked.args.text).includes(`/withdraw ${pending}`));
  const attempt = `/withdraw ${pending}`;
  tg.updates.push(telegram_message_for_tests(15, attempt, { thread: topic_id, user: 43 }));
  await delivered(/不能放弃/);
  const cross_channel = await f.api(`/v1/sessions/${session}`, { method: "POST", id: "foreign",
    body: { kind: "withdraw_text", input_ref: pending } });
  assert.equal(z.object({ reason: z.string() }).parse(await cross_channel.json()).reason, "not_withdrawable");
  assert.equal(db.prepare("SELECT semantic_status FROM inbox_events WHERE id=?").get(pending)?.semantic_status, "pending");
  message(16, attempt);
  await delivered(/已放弃/);
  assert.equal(db.prepare("SELECT count(*) n FROM account_bindings").get()?.n, 1);
  const before_replay = tg.messages.size;
  restarted.child.kill("SIGTERM");
  assert.equal((await restarted.finished).status, 0);
  message(17, "/withdraw all");
  await f.start(tg.env);
  await delivered(/格式有误/);
  assert.equal(tg.messages.size, before_replay + 1);
  const original = await f.cli(["result", `--request-id=${chat_id}:14`, "--scope", `session:${session}`, "--telegram-user", String(user_id)]);
  assert.equal(original.status, 0, original.stderr);
  assert.equal(JSON.parse(original.stdout).text, blocked.args.text);
  button(18, empty);
  await delivered(/已独占 demo-empty/);
  assert.equal(db.prepare("SELECT count(*) n FROM account_bindings").get()?.n, 2);
});

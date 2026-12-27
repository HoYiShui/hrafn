import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { z } from "zod";
import { parse_telegram_input } from "../../src/adapters/telegram/protocol.js";
import { client_scope_operations } from "../../src/runtime/client-scopes.js";
import { wait_for_for_tests } from "./core-fixture.js";
import { chat_id, telegram_callback_for_tests, telegram_message_for_tests, topic_id, user_id } from "./telegram-fixture.js";
import { watch_topic_for_tests } from "./watch-fixture.js";
import { get_pending_callback_for_tests } from "./topic-confirmation-fixture.js";

const confirmation = z.object({ kind: z.string(), args: z.looseObject({ view_ref: z.uuid() }) });
const order_display = z.object({ proposal_ref: z.uuid(), approve: confirmation.extend({ args: z.object({
  view_ref: z.uuid(), item_refs: z.array(z.uuid()),
}) }) });
const markup = z.looseObject({ inline_keyboard: z.array(z.array(z.looseObject({ text: z.string(), callback_data: z.string() }))) });
const receipt = z.object({ kind: z.literal("session_command"), result: z.looseObject({ state: z.string() }) });
const message_id = 9100;
const bot = { id: 781, is_bot: true, first_name: "Synthetic Bot", username: "compat_fixture_bot" };

const bind_account_for_tests = async (post: (body: object) => Promise<Record<string, unknown>>) => {
  const display = z.object({ approve: confirmation }).parse(await post({ kind: "account_bind", account_ref: "demo-open" }));
  return z.uuid().parse((await post(display.approve)).binding_ref);
};

function build_order_for_tests(market: string, binding_ref: string, system_version_ref: string) {
  return { action: "place", account_ref: "demo-open", binding_ref, system_version_ref, market, side: "buy",
    position_effect: "reduce", quantity: { kind: "absolute", quantity: "0.125", unit: "base" },
    method: { kind: "market" }, protections: [], account_impact: "未知" };
}

function insert_legacy_view_for_tests(db: DatabaseSync, view: { view_ref: string; proposal_ref: string; item_ref: string;
  session_ref: string; display: object; basis: object; now: number }) {
  const { view_ref, proposal_ref, item_ref, session_ref, display, basis, now } = view;
  db.prepare(`INSERT INTO proposal_views (id,proposal_id,session_id,revision,display_json,calculation_basis_json,
    replacement_map_json,schema_version,created_at) VALUES (?,?,?,1,?,?,'[]',1,?)`)
    .run(view_ref, proposal_ref, session_ref, JSON.stringify(display), JSON.stringify(basis), now);
  db.prepare("INSERT INTO proposal_view_items (view_id,item_id,proposal_id,session_id,ordinal) VALUES (?,?,?,?,0)")
    .run(view_ref, item_ref, proposal_ref, session_ref);
  db.prepare("UPDATE proposal_views SET sealed_at=created_at WHERE id=?").run(view_ref);
}

async function replay_reject_button_for_tests(t: TestContext, timing: "after_receipt" | "before_receipt") {
  const { tg, db, post, version_ref } = await watch_topic_for_tests(t);
  const binding = await bind_account_for_tests(post);
  const telegram_chat = { id: chat_id, type: "supergroup", title: "Synthetic Forum", is_forum: true };
  const returned_message = z.object({ message_id: z.number(), date: z.number(), from: z.object({
    id: z.number(), is_bot: z.boolean(), first_name: z.string(), username: z.string(),
  }), chat: z.object({ id: z.number(), type: z.string(), title: z.string(), is_forum: z.boolean() }),
  is_topic_message: z.literal(true), message_thread_id: z.number(), text: z.string(), reply_markup: markup });
  let sent: z.infer<typeof returned_message> | undefined;
  const release_receipt = Promise.withResolvers<void>();
  t.after(() => release_receipt.resolve());
  if (timing === "after_receipt") release_receipt.resolve();
  tg.hooks.set("sendMessage", async ({ args }, response) => {
    if (!markup.safeParse(args.reply_markup).success) return false;
    assert.equal(args.chat_id, String(chat_id));
    assert.equal(args.message_thread_id, topic_id);
    sent = returned_message.parse({ message_id, date: 1_760_000_000, from: bot, chat: telegram_chat,
      is_topic_message: true, message_thread_id: args.message_thread_id, text: args.text, reply_markup: args.reply_markup });
    await release_receipt.promise;
    response.end(JSON.stringify({ ok: true, result: sent }));
    return true;
  });
  const display = order_display.parse(await post({ kind: "order", items: ["BTC", "ETH"].map(market =>
    build_order_for_tests(market, binding, z.uuid().parse(version_ref))) }));
  const { view_ref, item_refs } = display.approve.args;
  const [first, second] = z.tuple([z.uuid(), z.uuid()]).parse(item_refs);
  const delivery = db.prepare("SELECT status,result_remote_message_id FROM outbox_messages WHERE view_id=?");
  await wait_for_for_tests(() => !!sent);
  if (timing === "after_receipt") await wait_for_for_tests(() => delivery.get(view_ref)?.status === "sent");
  else assert.equal(delivery.get(view_ref)?.result_remote_message_id, null);
  assert.ok(sent);
  const reject = sent.reply_markup.inline_keyboard.flat().find(button => button.text === "拒绝第 2 项");
  assert.ok(reject, JSON.stringify(sent.reply_markup));
  assert.equal(reject.callback_data, `session:reject:${view_ref}:2`);

  const fixture = telegram_callback_for_tests(2, user_id);
  fixture.callback_query.data = reject.callback_data;
  fixture.callback_query.message.message_id = message_id;
  const callback = { update_id: fixture.update_id, callback_query: { id: fixture.callback_query.id,
    from: { id: user_id, is_bot: false, first_name: "Synthetic User", language_code: "zh-hans" },
    chat_instance: "-9007199254740993123", data: reject.callback_data, message: sent } };
  assert.deepEqual(parse_telegram_input(callback), parse_telegram_input(fixture));
  tg.updates.push(callback);

  const inbox = db.prepare(`SELECT id,kind,semantic_status,processing_json FROM inbox_events
    WHERE source=? AND source_event_id=?`);
  const update = () => inbox.get(`telegram:${bot.id}`, String(callback.update_id));
  if (timing === "before_receipt") {
    // The stub has displayed the message while the sendMessage response is still in flight.
    const deadline = performance.now() + 1500;
    await wait_for_for_tests(() => !!update() || performance.now() >= deadline);
    release_receipt.resolve();
  }
  await wait_for_for_tests(() => delivery.get(view_ref)?.status === "sent");
  assert.equal(delivery.get(view_ref)?.result_remote_message_id, String(message_id));
  await wait_for_for_tests(() => tg.calls.some(call => call.method === "getUpdates" && call.args.offset === callback.update_id + 1));
  assert.equal(update()?.kind, "user_callback", "the native callback must enter the Topic Inbox");
  assert.equal(update()?.semantic_status, "processed");
  const result = receipt.parse(JSON.parse(z.string().parse(update()?.processing_json))).result;
  const decisions = db.prepare(`SELECT d.action,d.outcome,d.view_id,m.item_id,m.ordinal FROM proposal_decisions d
    JOIN proposal_decision_items m ON m.decision_id=d.id WHERE d.input_id=?`).all(z.uuid().parse(update()?.id));
  assert.deepEqual({ state: result.state, reason: result.reason, decisions: decisions.map(row => ({ ...row })) }, {
    state: "rejected", reason: undefined,
    decisions: [{ action: "reject", outcome: "accepted", view_id: view_ref, item_id: second, ordinal: 0 }],
  });
  const status = db.prepare("SELECT status FROM proposal_items WHERE id=?");
  assert.equal(status.get(first)?.status, "proposed");
  assert.equal(status.get(second)?.status, "rejected");
  assert.equal(db.prepare("SELECT count(*) n FROM jobs WHERE kind='submit_order'").get()?.n, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM order_attempts").get()?.n, 0);
}

test("Telegram's full callback message rejects only ordinal 2 from the delivered keyboard", async t => {
  await replay_reject_button_for_tests(t, "after_receipt");
});

test("a visible Telegram keyboard preserves an ordinal rejection while its send receipt is in flight", async t => {
  await replay_reject_button_for_tests(t, "before_receipt");
});

async function hold_order_keyboard_for_tests(t: TestContext) {
  const topic = await watch_topic_for_tests(t);
  const { tg, db, post, version_ref } = topic;
  const binding = await bind_account_for_tests(post);
  const release = Promise.withResolvers<void>();
  t.after(() => release.resolve());
  let shown: { text: string; data: string } | undefined;
  tg.hooks.set("sendMessage", async ({ args }, response) => {
    const keyboard = markup.safeParse(args.reply_markup);
    if (!keyboard.success || args.message_thread_id !== topic_id) return false;
    const approve = keyboard.data.inline_keyboard.flat().find(button => button.text === "确认第 2 项");
    if (!approve) return false;
    assert.equal(args.chat_id, String(chat_id));
    shown = { text: z.string().parse(args.text), data: approve.callback_data };
    await release.promise;
    response.end(JSON.stringify({ ok: true, result: { message_id, chat: { id: chat_id }, message_thread_id: topic_id } }));
    return true;
  });
  const display = order_display.parse(await post({ kind: "order", items: ["BTC", "ETH"].map(market =>
    build_order_for_tests(market, binding, z.uuid().parse(version_ref))) }));
  const { view_ref } = display.approve.args;
  const delivery_query = db.prepare("SELECT status,result_remote_message_id FROM outbox_messages WHERE view_id=?");
  const delivery = () => delivery_query.get(view_ref);
  await wait_for_for_tests(() => shown !== undefined);
  const button = shown;
  assert.ok(button);
  assert.equal(delivery()?.status, "sending");
  assert.equal(button.data, `session:approve:${view_ref}:2`);
  const callback = (id: number, overrides: { user?: number; remote?: number; thread?: number; author?: number; data?: string } = {}) => {
    const native = telegram_callback_for_tests(id, overrides.user ?? user_id);
    return { ...native, callback_query: { ...native.callback_query, data: overrides.data ?? button.data,
      message: { ...native.callback_query.message, message_id: overrides.remote ?? message_id,
        message_thread_id: overrides.thread ?? topic_id, from: { ...bot, id: overrides.author ?? bot.id }, text: button.text } } };
  };
  const inbox = db.prepare("SELECT id, seq, processing_json FROM inbox_events WHERE source=? AND source_event_id=?");
  const update = (id: number) => inbox.get(`telegram:${bot.id}`, String(id));
  const result = (id: number) => receipt.parse(JSON.parse(z.string().parse(update(id)?.processing_json))).result;
  const acknowledged = (id: number) => tg.calls.some(call => call.method === "getUpdates" && call.args.offset === id + 1);
  const decisions = () => db.prepare(`SELECT d.outcome FROM proposal_decisions d WHERE d.view_id=?`).all(view_ref).map(row => row.outcome);
  return { ...topic, binding, view_ref, display, delivery, callback, update, result, acknowledged, decisions, release: release.resolve };
}

test("a held Telegram send only delays buttons for its own Topic and view", { timeout: 15_000 }, async t => {
  const f = await hold_order_keyboard_for_tests(t);
  f.tg.updates.push(telegram_message_for_tests(2, "另一话题", { thread: topic_id + 1 }));
  await wait_for_for_tests(() => f.acknowledged(2));
  f.tg.updates.push(f.callback(3, { data: `session:approve:${randomUUID()}:2` }),
    f.callback(4, { thread: topic_id + 1 }), f.callback(5, { user: 999 }));
  await wait_for_for_tests(() => f.acknowledged(5));
  assert.equal(f.delivery()?.status, "sending");
  for (const id of [3, 4]) assert.equal(f.result(id).reason, "invalid_display");
  assert.equal(f.update(5), undefined);

  const before_wrong_id = f.tg.calls.length;
  f.tg.updates.push(f.callback(6, { remote: message_id + 1 }));
  await wait_for_for_tests(() => f.tg.calls.slice(before_wrong_id).some(call => call.method === "getUpdates"));
  f.release();
  await wait_for_for_tests(() => f.delivery()?.status === "sent" && f.acknowledged(6));
  assert.equal(f.result(6).reason, "invalid_display");
  f.tg.updates.push(f.callback(7, { author: bot.id + 1 }));
  await wait_for_for_tests(() => f.acknowledged(7));
  assert.equal(f.update(7), undefined);
  assert.deepEqual(f.decisions(), []);
});

test("a waiting button keeps polling order while the same Session replaces the view and exits its binding", { timeout: 15_000 }, async t => {
  const f = await hold_order_keyboard_for_tests(t);
  const calls_before_callback = f.tg.calls.length;
  f.tg.updates.push(telegram_message_for_tests(3, "我当前绑定了哪个账户？", { thread: topic_id }));
  f.tg.updates.push(f.callback(2));
  await wait_for_for_tests(() => f.tg.calls.slice(calls_before_callback).some(call => call.method === "getUpdates"));
  const [first, second] = z.tuple([z.uuid(), z.uuid()]).parse(f.display.approve.args.item_refs);
  const replaced = await f.post({ kind: "replace_proposal_items", args: { proposal_ref: f.display.proposal_ref,
    expected_view_ref: f.view_ref, retained_item_refs: [first], replacements: [{ kind: "remove", old_item_refs: [second] }] } });
  assert.equal(replaced.state, "presented");
  const unbind = z.object({ approve: confirmation }).parse(await f.post({ kind: "account_unbind", binding_ref: f.binding }));
  assert.equal((await f.post(unbind.approve)).state, "closing");
  const binding = f.db.prepare("SELECT closed_at FROM account_bindings WHERE id=?");
  await wait_for_for_tests(() => typeof binding.get(f.binding)?.closed_at === "number");
  assert.equal(f.delivery()?.status, "sending");
  assert.equal(f.update(2), undefined);
  assert.equal(f.update(3), undefined);
  assert.equal(f.acknowledged(2), false);
  f.release();
  await wait_for_for_tests(() => f.acknowledged(3));
  assert.equal(f.result(2).reason, "stale_view");
  assert.equal(f.db.prepare("SELECT status FROM account_bindings WHERE id=?").get(f.binding)?.status, "closed");
  const later = f.db.prepare("SELECT semantic_status,payload_json FROM inbox_events WHERE id=?").get(z.uuid().parse(f.update(3)?.id));
  assert.equal(later?.semantic_status, "pending");
  assert.equal(JSON.parse(String(later?.payload_json)).text, "我当前绑定了哪个账户？");
  assert.deepEqual(f.decisions(), ["rejected"]);
  assert.equal(Number(f.update(3)?.seq), Number(f.update(2)?.seq) + 1);
  assert.equal(f.db.prepare("SELECT count(*) n FROM jobs WHERE kind='submit_order'").get()?.n, 0);
});

test("a button is refused when the held Telegram send times out", { timeout: 15_000 }, async t => {
  const f = await hold_order_keyboard_for_tests(t);
  f.tg.updates.push(f.callback(2));
  await wait_for_for_tests(() => f.acknowledged(2), 6000);
  assert.equal(f.delivery()?.status, "response_lost");
  assert.equal(f.delivery()?.result_remote_message_id, null);
  assert.equal(f.result(2).reason, "invalid_display");
  assert.deepEqual(f.decisions(), []);
});

test("shutdown cancels a waiting button and replay refuses an unknown send outcome", { timeout: 20_000 }, async t => {
  const f = await hold_order_keyboard_for_tests(t);
  const calls_before_callback = f.tg.calls.length;
  f.tg.updates.push(f.callback(2));
  await wait_for_for_tests(() => f.tg.calls.slice(calls_before_callback).some(call => call.method === "getUpdates"));
  assert.ok(f.core.child.kill("SIGTERM"));
  assert.equal((await f.core.finished).status, 0);
  assert.equal(f.update(2), undefined);
  assert.equal(f.acknowledged(2), false);
  assert.equal(f.delivery()?.status, "response_lost");
  assert.equal(f.delivery()?.result_remote_message_id, null);
  f.release();
  const restarted = await f.f.start(f.tg.env_for_database(f.f.db));
  await wait_for_for_tests(() => f.acknowledged(2));
  assert.equal(f.result(2).reason, "invalid_display");
  const stored = f.update(2);

  assert.ok(restarted.child.kill("SIGTERM"));
  assert.equal((await restarted.finished).status, 0);
  const calls_before_replay = f.tg.calls.length;
  await f.f.start(f.tg.env_for_database(f.f.db));
  await wait_for_for_tests(() => f.tg.calls.slice(calls_before_replay).some(call => call.method === "getUpdates" && call.args.offset === 3));
  assert.deepEqual(f.update(2), stored);
  assert.deepEqual(f.decisions(), []);
  assert.equal(f.tg.calls.filter(call => call.method === "sendMessage" && JSON.stringify(call.args.reply_markup)?.includes(f.view_ref)).length, 1);
});

test("legacy Topic text keeps its Inbox identity when Telegram redelivers it with a message_id", async t => {
  const { core, f, tg, db } = await watch_topic_for_tests(t);
  const query = db.prepare(`SELECT id,scope_id,seq,payload_json,semantic_status,processing_json
    FROM inbox_events WHERE source=? AND source_event_id=?`);
  const source = `telegram:${bot.id}`;
  const inbox = (id: number) => query.get(source, String(id));
  const original = telegram_message_for_tests(2, "这档先等我核对。", { thread: topic_id });
  const current_message = { ...original.message, message_id: 4202 };
  const { message_id: _native_id, ...legacy_message } = current_message;
  const legacy = { update_id: original.update_id, message: legacy_message };
  tg.updates.push(legacy);
  await wait_for_for_tests(() => inbox(2)?.semantic_status === "pending");
  const stored = inbox(2);
  assert.ok(stored);
  const input_ref = z.uuid().parse(stored.id);
  assert.equal(Object.hasOwn(JSON.parse(z.string().parse(stored.payload_json)), "message_id"), false);

  assert.ok(core.child.kill("SIGTERM"));
  assert.equal((await core.finished).status, 0);
  const replay = { ...original, message: current_message };
  const input = parse_telegram_input(replay);
  assert.equal(input?.kind, "user_message");
  {
    // Poll advances past conflicts too, so verify the ingress receipt directly.
    using writer = new DatabaseSync(f.db);
    const result = client_scope_operations.record_topic_text.run(writer, {
      authorization: { scope_ref: stored.scope_id, source, principal: { kind: "user", id: input.user_id } },
      source_event_id: String(replay.update_id), received_at: Date.now(), target: input.target,
      text: input.text, message_id: String(replay.message.message_id),
    });
    assert.deepEqual(result, { kind: "accepted", event_ref: input_ref, seq: stored.seq });
  }
  const self_reply = telegram_message_for_tests(3, "改主意了，先停。", { thread: topic_id });
  const reply = { ...self_reply, message: { ...self_reply.message, reply_to_message: current_message } };
  tg.updates.splice(0, tg.updates.length, replay, reply);
  await f.start(tg.env_for_database(f.db));
  await wait_for_for_tests(() => tg.calls.some(call => call.method === "getUpdates" && call.args.offset === 4));
  assert.deepEqual(inbox(2), stored);
  assert.equal(inbox(3), undefined, "redelivery must not turn an unrecorded message_id into valid self-reply evidence");

  tg.updates.push(await get_pending_callback_for_tests(db, tg, 5, input_ref));
  await wait_for_for_tests(() => inbox(5)?.semantic_status === "processed");
  const result = receipt.parse(JSON.parse(z.string().parse(inbox(5)?.processing_json))).result;
  assert.equal(result.state, "withdrawn");
  assert.equal(result.withdrawn_input_ref, input_ref);
  assert.equal(inbox(2)?.semantic_status, "processed");
  assert.equal(inbox(2)?.payload_json, stored.payload_json);
  assert.equal(db.prepare("SELECT count(*) n FROM outbox_messages WHERE dedupe_key=?").get(`telegram:pending:${input_ref}`)?.n, 1);
});

test("a sealed legacy cancellation string still checks quantity, price and open status", async t => {
  const { f, db, post, session_ref, version_ref } = await watch_topic_for_tests(t);
  const binding_ref = await bind_account_for_tests(post);
  const proposal_ref = randomUUID(), view_ref = randomUUID(), item_ref = randomUUID(), order_ref = randomUUID();
  const observation = randomUUID();
  const now = Date.now();
  const reason = "合成撤单";
  const intent = { action: "cancel", account_ref: "demo-open", binding_ref, order_ref, reason };
  // Match the pre-object snapshot written by d2530ec^.
  const cancellation = "demo 数量 5 价格 100（open）";
  const approve = { kind: "record_order_confirmation", args: { view_ref, item_refs: [item_ref], decision: "approve" } };
  const text = `订单提案 ${proposal_ref} · 第 1 版\n\n1. 撤销 ${cancellation} ${order_ref}\n`
    + `demo-open 第 1 代 · 绑定 ${binding_ref}\n系统版本 ${version_ref} · 项 ${item_ref}\n理由 ${reason}。剩余数量、资金与风险影响须核实。`;
  using writer = new DatabaseSync(f.db, { timeout: 2000 });
  writer.prepare(`INSERT INTO context_records (id,kind,session_id,account_id,scope_json,source,revision,
    content_json,schema_version,observed_at,created_at) VALUES (?,'observation',?,'demo-open','{}','synthetic',1,'{}',1,?,?)`)
    .run(observation, session_ref, now, now);
  writer.prepare(`INSERT INTO orders (id,account_id,exchange_namespace,exchange_order_id,origin_session_id,attribution_source,
    status,quantity,price,last_observation_id,schema_version,recorded_at) VALUES (?,'demo-open','demo','synthetic-open',?,
    'user','open','5','100',?,1,?)`).run(order_ref, session_ref, observation, now);
  writer.prepare("INSERT INTO proposals (id,session_id,status,created_at) VALUES (?,?,'presented',?)").run(proposal_ref, session_ref, now);
  writer.prepare(`INSERT INTO proposal_items (id,proposal_id,session_id,system_id,pinned_version_id,account_id,kind,
    intent_json,schema_version,status,created_at) SELECT ?,?,id,system_id,default_version_id,'demo-open','order',?,1,'proposed',?
    FROM trading_sessions WHERE id=?`).run(item_ref, proposal_ref, JSON.stringify(intent), now, session_ref);
  insert_legacy_view_for_tests(writer, { view_ref, proposal_ref, item_ref, session_ref, now,
    display: { state: "presented", proposal_ref, revision: 1, text, approve },
    basis: { items: [{ item_ref, generation: 1, version_ref, quantities: [], cancellation }] } });

  const job = db.prepare("SELECT item_id,status FROM jobs WHERE kind='submit_order'");
  const snapshot = writer.prepare("UPDATE orders SET status=?,quantity=?,price=?,revision=revision+1 WHERE id=?");
  for (const [status, quantity, price] of [["open", "4", "100"], ["open", "5", "101"], ["partially_filled", "5", "100"]] as const) {
    snapshot.run(status, quantity, price, order_ref);
    const result = await post(approve);
    assert.equal(result.reason, "binding_or_basis_changed", `${status} ${quantity}@${price}`);
    assert.equal(job.get(), undefined);
  }
  snapshot.run("open", "5", "100", order_ref);
  assert.equal((await post(approve)).state, "approved");
  assert.deepEqual(job.all().map(row => ({ ...row })), [{ item_id: item_ref, status: "queued" }]);
  assert.equal(db.prepare("SELECT count(*) n FROM order_attempts").get()?.n, 0);
});

test("a pre-item discussion timer follows the deferred proposal and resolves by the follow-up Inbox ID", async t => {
  const { f, db, post, session_ref, version_ref } = await watch_topic_for_tests(t);
  const binding_ref = await bind_account_for_tests(post);
  const order = order_display.parse(await post({ kind: "order", items: [build_order_for_tests("BTC", binding_ref, z.uuid().parse(version_ref))] }));
  assert.equal((await post({ ...order.approve, args: { ...order.approve.args, decision: "defer" } })).state, "deferred");
  assert.equal(db.prepare("SELECT status FROM proposals WHERE id=?").get(order.proposal_ref)?.status, "deferred");

  // Before 6368c24 a discussion timer stored the proposal and system version, without deferred_items.
  const proposal_ref = randomUUID(), view_ref = randomUUID(), item_ref = randomUUID();
  const now = Date.now();
  const intent = { proposal_ref: order.proposal_ref, due_at_ms: now + 4000, time_zone: "UTC",
    purpose: "旧复议提醒", system_version_ref: version_ref };
  const approve = { kind: "record_timer_confirmation", args: { view_ref, item_refs: [item_ref], decision: "approve" } };
  using writer = new DatabaseSync(f.db, { timeout: 2000 });
  writer.prepare("INSERT INTO proposals (id,session_id,status,created_at) VALUES (?,?,'presented',?)").run(proposal_ref, session_ref, now);
  writer.prepare(`INSERT INTO proposal_items (id,proposal_id,session_id,system_id,kind,intent_json,schema_version,status,created_at)
    SELECT ?,?,id,system_id,'discussion_timer',?,1,'proposed',? FROM trading_sessions WHERE id=?`)
    .run(item_ref, proposal_ref, JSON.stringify(intent), now, session_ref);
  insert_legacy_view_for_tests(writer, { view_ref, proposal_ref, item_ref, session_ref, now, basis: {},
    display: { state: "presented", text: `复议暂缓提案 ${order.proposal_ref}，仅重开讨论。`, approve } });

  const scheduled = await post(approve);
  assert.equal(scheduled.state, "scheduled", JSON.stringify(scheduled));
  const watch_ref = z.uuid().parse(scheduled.watch_ref);
  const watch = db.prepare("SELECT status,approval_item_id,intent_json,trigger_generation FROM watches WHERE id=?");
  assert.equal(watch.get(watch_ref)?.approval_item_id, item_ref);
  assert.deepEqual(JSON.parse(z.string().parse(watch.get(watch_ref)?.intent_json)), intent);
  await wait_for_for_tests(() => watch.get(watch_ref)?.status === "completed", 8000);
  assert.equal(watch.get(watch_ref)?.trigger_generation, 1);
  const follow_ups = db.prepare(`SELECT e.id,e.source_event_id,e.semantic_status,e.payload_json,json_extract(o.content_json,'$.text') text
    FROM inbox_events e JOIN outbox_messages o ON o.dedupe_key='follow:'||e.id WHERE e.source='core:follow'`);
  const [follow_up, duplicate] = follow_ups.all();
  assert.ok(follow_up);
  assert.equal(duplicate, undefined);
  assert.equal(follow_up.source_event_id, `${watch_ref}:1`);
  assert.equal(follow_up.semantic_status, "pending");
  assert.match(z.string().parse(follow_up.text), /旧复议提醒[\s\S]*仍暂缓，交易须另行确认/u);
  assert.equal(JSON.parse(z.string().parse(follow_up.payload_json)).proposal_ref, order.proposal_ref);
  const follow_up_ref = z.uuid().parse(follow_up.id);
  assert.equal((await post({ kind: "discuss", follow_up_ref: watch_ref, text: "复核旧安排" })).reason, "invalid_follow_up");
  assert.equal((await post({ kind: "discuss", follow_up_ref, text: "复核旧安排" })).state, "discussed");
  assert.equal(follow_ups.get()?.semantic_status, "processed");
  assert.equal(db.prepare("SELECT status FROM proposal_items WHERE id=?").get(z.uuid().parse(order.approve.args.item_refs[0]))?.status, "deferred");
  assert.equal(db.prepare("SELECT count(*) n FROM jobs WHERE kind='submit_order'").get()?.n, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM order_attempts").get()?.n, 0);
});

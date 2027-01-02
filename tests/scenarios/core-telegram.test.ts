import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { z } from "zod";
import { parse_telegram_input } from "../../src/adapters/telegram/protocol.js";
import { enqueue_message } from "../../src/delivery/outbox-store.js";
import { ingress_operations } from "../../src/runtime/ingress.js";
import { run_transaction } from "../../src/store/db-connection.js";
import { enqueue_telegram_reply_for_tests } from "./telegram-intent-fixture.js";
import { create_core_fixture_for_tests, wait_for_for_tests } from "./core-fixture.js";
import { chat_id, create_telegram_fixture_for_tests, telegram_callback_for_tests, telegram_message_for_tests, topic_id, user_id } from "./telegram-fixture.js";

const scope_receipt = z.looseObject({ scope_ref: z.string() });
const pin_health = z.object({ pin: z.object({ revision: z.number(), enabled: z.boolean(),
  actual: z.array(z.object({ state: z.string() })),
  pending: z.array(z.object({ operation: z.string(), status: z.string(), reason: z.string().nullable() })) }) });
const outbox_health = z.object({ outbox: z.array(z.object({ status: z.string(), count: z.number() })) });

const target = { channel: "telegram", chat_id: String(chat_id), topic: { kind: "general" } };

const mapped_session = "00000000-0000-4000-8000-000000000025";
const mapped_scope = `session:${mapped_session}`;

function seed_topic(path: string, session_id = mapped_session): void {
  using sql = new DatabaseSync(path, { timeout: 1000 });
  sql.exec(`PRAGMA foreign_keys=ON;
    INSERT INTO trading_systems VALUES ('sys','Synthetic','draft',0,0);`);
  const route = { ...target, topic: { kind: "topic", topic_id: String(topic_id) } };
  sql.prepare(`INSERT INTO trading_sessions (id,system_id,status,route_json,schema_version,created_at)
    VALUES (?,'sys','active',?,1,0)`).run(session_id, JSON.stringify(route));
  sql.prepare(`INSERT INTO conversation_scopes VALUES ('test-session-scope','session',?,0)`).run(session_id);
}

test("Telegram reconnects and keeps whitelisted General and mapped Topic events and replies in their scopes", { timeout: 18_000 }, async (t) => {
  const f = await create_core_fixture_for_tests(t);
  const tg = await create_telegram_fixture_for_tests(t);
  const core = await f.start(tg.env_for_database(f.db));
  seed_topic(f.db);
  tg.updates.push(telegram_message_for_tests(13, "系统状态如何？", { thread: 1 }),
    telegram_message_for_tests(10, "系统状态如何？", { user: 99 }), telegram_message_for_tests(11, "系统状态如何？", { chat: -333 }),
    telegram_callback_for_tests(12, 99), telegram_message_for_tests(14, "请确认收到消息", { thread: topic_id }),
    telegram_message_for_tests(14, "请确认收到消息", { thread: topic_id }), telegram_message_for_tests(15, "synthetic ordinary text"),
    telegram_message_for_tests(16, "请确认收到消息", { thread: 99 }), telegram_callback_for_tests(17, user_id),
    telegram_message_for_tests(18, "请确认收到消息", { thread: topic_id, chat: -222 }));
  let dropped = false;
  let checked_offset = false;
  const sql = new DatabaseSync(f.db, { readOnly: true });
  // The polling hook can still run during cleanup of the Core and Telegram fixture.
  t.after(() => sql.close());
  tg.hooks.set("getUpdates", (call, res) => {
    if (!dropped) { dropped = true; res.destroy(); return true; }
    if (call.args.offset === 19) {
      assert.equal(sql.prepare("SELECT count(*) AS n FROM inbox_events WHERE source LIKE 'telegram:%'").get()?.n, 5);
      checked_offset = true;
    }
    return false;
  });
  await wait_for_for_tests(() => checked_offset);
  const inputs = sql.prepare(`SELECT e.source_event_id,e.scope_id,e.payload_json->>'$.text' text,j.status
    FROM inbox_events e JOIN jobs j ON j.scope_id=e.scope_id AND j.kind='session_driver'
    WHERE e.source LIKE 'telegram:%' ORDER BY e.source_event_id`).all();
  assert.deepEqual(inputs.map(row => row.source_event_id), ["13", "14", "15", "16", "18"]);
  assert.deepEqual(tg.calls.filter(call => call.method === "answerCallbackQuery").map(call => call.args.callback_query_id),
    ["synthetic-17"]);
  assert.ok(inputs.every(row => row.status === "queued"));
  assert.equal(inputs[0]?.scope_id, inputs[2]?.scope_id);
  assert.equal(inputs[1]?.scope_id, "test-session-scope");
  assert.equal(new Set(inputs.map(row => row.scope_id)).size, 4);
  assert.equal(inputs[3]?.text, "请确认收到消息");
  await enqueue_telegram_reply_for_tests(f.db, 13);
  await wait_for_for_tests(() => checked_offset && tg.messages.size === 4
    && sql.prepare("SELECT count(*) AS n FROM outbox_messages WHERE status='sent'").get()?.n === 4, 7000);
  const sent = [...tg.messages.values()];
  assert.deepEqual(sent.map(item => [item.chat_id, item.message_thread_id]).sort(),
    [["-111", undefined], ["-111", topic_id], ["-111", 99], ["-222", topic_id]].sort());
  assert.ok(sent.some(item => item.message_thread_id === undefined && item.text === "系统状态如何？ · -111:13"));
  const query = `/v1/receipts/${chat_id}:14?scope=${mapped_scope}&telegram_user_id=${user_id}`;
  const found = await f.api(query);
  assert.equal(found.status, 200);
  const receipt = scope_receipt.parse(await found.json());
  assert.equal(receipt.scope_ref, "test-session-scope");
  const general = await f.api(`/v1/receipts/${chat_id}:13?telegram_user_id=${user_id}`);
  assert.equal(z.object({ delivery: z.object({ status: z.string() }) }).parse(await general.json()).delivery.status, "sent");
  const cli = await f.cli(["receipt", `--request-id=${chat_id}:14`, "--scope", mapped_scope, "--telegram-user", String(user_id)]);
  assert.equal(cli.status, 0, cli.stderr);
  assert.deepEqual(JSON.parse(cli.stdout), receipt);
  assert.ok(!(cli.stdout + cli.stderr + core.stdout).includes(tg.token));
  assert.equal((await f.api(query, { authorized: false })).status, 401);
  assert.equal((await f.api(query.replace("=42", "=43"))).status, 404);
  assert.equal((await f.api(query.replace("-111:", "-222:"))).status, 404);
  assert.equal((await f.api(query.replace(mapped_scope, "general"))).status, 404);
  assert.equal((await f.api(`/v1/receipts/${chat_id}:12?scope=${mapped_scope}&telegram_user_id=${user_id}`)).status, 404);
  const api_session = await f.api(`/v1/messages?scope=${mapped_scope}`, { method: "POST", id: "session-api", body: { text: "synthetic" } });
  assert.equal(api_session.status, 201);
  assert.equal(scope_receipt.parse(await api_session.json()).scope_ref, "test-session-scope");
  assert.equal((await f.api("/v1/messages", { method: "POST", id: "session-api", body: { text: "synthetic" } })).status, 409);
  core.child.kill("SIGTERM");
  assert.equal((await core.finished).status, 0);
  checked_offset = false;
  tg.updates.unshift(telegram_message_for_tests(13, "系统状态如何？", { chat: -222 }));
  await f.start(tg.env_for_database(f.db));
  await wait_for_for_tests(() => checked_offset);
  assert.deepEqual(await (await f.api(query)).json(), receipt);
  assert.equal(tg.calls.filter((call) => call.method === "sendMessage").length, 4);
});

function topic_root_text_for_tests(id: number, text: string) {
  const update = telegram_message_for_tests(id, text, { thread: topic_id });
  const chat = { id: chat_id, type: "supergroup", is_forum: true };
  return { ...update, message: { ...update.message, chat, reply_to_message: {
    message_id: topic_id, date: 1, chat, is_topic_message: true, from: update.message.from,
    forum_topic_created: { name: "Synthetic topic", icon_color: 0x6fb9f0 },
  } } };
}

test("Telegram parses Topic root text using the outer message and preserves callbacks", () => {
  const input = parse_telegram_input(topic_root_text_for_tests(40, "ordinary Topic text"));
  assert.deepEqual(input, { kind: "user_message", text: "ordinary Topic text", user_id: String(user_id),
    target: { channel: "telegram", chat_id: String(chat_id), topic: { kind: "topic", topic_id: String(topic_id) } } });
  assert.equal(parse_telegram_input(telegram_callback_for_tests(41, user_id))?.kind, "user_callback");
});

test("Telegram uses the forum marker to distinguish General replies from Topic messages", { timeout: 10_000 }, async (t) => {
  const f = await create_core_fixture_for_tests(t);
  const tg = await create_telegram_fixture_for_tests(t);
  await f.start(tg.env_for_database(f.db));
  seed_topic(f.db);
  const reply = telegram_message_for_tests(41, "请确认收到消息");
  const forum = { id: chat_id, type: "supergroup", is_forum: true };
  const topic = telegram_message_for_tests(42, "请确认收到消息", { thread: topic_id });
  const unknown_topic = telegram_message_for_tests(43, "请确认收到消息", { thread: 99 });
  const general_reply = { ...reply, message: { ...reply.message, chat: forum, message_thread_id: topic_id,
    reply_to_message: { message_id: topic_id, date: 1, chat: forum, from: reply.message.from, text: "General parent" } } };
  const mapped_topic = { ...topic, message: { ...topic.message, chat: forum } };
  const unmapped_topic = { ...unknown_topic, message: { ...unknown_topic.message, chat: forum } };
  const non_forum = { update_id: 44, message: { ...general_reply.message, message_id: 44, chat: { id: chat_id, type: "supergroup" } } };
  tg.updates.push(general_reply, mapped_topic, unmapped_topic, non_forum,
    topic_root_text_for_tests(45, "ordinary Topic text"), topic_root_text_for_tests(46, "请确认收到消息"));
  await wait_for_for_tests(() => tg.calls.some((call) => call.args.offset === 47));
  const lookup = (id: number, scope: string, kind = "receipts") => f.api(`/v1/${kind}/${chat_id}:${id}?${new URLSearchParams({
    scope, telegram_user_id: String(user_id),
  })}`);
  const receipt = (id: number, scope: string) => lookup(id, scope);
  assert.equal((await receipt(41, "general")).status, 200);
  assert.equal((await receipt(41, mapped_scope)).status, 404);
  assert.equal((await receipt(42, mapped_scope)).status, 200);
  assert.equal((await receipt(42, "general")).status, 404);
  assert.equal((await receipt(43, "general")).status, 404);
  assert.equal((await receipt(44, "general")).status, 404);
  assert.equal((await receipt(45, mapped_scope)).status, 200);
  assert.equal((await lookup(45, mapped_scope, "results")).status, 404);
  assert.equal((await receipt(46, mapped_scope)).status, 200);
  await enqueue_telegram_reply_for_tests(f.db, 41);
  await wait_for_for_tests(() => tg.messages.size === 5);
  const deliveries = [...tg.messages.values()];
  assert.ok(deliveries.some(item => item.text === "请确认收到消息 · -111:41" && item.message_thread_id === undefined));
  using sql = new DatabaseSync(f.db, { readOnly: true });
  for (const id of [42, 43, 45, 46]) {
    const delivery = sql.prepare(`SELECT e.id,m.result_remote_message_id remote FROM outbox_messages m
      JOIN inbox_events e ON m.dedupe_key='telegram:pending:'||e.id WHERE e.source_event_id=? AND m.status='sent'`);
    await wait_for_for_tests(() => !!delivery.get(String(id)));
    const message = tg.messages.get(Number(delivery.get(String(id))?.remote));
    assert.equal(message?.message_thread_id, id === 43 ? 99 : topic_id);
    assert.match(String(message?.text), /收到.*放弃/u);
    assert.deepEqual(message?.reply_markup, { inline_keyboard: [[{ text: "确认放弃这条消息",
      callback_data: `recover:withdraw_text:${delivery.get(String(id))?.id}` }]] });
  }
});

test("HTTP and CLI recover a Telegram Topic receipt using an exact Unicode session ID", { timeout: 12_000 }, async (t) => {
  const f = await create_core_fixture_for_tests(t);
  const tg = await create_telegram_fixture_for_tests(t);
  await f.start(tg.env_for_database(f.db));
  const session_id = "策略会话：研究 + A&B";
  seed_topic(f.db, session_id);
  // Reopen a pre-upgrade receipt. Modern Session creation generates UUIDs, while
  // receipt lookups must still preserve arbitrary historical session identifiers.
  const update = telegram_message_for_tests(44, "请确认收到消息", { thread: topic_id });
  const input = parse_telegram_input(update);
  assert.ok(input?.kind === "user_message");
  using writer = new DatabaseSync(f.db, { timeout: 1000 });
  const event = run_transaction(writer, "write", 1, undefined, () => {
    const now = Date.now();
    const scope_id = "test-session-scope";
    const saved = ingress_operations.record_inbound_event.run(writer, { received_at: now,
      authorization: { scope_ref: scope_id, source: "telegram:781", principal: { kind: "user", id: input.user_id } },
      event: { source_event_id: String(update.update_id), kind: input.kind,
        payload_json: JSON.stringify({ text: input.text, target: input.target }) } });
    assert.equal(saved.kind, "accepted");
    enqueue_message(writer, { scope_id, key: `telegram:reply:${saved.event_ref}`, target: input.target,
      text: `Received. Request ID: ${chat_id}:44`, now });
    writer.prepare(`UPDATE inbox_events SET semantic_status='processed',processed_at=?,
      processing_json='{"kind":"telegram_command","command":"receipt"}' WHERE id=?`).run(now, saved.event_ref);
    return saved.event_ref;
  });
  tg.updates.push(update);
  await wait_for_for_tests(() => tg.calls.some((call) => call.args.offset === 45) && tg.messages.size === 1);
  using sql = new DatabaseSync(f.db, { readOnly: true });
  await wait_for_for_tests(() => sql.prepare("SELECT status FROM outbox_messages").get()?.status === "sent");
  const id = `${chat_id}:44`;
  const scope = `session:${session_id}`;
  const query = (selector: string, user = user_id) => `/v1/receipts/${id}?${new URLSearchParams({
    scope: selector, telegram_user_id: String(user),
  })}`;
  const http = await f.api(query(scope));
  const cli = await f.cli(["receipt", `--request-id=${id}`, "--scope", scope, "--telegram-user", String(user_id)]);
  assert.deepEqual([http.status, cli.status], [200, 0]);
  const receipt = scope_receipt.parse(await http.json());
  assert.equal(receipt.scope_ref, "test-session-scope");
  assert.equal(receipt.event_ref, event);
  assert.equal(z.object({ status: z.string() }).parse(receipt.delivery).status, "sent");
  assert.deepEqual([...tg.messages.values()].map(row => [row.chat_id, row.message_thread_id, row.text]),
    [[String(chat_id), topic_id, `Received. Request ID: ${chat_id}:44`]]);
  assert.deepEqual(JSON.parse(cli.stdout), receipt);
  assert.equal((await f.api(query(scope, user_id + 1))).status, 404);
  assert.equal((await f.api(query(`${scope} `))).status, 404);
  assert.equal((await f.api(query("general"))).status, 404);
  assert.equal((await f.api(query("session:\0"))).status, 400);
  assert.equal((await f.api(`/v1/receipts/${id}?scope=session:%FF`)).status, 400);
  const follow_up = telegram_message_for_tests(45, "再确认一下", { thread: topic_id });
  tg.updates.push(follow_up, follow_up, telegram_message_for_tests(46, "下一条"));
  await wait_for_for_tests(() => tg.calls.some(c => c.args.offset === 47));
  const rows = sql.prepare(`SELECT source_event_id,scope_id FROM inbox_events WHERE source='telegram:781'
    AND source_event_id IN ('45','46') ORDER BY source_event_id`).all();
  assert.equal(rows.length, 2);
  assert.equal(rows[0]?.scope_id, receipt.scope_ref);
  assert.notEqual(rows[1]?.scope_id, receipt.scope_ref);
});

test("an empty Telegram Outbox keeps serving reads during a SQLite writer lock", { timeout: 12_000 }, async (t) => {
  const f = await create_core_fixture_for_tests(t);
  const tg = await create_telegram_fixture_for_tests(t);
  const core = await f.start(tg.env_for_database(f.db));
  using writer = new DatabaseSync(f.db, { timeout: 1000 });
  writer.exec("BEGIN IMMEDIATE");
  const initial_polls = tg.calls.length;
  await setTimeout(1500);
  assert.equal(core.child.exitCode, null, "core exited while the empty Outbox had no work");
  assert.equal(writer.prepare("SELECT count(*) AS n FROM outbox_messages").get()?.n, 0);
  assert.ok(tg.calls.length > initial_polls);
  assert.equal((await f.api("/v1/health")).status, 200);
  writer.exec("ROLLBACK");
});

test("SQLite writer contention keeps Telegram offsets and send receipts recoverable", { timeout: 15_000 }, async (t) => {
  const f = await create_core_fixture_for_tests(t);
  const tg = await create_telegram_fixture_for_tests(t);
  await f.start(tg.env_for_database(f.db));
  using writer = new DatabaseSync(f.db, { timeout: 1000 });
  writer.exec("BEGIN IMMEDIATE");
  tg.updates.push(telegram_message_for_tests(31, "请确认收到消息"));
  await setTimeout(1500);
  assert.equal(writer.prepare("SELECT count(*) AS n FROM inbox_events").get()?.n, 0);
  assert.ok(!tg.calls.some((call) => call.args.offset === 32));
  tg.hooks.set("sendMessage", () => { writer.exec("BEGIN IMMEDIATE"); return false; });
  writer.exec("ROLLBACK");
  await enqueue_telegram_reply_for_tests(f.db, 31);
  await wait_for_for_tests(() => tg.messages.size === 1, 3500);
  await setTimeout(1500);
  assert.equal(writer.prepare("SELECT status FROM outbox_messages").get()?.status, "sending");
  writer.exec("ROLLBACK");
  await wait_for_for_tests(() => tg.calls.some((call) => call.args.offset === 32)
    && writer.prepare("SELECT status FROM outbox_messages").get()?.status === "sent");
  const receipt = await f.api(`/v1/receipts/${chat_id}:31?telegram_user_id=${user_id}`);
  assert.equal(receipt.status, 200);
  assert.equal(tg.calls.filter((call) => call.method === "sendMessage").length, 1);
});

test("Telegram rejects ambiguous JSON and unexpected identities before recording Inbox or Outbox rows", { timeout: 12_000 }, async (t) => {
  const f = await create_core_fixture_for_tests(t);
  const tg = await create_telegram_fixture_for_tests(t);
  const update = telegram_message_for_tests(30, "请确认收到消息");
  const payloads = [
    `{"ok":true,"ok":true,"result":[${JSON.stringify(update)}]}`,
    String.raw`{"ok":true,"result":[${JSON.stringify(update).replace('"id":42', '"id":99,"\\u0069d":42')} ]}`,
    JSON.stringify({ ok: true, result: [
      { ...telegram_message_for_tests(31, "请确认收到消息"), principal: { kind: "user", id: "claimed" } },
      { ...telegram_message_for_tests(32, "请确认收到消息"), callback_query: {} },
      { ...telegram_message_for_tests(33, "请确认收到消息"), message: { ...update.message, sender_chat: { id: chat_id } } },
    ] }),
    `{"ok":true,"result":[${JSON.stringify(telegram_message_for_tests(34, "请确认收到消息")).replace('"id":42', '"id":42.00000000000000001')}]}`,
  ];
  tg.hooks.set("getUpdates", (_call, res) => {
    const payload = payloads.shift();
    if (payload === undefined) return false;
    res.end(payload);
    return true;
  });
  tg.updates.push(telegram_message_for_tests(35, "请确认收到消息"));
  await f.start(tg.env_for_database(f.db));
  using sql = new DatabaseSync(f.db, { readOnly: true });
  await wait_for_for_tests(() => tg.calls.some((call) => call.method === "getUpdates" && call.args.offset === 36));
  assert.equal(sql.prepare("SELECT count(*) AS n FROM outbox_messages").get()?.n, 0);
  await enqueue_telegram_reply_for_tests(f.db, 35);
  const rows = sql.prepare("SELECT source_event_id FROM inbox_events ORDER BY seq").all();
  assert.deepEqual(rows.map((row) => row.source_event_id), ["35"]);
  assert.equal(sql.prepare("SELECT count(*) AS n FROM outbox_messages").get()?.n, 1);
  assert.equal((await f.api(`/v1/receipts/${chat_id}:35?telegram_user_id=${user_id}`)).status, 200);
});

test("health pin rejects duplicate JSON fields, self-reported identities and dot IDs", { timeout: 10_000 }, async (t) => {
  const f = await create_core_fixture_for_tests(t);
  const tg = await create_telegram_fixture_for_tests(t);
  await f.start(tg.env_for_database(f.db));
  const choice = { enabled: false, expected_revision: 0, target };
  const valid = JSON.stringify(choice);
  const cases: readonly [string, string, string][] = [
    ["duplicate", valid.replace('"kind":"general"', '"kind":"topic","kind":"general"'), "INVALID_JSON"],
    ["claimed", JSON.stringify({ ...choice, principal: { kind: "user", id: "claimed" } }), "INVALID_HEALTH_SETTING"],
    [".", valid, "INVALID_REQUEST_ID"],
    ["..", valid, "INVALID_REQUEST_ID"],
  ];
  for (const [id, body, code] of cases) {
    await t.test(id, async () => {
      const result = await f.api("/v1/health/pin", { method: "POST", id, body });
      assert.equal(result.status, 400);
      assert.deepEqual(await result.json(), { schema_version: 1, error: { code } });
    });
  }
  using sql = new DatabaseSync(f.db, { readOnly: true });
  for (const table of ["inbox_events", "jobs", "health_settings", "outbox_messages"]) {
    assert.equal(sql.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n, 0, table);
  }
});

test("health pin uses durable choices, late receipts and targeted cleanup without overwriting another pin", { timeout: 15_000 }, async (t) => {
  const f = await create_core_fixture_for_tests(t);
  const tg = await create_telegram_fixture_for_tests(t);
  const pin = Promise.withResolvers<void>();
  t.after(() => pin.resolve());
  tg.hooks.set("pinChatMessage", async () => { await pin.promise; return false; });
  const core = await f.start({ ...tg.env_for_database(f.db), TELEGRAM_HEALTH_CHAT_ID: String(chat_id) });
  await wait_for_for_tests(() => tg.calls.some((call) => call.method === "pinChatMessage"));
  assert.equal((await f.api("/v1/health", { authorized: false })).status, 401);
  assert.equal((await f.api("/v1/health/pin", { authorized: false, method: "POST", body: { enabled: false, expected_revision: 1 }, id: "denied" })).status, 401);
  const off_args = ["health-pin", "--request-id", "disable-1", "--revision", "1", "--enabled", "false"];
  const off = await f.cli(off_args);
  assert.equal(off.status, 0, off.stderr);
  assert.equal(JSON.parse(off.stdout).revision, 2);
  const health = JSON.parse((await f.cli(["health"])).stdout);
  assert.equal(health.pin.enabled, false);
  assert.equal(health.pin.actual[0].state, "unknown");
  assert.ok(!(JSON.stringify(health) + off.stdout + off.stderr).includes(tg.token));
  pin.resolve();
  await wait_for_for_tests(() => tg.calls.some((call) => call.method === "unpinChatMessage") && !tg.pins.has(String(chat_id)));
  const first_remote = [...tg.messages.keys()][0];
  assert.equal(tg.calls.find((call) => call.method === "unpinChatMessage")?.args.message_id, first_remote);
  assert.equal((await f.cli(off_args)).stdout, off.stdout);
  const stale = await f.cli(["health-pin", "--request-id", "another-disable", "--revision", "1", "--enabled", "false"]);
  assert.equal(stale.status, 10);
  assert.equal(JSON.parse(stale.stderr).error.code, "REVISION_CONFLICT");
  const conflict = await f.cli(off_args.with(off_args.length - 1, "true"));
  assert.equal(conflict.status, 10);
  assert.equal(JSON.parse(conflict.stderr).error.code, "IDEMPOTENCY_CONFLICT");
  const applied = await f.cli(["receipt", "--request-id", "disable-1"]);
  assert.equal(JSON.parse(applied.stdout).event_ref, JSON.parse(off.stdout).event_ref);
  core.child.kill("SIGTERM");
  assert.equal((await core.finished).status, 0);
  await f.start({ ...tg.env_for_database(f.db), TELEGRAM_HEALTH_CHAT_ID: String(chat_id), TELEGRAM_PINNED_STATUS: "true" });
  const restarted = pin_health.parse(await (await f.api("/v1/health")).json());
  assert.equal(restarted.pin.revision, 2);
  assert.equal(restarted.pin.enabled, false);
  assert.equal(restarted.pin.actual[0]?.state, "unpinned");
  assert.equal(tg.messages.size, 1);
  tg.pins.set(String(chat_id), 999);
  const on = await f.api("/v1/health/pin", { method: "POST", id: "enable-2", body: { enabled: true, expected_revision: 2, target } });
  assert.equal(on.status, 200);
  using sql = new DatabaseSync(f.db, { readOnly: true });
  await wait_for_for_tests(() => sql.prepare(`SELECT 1 FROM outbox_messages WHERE operation='pin'
    AND health_revision=3 AND status='dead_letter' AND json_extract(delivery_result_json,'$.reason')='pin_conflict'`).get() !== undefined);
  assert.equal(tg.calls.filter((call) => call.method === "pinChatMessage").length, 1);
  assert.equal(tg.pins.get(String(chat_id)), 999);
  assert.equal((await f.cli(["health-pin", "--help"])).status, 0);
});

for (const scenario of ["lost pin and unpin receipts", "lost pin receipt with an unrelated pin", "confirmed pin and lost unpin receipt"]) {
  test(`restart reconciles ${scenario}`, { timeout: 12_000 }, async (t) => {
    const f = await create_core_fixture_for_tests(t);
    const tg = await create_telegram_fixture_for_tests(t);
    const env = { ...tg.env_for_database(f.db), TELEGRAM_HEALTH_CHAT_ID: String(chat_id) };
    const pin_confirmed = scenario === "confirmed pin and lost unpin receipt";
    const pin_owned = scenario !== "lost pin receipt with an unrelated pin";
    if (!pin_confirmed) {
      tg.hooks.set("pinChatMessage", (call, res) => {
        tg.pins.set(String(chat_id), Number(call.args.message_id));
        res.destroy();
        return true;
      });
    }
    const core = await f.start(env);
    using sql = new DatabaseSync(f.db, { readOnly: true });
    await wait_for_for_tests(() => sql.prepare("SELECT status FROM outbox_messages WHERE operation='pin'").get()?.status
      === (pin_confirmed ? "sent" : "response_lost"));
    const remote_id = tg.pins.get(String(chat_id));
    assert.ok(remote_id !== undefined);
    if (!pin_owned) tg.pins.set(String(chat_id), 999);
    tg.hooks.set("unpinChatMessage", (call, res) => {
      assert.equal(call.args.message_id, remote_id);
      tg.pins.delete(String(chat_id));
      res.destroy();
      return true;
    });
    const off = await f.api("/v1/health/pin", { method: "POST", id: "off-after-pin", body: { enabled: false, expected_revision: 1 } });
    assert.equal(off.status, 200);
    if (pin_confirmed) {
      await wait_for_for_tests(() => sql.prepare("SELECT status FROM outbox_messages WHERE operation='unpin'").get()?.status === "response_lost");
    }
    core.child.kill("SIGTERM");
    assert.equal((await core.finished).status, 0);
    const lookup_count = tg.calls.filter((call) => call.method === "getChat").length;
    await f.start(env);
    if (pin_owned) {
      await wait_for_for_tests(() => sql.prepare(`SELECT 1 FROM outbox_messages WHERE operation='unpin' AND status='sent'
        AND json_extract(delivery_result_json,'$.kind')='observed_unpinned'`).get() !== undefined);
    } else {
      await wait_for_for_tests(() => sql.prepare(`SELECT 1 FROM outbox_messages WHERE operation='pin' AND status='response_lost'
        AND json_extract(delivery_result_json,'$.reason')='unpin_state_unverified'`).get() !== undefined);
    }
    const health = pin_health.parse(await (await f.api("/v1/health")).json()).pin;
    assert.equal(health.enabled, false);
    assert.equal(health.actual[0]?.state, pin_owned ? "unpinned" : "unknown");
    assert.deepEqual(health.pending, pin_owned ? [] : [{ operation: "pin", status: "response_lost", reason: "unpin_state_unverified" }]);
    assert.ok(tg.calls.filter((call) => call.method === "getChat").length > lookup_count);
    assert.deepEqual(tg.calls.filter((call) => call.method === "unpinChatMessage").map((call) => call.args.message_id),
      pin_owned ? [remote_id] : []);
    assert.equal(tg.pins.get(String(chat_id)), pin_owned ? undefined : 999);
    if (!pin_owned) {
      const result = await f.cli(["health"]);
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /"reason":"unpin_state_unverified"/);
    }
    assert.equal(tg.calls.filter((call) => call.method === "sendMessage").length, 1);
    assert.equal(tg.calls.filter((call) => call.method === "pinChatMessage").length, 1);
  });
}

for (const restart of [false, true]) {
  test(`a pin applied after an empty getChat is cleaned up ${restart ? "after restart" : "while core keeps running"}`,
    { timeout: 15_000 }, async (t) => {
      const f = await create_core_fixture_for_tests(t);
      const tg = await create_telegram_fixture_for_tests(t);
      const env = { ...tg.env_for_database(f.db), TELEGRAM_HEALTH_CHAT_ID: String(chat_id) };
      const lost_pin = Promise.withResolvers<number>();
      tg.hooks.set("pinChatMessage", (call, res) => {
        lost_pin.resolve(Number(call.args.message_id));
        res.destroy();
        return true;
      });
      const core = await f.start(env);
      const remote_id = await lost_pin.promise;
      using sql = new DatabaseSync(f.db, { readOnly: true });
      const pin_row = () => sql.prepare(`SELECT status, attempts, next_attempt_at,
        json_extract(delivery_result_json,'$.reason') AS reason FROM outbox_messages WHERE operation='pin'`).get();
      await wait_for_for_tests(() => pin_row()?.status === "response_lost");
      const off = await f.api("/v1/health/pin", { method: "POST", id: "off-before-late-pin", body: { enabled: false, expected_revision: 1 } });
      assert.equal(off.status, 200);
      const get_health = async () => pin_health.parse(await (await f.api("/v1/health")).json()).pin;
      const lookups = () => tg.calls.filter((call) => call.method === "getChat");
      const unpins = () => tg.calls.filter((call) => call.method === "unpinChatMessage");
      await wait_for_for_tests(() => lookups().length >= 2 && !sql.prepare("SELECT 1 FROM outbox_messages WHERE status='sending'").get());
      const pending = await get_health();
      assert.equal(pending.enabled, false);
      assert.equal(pending.actual[0]?.state, "unknown", `after empty getChat with ${unpins().length} unpin calls`);
      assert.ok(pending.pending.some((row) => row.operation === "pin" && row.status === "response_lost"));
      assert.equal(unpins().length, 0);
      const due_at = Number(pin_row()?.next_attempt_at);
      assert.ok(due_at > Date.now());
      await setTimeout(250);
      assert.equal(lookups().length, 2);

      if (restart) {
        core.child.kill("SIGTERM");
        assert.equal((await core.finished).status, 0);
        using legacy = new DatabaseSync(f.db);
        const now = Date.now();
        const inserted = legacy.prepare(`INSERT INTO outbox_messages (id,scope_id,dedupe_key,target_snapshot_json,content_json,
          schema_version,status,next_attempt_at,created_at,finished_at,operation,health_revision,managed_send_id,remote_message_id,
          attempts,claim_generation,delivery_result_json)
          SELECT 'legacy-unpin', pin.scope_id, 'health:unpin:2:' || pin.managed_send_id, pin.target_snapshot_json, '{}',
            1,'sent',?,?,?,'unpin',2,pin.managed_send_id,pin.remote_message_id,1,1,
            '{"kind":"sent","remote_id":null,"observed_unpinned":true}'
          FROM outbox_messages pin WHERE pin.operation='pin' AND pin.status='response_lost'`).run(now, now, now);
        assert.equal(inserted.changes, 1);
        tg.pins.set(String(chat_id), remote_id);
        await f.start(env);
      } else {
        const unrelated = Promise.withResolvers<void>();
        tg.hooks.set("getChat", (_call, res) => {
          res.end(JSON.stringify({ ok: true, result: { id: chat_id, pinned_message: { message_id: remote_id,
            from: { id: 900, is_bot: true } } } }));
          unrelated.resolve();
          return true;
        });
        tg.updates.push(telegram_message_for_tests(93, "请确认收到消息"));
        await enqueue_telegram_reply_for_tests(f.db, 93);
        await wait_for_for_tests(() => tg.messages.size === 2);
        await unrelated.promise;
        await wait_for_for_tests(() => pin_row()?.reason === "unpin_state_unverified");
        assert.equal((await get_health()).actual[0]?.state, "unknown");
        assert.equal(unpins().length, 0);
        tg.hooks.delete("getChat");
        tg.pins.set(String(chat_id), remote_id);
      }

      await wait_for_for_tests(() => sql.prepare(`SELECT 1 FROM outbox_messages WHERE operation='unpin' AND status='sent'
        AND json_extract(delivery_result_json,'$.observed_unpinned') IS NULL`).get() !== undefined);
      const cleaned = await get_health();
      assert.equal(cleaned.actual[0]?.state, "unpinned");
      assert.deepEqual(cleaned.pending, []);
      assert.equal(tg.pins.has(String(chat_id)), false);
      assert.deepEqual(unpins().map((call) => call.args), [{ chat_id: String(chat_id), message_id: remote_id }]);
      assert.equal(tg.calls.filter((call) => call.method === "pinChatMessage").length, 1);
      assert.equal(lookups().length, restart ? 4 : 5);
    });
}

test("a replacement pin waits for rate-limited cleanup and pins after the old message is unpinned", { timeout: 12_000 }, async (t) => {
  const f = await create_core_fixture_for_tests(t);
  const tg = await create_telegram_fixture_for_tests(t);
  const env = { ...tg.env_for_database(f.db), TELEGRAM_HEALTH_CHAT_ID: String(chat_id) };
  await f.start(env);
  await wait_for_for_tests(() => tg.pins.has(String(chat_id)));
  const old_id = tg.pins.get(String(chat_id));
  tg.hooks.set("unpinChatMessage", (_call, res) => {
    tg.hooks.delete("unpinChatMessage");
    res.writeHead(429).end(JSON.stringify({ ok: false, error_code: 429, parameters: { retry_after: 2 } }));
    return true;
  });
  const change = (enabled: boolean, expected_revision: number) => f.api("/v1/health/pin", {
    method: "POST", id: `pin-choice-${expected_revision}`, body: { enabled, expected_revision },
  });
  assert.equal((await change(false, 1)).status, 200);
  using sql = new DatabaseSync(f.db, { readOnly: true });
  await wait_for_for_tests(() => sql.prepare(`SELECT 1 FROM outbox_messages WHERE operation='unpin'
    AND status='queued' AND attempts=1`).get() !== undefined);
  assert.equal((await change(true, 2)).status, 200);
  await wait_for_for_tests(() => sql.prepare(`SELECT 1 FROM outbox_messages WHERE operation='pin' AND health_revision=3`).get() !== undefined);
  await setTimeout(400);
  assert.equal(sql.prepare(`SELECT status FROM outbox_messages WHERE operation='pin' AND health_revision=3`).get()?.status, "queued");
  assert.equal(tg.pins.get(String(chat_id)), old_id);
  await wait_for_for_tests(() => sql.prepare(`SELECT status FROM outbox_messages WHERE operation='pin' AND health_revision=3`).get()?.status === "sent");
  const new_id = tg.pins.get(String(chat_id));
  assert.ok(new_id !== undefined && new_id !== old_id);
  assert.deepEqual(tg.calls.filter((call) => call.method === "pinChatMessage" || call.method === "unpinChatMessage")
    .map((call) => [call.method, call.args.message_id]), [
    ["pinChatMessage", old_id], ["unpinChatMessage", old_id], ["unpinChatMessage", old_id], ["pinChatMessage", new_id],
  ]);
});

for (const scenario of ["topic switch", "disable and re-enable", "third-party pin", "legacy dead letter"] as const) {
  test(`a lost health pin receipt does not strand its replacement after ${scenario}`, { timeout: 15_000 }, async (t) => {
    const f = await create_core_fixture_for_tests(t);
    const tg = await create_telegram_fixture_for_tests(t);
    const chat = String(chat_id);
    const old_topic = String(topic_id);
    const new_topic = scenario === "disable and re-enable" ? old_topic : String(topic_id + 1);
    const foreign_id = 999;
    const env = { ...tg.env_for_database(f.db), TELEGRAM_HEALTH_CHAT_ID: chat, TELEGRAM_HEALTH_TOPIC_ID: old_topic };
    const applied = Promise.withResolvers<number>();
    const drop_receipt = Promise.withResolvers<void>();
    t.after(() => drop_receipt.resolve());
    tg.hooks.set("pinChatMessage", async (call, res) => {
      tg.hooks.delete("pinChatMessage");
      const message_id = Number(call.args.message_id);
      tg.pins.set(chat, message_id);
      applied.resolve(message_id);
      await drop_receipt.promise;
      res.destroy();
      return true;
    });
    const core = await f.start(env);
    const old_id = await applied.promise;
    using sql = new DatabaseSync(f.db, { readOnly: true });
    const pin_row = (revision: number) => sql.prepare(`SELECT status, claim_generation,
      json_extract(delivery_result_json,'$.reason') AS reason FROM outbox_messages
      WHERE operation='pin' AND health_revision=?`).get(revision);
    const change = (id: string, body: object) => f.api("/v1/health/pin", { method: "POST", id, body });
    const prior = { enabled: false, expected_revision: 1 };
    const toggled = scenario === "disable and re-enable";
    if (toggled) assert.equal((await change("turn-pin-off", prior)).status, 200);
    const revision = toggled ? 3 : 2;
    const replacement = { enabled: true, expected_revision: revision - 1,
      target: { ...target, topic: { kind: "topic", topic_id: new_topic } } };
    const on = await change("replace-health-pin", replacement);
    assert.equal(on.status, 200);
    const setting_receipt = z.object({ revision: z.number() });
    assert.equal(setting_receipt.parse(await on.json()).revision, revision);

    const legacy = scenario === "legacy dead letter";
    tg.hooks.set("getChat", (_call, res) => {
      if (pin_row(1)?.status === "sending") {
        res.end(JSON.stringify({ ok: true, result: { id: chat_id } }));
        return true;
      }
      tg.hooks.delete("getChat");
      if (!legacy) return false;
      res.end(JSON.stringify({ ok: true, result: { id: chat_id,
        pinned_message: { message_id: old_id, from: { id: 900, is_bot: true } } } }));
      return true;
    });
    drop_receipt.resolve();
    tg.updates.push(telegram_message_for_tests(94, "系统状态如何？"));
    await enqueue_telegram_reply_for_tests(f.db, 94);
    await wait_for_for_tests(() => pin_row(revision)?.reason != null);
    assert.equal(pin_row(revision)?.status, legacy ? "dead_letter" : "queued", JSON.stringify(pin_row(revision)));
    assert.ok(["response_lost", "sending"].includes(String(pin_row(1)?.status)));
    const health_before = pin_health.parse(await (await f.api("/v1/health")).json()).pin;
    assert.equal(health_before.actual[0]?.state, "unknown");
    const delayed_off = await change(toggled ? "turn-pin-off" : "late-pin-off", prior);
    assert.equal(delayed_off.status, toggled ? 200 : 409);
    if (toggled) assert.equal(setting_receipt.parse(await delayed_off.json()).revision, 2);
    await wait_for_for_tests(() => sql.prepare(`SELECT 1 FROM outbox_messages WHERE health_revision IS NULL
      AND operation='send' AND status='sent'`).get() !== undefined);
    assert.equal(pin_row(revision)?.status, legacy ? "dead_letter" : "queued");

    if (legacy) {
      await wait_for_for_tests(() => sql.prepare("SELECT 1 FROM outbox_messages WHERE operation='unpin' AND status='sent'").get() !== undefined);
      assert.equal(tg.pins.has(chat), false);
    }
    core.child.kill("SIGKILL");
    assert.equal((await core.finished).signal, "SIGKILL");
    if (legacy) {
      using writer = new DatabaseSync(f.db);
      const saved = writer.prepare(`UPDATE outbox_messages SET delivery_result_json=json_remove(delivery_result_json,'$.conflict_checked')
        WHERE operation='pin' AND health_revision=? AND status='dead_letter'`).run(revision);
      assert.equal(saved.changes, 1);
    }
    if (scenario === "third-party pin") tg.pins.set(chat, foreign_id);
    const reopened = await f.start({ ...env, TELEGRAM_PINNED_STATUS: "false" });
    const receipt = await f.api(`/v1/receipts/${chat_id}:94?telegram_user_id=${user_id}`);
    assert.equal(receipt.status, 200);
    assert.equal(z.object({ delivery: z.object({ status: z.string() }) }).parse(await receipt.json()).delivery.status, "sent");
    assert.ok([...tg.messages.values()].some((message) => message.text === "系统状态如何？ · -111:94"));
    await wait_for_for_tests(() => pin_row(revision)?.status === (scenario === "third-party pin" ? "dead_letter" : "sent"));
    const health = pin_health.parse(await (await f.api("/v1/health")).json()).pin;
    assert.equal(health.enabled, true);
    assert.equal(health.revision, revision);
    const mutations = tg.calls.filter((call) => call.method === "pinChatMessage" || call.method === "unpinChatMessage")
      .map((call) => [call.method, call.args.message_id]);
    if (scenario === "third-party pin") {
      assert.equal(pin_row(revision)?.reason, "pin_conflict");
      assert.equal(health.actual[0]?.state, "unknown");
      assert.equal(tg.pins.get(chat), foreign_id);
      assert.deepEqual(mutations, [["pinChatMessage", old_id]]);
      const conflict = pin_row(revision);
      reopened.child.kill("SIGTERM");
      assert.equal((await reopened.finished).status, 0);
      await f.start(env);
      assert.deepEqual(pin_row(revision), conflict);
      assert.equal(tg.pins.get(chat), foreign_id);
    } else {
      const new_id = tg.pins.get(chat);
      assert.ok(new_id !== undefined && new_id !== old_id);
      assert.equal(tg.messages.get(new_id)?.message_thread_id, Number(new_topic));
      assert.deepEqual(health.actual.map((row) => row.state), ["unpinned", "pinned"]);
      assert.deepEqual(health.pending, []);
      assert.deepEqual(mutations, [["pinChatMessage", old_id], ["unpinChatMessage", old_id], ["pinChatMessage", new_id]]);
    }
  });
}

test("an applied send with a lost response remains unknown across restart and is never sent again", { timeout: 13_000 }, async (t) => {
  const f = await create_core_fixture_for_tests(t);
  const tg = await create_telegram_fixture_for_tests(t);
  tg.hooks.set("sendMessage", (call, res) => {
    tg.messages.set(889, call.args);
    res.destroy();
    return true;
  });
  tg.updates.push(telegram_message_for_tests(21, "请确认收到消息"));
  const core = await f.start(tg.env_for_database(f.db));
  using sql = new DatabaseSync(f.db, { readOnly: true });
  await enqueue_telegram_reply_for_tests(f.db, 21);
  await wait_for_for_tests(() => sql.prepare("SELECT 1 FROM outbox_messages WHERE status='response_lost'").get() !== undefined);
  assert.equal(tg.messages.size, 1);
  core.child.kill("SIGKILL");
  assert.equal((await core.finished).signal, "SIGKILL");
  await f.start(tg.env_for_database(f.db));
  await wait_for_for_tests(() => tg.calls.filter((call) => call.method === "getUpdates").length >= 4);
  const health = outbox_health.parse(await (await f.api("/v1/health")).json());
  assert.deepEqual(health.outbox, [{ status: "response_lost", count: 1 }]);
  const receipt = await f.api(`/v1/receipts/${chat_id}:21?telegram_user_id=${user_id}`);
  assert.equal(receipt.status, 200);
  assert.equal(z.object({ delivery: z.object({ status: z.string() }) }).parse(await receipt.json()).delivery.status, "response_lost");
  assert.equal(tg.calls.filter((call) => call.method === "sendMessage").length, 1);
});

for (const failure of ["core crash", "channel deadline"] as const) {
  test(`an in-flight Outbox send remains unknown after ${failure}`, { timeout: 12_000 }, async (t) => {
    const f = await create_core_fixture_for_tests(t);
    const tg = await create_telegram_fixture_for_tests(t);
    let socket_closed = false;
    tg.hooks.set("sendMessage", (call, res) => {
      tg.messages.set(890, call.args);
      res.once("close", () => { socket_closed = true; });
      return true;
    });
    tg.updates.push(telegram_message_for_tests(22, "请确认收到消息"));
    const core = f.launch(tg.env_for_database(f.db), "src/bootstrap/role-process.ts");
    await wait_for_for_tests(() => tg.calls.some(call => call.args.offset === 23));
    await enqueue_telegram_reply_for_tests(f.db, 22);
    await wait_for_for_tests(() => tg.messages.size === 1);
    using sql = new DatabaseSync(f.db, { readOnly: true });
    assert.equal(sql.prepare("SELECT status FROM outbox_messages").get()?.status, "sending");
    if (failure === "core crash") {
      core.child.kill("SIGKILL");
      assert.equal((await core.finished).signal, "SIGKILL");
      assert.equal(sql.prepare("SELECT status FROM outbox_messages").get()?.status, "sending");
      await f.start(tg.env_for_database(f.db));
    }
    await wait_for_for_tests(() => socket_closed && sql.prepare("SELECT status FROM outbox_messages").get()?.status === "response_lost", 6500);
    assert.equal(sql.prepare("SELECT attempts FROM outbox_messages").get()?.attempts, 1);
    assert.equal(tg.calls.filter((call) => call.method === "sendMessage").length, 1);
  });
}

test("a superseded health send that returns a rate limit leaves no queued retry", { timeout: 10_000 }, async (t) => {
  const f = await create_core_fixture_for_tests(t);
  const tg = await create_telegram_fixture_for_tests(t);
  const send = Promise.withResolvers<void>();
  t.after(() => send.resolve());
  tg.hooks.set("sendMessage", async (_call, res) => {
    await send.promise;
    res.writeHead(429).end(JSON.stringify({ ok: false, error_code: 429, parameters: { retry_after: 1 } }));
    return true;
  });
  await f.start({ ...tg.env_for_database(f.db), TELEGRAM_HEALTH_CHAT_ID: String(chat_id) });
  await wait_for_for_tests(() => tg.calls.some((call) => call.method === "sendMessage"));
  const off = await f.api("/v1/health/pin", { method: "POST", id: "off", body: { enabled: false, expected_revision: 1 } });
  assert.equal(off.status, 200);
  send.resolve();
  using sql = new DatabaseSync(f.db, { readOnly: true });
  await wait_for_for_tests(() => sql.prepare("SELECT status FROM outbox_messages").get()?.status === "cancelled");
  assert.equal(sql.prepare("SELECT attempts FROM outbox_messages").get()?.attempts, 1);
});

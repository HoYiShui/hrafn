import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import type { TelegramClient } from "../../src/adapters/telegram/client.js";
import { poll_telegram, type TelegramPollStatus } from "../../src/adapters/telegram/poll.js";
import { start_session_runtime } from "../../src/bootstrap/session-runtime.js";
import { get_pending_text_notice } from "../../src/runtime/session-text.js";
import { run_outbox } from "../../src/delivery/outbox-worker.js";
import { open_database, type Database } from "../../src/store/db.js";

const target = { channel: "telegram", chat_id: "-100", topic: { kind: "topic", topic_id: "42" } } as const;
const general_target = { ...target, topic: { kind: "general" } } as const;
const replacement = { channel: "telegram", chat_id: "-200", topic: { kind: "topic", topic_id: "73" } } as const;
const access = { source: "telegram:10", users: new Set(["7"]), chats: new Set(["-100", "-200"]) };
const session_ref = "00000000-0000-4000-8000-000000000001";
const view_ref = "00000000-0000-4000-8000-000000000002";
const scope_ref = "00000000-0000-4000-8000-000000000003";
const system_ref = "00000000-0000-4000-8000-000000000004";

async function open_delivery_database_for_tests(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "hrafn-delivery-unit-"));
  const path = join(dir, "state.sqlite");
  const db = await open_database(path).catch(error => {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  });
  t.after(async () => {
    try { await db.close(); } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  const sql = new DatabaseSync(path);
  sql.exec("PRAGMA foreign_keys=ON; INSERT INTO conversation_scopes VALUES ('general','general',NULL,0);");
  sql.prepare("INSERT INTO trading_systems VALUES (?,'Synthetic','draft',0,0)").run(system_ref);
  sql.prepare(`INSERT INTO trading_sessions (id,system_id,status,route_json,schema_version,created_at)
    VALUES (?,?,'active',?,1,0)`).run(session_ref, system_ref, JSON.stringify(target));
  sql.prepare("INSERT INTO conversation_scopes VALUES (?,'session',?,0)").run(scope_ref, session_ref);
  return { db, sql, path };
}

function telegram_message_for_tests(update_id: number, chat: number, thread: number, is_topic_message = true) {
  return { update_id, message: { message_id: update_id, chat: { id: chat, is_forum: true }, message_thread_id: thread, is_topic_message,
    date: 1, from: { id: 7, is_bot: false }, text: "请确认收到消息" } };
}

function telegram_callback_for_tests(update_id: number, user: number, chat = -100, is_topic_message = true) {
  return { update_id, callback_query: { from: { id: user, is_bot: false }, data: `session:approve:${view_ref}`,
    message: { chat: { id: chat, is_forum: true }, date: 1, message_thread_id: 42, is_topic_message, message_id: 13 } } };
}

test("Telegram reconnects at the committed offset and routes only the authorized chat and Topic", { timeout: 5_000 }, async t => {
  const fixture = await open_delivery_database_for_tests(t);
  const { db } = fixture;
  using sql = fixture.sql;
  const end = new AbortController();
  const status: TelegramPollStatus = { last_poll_at: null, connected: false };
  const topic_message = telegram_message_for_tests(10, -100, 42);
  await using sessions = await start_session_runtime(fixture.path);
  const offsets: (number | undefined)[] = [];
  const client: TelegramClient = {
    async request() { assert.fail("Polling must not send messages"); },
    async get_updates(offset) {
      offsets.push(offset);
      switch (offsets.length) {
        case 1: return [topic_message];
        case 2:
          assert.equal(status.connected, true);
          assert.equal(sql.prepare("SELECT source_event_id FROM inbox_events").get()?.source_event_id, "10");
          return undefined;
        case 3:
          assert.equal(status.connected, false);
          return [topic_message, telegram_callback_for_tests(11, 99), telegram_callback_for_tests(12, 7, -300, false),
            telegram_message_for_tests(13, -200, 42), telegram_message_for_tests(14, -100, 43),
            telegram_message_for_tests(15, -100, 42, false), telegram_callback_for_tests(16, 7)];
        case 4:
          end.abort();
          return [];
        default: assert.fail("Unexpected extra poll");
      }
    },
  };
  await poll_telegram(db, client, access, status, sessions, end.signal);
  assert.deepEqual(offsets, [undefined, 11, 11, 17]);
  assert.equal(status.connected, true);
  assert.ok(status.last_poll_at);
  const other_chat = { ...target, chat_id: "-200" };
  const other_topic = { ...target, topic: { kind: "topic", topic_id: "43" } };
  const scope = (route: object) => sql.prepare(`SELECT c.id FROM conversation_scopes c JOIN trading_sessions s
    ON s.id=c.session_id WHERE s.route_json=?`).get(JSON.stringify(route))?.id;
  const chat_scope = scope(other_chat), topic_scope = scope(other_topic);
  assert.equal(new Set([scope_ref, "general", chat_scope, topic_scope]).size, 4);
  assert.deepEqual(sql.prepare(`SELECT source_event_id, kind, scope_id, json_extract(payload_json,'$.target') AS target
    FROM inbox_events ORDER BY source_event_id`).all().map(row => ({ ...row })), [
    { source_event_id: "10", kind: "user_message", scope_id: scope_ref, target: JSON.stringify(target) },
    { source_event_id: "13", kind: "user_message", scope_id: chat_scope, target: JSON.stringify(other_chat) },
    { source_event_id: "14", kind: "user_message", scope_id: topic_scope, target: JSON.stringify(other_topic) },
    { source_event_id: "15", kind: "user_message", scope_id: "general", target: JSON.stringify(general_target) },
    { source_event_id: "16", kind: "user_callback", scope_id: scope_ref, target: JSON.stringify(target) },
  ]);
  const button = sql.prepare("SELECT json_extract(payload_json,'$.operation') AS operation FROM inbox_events WHERE source_event_id='16'").get();
  assert.deepEqual(JSON.parse(String(button?.operation)), { kind: "button", session_ref, view_ref, decision: "approve", message_id: 13 });
  assert.deepEqual(sql.prepare(`SELECT m.scope_id,m.target_snapshot_json FROM outbox_messages m
    JOIN inbox_events e ON m.dedupe_key IN ('telegram:pending:'||e.id,'telegram:reply:'||e.id)
    ORDER BY e.source_event_id`).all().map(row => ({ ...row })), [
    { scope_id: scope_ref, target_snapshot_json: JSON.stringify(target) },
    { scope_id: chat_scope, target_snapshot_json: JSON.stringify(other_chat) },
    { scope_id: topic_scope, target_snapshot_json: JSON.stringify(other_topic) },
    { scope_id: scope_ref, target_snapshot_json: JSON.stringify(target) },
  ]);
  assert.equal(sql.prepare("SELECT count(*) n FROM outbox_messages").get()?.n, 4);
});

async function record_topic_receipt_for_tests(db: Database, source_event_id: string) {
  const receipt = await db.execute("record_topic_text", {
    authorization: { source: access.source, scope_ref, principal: { kind: "user", id: "7" } },
    target, source_event_id, text: "请确认收到消息", received_at: Date.now() - 3000,
  });
  assert.ok(receipt && receipt.kind === "accepted");
  return receipt.event_ref;
}

test("Telegram Topic ingress preserves the existing receipt for its outbox dedupe key", async t => {
  const { db, sql: database } = await open_delivery_database_for_tests(t);
  using sql = database;
  sql.exec(`CREATE TRIGGER existing_reply AFTER INSERT ON inbox_events WHEN NEW.source_event_id='duplicate-reply' BEGIN
    INSERT INTO outbox_messages (id,scope_id,dedupe_key,target_snapshot_json,content_json,
      schema_version,status,next_attempt_at,created_at) VALUES ('existing',NEW.scope_id,'telegram:pending:'||NEW.id,
      json_extract(NEW.payload_json,'$.target'),'{ "text": "Original reply" }',1,'queued',11,10);
  END`);
  const input_ref = await record_topic_receipt_for_tests(db, "duplicate-reply");
  const row = sql.prepare(`SELECT id,target_snapshot_json,content_json,status,next_attempt_at,created_at,finished_at,delivery_result_json
    FROM outbox_messages WHERE dedupe_key=?`).get(`telegram:pending:${input_ref}`);
  assert.deepEqual({ ...row }, { id: "existing", target_snapshot_json: JSON.stringify(target), content_json: '{ "text": "Original reply" }',
    status: "queued", next_attempt_at: 11, created_at: 10, finished_at: null, delivery_result_json: null });
  assert.equal(sql.prepare("SELECT semantic_status FROM inbox_events WHERE id=?").get(input_ref)?.semantic_status, "pending");
});

test("a lost Topic send receipt stays unknown across Outbox recovery while an explicit rejection retries", { timeout: 5_000 }, async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 10_000 });
  const fixture = await open_delivery_database_for_tests(t);
  const { db } = fixture;
  using sql = fixture.sql;
  const lost = await record_topic_receipt_for_tests(db, "lost");
  const sends: object[] = [];
  async function send_once_for_tests(result: Awaited<ReturnType<TelegramClient["request"]>>) {
    const end = new AbortController();
    const client: TelegramClient = {
      async get_updates() { assert.fail("Outbox must not poll"); },
      async request(method, args) {
        assert.equal(method, "sendMessage");
        sends.push(args);
        end.abort();
        return result;
      },
    };
    await run_outbox(db, client, access, AbortSignal.any([end.signal, AbortSignal.timeout(2_000)]));
  }
  const read_delivery = sql.prepare(`SELECT scope_id,target_snapshot_json,status,attempts,result_remote_message_id,
    json_extract(delivery_result_json,'$.kind') AS outcome FROM outbox_messages WHERE dedupe_key=?`);
  const lost_key = `telegram:pending:${lost}`;
  await send_once_for_tests({ kind: "unknown" });
  const unknown = { scope_id: scope_ref, target_snapshot_json: JSON.stringify(target), status: "response_lost", attempts: 1,
    result_remote_message_id: null, outcome: "response_lost" };
  assert.deepEqual({ ...read_delivery.get(lost_key) }, unknown);
  t.mock.timers.tick(60_000);
  await db.execute("recover_outbox", Date.now());
  assert.equal(await db.execute("has_due_outbox_message", Date.now()), false);

  const retry = await record_topic_receipt_for_tests(db, "retry");
  const retry_key = `telegram:pending:${retry}`;
  await send_once_for_tests({ kind: "rejected", retry_after_ms: 1_000 });
  assert.deepEqual({ ...read_delivery.get(retry_key) }, { ...unknown, status: "queued", outcome: "rejected" });
  assert.equal(await db.execute("has_due_outbox_message", Date.now()), false);
  t.mock.timers.tick(1_000);
  assert.equal(await db.execute("has_due_outbox_message", Date.now()), true);
  await send_once_for_tests({ kind: "ok", value: { chat: { id: -100 }, message_thread_id: 42, message_id: 81 } });
  assert.deepEqual({ ...read_delivery.get(retry_key) }, { ...unknown, status: "sent", attempts: 2, result_remote_message_id: "81", outcome: "sent" });
  assert.deepEqual({ ...read_delivery.get(lost_key) }, unknown);
  assert.deepEqual(sends, [lost, retry, retry].map(id => ({
    chat_id: "-100", message_thread_id: 42, text: get_pending_text_notice("telegram", id),
    reply_markup: { inline_keyboard: [[{ text: "确认放弃这条消息", callback_data: `recover:withdraw_text:${id}` }]] },
  })));
});

test("a late pin receipt cleans up the original message and preserves the newer health target", { timeout: 5_000 }, async t => {
  const fixture = await open_delivery_database_for_tests(t);
  const { db } = fixture;
  using sql = fixture.sql;
  await db.execute("initialize_health_setting", { target, enabled: true, now: Date.now() });
  const end = new AbortController();
  const calls: { method: string; args: object }[] = [];
  let pinned = false;
  const client: TelegramClient = {
    async get_updates() { assert.fail("Outbox must not poll"); },
    async request(method, args) {
      calls.push({ method, args });
      switch (method) {
        case "sendMessage": return { kind: "ok", value: { chat: { id: -100 }, message_thread_id: 42, message_id: 82 } };
        case "getChat": return { kind: "ok", value: { id: -100, ...(pinned && {
          pinned_message: { message_id: 82, from: { id: 10, is_bot: true } },
        }) } };
        case "pinChatMessage": {
          pinned = true;
          const choice = await db.execute("update_health_setting", { input: { expected_revision: 1, enabled: false, target: replacement },
            request_id: "new-health-target", allowed_chats: [...access.chats], now: Date.now() });
          assert.equal(choice.kind, "applied");
          const { pin } = await db.execute("get_delivery_status", undefined);
          assert.deepEqual(pin?.actual.map(({ state }) => state), ["unknown"]);
          assert.deepEqual(pin?.pending.map(({ operation, status }) => ({ operation, status })), [{ operation: "pin", status: "sending" }]);
          return { kind: "ok", value: true };
        }
        case "unpinChatMessage":
          end.abort();
          return { kind: "ok", value: true };
        default: assert.fail(`Unexpected Telegram operation ${method}`);
      }
    },
  };
  await run_outbox(db, client, access, AbortSignal.any([end.signal, AbortSignal.timeout(2_000)]));
  const [send, ...pin_calls] = calls;
  assert.partialDeepStrictEqual(send, { method: "sendMessage", args: { chat_id: "-100", message_thread_id: 42 } });
  assert.deepEqual(pin_calls, [
    { method: "getChat", args: { chat_id: "-100" } },
    { method: "pinChatMessage", args: { chat_id: "-100", message_id: 82, disable_notification: true } },
    { method: "getChat", args: { chat_id: "-100" } },
    { method: "unpinChatMessage", args: { chat_id: "-100", message_id: 82 } },
  ]);
  assert.deepEqual({ ...sql.prepare("SELECT revision,desired_enabled,target_snapshot_json,managed_send_id FROM health_settings").get() },
    { revision: 2, desired_enabled: 0, target_snapshot_json: JSON.stringify(replacement), managed_send_id: null });
  const original = sql.prepare("SELECT id FROM outbox_messages WHERE operation='send'").get()?.id;
  assert.equal(typeof original, "string");
  assert.deepEqual(sql.prepare(`SELECT operation,health_revision,target_snapshot_json,managed_send_id,remote_message_id,status
    FROM outbox_messages WHERE operation IN ('pin','unpin') ORDER BY health_revision`).all().map(row => ({ ...row })), [
    { operation: "pin", health_revision: 1, target_snapshot_json: JSON.stringify(target), managed_send_id: original, remote_message_id: "82", status: "sent" },
    { operation: "unpin", health_revision: 2, target_snapshot_json: JSON.stringify(target), managed_send_id: original, remote_message_id: "82", status: "sent" },
  ]);
  const { pin } = await db.execute("get_delivery_status", undefined);
  assert.deepEqual(pin, { enabled: false, revision: 2, actual: [{ send_ref: original, revision: 1, state: "unpinned" }], pending: [], failures: [] });
});

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { telegram_target } from "../../src/adapters/telegram/protocol.js";
import { session_command } from "../../src/contracts/session.js";
import { enqueue_message } from "../../src/delivery/outbox-store.js";
import { run_transaction } from "../../src/store/db-connection.js";
import { session_operations } from "../../src/tool_runtime/session.js";
import { wait_for_for_tests } from "./core-fixture.js";
import { chat_id, topic_id, user_id } from "./telegram-fixture.js";

// No model runs in these delivery tests. Only reply to an actual, committed Telegram input.
export async function enqueue_telegram_reply_for_tests(path: string, update: number) {
  using db = new DatabaseSync(path, { timeout: 1000 });
  const input = db.prepare(`SELECT id,scope_id,payload_json FROM inbox_events
    WHERE source='telegram:781' AND kind='user_message' AND source_event_id=?`);
  await wait_for_for_tests(() => !!input.get(String(update)));
  const row = z.object({ id: z.uuid(), scope_id: z.string(), payload_json: z.string() }).parse(input.get(String(update)));
  const { target, text } = z.object({ target: telegram_target, text: z.string().min(1) }).parse(JSON.parse(row.payload_json));
  assert.equal(target.topic.kind, "general");
  run_transaction(db, "write", 1, undefined, () => {
    const key = `telegram:reply:${row.id}`;
    const now = Date.now();
    enqueue_message(db, { scope_id: row.scope_id, key, target, text: `${text} · ${target.chat_id}:${update}`, now });
    const result = db.prepare(`UPDATE inbox_events SET semantic_status='processed',processed_at=?,
      processing_json=json_object('kind','general','message_ref',(SELECT id FROM outbox_messages WHERE dedupe_key=?),
        'outcome',json_object('kind','reply')) WHERE id=? AND semantic_status='pending' AND run_id IS NULL`)
      .run(now, key, row.id);
    assert.equal(result.changes, 1);
  });
}

// Supply the structured operation at the session boundary, keeping actual validation,
// authorization, idempotency, rendering and Telegram delivery in the test.
export function record_topic_intent_for_tests(path: string, id: number, raw: string, command: object,
  thread = topic_id, user = user_id) {
  using db = new DatabaseSync(path, { timeout: 1000 });
  db.exec("PRAGMA foreign_keys=ON");
  const target = { channel: "telegram", chat_id: String(chat_id), topic: { kind: "topic", topic_id: String(thread) } };
  const session_ref = db.prepare("SELECT id FROM trading_sessions WHERE route_json=? AND status='active'")
    .get(JSON.stringify(target))?.id;
  const parsed = session_command.safeParse(command);
  let operation: object;
  if ("kind" in command && command.kind === "create") operation = command;
  else if (parsed.success) operation = { kind: "command", session_ref, command: parsed.data };
  else {
    const invalid = { discuss: "invalid_discussion", read_recap: "invalid_recap", register_watch: "invalid_watch" };
    const kind = z.enum(["discuss", "read_recap", "register_watch"]).parse("kind" in command && command.kind);
    operation = { kind: invalid[kind], session_ref };
  }
  const receipt = run_transaction(db, "write", 1, undefined, () => session_operations.record_session_command.run(db, {
    now: Date.now(), request_id: String(id), operation,
    origin: { channel: "telegram", source: "telegram:781", user_id: String(user), target, raw },
  }));
  assert.equal(receipt.kind, "receipt");
  return receipt.json;
}

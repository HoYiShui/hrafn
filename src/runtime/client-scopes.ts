import { randomUUID } from "node:crypto";
import { z } from "zod";
import { telegram_target } from "../adapters/telegram/protocol.js";
import { define_operation } from "../store/db-operation.js";
import { scope_selector } from "../adapters/http/protocol.js";

const scope_row = z.object({ id: z.string(), kind: z.enum(["general", "session"]) });

export const client_scope_operations = {
  ensure_general_scope: define_operation("write", z.int().nonnegative(), (db, now) => {
    db.prepare(`INSERT INTO conversation_scopes (id, kind, created_at) VALUES (?, 'general', ?)
      ON CONFLICT(kind) WHERE kind='general' DO NOTHING`).run(randomUUID(), now);
    return null;
  }),
  get_telegram_topic_scope: define_operation("read", telegram_target, (db, target) => {
    if (target.topic.kind !== "topic") return null;
    const rows = db.prepare(`SELECT c.id, c.kind FROM conversation_scopes c
      JOIN trading_sessions s ON s.id=c.session_id WHERE c.kind='session' AND s.status='active'
      AND json_extract(s.route_json, '$.channel')='telegram'
      AND json_extract(s.route_json, '$.chat_id')=?
      AND json_extract(s.route_json, '$.topic.kind')='topic'
      AND json_extract(s.route_json, '$.topic.topic_id')=? LIMIT 2`).all(target.chat_id, target.topic.topic_id);
    return rows.length === 1 ? scope_row.parse(rows[0]) : null;
  }),
  get_client_scope: define_operation("read", scope_selector, (db, selector) => {
    const row = selector === "general"
      ? db.prepare("SELECT id, kind FROM conversation_scopes WHERE kind='general'").get()
      : db.prepare("SELECT id, kind FROM conversation_scopes WHERE kind='session' AND session_id=?")
        .get(selector.slice("session:".length));
    return row ? scope_row.parse(row) : null;
  }),
};

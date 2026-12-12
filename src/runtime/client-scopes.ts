import { randomUUID } from "node:crypto";
import { z } from "zod";
import { telegram_chat_id, telegram_target } from "../adapters/telegram/protocol.js";
import { enqueue_message, outbox_status } from "../delivery/outbox-store.js";
import { get_failed_text_notice, get_pending_text_notice } from "./session-text.js";
import { failed_session_input } from "./session-queue.js";
import { define_operation } from "../store/db-operation.js";
import { scope_selector } from "../adapters/http/protocol.js";
import { ingress_operations } from "./ingress.js";

const scope_row = z.object({ id: z.string(), kind: z.enum(["general", "session"]) });
const reply_delivery = z.object({ status: outbox_status, attempts: z.int().nonnegative(), finished_at: z.int().nonnegative().nullable() });

export const client_scope_operations = {
  ensure_general_scope: define_operation("write", z.int().nonnegative(), (db, now) => {
    db.prepare(`INSERT INTO conversation_scopes (id, kind, created_at) VALUES (?, 'general', ?)
      ON CONFLICT(kind) WHERE kind='general' DO NOTHING`).run(randomUUID(), now);
    return null;
  }),
  record_topic_text: define_operation("write", z.strictObject({ request: ingress_operations.record_inbound_event.input,
    target: telegram_target }), (db, { request, target }) => {
    const result = ingress_operations.record_inbound_event.run(db, request);
    if (result.kind !== "accepted") return result;
    const pending = db.prepare(`SELECT 1 FROM inbox_events e JOIN conversation_scopes c ON e.scope_id=c.id
      WHERE e.id=? AND c.kind='session' AND e.kind='user_message' AND e.semantic_status='pending' AND e.run_id IS NULL`)
      .get(result.event_ref);
    if (pending) enqueue_message(db, { scope_id: request.authorization.scope_ref, target,
      key: `telegram:pending:${result.event_ref}`, text: get_pending_text_notice("telegram", result.event_ref), now: request.received_at });
    return result;
  }),
  get_telegram_receipt: define_operation("read", z.object({ chat_id: telegram_chat_id,
    request: ingress_operations.get_inbound_receipt.input }), (db, { chat_id, request }) => {
    const { authorization, source_event_id } = request;
    const matches_chat = db.prepare(`SELECT 1 FROM inbox_events WHERE source=? AND source_event_id=? AND scope_id=?
      AND json_extract(payload_json, '$.target.chat_id')=?`).get(authorization.source, source_event_id, authorization.scope_ref, chat_id);
    if (!matches_chat) return { kind: "not_found" as const };
    const receipt = ingress_operations.get_inbound_receipt.run(db, request);
    if (receipt.kind !== "accepted") return receipt;
    const delivery = db.prepare(`SELECT status,attempts,finished_at FROM outbox_messages
      WHERE dedupe_key=? AND scope_id=?`).get(`telegram:reply:${receipt.event_ref}`, authorization.scope_ref);
    return delivery ? { ...receipt, delivery: reply_delivery.parse(delivery) } : receipt;
  }),
  get_client_result: define_operation("read", z.object({ event_ref: z.uuid(), scope_ref: z.string() }), (db, args) => {
    const row = db.prepare(`SELECT c.kind, e.semantic_status, r.status AS run_status, o.status, o.attempts, o.finished_at,
      ${failed_session_input} AS input_failed,
      json_extract(o.content_json,'$.text') AS text, json_extract(o.delivery_result_json,'$.kind') AS delivery,
      json_extract(e.processing_json,'$.outcome.kind') AS outcome
      FROM inbox_events e JOIN conversation_scopes c ON c.id=e.scope_id AND (c.kind='general'
        OR (c.kind='session' AND (json_extract(e.processing_json,'$.kind') IN ('session_command','withdrawn_text')
          OR (e.kind='user_message' AND e.run_id IS NOT NULL))))
      LEFT JOIN agent_runs r ON r.id=e.run_id
      LEFT JOIN outbox_messages o ON o.scope_id=e.scope_id AND o.operation='send' AND o.health_revision IS NULL
        AND o.dedupe_key=(CASE WHEN e.source='http' THEN 'http:reply:' ELSE 'telegram:reply:' END)||e.id
        AND (o.id=json_extract(e.processing_json,'$.message_ref') OR json_extract(e.processing_json,'$.kind')='telegram_command')
      WHERE e.id=? AND e.scope_id=?`).get(args.event_ref, args.scope_ref);
    if (!row) return null;
    if (row.status) {
      const delivery = reply_delivery.parse(row);
      return { state: "reply" as const, text: z.string().parse(row.text),
        delivery: row.delivery === "api_available" ? { ...delivery, status: "available" as const } : delivery };
    }
    if (row.outcome === "no_reply") return { state: "no_reply" as const };
    if (row.run_status === "failed" || row.input_failed === 1) return { state: "failed" as const,
      ...(row.kind === "session" && { notice: get_failed_text_notice(db, args.event_ref) }) };
    return row.semantic_status === "pending" ? { state: "pending" as const } : null;
  }),
  get_telegram_topic_scope: define_operation("read", telegram_target, (db, target) => {
    if (target.topic.kind !== "topic") return null;
    const rows = db.prepare(`SELECT c.id, c.kind, c.session_id session_ref FROM conversation_scopes c
      JOIN trading_sessions s ON s.id=c.session_id WHERE c.kind='session' AND s.status='active'
      AND json_extract(s.route_json, '$.channel')='telegram'
      AND json_extract(s.route_json, '$.chat_id')=?
      AND json_extract(s.route_json, '$.topic.kind')='topic'
      AND json_extract(s.route_json, '$.topic.topic_id')=? LIMIT 2`).all(target.chat_id, target.topic.topic_id);
    return rows.length === 1 ? scope_row.extend({ session_ref: z.string() }).parse(rows[0]) : null;
  }),
  get_client_scope: define_operation("read", scope_selector, (db, selector) => {
    const row = selector === "general"
      ? db.prepare("SELECT id, kind FROM conversation_scopes WHERE kind='general'").get()
      : db.prepare("SELECT id, kind FROM conversation_scopes WHERE kind='session' AND session_id=?")
        .get(selector.slice("session:".length));
    return row ? scope_row.parse(row) : null;
  }),
};

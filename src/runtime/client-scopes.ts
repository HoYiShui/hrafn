import { randomUUID } from "node:crypto";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { z } from "zod";
import { testnet_grants } from "../contracts/hl-testnet.js";
import { telegram_chat_id, telegram_message_id, telegram_target, telegram_text, topic_reply } from "../adapters/telegram/protocol.js";
import { enqueue_message, has_sent_topic_reminder, outbox_status } from "../delivery/outbox-store.js";
import { get_recap_command_receipt, recap_receipt_unavailable } from "../context/active-recap.js";
import { has_original_chart_reply, list_input_chart_drawings } from "../context/chart-drawings.js";
import type { ChartDrawing } from "../contracts/chart.js";
import { get_legacy_memory_order_reply } from "../context/session-results.js";
import { get_legacy_memory_clarification_reply, is_session_reply_current } from "../context/conversation.js";
import { get_failed_text_notice, get_pending_text_notice, get_stopped_text_recovery, model_pause_notice } from "./session-text.js";
import { failed_session_input, unresolved_stopped_text } from "./session-queue.js";
import { define_operation } from "../store/db-operation.js";
import { scope_selector } from "../adapters/http/protocol.js";
import { get_delivered_topic_proposal } from "../trading/proposal-views.js";
import { inbound_record_request, ingress_operations } from "./ingress.js";

const scope_row = z.object({ id: z.string(), kind: z.enum(["general", "session"]) });
const reply_delivery = z.object({ status: outbox_status, attempts: z.int().nonnegative(), finished_at: z.int().nonnegative().nullable() });
const topic_text = inbound_record_request.omit({ event: true }).extend({
  source_event_id: inbound_record_request.shape.event.shape.source_event_id,
  target: telegram_target, text: telegram_text, message_id: telegram_message_id.optional(), reply: topic_reply.optional(),
});
const topic_receipt_grace_ms = 2000;
const unavailable_reply = "当前无法查看这条回复。请重新查询。";
const client_result_request = z.object({ event_ref: z.uuid(), scope_ref: z.string(),
  simulate: z.boolean().optional(), testnet: testnet_grants.optional() });

export const client_result_input = `(c.kind='general' OR (c.kind='session' AND (
  json_extract(e.processing_json,'$.kind') IN ('session_command','withdrawn_text')
  OR (e.kind='user_message' AND e.run_id IS NOT NULL))))`;
export const client_result_columns = `c.kind, e.semantic_status, r.status AS run_status, o.status, o.attempts, o.finished_at,
  ${failed_session_input} AS input_failed, r.error_json->>'$.kind' AS run_error, o.id AS message_ref,
  json_extract(o.content_json,'$.text') AS text, json_extract(o.delivery_result_json,'$.kind') AS delivery,
  CASE WHEN o.status='sent' AND o.delivery_result_json->>'$.kind'='sent' AND o.result_remote_message_id IS NOT NULL
    THEN o.delivery_result_json->>'$.replacement_text' END AS replacement_text,
  CASE WHEN json_type(o.delivery_result_json,'$.replacement_text')='text' THEN EXISTS (
    SELECT 1 FROM trading_sessions s JOIN trading_systems t ON t.id=s.system_id
    WHERE s.id=c.session_id AND s.status='active' AND t.status<>'archived' AND s.route_json=o.target_snapshot_json
      AND (e.source='http' OR e.payload_json->'$.target'=o.target_snapshot_json)
      AND NOT EXISTS (SELECT 1 FROM tool_calls call WHERE call.id=e.processing_json->>'$.tool_call_ref'
        AND r.error_json->>'$.kind'='access_denied' AND r.error_json->>'$.model_call_ref'=call.model_call_id)
  ) END AS replacement_readable,
  json_extract(e.processing_json,'$.outcome.kind') AS outcome, e.processing_json->>'$.kind' AS disposition,
  ${unresolved_stopped_text} AS stopped_text_unresolved`;
export const client_result_joins = `LEFT JOIN agent_runs r ON r.id=e.run_id
  LEFT JOIN outbox_messages o ON o.scope_id=e.scope_id AND o.operation='send' AND o.health_revision IS NULL
    AND o.dedupe_key=(CASE WHEN e.source='http' THEN 'http:reply:' ELSE 'telegram:reply:' END)||e.id
    AND (o.id=json_extract(e.processing_json,'$.message_ref') OR json_extract(e.processing_json,'$.kind')='telegram_command')`;

type ReplyDelivery = Omit<z.infer<typeof reply_delivery>, "status"> & { status: z.infer<typeof outbox_status> | "available" };
export type ClientResult =
  | { state: "reply"; text: string; delivery: ReplyDelivery; chart_drawings?: ChartDrawing[]; notice?: never }
  | { state: "failed"; notice?: string; text?: never }
  | ({ state: "stopped"; text?: never } & Partial<ReturnType<typeof get_stopped_text_recovery>>)
  | { state: "no_reply" | "pending"; text?: never; notice?: never };

export function project_client_result(db: DatabaseSync, row: Record<string, SQLOutputValue>,
  args: Omit<z.infer<typeof client_result_request>, "scope_ref">,
  is_reply_current = (input_ref: string) => is_session_reply_current(db, input_ref)): ClientResult | null {
  if (row.status) {
    const delivery = reply_delivery.parse(row);
    const recap = get_recap_command_receipt(db, args.event_ref);
    const original = recap === undefined && typeof row.replacement_text !== "string" && is_reply_current(args.event_ref);
    // A replacement in a successful delivery receipt is the body that was sent.
    const text = recap !== undefined ? recap?.result.text ?? recap_receipt_unavailable
      : typeof row.replacement_text === "string" ? (row.replacement_readable === 1 ? row.replacement_text : unavailable_reply)
      : original ? z.string().parse(row.text)
      : get_legacy_memory_order_reply(db, z.uuid().parse(row.message_ref), args.event_ref, args)
        ?? get_legacy_memory_clarification_reply(db, z.uuid().parse(row.message_ref), args.event_ref) ?? unavailable_reply;
    const drawings = row.kind === "session" && original && has_original_chart_reply(db, args.event_ref)
      ? list_input_chart_drawings(db, args.event_ref) : [];
    return { state: "reply" as const, text, ...(drawings.length && { chart_drawings: drawings }),
      delivery: row.delivery === "api_available" ? { ...delivery, status: "available" as const } : delivery };
  }
  if (row.disposition === "generation_stopped") {
    return { state: "stopped", ...(row.stopped_text_unresolved === 1 && get_stopped_text_recovery(db, args.event_ref)) };
  }
  if (row.outcome === "no_reply") return { state: "no_reply" as const };
  if (row.run_status === "failed" || row.input_failed === 1) {
    const notice = row.kind === "session" ? get_failed_text_notice(db, args.event_ref)
      : row.run_error === "model_unavailable" ? model_pause_notice : undefined;
    return { state: "failed" as const, ...(notice && { notice }) };
  }
  return row.semantic_status === "pending" ? { state: "pending" as const } : null;
}

export const client_scope_operations = {
  ensure_general_scope: define_operation("write", z.int().nonnegative(), (db, now) => {
    db.prepare(`INSERT INTO conversation_scopes (id, kind, created_at) VALUES (?, 'general', ?)
      ON CONFLICT(kind) WHERE kind='general' DO NOTHING`).run(randomUUID(), now);
    return null;
  }),
  record_topic_text: define_operation("write", topic_text, (db, args) => {
    const { authorization, target, text, message_id, reply, source_event_id, received_at } = args;
    const { scope_ref, source, principal } = authorization;
    const target_json = JSON.stringify(target);
    if (target.topic.kind !== "topic" || !db.prepare(`SELECT 1 FROM conversation_scopes c
      JOIN trading_sessions s ON s.id=c.session_id AND s.status='active' AND s.route_json=?
      JOIN trading_systems t ON t.id=s.system_id AND t.status<>'archived' WHERE c.id=? AND c.kind='session'`)
      .get(target_json, scope_ref)) return null;
    const reply_to = reply?.kind === "bot_message" ? reply.message_id : undefined;
    if (reply_to && !has_sent_topic_reminder(db, { scope_id: scope_ref, source, target_json, remote_id: reply_to })
      && !get_delivered_topic_proposal(db, { scope_ref, source, target_json, remote_id: reply_to })) return null;
    if (reply?.kind === "self_message" && (!message_id || message_id === reply.message_id || !db.prepare(`SELECT 1
      FROM inbox_events WHERE scope_id=? AND source=? AND principal_json=? AND kind='user_message'
      AND json_extract(payload_json,'$.target')=? AND json_extract(payload_json,'$.message_id')=?`)
      .get(scope_ref, source, JSON.stringify(principal), target_json, reply.message_id))) return null;
    const redelivered_without_native_id = message_id && db.prepare(`SELECT 1 FROM inbox_events WHERE source=? AND source_event_id=?
      AND json_type(payload_json,'$.message_id') IS NULL`).get(source, source_event_id);
    const result = ingress_operations.record_inbound_event.run(db, { authorization, received_at, event: {
      source_event_id, kind: "user_message", payload_json: JSON.stringify({ text, target, reply_to, message_id: redelivered_without_native_id ? undefined : message_id }),
    } });
    if (result.kind !== "accepted") return result;
    const pending = db.prepare(`SELECT 1 FROM inbox_events WHERE id=? AND semantic_status='pending' AND run_id IS NULL`)
      .get(result.event_ref);
    if (pending) enqueue_message(db, { scope_id: scope_ref, target, key: `telegram:pending:${result.event_ref}`,
      text: get_pending_text_notice("telegram", result.event_ref), now: received_at, next_attempt_at: received_at + topic_receipt_grace_ms });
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
  get_client_result: define_operation("read", client_result_request, (db, args) => {
    const row = db.prepare(`SELECT ${client_result_columns}
      FROM inbox_events e JOIN conversation_scopes c ON c.id=e.scope_id AND ${client_result_input}
      ${client_result_joins} WHERE e.id=? AND e.scope_id=?`).get(args.event_ref, args.scope_ref);
    return row ? project_client_result(db, row, args) : null;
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

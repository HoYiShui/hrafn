import { randomUUID } from "node:crypto";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { z } from "zod";
import { testnet_grants } from "../contracts/hl-testnet.js";
import { telegram_chat_id, telegram_message_id, telegram_target, telegram_text, telegram_user_id, topic_reply } from "../adapters/telegram/protocol.js";
import { create_session } from "../contracts/session.js";
import { can_accept_telegram } from "../store/telegram-config.js";
import { get_general_root, get_personal_main } from "../store/personal-conversations.js";
import { regular_conversation } from "../store/side-chat-access.js";
import { start_session } from "./start-session.js";
import { enqueue_message, outbox_status } from "../delivery/outbox-store.js";
import { get_recap_command_receipt, recap_receipt_unavailable } from "../context/active-recap.js";
import { has_original_chart_reply, list_input_chart_drawings } from "../context/chart-drawings.js";
import type { ChartDrawing } from "../contracts/chart.js";
import { get_legacy_memory_order_reply } from "../context/session-results.js";
import { get_legacy_memory_clarification_reply, get_readable_topic_reminder, is_session_reply_current } from "../context/conversation.js";
import { get_failed_text_notice, get_pending_text_notice, get_stopped_text_recovery, model_pause_notice } from "./session-text.js";
import { failed_session_input, is_session_batch_revoked, unresolved_stopped_text } from "./session-queue.js";
import { define_operation } from "../store/db-operation.js";
import { api_principal, request_id, scope_selector, steering_message } from "../adapters/http/protocol.js";
import { get_stoppable_session_input, http_session_input_owner } from "./session-stop.js";
import { steer_session_input } from "./session-steering.js";
import { run_claim } from "./run_lifecycle.js";
import { get_delivered_topic_proposal, get_telegram_decision_origin } from "../trading/proposal-views.js";
import { inbound_record_request, ingress_operations } from "./ingress.js";
import { can_read_personal_reply } from "../context/personal.js";
import { personal_binding } from "../contracts/personal.js";
import { can_access_analysis_input } from "../research/tasks.js";
import { get_workspace_target } from "../context/dialogue-web-sources.js";
import { workspace_action, workspace_epoch as workspace_epoch_schema } from "../contracts/workspace-action.js";
import { get_effective_model_config } from "../store/model-config.js";

const scope_row = z.object({ id: z.string(), kind: z.enum(["general", "session"]) });
// Paired history also consults delivery receipts. Resolve the schema after both modules load.
const reply_delivery = z.object({ status: z.lazy(() => outbox_status), attempts: z.int().nonnegative(), finished_at: z.int().nonnegative().nullable() });
const topic_text = inbound_record_request.omit({ event: true }).extend({
  source_event_id: inbound_record_request.shape.event.shape.source_event_id,
  target: telegram_target, text: telegram_text, message_id: telegram_message_id.optional(), reply: topic_reply.optional(),
});
const topic_receipt_grace_ms = 2000;
export const unavailable_reply = "当前无法查看这条回复。请重新查询。";
const client_result_request = z.object({ event_ref: z.uuid(), scope_ref: z.string(),
  simulate: z.boolean().optional(), testnet: testnet_grants.optional(), personal: personal_binding.optional(),
  workspace_epoch: workspace_epoch_schema.optional() });

const failed_quoted_discussion = `(e.source='http' AND e.kind='user_message' AND e.processing_json->>'$.kind'='inapplicable'
  AND e.processing_json->>'$.reason'='paired_quote_unavailable')`;
export const client_result_input = `(c.kind='general' OR (c.kind='session' AND (
  json_extract(e.processing_json,'$.kind') IN ('session_command','withdrawn_text')
  OR (e.kind='user_message' AND e.run_id IS NOT NULL) OR ${failed_quoted_discussion})))`;
export const client_order_view = `(c.kind='session' AND e.source='http' AND o.status='sent'
  AND o.delivery_result_json->>'$.kind'='api_available' AND EXISTS (
    SELECT 1 FROM proposal_views v WHERE v.id=o.view_id AND v.session_id=c.session_id
      AND v.sealed_at IS NOT NULL AND v.calculation_basis_json->>'$.input_ref'=e.id
      AND v.id=o.content_json->>'$.session_view' AND v.display_json->>'$.text'=o.content_json->>'$.text'
      AND v.display_json->>'$.approve.kind'='record_order_confirmation'))`;
export const client_result_columns = `c.kind, e.semantic_status, r.status AS run_status, o.status, o.attempts, o.finished_at,
  ${failed_session_input} AS input_failed, r.error_json->>'$.kind' AS run_error, o.id AS message_ref,
  json_extract(o.content_json,'$.text') AS text, json_extract(o.delivery_result_json,'$.kind') AS delivery,
  CASE WHEN ${client_order_view} THEN o.view_id END AS order_view_ref,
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
  ${failed_quoted_discussion} AS quoted_discussion_failed, ${unresolved_stopped_text} AS stopped_text_unresolved`;
export const client_result_joins = `LEFT JOIN agent_runs r ON r.id=e.run_id
  LEFT JOIN outbox_messages o ON o.scope_id=e.scope_id AND o.operation='send' AND o.health_revision IS NULL
    AND o.dedupe_key=(CASE WHEN e.source='http' THEN 'http:reply:' ELSE 'telegram:reply:' END)||e.id
    AND (o.id=json_extract(e.processing_json,'$.message_ref') OR json_extract(e.processing_json,'$.kind')='telegram_command')`;

function get_workspace_action_from_reply(db: DatabaseSync, event_ref: string, workspace_epoch: string,
  personal?: z.infer<typeof personal_binding>) {
  const saved = db.prepare(`SELECT e.processing_json->'$.workspace_action' action_json, c.session_id, m.request_json
    FROM inbox_events e JOIN conversation_scopes c ON c.id=e.scope_id JOIN tool_calls t ON t.id=e.processing_json->>'$.tool_call_ref' AND t.input_id=e.id
    JOIN model_calls m ON m.id=t.model_call_id AND m.status='succeeded'
    WHERE e.id=? AND e.source='http' AND e.kind='user_message' AND e.principal_json=?
      AND e.payload_json->>'$.workspace_epoch'=? AND e.processing_json->>'$.workspace_epoch'=?
      AND json_type(e.processing_json,'$.workspace_action')='object'
      AND t.tool_name='record_input_processing' AND t.status='succeeded' AND t.canonical_call_id IS NULL`)
    .get(event_ref, JSON.stringify(api_principal), workspace_epoch, workspace_epoch);
  if (typeof saved?.action_json !== "string" || get_effective_model_config(db).kind === "disabled") return;
  const action = workspace_action.safeParse(JSON.parse(saved.action_json)).data;
  if (action && typeof saved.session_id === "string" && typeof saved.request_json === "string") {
    return get_workspace_target(db, saved.session_id, event_ref, saved.request_json, action, personal);
  }
}

type ReplyDelivery = Omit<z.infer<typeof reply_delivery>, "status"> & { status: z.infer<typeof outbox_status> | "available" };
export type ClientResult =
  | { state: "reply"; text: string; delivery: ReplyDelivery; chart_drawings?: ChartDrawing[]; order_view_ref?: string;
    workspace_epoch?: string; workspace_action?: NonNullable<ReturnType<typeof get_workspace_target>>;
    reply_to?: { event_ref: string; part: "reply" }; notice?: never }
  | { state: "failed"; notice?: string; text?: never }
  | ({ state: "stopped"; text?: never } & Partial<ReturnType<typeof get_stopped_text_recovery>>)
  | { state: "no_reply" | "pending"; text?: never; notice?: never };

export function project_client_result(db: DatabaseSync, row: Record<string, SQLOutputValue>,
  args: Omit<z.infer<typeof client_result_request>, "scope_ref">,
  is_reply_current = (input_ref: string) => is_session_reply_current(db, input_ref, args.personal)): ClientResult | null {
  if (row.status) {
    const delivery = reply_delivery.parse(row);
    const recap = get_recap_command_receipt(db, args.event_ref);
    const original = recap === undefined && typeof row.replacement_text !== "string" && is_reply_current(args.event_ref)
      && (row.kind !== "general" || can_read_personal_reply(db, args.event_ref, args.personal));
    // A replacement in a successful delivery receipt is the body that was sent.
    const text = recap !== undefined ? recap?.result.text ?? recap_receipt_unavailable
      : typeof row.replacement_text === "string" ? (row.replacement_readable === 1 ? row.replacement_text : unavailable_reply)
      : original ? z.string().parse(row.text)
      : get_legacy_memory_order_reply(db, z.uuid().parse(row.message_ref), args.event_ref, args)
        ?? get_legacy_memory_clarification_reply(db, z.uuid().parse(row.message_ref), args.event_ref) ?? unavailable_reply;
    const drawings = row.kind === "session" && original && has_original_chart_reply(db, args.event_ref)
      ? list_input_chart_drawings(db, args.event_ref) : [];
    const origin = row.disposition === "session_command" ? get_telegram_decision_origin(db, args.event_ref) : undefined;
    const order_view_ref = original ? z.uuid().safeParse(row.order_view_ref).data : undefined;
    const workspace_epoch = args.workspace_epoch;
    const action = workspace_epoch && original && row.kind === "session" && row.disposition === "session"
      && row.semantic_status === "processed" && row.outcome === "reply" && row.status === "sent" && row.delivery === "api_available"
      ? get_workspace_action_from_reply(db, args.event_ref, workspace_epoch, args.personal) : undefined;
    return { state: "reply" as const, text, ...(drawings.length && { chart_drawings: drawings }),
      ...(order_view_ref && { order_view_ref }), ...(workspace_epoch && action && { workspace_epoch, workspace_action: action }),
      ...(origin?.event_ref && { reply_to: { event_ref: origin.event_ref, part: "reply" as const } }),
      delivery: row.delivery === "api_available" ? { ...delivery, status: "available" as const } : delivery };
  }
  if (row.disposition === "generation_stopped") {
    return { state: "stopped", ...(row.stopped_text_unresolved === 1 && get_stopped_text_recovery(db, args.event_ref)) };
  }
  if (row.outcome === "no_reply") return { state: "no_reply" as const };
  if (row.quoted_discussion_failed === 1) return { state: "failed", notice: "无法核验引用的原话，本条讨论未完成。" };
  if (row.run_status === "failed" || row.input_failed === 1) {
    const notice = row.kind === "session" ? get_failed_text_notice(db, args.event_ref)
      : row.run_error === "model_unavailable" ? model_pause_notice : undefined;
    return { state: "failed" as const, ...(notice && { notice }) };
  }
  return row.semantic_status === "pending" ? { state: "pending" as const } : null;
}

function list_topic_routes(db: DatabaseSync, target: z.infer<typeof telegram_target>) {
  if (target.topic.kind !== "topic") return [];
  return db.prepare(`SELECT c.id,c.kind,c.session_id session_ref FROM trading_sessions s LEFT JOIN conversation_scopes c
    ON c.kind='session' AND c.session_id=s.id WHERE s.status='active' AND s.route_json->>'$.channel'='telegram'
    AND s.route_json->>'$.chat_id'=? AND s.route_json->>'$.topic.kind'='topic'
    AND s.route_json->>'$.topic.topic_id'=? LIMIT 2`).all(target.chat_id, target.topic.topic_id);
}

function get_dialogue_parent(db: DatabaseSync, { authorization, target, reply, message_id }: z.infer<typeof topic_text>,
  paired_general = false) {
  if (!reply) return;
  const { scope_ref, source, principal } = authorization;
  const answer = reply.kind === "bot_message";
  if (answer ? reply.bot_source !== source : !message_id || message_id === reply.message_id) return;
  const rows = db.prepare(`SELECT e.id,e.scope_id FROM inbox_events e ${answer ? `JOIN outbox_messages m ON m.scope_id=e.scope_id
      AND m.dedupe_key='telegram:reply:'||e.id AND e.processing_json->>'message_ref'=m.id
      AND m.target_snapshot_json=e.payload_json->'target' AND m.operation='send' AND m.status='sent'
      AND m.delivery_result_json->>'kind'='sent' AND m.view_id IS NULL AND m.health_revision IS NULL
      AND e.processing_json->>'kind' IN ('session','general')` : ""}
    WHERE ${paired_general ? "e.scope_id IN (SELECT id FROM conversation_scopes WHERE kind='general')" : "e.scope_id=?"}
      AND e.source=? AND e.principal_json=? AND e.kind='user_message'
      AND e.payload_json->'target'=? AND ${answer ? "m.result_remote_message_id" : "e.payload_json->>'message_id'"}=? LIMIT 2`)
    .all(...(paired_general ? [] : [scope_ref]), source, JSON.stringify(principal), JSON.stringify(target), reply.message_id);
  if (rows.length !== 1) return;
  const row = rows[0]!;
  return { scope_ref: z.string().parse(row.scope_id),
    reference: { event_ref: z.uuid().parse(row.id), part: answer ? "reply" as const : "question" as const } };
}

export const client_scope_operations = {
  steer_session_text: define_operation("write", z.strictObject({ scope_ref: z.uuid(), request_id, message: steering_message,
    workspace_epoch: workspace_epoch_schema.optional() }), (db, { scope_ref, request_id, message, workspace_epoch }) => {
    const event_ref = message.steer_event_ref;
    const target = db.prepare(`SELECT e.run_id,e.semantic_status,s.id session_ref ${http_session_input_owner}
      AND e.scope_id=? AND e.id=?`).get(JSON.stringify(api_principal), scope_ref, event_ref);
    if (!target || !can_access_analysis_input(db, event_ref, z.uuid().parse(target.session_ref))) return { kind: "not_found" } as const;
    const now = Date.now();
    const request = { authorization: { scope_ref, source: "http", principal: api_principal }, received_at: now, workspace_epoch,
      event: { source_event_id: request_id, kind: "user_message", payload_json: JSON.stringify(message) } };
    // Replays still require ownership, but the original input has already retired.
    if (db.prepare("SELECT 1 FROM inbox_events WHERE source='http' AND source_event_id=?").get(request_id)) {
      return ingress_operations.record_inbound_event.run(db, request);
    }
    if (target.semantic_status !== "pending") return { kind: "inactive" } as const;
    const run_id = target.run_id ?? db.prepare(`SELECT id FROM agent_runs WHERE scope_id=? AND research=0
      AND status IN ('running','queued')`).get(scope_ref)?.id;
    if (!run_id) return { kind: "inactive" } as const;
    const run = run_claim.shape.run_ref.parse(run_id);
    const active = get_stoppable_session_input(db, run);
    if (!active) return { kind: "inactive" } as const;
    if (active.event_ref !== event_ref || is_session_batch_revoked(db, run, active.model_call_ref)) return { kind: "not_found" } as const;
    const receipt = ingress_operations.record_inbound_event.run(db, request);
    if (receipt.kind === "accepted") steer_session_input(db, run, event_ref, receipt.event_ref, now);
    return receipt;
  }),
  record_general_text: define_operation("write", topic_text.omit({ authorization: true }).extend({
    source: z.string(), user_id: telegram_user_id, paired: z.boolean(),
  }), (db, args) => {
    const { source, user_id, paired, received_at, source_event_id, text, target, message_id } = args;
    if (target.topic.kind !== "general") return null;
    const scope_ref = paired ? get_personal_main(db) : get_general_root(db);
    if (!scope_ref) return null;
    const principal = { kind: "user" as const, id: user_id };
    const prior = db.prepare("SELECT 1 FROM inbox_events WHERE source=? AND source_event_id=?").get(source, source_event_id);
    if (prior) return null;
    const parent = get_dialogue_parent(db, { ...args, authorization: { scope_ref, source, principal } }, paired);
    return ingress_operations.record_inbound_event.run(db, { authorization: {
      scope_ref: parent?.scope_ref ?? scope_ref, source, principal,
    }, received_at, event: { source_event_id, kind: "user_message",
      payload_json: JSON.stringify({ text, target, message_id, dialogue_parent: parent?.reference }),
    } });
  }),
  record_personal_http_text: define_operation("write", inbound_record_request, (db, args) => {
    const { authorization, event } = args;
    if (!db.prepare("SELECT 1 FROM inbox_events WHERE source=? AND source_event_id=?")
      .get(authorization.source, event.source_event_id) && get_personal_main(db) !== authorization.scope_ref) {
      return { kind: "archived" } as const;
    }
    return ingress_operations.record_inbound_event.run(db, args);
  }),
  ensure_general_scope: define_operation("write", z.int().nonnegative(), (db, now) => {
    if (!get_general_root(db)) db.prepare("INSERT INTO conversation_scopes (id,kind,created_at) VALUES (?,'general',?)")
      .run(randomUUID(), now);
    return null;
  }),
  // Resolve the route and enqueue seq=1 in one transaction. A replay can arrive after unroute or reassignment.
  record_telegram_topic_text: define_operation("write", topic_text.omit({ authorization: true }).extend({
    source: z.string().regex(/^telegram:[1-9]\d*$/), user_id: telegram_user_id, topic_name: z.string().optional(),
  }), (db, { source, user_id, topic_name, ...args }): true | null => {
    const { target, source_event_id, received_at, reply } = args;
    if (target.topic.kind !== "topic" || !can_accept_telegram(db, source, target.chat_id, user_id)) return null;
    if (db.prepare("SELECT 1 FROM inbox_events WHERE source=? AND source_event_id=?").get(source, source_event_id)) return null;
    const routes = list_topic_routes(db, target);
    if (routes.length > 1 || routes[0]?.id === null || (!routes.length && reply?.kind === "bot_message")) return null;
    // Telegram verified the parent author and topic at ingress. An unrecorded self-reply
    // (e.g. before upgrade) supplies only the new text, never its parent or any authority.
    if (!routes.length && reply?.kind === "self_message") {
      if (!args.message_id || Number(args.message_id) <= Number(reply.message_id)) return null;
      if (db.prepare(`SELECT 1 FROM inbox_events WHERE source=? AND payload_json->>'$.target.chat_id'=?
          AND payload_json->>'$.message_id'=? UNION ALL SELECT 1 FROM outbox_messages WHERE
          target_snapshot_json->>'$.chat_id'=? AND result_remote_message_id=? LIMIT 1`)
        .get(source, target.chat_id, reply.message_id, target.chat_id, reply.message_id)) return null;
    }
    const scope_ref = routes.length ? z.string().parse(routes[0]?.id)
      : start_session(db, create_session.shape.name.safeParse(topic_name).data ?? "Telegram 话题", target, received_at).scope_ref;
    const result = client_scope_operations.record_topic_text.run(db, { ...args, reply: routes.length ? reply : undefined,
      authorization: { scope_ref, source, principal: { kind: "user", id: user_id } } });
    if (!routes.length && result?.kind !== "accepted") throw new Error("First Topic input was not recorded");
    return result?.kind === "accepted" ? true : null;
  }),
  record_topic_text: define_operation("write", topic_text, (db, args) => {
    const { authorization, target, text, message_id, reply, source_event_id, received_at } = args;
    const { scope_ref, source, principal } = authorization;
    const target_json = JSON.stringify(target);
    if (target.topic.kind !== "topic" || !db.prepare(`SELECT 1 FROM conversation_scopes c
      JOIN trading_sessions s ON s.id=c.session_id AND s.status='active' AND s.route_json=?
      JOIN trading_systems t ON t.id=s.system_id AND t.status<>'archived' WHERE c.id=? AND c.kind='session'`)
      .get(target_json, scope_ref)) return null;
    let reply_to: string | undefined;
    let dialogue_parent: { event_ref: string; part: "question" | "reply" } | undefined;
    if (reply?.kind === "bot_message") {
      if (reply.bot_source !== source) return null;
      const remote_id = reply.message_id;
      if (get_readable_topic_reminder(db, { scope_id: scope_ref, source, user_id: principal.id, target_json, remote_id, received_at })
        || get_delivered_topic_proposal(db, { scope_ref, source, target_json, remote_id })) {
        reply_to = remote_id;
      }
    }
    if (reply && !reply_to) {
      dialogue_parent = get_dialogue_parent(db, args)?.reference;
      if (!dialogue_parent) return null;
    }
    const redelivered_without_native_id = message_id && db.prepare(`SELECT 1 FROM inbox_events WHERE source=? AND source_event_id=?
      AND json_type(payload_json,'$.message_id') IS NULL`).get(source, source_event_id);
    const result = ingress_operations.record_inbound_event.run(db, { authorization, received_at, event: {
      source_event_id, kind: "user_message", payload_json: JSON.stringify({ text, target, reply_to, dialogue_parent, message_id: redelivered_without_native_id ? undefined : message_id }),
    } });
    if (result.kind !== "accepted") return result;
    const pending = db.prepare(`SELECT 1 FROM inbox_events WHERE id=? AND semantic_status='pending' AND run_id IS NULL`)
      .get(result.event_ref);
    if (pending) enqueue_message(db, { scope_id: scope_ref, key: `telegram:pending:${result.event_ref}`, target,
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
    const row = db.prepare(`SELECT c.session_id, ${client_result_columns}
      FROM inbox_events e JOIN conversation_scopes c ON c.id=e.scope_id AND ${client_result_input}
      ${client_result_joins} WHERE e.id=? AND e.scope_id=?`).get(args.event_ref, args.scope_ref);
    if (!row || (typeof row.session_id === "string" && !can_access_analysis_input(db, args.event_ref, row.session_id))) return null;
    return project_client_result(db, row, args);
  }),
  get_telegram_topic_scope: define_operation("read", telegram_target, (db, target) => {
    const rows = list_topic_routes(db, target);
    return rows.length === 1 && rows[0]?.id !== null ? scope_row.extend({ session_ref: z.string() }).parse(rows[0]) : null;
  }),
  get_general_request_scope: define_operation("read", z.object({ source: z.string(), source_event_id: z.string(),
    principal: inbound_record_request.shape.authorization.shape.principal }), (db, args) => {
    const saved = db.prepare(`SELECT c.id FROM inbox_events e JOIN conversation_scopes c ON c.id=e.scope_id
      WHERE c.kind='general' AND ${regular_conversation} AND e.source=? AND e.source_event_id=? AND e.principal_json=?`)
      .get(args.source, args.source_event_id, JSON.stringify(args.principal))?.id;
    const id = typeof saved === "string" ? saved : get_personal_main(db);
    return id ? { id, kind: "general" as const } : null;
  }),
  get_client_scope: define_operation("read", scope_selector, (db, selector) => {
    const row = selector === "general" || selector.startsWith("personal:")
      ? db.prepare(`SELECT c.id,c.kind FROM conversation_scopes c WHERE c.kind='general' AND c.id=? AND ${regular_conversation}`)
        .get((selector === "general" ? get_general_root(db) : selector.slice("personal:".length)) ?? null)
      : db.prepare("SELECT id, kind FROM conversation_scopes WHERE kind='session' AND session_id=?")
        .get(selector.slice("session:".length));
    return row ? scope_row.parse(row) : null;
  }),
};

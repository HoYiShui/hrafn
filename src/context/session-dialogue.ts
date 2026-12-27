import { personal_binding } from "../contracts/personal.js";
import { personal_overview, type personal_account_risk } from "../contracts/personal-overview.js";
import { get_stored_exchange_account_facts } from "./facts.js";
import { binding_epoch, get_personal_messages, personal_navigation } from "./personal.js";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { restore_user_message } from "../adapters/http/protocol.js";
import { client_dialogue_input, client_principal as principal, create_dialogue_memory_reader } from "./dialogue-evidence.js";
import { session_listing, session_messages_request, session_navigation_listing, session_navigation_request,
  type SessionListing, type SessionMessage, type SessionMessagesPage } from "../contracts/session-dialogue.js";
import { list_current_order_choices } from "../trading/order-proposals.js";
import { has_current_session_approval_basis } from "../trading/session-proposals.js";
import { max_api_response_bytes } from "../contracts/session-history.js";
import { client_result_columns, client_result_input, client_result_joins, project_client_result } from "../runtime/client-scopes.js";
import { define_operation } from "../store/db-operation.js";
import { create_session_reply_reader } from "./conversation.js";
import { telegram_message_id } from "../adapters/telegram/protocol.js";
import { is_telegram_session_reply_current } from "../delivery/outbox-store.js";
import { can_accept_telegram } from "../store/telegram-config.js";

const personal = personal_binding.optional();
const session_tables = `FROM conversation_scopes c JOIN trading_sessions s ON s.id=c.session_id
  JOIN trading_systems t ON t.id=s.system_id`;
function build_session_filter(input: string) {
  return `(s.route_json->>'$.channel'='http' OR EXISTS (
    SELECT 1 FROM inbox_events e WHERE e.scope_id=c.id AND ${input}))`;
}
const http_session = build_session_filter(client_dialogue_input);
const operator_sessions = `${session_tables} WHERE c.kind='session' AND ${http_session}`;
const topic_input = `e.kind='user_message' AND e.source=:source AND e.principal_json=:sender
  AND json_type(e.payload_json,'$.text')='text' AND e.payload_json->'$.target'=s.route_json
  AND s.status='active' AND t.status<>'archived' AND s.route_json->>'$.channel'='telegram'
  AND s.route_json->>'$.chat_id'=:chat_id AND s.route_json->>'$.topic.kind'='topic'
  AND s.route_json->>'$.topic.topic_id' GLOB '[1-9]*' AND s.route_json->>'$.topic.topic_id' NOT GLOB '*[^0-9]*'
  AND json_type(s.route_json,'$.topic.topic_id')='text' AND s.route_json->>'$.topic.topic_id'<>'1'`;

// Keep chart fills, evidence and other session reads on the original HTTP grant.
function get_dialogue_access(db: DatabaseSync, binding: z.infer<typeof personal>) {
  if (!binding || binding.chat_id === binding.user_id
    || !can_accept_telegram(db, binding.source, binding.chat_id, binding.user_id)) {
    return { sessions: operator_sessions, input: client_dialogue_input, params: { principal } };
  }
  const { source, chat_id, user_id } = binding;
  const input = `((${client_dialogue_input}) OR (${topic_input}))`;
  return { sessions: `${session_tables} WHERE c.kind='session' AND ${build_session_filter(input)}`, input,
    params: { principal, source, chat_id, sender: JSON.stringify({ kind: "user", id: user_id }) } };
}

export function can_read_client_session(db: DatabaseSync, session_ref: string): boolean {
  return !!db.prepare(`SELECT 1 ${operator_sessions} AND s.id=:session_ref`).get({ principal, session_ref });
}
const message_row = z.object({
  event_ref: z.uuid(), request_id: z.string(), seq: z.int().positive(), received_at_ms: z.int(), input_text: z.string(),
});

export const session_dialogue_operations = {
  get_personal_messages,
  get_personal_overview: define_operation("read", z.strictObject({}), db => {
    // Topic dialogue access does not grant account access. Use only the local operator's sessions.
    const rows = db.prepare(`SELECT s.id session_ref ${operator_sessions}
      AND s.status='active' AND t.status<>'archived' ORDER BY s.created_at DESC, s.id`).all({ principal });
    const account_risk: z.infer<typeof personal_account_risk>[] = [];
    for (const row of rows) {
      const session_ref = z.uuid().parse(row.session_ref);
      const facts = get_stored_exchange_account_facts(db, session_ref);
      if (!("source" in facts)) {
        if (facts.reason === "not_observed") account_risk.push({ session_ref, status: "unknown" });
        continue;
      }
      const { status, exchange, network, observed_at_ms, source_time_us, positions } = facts;
      if (!source_time_us || status === "unknown") {
        account_risk.push({ session_ref, status: "unknown" });
        continue;
      }
      const observation = { session_ref, exchange, network, observed_at_ms, source_time_us };
      if (status === "stale") account_risk.push({ ...observation, status });
      else if (positions.kind === "unknown") account_risk.push({ session_ref, status: "unknown" });
      else account_risk.push({ ...observation, status, positions: { kind: positions.kind,
        value: positions.value.map(({ market, side }) => ({ market, side })) } });
    }
    return personal_overview.parse({ account_risk });
  }),
  list_client_sessions: define_operation("read", personal, (db, binding): { sessions: SessionListing[] } => {
    const access = get_dialogue_access(db, binding);
    const rows = db.prepare(`SELECT s.id session_ref, t.name ${access.sessions} ORDER BY s.created_at DESC, s.id`)
      .all(access.params);
    return { sessions: rows.flatMap(row => session_listing.safeParse(row).data ?? []) };
  }),
  list_client_session_navigation: define_operation("read", session_navigation_request.extend({ personal }), (db, order_mode) => {
    const now = Date.now();
    const access = get_dialogue_access(db, order_mode.personal);
    const sessions = db.prepare(`SELECT s.id session_ref, t.name, s.system_id system_ref, s.default_version_id version_ref,
      MAX(s.created_at, COALESCE((SELECT MAX(MAX(e.received_at, COALESCE(r.finished_at, e.received_at)))
        FROM inbox_events e LEFT JOIN agent_runs r ON r.id=e.run_id AND r.scope_id=e.scope_id
        WHERE e.scope_id=c.id AND ${access.input}), s.created_at)) latest_activity_ms,
      EXISTS (SELECT 1 FROM agent_runs r WHERE r.scope_id=c.id
        AND r.status='running' AND r.lease_expires_at>:now AND (${http_session} OR EXISTS (
          SELECT 1 FROM inbox_events e WHERE e.scope_id=c.id AND e.run_id=r.id AND ${access.input}))) running,
      (s.status='active' AND t.status<>'archived' AND ${http_session}) active
      ${access.sessions} ORDER BY s.created_at DESC, s.id`).all({ ...access.params, now });
    const list_waiting_views = db.prepare(`SELECT DISTINCT v.id view_ref, i.kind FROM proposals p
      JOIN proposal_views v ON v.proposal_id=p.id AND v.session_id=p.session_id AND v.sealed_at IS NOT NULL
      JOIN proposal_view_items m ON m.view_id=v.id
      JOIN proposal_items i ON i.id=m.item_id AND i.status='proposed' AND i.approval_decision_id IS NULL
      WHERE p.session_id=? AND p.status IN ('presented','decided','deferred') AND NOT EXISTS (
        SELECT 1 FROM proposal_views newer WHERE newer.proposal_id=p.id AND newer.revision>v.revision AND newer.sealed_at IS NOT NULL)
      AND json_extract(v.display_json,'$.approve.args.view_ref')=v.id`);
    const home = personal_navigation(db, order_mode.personal);
    return { ...(home && { personal: home }), sessions: sessions.flatMap(row => {
      const identity = session_listing.safeParse(row);
      if (!identity.success) return [];
      const { session_ref, name } = identity.data;
      const awaiting_confirmation = row.active === 1 && list_waiting_views.all(session_ref).some(view => {
        const view_ref = z.uuid().parse(view.view_ref);
        const context = { session_ref, now, version_ref: z.uuid().nullable().parse(row.version_ref) };
        if (view.kind === "order") {
          return list_current_order_choices(db, { ...order_mode, ...context, simulate: order_mode.simulate === true }, view_ref).length > 0;
        }
        return has_current_session_approval_basis(db, { ...context, system_ref: z.uuid().parse(row.system_ref) }, view_ref);
      });
      return [session_navigation_listing.parse({ session_ref, name, activity: {
        latest_activity_ms: row.latest_activity_ms, running: row.running === 1, awaiting_confirmation,
      } })];
    }) };
  }),
  get_session_messages: define_operation("read", session_messages_request.extend({ personal }), (db, args): SessionMessagesPage | "item_too_large" | null => {
    const { session_ref, limit, before, personal: binding } = args;
    const access = get_dialogue_access(db, binding);
    const session = db.prepare(`SELECT c.id scope_ref, t.name ${access.sessions} AND s.id=:session_ref`)
      .get({ ...access.params, session_ref });
    if (!session) return null;
    const last_seq = before === undefined ? Number.MAX_SAFE_INTEGER : before - 1;
    const rows = db.prepare(`SELECT e.id event_ref, e.seq, e.source_event_id request_id, e.received_at received_at_ms,
      e.payload_json->>'$.text' input_text, (${client_result_input}) result_eligible, e.run_id,
      e.source, o.target_snapshot_json->>'$.channel' reply_channel, o.result_remote_message_id, ${client_result_columns}
      ${session_tables} JOIN inbox_events e ON c.id=e.scope_id ${client_result_joins}
      WHERE e.scope_id=:scope_ref AND e.seq<=:last_seq AND ${access.input}
      ORDER BY e.seq DESC LIMIT :count`)
      .all({ ...access.params, scope_ref: z.string().parse(session.scope_ref), last_seq, count: limit + 1 });
    const page: SessionMessagesPage = { ...session_listing.parse({ session_ref, name: session.name }),
      ...("sender" in access.params && { binding_epoch }), messages: [], next_before: null };
    let bytes = Buffer.byteLength(JSON.stringify({ schema_version: 1, ...page }));
    const is_reply_current = create_session_reply_reader(db, session_ref);
    const list_memories = create_dialogue_memory_reader(db, session_ref);
    for (const [index, row] of rows.entries()) {
      if (index === limit) break;
      const { input_text, ...input } = message_row.parse(row);
      const telegram = row.source !== "http";
      const sent_text = row.replacement_text ?? row.text;
      const eligible = telegram ? binding && row.status === "sent" && row.delivery === "sent"
        && telegram_message_id.safeParse(row.result_remote_message_id).success && typeof row.message_ref === "string"
        && is_telegram_session_reply_current(db, { id: row.message_ref, source: binding.source, users: [binding.user_id],
          simulate: args.simulate, testnet: args.testnet, content_json: JSON.stringify({ text: sent_text }) }, input.event_ref)
        : row.result_eligible === 1;
      const projected = eligible ? project_client_result(db, row, { ...args, event_ref: input.event_ref }, is_reply_current) : null;
      // HTTP recovery notices and chart attachments are not part of a Telegram delivery.
      const result = !telegram ? projected : projected?.state === "reply" && projected.text === sent_text
        ? { state: "reply" as const, text: projected.text, delivery: projected.delivery } : null;
      const body = telegram ? { origin: "telegram" as const, request_id: `tg-${input.event_ref}`, text: input_text, discussion: null }
        : restore_user_message(input_text);
      const message: SessionMessage = { session_ref, ...input, ...body,
        result: result ?? { state: row.run_id === null && row.semantic_status === "pending" ? "received" : "unavailable" } };
      const memories = telegram ? [] : list_memories(input.event_ref);
      const reply_ref = result?.state === "reply" && row.reply_channel === "http" && row.status === "sent" && row.delivery === "api_available"
        && typeof row.replacement_text !== "string" && is_reply_current(input.event_ref)
        ? z.uuid().safeParse(row.message_ref).data : undefined;
      if (memories.length || reply_ref) message.evidence = { ...(memories.length && { memories }), ...(reply_ref && { reply_ref }) };
      const next_before = index + 1 < rows.length ? input.seq : null;
      const cursor_bytes = next_before === null ? 0 : String(next_before).length - "null".length;
      const message_bytes = Buffer.byteLength(JSON.stringify(message)) + Number(index > 0);
      if (bytes + message_bytes + cursor_bytes > max_api_response_bytes) {
        if (!page.messages.length) return "item_too_large";
        break;
      }
      bytes += message_bytes;
      page.messages.push(message);
      page.next_before = next_before;
    }
    page.messages.reverse();
    return page;
  }),
};

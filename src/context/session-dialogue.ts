import { get_dialogue_metadata, get_forum_audience } from "./paired-dialogue.js";
import { dialogue_parent, personal_binding } from "../contracts/personal.js";
import { build_personal_overview } from "./personal-overview.js";
import { get_stored_exchange_account_facts } from "./facts.js";
import { binding_epoch, get_personal_messages, list_archived_personal_conversations, personal_navigation } from "./personal.js";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { restore_user_message } from "../adapters/http/protocol.js";
import { client_principal as principal, create_dialogue_memory_reader } from "./dialogue-evidence.js";
import { create_dialogue_web_source_reader } from "./dialogue-web-sources.js";
import { chart_context, is_same_chart_market, session_listing, session_messages_request, session_navigation_listing,
  session_navigation_request, type SessionListing, type SessionMessage, type SessionMessagesPage } from "../contracts/session-dialogue.js";
import { list_order_approval_choices } from "../trading/order-proposals.js";
import { get_session_approval_status } from "../trading/session-proposals.js";
import { max_api_response_bytes } from "../contracts/session-history.js";
import { client_order_view, client_result_columns, client_result_input, client_result_joins, project_client_result } from "../runtime/client-scopes.js";
import { define_operation } from "../store/db-operation.js";
import { create_session_reply_reader } from "./conversation.js";
import { telegram_message_id } from "../adapters/telegram/protocol.js";
import { is_telegram_session_reply_current } from "../delivery/outbox-store.js";
import { get_dialogue_access, http_session, operator_sessions, session_tables } from "./dialogue-access.js";

const personal = personal_binding.optional();
export { can_read_client_session } from "./dialogue-access.js";
const message_row = z.object({
  event_ref: z.uuid(), request_id: z.string(), seq: z.int().positive(), received_at_ms: z.int(), input_text: z.string().nullable(),
});

const navigation_request = session_navigation_request.extend({ personal });

export type SessionApproval = { view_ref: string; expired: boolean; deadline_at_ms: number | undefined };

export function list_session_navigation(db: DatabaseSync, order_mode: z.infer<typeof navigation_request>,
  approvals?: Map<string, SessionApproval[]>, now = Date.now()) {
  const access = get_dialogue_access(db, order_mode.personal);
  const sessions = db.prepare(`SELECT s.id session_ref, t.name, s.system_id system_ref, s.default_version_id version_ref,
    MAX(s.created_at, COALESCE((SELECT MAX(MAX(e.received_at, COALESCE(r.finished_at, e.received_at)))
      FROM inbox_events e LEFT JOIN agent_runs r ON r.id=e.run_id AND r.scope_id=e.scope_id
      WHERE e.scope_id=c.id AND ${access.input}), s.created_at)) latest_activity_ms,
    EXISTS (SELECT 1 FROM agent_runs r WHERE r.scope_id=c.id
      AND r.status='running' AND r.lease_expires_at>:now AND (${http_session} OR EXISTS (
        SELECT 1 FROM inbox_events e WHERE e.scope_id=c.id AND e.run_id=r.id AND ${access.input}))) running,
    (${http_session}) has_business_history,
    (s.status='active' AND t.status<>'archived' AND ${http_session}) active
    ${access.sessions} ORDER BY s.created_at DESC, s.id`).all({ ...access.params, now });
  const list_waiting_views = db.prepare(`SELECT DISTINCT v.id view_ref, i.kind, EXISTS (
      SELECT 1 FROM inbox_events e JOIN conversation_scopes c ON c.id=e.scope_id AND c.session_id=p.session_id
      WHERE e.id=v.calculation_basis_json->>'input_ref' AND e.source='http' AND e.principal_json=:principal
    ) http_origin FROM proposals p
    JOIN proposal_views v ON v.proposal_id=p.id AND v.session_id=p.session_id AND v.sealed_at IS NOT NULL
    JOIN proposal_view_items m ON m.view_id=v.id
    JOIN proposal_items i ON i.id=m.item_id AND i.status='proposed' AND i.approval_decision_id IS NULL
    WHERE p.session_id=:session_ref AND p.status IN ('presented','decided','deferred') AND NOT EXISTS (
      SELECT 1 FROM proposal_views newer WHERE newer.proposal_id=p.id AND newer.revision>v.revision AND newer.sealed_at IS NOT NULL)
    AND json_extract(v.display_json,'$.approve.args.view_ref')=v.id`);
  const home = personal_navigation(db, order_mode.personal);
  return { ...(home && { personal: home,
    personal_archives: list_archived_personal_conversations(db, home.session_ref, order_mode.personal),
  }), sessions: sessions.flatMap(row => {
    const identity = session_listing.safeParse(row);
    if (!identity.success) return [];
    const { session_ref, name } = identity.data;
    const context = { session_ref, now, version_ref: z.uuid().nullable().parse(row.version_ref) };
    const readable = new Map<string, SessionApproval>();
    let awaiting_confirmation = false;
    for (const view of row.active === 1 ? list_waiting_views.all({ session_ref, principal }) : []) {
      const view_ref = z.uuid().parse(view.view_ref);
      let status;
      if (view.kind === "order") {
        const choices = list_order_approval_choices(db, { ...order_mode, ...context, simulate: order_mode.simulate === true }, view_ref);
        if (!choices.length) continue;
        const deadlines = choices.flatMap(choice => choice.deadline_at_ms === undefined ? [] : [choice.deadline_at_ms]);
        status = { expired: false, deadline_at_ms: deadlines.length ? Math.min(...deadlines) : undefined };
      } else {
        status = get_session_approval_status(db, { ...context, system_ref: z.uuid().parse(row.system_ref) }, view_ref);
      }
      if (!status) continue;
      awaiting_confirmation ||= !status.expired;
      if (view.http_origin === 1 && (!status.expired || now - status.deadline_at_ms! <= 7 * 86400000)) {
        readable.set(view_ref, { view_ref, ...status });
      }
    }
    if (readable.size) approvals?.set(session_ref, [...readable.values()]);
    return [session_navigation_listing.parse({ session_ref, name, activity: {
      latest_activity_ms: row.latest_activity_ms, running: row.running === 1, awaiting_confirmation,
      ...(row.has_business_history !== 1 && { dialogue_only: true }),
    } })];
  }) };
}

export const session_dialogue_operations = {
  get_personal_messages, get_forum_audience,
  can_quote_forum_turn: define_operation("read", navigation_request.extend({ scope_ref: z.uuid(), parent: dialogue_parent }),
    (db, { scope_ref, parent, personal, ...mode }): boolean => {
      if (!personal) return false;
      const row = db.prepare(`SELECT c.session_id,e.seq FROM inbox_events e JOIN conversation_scopes c ON c.id=e.scope_id
        WHERE e.id=? AND e.scope_id=? AND e.source=? AND e.kind='user_message'`).get(parent.event_ref, scope_ref, personal.source);
      if (!row) return false;
      // Use the same projection as the client, including current access and actual delivery.
      const query = { personal, before: Number(row.seq) + 1, limit: 1 };
      const page = row.session_id === null ? get_personal_messages.run(db, { ...query, session_ref: scope_ref })
        : session_dialogue_operations.get_session_messages.run(db, { ...query, ...mode, session_ref: row.session_id });
      if (!page || page === "item_too_large") return false;
      const turn = page.messages[0];
      return turn?.event_ref === parent.event_ref && turn.origin === "telegram" && turn.result.state === "reply";
    }),
  get_personal_overview: define_operation("read", z.strictObject({ account_details: z.literal(true).optional(), include_legs: z.literal(true).optional() }), (db, input) => {
    // Topic dialogue access does not grant account access. Use only the local operator's sessions.
    const rows = db.prepare(`SELECT s.id session_ref ${operator_sessions}
      AND s.status='active' AND t.status<>'archived' ORDER BY s.created_at DESC, s.id`).all({ principal });
    return build_personal_overview(rows.flatMap(row => {
      const session_ref = z.uuid().parse(row.session_ref);
      const source = get_stored_exchange_account_facts(db, session_ref);
      return source ? [{ ...source, session_ref }] : [];
    }), input);
  }),
  list_client_sessions: define_operation("read", personal, (db, binding): { sessions: SessionListing[] } => {
    const access = get_dialogue_access(db, binding);
    const rows = db.prepare(`SELECT s.id session_ref, t.name ${access.sessions} ORDER BY s.created_at DESC, s.id`)
      .all(access.params);
    return { sessions: rows.flatMap(row => session_listing.safeParse(row).data ?? []) };
  }),
  list_client_session_navigation: define_operation("read", navigation_request, (db, mode) => list_session_navigation(db, mode)),
  get_session_messages: define_operation("read", session_messages_request.extend({ personal }), (db, args): SessionMessagesPage | "item_too_large" | null => {
    const { session_ref, limit, before, personal: binding } = args;
    const access = get_dialogue_access(db, binding);
    const session = db.prepare(`SELECT c.id scope_ref, t.name ${access.sessions} AND s.id=:session_ref`)
      .get({ ...access.params, session_ref });
    if (!session) return null;
    const last_seq = before === undefined ? Number.MAX_SAFE_INTEGER : before - 1;
    const rows = db.prepare(`SELECT e.id event_ref, e.seq, e.source_event_id request_id, e.received_at received_at_ms,
      e.payload_json->>'$.text' input_text, (${client_result_input}) result_eligible, e.run_id,
      CASE WHEN e.source='http' AND e.kind='user_message' THEN e.payload_json->'chart_context' END chart_context_json,
      e.payload_json->'dialogue_parent' parent, e.payload_json->'forum_audience' IS NOT NULL shared,
      e.source, o.target_snapshot_json->>'$.channel' reply_channel, o.result_remote_message_id, ${client_result_columns}
      ${session_tables} JOIN inbox_events e ON c.id=e.scope_id ${client_result_joins}
      WHERE e.scope_id=:scope_ref AND e.seq<=:last_seq AND (${access.input} OR (
        :cards=1 AND e.principal_json=:principal AND e.processing_json->>'$.kind'='session_command' AND ${client_order_view}))
        AND NOT EXISTS (SELECT 1 FROM study_analyses sa WHERE sa.event_ref=e.id)
      ORDER BY e.seq DESC LIMIT :count`)
      .all({ ...access.params, scope_ref: z.string().parse(session.scope_ref), last_seq, count: limit + 1,
        cards: args.include_order_cards ? 1 : 0 });
    const page: SessionMessagesPage = { ...session_listing.parse({ session_ref, name: session.name }),
      ...("sender" in access.params && { binding_epoch }), messages: [], next_before: null };
    let bytes = Buffer.byteLength(JSON.stringify({ schema_version: 1, ...page }));
    const is_reply_current = create_session_reply_reader(db, session_ref, binding);
    const list_memories = create_dialogue_memory_reader(db, session_ref);
    const list_web_sources = create_dialogue_web_source_reader(db);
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
        : input_text === null ? { text: null, discussion: null } : restore_user_message(input_text);
      const message: SessionMessage = { session_ref, ...input, ...body, ...get_dialogue_metadata(row, ref => telegram ||
        !!db.prepare(`SELECT 1 ${session_tables} JOIN inbox_events e ON e.scope_id=c.id
          WHERE c.id=:scope_ref AND e.id=:ref AND e.source<>'http' AND ${access.input}`)
          .get({ ...access.params, scope_ref: session.scope_ref!, ref })),
        result: result ?? { state: row.run_id === null && row.semantic_status === "pending" ? "received" : "unavailable" } };
      if (message.discussion && typeof row.chart_context_json === "string") {
        const context = chart_context.safeParse(JSON.parse(row.chart_context_json)).data;
        if (context && is_same_chart_market(context, message.discussion) && context.as_of_ms === message.discussion.as_of_ms) {
          message.chart_context = context;
        }
      }
      const memories = telegram ? [] : list_memories(input.event_ref);
      const reply_ref = result?.state === "reply" && row.reply_channel === "http" && row.status === "sent" && row.delivery === "api_available"
        && typeof row.replacement_text !== "string" && is_reply_current(input.event_ref)
        ? z.uuid().safeParse(row.message_ref).data : undefined;
      const sources = reply_ref ? list_web_sources(input.event_ref) : {};
      if (memories.length || reply_ref) message.evidence = { ...(reply_ref && { reply_ref }),
        ...(memories.length && { memories }), ...sources };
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

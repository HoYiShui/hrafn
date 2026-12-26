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

const operator_input = client_dialogue_input;
const operator_sessions = `FROM conversation_scopes c JOIN trading_sessions s ON s.id=c.session_id
  JOIN trading_systems t ON t.id=s.system_id WHERE c.kind='session' AND (
    s.route_json->>'$.channel'='http' OR EXISTS (
      SELECT 1 FROM inbox_events e WHERE e.scope_id=c.id AND ${operator_input}))`;

export function can_read_client_session(db: DatabaseSync, session_ref: string): boolean {
  return !!db.prepare(`SELECT 1 ${operator_sessions} AND s.id=:session_ref`).get({ principal, session_ref });
}
const message_row = z.object({
  event_ref: z.uuid(), request_id: z.string(), seq: z.int().positive(), received_at_ms: z.int(), input_text: z.string(),
});

export const session_dialogue_operations = {
  list_client_sessions: define_operation("read", z.undefined(), (db): { sessions: SessionListing[] } => {
    const rows = db.prepare(`SELECT s.id session_ref, t.name ${operator_sessions} ORDER BY s.created_at DESC, s.id`)
      .all({ principal });
    return { sessions: rows.flatMap(row => session_listing.safeParse(row).data ?? []) };
  }),
  list_client_session_navigation: define_operation("read", session_navigation_request, (db, order_mode) => {
    const now = Date.now();
    const sessions = db.prepare(`SELECT s.id session_ref, t.name, s.system_id system_ref, s.default_version_id version_ref,
      MAX(s.created_at, COALESCE((SELECT MAX(MAX(e.received_at, COALESCE(r.finished_at, e.received_at)))
        FROM inbox_events e LEFT JOIN agent_runs r ON r.id=e.run_id AND r.scope_id=e.scope_id
        WHERE e.scope_id=c.id AND ${operator_input}), s.created_at)) latest_activity_ms,
      EXISTS (SELECT 1 FROM agent_runs r WHERE r.scope_id=c.id
        AND r.status='running' AND r.lease_expires_at>:now) running,
      (s.status='active' AND t.status<>'archived') active
      ${operator_sessions} ORDER BY s.created_at DESC, s.id`).all({ principal, now });
    const list_waiting_views = db.prepare(`SELECT DISTINCT v.id view_ref, i.kind FROM proposals p
      JOIN proposal_views v ON v.proposal_id=p.id AND v.session_id=p.session_id AND v.sealed_at IS NOT NULL
      JOIN proposal_view_items m ON m.view_id=v.id
      JOIN proposal_items i ON i.id=m.item_id AND i.status='proposed' AND i.approval_decision_id IS NULL
      WHERE p.session_id=? AND p.status IN ('presented','decided','deferred') AND NOT EXISTS (
        SELECT 1 FROM proposal_views newer WHERE newer.proposal_id=p.id AND newer.revision>v.revision AND newer.sealed_at IS NOT NULL)
      AND json_extract(v.display_json,'$.approve.args.view_ref')=v.id`);
    return { sessions: sessions.flatMap(row => {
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
  get_session_messages: define_operation("read", session_messages_request, (db, args): SessionMessagesPage | "item_too_large" | null => {
    const { session_ref, limit, before } = args;
    const session = db.prepare(`SELECT c.id scope_ref, t.name ${operator_sessions} AND s.id=:session_ref`)
      .get({ principal, session_ref });
    if (!session) return null;
    const last_seq = before === undefined ? Number.MAX_SAFE_INTEGER : before - 1;
    const rows = db.prepare(`SELECT e.id event_ref, e.seq, e.source_event_id request_id, e.received_at received_at_ms,
      e.payload_json->>'$.text' input_text, (${client_result_input}) result_eligible, e.run_id,
      o.target_snapshot_json->>'$.channel' reply_channel, ${client_result_columns}
      FROM inbox_events e JOIN conversation_scopes c ON c.id=e.scope_id ${client_result_joins}
      WHERE e.scope_id=:scope_ref AND e.seq<=:last_seq AND ${operator_input}
      ORDER BY e.seq DESC LIMIT :count`)
      .all({ principal, scope_ref: z.string().parse(session.scope_ref), last_seq, count: limit + 1 });
    const page: SessionMessagesPage = { ...session_listing.parse({ session_ref, name: session.name }), messages: [], next_before: null };
    let bytes = Buffer.byteLength(JSON.stringify({ schema_version: 1, ...page }));
    const is_reply_current = create_session_reply_reader(db, session_ref);
    const list_memories = create_dialogue_memory_reader(db, session_ref);
    for (const [index, row] of rows.entries()) {
      if (index === limit) break;
      const { input_text, ...input } = message_row.parse(row);
      const result = row.result_eligible === 1
        ? project_client_result(db, row, { ...args, event_ref: input.event_ref }, is_reply_current) : null;
      const message: SessionMessage = { session_ref, ...input, ...restore_user_message(input_text),
        result: result ?? { state: row.run_id === null && row.semantic_status === "pending" ? "received" : "unavailable" } };
      const memories = list_memories(input.event_ref);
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

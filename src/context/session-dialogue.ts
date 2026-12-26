import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { api_principal, restore_user_message } from "../adapters/http/protocol.js";
import { session_listing, session_messages_request, type SessionListing, type SessionMessage, type SessionMessagesPage } from "../contracts/session-dialogue.js";
import { max_api_response_bytes } from "../contracts/session-history.js";
import { client_result_columns, client_result_input, client_result_joins, project_client_result } from "../runtime/client-scopes.js";
import { define_operation } from "../store/db-operation.js";
import { create_session_reply_reader } from "./conversation.js";

const operator_input = `e.kind='user_message' AND e.source='http' AND e.principal_json=:principal
  AND json_type(e.payload_json,'$.text')='text'`;
const operator_sessions = `FROM conversation_scopes c JOIN trading_sessions s ON s.id=c.session_id
  JOIN trading_systems t ON t.id=s.system_id WHERE c.kind='session' AND (
    s.route_json->>'$.channel'='http' OR EXISTS (
      SELECT 1 FROM inbox_events e WHERE e.scope_id=c.id AND ${operator_input}))`;
const principal = JSON.stringify(api_principal);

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
  get_session_messages: define_operation("read", session_messages_request, (db, args): SessionMessagesPage | "item_too_large" | null => {
    const { session_ref, limit, before } = args;
    const session = db.prepare(`SELECT c.id scope_ref, t.name ${operator_sessions} AND s.id=:session_ref`)
      .get({ principal, session_ref });
    if (!session) return null;
    const last_seq = before === undefined ? Number.MAX_SAFE_INTEGER : before - 1;
    const rows = db.prepare(`SELECT e.id event_ref, e.seq, e.source_event_id request_id, e.received_at received_at_ms,
      e.payload_json->>'$.text' input_text, (${client_result_input}) result_eligible, e.run_id,
      ${client_result_columns}
      FROM inbox_events e JOIN conversation_scopes c ON c.id=e.scope_id ${client_result_joins}
      WHERE e.scope_id=:scope_ref AND e.seq<=:last_seq AND ${operator_input}
      ORDER BY e.seq DESC LIMIT :count`)
      .all({ principal, scope_ref: z.string().parse(session.scope_ref), last_seq, count: limit + 1 });
    const page: SessionMessagesPage = { ...session_listing.parse({ session_ref, name: session.name }), messages: [], next_before: null };
    let bytes = Buffer.byteLength(JSON.stringify({ schema_version: 1, ...page }));
    const is_reply_current = create_session_reply_reader(db, session_ref);
    for (const [index, row] of rows.entries()) {
      if (index === limit) break;
      const { input_text, ...input } = message_row.parse(row);
      const result = row.result_eligible === 1
        ? project_client_result(db, row, { ...args, event_ref: input.event_ref }, is_reply_current) : null;
      const message: SessionMessage = { session_ref, ...input, ...restore_user_message(input_text),
        result: result ?? { state: row.run_id === null && row.semantic_status === "pending" ? "received" : "unavailable" } };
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

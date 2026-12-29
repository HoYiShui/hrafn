import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { api_principal, is_discussion_input, request_id, user_message } from "../adapters/http/protocol.js";
import { get_active_envelope, personal_binding, type PersonalBinding } from "../contracts/personal.js";
import { side_chat_context, side_chat_parent, type SideChatContext, type SideChatParent } from "../contracts/side-chat.js";
import { client_result_columns, client_result_joins, project_client_result, unavailable_reply } from "../runtime/client-scopes.js";
import { ingress_operations } from "../runtime/ingress.js";
import { define_operation } from "../store/db-operation.js";
import { regular_conversation } from "../store/side-chat-access.js";
import { get_dialogue_access } from "./dialogue-access.js";
import { get_personal_messages } from "./personal.js";
import { session_dialogue_operations } from "./session-dialogue.js";

const branch = z.object({ scope_id: z.uuid(), before_seq: z.int().positive() });
const parent_query = z.strictObject({ parent: side_chat_parent, personal: personal_binding.optional() });
const message = user_message.refine(({ text }) => !!text.trim() && !is_discussion_input(text));
export const side_chat_message = message;

function get_parent_scope(db: DatabaseSync, parent: SideChatParent, personal?: PersonalBinding) {
  if (parent.kind === "personal") {
    return z.uuid().safeParse(db.prepare(`SELECT c.id FROM conversation_scopes c WHERE c.id=? AND c.kind='general' AND ${regular_conversation}`)
      .get(parent.ref)?.id).data;
  }
  const access = get_dialogue_access(db, personal);
  return z.uuid().safeParse(db.prepare(`SELECT c.id ${access.sessions} AND s.id=:ref`).get({ ...access.params, ref: parent.ref })?.id).data;
}

function get_parent_turns(db: DatabaseSync, parent: SideChatParent, before: number, personal?: PersonalBinding) {
  const query = { session_ref: parent.ref, before, limit: 6, personal };
  const page = parent.kind === "session" ? session_dialogue_operations.get_session_messages.run(db, query) : get_personal_messages.run(db, query);
  if (!page || page === "item_too_large") return null;
  return page.messages.slice().reverse().map(({ event_ref, text, result }) => ({ event_ref, question: text,
    reply: result.state === "reply" && result.text !== unavailable_reply ? result.text : null }));
}

function get_saved_context(request_json: string) {
  const envelope = get_active_envelope(request_json);
  return envelope && typeof envelope === "object" && "side_chat" in envelope
    ? side_chat_context.safeParse(envelope.side_chat).data : undefined;
}

const answer_join = `LEFT JOIN tool_calls answer ON answer.id=e.processing_json->>'tool_call_ref' AND answer.input_id=e.id
  LEFT JOIN model_calls model ON model.id=answer.model_call_id AND model.status='succeeded'`;

function can_read_side_chat_reply(request: unknown, parent_turns: SideChatContext["parent_turns"] | null) {
  return parent_turns !== null && typeof request === "string" && isDeepStrictEqual(get_saved_context(request)?.parent_turns, parent_turns);
}

export function get_side_chat_context(db: DatabaseSync, active: string, personal?: PersonalBinding): SideChatContext | null | undefined {
  const link = db.prepare(`SELECT e.scope_id,e.seq,sc.before_seq,p.id parent_scope,p.session_id FROM inbox_events e
    JOIN side_chats sc ON sc.scope_id=e.scope_id JOIN conversation_scopes p ON p.id=sc.parent_scope_id WHERE e.id=?`).get(active);
  if (!link) return;
  const parent = side_chat_parent.parse(link.session_id === null ? { kind: "personal", ref: link.parent_scope }
    : { kind: "session", ref: link.session_id });
  const parent_turns = get_parent_turns(db, parent, Number(link.before_seq), personal);
  if (!parent_turns) return null;
  const prior = db.prepare(`SELECT e.id event_ref,e.payload_json->>'$.text' question,o.content_json->>'$.text' reply,model.request_json
    FROM inbox_events e JOIN outbox_messages o ON o.id=e.processing_json->>'$.message_ref' AND o.scope_id=e.scope_id
      AND o.operation='send' AND o.dedupe_key='http:reply:'||e.id AND o.delivery_result_json->>'$.kind'='api_available'
    ${answer_join} WHERE e.scope_id=? AND e.seq<? AND e.source='http' AND e.principal_json=?
      AND e.semantic_status='processed' ORDER BY e.seq DESC LIMIT 6`).all(link.scope_id!, link.seq!, JSON.stringify(api_principal));
  const previous_turns = prior.reverse().flatMap(({ request_json, event_ref, question, reply }) =>
    can_read_side_chat_reply(request_json, parent_turns) ? [{ event_ref, question, reply }] : []);
  return side_chat_context.parse({ parent_turns, previous_turns });
}

export function is_side_chat_context_current(db: DatabaseSync, active: string, request_json: string, personal?: PersonalBinding) {
  const current = get_side_chat_context(db, active, personal);
  if (current === undefined) return true;
  return current !== null && isDeepStrictEqual(current, get_saved_context(request_json));
}

export const side_chat_operations = {
  list_side_chat_messages: define_operation("read", parent_query.extend({ before: z.int().positive().optional() }), (db, { parent, personal, before }) => {
    const scope = get_parent_scope(db, parent, personal);
    if (!scope) return null;
    const side = branch.safeParse(db.prepare("SELECT scope_id,before_seq FROM side_chats WHERE parent_scope_id=?").get(scope)).data;
    if (!side) return { messages: [], next_before: null };
    const parent_turns = get_parent_turns(db, parent, side.before_seq, personal);
    const rows = db.prepare(`SELECT e.seq,e.source_event_id request_id,e.id event_ref,e.payload_json->>'$.text' question,model.request_json,
      ${client_result_columns} FROM inbox_events e JOIN conversation_scopes c ON c.id=e.scope_id
      ${client_result_joins} ${answer_join} WHERE e.scope_id=? AND e.source='http' AND e.principal_json=? AND e.seq<? ORDER BY e.seq DESC LIMIT 31`)
      .all(side.scope_id, JSON.stringify(api_principal), before ?? Number.MAX_SAFE_INTEGER);
    const messages = rows.slice(0, 30).map(row => ({ event_ref: z.uuid().parse(row.event_ref), request_id: z.string().parse(row.request_id),
      seq: z.number().parse(row.seq), text: z.string().parse(row.question),
      result: row.status && !can_read_side_chat_reply(row.request_json, parent_turns) ? { state: "unavailable" as const }
        : project_client_result(db, row, { event_ref: z.uuid().parse(row.event_ref), personal }, () => true) ?? { state: "unavailable" as const } }));
    return { messages, next_before: rows.length > messages.length ? messages.at(-1)!.seq : null };
  }),
  record_side_chat_message: define_operation("write", parent_query.extend({ request_id, message, now: z.int().nonnegative() }),
    (db, { parent, personal, request_id, message, now }) => {
      const scope = get_parent_scope(db, parent, personal);
      if (!scope) return { kind: "not_found" } as const;
      let side = branch.safeParse(db.prepare("SELECT scope_id,before_seq FROM side_chats WHERE parent_scope_id=?").get(scope)).data;
      if (!side) {
        if (db.prepare("SELECT 1 FROM inbox_events WHERE source='http' AND source_event_id=?").get(request_id)) {
          return { kind: "conflict" } as const;
        }
        const before = db.prepare("SELECT coalesce(max(seq),0)+1 before_seq FROM inbox_events WHERE scope_id=?").get(scope)?.before_seq;
        side = branch.parse({ scope_id: randomUUID(), before_seq: before });
        db.prepare("INSERT INTO conversation_scopes(id,kind,created_at) VALUES (?,'general',?)").run(side.scope_id, now);
        db.prepare("INSERT INTO side_chats(parent_scope_id,scope_id,before_seq) VALUES (?,?,?)").run(scope, side.scope_id, side.before_seq);
      }
      return ingress_operations.record_inbound_event.run(db, { authorization: { source: "http", principal: api_principal, scope_ref: side.scope_id },
        event: { source_event_id: request_id, kind: "user_message", payload_json: JSON.stringify(message) }, received_at: now });
    }),
};

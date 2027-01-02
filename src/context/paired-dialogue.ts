import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { restore_user_message } from "../adapters/http/protocol.js";
import { telegram_message_id } from "../adapters/telegram/protocol.js";
import { dialogue_parent, get_saved_paired_history, personal_binding, personal_turns, type PersonalBinding, type PersonalTurns } from "../contracts/personal.js";
import { is_telegram_session_reply_current } from "../delivery/outbox-store.js";
import { define_operation } from "../store/db-operation.js";
import { can_accept_telegram } from "../store/telegram-config.js";
import { get_dialogue_access, session_tables } from "./dialogue-access.js";
import { client_principal as principal } from "./dialogue-evidence.js";

export const get_forum_audience = define_operation("read", z.strictObject({ scope_ref: z.uuid(), personal: personal_binding }),
  (db, { scope_ref, personal }) => {
    if (!can_accept_telegram(db, personal.source, personal.chat_id, personal.user_id)) return null;
    if (db.prepare("SELECT 1 FROM conversation_scopes WHERE kind='general' AND id=?").get(scope_ref)) {
      return { ...personal, topic_id: null };
    }
    const access = get_dialogue_access(db, personal);
    const row = db.prepare(`SELECT s.route_json->>'$.topic.topic_id' topic_id ${session_tables}
      JOIN inbox_events e ON e.scope_id=c.id WHERE c.id=:scope_ref AND e.source<>'http' AND ${access.input} LIMIT 1`)
      .get({ ...access.params, scope_ref });
    return typeof row?.topic_id === "string" ? { ...personal, topic_id: row.topic_id } : null;
  });

export function get_dialogue_metadata(row: { parent?: unknown; shared?: unknown }, can_read?: (ref: string) => boolean) {
  const parent = typeof row.parent === "string" && dialogue_parent.parse(JSON.parse(row.parent));
  return { ...(row.shared === 1 && { audience: "forum" as const }),
    ...(parent && (!can_read || can_read(parent.event_ref)) && { reply_to: parent }) };
}

// Only the explicitly shared user text may leave Desktop. The reply was prepared for a private audience.
export function get_shared_questions(db: DatabaseSync, active: string, binding: PersonalBinding) {
  if (!can_accept_telegram(db, binding.source, binding.chat_id, binding.user_id)) return;
  const rows = db.prepare(`SELECT e.id event_ref,e.seq,e.payload_json->>'text' question
    FROM inbox_events a JOIN inbox_events e ON e.scope_id=a.scope_id AND e.seq<a.seq
    JOIN conversation_scopes c ON c.id=a.scope_id LEFT JOIN trading_sessions s ON s.id=c.session_id
    WHERE a.id=:active AND a.kind='user_message' AND a.source=:source AND a.principal_json=:sender
      AND a.payload_json->>'$.target.channel'='telegram' AND a.payload_json->>'$.target.chat_id'=:chat
      AND ((c.kind='general' AND a.payload_json->>'$.target.topic.kind'='general') OR
        (c.kind='session' AND s.status='active' AND s.route_json=a.payload_json->'target' AND a.payload_json->>'$.target.topic.kind'='topic'))
      AND e.source='http' AND e.principal_json=:principal AND e.kind='user_message'
      AND e.semantic_status IN ('processed','resolved','needs_clarification')
      AND e.payload_json->>'$.forum_audience.source'=:source AND e.payload_json->>'$.forum_audience.chat_id'=:chat
      AND e.payload_json->>'$.forum_audience.user_id'=:user AND e.payload_json->>'$.forum_audience.topic_id' IS a.payload_json->>'$.target.topic.topic_id'
    ORDER BY e.seq DESC LIMIT 6`).all({ active, principal, source: binding.source, chat: binding.chat_id, user: binding.user_id,
      sender: JSON.stringify({ kind: "user", id: binding.user_id }) });
  if (rows.length) return personal_turns.parse(rows.reverse().map(row => ({ ...row, origin: "desktop", audience: "forum", reply: null })));
}

export function get_paired_session_turns(db: DatabaseSync, active: string, binding?: PersonalBinding) {
  if (!binding) return;
  const access = get_dialogue_access(db, binding);
  if (!("sender" in access.params)) return;
  const shared = get_shared_questions(db, active, binding);
  if (shared) return shared;
  const rows = db.prepare(`SELECT e.id event_ref,e.seq,e.payload_json->>'text' question,e.payload_json->'dialogue_parent' parent,
      o.id message_ref,o.result_remote_message_id remote,coalesce(o.delivery_result_json->>'replacement_text',o.content_json->>'text') reply
    ${session_tables} JOIN inbox_events a ON a.scope_id=c.id JOIN inbox_events e ON e.scope_id=c.id AND e.seq<a.seq
    JOIN outbox_messages o ON o.scope_id=e.scope_id AND o.id=e.processing_json->>'message_ref'
      AND o.operation='send' AND o.dedupe_key='telegram:reply:'||e.id AND o.health_revision IS NULL
    WHERE a.id=:active AND a.kind='user_message' AND a.source='http' AND a.principal_json=:principal
      AND e.source<>'http' AND ${access.input} AND e.processing_json->>'kind'='session'
      AND o.status='sent' AND o.delivery_result_json->>'kind'='sent' AND o.view_id IS NULL AND o.finished_at<=a.received_at
    ORDER BY e.id IS (a.payload_json->>'$.dialogue_parent.event_ref') DESC,e.seq DESC LIMIT 6`).all({ ...access.params, active });
  const turns = rows.sort((a, b) => Number(a.seq) - Number(b.seq)).flatMap(({ event_ref, seq, question, parent, remote, message_ref, reply }) => {
    if (typeof event_ref !== "string" || typeof message_ref !== "string" || !telegram_message_id.safeParse(remote).success
      || !is_telegram_session_reply_current(db, { id: message_ref, source: binding.source, users: [binding.user_id],
        content_json: JSON.stringify({ text: reply }) }, event_ref)) return [];
    return [{ event_ref, seq, question, reply, origin: "telegram", audience: "forum", ...get_dialogue_metadata({ parent }) }];
  });
  if (turns.length) return personal_turns.parse(turns);
}

export function get_required_discussion_quote(text: string, parent?: z.infer<typeof dialogue_parent>) {
  if (!parent) return;
  const { discussion, discussion_only } = restore_user_message(text);
  if (discussion && !discussion_only) return parent;
}

// A quoted chart discussion supplies context only while it is the active input.
export function create_session_automatic_source_reader(db: DatabaseSync) {
  const inputs = new Map<string, boolean>();
  const find = db.prepare(`SELECT payload_json->>'$.text' text,payload_json->'$.dialogue_parent' parent
    FROM inbox_events WHERE id=? AND kind='user_message' AND source='http' AND json_type(payload_json,'$.dialogue_parent')='object'`);
  return (active: string, source: string) => {
    if (source === active) return true;
    const saved = inputs.get(source);
    if (saved !== undefined) return saved;
    const row = find.get(source);
    const parent = typeof row?.parent === "string" ? dialogue_parent.safeParse(JSON.parse(row.parent)).data : undefined;
    const visible = typeof row?.text !== "string" || !get_required_discussion_quote(row.text, parent);
    inputs.set(source, visible);
    return visible;
  };
}

export function has_paired_session_quote(history: PersonalTurns | undefined, parent: z.infer<typeof dialogue_parent>) {
  return history?.some(turn => turn.origin === "telegram" && turn.event_ref === parent.event_ref
    && (parent.part === "question" || turn.reply !== null)) ?? false;
}

export function is_paired_history_current(db: DatabaseSync, active: string, request_json: string, binding?: PersonalBinding,
  required_quote?: z.infer<typeof dialogue_parent>) {
  const saved = get_saved_paired_history(request_json);
  if (required_quote && !has_paired_session_quote(personal_turns.safeParse(saved).data, required_quote)) return false;
  return saved === undefined || isDeepStrictEqual(saved, get_paired_session_turns(db, active, binding));
}

export function can_read_paired_session_history(db: DatabaseSync, active: string, snapshot: unknown, binding?: PersonalBinding) {
  if (!snapshot || typeof snapshot !== "object" || !("paired_history" in snapshot)) return true;
  const saved = personal_turns.safeParse(snapshot.paired_history);
  if (!saved.success) return false;
  // Desktop answers can carry protected Telegram text through later Session history.
  // Telegram answers that consumed shared Desktop questions are checked at dispatch and delivery.
  return !saved.data.some(turn => turn.origin === "telegram")
    || isDeepStrictEqual(saved.data, get_paired_session_turns(db, active, binding));
}

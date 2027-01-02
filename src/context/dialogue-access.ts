import type { DatabaseSync } from "node:sqlite";
import type { PersonalBinding } from "../contracts/personal.js";
import { can_accept_telegram } from "../store/telegram-config.js";
import { client_dialogue_input, client_principal as principal } from "./dialogue-evidence.js";

export const session_tables = `FROM conversation_scopes c JOIN trading_sessions s ON s.id=c.session_id
  JOIN trading_systems t ON t.id=s.system_id`;
function build_session_filter(input: string) {
  return `(s.route_json->>'$.channel'='http' OR EXISTS (
    SELECT 1 FROM inbox_events e WHERE e.scope_id=c.id AND ${input}))`;
}
export const http_session = build_session_filter(client_dialogue_input);
export const operator_sessions = `${session_tables} WHERE c.kind='session' AND ${http_session}`;
export function can_read_client_session(db: DatabaseSync, session_ref: string): boolean {
  return !!db.prepare(`SELECT 1 ${operator_sessions} AND s.id=:session_ref`).get({ principal, session_ref });
}
const topic_input = `e.kind='user_message' AND e.source=:source AND e.principal_json=:sender
  AND json_type(e.payload_json,'$.text')='text' AND e.payload_json->'$.target'=s.route_json
  AND s.status='active' AND t.status<>'archived' AND s.route_json->>'$.channel'='telegram'
  AND s.route_json->>'$.chat_id'=:chat_id AND s.route_json->>'$.topic.kind'='topic'
  AND s.route_json->>'$.topic.topic_id' GLOB '[1-9]*' AND s.route_json->>'$.topic.topic_id' NOT GLOB '*[^0-9]*'
  AND json_type(s.route_json,'$.topic.topic_id')='text' AND s.route_json->>'$.topic.topic_id'<>'1'`;

// Keep chart fills, evidence and other session reads on the original HTTP grant.
export function get_dialogue_access(db: DatabaseSync, binding?: PersonalBinding) {
  if (!binding || binding.chat_id === binding.user_id
    || !can_accept_telegram(db, binding.source, binding.chat_id, binding.user_id)) {
    return { sessions: operator_sessions, input: client_dialogue_input, params: { principal } };
  }
  const { source, chat_id, user_id } = binding;
  const input = `((${client_dialogue_input}) OR (${topic_input}))`;
  return { sessions: `${session_tables} WHERE c.kind='session' AND ${build_session_filter(input)}`, input,
    params: { principal, source, chat_id, sender: JSON.stringify({ kind: "user", id: user_id }) } };
}

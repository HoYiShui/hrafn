import type { DatabaseSync } from "node:sqlite";
import { api_principal, restore_user_message } from "../adapters/http/protocol.js";
import { candle_interval_ms } from "../contracts/market.js";
import { http_session_input_owner } from "../runtime/session-stop.js";

type StudyInput = { input_ref: string; scope_ref: string; session_ref: string };

export function get_owned_study_input(db: DatabaseSync, { input_ref, scope_ref, session_ref }: StudyInput) {
  return db.prepare(`SELECT e.received_at,e.payload_json->>'$.text' text,e.semantic_status ${http_session_input_owner}
    AND e.id=? AND c.id=? AND s.id=? AND s.route_json->>'$.channel'='http'
    AND EXISTS (SELECT 1 FROM inbox_events owner WHERE owner.scope_id=c.id AND owner.seq=1
      AND owner.source='http' AND owner.principal_json=e.principal_json)`)
    .get(JSON.stringify(api_principal), input_ref, scope_ref, session_ref);
}

export function list_market_study_selections(db: DatabaseSync, input: StudyInput, now: number) {
  const row = get_owned_study_input(db, input);
  if (row?.semantic_status !== "pending" || typeof row.text !== "string" || typeof row.received_at !== "number") return [];
  const { discussion, discussion_only } = restore_user_message(row.text);
  if (!discussion || discussion_only || discussion.as_of_ms > Math.min(now, row.received_at)) return [];
  const { instrument, interval, as_of_ms } = discussion;
  const duration = candle_interval_ms[interval];
  return discussion.annotations.flatMap((mark, annotation_index) => {
    if (!("kind" in mark) || mark.kind !== "rectangle" || mark.end_ms > as_of_ms) return [];
    // StudySpec includes both open times. Never move an unclosed last bar back to an earlier candle.
    const start_ms = Math.ceil(mark.start_ms / duration) * duration;
    const end_ms = Math.floor(mark.end_ms / duration) * duration;
    if (start_ms > end_ms || end_ms + duration > as_of_ms) return [];
    return [{ annotation_index, instrument, interval, as_of_ms, ...mark, start_ms, end_ms }];
  });
}

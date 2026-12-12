import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { SessionInput } from "../contracts/session.js";
import { timer_intent, type TimerIntent } from "../contracts/watch.js";

export function discussion_time({ due_at_ms, time_zone }: Pick<TimerIntent, "due_at_ms" | "time_zone">) {
  const date = new Date(due_at_ms);
  const local = date.toLocaleString("zh-CN", { timeZone: time_zone, hourCycle: "h23" });
  return `UTC ${date.toISOString()}（${time_zone} 当地时间 ${local}）`;
}

export function can_schedule_discussion(db: DatabaseSync, input: SessionInput, intent: TimerIntent) {
  return !!input.version_ref && intent.due_at_ms > input.now && !!db.prepare(`SELECT 1 FROM proposals p
    JOIN proposal_items i ON i.proposal_id=p.id AND i.status='deferred' AND i.kind<>'discussion_timer'
    WHERE p.id=? AND p.session_id=? AND p.status='deferred' AND NOT EXISTS (
      SELECT 1 FROM watches WHERE session_id=p.session_id AND kind='discussion_timer' AND finished_at IS NULL
        AND json_extract(intent_json,'$.proposal_ref')=p.id)`).get(intent.proposal_ref, input.session_ref);
}

export function schedule_discussion(db: DatabaseSync, input: SessionInput, watch_ref: string, proposal: string,
  item: string, intent_json: string) {
  const intent = timer_intent.extend({ system_version_ref: z.uuid() }).parse(JSON.parse(intent_json));
  db.prepare(`INSERT INTO watches (id,session_id,system_id,pinned_version_id,proposal_id,kind,approval_item_id,
    intent_json,scope_json,registration_json,capability_status,status,next_due_at,timezone,schema_version,created_at)
    VALUES (?,?,?,?,?,'discussion_timer',?,?,?,?,'available','active',?,?,1,?)`)
    .run(watch_ref, input.session_ref, input.system_ref, intent.system_version_ref, proposal, item, intent_json,
      JSON.stringify({ kind: "session", session_ref: input.session_ref }),
      JSON.stringify({ input_ref: input.input_ref, registration: "registered" }), intent.due_at_ms, intent.time_zone, input.now);
}

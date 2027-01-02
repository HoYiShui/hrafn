import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { SessionInput } from "../contracts/session.js";
import { timer_intent, type TimerIntent } from "../contracts/watch.js";

export function discussion_time({ due_at_ms, time_zone }: Pick<TimerIntent, "due_at_ms" | "time_zone">) {
  const date = new Date(due_at_ms);
  const local = date.toLocaleString("zh-CN", { timeZone: time_zone, hourCycle: "h23" });
  return `UTC ${date.toISOString()}（${time_zone} 当地时间 ${local}）`;
}

const deferred_item = z.object({ item_ref: z.uuid(), approval_decision_id: z.uuid().nullable() });
export const stored_timer_intent = timer_intent.extend({ system_version_ref: z.uuid(),
  deferred_items: z.array(deferred_item).min(1).optional() });
type StoredTimerIntent = z.infer<typeof stored_timer_intent>;
type DiscussionContext = Pick<SessionInput, "session_ref" | "version_ref" | "now">;

const deferred_proposal_items = `proposal_items target JOIN proposal_view_items m ON m.item_id=target.id
  WHERE target.proposal_id=p.id AND target.status='deferred' AND target.kind<>'discussion_timer'
    AND m.view_id=(SELECT id FROM proposal_views WHERE proposal_id=p.id AND sealed_at IS NOT NULL ORDER BY revision DESC LIMIT 1)`;

export const timer_target_is_deferred = `(
  (json_type(w.intent_json,'$.deferred_items') IS NULL AND p.status='deferred')
  OR (json_array_length(w.intent_json,'$.deferred_items')>0 AND NOT EXISTS (
    SELECT json_extract(value,'$.item_ref'),json_extract(value,'$.approval_decision_id')
      FROM json_each(w.intent_json,'$.deferred_items')
    EXCEPT
    SELECT target.id,target.approval_decision_id FROM ${deferred_proposal_items}
      AND (target.pinned_version_id IS NULL OR target.pinned_version_id=w.pinned_version_id))))`;

function list_deferred_items_for_timer(db: DatabaseSync, input: DiscussionContext, intent: TimerIntent) {
  if (!input.version_ref) return [];
  return db.prepare(`SELECT target.id item_ref,target.approval_decision_id FROM proposals p, ${deferred_proposal_items}
    AND p.id=? AND p.session_id=? AND (target.pinned_version_id IS NULL OR target.pinned_version_id=?)
    AND NOT EXISTS (SELECT 1 FROM watches WHERE session_id=p.session_id AND kind='discussion_timer' AND finished_at IS NULL
      AND json_extract(intent_json,'$.proposal_ref')=p.id) ORDER BY m.ordinal`)
    .all(intent.proposal_ref, input.session_ref, input.version_ref).map(row => deferred_item.parse(row));
}

export function build_discussion_intent(db: DatabaseSync, input: SessionInput, intent: TimerIntent) {
  if (intent.due_at_ms <= input.now) return null;
  const deferred_items = list_deferred_items_for_timer(db, input, intent);
  return input.version_ref && deferred_items.length ? { ...intent, system_version_ref: input.version_ref, deferred_items } : null;
}

export function can_schedule_discussion(db: DatabaseSync, input: DiscussionContext, intent: StoredTimerIntent) {
  return input.now < intent.due_at_ms && has_current_discussion_target(db, input, intent);
}

export function has_current_discussion_target(db: DatabaseSync, input: DiscussionContext, intent: StoredTimerIntent) {
  if (intent.system_version_ref !== input.version_ref) return false;
  const current = list_deferred_items_for_timer(db, input, intent);
  return intent.deferred_items ? intent.deferred_items.every(item => current.some(candidate =>
    candidate.item_ref === item.item_ref && candidate.approval_decision_id === item.approval_decision_id))
    : current.length > 0 && db.prepare("SELECT status FROM proposals WHERE id=?").get(intent.proposal_ref)?.status === "deferred";
}

export function schedule_discussion(db: DatabaseSync, input: SessionInput, watch_ref: string, proposal: string,
  item: string, intent_json: string) {
  const intent = stored_timer_intent.parse(JSON.parse(intent_json));
  db.prepare(`INSERT INTO watches (id,session_id,system_id,pinned_version_id,proposal_id,kind,approval_item_id,
    intent_json,scope_json,registration_json,capability_status,status,next_due_at,timezone,schema_version,created_at)
    VALUES (?,?,?,?,?,'discussion_timer',?,?,?,?,'available','active',?,?,1,?)`)
    .run(watch_ref, input.session_ref, input.system_ref, intent.system_version_ref, proposal, item, intent_json,
      JSON.stringify({ kind: "session", session_ref: input.session_ref }),
      JSON.stringify({ input_ref: input.input_ref, registration: "registered" }), intent.due_at_ms, intent.time_zone, input.now);
}

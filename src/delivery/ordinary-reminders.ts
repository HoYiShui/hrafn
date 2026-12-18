import type { DatabaseSync } from "node:sqlite";
import { preference_defaults, type PreferenceScope } from "../contracts/preferences.js";
import { market_watch_reply, market_watch_source } from "../contracts/watch.js";

// Classify existing rows by their server-owned origin as well as their key.
// Fixed follow-ups also carry discussion timers and evidence corrections.
export const ordinary_reminder_message = `m.operation='send' AND m.view_id IS NULL AND m.health_revision IS NULL
  AND json_type(m.content_json,'$.order_labels') IS NULL AND (
    (m.dedupe_key GLOB '${market_watch_reply}*' AND EXISTS (SELECT 1 FROM inbox_events e
      WHERE e.id=substr(m.dedupe_key,${market_watch_reply.length + 1}) AND e.scope_id=m.scope_id
        AND e.kind='watch' AND e.source='${market_watch_source}' AND e.payload_json->>'kind'='market_observation'))
    OR (m.dedupe_key GLOB 'follow:*' AND EXISTS (SELECT 1 FROM inbox_events e
      WHERE e.id=substr(m.dedupe_key,8) AND e.scope_id=m.scope_id AND e.kind='watch'
        AND e.source='core:follow' AND e.payload_json->>'kind'='observation'))
  )`;

export const effective_ordinary_reminders = `coalesce(
  (SELECT ordinary_reminders FROM preferences WHERE scope_key=c.session_id),
  (SELECT ordinary_reminders FROM preferences WHERE scope_key='global'),
  ${Number(preference_defaults.ordinary_reminders)})`;

export const muted_reminder_receipt = '{"kind":"cancelled","reason":"ordinary_reminders_muted"}';

export function are_ordinary_reminders_enabled(db: DatabaseSync, scope_ref: string): boolean {
  return db.prepare(`SELECT ${effective_ordinary_reminders} enabled FROM conversation_scopes c WHERE c.id=?`)
    .get(scope_ref)?.enabled === 1;
}

export function build_reminder_delivery(is_muted: boolean, http: boolean, now: number) {
  if (is_muted) return { status: "cancelled", finished_at: now, result: muted_reminder_receipt };
  if (http) return { status: "sent", finished_at: now, result: '{"kind":"api_available"}' };
  return { status: "queued", finished_at: null, result: null };
}

export function cancel_muted_ordinary_reminders(db: DatabaseSync, scope: PreferenceScope, now: number): void {
  // A claimed message may already have started its network request. Keep its lease
  // to record a real receipt, but disallow dispatch or requeue of a muted claim.
  db.prepare(`UPDATE outbox_messages AS m SET
    status=CASE WHEN m.status='queued' THEN 'cancelled' ELSE m.status END,
    finished_at=CASE WHEN m.status='queued' THEN max(m.created_at,$now) END,
    delivery_result_json=$muted_receipt
    WHERE m.status IN ('queued','sending') AND (${ordinary_reminder_message}) AND EXISTS (
      SELECT 1 FROM conversation_scopes c WHERE c.id=m.scope_id AND c.kind='session'
        AND ($session_ref IS NULL OR c.session_id=$session_ref) AND ${effective_ordinary_reminders}=0
    )`).run({ now, muted_receipt: muted_reminder_receipt, session_ref: scope.kind === "session" ? scope.session_ref : null });
}

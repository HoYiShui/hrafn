import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { market_watch_source } from "../contracts/watch.js";
import { are_ordinary_reminders_enabled } from "../delivery/ordinary-reminders.js";
import { ensure_live_session_driver, event_ref } from "./ingress.js";

export const market_watch_recheck_key = "recheck:";

function enqueue_market_watch_event(db: DatabaseSync, scope_ref: string, key: string, payload_json: string, now: number) {
  const input_ref = event_ref.parse(randomUUID());
  const muted = !are_ordinary_reminders_enabled(db, scope_ref);
  // Keep the suppression on rechecks of the same observation after unmuting.
  const inserted = db.prepare(`INSERT INTO inbox_events (id,scope_id,source,source_event_id,kind,seq,payload_json,schema_version,received_at,semantic_status)
    VALUES (?,?,?,?,'watch',(SELECT coalesce(max(seq),0)+1 FROM inbox_events WHERE scope_id=?),
      CASE WHEN ? THEN json_set(?,'$.ordinary_reminders_muted',json('true')) ELSE ? END,1,?,'pending')
    ON CONFLICT(source,source_event_id) DO NOTHING`).run(input_ref, scope_ref, market_watch_source, key, scope_ref,
    Number(muted), payload_json, payload_json, now);
  if (inserted.changes === 0) return;
  ensure_live_session_driver(db, scope_ref, input_ref, now);
}

export function enqueue_market_watch_input(db: DatabaseSync, session_ref: string, slot_ms: number, checks: readonly object[], now: number) {
  const scope = z.object({ scope_ref: z.uuid(), route_json: z.string() }).parse(db.prepare(`SELECT c.id scope_ref,s.route_json
    FROM trading_sessions s JOIN conversation_scopes c ON c.session_id=s.id WHERE s.id=? AND s.status='active'`).get(session_ref));
  const payload = { kind: "market_observation", slot_ms, target: JSON.parse(scope.route_json), checks };
  enqueue_market_watch_event(db, scope.scope_ref, `${session_ref}:${slot_ms}`, JSON.stringify(payload), now);
}

export function enqueue_market_watch_recheck(db: DatabaseSync, event: { id: string; scope_id: string; payload_json: string }, now: number) {
  enqueue_market_watch_event(db, event.scope_id, `${market_watch_recheck_key}${event.id}`, event.payload_json, now);
}

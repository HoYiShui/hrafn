import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { market_watch_source } from "../contracts/watch.js";
import { ensure_live_session_driver, event_ref } from "./ingress.js";

export function enqueue_market_watch_input(db: DatabaseSync, session_ref: string, slot_ms: number, checks: readonly object[], now: number) {
  const scope = z.object({ scope_ref: z.uuid(), route_json: z.string() }).parse(db.prepare(`SELECT c.id scope_ref,s.route_json
    FROM trading_sessions s JOIN conversation_scopes c ON c.session_id=s.id WHERE s.id=? AND s.status='active'`).get(session_ref));
  const input_ref = event_ref.parse(randomUUID());
  const payload = { kind: "market_observation", slot_ms, target: JSON.parse(scope.route_json), checks };
  const inserted = db.prepare(`INSERT INTO inbox_events (id,scope_id,source,source_event_id,kind,seq,payload_json,schema_version,received_at,semantic_status)
    VALUES (?,?,?,?,'watch',(SELECT coalesce(max(seq),0)+1 FROM inbox_events WHERE scope_id=?),?,1,?,'pending')
    ON CONFLICT(source,source_event_id) DO NOTHING`).run(input_ref, scope.scope_ref, market_watch_source,
      `${session_ref}:${slot_ms}`, scope.scope_ref, JSON.stringify(payload), now);
  if (inserted.changes === 0) return;
  ensure_live_session_driver(db, scope.scope_ref, input_ref, now);
}

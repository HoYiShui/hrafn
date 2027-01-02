import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { define_operation } from "../store/db-operation.js";
import { can_read_client_session } from "./dialogue-access.js";

const plan_scope = `FROM proposal_views v JOIN proposal_view_items m ON m.view_id=v.id
    JOIN proposal_items i ON i.id=m.item_id AND i.session_id=v.session_id
    JOIN inbox_events e ON e.id=v.calculation_basis_json->>'$.input_ref' AND e.source='http'
    WHERE v.session_id=? AND v.sealed_at IS NOT NULL AND i.kind IN ('system_version','arrangement')
      AND v.display_json->>'$.approve.kind'='record_system_confirmation'`;

function get_plan_session(db: DatabaseSync, session_ref: string) {
  if (!can_read_client_session(db, session_ref)) return;
  return db.prepare(`SELECT s.system_id system_ref,s.default_version_id version_ref
    FROM trading_sessions s JOIN trading_systems t ON t.id=s.system_id
    WHERE s.id=? AND s.status='active' AND t.status<>'archived'`).get(session_ref);
}

// A combined view can supply both references. Keep the default even outside recent history.
export function list_workspace_plans(db: DatabaseSync, session_ref: string) {
  const session = get_plan_session(db, session_ref);
  if (!session) return [];
  return db.prepare(`WITH plans AS (
    SELECT v.id view_ref,v.sealed_at created_at_ms,i.kind,i.status,
      i.id IS (SELECT approval_item_id FROM system_versions WHERE id=?) current_system,
      row_number() OVER (PARTITION BY i.kind,i.status ORDER BY v.sealed_at DESC,v.rowid DESC) rank
    ${plan_scope})
    SELECT view_ref,created_at_ms,kind,status,current_system FROM plans WHERE current_system OR rank<=3
    ORDER BY created_at_ms DESC,rank`).all(session.version_ref ?? null, session_ref)
    .map(row => ({ ...row, current_system: row.current_system === 1 }));
}

// History events contain display text only. Resolve selections through the sealed view API.
export const list_session_plans = define_operation("read", z.uuid(), (db, session_ref) => {
  const session = get_plan_session(db, session_ref);
  if (!session) return null;
  const plans = db.prepare(`SELECT v.id view_ref,v.sealed_at created_at_ms,i.kind,i.status,
      i.intent_json->>'$.change.previous_version_ref' previous_version_ref
    ${plan_scope} AND m.ordinal=(SELECT min(ordinal) FROM proposal_view_items WHERE view_id=v.id)
    ORDER BY v.sealed_at DESC,v.rowid DESC`).all(session_ref);
  return { session_ref, ...session, plans };
});

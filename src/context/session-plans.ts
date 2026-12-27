import { z } from "zod";
import { define_operation } from "../store/db-operation.js";
import { can_read_client_session } from "./session-dialogue.js";

// History events contain display text only. Resolve selections through the sealed view API.
export const list_session_plans = define_operation("read", z.uuid(), (db, session_ref) => {
  if (!can_read_client_session(db, session_ref)) return null;
  const session = db.prepare(`SELECT s.system_id system_ref,s.default_version_id version_ref
    FROM trading_sessions s JOIN trading_systems t ON t.id=s.system_id
    WHERE s.id=? AND s.status='active' AND t.status<>'archived'`).get(session_ref);
  if (!session) return null;
  const plans = db.prepare(`SELECT v.id view_ref,v.sealed_at created_at_ms,i.kind,i.status,
      i.intent_json->>'$.change.previous_version_ref' previous_version_ref
    FROM proposal_views v JOIN proposal_view_items m ON m.view_id=v.id
    JOIN proposal_items i ON i.id=m.item_id AND i.session_id=v.session_id
    JOIN inbox_events e ON e.id=v.calculation_basis_json->>'$.input_ref' AND e.source='http'
    WHERE v.session_id=? AND v.sealed_at IS NOT NULL AND i.kind IN ('system_version','arrangement')
      AND v.display_json->>'$.approve.kind'='record_system_confirmation'
      AND m.ordinal=(SELECT min(ordinal) FROM proposal_view_items WHERE view_id=v.id)
    ORDER BY v.sealed_at DESC,v.rowid DESC`).all(session_ref);
  return { session_ref, ...session, plans };
});

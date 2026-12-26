import type { DatabaseSync } from "node:sqlite";
import type { ModelCallRef } from "../contracts/protocols.js";
import { refuse_session_command, type SessionInput } from "../contracts/session.js";
import { has_approval_barrier, type RunClaim } from "../runtime/run_lifecycle.js";
import { unresolved_session_text } from "../runtime/session-queue.js";

export function has_later_user_text(db: DatabaseSync, input: SessionInput) {
  return !!db.prepare(`SELECT 1 FROM inbox_events e WHERE e.scope_id=? AND e.seq>? AND e.kind='user_message'
    AND ${unresolved_session_text} LIMIT 1`).get(input.scope_ref, input.seq);
}

function has_later_structured_order_withdrawal(db: DatabaseSync, input: SessionInput, item_refs: readonly string[]) {
  return !!db.prepare(`SELECT 1 FROM inbox_events e
    JOIN proposal_decisions d ON d.input_id=e.id AND d.session_id=?
    JOIN proposal_decision_items m ON m.decision_id=d.id
    WHERE e.scope_id=? AND e.seq>? AND e.semantic_status='processed'
      AND json_extract(e.processing_json,'$.kind')='session_command'
      AND d.action IN ('reject','defer')
      AND (d.outcome='accepted' OR json_extract(d.result_json,'$.reason')='pending_text')
      AND m.item_id IN (SELECT value FROM json_each(?)) LIMIT 1`)
    .get(input.session_ref, input.scope_ref, input.seq, JSON.stringify(item_refs));
}

export function get_model_order_approval_refusal(db: DatabaseSync, input: SessionInput, item_refs: readonly string[],
  { claim, model_call_ref }: { claim: RunClaim; model_call_ref: ModelCallRef }) {
  if (has_later_user_text(db, input) || has_approval_barrier(db, claim, model_call_ref)
    || has_later_structured_order_withdrawal(db, input, item_refs)) {
    return refuse_session_command("pending_text", "已有后续或未处理的反馈。请读完后从当前展示重新明确选择。");
  }
}

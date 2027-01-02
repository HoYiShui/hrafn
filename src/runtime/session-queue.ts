import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { session_batch_limit } from "../contracts/conversation.js";

const pending_input = z.object({ id: z.uuid(), kind: z.string(), seq: z.int(), run_id: z.uuid().nullable() });

type PendingInput = z.infer<typeof pending_input> & { steering: boolean };

export function is_session_batch_revoked(db: DatabaseSync, run: string, model_call: string) {
  return !!db.prepare(`SELECT 1 FROM agent_runs WHERE id=? AND json_extract(error_json,'$.kind')='access_denied'
    AND json_extract(error_json,'$.model_call_ref')=?`).get(run, model_call);
}

export const failed_session_input_ref = `CASE WHEN json_extract(f.state_json,'$.kind')='session_input_failed'
  THEN json_extract(f.state_json,'$.input_ref') END`;

export const failed_session_input_match = `f.run_id=e.run_id AND ${failed_session_input_ref}=e.id`;

export const failed_session_input = `EXISTS (SELECT 1 FROM checkpoints f WHERE ${failed_session_input_match})`;

// Stop retires the input from model scheduling under the existing Inbox constraints.
// Its text still needs an explicit disposition before it can stop blocking confirmation.
export const unresolved_stopped_text = `(e.processing_json->>'$.kind' IS 'generation_stopped'
  AND json_type(e.processing_json,'$.resolution') IS NULL)`;

export const unresolved_session_text = `(e.semantic_status IN ('pending','needs_clarification') OR ${unresolved_stopped_text})`;

export function list_session_candidates(db: DatabaseSync, scope_ref: string, run_ref: string, previous: string | null,
  bound_inputs_only = false) {
  // While the active input is pending, earlier text that regains access must stay outside this Run.
  // Exclude it before LIMIT so later feedback still fits.
  const next = previous && db.prepare(`SELECT processing_json->>'$.next_reply_ref' id FROM inbox_events
    WHERE id=? AND run_id=? AND processing_json->>'$.kind'='steered'`).get(previous, run_ref)?.id;
  const pending = db.prepare(`SELECT id,kind,seq,run_id FROM inbox_events WHERE scope_id=:scope_ref AND semantic_status='pending'
    AND (run_id=:run_ref OR (:bound_inputs_only=0 AND run_id IS NULL
      AND EXISTS (SELECT 1 FROM study_analyses WHERE event_ref=inbox_events.id) =
        (SELECT research FROM agent_runs WHERE id=:run_ref) AND seq>coalesce((
      SELECT seq FROM inbox_events WHERE id=:previous AND run_id=:run_ref AND semantic_status='pending'
    ),0))) ORDER BY run_id IS NULL, kind='watch', seq LIMIT :batch_limit`)
    .all({ scope_ref, run_ref, previous: next ?? previous, bound_inputs_only: Number(bound_inputs_only), batch_limit: session_batch_limit })
    .map(row => ({ ...pending_input.parse(row), steering: row.id === next }));
  const watch = pending.find(row => row.kind === "watch" && row.id === previous);
  if (watch) return [watch];
  return pending.filter(row => row.kind !== "watch" || row === pending[0]).sort((a, b) => a.seq - b.seq);
}

export function get_session_active(candidates: PendingInput[], previous: string | null, readable: ReadonlySet<string>) {
  return candidates.find(row => row.steering || row.id === previous)
    ?? candidates.find(row => row.kind === "user_message" && readable.has(row.id))
    ?? candidates.find(row => row.kind === "user_message")
    ?? candidates[0];
}

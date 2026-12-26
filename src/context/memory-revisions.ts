import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";

export const same_record_author = `e.scope_id=a.scope_id AND e.source=a.source AND e.principal_json IS a.principal_json
  AND (e.source='http' OR e.payload_json->>'$.target' IS a.payload_json->>'$.target')`;

export function is_owned_memory(db: DatabaseSync, session: string, active: string, record_ref: string, version_ref: string | null) {
  return !!db.prepare(`SELECT 1 FROM context_records r
    JOIN inbox_events e ON e.id=r.content_json->>'$.input_ref'
    JOIN inbox_events a ON a.id=? AND a.kind='user_message' AND a.principal_json->>'$.kind'='user'
    WHERE r.id=? AND r.session_id=? AND r.account_id IS NULL AND r.kind='memory'
      AND r.scope_json->>'$.system_version_ref' IS ? AND r.content_json->>'$.target.kind' IS NOT 'close'
      AND e.kind='user_message' AND e.seq<=a.seq AND ${same_record_author}`)
    .get(active, record_ref, session, version_ref);
}

// A record and a receipt must witness the same canonical mutation in the input's own model batch.
const recorded_memory_revision = `FROM context_records n JOIN context_records p ON p.id=n.supersedes_id
  JOIN tool_calls t ON t.id=n.content_json->>'$.tool_call_ref' AND t.host_call_id=t.id
    AND t.input_id=n.content_json->>'$.input_ref' AND t.tool_name='record_memory'
    AND t.status='succeeded' AND t.canonical_call_id IS NULL AND t.idempotency_key IS NOT NULL
    AND t.result_json->>'$.record_ref'=n.id AND t.result_json->>'$.revision'=n.revision
    AND t.args_json->>'$.target.kind' IN ('replace','close')
    AND t.args_json->>'$.target.kind'=n.content_json->>'$.target.kind'
    AND t.args_json->>'$.target.record_ref'=p.id AND t.args_json->>'$.target.expected_revision'=p.revision
    AND t.args_json->>'$.quote'=n.content_json->>'$.quote'
    AND t.args_json->>'$.content' IS n.content_json->>'$.content'
  JOIN model_calls m ON m.id=t.model_call_id AND m.step_id=t.step_id AND m.status='succeeded'
  JOIN agent_steps step ON step.id=t.step_id
  JOIN inbox_events a ON a.id=t.input_id AND a.run_id=step.run_id AND a.kind='user_message'
  JOIN inbox_events e ON e.id=p.content_json->>'$.input_ref' AND e.kind='user_message' AND e.seq<=a.seq AND ${same_record_author}
  JOIN checkpoints cp ON cp.id=m.input_checkpoint_id AND cp.run_id=step.run_id AND cp.state_json->>'$.active_input_ref'=a.id
  JOIN agent_runs run ON run.id=step.run_id AND run.scope_id=a.scope_id AND t.claim_generation<=run.claim_generation
  JOIN conversation_scopes c ON c.id=a.scope_id AND c.kind='session' AND c.session_id=n.session_id
  WHERE n.kind='memory' AND n.source='agent' AND n.account_id IS NULL AND p.kind='memory' AND p.account_id IS NULL
    AND p.session_id=n.session_id AND n.revision=p.revision+1
    AND p.scope_json->>'$.system_version_ref' IS n.scope_json->>'$.system_version_ref'
    AND NOT (run.error_json->>'$.kind' IS 'access_denied' AND run.error_json->>'$.model_call_ref' IS m.id)`;

export function list_model_memory_successors(db: DatabaseSync, session: string, input_ref: string, model_call_ref: string,
  { historical = false }: { historical?: boolean } = {}) {
  // A finished input can explain what it saw before a later user turn revised a memory.
  // Live admission and receipt replay use only this specific model call's committed effects.
  const rows = db.prepare(`SELECT n.id ${recorded_memory_revision} AND n.session_id=:session AND (
    (a.id=:input AND m.id=:model) OR (:historical=1 AND EXISTS (SELECT 1 FROM inbox_events prior
      WHERE prior.id=:input AND prior.scope_id=a.scope_id AND prior.seq<a.seq
        AND prior.semantic_status IN ('processed','resolved','needs_clarification'))))`)
    .all({ session, input: input_ref, model: model_call_ref, historical: Number(historical) });
  return new Set(rows.map(row => z.uuid().parse(row.id)));
}

export function has_recorded_memory_successor(db: DatabaseSync, record_ref: string, successor_ref: string) {
  return !!db.prepare(`SELECT 1 ${recorded_memory_revision} AND p.id=? AND n.id=?`).get(record_ref, successor_ref);
}

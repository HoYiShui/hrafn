import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { api_principal } from "../adapters/http/protocol.js";
import { append_checkpoint } from "../agent/loop.js";
import type { StepRef } from "../contracts/protocols.js";
import { can_access_analysis_input } from "../research/tasks.js";
import type { RunClaim } from "../runtime/run_lifecycle.js";
import { http_session_input_owner } from "../runtime/session-stop.js";
import { run_transaction } from "../store/db-connection.js";
import { is_database_busy } from "../store/db-protocol.js";
import { is_core_instance_unlocked, type CoreInstance } from "./core-lock.js";

const model_core_dispatch = z.strictObject({
  version: z.literal(1), kind: z.literal("model_core_dispatch"), model_call_ref: z.uuid(),
  instance: z.strictObject({ id: z.uuidv4(), fingerprint: z.string() }),
  lease_owner: z.string(), claim_generation: z.int(), lease_expires_at_ms: z.int(),
});
const principal = JSON.stringify(api_principal);

function get_non_trading_session_ref_for_input(db: DatabaseSync, input: string, scope: string, run: string) {
  // A fresh Session without trading history. Recheck at startup because its state can change during the model wait.
  const session = db.prepare(`SELECT s.id ${http_session_input_owner}
    AND e.id=? AND e.scope_id=? AND e.run_id=? AND e.semantic_status='pending' AND s.default_version_id IS NULL
    AND NOT EXISTS (SELECT 1 FROM system_versions v WHERE v.system_id=s.system_id)
    AND NOT EXISTS (SELECT 1 FROM account_bindings b WHERE b.session_id=s.id)
    AND NOT EXISTS (SELECT 1 FROM proposals p WHERE p.session_id=s.id)`)
    .get(principal, input, scope, run);
  return typeof session?.id === "string" ? session.id : undefined;
}

export function record_model_core_dispatch_if_non_trading(db: DatabaseSync, claim: RunClaim, step: StepRef,
  model_call_ref: string, input_ref: string, instance: CoreInstance, now: number) {
  const { run_ref, scope, lease_owner, claim_generation, lease_expires_at_ms } = claim;
  if (scope.kind !== "session" || !get_non_trading_session_ref_for_input(db, input_ref, scope.scope_ref, run_ref)) return;
  const dispatch: z.infer<typeof model_core_dispatch> = { version: 1, kind: "model_core_dispatch", model_call_ref,
    instance, lease_owner, claim_generation, lease_expires_at_ms };
  append_checkpoint(db, run_ref, step, dispatch, now);
}

// Called during Core startup, with the database-wide Core lock and before accepting Agent requests.
export function release_model_claims_from_stopped_cores(db: DatabaseSync, instance: CoreInstance) {
  const path = db.location();
  if (!path) return;
  try {
    run_transaction(db, "write", 1, undefined, () => {
      const waits = db.prepare(`SELECT r.id run_ref,r.scope_id,r.research,r.lease_owner,r.claim_generation,r.lease_expires_at,
        c.state_json->>'$.active_input_ref' input_ref,d.state_json
        FROM agent_runs r
        JOIN checkpoints d ON d.run_id=r.id AND d.sequence=(SELECT max(sequence) FROM checkpoints WHERE run_id=r.id)
        JOIN agent_steps s ON s.id=d.step_id AND s.run_id=r.id
        JOIN model_calls m ON m.step_id=s.id AND m.id=d.state_json->>'$.model_call_ref'
        JOIN checkpoints c ON c.id=m.input_checkpoint_id AND c.run_id=r.id
        WHERE r.status='running' AND r.error_json IS NULL AND r.lease_expires_at>?
          AND d.schema_version=1 AND d.state_json->>'$.kind'='model_core_dispatch'
          AND s.kind='model' AND s.status='running' AND s.tool_call_refs_json='[]'
          AND m.provider='anthropic' AND m.status='running' AND m.response_json IS NULL
          AND (r.research=0 OR (r.research=1
            AND EXISTS (SELECT 1 FROM study_analyses a WHERE a.event_ref=c.state_json->>'$.active_input_ref'
              AND a.status='generating' AND a.code IS NULL AND a.result_json IS NULL)
            AND json_type(m.request_json,'$.stream')='false'
            AND json_type(m.request_json,'$.tools')='array' AND json_array_length(m.request_json,'$.tools')=0
            AND NOT EXISTS (SELECT 1 FROM checkpoints stream WHERE stream.run_id=r.id AND stream.step_id=s.id
              AND stream.state_json->>'$.kind'='model_stream_dispatch')))
          AND EXISTS (SELECT 1 FROM jobs j WHERE j.run_id=r.id AND j.research=r.research
            AND j.kind='session_driver' AND j.status='running')
          AND NOT EXISTS (SELECT 1 FROM agent_steps prior JOIN tool_calls t ON t.step_id=prior.id
            WHERE prior.run_id=r.id AND t.status IN ('running','response_lost'))`).all(Date.now());
      const release = db.prepare(`UPDATE agent_runs SET status='queued',lease_owner=NULL,lease_expires_at=NULL WHERE id=?`);
      for (const wait of waits) {
        const marker = model_core_dispatch.safeParse(JSON.parse(String(wait.state_json)));
        if (!marker.success) continue;
        const old = marker.data;
        if (old.instance.id === instance.id || old.lease_owner !== wait.lease_owner
          || old.claim_generation !== wait.claim_generation || old.lease_expires_at_ms !== wait.lease_expires_at
          || typeof wait.input_ref !== "string" || typeof wait.scope_id !== "string" || typeof wait.run_ref !== "string") continue;
        const session_ref = get_non_trading_session_ref_for_input(db, wait.input_ref, wait.scope_id, wait.run_ref);
        // The research branch requires an analysis row and its current source authorization in this Session.
        if (!session_ref || (wait.research === 1 && !can_access_analysis_input(db, wait.input_ref, session_ref, true))
          || !is_core_instance_unlocked(path, old.instance)) continue;
        // The write lock keeps the checked claim and step stable until release. The next claim bumps generation.
        release.run(wait.run_ref);
      }
    });
  } catch (error) {
    if (!is_database_busy(error)) throw error;
    // The ordinary lease expiry still applies if we cannot acquire the write transaction.
  }
}

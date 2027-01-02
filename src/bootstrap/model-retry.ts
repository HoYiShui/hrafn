import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { append_checkpoint } from "../agent/loop.js";
import type { RunRef, StepRef } from "../contracts/protocols.js";
import { verify_run_claim, type RunClaim } from "../runtime/run_lifecycle.js";

const count = z.int().nonnegative();
const retry_checkpoint = z.object({
  version: z.literal(1), kind: z.literal("model_retry"), model_call_ref: z.string(),
  layer: z.enum(["request", "empty_stream", "turn"]), attempt: count,
  consecutive_failures: count, total_failures: count, empty_streams: count,
  retry_at_ms: count.nullable(),
});

type RetryCheckpoint = z.infer<typeof retry_checkpoint>;

// A retry authorizes one more dispatch, including after a change of claimant.
export function get_model_retry(db: DatabaseSync, run: RunRef, step: StepRef) {
  const row = db.prepare(`SELECT state_json FROM checkpoints WHERE run_id=? AND step_id=?
    AND state_json->>'$.kind' IN ('model_retry','model_retry_dispatch')
    AND sequence>coalesce((SELECT max(sequence) FROM checkpoints WHERE run_id=? AND state_json->>'$.kind'='turn_recovered'),0)
    ORDER BY sequence DESC LIMIT 1`).get(run, step, run);
  if (!row) return;
  const state = JSON.parse(String(row.state_json));
  if (state.kind === "model_retry") return retry_checkpoint.parse(state);
}

export function has_pending_model_retry(db: DatabaseSync, run: RunRef, step: StepRef): boolean {
  return get_model_retry(db, run, step)?.retry_at_ms != null;
}

function has_tool_progress(db: DatabaseSync, run: RunRef, sequence: number) {
  // record_step_completion commits the whole batch and its tool_result together.
  return !!db.prepare(`SELECT 1 FROM checkpoints c JOIN agent_steps s ON s.id=c.step_id AND s.run_id=c.run_id
    JOIN model_calls m ON m.step_id=s.id AND m.id=c.state_json->>'$.model_call_ref'
    WHERE c.run_id=? AND c.sequence>? AND c.state_json->>'$.kind'='tool_result'
      AND s.status='succeeded' AND m.status='succeeded' AND json_array_length(s.tool_call_refs_json)>0
      AND json_array_length(c.state_json,'$.completed_tool_result')=json_array_length(s.tool_call_refs_json)
      AND EXISTS (SELECT 1 FROM json_each(c.state_json,'$.completed_tool_result') r
        JOIN tool_calls t ON t.id=r.value->>'$.tool_call_ref' AND t.step_id=s.id AND t.model_call_id=m.id
        JOIN json_each(m.response_json,'$.content') b ON b.value->>'$.id'=r.value->>'$.tool_use_id'
        WHERE b.value->>'$.type'='tool_use' AND r.value->>'$.status' IN ('succeeded','failed')
          AND t.status IN ('succeeded','failed'))`)
    .get(run, sequence);
}

export function get_turn_retry_delay_ms(consecutive_failures: number, retry_after_ms = 0) {
  const backoff = 1000 * 2 ** Math.max(0, consecutive_failures - 1);
  return Math.min(30_000, Math.max(backoff, Math.ceil(retry_after_ms)));
}

// Called under the same write transaction as the pending model call check.
export function record_model_retry(db: DatabaseSync, claim: RunClaim, step: StepRef, model_call_ref: string,
  retry: "empty_stream" | "transient", retry_after_ms = 0) {
  const now = verify_run_claim(db, claim);
  const { run_ref } = claim;
  const row = db.prepare(`SELECT state_json,sequence FROM checkpoints WHERE run_id=?
    AND state_json->>'$.kind'='model_retry'
    AND sequence>coalesce((SELECT max(sequence) FROM checkpoints WHERE run_id=? AND state_json->>'$.kind'='turn_recovered'),0)
    ORDER BY sequence DESC LIMIT 1`).get(run_ref, run_ref);
  const previous = row && retry_checkpoint.parse(JSON.parse(String(row.state_json)));
  if (previous?.retry_at_ms === null) return previous;
  const state: RetryCheckpoint = {
    version: 1, kind: "model_retry", model_call_ref, layer: "request", attempt: 1,
    consecutive_failures: previous?.consecutive_failures ?? 0, total_failures: previous?.total_failures ?? 0,
    empty_streams: previous?.empty_streams ?? 0, retry_at_ms: null,
  };
  if (row && has_tool_progress(db, run_ref, Number(row.sequence))) state.consecutive_failures = 0;
  if (retry === "empty_stream") {
    state.layer = "empty_stream";
    state.attempt = ++state.empty_streams;
    if (state.empty_streams < 3) state.retry_at_ms = now + 500;
  } else {
    if (previous?.model_call_ref === model_call_ref && previous.layer === "request") state.attempt += previous.attempt;
    if (state.attempt <= 2) {
      state.retry_at_ms = now + Math.min(60_000, Math.max(0, Math.ceil(retry_after_ms)));
    } else {
      state.layer = "turn";
      state.attempt = ++state.consecutive_failures;
      state.total_failures++;
      if (state.consecutive_failures < 6 && state.total_failures < 24) {
        state.retry_at_ms = now + get_turn_retry_delay_ms(state.consecutive_failures, retry_after_ms);
      }
    }
  }
  append_checkpoint(db, run_ref, step, state, now);
  return state;
}

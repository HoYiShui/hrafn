import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { append_checkpoint, get_latest_model } from "../agent/loop.js";
import type { RunRef, StepRef } from "../contracts/protocols.js";

export function is_session_steered(db: DatabaseSync, event_ref: string | null) {
  return !!db.prepare(`SELECT 1 FROM inbox_events WHERE id=? AND semantic_status='processed'
    AND processing_json->>'$.kind'='steered'`).get(event_ref);
}

export function is_tool_skipped(db: DatabaseSync, step_ref: string, tool_call_ref: string) {
  return !!db.prepare(`SELECT 1 FROM checkpoints WHERE step_id=? AND state_json->>'$.kind'='tool_skipped'
    AND state_json->>'$.tool_call_ref'=?`).get(step_ref, tool_call_ref);
}

const mapping = z.object({ tool_use_id: z.string(), tool_call_ref: z.uuid(), tool_name: z.string() });

// Both acceptance and model completion run under the writer lock. Whichever arrives
// second sees the complete mapping and the exact set of already registered calls.
export function record_skipped_tools_if_steered(db: DatabaseSync, run: RunRef, step: StepRef, model_call_ref: string, now: number) {
  const row = db.prepare(`SELECT e.id, s.tool_call_refs_json FROM agent_steps s JOIN model_calls m ON m.step_id=s.id
    JOIN checkpoints c ON c.id=m.input_checkpoint_id AND c.run_id=s.run_id
    JOIN inbox_events e ON e.id=c.state_json->>'$.active_input_ref' AND e.run_id=s.run_id
    WHERE s.run_id=? AND s.id=? AND m.id=? AND e.processing_json->>'$.kind'='steered'
      AND e.processing_json->>'$.model_call_ref'=m.id`).get(run, step, model_call_ref);
  if (!row) return false;
  const event_ref = z.uuid().parse(row.id);
  const registered = db.prepare(`SELECT 1 FROM tool_calls WHERE id=? AND step_id=? AND model_call_id=? AND input_id=?`);
  for (const tool of mapping.array().parse(JSON.parse(z.string().parse(row.tool_call_refs_json)))) {
    if (registered.get(tool.tool_call_ref, step, model_call_ref, event_ref) || is_tool_skipped(db, step, tool.tool_call_ref)) continue;
    append_checkpoint(db, run, step, { version: 1, kind: "tool_skipped", status: "skipped", event_ref,
      reply_ref: event_ref, model_call_ref, ...tool }, now);
  }
  return true;
}

export function steer_session_input(db: DatabaseSync, run: RunRef, event_ref: string, next_reply_ref: string, now: number) {
  const current = get_latest_model(db, run);
  if (!current || JSON.parse(current.state_json).active_input_ref !== event_ref) throw new Error("Session input changed");
  const { step_ref, model_call_ref } = current;
  const state = { kind: "steered", next_reply_ref, model_call_ref };
  append_checkpoint(db, run, step_ref, { version: 1, ...state, event_ref, reply_ref: event_ref }, now);
  db.prepare(`UPDATE inbox_events SET semantic_status='processed',processed_at=max(received_at,?),processing_json=?
    WHERE id=? AND run_id=? AND semantic_status='pending'`)
    .run(now, JSON.stringify({ ...state, outcome: { kind: "no_reply" } }), event_ref, run);
  bind_steering_input_if_running(db, run, event_ref, now);
  record_skipped_tools_if_steered(db, run, step_ref, model_call_ref, now);
}

// The Inbox trigger permits incorporation only while running. On reclaim Core
// repeats this binding before Agent can finalize an otherwise empty Run.
export function bind_steering_input_if_running(db: DatabaseSync, run: RunRef, event_ref: string, now: number) {
  db.prepare(`UPDATE inbox_events AS next SET run_id=old.run_id,incorporated_at=?,incorporated_checkpoint_id=c.id
    FROM inbox_events old JOIN agent_runs r ON r.id=old.run_id AND r.status='running'
    JOIN checkpoints c ON c.run_id=r.id AND c.state_json->>'$.kind'='steered' AND c.state_json->>'$.event_ref'=old.id
    WHERE old.id=? AND old.run_id=? AND old.processing_json->>'$.kind'='steered'
      AND next.id=old.processing_json->>'$.next_reply_ref' AND next.id=c.state_json->>'$.next_reply_ref'
      AND next.scope_id=old.scope_id AND next.payload_json->>'$.steer_event_ref'=old.id
      AND next.run_id IS NULL AND next.semantic_status='pending'`).run(now, event_ref, run);
}

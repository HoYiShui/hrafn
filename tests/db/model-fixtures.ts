import { DatabaseSync } from "node:sqlite";

/** Storage fixture only: a saved synthetic model response, never a tool handler. */
export function create_model_for_tests(db: DatabaseSync, run: string, active: string | null,
  id = `model-${run}`, visible?: readonly string[]): void {
  const sequence = Number(db.prepare("SELECT coalesce(max(sequence),0)+1 AS n FROM checkpoints WHERE run_id=?").get(run)?.n);
  const refs = visible ?? db.prepare("SELECT id FROM inbox_events WHERE run_id=? ORDER BY seq").all(run).map(row => String(row.id));
  db.prepare(`INSERT INTO checkpoints (id,run_id,step_id,sequence,schema_version,state_json,created_at)
    VALUES (?,?,?,?,1,?,0)`).run(`input-${id}`, run, `step-${run}`, sequence,
      JSON.stringify({ version: 1, kind: "run_input", visible_input_refs: refs, active_input_ref: active }));
  db.prepare(`INSERT INTO model_calls
    (id,step_id,input_checkpoint_id,provider,model,request_json,response_json,status,schema_version,created_at,finished_at)
    VALUES (?,?,?,'fixture','fixture','{}','{}','succeeded',1,0,0)`)
    .run(id, `step-${run}`, `input-${id}`);
}

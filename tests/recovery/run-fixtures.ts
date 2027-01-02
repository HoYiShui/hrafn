import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { RunStepper, ToolBatch } from "../../src/agent/loop.js";
import { verify_run_claim, type RunClaim } from "../../src/runtime/run_lifecycle.js";
import type { Database } from "../../src/store/db.js";

export const model = { provider: "offline", model: "replay", request_json: '{"context":"synthetic"}' };
export const reply = {
  response_json: '{"tools":["complete"]}',
  tools: [{ tool_use_id: "complete", tool_name: "record_input_processing", args_json: '{"kind":"done"}' }],
};

export function create_session_for_tests(sql: DatabaseSync, scope: string) {
  sql.prepare("INSERT INTO trading_systems VALUES (?, 'Synthetic', 'draft', 0, 0)").run(`system-${scope}`);
  sql.prepare(`INSERT INTO trading_sessions (id,system_id,status,route_json,schema_version,created_at)
    VALUES (?,?,'active','{}',1,0)`).run(`session-${scope}`, `system-${scope}`);
  sql.prepare("INSERT INTO conversation_scopes VALUES (?,'session',?,0)").run(scope, `session-${scope}`);
}

export function commit_tool_for_tests(sql: DatabaseSync, claim: RunClaim, batch: ToolBatch, index: number) {
  const call = batch.tools[index];
  assert.ok(call);
  assert.equal(call.status, "unregistered");
  const active = batch.input.active_input_ref;
  sql.exec("BEGIN IMMEDIATE");
  try {
    const now = verify_run_claim(sql, claim);
    sql.prepare(`INSERT INTO tool_calls (id,step_id,model_call_id,input_id,host_call_id,tool_name,
      args_digest,args_json,status,result_json,claim_generation,schema_version,created_at,finished_at)
      VALUES (?,?,?,?,?,?,?,?,'succeeded','{"saved":true}',?,1,?,?)`)
      .run(call.tool_call_ref, batch.step_ref, batch.model_call_ref, active, call.host_call_id, call.tool_name,
        createHash("sha256").update(call.args_json).digest("hex"), call.args_json, claim.claim_generation, now, now);
    if (call.tool_name === "record_input_processing" && JSON.parse(call.args_json).kind === "blocking_clarification") {
      sql.prepare(`INSERT INTO outbox_messages
        (id,scope_id,dedupe_key,target_snapshot_json,content_json,schema_version,status,next_attempt_at,created_at)
        VALUES ('question',?,'question','{}','{"text":"Clarify?"}',1,'queued',?,?)`).run(claim.scope.scope_ref, now, now);
      assert.equal(sql.prepare(`UPDATE inbox_events SET semantic_status='needs_clarification',needs_clarification=1,
        clarification_json=?,clarification_message_id='question' WHERE id=? AND run_id=? AND semantic_status='pending'`)
        .run(call.args_json, active, claim.run_ref).changes, 1);
    } else if (call.tool_name === "record_general_input_processing" || call.tool_name === "record_input_processing") {
      assert.equal(sql.prepare(`UPDATE inbox_events SET semantic_status='processed',processed_at=?,processing_json=?
        WHERE id=? AND run_id=? AND semantic_status='pending'`).run(now, JSON.stringify({
          kind: "no_reply", reason: "no_action_required", explanation: "Synthetic replay", tool_call_ref: call.tool_call_ref,
        }), active, claim.run_ref).changes, 1);
    }
    sql.exec("COMMIT");
  } catch (error) {
    sql.exec("ROLLBACK");
    throw error;
  }
}

export async function complete_input_for_tests(db: Database, sql: DatabaseSync, claim: RunClaim) {
  const stepper = create_stepper_for_tests(sql);
  const step = await db.execute("prepare_run_step", { claim, model });
  assert.equal(step.kind, "model");
  const response = await stepper.request_model(claim, step);
  assert.ok(response && !("kind" in response));
  const binding = { claim, model_call_ref: step.model_call_ref };
  const batch = await db.execute("record_model_reply", { ...binding, reply: response });
  assert.ok(batch);
  await stepper.resume_tools(claim, batch);
  assert.equal(await db.execute("record_step_completion", binding), "completed");
}

export function create_stepper_for_tests(sql: DatabaseSync): RunStepper {
  return {
    model,
    async request_model(claim) {
      if (claim.scope.kind === "session") return reply;
      return { ...reply, tools: reply.tools.map(tool => ({ ...tool, tool_name: "record_general_input_processing" })) };
    },
    async resume_model() { assert.fail("Unexpected replay of a model request"); },
    async resume_tools(claim, batch) {
      for (const [index, tool] of batch.tools.entries()) {
        if (tool.status === "unregistered") commit_tool_for_tests(sql, claim, batch, index);
      }
    },
  };
}

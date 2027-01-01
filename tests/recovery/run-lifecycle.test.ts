import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { advance_run, type RunStep, type RunStepper, type ToolBatch } from "../../src/agent/loop.js";
import { general_access } from "../../src/contracts/general.js";
import type { ToolStatus } from "../../src/contracts/protocols.js";
import { record_inbound_event } from "../../src/runtime/ingress.js";
import { has_approval_barrier } from "../../src/runtime/run_lifecycle.js";
import { open_database } from "../../src/store/db.js";
import { event, general } from "./ingress-fixtures.js";
import {
  commit_tool_for_tests, complete_input_for_tests, create_session_for_tests, create_stepper_for_tests, model, reply,
} from "./run-fixtures.js";

const worker = { scope_ref: general.scope_ref, lease_owner: "worker", lease_ms: 30_000 };

async function open_run_for_tests(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "hrafn-run-"));
  const path = join(dir, "state.sqlite");
  const db = await open_database(path);
  const peer = await open_database(path);
  const sql = new DatabaseSync(path);
  t.after(async () => {
    if (sql.isOpen) sql.close();
    await Promise.all([db.close(), peer.close()]);
    rmSync(dir, { recursive: true, force: true });
  });
  sql.exec(`PRAGMA foreign_keys = ON; PRAGMA recursive_triggers = ON;
    INSERT INTO conversation_scopes VALUES ('general', 'general', NULL, 0);`);
  assert.equal((await record_inbound_event(db, general, event)).kind, "accepted");
  return { db, peer, sql, path };
}

test("an unfinished model and its entire tool batch pin the original input until the result checkpoint", async (t) => {
  const { db, sql, peer } = await open_run_for_tests(t);
  const claim = await db.execute("claim_scope_work", worker);
  assert.ok(claim);
  const request = { claim, model };
  const first = await db.execute("prepare_run_step", request);
  assert.equal(first.kind, "model");
  const active = first.input.active_input_ref;
  assert.ok(active);
  assert.deepEqual(first.input.visible_input_refs, [active]);
  assert.equal(await db.execute("finalize_run_if_idle", claim), "unfinished");
  const next = await record_inbound_event(peer, general, { ...event, source_event_id: "later" });
  assert.equal(next.kind, "accepted");
  assert.deepEqual(await peer.execute("prepare_run_step", { claim, model: { ...model, model: "other" } }),
    { ...first, kind: "resume_model" });
  const binding = { claim, model_call_ref: first.model_call_ref };
  await assert.rejects(db.execute("record_step_completion", binding), /Missing saved model reply/);
  const batch = await db.execute("record_model_reply", { ...binding, reply: {
    response_json: '{"tools":["one","two"]}', tools: [
      { tool_use_id: "one", tool_name: "record_general_input_processing", args_json: "{}" },
      { tool_use_id: "two", tool_name: "get_health_status", args_json: "{}" },
    ],
  } });
  assert.ok(batch);
  await assert.rejects(db.execute("record_model_reply", { ...binding, reply }), /Model request is not open/);
  await assert.rejects(db.execute("record_model_failure", { ...binding, status: "failed" }), /Model request is not open/);
  assert.notEqual(batch.tools[0]?.tool_call_ref, batch.tools[1]?.tool_call_ref);
  commit_tool_for_tests(sql, claim, batch, 0);
  assert.equal(await db.execute("record_step_completion", binding), "unfinished");
  assert.equal(await db.execute("finalize_run_if_idle", claim), "unfinished");
  const resumed = await peer.execute("prepare_run_step", request);
  assert.equal(resumed.kind, "tools");
  assert.deepEqual(resumed.input, first.input);
  assert.deepEqual(resumed.tools.map(tool => tool.status), ["succeeded", "unregistered"]);
  assert.deepEqual(resumed.tools.map(tool => tool.tool_call_ref), batch.tools.map(tool => tool.tool_call_ref));
  assert.equal(sql.prepare("SELECT run_id FROM inbox_events WHERE seq=2").get()?.run_id, null);
  commit_tool_for_tests(sql, claim, resumed, 1);
  assert.equal(await db.execute("finalize_run_if_idle", claim), "unfinished");
  assert.equal((await db.execute("prepare_run_step", request)).kind, "tools");
  assert.equal(await db.execute("record_step_completion", binding), "completed");
  assert.equal(await db.execute("record_step_completion", binding), "completed");
  assert.equal(await db.execute("finalize_run_if_idle", claim), "continue");
  const later = await db.execute("prepare_run_step", request);
  assert.equal(later.kind, "model");
  assert.equal(later.input.active_input_ref, next.event_ref);
  assert.deepEqual(sql.prepare(`SELECT json_extract(state_json,'$.kind') AS kind FROM checkpoints
    ORDER BY sequence`).all().map(row => row.kind), ["run_input", "model_result", "tool_result", "run_input"]);
  assert.deepEqual(sql.prepare("SELECT DISTINCT input_id FROM tool_calls").all().map(row => row.input_id), [active]);
  await assert.rejects(db.execute("record_model_reply", { ...binding, reply }));
});

test("async preparation releases the writer and discards instructions when visible inputs change", async t => {
  const { db, peer, sql } = await open_run_for_tests(t);
  const claim = await db.execute("claim_scope_work", worker);
  assert.ok(claim);
  const stepper = create_stepper_for_tests(sql);
  assert.equal(await advance_run(db, claim, { ...stepper,
    async prepare_step(_, input) {
      assert.deepEqual(input.visible_input_refs, [input.active_input_ref]);
      const next = await record_inbound_event(peer, general, { ...event, source_event_id: "during-preparation" });
      assert.equal(next.kind, "accepted");
      return "stale";
    },
    async request_model() { assert.fail("Dispatched stale input"); },
  }), "continue");
  assert.equal(sql.prepare("SELECT count(*) n FROM inbox_events WHERE run_id IS NULL").get()?.n, 2);
  assert.equal(sql.prepare("SELECT count(*) n FROM checkpoints").get()?.n, 0);
  assert.equal(sql.prepare("SELECT count(*) n FROM model_calls").get()?.n, 0);
  const refs = sql.prepare("SELECT id FROM inbox_events ORDER BY seq").all().map(row => row.id);
  assert.equal(await advance_run(peer, claim, { ...stepper,
    prepare_step(_, input) {
      assert.deepEqual(input.visible_input_refs, refs);
      return "fresh";
    },
    async request_model() { return null; },
  }), "unfinished");
  assert.equal(sql.prepare("SELECT request_json->>'$.system' instruction FROM model_calls").get()?.instruction, "fresh");
});

test("losing the claim during preparation reports the commit error and leaves the input available", async t => {
  const { db, peer, sql } = await open_run_for_tests(t);
  const claim = await db.execute("claim_scope_work", worker);
  assert.ok(claim);
  const errors: unknown[] = [];
  const stepper = create_stepper_for_tests(sql);
  await assert.rejects(advance_run(db, claim, { ...stepper,
    async prepare_step() {
      assert.equal(await peer.execute("release_agent_run_claims", { lease_owner: worker.lease_owner }), 1);
      return "expired";
    },
    on_error(owner, error) {
      assert.deepEqual(owner, claim);
      errors.push(error);
    },
  }), error => {
    assert.match(String(error), /claim/);
    assert.equal(errors.length, 1);
    assert.equal(errors[0], error);
    return true;
  });
  assert.equal(sql.prepare("SELECT run_id FROM inbox_events").get()?.run_id, null);
  assert.equal(sql.prepare("SELECT count(*) n FROM model_calls").get()?.n, 0);
  const next = await peer.execute("claim_scope_work", { ...worker, lease_owner: "next" });
  assert.ok(next);
  assert.equal(await advance_run(peer, next, stepper), "succeeded");
});

test("fresh General access can revoke dispatch after preparation", async t => {
  const { db, sql } = await open_run_for_tests(t);
  const claim = await db.execute("claim_scope_work", worker);
  assert.ok(claim);
  const access = general_access.parse({ schema_version: 1, kind: "general_access", scope: claim.scope,
    run_ref: claim.run_ref, claim_generation: claim.claim_generation, allowed: true, receipts: [],
    input_ref: sql.prepare("SELECT id FROM inbox_events").get()?.id });
  const plan = { provider: "anthropic" as const, model: "fixture", access };
  const stepper = create_stepper_for_tests(sql);
  let allowed = true;
  const terminal: string[] = [];
  assert.equal(await advance_run(db, claim, { ...stepper, model: plan,
    on_finish(owner, status) {
      assert.equal(sql.prepare("SELECT status FROM agent_runs WHERE id=?").get(owner.run_ref)?.status, status);
      terminal.push(status);
    },
    async prepare_step(_, input) {
      assert.equal(input.active_input_ref, access.input_ref);
      allowed = false;
      return "prepared";
    },
    async reauthorize() { return { ...stepper, model: { ...plan, access: { ...access, allowed } } }; },
  }), "unfinished");
  assert.equal(sql.prepare("SELECT count(*) n FROM model_calls").get()?.n, 0);
  assert.equal(sql.prepare("SELECT error_json->>'$.kind' reason FROM agent_runs WHERE status='failed'").get()?.reason, "access_denied");
  assert.deepEqual(terminal, ["failed"]);
});

test("retry resumes the saved model request without repeating preparation", async t => {
  const { db, peer, sql } = await open_run_for_tests(t);
  const claim = await db.execute("claim_scope_work", worker);
  assert.ok(claim);
  const stepper = create_stepper_for_tests(sql);
  const retry_at_ms = Date.now() + 1000;
  const events: string[] = [];
  const hooks: RunStepper = { ...stepper,
    prepare_step() {
      events.push("prepare");
      return "preserve this instruction";
    },
    async request_model() { return { kind: "retry", retry_at_ms }; },
    on_retry(owner, step, at) {
      assert.deepEqual(owner, claim);
      assert.equal(at, retry_at_ms);
      assert.equal(sql.prepare("SELECT status FROM model_calls WHERE id=?").get(step.model_call_ref)?.status, "running");
      events.push("retry");
    },
    async wait_for_retry(at) {
      assert.equal(at, retry_at_ms);
      events.push("wait");
    },
    on_step_finish() { events.push("step"); },
    on_finish() { events.push("finish"); },
  };
  assert.equal(await advance_run(db, claim, hooks), "continue");
  assert.deepEqual(events, ["prepare", "retry", "wait"]);
  const saved = sql.prepare("SELECT id,request_json FROM model_calls").get();
  assert.ok(saved);
  assert.equal(JSON.parse(String(saved.request_json)).system, "preserve this instruction");
  assert.equal(await advance_run(peer, claim, { ...hooks, model: { ...model, request_json: "{}" },
    async resume_model(owner, step) {
      assert.equal(step.model_call_ref, saved.id);
      assert.equal(step.model.request_json, saved.request_json);
      return stepper.request_model(owner, step);
    },
  }), "succeeded");
  assert.deepEqual(events, ["prepare", "retry", "wait", "step", "finish"]);
  assert.equal(sql.prepare("SELECT count(*) n FROM model_calls").get()?.n, 1);
});

test("deferred tools resume the saved result and StopWhen leaves a completed step for finalization", async t => {
  const { db, peer, sql } = await open_run_for_tests(t);
  const claim = await db.execute("claim_scope_work", worker);
  assert.ok(claim);
  const stepper = create_stepper_for_tests(sql);
  const events: string[] = [];
  const hooks: RunStepper = { ...stepper,
    prepare_step() { assert.fail("Unexpected preparation during recovery"); },
    async request_model() { assert.fail("Unexpected model dispatch during recovery"); },
    on_step_finish(_, step) {
      assert.equal(sql.prepare("SELECT status FROM agent_steps WHERE id=?").get(step.step_ref)?.status, "succeeded");
      assert.equal(sql.prepare("SELECT state_json->>'$.kind' kind FROM checkpoints ORDER BY sequence DESC LIMIT 1").get()?.kind,
        "tool_result");
      events.push("step");
    },
    async stop_when() {
      events.push("stop");
      return true;
    },
    on_finish(owner, outcome) {
      assert.equal(outcome, "succeeded");
      assert.equal(sql.prepare("SELECT status FROM agent_runs WHERE id=?").get(owner.run_ref)?.status, outcome);
      events.push("finish");
    },
  };
  let deferred: ToolBatch | undefined;
  assert.equal(await advance_run(db, claim, { ...hooks, ...stepper,
    prepare_step() { return "initial"; },
    async defer_tool_calls(_, batch) {
      deferred = batch;
      return true;
    },
  }), "continue");
  assert.ok(deferred);
  assert.deepEqual(events, []);
  assert.equal(sql.prepare("SELECT status FROM model_calls WHERE id=?").get(deferred.model_call_ref)?.status, "succeeded");
  assert.equal(sql.prepare("SELECT count(*) n FROM tool_calls").get()?.n, 0);
  assert.equal(sql.prepare("SELECT semantic_status FROM inbox_events").get()?.semantic_status, "pending");
  assert.equal(await advance_run(peer, claim, { ...hooks,
    defer_tool_calls(_, batch) {
      assert.deepEqual(batch, deferred);
      return false;
    },
  }), "unfinished");
  assert.deepEqual(events, ["step", "stop"]);
  assert.equal(sql.prepare("SELECT id FROM tool_calls WHERE status='succeeded'").get()?.id, deferred.tools[0]!.tool_call_ref);
  assert.equal(sql.prepare("SELECT semantic_status FROM inbox_events").get()?.semantic_status, "processed");
  assert.equal(sql.prepare("SELECT status FROM agent_runs").get()?.status, "running");
  assert.equal(await advance_run(db, claim, hooks), "succeeded");
  assert.deepEqual(events, ["step", "stop", "finish"]);
  assert.equal(sql.prepare("SELECT count(*) n FROM tool_calls").get()?.n, 1);
});

test("an offline model step blocks after failure and resumes a lost response", async t => {
  const { db, sql } = await open_run_for_tests(t);
  const claim = await db.execute("claim_scope_work", worker);
  assert.ok(claim);
  const step = await db.execute("prepare_run_step", { claim, model });
  assert.equal(step.kind, "model");
  sql.prepare("UPDATE model_calls SET status='failed',finished_at=created_at WHERE id=?").run(step.model_call_ref);
  assert.deepEqual(await db.execute("prepare_run_step", { claim, model }), { kind: "blocked" });
  sql.prepare("UPDATE model_calls SET status='response_lost' WHERE id=?").run(step.model_call_ref);
  assert.deepEqual(await db.execute("prepare_run_step", { claim, model }), { ...step, kind: "resume_model" });
});

test("model dispatch rolls back the whole input boundary and never completes input by itself", async (t) => {
  const { db, sql } = await open_run_for_tests(t);
  const claim = await db.execute("claim_scope_work", worker);
  assert.ok(claim);
  sql.exec(`CREATE TRIGGER require_boundary_for_tests BEFORE UPDATE OF run_id ON inbox_events
    WHEN NOT EXISTS (SELECT 1 FROM checkpoints c JOIN agent_steps s ON s.id=c.step_id
      WHERE s.kind='input_boundary' AND c.id=NEW.incorporated_checkpoint_id
        AND json_extract(c.state_json,'$.kind')='run_input') BEGIN SELECT RAISE(ABORT,'missing boundary'); END;
    CREATE TRIGGER reject_model_for_tests BEFORE INSERT ON model_calls BEGIN SELECT RAISE(ABORT,'stop dispatch'); END;`);
  await assert.rejects(db.execute("prepare_run_step", { claim, model }), /stop dispatch/);
  for (const table of ["agent_steps", "checkpoints", "model_calls"]) {
    assert.equal(sql.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n, 0);
  }
  assert.equal(sql.prepare("SELECT run_id FROM inbox_events").get()?.run_id, null);
  sql.exec("DROP TRIGGER reject_model_for_tests");
  const stepper = create_stepper_for_tests(sql);
  assert.equal(await advance_run(db, claim, { ...stepper, async request_model() { return null; } }), "unfinished");
  assert.equal(await advance_run(db, claim, { ...stepper,
    async resume_model() { return { response_json: "{}", tools: [] }; },
  }), "continue");
  assert.equal(sql.prepare("SELECT semantic_status FROM inbox_events").get()?.semantic_status, "pending");
  assert.equal(sql.prepare("SELECT count(*) AS n FROM model_calls").get()?.n, 1);
  assert.equal(await advance_run(db, claim, stepper), "succeeded");
});

test("bounded input keeps the original incorporation and blocks approval on unread feedback", async (t) => {
  const { db, sql } = await open_run_for_tests(t);
  const session = { ...general, scope_ref: "bounded" };
  create_session_for_tests(sql, session.scope_ref);
  const refs = [];
  for (const text of ["first", "approve", "cancel"]) {
    const receipt = await record_inbound_event(db, session, {
      ...event, source_event_id: `bounded-${text}`, payload_json: JSON.stringify({ text }),
    });
    assert.equal(receipt.kind, "accepted");
    refs.push(receipt.event_ref);
  }
  const claim = await db.execute("claim_scope_work", { ...worker, scope_ref: session.scope_ref });
  assert.ok(claim);
  const stepper = create_stepper_for_tests(sql);
  const snapshots = [];
  for (let index = 0; index < 3; index++) {
    const step: RunStep = await db.execute("prepare_run_step", { claim, model, batch_size: 2 });
    assert.equal(step.kind, "model");
    assert.deepEqual(step.input.visible_input_refs, refs.slice(index, index + 2));
    assert.equal(step.input.active_input_ref, refs[index]);
    snapshots.push(step.input_checkpoint_ref);
    const batch: ToolBatch | null = await db.execute("record_model_reply", { claim, model_call_ref: step.model_call_ref, reply });
    assert.ok(batch);
    assert.equal(has_approval_barrier(sql, claim, step.model_call_ref), index === 0);
    await stepper.resume_tools(claim, batch);
    assert.equal(await db.execute("record_step_completion", { claim, model_call_ref: batch.model_call_ref }), "completed");
    assert.equal(await db.execute("finalize_run_if_idle", claim), index < 2 ? "continue" : "succeeded");
  }
  assert.deepEqual(sql.prepare(`SELECT incorporated_checkpoint_id FROM inbox_events WHERE scope_id='bounded'
    ORDER BY seq`).all().map(row => row.incorporated_checkpoint_id), [snapshots[0], snapshots[0], snapshots[1]]);
  assert.deepEqual(await db.execute("scan_ready_scopes", undefined), [general.scope_ref]);
});

test("a saved clarification and pending proposal survive completion and still block a later approval", async (t) => {
  const { db, sql } = await open_run_for_tests(t);
  const session = { ...general, scope_ref: "clarify" };
  create_session_for_tests(sql, session.scope_ref);
  sql.exec("INSERT INTO proposals VALUES ('original','session-clarify','presented',0)");
  const options = { ...worker, scope_ref: session.scope_ref };
  const initial = await record_inbound_event(db, session, { ...event, source_event_id: "clarify" });
  assert.equal(initial.kind, "accepted");
  const original = await db.execute("claim_scope_work", options);
  assert.ok(original);
  const stepper = create_stepper_for_tests(sql);
  assert.equal(await advance_run(db, original, { ...stepper,
    async request_model() {
      return { ...reply, tools: reply.tools.map(tool => ({ ...tool,
        args_json: '{"kind":"blocking_clarification","targets":["original"]}',
      })) };
    },
  }), "succeeded");
  assert.equal(await db.execute("claim_scope_work", options), null);
  const next = await record_inbound_event(db, session, { ...event, source_event_id: "confirm", kind: "user_callback" });
  assert.equal(next.kind, "accepted");
  const claim = await db.execute("claim_scope_work", options);
  assert.ok(claim);
  assert.notEqual(claim.run_ref, original.run_ref);
  const step = await db.execute("prepare_run_step", { claim, model });
  assert.equal(step.kind, "model");
  assert.equal(step.input.active_input_ref, next.event_ref);
  const batch = await db.execute("record_model_reply", { claim, model_call_ref: step.model_call_ref, reply });
  assert.ok(batch);
  assert.equal(has_approval_barrier(sql, claim, step.model_call_ref), true);
  assert.equal(await advance_run(db, claim, stepper), "succeeded");
  assert.equal(sql.prepare("SELECT status FROM proposals").get()?.status, "presented");
  assert.equal(sql.prepare("SELECT count(*) AS n FROM proposal_decisions").get()?.n, 0);
  assert.equal(sql.prepare(`SELECT run_id FROM inbox_events WHERE semantic_status='needs_clarification'
    AND processed_at IS NULL AND clarification_message_id='question'`).get()?.run_id, original.run_ref);
});

test("an unknown checkpoint version preserves the recovery position", async t => {
  const { db, sql } = await open_run_for_tests(t);
  const claim = await db.execute("claim_scope_work", worker);
  assert.ok(claim);
  await complete_input_for_tests(db, sql, claim);
  sql.exec(`INSERT INTO checkpoints (id,run_id,step_id,sequence,schema_version,state_json,created_at)
    SELECT 'future',run_id,step_id,sequence+1,2,'{"version":2}',created_at FROM checkpoints ORDER BY sequence DESC LIMIT 1`);
  const before = sql.prepare("SELECT * FROM checkpoints ORDER BY sequence").all();
  await assert.rejects(db.execute("finalize_run_if_idle", claim), /checkpoint version/);
  assert.equal((await record_inbound_event(db, general, { ...event, source_event_id: "new" })).kind, "accepted");
  await assert.rejects(db.execute("prepare_run_step", { claim, model }), /checkpoint version/);
  assert.deepEqual(sql.prepare("SELECT * FROM checkpoints ORDER BY sequence").all(), before);
  assert.equal(sql.prepare("SELECT run_id FROM inbox_events WHERE seq=2").get()?.run_id, null);
});

test("a lost tool response keeps its identity until the persisted result is available", async t => {
  const { db, sql } = await open_run_for_tests(t);
  const claim = await db.execute("claim_scope_work", worker);
  assert.ok(claim);
  const step = await db.execute("prepare_run_step", { claim, model });
  assert.equal(step.kind, "model");
  const binding = { claim, model_call_ref: step.model_call_ref };
  const batch = await db.execute("record_model_reply", { ...binding, reply: {
    response_json: "{}", tools: [{ tool_use_id: "lost", tool_name: "get_health_status", args_json: "{}" }],
  } });
  assert.ok(batch);
  const tool = batch.tools[0];
  assert.ok(tool);
  sql.prepare(`INSERT INTO tool_calls (id,step_id,model_call_id,input_id,host_call_id,tool_name,
    args_digest,args_json,status,claim_generation,schema_version,created_at,finished_at)
    VALUES (?,?,?,?,?,?,'synthetic','{}','response_lost',1,1,0,1)`).run(tool.tool_call_ref, step.step_ref,
      step.model_call_ref, step.input.active_input_ref, tool.host_call_id, tool.tool_name);
  assert.equal(await db.execute("record_step_completion", binding), "unfinished");
  const restored = await db.execute("prepare_run_step", { claim, model });
  assert.equal(restored.kind, "tools");
  assert.deepEqual(restored.tools, [{ ...tool, status: "response_lost" }]);
  sql.prepare("UPDATE tool_calls SET status='succeeded',result_json='{}' WHERE id=?").run(tool.tool_call_ref);
  const stepper = create_stepper_for_tests(sql);
  assert.equal(await advance_run(db, claim, { ...stepper,
    async resume_tools() { assert.fail("Completed result must not invoke a handler"); },
  }), "continue");
  assert.equal(sql.prepare("SELECT semantic_status FROM inbox_events").get()?.semantic_status, "pending");
  assert.equal(await advance_run(db, claim, stepper), "succeeded");
  assert.deepEqual(sql.prepare("SELECT kind FROM run_events ORDER BY sequence").all().map(row => row.kind),
    ["run_started", "input_incorporated", "step_finished", "step_finished", "run_finished"]);
});

async function prepare_retry_for_tests(t: TestContext) {
  const fixture = await open_run_for_tests(t);
  const { db, sql } = fixture;
  const message = { tool_use_id: "message", tool_name: "enqueue_message", args_json: '{"text":"sample"}' };
  const digest = createHash("sha256").update(message.args_json).digest("hex");
  const old = await db.execute("claim_scope_work", worker);
  assert.ok(old);
  const first = await db.execute("prepare_run_step", { claim: old, model });
  assert.equal(first.kind, "model");
  const original = await db.execute("record_model_reply", { claim: old, model_call_ref: first.model_call_ref,
    reply: { response_json: "{}", tools: [message] } });
  const canonical = original?.tools[0];
  assert.ok(canonical);
  sql.prepare(`INSERT INTO tool_calls (id,step_id,model_call_id,input_id,host_call_id,tool_name,
    args_digest,args_json,idempotency_key,status,claim_generation,schema_version,created_at,finished_at)
    VALUES (?,?,?,?,?,?,?,?,'message-key','response_lost',1,1,0,1)`).run(canonical.tool_call_ref, first.step_ref,
      first.model_call_ref, first.input.active_input_ref, canonical.host_call_id, message.tool_name, digest, message.args_json);
  sql.prepare(`UPDATE agent_runs SET status='failed',finished_at=started_at,lease_owner=NULL,lease_expires_at=NULL
    WHERE id=?`).run(old.run_ref);

  const input = await record_inbound_event(db, general, { ...event, source_event_id: "retry" });
  assert.equal(input.kind, "accepted");
  const claim = await db.execute("claim_scope_work", worker);
  assert.ok(claim);
  assert.notEqual(claim.run_ref, old.run_ref);
  const step = await db.execute("prepare_run_step", { claim, model });
  assert.equal(step.kind, "model");
  assert.equal(step.input.active_input_ref, input.event_ref);
  const binding = { claim, model_call_ref: step.model_call_ref };
  const batch = await db.execute("record_model_reply", { ...binding, reply: { response_json: "{}", tools: [
    { tool_use_id: "complete", tool_name: "record_general_input_processing", args_json: "{}" }, message,
  ] } });
  assert.ok(batch);
  commit_tool_for_tests(sql, claim, batch, 0);
  const retry = batch.tools[1];
  assert.ok(retry);
  const insert_alias = (status: ToolStatus, args = message.args_json, hash = digest) => sql.prepare(`INSERT INTO tool_calls
    (id,step_id,model_call_id,input_id,host_call_id,tool_name,args_digest,args_json,canonical_call_id,status,
      claim_generation,schema_version,created_at,finished_at) VALUES (?,?,?,?,?,?,?,?,?,?,1,1,0,?)`)
    .run(retry.tool_call_ref, step.step_ref, step.model_call_ref, input.event_ref, retry.host_call_id, message.tool_name,
      hash, args, canonical.tool_call_ref, status, status === "running" ? null : 1);
  return { ...fixture, binding, batch, canonical, retry, insert_alias };
}

test("a failed alias requires the original arguments and digest", async t => {
  const { insert_alias } = await prepare_retry_for_tests(t);
  assert.throws(() => insert_alias("failed", '{"text":"different"}'), /alias requires canonical business call/);
  assert.throws(() => insert_alias("failed", undefined, "wrong"), /alias requires canonical business call/);
  assert.equal(insert_alias("failed").changes, 1);
});

for (const status of ["failed", "succeeded"] as const) {
  for (const later of [false, true]) {
    test(`${status} alias pins a reopened Run ${later ? "with" : "without"} new input until the original resolves`, async t => {
      const { db, peer, sql, path, binding, batch, canonical, retry, insert_alias } = await prepare_retry_for_tests(t);
      const { claim } = binding;
      insert_alias(status);
      if (later) assert.equal((await record_inbound_event(peer, general, { ...event, source_event_id: "later" })).kind, "accepted");
      sql.close();
      await Promise.all([db.close(), peer.close()]);
      const reopened = await open_database(path);
      try {
        using core = new DatabaseSync(path);
        const stepper = create_stepper_for_tests(core);
        const restored = await reopened.execute("prepare_run_step", { claim, model });
        assert.equal(restored.kind, "tools");
        assert.deepEqual(restored.input, batch.input);
        const results = core.prepare(`SELECT json_extract(state_json,'$.completed_tool_result[1].status') AS status
          FROM checkpoints WHERE step_id=? AND json_extract(state_json,'$.kind')='tool_result'`);
        const outcome = await advance_run(reopened, claim, stepper);
        const next = later && await reopened.execute("prepare_run_step", { claim, model });
        const switched = core.prepare("SELECT count(*) AS n FROM inbox_events WHERE seq=3 AND run_id IS NOT NULL").get()?.n;
        assert.deepEqual({ outcome, switched, checkpoints: results.all(batch.step_ref) },
          { outcome: "unfinished", switched: 0, checkpoints: [] });
        assert.deepEqual(restored.tools[1], { ...retry, status: "response_lost" });
        if (later) assert.deepEqual(next, restored);
        assert.equal(await reopened.execute("record_step_completion", binding), "unfinished");
        assert.equal(await reopened.execute("finalize_run_if_idle", claim), "unfinished");

        const resolved = status === "failed" ? "succeeded" : "failed";
        core.prepare("UPDATE tool_calls SET status=?,result_json=?,error_json=? WHERE id=?")
          .run(resolved, resolved === "succeeded" ? "{}" : null, resolved === "failed" ? "{}" : null, canonical.tool_call_ref);
        const ready = await reopened.execute("prepare_run_step", { claim, model });
        assert.equal(ready.kind, "tools");
        assert.deepEqual(ready.tools[1], { ...retry, status: resolved });
        assert.equal(await advance_run(reopened, claim, { ...stepper,
          async resume_tools() { assert.fail("A resolved alias must not rerun the tool"); },
        }), later ? "continue" : "succeeded");
        assert.deepEqual(results.all(batch.step_ref).map(row => row.status), [resolved]);
        if (later) {
          assert.equal(await advance_run(reopened, claim, stepper), "succeeded");
          assert.equal(core.prepare("SELECT run_id FROM inbox_events WHERE seq=3").get()?.run_id, claim.run_ref);
        }
      } finally {
        await reopened.close();
      }
    });
  }
}

for (const status of ["running", "response_lost"] as const) {
  test(`a ${status} alias still needs its own recovery after the original resolves`, async t => {
    const { db, sql, binding, canonical, retry, insert_alias } = await prepare_retry_for_tests(t);
    insert_alias(status);
    assert.equal(await db.execute("record_step_completion", binding), "unfinished");
    sql.prepare("UPDATE tool_calls SET status='succeeded',result_json='{}' WHERE id=?").run(canonical.tool_call_ref);
    const restored = await db.execute("prepare_run_step", { claim: binding.claim, model });
    assert.equal(restored.kind, "tools");
    assert.deepEqual(restored.tools[1], { ...retry, status });
    assert.equal(await db.execute("record_step_completion", binding), "unfinished");
    assert.equal(await db.execute("finalize_run_if_idle", binding.claim), "unfinished");
    sql.prepare("UPDATE tool_calls SET status='succeeded',finished_at=1 WHERE id=?").run(retry.tool_call_ref);
    assert.equal(await advance_run(db, binding.claim, create_stepper_for_tests(sql)), "succeeded");
  });
}

test("a saved result checkpoint cannot hide a running original behind a failed alias", async t => {
  const { db, sql, binding, canonical, insert_alias } = await prepare_retry_for_tests(t);
  insert_alias("failed");
  const fail = sql.prepare("UPDATE tool_calls SET status='failed',finished_at=1,error_json='{}' WHERE id=?");
  fail.run(canonical.tool_call_ref);
  assert.equal(await db.execute("record_step_completion", binding), "completed");
  sql.prepare("UPDATE tool_calls SET status='running',finished_at=NULL,error_json=NULL WHERE id=?").run(canonical.tool_call_ref);
  const step = await db.execute("prepare_run_step", { claim: binding.claim, model });
  const checkpoint = await db.execute("record_step_completion", binding);
  const finalize = await db.execute("finalize_run_if_idle", binding.claim);
  assert.deepEqual([step.kind, checkpoint, finalize], ["blocked", "unfinished", "unfinished"]);
  fail.run(canonical.tool_call_ref);
  assert.equal(await db.execute("record_step_completion", binding), "completed");
  assert.equal(await db.execute("finalize_run_if_idle", binding.claim), "succeeded");
});

test("a failed call without an alias keeps its own error and completes the batch", async t => {
  const { db, sql, binding, batch, retry } = await prepare_retry_for_tests(t);
  sql.prepare(`INSERT INTO tool_calls (id,step_id,model_call_id,input_id,host_call_id,tool_name,
    args_digest,args_json,status,error_json,claim_generation,schema_version,created_at,finished_at)
    VALUES (?,?,?,?,?,?,?,?,'failed','{"reason":"unauthorized"}',1,1,0,1)`).run(retry.tool_call_ref,
      batch.step_ref, batch.model_call_ref, batch.input.active_input_ref, retry.host_call_id, retry.tool_name,
      createHash("sha256").update(retry.args_json).digest("hex"), retry.args_json);
  assert.equal(await advance_run(db, binding.claim, create_stepper_for_tests(sql)), "succeeded");
  assert.equal(sql.prepare(`SELECT json_extract(state_json,'$.completed_tool_result[1].status') AS status
    FROM checkpoints WHERE step_id=? AND json_extract(state_json,'$.kind')='tool_result'`).get(batch.step_ref)?.status, "failed");
});

test("duplicate scans race for one claim and a missing wake is repaired", async (t) => {
  const { db, peer, sql } = await open_run_for_tests(t);
  sql.exec("UPDATE jobs SET status='cancelled', finished_at=created_at");
  for (const client of [db, peer]) assert.deepEqual(await client.execute("scan_ready_scopes", undefined), ["general"]);
  const claims = await Promise.all([db, peer].map(client => client.execute("claim_scope_work", worker)));
  assert.equal(claims.filter(Boolean).length, 1);
  const claim = claims.find(value => value !== null);
  assert.ok(claim);
  assert.equal(claim.claim_generation, 1);
  assert.deepEqual(await peer.execute("scan_ready_scopes", undefined), []);
  const renewed = await db.execute("renew_run_claim", { claim, lease_ms: 60_000 });
  assert.ok(renewed.lease_expires_at_ms > claim.lease_expires_at_ms);
  assert.equal(renewed.claim_generation, claim.claim_generation);
  for (const stale of [claim, { ...renewed, lease_owner: "other" }]) {
    await assert.rejects(peer.execute("finalize_run_if_idle", stale), /claim/);
    await assert.rejects(peer.execute("renew_run_claim", { claim: stale, lease_ms: 10_000 }), /claim/);
  }
  assert.equal(sql.prepare("SELECT count(*) AS n FROM agent_runs").get()?.n, 1);
  assert.equal(sql.prepare("SELECT count(*) AS n FROM jobs WHERE status='running' AND claim_generation=0").get()?.n, 1);
});

test("Agent shutdown fences the renewed claim and cannot release a competing owner", async t => {
  const { db, peer, sql } = await open_run_for_tests(t);
  const claim = await db.execute("claim_scope_work", worker);
  assert.ok(claim);
  const renewed = await db.execute("renew_run_claim", { claim, lease_ms: 120_000 });
  const next = { ...worker, lease_owner: "next" };
  assert.equal(await peer.execute("claim_scope_work", next), null);
  const release = () => db.execute("release_agent_run_claims", { lease_owner: worker.lease_owner });
  assert.equal(await release(), 1);
  await assert.rejects(db.execute("renew_run_claim", { claim: renewed, lease_ms: 120_000 }), /claim/);
  const claims = await Promise.all([db, peer].map(client => client.execute("claim_scope_work", next)));
  assert.equal(claims.filter(Boolean).length, 1);
  const current = claims.find(value => value !== null);
  assert.ok(current);
  assert.equal(current.run_ref, claim.run_ref);
  assert.equal(current.claim_generation, claim.claim_generation + 1);
  assert.equal(await release(), 0);
  await assert.rejects(db.execute("prepare_run_step", { claim: renewed, model }), /claim/);
  assert.equal(await peer.execute("finalize_run_if_idle", current), "continue");
  assert.equal(sql.prepare("SELECT count(*) n FROM run_events WHERE kind='run_started'").get()?.n, 1);
});

test("expiry is checked after acquiring the write lock, even with the same owner", async (t) => {
  const { db, peer, sql } = await open_run_for_tests(t);
  sql.exec(`INSERT INTO agent_runs (id,scope_id,status,created_at) VALUES ('queued','general','queued',0)`);
  const claim = await db.execute("claim_scope_work", { ...worker, lease_ms: 100 });
  assert.ok(claim);
  assert.equal(claim.run_ref, "queued");
  sql.exec("BEGIN IMMEDIATE");
  const late = db.execute("finalize_run_if_idle", claim);
  await new Promise(resolve => setTimeout(resolve, 130));
  sql.exec("COMMIT");
  await assert.rejects(late, /claim/);
  await assert.rejects(db.execute("renew_run_claim", { claim, lease_ms: 1_000 }), /claim/);
  assert.deepEqual(await peer.execute("scan_ready_scopes", undefined), ["general"]);
  const resumed = await peer.execute("claim_scope_work", worker);
  assert.ok(resumed);
  assert.equal(resumed.run_ref, claim.run_ref);
  assert.equal(resumed.claim_generation, 2);
  await assert.rejects(db.execute("finalize_run_if_idle", { ...resumed, claim_generation: claim.claim_generation }), /claim/);
  assert.equal(await db.execute("finalize_run_if_idle", resumed), "continue");
});

for (const status of ["failed", "cancelled"]) {
  test(`a ${status} Run keeps its input and cannot absorb a new wake`, async t => {
    const { db, sql } = await open_run_for_tests(t);
    const old = await db.execute("claim_scope_work", worker);
    assert.ok(old);
    assert.equal((await db.execute("prepare_run_step", { claim: old, model })).kind, "model");
    sql.prepare(`UPDATE agent_runs SET status=?,finished_at=started_at,lease_owner=NULL,lease_expires_at=NULL
      WHERE id=?`).run(status, old.run_ref);
    assert.deepEqual(await db.execute("scan_ready_scopes", undefined), ["general"]);
    if (status === "failed") assert.equal(await db.execute("claim_scope_work", worker), null);
    assert.equal((await record_inbound_event(db, general, { ...event, source_event_id: "next" })).kind, "accepted");
    const next = await db.execute("claim_scope_work", worker);
    assert.ok(next);
    assert.notEqual(next.run_ref, old.run_ref);
    assert.equal(await advance_run(db, next, create_stepper_for_tests(sql)), "succeeded");
    assert.equal(sql.prepare("SELECT status FROM agent_runs WHERE id=?").get(old.run_ref)?.status, status);
    assert.equal(sql.prepare("SELECT run_id FROM inbox_events WHERE seq=1 AND semantic_status='pending'").get()?.run_id, old.run_ref);
    assert.equal(sql.prepare("SELECT run_id FROM jobs WHERE status='cancelled'").get()?.run_id, old.run_ref);
    assert.deepEqual(await db.execute("scan_ready_scopes", undefined), []);
  });
}

test("clock rollback and a failed driver write cannot split Run completion", async (t) => {
  const { db, sql } = await open_run_for_tests(t);
  const claim = await db.execute("claim_scope_work", worker);
  assert.ok(claim);
  await complete_input_for_tests(db, sql, claim);
  sql.exec(`UPDATE jobs SET created_at=created_at+3600000;
    UPDATE agent_runs SET created_at=created_at+3600000;
    CREATE TRIGGER reject_finish_for_tests BEFORE UPDATE ON jobs BEGIN SELECT RAISE(ABORT,'stop finish'); END;`);
  await assert.rejects(db.execute("finalize_run_if_idle", claim), /stop finish/);
  assert.equal(sql.prepare("SELECT status FROM agent_runs").get()?.status, "running");
  sql.exec("DROP TRIGGER reject_finish_for_tests");
  assert.equal(await db.execute("finalize_run_if_idle", claim), "succeeded");
  for (const table of ["jobs", "agent_runs"]) {
    assert.equal(sql.prepare(`SELECT finished_at>=created_at AS ok FROM ${table}`).get()?.ok, 1);
  }
  assert.equal(await db.execute("claim_scope_work", worker), null);
});

for (const first of ["input", "finalize"]) {
  test(`${first} commits first and the next input retains a live driver`, async (t) => {
    const { db, peer, sql } = await open_run_for_tests(t);
    const claim = await db.execute("claim_scope_work", worker);
    assert.ok(claim);
    assert.equal(sql.prepare("SELECT run_id FROM inbox_events").get()?.run_id, null);
    await complete_input_for_tests(db, sql, claim);
    const receive = () => record_inbound_event(peer, general, { ...event, source_event_id: "next" });
    if (first === "input") assert.equal((await receive()).kind, "accepted");
    const outcome = await db.execute("finalize_run_if_idle", claim);
    if (first === "finalize") assert.equal((await receive()).kind, "accepted");
    assert.equal(outcome, first === "input" ? "continue" : "succeeded");
    const next = await peer.execute("claim_scope_work", worker);
    if (first === "input") assert.equal(next, null);
    else {
      assert.ok(next);
      assert.notEqual(next.run_ref, claim.run_ref);
      assert.equal(sql.prepare("SELECT status FROM agent_runs WHERE id=?").get(claim.run_ref)?.status, "succeeded");
      await assert.rejects(db.execute("finalize_run_if_idle", claim), /claim/);
    }
    const owner = next ?? claim;
    assert.deepEqual(sql.prepare(`SELECT run_id, claim_generation, lease_owner FROM jobs
      WHERE status IN ('queued','running')`).all().map(row => ({ ...row })), [
      { run_id: owner.run_ref, claim_generation: 0, lease_owner: null },
    ]);
    assert.equal(sql.prepare("SELECT run_id FROM inbox_events WHERE seq=2").get()?.run_id, null);
    assert.equal(await db.execute("finalize_run_if_idle", owner), "continue");
    assert.equal(await advance_run(db, owner, create_stepper_for_tests(sql)), "succeeded");
    assert.equal(sql.prepare("SELECT run_id FROM inbox_events WHERE seq=2").get()?.run_id, owner.run_ref);
    assert.deepEqual(await db.execute("scan_ready_scopes", undefined), []);
  });
}

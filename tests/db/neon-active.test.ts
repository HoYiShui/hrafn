import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { identify_schema } from "../../src/store/schema-catalog.js";
import { create_model_for_tests } from "./model-fixtures.js";
import { build_pre_steering_schema_for_tests } from "./preference-schema-fixture.js";
import { open_schema_database_for_tests } from "./schema-fixture.js";

const schema = readFileSync(new URL("../../src/store/schema.sql", import.meta.url), "utf8");
function create_database_for_tests(t: TestContext): DatabaseSync {
  const db = open_schema_database_for_tests(t);
  create_run_for_tests(db, "session");
  return db;
}
function create_run_for_tests(db: DatabaseSync, scope: "general" | "session"): void {
  if (scope === "session") db.exec(`INSERT INTO trading_systems VALUES ('system','Test','draft',0,0);
    INSERT INTO trading_sessions (id,system_id,status,route_json,schema_version,created_at)
      VALUES ('session','system','active','{}',1,0);
    INSERT INTO conversation_scopes VALUES ('scope','session','session',0);`);
  else db.exec("INSERT INTO conversation_scopes VALUES ('scope','general',NULL,0)");
  db.exec(`INSERT INTO agent_runs (id,scope_id,status,claim_generation,lease_owner,lease_expires_at,created_at,started_at)
      VALUES ('run','scope','running',1,'worker',100,0,0);
    INSERT INTO agent_steps (id,run_id,step_index,kind,status,tool_call_refs_json,schema_version,created_at)
      VALUES ('step-run','run',0,'model','running','{}',1,0);
    INSERT INTO checkpoints (id,run_id,step_id,sequence,schema_version,state_json,created_at)
      VALUES ('incorporation','run','step-run',1,1,'{}',0);`);
}
function create_input_for_tests(db: DatabaseSync, id: string, seq: number, kind = "user_message"): void {
  db.prepare(`INSERT INTO inbox_events
    (id,scope_id,source,source_event_id,kind,seq,payload_json,principal_json,schema_version,received_at,semantic_status)
    VALUES (?,'scope','test',?,?,?,'{}',?,1,0,'pending')`).run(id, id, kind, seq, kind === "watch" ? null : "{}");
  db.prepare(`UPDATE inbox_events SET run_id='run',incorporated_at=0,incorporated_checkpoint_id='incorporation' WHERE id=?`).run(id);
}
function create_call_for_tests(db: DatabaseSync, id: string, model: string | null, input: string | null, name = "record_evidence"): void {
  db.prepare(`INSERT INTO tool_calls
    (id,step_id,model_call_id,input_id,host_call_id,tool_name,args_digest,args_json,status,claim_generation,schema_version,created_at)
    VALUES (?,'step-run',?,?,?,?, 'digest','{}','running',1,1,0)`).run(id, model, input, id, name);
}
function finish_call_for_tests(db: DatabaseSync, id: string): void {
  db.prepare("UPDATE tool_calls SET status='succeeded',result_json='{}',finished_at=1 WHERE id=?").run(id);
}
function finish_input_for_tests(db: DatabaseSync, id: string): void {
  db.prepare(`UPDATE inbox_events SET semantic_status='processed',processed_at=1,
    processing_json='{"kind":"done","basis":"no response needed","outcome":{"kind":"no_reply","reason":"already_addressed","explanation":"duplicate acknowledgement"}}' WHERE id=?`).run(id);
}

test("distinct boundary, model and tool steps persist in three normal transactions", t => {
  const db = open_schema_database_for_tests(t);
  db.exec(`
    INSERT INTO trading_systems VALUES ('system','Test','draft',0,0);
    INSERT INTO trading_sessions (id,system_id,status,route_json,schema_version,created_at)
      VALUES ('session','system','active','{}',1,0);
    INSERT INTO conversation_scopes VALUES ('scope','session','session',0);
    INSERT INTO inbox_events (id,scope_id,source,source_event_id,kind,seq,payload_json,
      principal_json,schema_version,received_at,semantic_status)
      VALUES ('input','scope','test','event','user_message',1,'{}','{}',1,0,'pending');
    BEGIN IMMEDIATE;
    INSERT INTO agent_runs (id,scope_id,status,claim_generation,lease_owner,lease_expires_at,created_at,started_at)
      VALUES ('run','scope','running',1,'worker',100,1,1);
    INSERT INTO agent_steps (id,run_id,step_index,kind,status,tool_call_refs_json,schema_version,created_at,finished_at)
      VALUES ('boundary','run',0,'input_boundary','succeeded','{}',1,1,1);
    INSERT INTO checkpoints (id,run_id,step_id,sequence,schema_version,state_json,created_at)
      VALUES ('input-checkpoint','run','boundary',1,1,
        '{"version":1,"kind":"run_input","visible_input_refs":["input"],"active_input_ref":"input"}',1);
    UPDATE inbox_events SET run_id='run',incorporated_at=1,
      incorporated_checkpoint_id='input-checkpoint' WHERE id='input';
    INSERT INTO agent_steps (id,run_id,step_index,kind,status,tool_call_refs_json,schema_version,created_at)
      VALUES ('model-step','run',1,'model','running','{}',1,1);
    INSERT INTO model_calls (id,step_id,input_checkpoint_id,provider,model,request_json,status,schema_version,created_at)
      VALUES ('model','model-step','input-checkpoint','test','test','{}','running',1,1);
    COMMIT;
  `);
  assert.equal(db.prepare("SELECT status FROM model_calls WHERE id='model'").get()?.status, "running");
  db.exec(`
    BEGIN IMMEDIATE;
    UPDATE model_calls SET status='succeeded',response_json='{"tool_use":[{"id":"provider-call","name":"record_evidence"}]}',
      finished_at=2 WHERE id='model';
    UPDATE agent_steps SET status='succeeded',finished_at=2,
      tool_call_refs_json='{"provider-call":"call"}' WHERE id='model-step';
    INSERT INTO checkpoints (id,run_id,step_id,sequence,schema_version,state_json,created_at)
      VALUES ('result-checkpoint','run','model-step',2,1,'{"kind":"model_result","model_call_ref":"model"}',2);
    COMMIT;
    BEGIN IMMEDIATE;
    INSERT INTO agent_steps (id,run_id,step_index,kind,status,tool_call_refs_json,schema_version,created_at)
      VALUES ('tool-step','run',2,'tool','running','{"provider-call":"call"}',1,3);
    INSERT INTO tool_calls (id,step_id,model_call_id,input_id,host_call_id,tool_name,args_digest,
      args_json,status,claim_generation,schema_version,created_at)
      VALUES ('call','tool-step','model','input','provider-call','record_evidence','digest','{}','running',1,1,3);
    COMMIT;
  `);
  const binding = db.prepare(`SELECT t.step_id AS tool_step,m.step_id AS model_step,
    c.step_id AS boundary_step,t.input_id,m.status FROM tool_calls t
    JOIN model_calls m ON m.id=t.model_call_id JOIN checkpoints c ON c.id=m.input_checkpoint_id`).get();
  assert.equal(binding?.tool_step, "tool-step");
  assert.equal(binding?.model_step, "model-step");
  assert.equal(binding?.boundary_step, "boundary");
  assert.equal(binding?.input_id, "input");
  assert.equal(binding?.status, "succeeded");
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  assert.equal(db.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok");
});

test("model checkpoint preserves FIFO for bound inputs before the steering upgrade", () => {
  using db = new DatabaseSync(":memory:");
  db.exec(build_pre_steering_schema_for_tests(schema));
  create_run_for_tests(db, "session");
  create_input_for_tests(db, "old", 1);
  create_input_for_tests(db, "queued", 2);
  create_model_for_tests(db, "run", "old", "original");
  db.exec(`INSERT INTO checkpoints (id,run_id,step_id,sequence,schema_version,state_json,created_at)
      VALUES ('steering','run','step-run',3,1,'{"version":1,"kind":"steered","event_ref":"old","reply_ref":"old","next_reply_ref":"next","model_call_ref":"original"}',1);
    UPDATE inbox_events SET semantic_status='processed',processed_at=1,
      processing_json='{"kind":"steered","next_reply_ref":"next","model_call_ref":"original","outcome":{"kind":"no_reply"}}' WHERE id='old';
    INSERT INTO inbox_events (id,scope_id,source,source_event_id,kind,seq,payload_json,principal_json,schema_version,received_at,semantic_status)
      VALUES ('next','scope','http','next','user_message',3,'{"steer_event_ref":"old"}','{}',1,1,'pending');
    UPDATE inbox_events SET run_id='run',incorporated_at=1,incorporated_checkpoint_id='steering' WHERE id='next'`);
  assert.throws(() => create_model_for_tests(db, "run", "next", "blocked"), /respect user input order/);
  db.exec("SAVEPOINT drift; DROP TRIGGER inbox_identity_immutable");
  assert.equal(identify_schema(db).kind, "unrecognized");
  db.exec("ROLLBACK TO drift; RELEASE drift");
  const upgrade = identify_schema(db);
  assert.equal(upgrade.kind, "upgradeable");
  db.exec(`BEGIN IMMEDIATE; ${upgrade.sql} COMMIT;`);
  assert.equal(identify_schema(db).kind, "current");
  assert.throws(() => db.exec("UPDATE inbox_events SET incorporated_checkpoint_id='steering' WHERE id='queued'"), /immutable input/);
  for (const patch of [{ kind: "generation_stopped" }, { next_reply_ref: "queued" }, { model_call_ref: "other" }]) {
    db.exec("SAVEPOINT mismatch");
    db.prepare("UPDATE inbox_events SET processing_json=json_patch(processing_json,?) WHERE id='old'").run(JSON.stringify(patch));
    assert.throws(() => create_model_for_tests(db, "run", "next", "invalid"), /respect user input order/);
    db.exec("ROLLBACK TO mismatch; RELEASE mismatch");
  }
  assert.throws(() => create_model_for_tests(db, "run", "next", "hidden", ["old", "next"]), /include pending incorporated/);
  create_model_for_tests(db, "run", "next", "steered");
  assert.throws(() => create_model_for_tests(db, "run", "queued", "early"), /complete or persist clarification/);
  create_model_for_tests(db, "run", "next", "continuation");
  db.exec(`UPDATE inbox_events SET semantic_status='processed',processed_at=2,processing_json='{}' WHERE id='next'`);
  create_model_for_tests(db, "run", "queued", "resumed");
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
});

test("model checkpoint enforces visible order, current pending input and durable same-Run binding", t => {
  const db = create_database_for_tests(t);
  create_input_for_tests(db, "watch", 1, "watch");
  create_input_for_tests(db, "first", 2);
  create_input_for_tests(db, "second", 3);
  const unbound = db.prepare(`INSERT INTO model_calls
    (id,step_id,input_checkpoint_id,provider,model,request_json,status,schema_version,created_at)
    VALUES (?,'step-run',?,'fixture','fixture','{}','running',1,0)`);
  assert.throws(() => unbound.run("no-checkpoint", null), /versioned input checkpoint/);
  assert.throws(() => unbound.run("generic-checkpoint", "incorporation"), /versioned input checkpoint/);
  assert.throws(() => create_model_for_tests(db, "run", "second", "skip"), /respect user input order/);
  assert.throws(() => create_model_for_tests(db, "run", "first", "out-of-order", ["second", "first", "watch"]), /seq ordered/);
  assert.throws(() => create_model_for_tests(db, "run", "first", "duplicate", ["watch", "first", "first", "second"]), /seq ordered/);
  assert.throws(() => create_model_for_tests(db, "run", "first", "omitted", ["watch", "first"]), /include pending incorporated/);
  assert.throws(() => create_model_for_tests(db, "run", "missing", "missing-active"), /active input must be pending/);
  create_model_for_tests(db, "run", "first", "current"); // Pending Watch is not a user-text barrier.
  create_call_for_tests(db, "one", "current", "first");
  assert.throws(() => create_call_for_tests(db, "wrong-input", "current", "second"), /saved model call active input/);
  assert.throws(() => create_call_for_tests(db, "missing-model", null, "first"), /saved model call active input/);
  assert.throws(() => db.exec("UPDATE tool_calls SET input_id='second' WHERE id='one'"), /immutable technical/);
  assert.throws(() => db.exec("UPDATE checkpoints SET state_json='{}' WHERE id='input-current'"), /append-only checkpoint/);
  assert.throws(() => db.exec("UPDATE model_calls SET input_checkpoint_id='incorporation' WHERE id='current'"), /immutable successful model|immutable model request/);
  assert.throws(() => create_model_for_tests(db, "run", "first", "mid-batch"), /finish or recover prior/);
  create_call_for_tests(db, "two", "current", "first"); // Same reply batch retains its binding.
  finish_call_for_tests(db, "one");
  finish_call_for_tests(db, "two");
  assert.throws(() => create_model_for_tests(db, "run", null, "drop-active"), /before advancing active input/);
  finish_input_for_tests(db, "first");
  assert.throws(() => create_model_for_tests(db, "run", "first", "historical"), /active input must be pending/);
  create_model_for_tests(db, "run", "second", "next");
  assert.throws(() => create_call_for_tests(db, "late-old", "current", "first"), /saved model call active input/);
  create_call_for_tests(db, "next-tool", "next", "second");
  assert.equal(db.prepare("SELECT semantic_status FROM inbox_events WHERE id='watch'").get()?.semantic_status, "pending");
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
});

test("persisted blocking clarification allows advancing active input but cannot be overwritten by done", t => {
  const db = create_database_for_tests(t);
  create_input_for_tests(db, "first", 1);
  create_input_for_tests(db, "second", 2);
  create_model_for_tests(db, "run", "first", "first-model");
  db.exec(`BEGIN IMMEDIATE;
    INSERT INTO outbox_messages (id,scope_id,dedupe_key,target_snapshot_json,content_json,schema_version,status,next_attempt_at,created_at)
      VALUES ('question','scope','question','{}','{}',1,'queued',0,0);
    UPDATE inbox_events SET semantic_status='needs_clarification',needs_clarification=1,
      clarification_json='{"targets":["order"]}',clarification_message_id='question' WHERE id='first';
    COMMIT;`);
  create_model_for_tests(db, "run", "second", "second-model");
  assert.equal(db.prepare("SELECT needs_clarification FROM inbox_events WHERE id='first'").get()?.needs_clarification, 1);
  assert.throws(() => finish_input_for_tests(db, "first"), /explicit resolution required; preserve original question/);
  assert.equal(db.prepare("SELECT semantic_status FROM inbox_events WHERE id='first'").get()?.semantic_status, "needs_clarification");
  // Storage of a second model is not a successful approval: semantic barrier validation remains core work.
});

for (const scope of ["session", "general"] as const) {
  test(`${scope} no-active model permits reading but cannot manufacture completion or approval from history`, t => {
    const db = open_schema_database_for_tests(t);
    create_run_for_tests(db, scope);
    create_input_for_tests(db, "old", 1);
    finish_input_for_tests(db, "old");
    create_model_for_tests(db, "run", null, "idle");
    create_call_for_tests(db, "read", "idle", null, "get_account_facts");
    const tool = scope === "session" ? "record_order_confirmation" : "record_general_input_processing";
    assert.throws(() => create_call_for_tests(db, "history", "idle", "old", tool), /saved model call active input/);
    assert.throws(() => create_call_for_tests(db, "none", "idle", null, tool), /requires.*input/);
  });
}

test("file recovery preserves original tool input despite a later saved batch and claim generation", t => {
  const directory = mkdtempSync(join(tmpdir(), "hrafn-active-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "state.sqlite");
  let db = new DatabaseSync(path);
  try {
    db.exec(schema);
    create_run_for_tests(db, "session");
    create_input_for_tests(db, "first", 1);
    create_model_for_tests(db, "run", "first", "original");
    create_call_for_tests(db, "unanswered", "original", "first");
    db.exec("UPDATE tool_calls SET status='response_lost',finished_at=1 WHERE id='unanswered'");
    create_input_for_tests(db, "later-feedback", 2);
    assert.throws(() => create_model_for_tests(db, "run", "first", "new-batch"), /finish or recover prior/);
  } finally { db.close(); }
  db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA recursive_triggers=ON;");
    const restored = db.prepare(`SELECT t.input_id,t.model_call_id,c.state_json FROM tool_calls t
      JOIN model_calls m ON m.id=t.model_call_id JOIN checkpoints c ON c.id=m.input_checkpoint_id WHERE t.id='unanswered'`).get();
    assert.equal(restored?.input_id, "first");
    assert.equal(restored?.model_call_id, "original");
    assert.equal(JSON.parse(String(restored?.state_json)).active_input_ref, "first");
    db.exec("UPDATE agent_runs SET claim_generation=2 WHERE id='run'; UPDATE tool_calls SET claim_generation=2 WHERE id='unanswered';");
    assert.throws(() => db.exec("UPDATE tool_calls SET model_call_id='new-batch',input_id='later-feedback' WHERE id='unanswered'"), /immutable technical/);
    finish_call_for_tests(db, "unanswered");
    finish_input_for_tests(db, "first");
    create_model_for_tests(db, "run", "later-feedback", "resumed");
    assert.equal(db.prepare("SELECT count(*) AS n FROM tool_calls").get()?.n, 1);
    assert.equal(db.prepare("SELECT count(*) AS n FROM model_calls").get()?.n, 2);
    assert.equal(db.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok");
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  } finally { db.close(); }
});

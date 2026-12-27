import assert from "node:assert/strict";
import { create_model_for_tests } from "./model-fixtures.js";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { open_schema_database_for_tests } from "./schema-fixture.js";

const schema = readFileSync(new URL("../../src/store/schema.sql", import.meta.url), "utf8");
const target = '{"channel":"telegram","chat_id":"test-chat","topic":{"kind":"general"}}';

function create_database_for_tests(t: TestContext): DatabaseSync {
  const db = open_schema_database_for_tests(t);
  db.exec("INSERT INTO conversation_scopes VALUES ('general','general',NULL,0)");
  return db;
}

function create_session_for_tests(db: DatabaseSync): void {
  db.exec(`
    INSERT INTO trading_systems VALUES ('system','Test','draft',0,0);
    INSERT INTO trading_sessions (id,system_id,status,route_json,schema_version,created_at)
      VALUES ('session','system','active','{}',1,0);
    INSERT INTO conversation_scopes VALUES ('session-scope','session','session',0);
  `);
}

function create_input_for_tests(db: DatabaseSync, id: string, scope: string, seq: number): void {
  db.prepare(`INSERT INTO inbox_events
    (id,scope_id,source,source_event_id,kind,seq,payload_json,principal_json,schema_version,received_at,semantic_status)
    VALUES (?,?,'test',?,'user_message',?,'{}','{}',1,0,'pending')`).run(id, scope, id, seq);
}

function create_run_for_tests(db: DatabaseSync, id: string, scope: string): void {
  db.prepare(`INSERT INTO agent_runs
    (id,scope_id,status,claim_generation,lease_owner,lease_expires_at,created_at,started_at)
    VALUES (?,?,'running',1,'worker',100,0,0)`).run(id, scope);
  db.prepare(`INSERT INTO agent_steps
    (id,run_id,step_index,kind,status,tool_call_refs_json,schema_version,created_at)
    VALUES (?,?,0,'tool','running','{}',1,0)`).run(`step-${id}`, id);
  db.prepare(`INSERT INTO checkpoints (id,run_id,step_id,sequence,schema_version,state_json,created_at)
    VALUES (?,?,?,1,1,'{}',0)`).run(`checkpoint-${id}`, id, `step-${id}`);
}

function incorporate_input_for_tests(db: DatabaseSync, input: string, run: string): void {
  db.prepare(`UPDATE inbox_events SET run_id=?,incorporated_at=1,incorporated_checkpoint_id=? WHERE id=?`)
    .run(run, `checkpoint-${run}`, input);
}

function create_context_for_tests(db: DatabaseSync, id: string, kind: string): void {
  db.prepare(`INSERT INTO context_records
    (id,kind,session_id,scope_json,source,revision,content_json,schema_version,created_at)
    VALUES (?,?,'session','{}','test',1,'{}',1,0)`).run(id, kind);
}

function create_version_for_tests(db: DatabaseSync): void {
  create_input_for_tests(db, "approval-input", "session-scope", 1);
  db.exec(`BEGIN IMMEDIATE;
    INSERT INTO proposals VALUES ('proposal','session','draft',0);
    INSERT INTO proposal_items (id,proposal_id,session_id,system_id,kind,intent_json,schema_version,status,created_at)
      VALUES ('version-item','proposal','session','system','system_version','{}',1,'proposed',0);
    INSERT INTO proposal_views
      (id,proposal_id,session_id,revision,display_json,calculation_basis_json,replacement_map_json,schema_version,created_at)
      VALUES ('view','proposal','session',1,'{}','{}','[]',1,0);
    INSERT INTO proposal_view_items VALUES ('view','version-item','proposal','session',0);
    UPDATE proposal_views SET sealed_at=0 WHERE id='view';
    INSERT INTO proposal_decisions
      (id,request_id,view_id,proposal_id,session_id,input_id,action,outcome,selection_count,first_selected_item_id,principal_json,result_json,schema_version,created_at)
      VALUES ('decision','request','view','proposal','session','approval-input','approve','accepted',1,'version-item','{}','{}',1,0);
    INSERT INTO proposal_decision_items
      (decision_id,view_id,item_id,proposal_id,session_id,ordinal,selection_count)
      VALUES ('decision','view','version-item','proposal','session',0,1);
    UPDATE proposal_items SET approval_decision_id='decision',approved_view_id='view',status='approved' WHERE id='version-item';
    INSERT INTO system_versions VALUES ('version','system',1,1,'{}','{}','version-item',0);
    COMMIT;
  `);
}

function create_health_send_for_tests(db: DatabaseSync, id: string, revision: number): void {
  db.prepare(`INSERT INTO outbox_messages
    (id,scope_id,health_revision,dedupe_key,target_snapshot_json,content_json,schema_version,status,next_attempt_at,created_at)
    VALUES (?,'general',?,?,?,'{}',1,'queued',0,0)`).run(id, revision, id, target);
}

function record_delivery_for_tests(db: DatabaseSync, id: string): void {
  db.prepare(`UPDATE outbox_messages SET status='sent',finished_at=1,delivery_result_json='{}',
    result_remote_message_id='remote-1' WHERE id=?`).run(id);
}

test("General persists input, Run, checkpoint, driver and reply without a trading Session", (t) => {
  const db = create_database_for_tests(t);
  create_input_for_tests(db, "global-input", "general", 1);
  create_run_for_tests(db, "global-run", "general");
  incorporate_input_for_tests(db, "global-input", "global-run");
  db.exec(`INSERT INTO jobs (id,kind,scope_id,run_id,dedupe_key,payload_json,schema_version,status,available_at,max_attempts,created_at)
    VALUES ('driver','session_driver','general','global-run','driver','{}',1,'running',0,1,0);
    INSERT INTO outbox_messages (id,scope_id,dedupe_key,target_snapshot_json,content_json,schema_version,status,next_attempt_at,created_at)
    VALUES ('reply','general','reply','{}','{"content":"Global discussion"}',1,'queued',0,0);`);
  assert.equal(db.prepare("SELECT count(*) AS n FROM trading_sessions").get()?.n, 0);
  assert.equal(db.prepare("SELECT count(*) AS n FROM trading_systems").get()?.n, 0);
  assert.equal(db.prepare("SELECT incorporated_checkpoint_id FROM inbox_events").get()?.incorporated_checkpoint_id, "checkpoint-global-run");
  assert.throws(() => create_run_for_tests(db, "duplicate-run", "general"), /UNIQUE constraint/);
  assert.throws(() => create_input_for_tests(db, "duplicate-seq", "general", 1), /UNIQUE constraint/);
  db.exec("INSERT INTO conversation_scopes VALUES ('another-general','general',NULL,0)");
  db.exec("INSERT INTO personal_main_conversation VALUES (1,'general')");
  assert.throws(() => db.exec("INSERT INTO personal_main_conversation VALUES (1,'another-general')"), /UNIQUE constraint/);
  assert.throws(() => db.exec("INSERT INTO conversation_scopes VALUES ('fake-session','session',NULL,0)"), /CHECK constraint/);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
});

test("runtime chains cannot mix General and Session scopes, including checkpoint and Job owners", (t) => {
  const db = create_database_for_tests(t);
  create_session_for_tests(db);
  create_input_for_tests(db, "global-input", "general", 1);
  create_input_for_tests(db, "session-input", "session-scope", 1);
  create_run_for_tests(db, "global-run", "general");
  create_run_for_tests(db, "session-run", "session-scope");
  assert.throws(() => incorporate_input_for_tests(db, "session-input", "global-run"), /input incorporation requires running owner/);
  assert.throws(() => incorporate_input_for_tests(db, "global-input", "session-run"), /input incorporation requires running owner/);
  assert.throws(() => db.exec(`UPDATE inbox_events SET run_id='global-run',incorporated_at=1,
    incorporated_checkpoint_id='checkpoint-session-run' WHERE id='global-input'`), /FOREIGN KEY constraint/);
  assert.throws(() => db.exec(`INSERT INTO checkpoints (id,run_id,step_id,sequence,schema_version,state_json,created_at)
    VALUES ('mixed','global-run','step-session-run',2,1,'{}',0)`), /FOREIGN KEY constraint/);
  assert.throws(() => db.exec(`INSERT INTO jobs (id,kind,scope_id,run_id,dedupe_key,payload_json,schema_version,status,available_at,max_attempts,created_at)
    VALUES ('mixed','session_driver','general','session-run','mixed','{}',1,'queued',0,1,0)`), /FOREIGN KEY constraint/);
  incorporate_input_for_tests(db, "global-input", "global-run");
  incorporate_input_for_tests(db, "session-input", "session-run");
  assert.throws(() => db.exec("UPDATE conversation_scopes SET session_id='session',kind='session' WHERE id='general'"), /immutable conversation scope/);
  assert.throws(() => db.exec("DELETE FROM conversation_scopes WHERE id='general'"), /preserve conversation scope/);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
});

test("General user provenance cannot grant trading tools or authorize a Session decision", (t) => {
  const db = create_database_for_tests(t);
  create_session_for_tests(db);
  create_version_for_tests(db);
  create_input_for_tests(db, "global-input", "general", 1);
  create_run_for_tests(db, "global-run", "general");
  incorporate_input_for_tests(db, "global-input", "global-run");
  create_model_for_tests(db, "global-run", "global-input");
  const call = db.prepare(`INSERT INTO tool_calls
    (id,step_id,model_call_id,input_id,host_call_id,tool_name,args_digest,args_json,status,claim_generation,schema_version,created_at)
    VALUES (?,'step-global-run','model-global-run','global-input',?,?,'digest','{}','running',1,1,0)`);
  for (const tool of ["record_order_confirmation", "record_system_confirmation", "record_binding_confirmation",
    "record_timer_confirmation", "record_fact_attribution", "create_proposal", "register_watch", "record_input_processing", "record_evidence"]) {
    assert.throws(() => call.run(tool, tool, tool), /General has no trading tool capability|evidence tool requires Session Run/);
  }
  for (const tool of ["get_account_facts", "get_health_status", "enqueue_message", "record_general_input_processing"]) {
    call.run(tool, tool, tool);
  }
  assert.throws(() => db.exec(`INSERT INTO proposal_decisions
    (id,request_id,view_id,proposal_id,session_id,input_id,action,outcome,selection_count,first_selected_item_id,principal_json,result_json,schema_version,created_at)
    VALUES ('bad','bad','view','proposal','session','global-input','approve','accepted',1,'version-item','{}','{}',1,0)`), /decision requires authenticated user input/);
  assert.throws(() => db.exec(`INSERT INTO outbox_messages
    (id,scope_id,view_id,dedupe_key,target_snapshot_json,content_json,schema_version,status,next_attempt_at,created_at)
    VALUES ('bad','general','view','bad','{}','{}',1,'queued',0,0)`), /delivery requires a populated view in the same session/);
});

test("evidence links preserve typed targets, a single replacement chain and independent counterevidence", (t) => {
  const db = create_database_for_tests(t);
  create_session_for_tests(db);
  create_version_for_tests(db);
  create_context_for_tests(db, "evidence", "evidence");
  db.exec(`BEGIN IMMEDIATE;
    INSERT INTO context_records (id,kind,session_id,supersedes_id,scope_json,source,revision,content_json,schema_version,created_at)
    VALUES ('correction','correction','session','evidence','{}','test',2,'{}',1,1);
    INSERT INTO context_links (id,source_record_id,relation,target_record_id,created_at)
    VALUES ('replacement-source','correction','derived_from','evidence',1);
    INSERT INTO context_links (id,source_record_id,relation,target_item_id,created_at)
    VALUES ('dependency','correction','depends_on','version-item',1);
    COMMIT;`);
  const successor = db.prepare(`INSERT INTO context_records
    (id,kind,session_id,supersedes_id,scope_json,source,revision,content_json,schema_version,created_at)
    VALUES (?,'correction','session','evidence','{}','test',?,'{}',1,1)`);
  assert.throws(() => successor.run("wrong-revision", 3), /predecessor revision/);
  assert.throws(() => successor.run("competing", 2), /UNIQUE constraint/);
  create_context_for_tests(db, "counter", "correction");
  db.exec(`INSERT INTO context_links (id,source_record_id,relation,target_record_id,created_at)
    VALUES ('counter-link','counter','contradicts','correction',1)`);
  assert.throws(() => db.exec(`INSERT INTO context_links (id,source_record_id,relation,target_record_id,target_item_id,created_at)
    VALUES ('two-targets','counter','supports','evidence','version-item',1)`), /CHECK constraint/);
  assert.throws(() => db.exec(`INSERT INTO context_links (id,source_record_id,relation,target_record_id,created_at)
    VALUES ('missing','counter','supports','missing',1)`), /FOREIGN KEY constraint/);
  assert.throws(() => db.exec(`INSERT INTO context_links (id,source_record_id,relation,target_record_id,created_at)
    VALUES ('duplicate','counter','contradicts','correction',1)`), /UNIQUE constraint/);
  assert.throws(() => db.exec("DELETE FROM context_records WHERE id='correction'"), /append-only context/);
  assert.throws(() => db.exec("DELETE FROM context_links WHERE id='counter-link'"), /preserve context_links history/);
  assert.equal(db.prepare("SELECT count(*) AS n FROM context_records WHERE supersedes_id='evidence'").get()?.n, 1);
});

test("new Episode, attribution and canonical receipt roll back together on fact CAS conflict (SQL only)", (t) => {
  const db = create_database_for_tests(t);
  create_session_for_tests(db);
  create_version_for_tests(db);
  create_context_for_tests(db, "observation", "observation");
  db.exec(`INSERT INTO accounts (id,exchange,network,external_account_id,credential_config_ref,capabilities_json,read_authorization_json,schema_version,created_at)
    VALUES ('account','hyperliquid','testnet','test','test-ref','{}','{}',1,0);
    INSERT INTO fills (id,account_id,exchange_namespace,exchange_fill_id,origin_session_id,attribution_source,price,quantity,observation_id,executed_at,recorded_at)
    VALUES ('fill','account','market','native-fill','session','unresolved','1','2','observation',1,1);`);
  create_run_for_tests(db, "session-run", "session-scope");
  incorporate_input_for_tests(db, "approval-input", "session-run");
  create_model_for_tests(db, "session-run", "approval-input");
  db.exec(`INSERT INTO tool_calls
    (id,step_id,model_call_id,input_id,host_call_id,tool_name,args_digest,args_json,idempotency_key,status,claim_generation,schema_version,created_at)
    VALUES ('attribution-call','step-session-run','model-session-run','approval-input','call','record_fact_attribution','digest','{}','intent-1','running',1,1,1)`);
  const cas = db.prepare(`UPDATE fills SET episode_id='episode',attribution_source='user',attribution_record_id='basis',revision=revision+1
    WHERE id='fill' AND revision=?`);
  for (const expected of [2, 1]) {
    db.exec("BEGIN IMMEDIATE");
    create_context_for_tests(db, "basis", "attribution");
    db.exec(`INSERT INTO trading_episodes
      (id,session_id,system_id,pinned_version_id,status,attribution_record_id,started_at)
      VALUES ('episode','session','system','version','ongoing','basis',1)`);
    if (cas.run(expected).changes !== 1) {
      db.exec("ROLLBACK");
      assert.equal(db.prepare("SELECT count(*) AS n FROM trading_episodes").get()?.n, 0);
      assert.equal(db.prepare("SELECT count(*) AS n FROM context_records WHERE id='basis'").get()?.n, 0);
      assert.equal(db.prepare("SELECT status FROM tool_calls WHERE id='attribution-call'").get()?.status, "running");
      continue;
    }
    db.exec(`UPDATE tool_calls SET status='succeeded',finished_at=2,
      result_json='{"target":{"kind":"episode","episode_ref":"episode","disposition":"created"}}' WHERE id='attribution-call'; COMMIT;`);
  }
  const fill = db.prepare("SELECT origin_session_id,exchange_fill_id,episode_id,revision FROM fills").get();
  assert.equal(fill?.origin_session_id, "session");
  assert.equal(fill?.exchange_fill_id, "native-fill");
  assert.equal(fill?.episode_id, "episode");
  assert.equal(fill?.revision, 2);
  assert.throws(() => db.exec(`INSERT INTO trading_episodes
    (id,session_id,system_id,pinned_version_id,status,attribution_record_id,started_at)
    VALUES ('second','session','system','version','ongoing','basis',2)`), /UNIQUE constraint/);
  db.exec(`INSERT INTO tool_calls
    (id,step_id,model_call_id,input_id,host_call_id,tool_name,args_digest,args_json,canonical_call_id,status,claim_generation,schema_version,created_at,finished_at)
    VALUES ('retry','step-session-run','model-session-run','approval-input','retry','record_fact_attribution','digest','{}','attribution-call','succeeded',1,1,2,2)`);
  assert.equal(db.prepare(`SELECT json_extract(c.result_json,'$.target.episode_ref') AS episode
    FROM tool_calls a JOIN tool_calls c ON c.id=a.canonical_call_id WHERE a.id='retry'`).get()?.episode, "episode");
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
});

test("health choice CAS survives disable and late send receipts; only feature-owned messages can be unpinned", (t) => {
  const db = create_database_for_tests(t);
  db.prepare(`INSERT INTO health_settings VALUES (1,'general',1,1,?,NULL,NULL,0)`).run(target);
  create_health_send_for_tests(db, "send-1", 1);
  create_input_for_tests(db, "disable", "general", 1);
  const choice = db.prepare(`UPDATE health_settings SET desired_enabled=0,revision=revision+1,choice_input_id='disable',updated_at=2 WHERE id=1 AND revision=?`);
  db.exec("BEGIN IMMEDIATE");
  assert.equal(choice.run(1).changes, 1);
  db.exec("COMMIT");
  assert.equal(choice.run(1).changes, 0);
  record_delivery_for_tests(db, "send-1");
  assert.throws(() => db.exec("UPDATE health_settings SET managed_send_id='send-1' WHERE id=1"), /current enabled revision receipt/);
  assert.throws(() => db.exec("UPDATE health_settings SET desired_enabled=1 WHERE id=1"), /health choice requires new revision/);
  assert.throws(() => create_health_send_for_tests(db, "stale-send", 1), /current General setting revision/);
  assert.throws(() => create_health_send_for_tests(db, "disabled-send", 2), /enabled current target/);
  const operation = db.prepare(`INSERT INTO outbox_messages
    (id,scope_id,operation,health_revision,managed_send_id,remote_message_id,dedupe_key,target_snapshot_json,content_json,schema_version,status,next_attempt_at,created_at)
    VALUES (?,'general',?,2,'send-1',?,?,?,'{}',1,'queued',0,2)`);
  operation.run("cleanup", "unpin", "remote-1", "cleanup", target);
  assert.throws(() => operation.run("arbitrary", "unpin", "someone-else", "arbitrary", target), /this feature remote message/);
  assert.throws(() => operation.run("all", "unpinAll", "remote-1", "all", target), /CHECK constraint/);
  assert.throws(() => db.exec("UPDATE outbox_messages SET operation='pin' WHERE id='cleanup'"), /immutable delivery content/);
  db.exec("UPDATE outbox_messages SET status='response_lost' WHERE id='cleanup'");
  assert.equal(db.prepare("SELECT count(*) AS n FROM outbox_messages WHERE health_revision IS NOT NULL AND status='response_lost'").get()?.n, 1);
  assert.equal(db.prepare("SELECT desired_enabled FROM health_settings").get()?.desired_enabled, 0);
  assert.equal(db.prepare("SELECT result_remote_message_id FROM outbox_messages WHERE id='send-1'").get()?.result_remote_message_id, "remote-1");
  assert.throws(() => db.exec("DELETE FROM health_settings"), /preserve health user choice/);
});

test("health enable and update retain operation receipts and reject non-General user evidence", (t) => {
  const db = create_database_for_tests(t);
  create_session_for_tests(db);
  db.prepare("INSERT INTO health_settings VALUES (1,'general',1,0,?,NULL,NULL,0)").run(target);
  create_input_for_tests(db, "session-choice", "session-scope", 1);
  assert.throws(() => db.exec(`UPDATE health_settings SET revision=2,desired_enabled=1,choice_input_id='session-choice' WHERE revision=1`), /fresh authenticated General input/);
  create_input_for_tests(db, "enable", "general", 1);
  db.exec(`BEGIN IMMEDIATE; UPDATE health_settings SET revision=2,desired_enabled=1,choice_input_id='enable' WHERE revision=1; COMMIT;`);
  create_health_send_for_tests(db, "send-current", 2);
  record_delivery_for_tests(db, "send-current");
  assert.equal(db.prepare("UPDATE health_settings SET managed_send_id='send-current' WHERE revision=2 AND desired_enabled=1").run().changes, 1);
  for (const operation of ["pin", "edit"]) {
    db.prepare(`INSERT INTO outbox_messages
      (id,scope_id,operation,health_revision,managed_send_id,remote_message_id,dedupe_key,target_snapshot_json,content_json,schema_version,status,next_attempt_at,created_at)
      VALUES (?,'general',?,2,'send-current','remote-1',?,?,'{"content":"health"}',1,'queued',0,2)`)
      .run(operation, operation, operation, target);
    db.prepare("UPDATE outbox_messages SET status='sent',delivery_result_json=?,finished_at=3 WHERE id=?")
      .run(JSON.stringify({ operation }), operation);
  }
  assert.equal(db.prepare("SELECT count(*) AS n FROM outbox_messages WHERE status='sent'").get()?.n, 3);
  assert.throws(() => db.exec("UPDATE outbox_messages SET delivery_result_json='{}' WHERE id='edit'"), /preserve channel receipt/);
  create_input_for_tests(db, "disable-again", "general", 2);
  db.exec("UPDATE health_settings SET revision=3,desired_enabled=0,choice_input_id='disable-again' WHERE revision=2");
  assert.equal(db.prepare("UPDATE health_settings SET managed_send_id='send-current' WHERE revision=2 AND desired_enabled=1").run().changes, 0);
  assert.equal(db.prepare("SELECT desired_enabled FROM health_settings").get()?.desired_enabled, 0);
});

test("evidence requires a same-Run incorporated input and accepts Watch without granting approval", (t) => {
  const db = create_database_for_tests(t);
  create_session_for_tests(db);
  create_run_for_tests(db, "session-run", "session-scope");
  create_input_for_tests(db, "user-input", "session-scope", 1);
  db.exec(`INSERT INTO inbox_events
    (id,scope_id,source,source_event_id,kind,seq,payload_json,schema_version,received_at,semantic_status)
    VALUES ('watch-input','session-scope','watch','event','watch',2,'{"observation":"revision changed"}',1,0,'pending')`);
  const call = db.prepare(`INSERT INTO tool_calls
    (id,step_id,model_call_id,input_id,host_call_id,tool_name,args_digest,args_json,status,claim_generation,schema_version,created_at)
    VALUES (?,'step-session-run',?,?,?,?, 'digest','{}','running',1,1,0)`);
  assert.throws(() => call.run("missing", null, null, "missing", "record_evidence"), /tool requires a durable host input/);
  assert.throws(() => call.run("pending", null, "watch-input", "pending", "record_evidence"), /host input must be incorporated/);
  create_input_for_tests(db, "other-input", "general", 1);
  create_run_for_tests(db, "other-run", "general");
  incorporate_input_for_tests(db, "other-input", "other-run");
  assert.throws(() => call.run("wrong-run", null, "other-input", "wrong-run", "record_evidence"), /host input must be incorporated/);
  incorporate_input_for_tests(db, "user-input", "session-run");
  incorporate_input_for_tests(db, "watch-input", "session-run");
  create_model_for_tests(db, "session-run", "user-input", "model-user");
  call.run("user", "model-user", "user-input", "user", "record_evidence");
  db.exec(`UPDATE tool_calls SET status='succeeded',result_json='{}',finished_at=1 WHERE id='user';
    UPDATE inbox_events SET semantic_status='processed',processed_at=1,processing_json='{"basis":"stored evidence"}' WHERE id='user-input'`);
  create_model_for_tests(db, "session-run", "watch-input", "model-watch");
  call.run("watch", "model-watch", "watch-input", "watch", "record_evidence");
  assert.equal(db.prepare("SELECT count(*) AS n FROM tool_calls WHERE tool_name='record_evidence'").get()?.n, 2);
  assert.equal(db.prepare("SELECT kind FROM inbox_events WHERE id='watch-input'").get()?.kind, "watch");
  assert.throws(() => call.run("approval", "model-watch", "watch-input", "approval", "record_order_confirmation"), /tool requires a current authenticated user input/);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
});

test("evidence business-call aliases preserve one correction and reject changed payloads", (t) => {
  const db = create_database_for_tests(t);
  create_session_for_tests(db);
  create_run_for_tests(db, "session-run", "session-scope");
  create_input_for_tests(db, "evidence-input", "session-scope", 1);
  incorporate_input_for_tests(db, "evidence-input", "session-run");
  create_model_for_tests(db, "session-run", "evidence-input");
  db.exec(`INSERT INTO tool_calls
    (id,step_id,model_call_id,input_id,host_call_id,tool_name,args_digest,args_json,idempotency_key,status,claim_generation,schema_version,created_at)
    VALUES ('evidence-call','step-session-run','model-session-run','evidence-input','host','record_evidence','digest','{}','evidence-intent','running',1,1,0);
    BEGIN IMMEDIATE;`);
  create_context_for_tests(db, "one-correction", "correction");
  db.exec(`UPDATE tool_calls SET status='succeeded',finished_at=1,result_json='{"record_ref":"one-correction"}' WHERE id='evidence-call'; COMMIT;`);
  const alias = db.prepare(`INSERT INTO tool_calls
    (id,step_id,model_call_id,input_id,host_call_id,tool_name,args_digest,args_json,canonical_call_id,status,claim_generation,schema_version,created_at,finished_at)
    VALUES (?,'step-session-run','model-session-run','evidence-input',?,'record_evidence','digest',?,'evidence-call','succeeded',1,1,1,1)`);
  alias.run("retry", "retry", "{}");
  assert.throws(() => alias.run("changed", "changed", '{"changed":true}'), /matching tool and arguments/);
  assert.equal(db.prepare(`SELECT c.result_json FROM tool_calls a JOIN tool_calls c ON c.id=a.canonical_call_id WHERE a.id='retry'`).get()?.result_json, '{"record_ref":"one-correction"}');
  assert.equal(db.prepare("SELECT count(*) AS n FROM context_records WHERE kind='correction'").get()?.n, 1);
  assert.throws(() => db.exec("DELETE FROM tool_calls WHERE id='evidence-call'"), /preserve tool_calls history/);
});

test("complete next_ordinal decision chain and no_delete guards remain enforced", (t) => {
  const db = create_database_for_tests(t);
  create_session_for_tests(db);
  create_version_for_tests(db);
  db.exec(`BEGIN IMMEDIATE;
    INSERT INTO proposal_decisions
      (id,request_id,view_id,proposal_id,session_id,input_id,action,outcome,selection_count,first_selected_item_id,principal_json,result_json,schema_version,created_at)
      VALUES ('incomplete','incomplete','view','proposal','session','approval-input','defer','accepted',2,'version-item','{}','{}',1,1);
    INSERT INTO proposal_decision_items (decision_id,view_id,item_id,proposal_id,session_id,ordinal,selection_count)
      VALUES ('incomplete','view','version-item','proposal','session',0,2);`);
  assert.throws(() => db.exec("COMMIT"), /FOREIGN KEY constraint/);
  db.exec("ROLLBACK");
  assert.equal(db.prepare("SELECT count(*) AS n FROM proposal_decisions WHERE id='incomplete'").get()?.n, 0);
  assert.throws(() => db.exec("DELETE FROM proposal_decision_items WHERE decision_id='decision'"), /immutable decision membership/);
  assert.throws(() => db.exec("INSERT OR REPLACE INTO trading_systems VALUES ('system','overwrite','draft',0,0)"), /preserve system history/);
  assert.equal(db.prepare("SELECT selection_count FROM proposal_decisions WHERE id='decision'").get()?.selection_count, 1);
});

test("file restart preserves pending health operations and user choice with WAL/FULL/FK guards", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "hrafn-design-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "test.sqlite");
  let db = new DatabaseSync(path);
  try {
    db.exec(schema);
    db.exec("INSERT INTO conversation_scopes VALUES ('general','general',NULL,0)");
    db.prepare("INSERT INTO health_settings VALUES (1,'general',1,1,?,NULL,NULL,0)").run(target);
    create_health_send_for_tests(db, "pending", 1);
    create_input_for_tests(db, "disable", "general", 1);
    db.exec(`BEGIN IMMEDIATE; UPDATE health_settings SET desired_enabled=0,revision=2,choice_input_id='disable',updated_at=1 WHERE revision=1; COMMIT;`);
  } finally {
    db.close();
  }
  db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA recursive_triggers=ON;");
    assert.equal(db.prepare("PRAGMA journal_mode").get()?.journal_mode, "wal");
    assert.equal(db.prepare("PRAGMA synchronous").get()?.synchronous, 2);
    assert.equal(db.prepare("PRAGMA foreign_keys").get()?.foreign_keys, 1);
    assert.equal(db.prepare("PRAGMA recursive_triggers").get()?.recursive_triggers, 1);
    assert.equal(db.prepare("SELECT desired_enabled FROM health_settings").get()?.desired_enabled, 0);
    assert.equal(db.prepare("SELECT status FROM outbox_messages WHERE id='pending'").get()?.status, "queued");
    assert.equal(db.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok");
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
    t.diagnostic(`schema SHA256 ${createHash("sha256").update(schema).digest("hex")}; SQLite ${String(db.prepare("SELECT sqlite_version() AS version").get()?.version)}`);
  } finally {
    db.close();
  }
});

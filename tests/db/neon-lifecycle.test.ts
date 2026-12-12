import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { create_model_for_tests } from "./model-fixtures.js";

const schema = readFileSync(new URL("../../src/store/schema.sql", import.meta.url), "utf8");

function create_database_for_tests(t: TestContext): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(schema);
  db.exec(`INSERT INTO trading_systems VALUES ('system','Test','draft',0,0);
    INSERT INTO trading_sessions (id,system_id,status,route_json,schema_version,created_at)
      VALUES ('session','system','active','{}',1,0);
    INSERT INTO conversation_scopes VALUES ('scope','session','session',0);
    INSERT INTO accounts (id,exchange,network,external_account_id,credential_config_ref,capabilities_json,read_authorization_json,schema_version,created_at)
      VALUES ('account','hyperliquid','testnet','external','test-ref','{}','{}',1,0);`);
  return db;
}

function create_version_for_tests(db: DatabaseSync): void {
  db.exec(`INSERT INTO inbox_events
      (id,scope_id,source,source_event_id,kind,seq,payload_json,principal_json,schema_version,received_at,semantic_status)
      VALUES ('approval-input','scope','test','approval','user_message',1,'{}','{}',1,0,'pending');
    BEGIN IMMEDIATE;
    INSERT INTO proposals VALUES ('version-proposal','session','draft',0);
    INSERT INTO proposal_items (id,proposal_id,session_id,system_id,kind,intent_json,schema_version,status,created_at)
      VALUES ('version-item','version-proposal','session','system','system_version','{}',1,'proposed',0);
    INSERT INTO proposal_views (id,proposal_id,session_id,revision,display_json,calculation_basis_json,replacement_map_json,schema_version,created_at)
      VALUES ('version-view','version-proposal','session',1,'{}','{}','[]',1,0);
    INSERT INTO proposal_view_items VALUES ('version-view','version-item','version-proposal','session',0);
    UPDATE proposal_views SET sealed_at=0 WHERE id='version-view';
    INSERT INTO proposal_decisions
      (id,request_id,view_id,proposal_id,session_id,input_id,action,outcome,selection_count,first_selected_item_id,principal_json,result_json,schema_version,created_at)
      VALUES ('version-decision','version-request','version-view','version-proposal','session','approval-input','approve','accepted',1,'version-item','{}','{}',1,0);
    INSERT INTO proposal_decision_items (decision_id,view_id,item_id,proposal_id,session_id,ordinal,selection_count)
      VALUES ('version-decision','version-view','version-item','version-proposal','session',0,1);
    UPDATE proposal_items SET approval_decision_id='version-decision',approved_view_id='version-view',status='approved' WHERE id='version-item';
    INSERT INTO system_versions VALUES ('version','system',1,1,'{}','{}','version-item',0);
    COMMIT;`);
}

function create_context_for_tests(db: DatabaseSync, id: string, kind: string): void {
  db.prepare(`INSERT INTO context_records
    (id,kind,session_id,scope_json,source,revision,content_json,schema_version,created_at)
    VALUES (?,?,'session','{}','test',1,'{}',1,0)`).run(id, kind);
}

function create_watch_for_tests(db: DatabaseSync, id: string, condition: string): void {
  db.prepare(`INSERT INTO watches
    (id,session_id,system_id,pinned_version_id,kind,intent_json,scope_json,registration_json,capability_status,status,schema_version,created_at)
    VALUES (?,'session','system','version','observation',?,'{"kind":"session","session_ref":"session"}',
      '{"state":"pending"}','unverified','pending',1,0)`)
    .run(id, JSON.stringify({ condition }));
}

function build_background_product_for_tests(product: string): Record<string, unknown> {
  if (product === "message_summary") {
    return { kind: product, sources: [{ message_ref: "source-message" }], content: "summary" };
  }
  return { kind: product, sources: [{ record_ref: "source", revision: 1 }], target: { kind: "create" },
    ...(product === "recap" ? { episode_refs: ["episode"] } : {}), content: "summary" };
}

function create_background_job_for_tests(db: DatabaseSync, id: string, kind: string, product: string): void {
  const { content: _content, ...authorized } = build_background_product_for_tests(product);
  db.prepare(`INSERT INTO jobs
    (id,kind,scope_id,dedupe_key,payload_json,schema_version,status,available_at,claim_generation,lease_owner,lease_expires_at,max_attempts,created_at)
    VALUES (?,?,'scope',?,?,1,'running',0,1,'worker',100,1,0)`)
    .run(id, kind, id, JSON.stringify({ job_kind: kind, product_kind: product, authorized }));
  db.prepare(`INSERT INTO agent_steps
    (id,background_job_id,step_index,kind,status,tool_call_refs_json,schema_version,created_at)
    VALUES (?,?,0,'context','running','{}',1,0)`).run(`step-${id}`, id);
}

test("remove ETH and SOL preserves BTC identity, supersession map and a nonempty sealed view (SQL transaction)", (t) => {
  const db = create_database_for_tests(t);
  db.exec("INSERT INTO proposals VALUES ('proposal','session','presented',0)");
  const item = db.prepare(`INSERT INTO proposal_items
    (id,proposal_id,session_id,system_id,account_id,kind,intent_json,schema_version,status,created_at)
    VALUES (?,'proposal','session','system','account','order',?,1,'proposed',0)`);
  for (const market of ["BTC", "ETH", "SOL"]) item.run(market, JSON.stringify({ market }));
  db.exec(`INSERT INTO proposal_views (id,proposal_id,session_id,revision,display_json,calculation_basis_json,replacement_map_json,schema_version,created_at)
      VALUES ('old-view','proposal','session',1,'{}','{}','[]',1,0);
    INSERT INTO proposal_view_items VALUES ('old-view','BTC','proposal','session',0),
      ('old-view','ETH','proposal','session',1),('old-view','SOL','proposal','session',2);
    UPDATE proposal_views SET sealed_at=0 WHERE id='old-view';`);
  const map = [{ kind: "remove", old_item_refs: ["ETH", "SOL"], new_item_refs: [] }];
  // This conditional INSERT is a storage-level current-view CAS, not a handler.
  const view = db.prepare(`INSERT INTO proposal_views
    (id,proposal_id,session_id,revision,display_json,calculation_basis_json,replacement_map_json,schema_version,created_at)
    SELECT ?,'proposal','session',2,'{"items":["BTC"]}','{}',?,1,1
    WHERE ?=(SELECT id FROM proposal_views WHERE proposal_id='proposal' AND sealed_at IS NOT NULL ORDER BY revision DESC LIMIT 1)`);
  db.exec("BEGIN IMMEDIATE");
  assert.equal(view.run("stale-view", JSON.stringify(map), "not-current").changes, 0);
  assert.equal(view.run("new-view", JSON.stringify(map), "old-view").changes, 1);
  db.exec(`INSERT INTO proposal_view_items VALUES ('new-view','BTC','proposal','session',0);
    UPDATE proposal_items SET status='superseded',superseded_by_view_id='new-view' WHERE id IN ('ETH','SOL');
    UPDATE proposal_views SET sealed_at=1 WHERE id='new-view';
    COMMIT;`);
  assert.deepEqual(db.prepare("SELECT item_id FROM proposal_view_items WHERE view_id='new-view'").all().map((r) => r.item_id), ["BTC"]);
  assert.deepEqual(db.prepare("SELECT id,status,superseded_by_view_id FROM proposal_items ORDER BY id").all().map((r) => ({ ...r })), [
    { id: "BTC", status: "proposed", superseded_by_view_id: null },
    { id: "ETH", status: "superseded", superseded_by_view_id: "new-view" },
    { id: "SOL", status: "superseded", superseded_by_view_id: "new-view" },
  ]);
  assert.deepEqual(JSON.parse(String(db.prepare("SELECT replacement_map_json FROM proposal_views WHERE id='new-view'").get()?.replacement_map_json)), map);
  assert.equal(db.prepare("SELECT count(*) AS n FROM proposal_decisions").get()?.n, 0);
  assert.equal(db.prepare("SELECT count(*) AS n FROM order_attempts").get()?.n, 0);
  assert.throws(() => db.exec("DELETE FROM proposal_items WHERE id='ETH'"), /preserve proposal intent/);
  db.exec(`BEGIN IMMEDIATE;
    INSERT INTO proposal_views (id,proposal_id,session_id,revision,display_json,calculation_basis_json,replacement_map_json,schema_version,created_at)
      VALUES ('empty-view','proposal','session',3,'{}','{}','[]',1,2);`);
  assert.throws(() => db.exec("UPDATE proposal_views SET sealed_at=2 WHERE id='empty-view'"), /seal requires populated view/);
  db.exec("ROLLBACK");
  assert.equal(db.prepare("SELECT count(*) AS n FROM proposal_views WHERE id='empty-view'").get()?.n, 0);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
});

test("ordinary Watch replacement and cancellation persist atomic revision changes without changing intent", (t) => {
  const db = create_database_for_tests(t);
  create_version_for_tests(db);
  create_watch_for_tests(db, "old-watch", "BTC above 100");
  db.exec(`INSERT INTO agent_runs
      (id,scope_id,status,claim_generation,lease_owner,lease_expires_at,created_at,started_at)
      VALUES ('run','scope','running',1,'worker',100,0,0);
    INSERT INTO agent_steps (id,run_id,step_index,kind,status,tool_call_refs_json,schema_version,created_at)
      VALUES ('step-run','run',0,'tool','running','{}',1,0);
    INSERT INTO checkpoints (id,run_id,step_id,sequence,schema_version,state_json,created_at)
      VALUES ('incorporation','run','step-run',1,1,'{}',0);
    UPDATE inbox_events SET run_id='run',incorporated_at=0,incorporated_checkpoint_id='incorporation'
      WHERE id='approval-input';`);
  create_model_for_tests(db, "run", "approval-input");
  const call = db.prepare(`INSERT INTO tool_calls
    (id,step_id,model_call_id,input_id,host_call_id,tool_name,args_digest,args_json,status,claim_generation,schema_version,created_at)
    VALUES (?,'step-run','model-run','approval-input',?,?,'fixture-digest',?,'running',1,1,0)`);
  const replacementArgs = { kind: "observation", watch_ref: "old-watch", expected_revision: 1,
    draft: { kind: "observation", system_version_ref: "version", scope: { kind: "session", session_ref: "session" },
      condition: "BTC above 200", purpose: "Updated observation" }, reason: "Updated condition" };
  const replacementReceipt = { kind: "accepted", value: { previous_watch_ref: "old-watch", previous_revision: 2,
    watch_ref: "new-watch", revision: 1, registration: "pending" } };
  const replace = db.prepare(`UPDATE watches SET status='superseded',finished_at=1,revision=revision+1,
    registration_json='{"state":"superseded","replacement_watch_ref":"new-watch"}'
    WHERE id='old-watch' AND session_id='session' AND kind='observation' AND revision=? AND status IN ('pending','active','interrupted')`);
  db.exec("BEGIN IMMEDIATE");
  call.run("failed-replace", "failed-replace", "replace_watch", JSON.stringify({ ...replacementArgs, expected_revision: 2 }));
  create_watch_for_tests(db, "rolled-back-watch", "BTC above 200");
  assert.equal(replace.run(2).changes, 0);
  db.exec("ROLLBACK");
  assert.equal(db.prepare("SELECT count(*) AS n FROM watches WHERE id='rolled-back-watch'").get()?.n, 0);
  assert.equal(db.prepare("SELECT count(*) AS n FROM tool_calls WHERE id='failed-replace'").get()?.n, 0);
  assert.equal(db.prepare("SELECT count(*) AS n FROM tool_calls WHERE tool_name='replace_watch' AND status='succeeded'").get()?.n, 0);
  assert.equal(db.prepare("SELECT revision FROM watches WHERE id='old-watch'").get()?.revision, 1);
  db.exec("BEGIN IMMEDIATE");
  call.run("replace-call", "replace-call", "replace_watch", JSON.stringify(replacementArgs));
  create_watch_for_tests(db, "new-watch", "BTC above 200");
  assert.equal(replace.run(1).changes, 1);
  db.prepare("UPDATE tool_calls SET status='succeeded',finished_at=1,result_json=? WHERE id='replace-call'")
    .run(JSON.stringify(replacementReceipt));
  db.exec("COMMIT");
  const storedReplacement = db.prepare("SELECT status,result_json,model_call_id,input_id FROM tool_calls WHERE id='replace-call'").get();
  assert.equal(storedReplacement?.status, "succeeded");
  assert.equal(storedReplacement?.model_call_id, "model-run");
  assert.equal(storedReplacement?.input_id, "approval-input");
  assert.deepEqual(JSON.parse(String(storedReplacement?.result_json)), replacementReceipt);
  assert.equal(replace.run(1).changes, 0);
  assert.equal(db.prepare("SELECT status FROM watches WHERE id='new-watch'").get()?.status, "pending");
  assert.equal(db.prepare("SELECT json_extract(registration_json,'$.state') AS state FROM watches WHERE id='new-watch'").get()?.state, "pending");
  assert.throws(() => db.exec("UPDATE watches SET intent_json='{}',revision=revision+1 WHERE id='old-watch'"), /replace watch to change its intent/);
  db.exec(`UPDATE watches SET status='active',capability_status='available',revision=revision+1,
      registration_json='{"state":"registered","registration_ref":"adapter-receipt"}' WHERE id='new-watch' AND revision=1;`);
  const cancel = db.prepare(`UPDATE watches SET status='cancelled',finished_at=2,revision=revision+1,
    registration_json='{"state":"cancelled","reason":"observation no longer needed"}'
    WHERE id='new-watch' AND session_id=? AND kind='observation' AND revision=?`);
  assert.equal(cancel.run("other-session", 2).changes, 0);
  assert.equal(cancel.run("session", 1).changes, 0);
  db.exec("BEGIN IMMEDIATE");
  call.run("cancel-call", "cancel-call", "cancel_watch", JSON.stringify({ kind: "observation", watch_ref: "new-watch",
    expected_revision: 2, reason: "Observation no longer needed" }));
  assert.equal(cancel.run("session", 2).changes, 1);
  db.exec(`UPDATE tool_calls SET status='succeeded',finished_at=2,
    result_json='{"kind":"accepted","value":{"watch_ref":"new-watch","revision":3,"status":"cancelled"}}'
    WHERE id='cancel-call'; COMMIT;`);
  assert.equal(db.prepare("SELECT status FROM watches WHERE id='new-watch'").get()?.status, "cancelled");
  assert.deepEqual(db.prepare("SELECT model_call_id,input_id FROM tool_calls WHERE id IN ('replace-call','cancel-call')").all()
    .map((row) => ({ ...row })), [
      { model_call_id: "model-run", input_id: "approval-input" },
      { model_call_id: "model-run", input_id: "approval-input" },
    ]);
  assert.equal(db.prepare("SELECT json_extract(result_json,'$.value.status') AS status FROM tool_calls WHERE id='cancel-call'").get()?.status, "cancelled");
  assert.equal(db.prepare("SELECT intent_json FROM watches WHERE id='old-watch'").get()?.intent_json, '{"condition":"BTC above 100"}');
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
});

test("core can invalidate an obsolete ordinary Watch without fabricating a user input or model call", (t) => {
  const db = create_database_for_tests(t);
  create_version_for_tests(db);
  create_watch_for_tests(db, "obsolete-watch", "obsolete version condition");
  const inputCount = db.prepare("SELECT count(*) AS n FROM inbox_events").get()?.n;
  db.exec(`BEGIN IMMEDIATE;
    UPDATE watches SET status='superseded',finished_at=1,revision=revision+1,
      registration_json='{"state":"invalidated","reason":"system_version_obsolete","observed_revision":1}'
      WHERE id='obsolete-watch' AND kind='observation' AND revision=1;
    COMMIT;`);
  assert.equal(db.prepare("SELECT status FROM watches WHERE id='obsolete-watch'").get()?.status, "superseded");
  assert.equal(db.prepare("SELECT count(*) AS n FROM inbox_events").get()?.n, inputCount);
  assert.equal(db.prepare("SELECT count(*) AS n FROM tool_calls").get()?.n, 0);
  assert.equal(db.prepare("SELECT count(*) AS n FROM agent_runs").get()?.n, 0);
});

test("discussion Timer storage requires its own approved item and preserves the approved intent", (t) => {
  const db = create_database_for_tests(t);
  create_version_for_tests(db);
  db.exec(`INSERT INTO proposals VALUES ('timer-proposal','session','draft',0);
    INSERT INTO proposal_items (id,proposal_id,session_id,system_id,kind,intent_json,schema_version,status,created_at)
      VALUES ('timer-item','timer-proposal','session','system','discussion_timer','{"due_at_ms":100}',1,'proposed',0);
    INSERT INTO proposal_views (id,proposal_id,session_id,revision,display_json,calculation_basis_json,replacement_map_json,schema_version,created_at)
      VALUES ('timer-view','timer-proposal','session',1,'{}','{}','[]',1,0);
    INSERT INTO proposal_view_items VALUES ('timer-view','timer-item','timer-proposal','session',0);
    UPDATE proposal_views SET sealed_at=0 WHERE id='timer-view';`);
  const timer = db.prepare(`INSERT INTO watches
    (id,session_id,system_id,pinned_version_id,proposal_id,kind,approval_item_id,intent_json,scope_json,registration_json,capability_status,status,next_due_at,timezone,schema_version,created_at)
    VALUES (?,'session','system','version','timer-proposal','discussion_timer',?,'{"due_at_ms":100}','{}','{}','available','active',100,'UTC',1,0)`);
  assert.throws(() => timer.run("unapproved", "timer-item"), /timer requires separate timer approval/);
  assert.throws(() => timer.run("wrong-kind", "version-item"), /timer requires separate timer approval/);
  db.exec(`BEGIN IMMEDIATE;
    INSERT INTO proposal_decisions
      (id,request_id,view_id,proposal_id,session_id,input_id,action,outcome,selection_count,first_selected_item_id,principal_json,result_json,schema_version,created_at)
      VALUES ('timer-decision','timer-request','timer-view','timer-proposal','session','approval-input','approve','accepted',1,'timer-item','{}','{}',1,0);
    INSERT INTO proposal_decision_items (decision_id,view_id,item_id,proposal_id,session_id,ordinal,selection_count)
      VALUES ('timer-decision','timer-view','timer-item','timer-proposal','session',0,1);
    UPDATE proposal_items SET approval_decision_id='timer-decision',approved_view_id='timer-view',status='approved' WHERE id='timer-item';
    COMMIT;`);
  timer.run("timer", "timer-item");
  assert.throws(() => db.exec("UPDATE watches SET intent_json='{\"due_at_ms\":200}',revision=revision+1 WHERE id='timer'"), /replace watch to change its intent/);
  db.exec("UPDATE watches SET status='cancelled',finished_at=1,revision=revision+1 WHERE id='timer' AND revision=1");
  assert.equal(db.prepare("SELECT approval_item_id FROM watches WHERE id='timer'").get()?.approval_item_id, "timer-item");
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
});

for (const product of ["recap", "summary", "memory", "message_summary"]) {
  test(`fixed background result entry can store an authorized ${product} product and receipt`, (t) => {
    const db = create_database_for_tests(t);
    create_context_for_tests(db, "source", "observation");
    if (product === "recap") {
      create_version_for_tests(db);
      create_context_for_tests(db, "episode-start", "attribution");
      create_context_for_tests(db, "episode-end", "observation");
      db.exec(`INSERT INTO trading_episodes
        (id,session_id,system_id,pinned_version_id,status,attribution_record_id,closure_record_id,started_at,finished_at)
        VALUES ('episode','session','system','version','ended','episode-start','episode-end',0,1)`);
    } else if (product === "message_summary") {
      db.exec(`INSERT INTO outbox_messages
        (id,scope_id,dedupe_key,target_snapshot_json,content_json,schema_version,status,next_attempt_at,created_at)
        VALUES ('source-message','scope','source-message','{}','{"content":"source"}',1,'queued',0,0)`);
    }
    const jobKind = product === "recap" ? "recap" : "context_compaction";
    create_background_job_for_tests(db, "job", jobKind, product);
    db.exec("BEGIN IMMEDIATE");
    db.prepare(`INSERT INTO tool_calls
      (id,step_id,host_call_id,tool_name,args_digest,args_json,status,claim_generation,schema_version,created_at)
      VALUES ('result-call','step-job','result','submit_background_result','digest',?,'running',1,1,0)`)
      .run(JSON.stringify(build_background_product_for_tests(product)));
    let receipt: object;
    if (product === "message_summary") {
      db.exec(`INSERT INTO outbox_messages
        (id,scope_id,dedupe_key,target_snapshot_json,content_json,schema_version,status,next_attempt_at,created_at)
        VALUES ('product','scope','job-product','{}','{"content":"summary"}',1,'queued',0,0)`);
      receipt = { kind: "message", message_ref: "product" };
    } else {
      create_context_for_tests(db, "product", product);
      db.exec(`INSERT INTO context_links (id,source_record_id,relation,target_record_id,created_at)
        VALUES ('source-link','product','derived_from','source',0)`);
      receipt = { kind: "context_record", record_ref: "product", revision: 1 };
    }
    db.prepare("UPDATE tool_calls SET status='succeeded',finished_at=1,result_json=? WHERE id='result-call'")
      .run(JSON.stringify(receipt));
    db.exec("COMMIT");
    const saved = db.prepare("SELECT tool_name,input_id,model_call_id,status,result_json FROM tool_calls").get();
    assert.equal(saved?.tool_name, "submit_background_result");
    assert.equal(saved?.input_id, null);
    assert.equal(saved?.model_call_id, null);
    assert.equal(saved?.status, "succeeded");
    assert.deepEqual(JSON.parse(String(saved?.result_json)), receipt);
    assert.throws(() => db.exec("UPDATE tool_calls SET tool_name='record_memory' WHERE id='result-call'"), /immutable technical\/business call identity/);
    assert.throws(() => db.exec("UPDATE jobs SET payload_json='{}' WHERE id='job'"), /immutable background authorization/);
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  });
}

test("background owners reject ordinary and unknown tools; Runs reject the fixed background entry", (t) => {
  const db = create_database_for_tests(t);
  create_background_job_for_tests(db, "job", "context_compaction", "memory");
  const call = db.prepare(`INSERT INTO tool_calls
    (id,step_id,host_call_id,tool_name,args_digest,args_json,status,claim_generation,schema_version,created_at)
    VALUES (?,? ,?,?,'digest',?,'running',1,1,0)`);
  for (const tool of ["create_proposal", "register_watch", "record_memory", "enqueue_message", "unknown_tool"]) {
    assert.throws(() => call.run(tool, "step-job", tool, tool, "{}"), /background owner only permits submit_background_result/);
  }
  assert.throws(() => call.run("wrong-product", "step-job", "wrong-product", "submit_background_result", '{"kind":"summary"}'), /authorized background owner and product/);
  db.exec(`INSERT INTO agent_runs (id,scope_id,status,created_at) VALUES ('run','scope','queued',0);
    INSERT INTO agent_steps (id,run_id,step_index,kind,status,tool_call_refs_json,schema_version,created_at)
      VALUES ('run-step','run',0,'tool','running','{}',1,0);`);
  assert.throws(() => call.run("run-forgery", "run-step", "forged", "submit_background_result", '{"kind":"memory"}'), /authorized background owner and product/);
  assert.throws(() => create_background_job_for_tests(db, "wrong-job", "recap", "memory"), /background Job product must match its fixed purpose/);
  assert.throws(() => create_background_job_for_tests(db, "wrong-compaction", "context_compaction", "recap"), /background Job product must match its fixed purpose/);
  assert.equal(db.prepare("SELECT count(*) AS n FROM tool_calls").get()?.n, 0);
});

test("external Order and Fill acquire their first Session attribution without becoming hrafn submissions", (t) => {
  const db = create_database_for_tests(t);
  create_context_for_tests(db, "observation", "observation");
  db.exec(`INSERT INTO orders
      (id,account_id,exchange_namespace,exchange_order_id,attribution_source,status,last_observation_id,schema_version,recorded_at)
      VALUES ('order','account','market','native-order','unresolved','open','observation',1,0);
    INSERT INTO fills
      (id,account_id,exchange_namespace,exchange_fill_id,order_id,attribution_source,price,quantity,observation_id,executed_at,recorded_at)
      VALUES ('fill','account','market','native-fill','order','unresolved','1','2','observation',0,0);`);
  assert.equal(db.prepare("SELECT origin_session_id FROM orders").get()?.origin_session_id, null);
  assert.equal(db.prepare("SELECT origin_session_id FROM fills").get()?.origin_session_id, null);
  db.exec("BEGIN IMMEDIATE");
  create_context_for_tests(db, "review", "attribution");
  db.exec(`UPDATE orders SET origin_session_id='session',attribution_source='user',attribution_record_id='review',revision=revision+1
      WHERE id='order' AND origin_session_id IS NULL AND revision=1;
    UPDATE fills SET origin_session_id='session',attribution_source='user',attribution_record_id='review',revision=revision+1
      WHERE id='fill' AND origin_session_id IS NULL AND revision=1;
    COMMIT;`);
  const order = db.prepare("SELECT origin_session_id,attempt_id,exchange_order_id,attribution_source FROM orders").get();
  assert.deepEqual({ ...order }, { origin_session_id: "session", attempt_id: null, exchange_order_id: "native-order", attribution_source: "user" });
  const fill = db.prepare("SELECT origin_session_id,order_id,exchange_fill_id,attribution_source FROM fills").get();
  assert.deepEqual({ ...fill }, { origin_session_id: "session", order_id: "order", exchange_fill_id: "native-fill", attribution_source: "user" });
  assert.equal(db.prepare("SELECT count(*) AS n FROM order_attempts").get()?.n, 0);
  assert.equal(db.prepare("SELECT count(*) AS n FROM proposal_decisions").get()?.n, 0);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
});

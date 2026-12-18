import "./design-gaps.test.js";
import "./neon-active.test.js";
import "./neon-lifecycle.test.js";
import { create_model_for_tests } from "./model-fixtures.js";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";

const schema = readFileSync(new URL("../../src/store/schema.sql", import.meta.url), "utf8");

function create_database_for_tests(t: TestContext): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(schema);
  return db;
}

function create_session_for_tests(db: DatabaseSync): void {
  db.exec(`
    INSERT INTO trading_systems VALUES ('system', 'Test', 'draft', 0, 0);
    INSERT INTO trading_sessions
      (id, system_id, status, route_json, schema_version, created_at)
      VALUES ('session', 'system', 'active', '{}', 1, 0);
    INSERT INTO conversation_scopes VALUES ('session', 'session', 'session', 0);
  `);
}

function create_job_for_tests(db: DatabaseSync, id: string, kind: string, product: string): void {
  db.prepare(`INSERT INTO jobs
    (id, kind, scope_id, dedupe_key, payload_json, schema_version,
     status, available_at, max_attempts, created_at)
    VALUES (?, ?, 'session', ?, ?, 1, 'queued', 0, 1, 0)`)
    .run(id, kind, id, JSON.stringify({ product_kind: product }));
}

function create_background_step_for_tests(db: DatabaseSync, job: string): void {
  db.prepare(`INSERT INTO agent_steps
    (id, background_job_id, step_index, kind, status, tool_call_refs_json, schema_version, created_at)
    VALUES (?, ?, 0, 'context', 'running', '{}', 1, 0)`).run(`step-${job}`, job);
}

test("bootstrap creates exactly 42 STRICT tables without REAL columns and enables connection guards", (t) => {
  const db = create_database_for_tests(t);
  const tables = db.prepare(`SELECT name, strict FROM pragma_table_list
    WHERE schema = 'main' AND type = 'table' AND name NOT LIKE 'sqlite_%'`).all();
  assert.equal(tables.length, 42);
  const persistence = readFileSync(new URL("../../docs/PERSISTENCE.md", import.meta.url), "utf8");
  const documentedTables = [...persistence.matchAll(/^\| ([a-z_]+) \|/gm)].map((match) => match[1]);
  assert.deepEqual(tables.map((table) => table.name).sort(), documentedTables.sort());
  const deletionGuards = db.prepare(`SELECT tbl_name FROM sqlite_schema
    WHERE type='trigger' AND sql LIKE '%BEFORE DELETE%'`).all();
  assert.deepEqual(deletionGuards.map((guard) => guard.tbl_name).sort(), tables.map((table) => table.name).sort());
  for (const table of tables) {
    assert.equal(table.strict, 1, String(table.name));
    assert.ok(typeof table.name === "string");
    const columns = db.prepare("SELECT name, type FROM pragma_table_info(?)").all(table.name);
    assert.ok(columns.every((column) => column.type !== "REAL"), String(table.name));
    for (const column of columns) {
      if (String(column.name).endsWith("_at")) assert.equal(column.type, "INTEGER");
      if (["price", "quantity", "filled_quantity", "fee", "cost"].includes(String(column.name))) {
        assert.equal(column.type, "TEXT");
      }
    }
  }
  assert.equal(db.prepare("PRAGMA foreign_keys").get()?.foreign_keys, 1);
  assert.equal(db.prepare("PRAGMA recursive_triggers").get()?.recursive_triggers, 1);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
});

test("preferences preserve scope, versions and immutable request receipts", (t) => {
  const db = create_database_for_tests(t);
  create_session_for_tests(db);
  const insert = db.prepare("INSERT INTO preferences (scope_key,session_id,version,language,timezone) VALUES (?, ?, ?, ?, ?)");
  insert.run("global", null, 1, "fr-FR", null);
  insert.run("session", "session", 1, null, "Europe/Paris");
  assert.throws(() => insert.run("other", "session", 1, null, null), /CHECK constraint failed/);
  assert.throws(() => insert.run("unknown", "unknown", 1, null, null), /FOREIGN KEY constraint failed/);
  assert.throws(() => db.exec("UPDATE preferences SET version=0"), /CHECK constraint failed/);
  assert.throws(() => db.exec("UPDATE preferences SET ordinary_reminders=2"), /CHECK constraint failed/);
  assert.throws(() => db.exec("DELETE FROM preferences"), /preserve preference version/);

  const receipt = db.prepare("INSERT INTO preference_requests VALUES (?, ?, ?)");
  receipt.run("request", "a".repeat(64), 1);
  assert.throws(() => receipt.run("request", "b".repeat(64), 1), /UNIQUE constraint failed/);
  assert.throws(() => receipt.run("invalid", "short", 1), /CHECK constraint failed/);
  assert.throws(() => db.exec("UPDATE preference_requests SET version=2"), /immutable preference request/);
  assert.throws(() => db.exec("DELETE FROM preference_requests"), /preserve preference request/);

  const history = db.prepare(`INSERT INTO preference_changes
    (scope_key,version,expected_version,request_id,action,key,previous_value,language,timezone,changed_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  assert.throws(() => history.run("global", 1, 0, "missing", "set", "language", null, "fr-FR", null, 0), /does not match write/);
  assert.throws(() => history.run("global", 1, 0, "request", "set", "language", null, "de", null, 0), /does not match write/);
  assert.throws(() => history.run("global", 1, 0, "request", "clear", "language", null, "fr-FR", null, 0), /CHECK constraint failed/);
  assert.throws(() => history.run("global", 1, 0, "request", "set", "model", null, "fr-FR", null, 0), /CHECK constraint failed/);
  history.run("global", 1, 0, "request", "set", "language", null, "fr-FR", null, 0);
  assert.throws(() => history.run("session", 1, 0, "request", "set", "timezone", null, null, "Europe/Paris", 0), /UNIQUE constraint failed/);
  assert.throws(() => db.exec("UPDATE preference_changes SET changed_at=1"), /immutable preference change/);
  assert.throws(() => db.exec("DELETE FROM preference_changes"), /preserve preference change/);
  assert.throws(() => db.exec("INSERT OR REPLACE INTO preference_changes SELECT * FROM preference_changes"), /preserve preference change/);
});

test("all six proposal item kinds persist, while legacy account_binding is rejected", (t) => {
  const db = create_database_for_tests(t);
  create_session_for_tests(db);
  db.exec(`
    INSERT INTO accounts
      (id, exchange, network, external_account_id, credential_config_ref,
       capabilities_json, read_authorization_json, schema_version, created_at)
      VALUES ('account', 'hyperliquid', 'testnet', 'external', 'test-ref', '{}', '{}', 1, 0);
    INSERT INTO proposals VALUES ('proposal', 'session', 'draft', 0);
  `);
  const insert = db.prepare(`INSERT INTO proposal_items
    (id, proposal_id, session_id, system_id, account_id, kind, intent_json,
     schema_version, status, created_at)
    VALUES (?, 'proposal', 'session', 'system', 'account', ?, '{}', 1, 'proposed', 0)`);
  const kinds = ["order", "system_version", "account_bind", "account_unbind", "discussion_timer", "arrangement"];
  for (const kind of kinds) insert.run(kind, kind);
  assert.deepEqual(
    db.prepare("SELECT kind FROM proposal_items ORDER BY kind").all().map((row) => row.kind),
    [...kinds].sort(),
  );
  assert.throws(() => insert.run("legacy", "account_binding"), /CHECK constraint failed/);
  assert.equal(db.prepare("SELECT count(*) AS count FROM proposal_items").get()?.count, 6);
});

for (const product of ["summary", "memory", "message_summary"]) {
  test(`context_compaction can persist a ${product} background step (storage only)`, (t) => {
    const db = create_database_for_tests(t);
    create_session_for_tests(db);
    create_job_for_tests(db, product, "context_compaction", product);
    create_background_step_for_tests(db, product);
    const row = db.prepare(`SELECT j.kind, json_extract(j.payload_json, '$.product_kind') AS product,
      s.background_job_id, s.run_id FROM jobs j JOIN agent_steps s ON s.background_job_id = j.id`).get();
    assert.equal(row?.kind, "context_compaction");
    assert.equal(row?.product, product);
    assert.equal(row?.background_job_id, product);
    assert.equal(row?.run_id, null);
  });
}

test("a non-context session_driver job cannot own a background step", (t) => {
  const db = create_database_for_tests(t);
  create_session_for_tests(db);
  create_job_for_tests(db, "driver", "session_driver", "summary");
  assert.throws(() => create_background_step_for_tests(db, "driver"), /only context jobs own background agent steps/);
  assert.equal(db.prepare("SELECT count(*) AS count FROM agent_steps").get()?.count, 0);
});

test("record_fact_attribution cannot use a background owner even before host input validation", (t) => {
  const db = create_database_for_tests(t);
  create_session_for_tests(db);
  create_job_for_tests(db, "summary", "context_compaction", "summary");
  create_background_step_for_tests(db, "summary");
  assert.throws(() => db.exec(`INSERT INTO tool_calls
    (id, step_id, host_call_id, tool_name, args_digest, args_json, status,
     claim_generation, schema_version, created_at)
    VALUES ('call', 'step-summary', 'host-call', 'record_fact_attribution',
      'digest', '{}', 'running', 1, 1, 0)`), /background owner only permits submit_background_result/);
  assert.equal(db.prepare("SELECT count(*) AS count FROM tool_calls").get()?.count, 0);
});

for (const scenario of [
  { name: "accepts an incorporated authenticated user message", kind: "user_message", incorporated: true, rejection: null },
  { name: "rejects an incorporated Watch event", kind: "watch", incorporated: true, rejection: /tool requires a current authenticated user input/ },
  { name: "rejects a user message not incorporated into its Run", kind: "user_message", incorporated: false, rejection: /host input must be incorporated in the tool step owner Run/ },
]) {
  test(`record_fact_attribution ${scenario.name} (storage only)`, (t) => {
    const db = create_database_for_tests(t);
    create_session_for_tests(db);
    db.exec(`
      INSERT INTO agent_runs
        (id, scope_id, status, claim_generation, lease_owner, lease_expires_at, created_at, started_at)
        VALUES ('run', 'session', 'running', 1, 'worker', 100, 0, 0);
      INSERT INTO agent_steps
        (id, run_id, step_index, kind, status, tool_call_refs_json, schema_version, created_at)
        VALUES ('step-run', 'run', 0, 'tool', 'running', '{}', 1, 0);
      INSERT INTO checkpoints
        (id, run_id, step_id, sequence, schema_version, state_json, created_at)
        VALUES ('checkpoint', 'run', 'step-run', 1, 1, '{}', 0);
    `);
    db.prepare(`INSERT INTO inbox_events
      (id, scope_id, source, source_event_id, kind, seq, payload_json,
       principal_json, schema_version, received_at, semantic_status)
      VALUES ('input', 'session', 'test', 'event', ?, 1, '{}', ?, 1, 0, 'pending')`)
      .run(scenario.kind, scenario.kind === "user_message" ? "{}" : null);
    if (scenario.incorporated) {
      db.exec(`UPDATE inbox_events SET run_id='run', incorporated_at=1,
        incorporated_checkpoint_id='checkpoint' WHERE id='input'`);
    }
    if (scenario.incorporated) create_model_for_tests(db, 'run', 'input');
    const insert = db.prepare(`INSERT INTO tool_calls
      (id, step_id, model_call_id, input_id, host_call_id, tool_name, args_digest, args_json,
       status, claim_generation, schema_version, created_at)
      VALUES ('call', 'step-run', 'model-run', 'input', 'host-call', 'record_fact_attribution',
        'digest', '{}', 'running', 1, 1, 1)`);
    if (scenario.rejection) {
      assert.throws(() => insert.run(), scenario.rejection);
      assert.equal(db.prepare("SELECT count(*) AS count FROM tool_calls").get()?.count, 0);
    } else {
      insert.run();
      assert.equal(db.prepare("SELECT input_id FROM tool_calls WHERE id='call'").get()?.input_id, "input");
    }
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  });
}

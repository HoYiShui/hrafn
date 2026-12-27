import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync, closeSync, existsSync, mkdirSync, mkdtempDisposableSync, openSync, readFileSync, readdirSync,
  statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { run_recovery } from "../../ops/sqlite-recovery.js";
import { ingress_operations, type InboundReceipt, type IngressAuthorization } from "../../src/runtime/ingress.js";
import { initialize_connection } from "../../src/store/db-connection.js";
import { record_proposal_decision, seal_proposal_view } from "../../src/trading/proposal-views.js";
import { build_pre_provider_schema_for_tests, build_pre_reminder_schema_for_tests,
  build_pre_session_config_schema_for_tests, build_pre_telegram_config_schema_for_tests } from "../db/preference-schema-fixture.js";

const cli = fileURLToPath(new URL("../../ops/sqlite-recovery.ts", import.meta.url));
const schema = readFileSync(new URL("../../src/store/schema.sql", import.meta.url), "utf8");
const pre_session_config_schema = build_pre_session_config_schema_for_tests(schema);
const market_tools = /,\n      'get_candles','get_market_snapshot'/;
const pre_sampling_schema = `${build_pre_reminder_schema_for_tests(schema)}
DROP VIEW model_config_history; DROP TABLE model_config_updates; DROP TABLE run_model_bindings; DROP TABLE model_config_changes; DROP TABLE preference_changes; DROP TABLE preferences; DROP TABLE preference_requests; DROP TABLE market_watch_state;`;
const pre_market_schema = pre_sampling_schema.replace(market_tools, "");
const payload = JSON.stringify({ message: "synthetic-private-message", token: "synthetic-private-token", text: "x".repeat(512) });
const target = { channel: "telegram", chat_id: "synthetic-private-chat", topic: { kind: "general" } };
const grant = {
  source: "synthetic-source", scope_ref: "synthetic-scope", principal: { kind: "user", id: "synthetic-private-principal" },
} satisfies IngressAuthorization;
const fixture_size = 1024;
const now = 1000;

function create_paths_for_tests(root: string) {
  const source_dir = join(root, "source");
  const backup_dir = join(root, "backup");
  const restore_dir = join(root, "restore");
  for (const path of [source_dir, backup_dir, restore_dir]) mkdirSync(path, { mode: 0o700 });
  return {
    source: join(source_dir, "source.sqlite"),
    backup: join(backup_dir, "backup.sqlite"),
    restored: join(restore_dir, "restored.sqlite"),
    manifest: join(restore_dir, "confirmed.json"),
    summary: join(restore_dir, "summary.json"),
  };
}

function open_source_for_tests(path: string, schema_sql = schema): DatabaseSync {
  closeSync(openSync(path, "wx", 0o600));
  const db = new DatabaseSync(path);
  db.exec(schema_sql);
  db.exec(`PRAGMA wal_autocheckpoint = 0;
    INSERT INTO trading_systems VALUES ('synthetic-system','Synthetic system','draft',1000,1000);
    INSERT INTO trading_sessions (id, system_id, status, route_json, schema_version, created_at)
      VALUES ('synthetic-session','synthetic-system','active','{}',1,1000);
    INSERT INTO conversation_scopes VALUES ('synthetic-scope','session','synthetic-session',1000);`);
  return db;
}

// Historical snapshots precede the research queue. Seed the exact old event and
// driver pair, then replay the same id through current ingress after migration.
function seed_legacy_input_for_tests(db: DatabaseSync): InboundReceipt {
  assert.equal(db.prepare("SELECT 1 FROM pragma_table_info('jobs') WHERE name='research'").get(), undefined);
  db.prepare(`INSERT INTO inbox_events (id,scope_id,source,source_event_id,kind,seq,payload_json,
    principal_json,schema_version,received_at,semantic_status)
    VALUES ('legacy-input',?,?,'synthetic-source-event-1','user_message',1,?,?,1,?,'pending')`)
    .run(grant.scope_ref, grant.source, payload, JSON.stringify(grant.principal), now);
  db.prepare(`INSERT INTO jobs (id,kind,scope_id,dedupe_key,payload_json,schema_version,
    status,available_at,max_attempts,created_at) VALUES ('legacy-driver','session_driver',?,
    'session_driver:legacy-input','{}',1,'queued',?,1,?)`).run(grant.scope_ref, now, now);
  const received = ingress_operations.get_inbound_receipt.run(db, {
    authorization: grant, source_event_id: 'synthetic-source-event-1',
  });
  assert.equal(received.kind, "accepted");
  assert.equal(received.seq, 1);
  return received;
}

function record_input_for_tests(db: DatabaseSync, seq: number): InboundReceipt {
  const result = ingress_operations.record_inbound_event.run(db, {
    authorization: grant,
    event: { source_event_id: `synthetic-source-event-${seq}`, kind: "user_message", payload_json: payload },
    received_at: now,
  });
  assert.equal(result.kind, "accepted");
  assert.equal(result.seq, seq);
  return result;
}

function seed_unfinished_work_for_tests(db: DatabaseSync, receipt: InboundReceipt): void {
  const input = {
    scope_ref: grant.scope_ref, session_ref: "synthetic-session", system_ref: "synthetic-system",
    input_ref: receipt.event_ref, seq: receipt.seq, now, version_ref: null, channel: "http",
  } satisfies Parameters<typeof seal_proposal_view>[1];
  db.exec(`INSERT INTO accounts VALUES ('synthetic-account','backpack','synthetic','synthetic-private-account',
    'synthetic-credential-reference','{}','{}',1,1000)`);
  const insert_proposal = db.prepare("INSERT INTO proposals VALUES (?,'synthetic-session','presented',1000)");
  const insert_item = db.prepare(`INSERT INTO proposal_items (id,proposal_id,session_id,system_id,account_id,kind,
    intent_json,schema_version,status,created_at) VALUES (?,?,'synthetic-session','synthetic-system',?,?,'{}',1,'proposed',1000)`);
  for (const kind of ["system_version", "account_bind", "order", "arrangement"]) {
    const ref = `synthetic-${kind}`;
    const item = `${ref}-item`;
    const view = `${ref}-view`;
    const decision_ref = `${ref}-decision`;
    insert_proposal.run(ref);
    insert_item.run(item, ref, kind === "system_version" || kind === "arrangement" ? null : "synthetic-account", kind);
    seal_proposal_view(db, input, ref, view, 1, { text: "synthetic-private-proposal" }, [item], {}, []);
    if (kind === "arrangement") continue;
    record_proposal_decision(db, input, { view_ref: view, decision: "approve", item_refs: [item] },
      ref, [item], { decision_ref, state: "approved" }, `${ref}-confirmation`);
    db.prepare("UPDATE proposal_items SET status='approved', approval_decision_id=?, approved_view_id=? WHERE id=?")
      .run(decision_ref, view, item);
    db.prepare("UPDATE proposals SET status='decided' WHERE id=?").run(ref);
  }
  db.exec(`INSERT INTO system_versions VALUES ('synthetic-version','synthetic-system',1,1,'{}','{}','synthetic-system_version-item',1000);
    INSERT INTO account_bindings (id,account_id,session_id,approval_item_id,binding_generation,status,opened_at)
      VALUES ('synthetic-binding','synthetic-account','synthetic-session','synthetic-account_bind-item',1,'active',1000);
    INSERT INTO context_records (id,kind,session_id,account_id,scope_json,source,revision,content_json,schema_version,created_at)
      VALUES ('synthetic-calculation','calculation','synthetic-session','synthetic-account','{}','synthetic-source',1,'{}',1,1000);
    INSERT INTO order_attempts (id,item_id,account_id,session_id,binding_id,client_order_id,operation_key,request_json,
      calculation_record_id,status,reconciliation_outcome,schema_version,created_at,sent_at)
      VALUES ('synthetic-attempt','synthetic-order-item','synthetic-account','synthetic-session','synthetic-binding',
        'synthetic-private-client-order','place','{}','synthetic-calculation','response_lost','unknown',1,1000,1000);
    INSERT INTO jobs (id,kind,scope_id,item_id,attempt_id,dedupe_key,payload_json,schema_version,status,available_at,max_attempts,created_at)
      VALUES ('synthetic-reconcile','reconcile_order','synthetic-scope','synthetic-order-item','synthetic-attempt',
        'synthetic-reconcile','{}',1,'queued',1000,2,1000);
    INSERT INTO watches (id,session_id,system_id,pinned_version_id,kind,intent_json,scope_json,registration_json,
      capability_status,status,next_due_at,schema_version,created_at)
      VALUES ('synthetic-watch','synthetic-session','synthetic-system','synthetic-version','observation','{}','{}','{}',
        'unverified','active',2000,1,1000);`);
  db.prepare(`INSERT INTO outbox_messages (id,scope_id,dedupe_key,target_snapshot_json,content_json,schema_version,
    status,next_attempt_at,created_at) VALUES ('synthetic-outbox','synthetic-scope','synthetic-outbox',?,?,1,'response_lost',1000,1000)`)
    .run(JSON.stringify(target), payload);
}

function run_cli_for_tests(...args: string[]) {
  const result = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", cli, ...args], {
    env: { TMPDIR: process.env.TMPDIR, NODE_V8_COVERAGE: undefined }, encoding: "utf8", timeout: 10_000,
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  return result;
}

function get_unfinished_work_for_tests(db: DatabaseSync) {
  return {
    attempts: db.prepare("SELECT * FROM order_attempts ORDER BY id").all(),
    jobs: db.prepare("SELECT * FROM jobs ORDER BY id").all(),
    proposals: db.prepare("SELECT * FROM proposal_items ORDER BY id").all(),
    watches: db.prepare("SELECT * FROM watches ORDER BY id").all(),
    outbox: db.prepare("SELECT * FROM outbox_messages ORDER BY id").all(),
  };
}

function verify_upgraded_work_for_tests(db: DatabaseSync, original: ReturnType<typeof get_unfinished_work_for_tests>, receipt: InboundReceipt) {
  assert.deepEqual(record_input_for_tests(db, receipt.seq), receipt);
  assert.deepEqual(get_unfinished_work_for_tests(db), {
    ...original, jobs: original.jobs.map(row => Object.assign(Object.create(null), row, { research: 0 })),
  });
}

function exercise_recovery_for_tests() {
  using root = mkdtempDisposableSync(join(tmpdir(), "hrafn-backup-"));
  const paths = create_paths_for_tests(root.path);
  using writer = open_source_for_tests(paths.source);
  writer.exec("BEGIN IMMEDIATE");
  const receipts = Array.from({ length: fixture_size }, (_, index) => record_input_for_tests(writer, index + 1));
  const [first] = receipts;
  assert.ok(first);
  seed_unfinished_work_for_tests(writer, first);
  writer.exec("COMMIT");
  const original_work = get_unfinished_work_for_tests(writer);
  assert.equal(writer.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get()?.busy, 0);
  writer.exec("BEGIN IMMEDIATE");
  receipts.push(record_input_for_tests(writer, fixture_size + 1));
  writer.exec("COMMIT");
  const ids = receipts.map(({ event_ref }) => event_ref);
  writeFileSync(paths.manifest, JSON.stringify(ids), { mode: 0o600 });
  assert.ok(statSync(`${paths.source}-wal`).size > 32);
  writer.exec("BEGIN IMMEDIATE");
  const excluded = record_input_for_tests(writer, fixture_size + 2);

  const started = performance.now();
  const saved = run_cli_for_tests("backup", "--db", paths.source, "--output", paths.backup);
  const backed_up = performance.now();
  assert.equal(saved.status, 0, saved.stderr);
  const restored = run_cli_for_tests("restore", "--backup", paths.backup, "--output", paths.restored,
    "--confirmed-ids", paths.manifest);
  const restored_at = performance.now();
  assert.equal(restored.status, 0, restored.stderr);
  assert.match(restored.stdout, new RegExp(`^\\{"ok":true,"pages":[1-9][0-9]*,"confirmed_ids_checked":${ids.length}\\}\\n$`));
  const exported = run_cli_for_tests("export", "--db", paths.restored, "--output", paths.summary);
  const exported_at = performance.now();
  assert.equal(exported.status, 0, exported.stderr);

  for (const path of [paths.backup, paths.restored, paths.summary]) assert.equal(statSync(path).mode & 0o777, 0o600);
  for (let reopen = 0; reopen < 2; reopen++) {
    using db = new DatabaseSync(paths.restored);
    db.exec("PRAGMA recursive_triggers = ON; BEGIN IMMEDIATE");
    assert.equal(db.prepare("PRAGMA foreign_keys").get()?.foreign_keys, 1);
    assert.equal(db.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok");
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
    const by_id = db.prepare("SELECT id, payload_json FROM inbox_events WHERE id = ?");
    for (const receipt of receipts) {
      assert.deepEqual({ ...by_id.get(receipt.event_ref) }, { id: receipt.event_ref, payload_json: payload });
      assert.deepEqual(record_input_for_tests(db, receipt.seq), receipt);
    }
    assert.equal(by_id.get(excluded.event_ref), undefined);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM inbox_events").get()?.n, ids.length);
    assert.deepEqual(get_unfinished_work_for_tests(db), original_work);
    db.exec("COMMIT");
  }
  const verified_at = performance.now();
  const summary = readFileSync(paths.summary, "utf8");
  assert.deepEqual(JSON.parse(summary), {
    format_version: 1,
    counts: {
      inbox_events: ids.length, pending_inputs: ids.length, inputs_needing_clarification: 0, unfinished_jobs: 2,
      unknown_order_attempts: 1, undecided_proposal_items: 1, unfinished_watches: 1, unknown_outbox_messages: 1,
    },
  });
  for (const marker of [root.path, "synthetic-", ...ids, excluded.event_ref]) {
    for (const output of [summary, saved.stdout, restored.stdout, exported.stdout]) assert.ok(!output.includes(marker));
  }
  assert.deepEqual(readdirSync(join(root.path, "backup")), ["backup.sqlite"]);
  assert.deepEqual(readdirSync(join(root.path, "restore")).sort(), ["confirmed.json", "restored.sqlite", "summary.json"]);
  assert.ok(writer.isTransaction);
  writer.exec("ROLLBACK");
  return {
    confirmed: ids.length,
    independently_checked: ids.length * 2,
    duplicate_receipts_reused: ids.length * 2,
    uncommitted_excluded: 1,
    backup_bytes: statSync(paths.backup).size,
    backup_ms: backed_up - started,
    restore_ms: restored_at - backed_up,
    export_ms: exported_at - restored_at,
    reopen_verify_ms: verified_at - exported_at,
  };
}

const five_rounds = process.argv.includes("--five-rounds");
test("online backup preserves committed WAL inputs and two reopens reuse each original receipt", (t) => {
  if (five_rounds) t.diagnostic("round confirmed checks replays excluded bytes backup_ms restore_ms export_ms reopen_verify_ms");
  for (let round = 1; round <= (five_rounds ? 5 : 1); round++) {
    const result = exercise_recovery_for_tests();
    assert.equal(result.confirmed, fixture_size + 1);
    if (five_rounds) {
      const { confirmed, independently_checked, duplicate_receipts_reused, uncommitted_excluded, backup_bytes,
        backup_ms, restore_ms, export_ms, reopen_verify_ms } = result;
      const durations = [backup_ms, restore_ms, export_ms, reopen_verify_ms].map((ms) => ms.toFixed(2));
      t.diagnostic([round, confirmed, independently_checked, duplicate_receipts_reused, uncommitted_excluded,
        backup_bytes, ...durations].join(" "));
    }
  }
});

function reject_cli_for_tests(error: string, ...args: string[]): void {
  const result = run_cli_for_tests(...args);
  assert.equal(result.status, error === "invalid_arguments" ? 2 : 1, result.stderr);
  assert.equal(result.stdout, "");
  assert.deepEqual(JSON.parse(result.stderr), { ok: false, error });
}

test("the commands reject unsafe permissions, symlinks, existing targets and orphan sidecars", () => {
  using root = mkdtempDisposableSync(join(tmpdir(), "hrafn-backup-"));
  const paths = create_paths_for_tests(root.path);
  using db = open_source_for_tests(paths.source);
  const receipt = record_input_for_tests(db, 1);
  writeFileSync(paths.manifest, JSON.stringify([receipt.event_ref]), { mode: 0o600 });
  const backup_args = ["backup", "--db", paths.source, "--output", paths.backup];
  const restore_args = ["restore", "--backup", paths.backup, "--output", paths.restored, "--confirmed-ids", paths.manifest];
  const export_args = ["export", "--db", paths.restored, "--output", paths.summary];
  reject_cli_for_tests("invalid_arguments", ...backup_args, "--db", paths.source);
  const alias = join(root.path, "source", "alias.sqlite");
  symlinkSync(paths.source, alias);
  reject_cli_for_tests("unsafe_path", "backup", "--db", alias, "--output", paths.backup);
  chmodSync(paths.source, 0o640);
  reject_cli_for_tests("unsafe_path", ...backup_args);
  chmodSync(paths.source, 0o600);
  chmodSync(join(root.path, "backup"), 0o755);
  reject_cli_for_tests("unsafe_path", ...backup_args);
  chmodSync(join(root.path, "backup"), 0o700);
  reject_cli_for_tests("destination_exists", "backup", "--db", paths.source, "--output", paths.source);
  const orphan = join(root.path, "backup", "orphan.sqlite");
  writeFileSync(`${orphan}-wal`, "synthetic sidecar", { mode: 0o600 });
  reject_cli_for_tests("destination_exists", "backup", "--db", paths.source, "--output", orphan);
  assert.equal(readFileSync(`${orphan}-wal`, "utf8"), "synthetic sidecar");
  assert.ok(!existsSync(orphan));
  assert.equal(run_cli_for_tests(...backup_args).status, 0);
  const backup_before = readFileSync(paths.backup);
  reject_cli_for_tests("destination_exists", ...backup_args);
  assert.deepEqual(readFileSync(paths.backup), backup_before);
  reject_cli_for_tests("unsafe_path", "restore", "--backup", paths.backup, "--confirmed-ids", paths.manifest,
    "--output", join(root.path, "backup", "same-directory.sqlite"));
  chmodSync(paths.manifest, 0o644);
  reject_cli_for_tests("unsafe_path", ...restore_args);
  chmodSync(paths.manifest, 0o600);
  assert.equal(run_cli_for_tests(...restore_args).status, 0);
  const restored_before = readFileSync(paths.restored);
  reject_cli_for_tests("destination_exists", ...restore_args);
  assert.deepEqual(readFileSync(paths.restored), restored_before);
  symlinkSync(join(root.path, "nonexistent.json"), paths.summary);
  reject_cli_for_tests("destination_exists", ...export_args);
  assert.ok(!existsSync(join(root.path, "nonexistent.json")));
  assert.deepEqual(readdirSync(join(root.path, "backup")).sort(), ["backup.sqlite", "orphan.sqlite-wal"]);
  assert.deepEqual(readdirSync(join(root.path, "restore")).sort(), ["confirmed.json", "restored.sqlite", "summary.json"]);
});

test("atomic publication lets exactly one concurrent backup win", async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), "hrafn-backup-"));
  const paths = create_paths_for_tests(root.path);
  using db = open_source_for_tests(paths.source);
  const receipt = record_input_for_tests(db, 1);
  const args = ["backup", "--db", paths.source, "--output", paths.backup];
  const results = await Promise.allSettled([run_recovery(args), run_recovery(args)]);
  assert.equal(results.filter(({ status }) => status === "fulfilled").length, 1);
  const rejected = results.find((result) => result.status === "rejected");
  assert.equal(rejected?.status, "rejected");
  assert.match(String(rejected.reason), /destination_exists/);
  using saved = new DatabaseSync(paths.backup, { readOnly: true });
  assert.equal(saved.prepare("SELECT id FROM inbox_events").get()?.id, receipt.event_ref);
  assert.deepEqual(readdirSync(join(root.path, "backup")), ["backup.sqlite"]);
});

test("invalid SQLite schema, database version, integrity and foreign keys prevent publication", () => {
  const failures = [
    { error: "unsupported_database", sql: "PRAGMA user_version = 2;" },
    { error: "unsupported_database", sql: "PRAGMA application_id = 915;" },
    { error: "unsupported_database", sql: "CREATE TABLE synthetic_unrelated (id TEXT);" },
    { error: "foreign_key_check_failed", sql: `PRAGMA foreign_keys = OFF;
      INSERT INTO conversation_scopes VALUES ('synthetic-orphan','session','synthetic-missing',1000);` },
    { error: "integrity_check_failed", sql: `PRAGMA ignore_check_constraints = ON;
      INSERT INTO trading_systems VALUES ('synthetic-invalid','Synthetic invalid system','invalid',1000,1000);` },
  ];
  for (const { error, sql } of failures) {
    using root = mkdtempDisposableSync(join(tmpdir(), "hrafn-backup-"));
    const paths = create_paths_for_tests(root.path);
    {
      using db = open_source_for_tests(paths.source);
      db.exec(sql);
      assert.equal(db.prepare("PRAGMA journal_mode = DELETE").get()?.journal_mode, "delete");
    }
    writeFileSync(paths.manifest, "[]", { mode: 0o600 });
    reject_cli_for_tests(error, "backup", "--db", paths.source, "--output", paths.backup);
    reject_cli_for_tests(error, "restore", "--backup", paths.source, "--output", paths.restored,
      "--confirmed-ids", paths.manifest);
    reject_cli_for_tests(error, "export", "--db", paths.source, "--output", paths.summary);
    assert.deepEqual(readdirSync(join(root.path, "backup")), []);
    assert.deepEqual(readdirSync(join(root.path, "restore")), ["confirmed.json"]);
  }
});

test("exact pre-market v1 backups and exports preserve the old schema while restore upgrades a new copy", () => {
  using root = mkdtempDisposableSync(join(tmpdir(), "hrafn-legacy-recovery-"));
  const paths = create_paths_for_tests(root.path);
  assert.match(schema, market_tools);
  const trigger = "SELECT sql FROM sqlite_schema WHERE name='tools_general_capabilities'";
  const catalog = "SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name";
  let receipt;
  let original_work;
  let original_catalog;
  {
    using db = open_source_for_tests(paths.source, pre_market_schema);
    db.exec("BEGIN IMMEDIATE");
    receipt = seed_legacy_input_for_tests(db);
    seed_unfinished_work_for_tests(db, receipt);
    db.exec("COMMIT");
    original_work = get_unfinished_work_for_tests(db);
    db.exec("ANALYZE");
    original_catalog = db.prepare(catalog).all();
    assert.doesNotMatch(String(db.prepare(trigger).get()?.sql), market_tools);
    assert.equal(db.prepare("PRAGMA journal_mode = DELETE").get()?.journal_mode, "delete");
  }
  const read_file = (path: string) => ({ bytes: readFileSync(path), mtime: statSync(path, { bigint: true }).mtimeNs });
  chmodSync(paths.source, 0o400);
  const original_source = read_file(paths.source);
  const saved = run_cli_for_tests("backup", "--db", paths.source, "--output", paths.backup);
  assert.equal(saved.status, 0, saved.stderr);
  assert.equal(statSync(paths.backup).mode & 0o777, 0o600);
  chmodSync(paths.backup, 0o400);
  const original_backup = read_file(paths.backup);
  {
    using db = new DatabaseSync(paths.backup, { readOnly: true });
    assert.equal(db.prepare("PRAGMA journal_mode").get()?.journal_mode, "delete");
    assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, 1);
    assert.deepEqual(db.prepare(catalog).all(), original_catalog);
    assert.deepEqual(get_unfinished_work_for_tests(db), original_work);
  }

  const args = ["restore", "--backup", paths.backup, "--confirmed-ids", paths.manifest, "--output", paths.restored];
  writeFileSync(paths.manifest, JSON.stringify(["synthetic-missing-original"]), { mode: 0o600 });
  reject_cli_for_tests("confirmed_id_missing", ...args);
  assert.deepEqual(read_file(paths.backup), original_backup);
  assert.deepEqual(readdirSync(join(root.path, "restore")), ["confirmed.json"]);

  const backup_summary = join(root.path, "restore", "backup-summary.json");
  chmodSync(paths.backup, 0o440);
  reject_cli_for_tests("unsafe_path", "export", "--db", paths.backup, "--output", backup_summary);
  assert.ok(!existsSync(backup_summary));
  chmodSync(paths.backup, 0o400);
  for (const { source, output } of [
    { source: paths.source, output: paths.summary },
    { source: paths.backup, output: backup_summary },
  ]) {
    const exported = run_cli_for_tests("export", "--db", source, "--output", output);
    assert.equal(exported.status, 0, exported.stderr);
    assert.equal(statSync(output).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(readFileSync(output, "utf8")), {
      format_version: 1,
      counts: {
        inbox_events: 1, pending_inputs: 1, inputs_needing_clarification: 0, unfinished_jobs: 2,
        unknown_order_attempts: 1, undecided_proposal_items: 1, unfinished_watches: 1, unknown_outbox_messages: 1,
      },
    });
  }

  writeFileSync(paths.manifest, JSON.stringify([receipt.event_ref]));
  const restored = run_cli_for_tests(...args);
  assert.equal(restored.status, 0, restored.stderr);
  assert.equal(JSON.parse(restored.stdout).confirmed_ids_checked, 1);
  assert.deepEqual(read_file(paths.source), original_source);
  assert.deepEqual(read_file(paths.backup), original_backup);
  assert.deepEqual(readdirSync(join(root.path, "source")), ["source.sqlite"]);
  assert.deepEqual(readdirSync(join(root.path, "backup")), ["backup.sqlite"]);
  assert.deepEqual(readdirSync(join(root.path, "restore")).sort(),
    ["backup-summary.json", "confirmed.json", "restored.sqlite", "summary.json"]);
  using db = new DatabaseSync(paths.restored, { readOnly: true });
  using expected = new DatabaseSync(":memory:");
  expected.exec(schema);
  assert.deepEqual(db.prepare(trigger).get(), expected.prepare(trigger).get());
  assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, 1);
  assert.equal(db.prepare("PRAGMA journal_mode").get()?.journal_mode, "delete");
  assert.equal(db.prepare("SELECT id FROM inbox_events").get()?.id, receipt.event_ref);
  verify_upgraded_work_for_tests(db, original_work, receipt);
});

for (const [generation, legacy_schema] of [
  ["pre-market", pre_market_schema], ["pre-sampling", pre_sampling_schema], ["pre-Session config", pre_session_config_schema],
] as const) {
  test(`restore and startup upgrade ${generation} v1 without losing confirmed inputs or approvals`, async () => {
    using root = mkdtempDisposableSync(join(tmpdir(), "hrafn-legacy-restore-"));
    const paths = create_paths_for_tests(root.path);
    assert.match(schema, market_tools);
    const trigger = "SELECT sql FROM sqlite_schema WHERE name='tools_general_capabilities'";
    let receipt;
    let original_work;
    {
      using db = open_source_for_tests(paths.backup, legacy_schema);
      db.exec("BEGIN IMMEDIATE");
      receipt = seed_legacy_input_for_tests(db);
      seed_unfinished_work_for_tests(db, receipt);
      db.exec("COMMIT");
      original_work = get_unfinished_work_for_tests(db);
      assert.equal(market_tools.test(String(db.prepare(trigger).get()?.sql)), generation !== "pre-market");
      db.exec("ANALYZE");
      assert.equal(db.prepare("PRAGMA journal_mode = DELETE").get()?.journal_mode, "delete");
    }
    chmodSync(paths.backup, 0o400);
    const read_source = () => ({ bytes: readFileSync(paths.backup),
      stat: statSync(paths.backup, { bigint: true }).mtimeNs, files: readdirSync(join(root.path, "backup")) });
    const original = read_source();
    const args = ["restore", "--backup", paths.backup, "--confirmed-ids", paths.manifest, "--output", paths.restored];
    writeFileSync(paths.manifest, JSON.stringify(["synthetic-missing-original"]), { mode: 0o600 });
    reject_cli_for_tests("confirmed_id_missing", ...args);
    assert.deepEqual(read_source(), original);
    assert.deepEqual(readdirSync(join(root.path, "restore")), ["confirmed.json"]);

    writeFileSync(paths.manifest, JSON.stringify([receipt.event_ref]));
    const restored = run_cli_for_tests(...args);
    assert.equal(restored.status, 0, restored.stderr);
    assert.equal(JSON.parse(restored.stdout).confirmed_ids_checked, 1);
    assert.deepEqual(read_source(), original);
    assert.deepEqual(readdirSync(join(root.path, "restore")).sort(), ["confirmed.json", "restored.sqlite"]);
    using restored_db = new DatabaseSync(paths.restored);
    assert.equal(restored_db.prepare("PRAGMA journal_mode").get()?.journal_mode, "delete");

    writeFileSync(paths.source, original.bytes, { mode: 0o600 });
    const startup_db = new DatabaseSync(paths.source);
    await initialize_connection(startup_db, 1000);
    using initialized = startup_db;
    using expected = new DatabaseSync(":memory:");
    expected.exec(schema);
    for (const db of [restored_db, initialized]) {
      assert.deepEqual(db.prepare(trigger).get(), expected.prepare(trigger).get());
      assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, 1);
      assert.equal(db.prepare("SELECT id FROM inbox_events").get()?.id, receipt.event_ref);
      verify_upgraded_work_for_tests(db, original_work, receipt);
      db.exec("INSERT INTO market_watch_state (watch_id,checked_slot_ms) VALUES ('synthetic-watch',60000)");
      assert.throws(() => db.exec("DELETE FROM market_watch_state"), /preserve Watch sampling state/u);
      assert.equal(db.prepare("SELECT checked_slot_ms FROM market_watch_state").get()?.checked_slot_ms, 60_000);
    }
  });
}

test("C2 backup, restore and startup upgrade preserve exchange connections and their receipts", async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), "hrafn-c2-recovery-"));
  const paths = create_paths_for_tests(root.path);
  const catalog_query = "SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name";
  const tables = ["accounts", "exchange_connections", "exchange_connection_accounts", "exchange_connection_changes",
    "preferences", "preference_requests", "preference_changes", "inbox_events"];
  const read_rows = (db: DatabaseSync) => tables.map(table => db.prepare(`SELECT * FROM ${table}`).all());
  let original_catalog;
  let original_rows;
  {
    const c2_schema = build_pre_telegram_config_schema_for_tests(build_pre_provider_schema_for_tests(schema));
    using db = open_source_for_tests(paths.source, c2_schema);
    original_catalog = db.prepare(catalog_query).all();
    // Catalog fingerprint from 40fdcc7:src/store/schema.sql.
    assert.equal(createHash("sha256").update(JSON.stringify(original_catalog)).digest("hex"),
      "b50196a386d877750dfb4fd15510cc7602f6b709557592563a9fed79ae214400");
    db.exec(`BEGIN IMMEDIATE;
      INSERT INTO accounts VALUES ('synthetic-master','hyperliquid','TESTNET','0x${"a1".repeat(20)}',
        'synthetic-reference','{}','{}',1,1000);
      INSERT INTO exchange_connections VALUES ('synthetic-connection','hyperliquid','TESTNET','0x${"a1".repeat(20)}',
        NULL,'active',1,1,NULL);
      INSERT INTO exchange_connection_accounts VALUES ('synthetic-master','synthetic-connection','main',NULL,1);
      INSERT INTO exchange_connection_changes VALUES ('synthetic-connection',1,'synthetic-connect','${"b".repeat(64)}',
        'connect','applied',NULL,1000,1000);
      INSERT INTO preferences (scope_key, version, default_connection) VALUES ('global',1,'synthetic-connection');
      INSERT INTO preference_requests VALUES ('synthetic-preference','${"c".repeat(64)}',1);
      INSERT INTO preference_changes (scope_key, version, expected_version, request_id, action, key, default_connection, changed_at)
        VALUES ('global',1,0,'synthetic-preference','set','default_connection','synthetic-connection',1000);`);
    const receipt = seed_legacy_input_for_tests(db);
    writeFileSync(paths.manifest, JSON.stringify([receipt.event_ref]), { mode: 0o600 });
    db.exec("COMMIT");
    original_rows = read_rows(db);
  }
  const original_source = readFileSync(paths.source);
  const saved = run_cli_for_tests("backup", "--db", paths.source, "--output", paths.backup);
  assert.equal(saved.status, 0, saved.stderr);
  assert.deepEqual(readFileSync(paths.source), original_source);
  {
    using backup = new DatabaseSync(paths.backup, { readOnly: true });
    assert.equal(backup.prepare("PRAGMA journal_mode").get()?.journal_mode, "delete");
    assert.deepEqual(backup.prepare(catalog_query).all(), original_catalog);
    assert.deepEqual(read_rows(backup), original_rows);
  }
  chmodSync(paths.backup, 0o400);
  const original_backup = readFileSync(paths.backup);
  const restored = run_cli_for_tests("restore", "--backup", paths.backup, "--output", paths.restored,
    "--confirmed-ids", paths.manifest);
  assert.equal(restored.status, 0, restored.stderr);
  assert.equal(JSON.parse(restored.stdout).confirmed_ids_checked, 1);
  assert.deepEqual(readFileSync(paths.backup), original_backup);

  using startup = new DatabaseSync(paths.source);
  await initialize_connection(startup, 1000);
  using restored_db = new DatabaseSync(paths.restored);
  assert.equal(restored_db.prepare("PRAGMA journal_mode").get()?.journal_mode, "delete");
  using fresh = new DatabaseSync(":memory:");
  fresh.exec(schema);
  for (const db of [startup, restored_db]) {
    assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, 1);
    assert.deepEqual(db.prepare(catalog_query).all(), fresh.prepare(catalog_query).all());
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
    assert.deepEqual(read_rows(db), original_rows);
    assert.equal(db.prepare("SELECT count(*) AS n FROM telegram_config_changes").get()?.n, 0);
    assert.throws(() => db.exec("DELETE FROM exchange_connection_changes"), /preserve connection change/u);
  }
});

test("backup captures a closed pre-market WAL database as a standalone legacy copy", () => {
  using root = mkdtempDisposableSync(join(tmpdir(), "hrafn-legacy-wal-"));
  const paths = create_paths_for_tests(root.path);
  let receipt;
  {
    using db = open_source_for_tests(paths.source, pre_market_schema);
    assert.equal(db.prepare("PRAGMA journal_mode").get()?.journal_mode, "wal");
    receipt = seed_legacy_input_for_tests(db);
  }
  assert.deepEqual(readdirSync(join(root.path, "source")), ["source.sqlite"]);
  const source_bytes = readFileSync(paths.source);
  reject_cli_for_tests("not_standalone", "export", "--db", paths.source, "--output", paths.summary);
  const saved = run_cli_for_tests("backup", "--db", paths.source, "--output", paths.backup);
  assert.equal(saved.status, 0, saved.stderr);
  assert.deepEqual(readFileSync(paths.source), source_bytes);
  assert.deepEqual(readdirSync(join(root.path, "backup")), ["backup.sqlite"]);
  using db = new DatabaseSync(paths.backup, { readOnly: true });
  assert.equal(db.prepare("PRAGMA journal_mode").get()?.journal_mode, "delete");
  assert.equal(db.prepare("SELECT id FROM inbox_events").get()?.id, receipt.event_ref);
  const trigger = db.prepare("SELECT sql FROM sqlite_schema WHERE name='tools_general_capabilities'").get()?.sql;
  assert.ok(typeof trigger === "string");
  assert.doesNotMatch(trigger, market_tools);
});

test("backup, restore and export reject a pre-market v1 lookalike with another catalog change", () => {
  using root = mkdtempDisposableSync(join(tmpdir(), "hrafn-legacy-lookalike-"));
  const paths = create_paths_for_tests(root.path);
  {
    using db = open_source_for_tests(paths.source, pre_market_schema);
    db.exec("DROP TRIGGER tools_session_capabilities");
    assert.equal(db.prepare("PRAGMA journal_mode = DELETE").get()?.journal_mode, "delete");
  }
  const before = readFileSync(paths.source);
  writeFileSync(paths.manifest, "[]", { mode: 0o600 });
  reject_cli_for_tests("unsupported_database", "backup", "--db", paths.source, "--output", paths.backup);
  reject_cli_for_tests("unsupported_database", "restore", "--backup", paths.source, "--confirmed-ids", paths.manifest,
    "--output", paths.restored);
  reject_cli_for_tests("unsupported_database", "export", "--db", paths.source, "--output", paths.summary);
  assert.deepEqual(readFileSync(paths.source), before);
  assert.deepEqual(readdirSync(join(root.path, "source")), ["source.sqlite"]);
  assert.deepEqual(readdirSync(join(root.path, "backup")), []);
  assert.deepEqual(readdirSync(join(root.path, "restore")), ["confirmed.json"]);
});

test("a manifest with the right count and a missing original ID fails without leaking the ID", () => {
  using root = mkdtempDisposableSync(join(tmpdir(), "hrafn-backup-"));
  const paths = create_paths_for_tests(root.path);
  using db = open_source_for_tests(paths.source);
  const receipt = record_input_for_tests(db, 1);
  assert.equal(run_cli_for_tests("backup", "--db", paths.source, "--output", paths.backup).status, 0);
  const restore_args = ["restore", "--backup", paths.backup, "--output", paths.restored, "--confirmed-ids", paths.manifest];
  writeFileSync(paths.manifest, JSON.stringify(["synthetic-missing-original"]), { mode: 0o600 });
  reject_cli_for_tests("confirmed_id_missing", ...restore_args);
  writeFileSync(paths.manifest, JSON.stringify([receipt.event_ref, receipt.event_ref]));
  reject_cli_for_tests("invalid_confirmed_ids", ...restore_args);
  writeFileSync(paths.manifest, JSON.stringify(["\ud800"]));
  reject_cli_for_tests("invalid_confirmed_ids", ...restore_args);
  writeFileSync(paths.manifest, Buffer.from([0x5b, 0x22, 0x80, 0x22, 0x5d]));
  reject_cli_for_tests("invalid_confirmed_ids", ...restore_args);
  assert.deepEqual(readdirSync(join(root.path, "restore")), ["confirmed.json"]);
});

test("restore and export reject a WAL source without touching the database directory", () => {
  using root = mkdtempDisposableSync(join(tmpdir(), "hrafn-backup-"));
  const paths = create_paths_for_tests(root.path);
  const verify_rejected = () => {
    reject_cli_for_tests("not_standalone", "restore", "--backup", paths.source, "--output", paths.restored,
      "--confirmed-ids", paths.manifest);
    reject_cli_for_tests("not_standalone", "export", "--db", paths.source, "--output", paths.summary);
  };
  writeFileSync(paths.manifest, "[]", { mode: 0o600 });
  {
    using db = open_source_for_tests(paths.source);
    verify_rejected();
  }
  const source_before = readFileSync(paths.source);
  assert.deepEqual(readdirSync(join(root.path, "source")), ["source.sqlite"]);
  verify_rejected();
  assert.deepEqual(readdirSync(join(root.path, "source")), ["source.sqlite"]);
  assert.deepEqual(readFileSync(paths.source), source_before);
  assert.deepEqual(readdirSync(join(root.path, "restore")), ["confirmed.json"]);
});

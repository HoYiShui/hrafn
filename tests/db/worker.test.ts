import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test, type TestContext } from "node:test";
import { setImmediate, setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { get_database_info, initialize_connection, run_transaction } from "../../src/store/db-connection.js";
import { describe_failure } from "../../src/store/db-protocol.js";
import { DatabaseError, open_database } from "../../src/store/db.js";
import { dispatch_run_model, record_model_config_result_if_current } from "../../src/store/model-config.js";
import { build_pre_exchange_schema_for_tests, build_pre_provider_schema_for_tests, build_pre_reminder_schema_for_tests,
  build_pre_session_config_schema_for_tests, build_pre_telegram_config_schema_for_tests } from "./preference-schema-fixture.js";
import { open_fixture_database_for_tests } from "./worker-fixture.js";

const schema = readFileSync(new URL("../../src/store/schema.sql", import.meta.url), "utf8");
const pre_provider_schema = build_pre_provider_schema_for_tests(schema);
const fingerprint = (change: unknown[]) => createHash("sha256").update(JSON.stringify(change)).digest("hex");
const worker_process = fileURLToPath(new URL("./worker-process.ts", import.meta.url));
const busy_timeout_ms = 200;

const fixture_root = mkdtempSync(join(process.cwd(), ".db-test-"));
after(() => rmSync(fixture_root, { recursive: true, force: true }));

function create_directory_for_tests(): string {
  return mkdtempSync(join(fixture_root, "case-"));
}

function start_process_for_tests(t: TestContext, ...args: string[]) {
  const child = fork(worker_process, args, { execArgv: ["--import", "tsx"], env: {}, stdio: ["ignore", "ignore", "ignore", "ipc"] });
  const exit = once(child, "exit");
  const message = Promise.race([
    once(child, "message").then(([value]: unknown[]) => value),
    exit.then(([code, signal]) => { throw new Error(`Fixture exited before reporting readiness (${code ?? signal})`); }),
  ]);
  void message.catch(() => {});
  t.after(async () => {
    child.kill("SIGKILL");
    await exit;
  });
  return { child, exit, message };
}

async function wait_for_file_for_tests(path: string): Promise<void> {
  const deadline = performance.now() + 5_000;
  while (!existsSync(path)) {
    assert.ok(performance.now() < deadline, "Fixture did not reach the expected boundary");
    await setTimeout(5);
  }
}

function is_failure(kind: DatabaseError["failure"]["kind"]) {
  return (error: unknown) => error instanceof DatabaseError && error.failure.kind === kind;
}

function observe_outcome_for_tests(result: Promise<unknown>): () => unknown {
  let outcome: unknown = "pending";
  void result.then(
    () => { outcome = "acknowledged"; },
    (error: unknown) => { outcome = error instanceof DatabaseError ? error.failure.kind : error; },
  );
  return () => outcome;
}

function is_sqlite_failure(primary_code: number, extended_code: number) {
  return (error: unknown) => {
    const failure = describe_failure(error);
    return failure.kind === "sqlite" && failure.primary_code === primary_code && failure.extended_code === extended_code;
  };
}

test("initialization failure closes the file and rolls back partial schema", async (t) => {
  const path = join(create_directory_for_tests(), "partial.sqlite");
  const db = new DatabaseSync(path, { timeout: 20 });
  const broken = schema.replace("PRAGMA user_version = 1;", "CREATE TABLE broken (");
  await assert.rejects(initialize_connection(db, 20, broken), is_sqlite_failure(1, 1));
  assert.equal(db.isOpen, false);
  {
    using reopened = new DatabaseSync(path);
    assert.equal(reopened.prepare("SELECT count(*) AS n FROM sqlite_schema").get()?.n, 0);
    assert.equal(reopened.prepare("PRAGMA user_version").get()?.user_version, 0);
  }
  const valid = await open_database(path);
  await valid.close();
});

test("unknown versions and unknown catalogs are rejected without changing the existing files", async (t) => {
  const dir = create_directory_for_tests();
  for (const [name, sql] of [
    ["foreign", "CREATE TABLE unrelated (id INTEGER); INSERT INTO unrelated VALUES (42)"],
    ["foreign-owner", "PRAGMA application_id = 1234"],
    ["future", "PRAGMA user_version = 2"],
    ["empty-v1", "PRAGMA user_version = 1"],
    ["foreign-v1", "CREATE TABLE unrelated (id INTEGER); PRAGMA user_version = 1"],
    ["partial-preferences", `${schema}\nDROP TABLE preference_requests;`],
    ["partial-preference-changes", `${schema}\nDROP TRIGGER preference_changes_no_delete;`],
    ["partial-model-config", `${schema}\nDROP TABLE run_model_bindings;`],
    ["partial-model-updates", `${schema}\nDROP TRIGGER model_config_updates_publish_import;`],
    ["partial-run-model-bindings", `${schema}\nDROP TRIGGER run_model_bindings_no_delete;`],
    ["partial-telegram-config", `${schema}\nDROP TRIGGER telegram_config_changes_no_delete;`],
    ["partial-exchange-config", `${schema}\nDROP TRIGGER exchange_connection_changes_no_delete;`],
    ["partial-provider-config", `${schema}\nDROP TRIGGER model_provider_requests_update_test;`],
  ] as const) {
    const path = join(dir, `${name}.sqlite`);
    {
      using db = new DatabaseSync(path);
      db.exec(sql);
    }
    const original = readFileSync(path);
    await assert.rejects(open_database(path), is_failure("schema"));
    assert.deepEqual(readFileSync(path), original);
  }
});

test("independent processes converge on one initialized file and enforce connection settings", { timeout: 15_000 }, async (t) => {
  const path = join(create_directory_for_tests(), "race.sqlite");
  const processes = Array.from({ length: 4 }, () => start_process_for_tests(t, "open", path));
  const expected = {
    node_version: process.versions.node,
    sqlite_version: /^\d+\.\d+\.\d+$/,
    schema_version: 1,
    journal_mode: "wal",
    synchronous: 2,
    foreign_keys: 1,
    recursive_triggers: 1,
    busy_timeout_ms: 5000,
  };
  for (const proc of processes) {
    const info = await proc.message;
    assert.ok(info && typeof info === "object" && "sqlite_version" in info && typeof info.sqlite_version === "string");
    assert.match(info.sqlite_version, expected.sqlite_version);
    assert.deepEqual(info, { ...expected, sqlite_version: info.sqlite_version });
    assert.deepEqual(await proc.exit, [0, null]);
  }
  using db = new DatabaseSync(path);
  assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE type = 'table'").get()?.n, 44);
});

const pre_config_schema = build_pre_exchange_schema_for_tests(build_pre_telegram_config_schema_for_tests(pre_provider_schema));
const standalone_provider_schema = build_pre_exchange_schema_for_tests(build_pre_telegram_config_schema_for_tests(schema));
for (const catalog of ["C2", "C4", "C5", "pre-exchange and Telegram config", "pre-model config", "pre-preferences", "pre-market sampling"]) {
  test(`upgrades the ${catalog} catalog and preserves Sessions`, async () => {
    const path = join(create_directory_for_tests(), "previous.sqlite");
    {
      using db = new DatabaseSync(path);
      if (catalog === "C2") db.exec(build_pre_telegram_config_schema_for_tests(pre_provider_schema));
      else if (catalog === "C4") {
        db.exec(standalone_provider_schema);
        const objects = db.prepare("SELECT type, name, tbl_name, sql FROM main.sqlite_schema ORDER BY type, name").all();
        assert.equal(fingerprint(objects), "8a941b6cbd4d69191a120e698fede8b3ea7dbc92b83c95dbb76883ad0bc61992");
      } else if (catalog === "C5") db.exec(build_pre_exchange_schema_for_tests(pre_provider_schema));
      else if (catalog === "pre-exchange and Telegram config") db.exec(pre_config_schema);
      else {
        db.exec(build_pre_reminder_schema_for_tests(pre_config_schema));
        db.exec("DROP VIEW model_config_history; DROP TABLE model_config_updates; DROP TABLE run_model_bindings; DROP TABLE model_config_changes;");
        if (catalog !== "pre-model config") db.exec("DROP TABLE preference_changes; DROP TABLE preference_requests; DROP TABLE preferences;");
        if (catalog === "pre-market sampling") db.exec("DROP TABLE market_watch_state;");
      }
      db.exec(`INSERT INTO trading_systems VALUES ('system', 'Synthetic', 'draft', 0, 0);
        INSERT INTO trading_sessions (id, system_id, status, route_json, schema_version, created_at)
          VALUES ('session', 'system', 'active', '{}', 1, 0);`);
    }
    for (let i = 0; i < 2; i++) {
      const db = await open_database(path);
      await db.close();
    }
    using read = new DatabaseSync(path, { readOnly: true });
    for (const table of ["preferences", "preference_requests", "preference_changes", "market_watch_state", "model_config_changes",
      "model_config_updates", "run_model_bindings", "exchange_connections", "exchange_connection_accounts", "exchange_connection_changes",
      "telegram_config_changes", "model_providers", "model_provider_requests"]) {
      assert.equal(read.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n, 0);
    }
    assert.equal(read.prepare("SELECT status FROM trading_sessions WHERE id = 'session'").get()?.status, "active");
    assert.deepEqual(read.prepare("PRAGMA foreign_key_check").all(), []);
  });
}

// The #66 catalog and SQL used by roles whose connections survive the upgrade.
const legacy_model_schema = build_pre_reminder_schema_for_tests(pre_provider_schema).replace(/CREATE TABLE model_config_changes \([\s\S]+?(?=CREATE TABLE run_model_bindings)/, `CREATE TABLE model_config_changes (
    version INTEGER PRIMARY KEY CHECK (version IN (1, 2)),
    expected_version INTEGER NOT NULL CHECK (expected_version = version - 1),
    request_id TEXT NOT NULL UNIQUE CHECK (length(request_id) BETWEEN 1 AND 128),
    fingerprint TEXT NOT NULL CHECK (length(fingerprint) = 64),
    action TEXT NOT NULL,
    selection_json TEXT,
    changed_at INTEGER NOT NULL CHECK (changed_at >= 0),
    CHECK ((version = 1 AND action = 'import' AND selection_json IS NOT NULL AND json_valid(selection_json))
        OR (version = 2 AND action = 'disable' AND selection_json IS NULL))
) STRICT;
CREATE TRIGGER model_config_changes_no_update BEFORE UPDATE ON model_config_changes BEGIN SELECT RAISE(ABORT,'immutable model change'); END;
CREATE TRIGGER model_config_changes_no_delete BEFORE DELETE ON model_config_changes BEGIN SELECT RAISE(ABORT,'preserve model change'); END;

`);
const legacy_model_read = "SELECT version, action, selection_json FROM model_config_changes ORDER BY version DESC LIMIT 1";
const legacy_model_write = `INSERT INTO model_config_changes
  (version, expected_version, request_id, fingerprint, action, selection_json, changed_at) VALUES (?,?,?,?,?,?,?)`;
const selection = { protocol: "messages", base_url: "http://127.0.0.1:1/", model: "synthetic",
  credential_ref: randomUUID(), timeout_ms: 1000, max_tokens: null } as const;
const preview_id = "a".repeat(64);
const import_request = { action: "import", request_id: "original-import",
  change: { confirmed: true, expected_version: 0, preview_id } } as const;
const disable_request = { action: "disable", request_id: "original-disable",
  change: { confirmed: true, expected_version: 1 } } as const;

function seed_legacy_model_for_tests(db: DatabaseSync) {
  db.exec(legacy_model_schema);
  db.exec("INSERT INTO conversation_scopes (id, kind, created_at) VALUES ('general', 'general', 0)");
  db.prepare(legacy_model_write).run(1, 0, import_request.request_id, fingerprint(["import", 0, preview_id]), "import", JSON.stringify(selection), 1);
}

function disable_legacy_model_for_tests(write: ReturnType<DatabaseSync["prepare"]>) {
  write.run(2, 1, disable_request.request_id, fingerprint(["disable", 1, null]), "disable", null, 2);
}

test("upgrades #66 import and disable receipts as already applied", async () => {
  assert.notEqual(legacy_model_schema, schema);
  for (const disabled of [false, true]) {
    const path = join(create_directory_for_tests(), "model.sqlite");
    {
      using sql = new DatabaseSync(path);
      seed_legacy_model_for_tests(sql);
      if (disabled) disable_legacy_model_for_tests(sql.prepare(legacy_model_write));
    }
    const db = await open_database(path);
    try {
      const version = disabled ? 2 : 1;
      const config = await db.execute("get_model_config", undefined);
      assert.equal(config.version, version);
      assert.equal(config.apply_state, "applied");
      assert.deepEqual(config.effective, { version, kind: disabled ? "disabled" : "managed", selection: disabled ? null : selection });
      assert.deepEqual(await db.execute("get_model_config_confirmation", import_request),
        { kind: "model_config_applied", action: "import", version: 1 });
      if (disabled) assert.deepEqual(await db.execute("get_model_config_confirmation", disable_request),
        { kind: "model_config_applied", action: "disable", version: 2 });
    } finally {
      await db.close();
    }
  }
});

test("upgrades 9a707ce and preserves exchange and Telegram receipts", async () => {
  const path = join(create_directory_for_tests(), "9a707ce.sqlite");
  const catalog_query = "SELECT type, name, tbl_name, sql FROM main.sqlite_schema ORDER BY type, name";
  const base_fingerprint = "42050f6da0ebf06127136fb9e57765556e3e2972c4dd5c7591cd8ac8b7ee5259";
  const digest = "a".repeat(64);
  {
    using sql = new DatabaseSync(path);
    sql.exec(pre_provider_schema);
    assert.equal(fingerprint(sql.prepare(catalog_query).all()), base_fingerprint);
    sql.prepare(`INSERT INTO exchange_connections (id, exchange, network, master_address, state, desired_version, effective_version)
      VALUES ('connection', 'hyperliquid', 'TESTNET', ?, 'active', 1, 1)`).run(`0x${"1".repeat(40)}`);
    sql.prepare(`INSERT INTO exchange_connection_changes
      VALUES ('connection', 1, 'exchange-receipt', ?, 'connect', 'applied', NULL, 1, 1)`).run(digest);
    sql.prepare(`INSERT INTO telegram_config_changes
      VALUES (1, 0, 'telegram-receipt', ?, '{"action":"disable"}', '{"enabled":false}', NULL, 1, 'applied', NULL)`).run(digest);
  }
  for (let i = 0; i < 2; i++) {
    const db = await open_database(path);
    await db.close();
  }
  using sql = new DatabaseSync(path);
  const objects = sql.prepare(catalog_query).all();
  assert.equal(fingerprint(objects.filter(({ tbl_name }) => tbl_name !== "model_providers" && tbl_name !== "model_provider_requests")),
    base_fingerprint);
  assert.equal(sql.prepare("SELECT request_id FROM exchange_connection_changes WHERE apply_state='applied'").get()?.request_id, "exchange-receipt");
  assert.equal(sql.prepare("SELECT request_id FROM telegram_config_changes WHERE apply_state='applied'").get()?.request_id, "telegram-receipt");
  assert.equal(sql.prepare("SELECT count(*) AS count FROM model_providers").get()?.count, 0);
  assert.equal(sql.prepare("SELECT count(*) AS count FROM model_provider_requests").get()?.count, 0);
  assert.deepEqual(sql.prepare("PRAGMA foreign_key_check").all(), []);
});

test("opens the C1 database and preserves the current Messages selection and receipt", async () => {
  const path = join(create_directory_for_tests(), "c1.sqlite");
  {
    using sql = new DatabaseSync(path);
    sql.exec(pre_config_schema);
    const catalog = sql.prepare("SELECT type, name, tbl_name, sql FROM main.sqlite_schema ORDER BY type, name").all();
    assert.equal(fingerprint(catalog), "7297953d0159a2bfc543484d1252956002acdbd5f45e9b02f0c05a39dcf8e432");
    sql.exec("INSERT INTO conversation_scopes (id, kind, created_at) VALUES ('general', 'general', 0)");
    sql.prepare(legacy_model_write).run(1, 0, import_request.request_id, fingerprint(["import", 0, preview_id]), "import", JSON.stringify(selection), 1);
  }
  const db = await open_database(path);
  try {
    assert.deepEqual((await db.execute("get_model_config", undefined)).effective, { version: 1, kind: "managed", selection });
    assert.deepEqual(await db.execute("get_model_config_confirmation", import_request),
      { kind: "model_config_applied", action: "import", version: 1 });
  } finally {
    await db.close();
  }
});

test("opens the integrated reminder and model catalog with its original receipts", async () => {
  const path = join(create_directory_for_tests(), "integrated.sqlite");
  {
    using sql = new DatabaseSync(path);
    sql.exec(build_pre_session_config_schema_for_tests(pre_provider_schema));
    const catalog = sql.prepare("SELECT type, name, tbl_name, sql FROM main.sqlite_schema ORDER BY type, name").all();
    assert.equal(fingerprint(catalog), "5b5c065caff7a30f16ec2229d4ff39c54e3dee90e9572bb613b3941c9d5530b5");
    sql.exec(`INSERT INTO preferences (scope_key, version, ordinary_reminders) VALUES ('global', 1, 0);
      INSERT INTO preference_requests VALUES ('mute', '${"a".repeat(64)}', 1);
      INSERT INTO preference_changes (scope_key, version, expected_version, request_id, action, key, ordinary_reminders, changed_at)
        VALUES ('global', 1, 0, 'mute', 'set', 'ordinary_reminders', 0, 1);`);
    sql.prepare(legacy_model_write).run(1, 0, import_request.request_id, fingerprint(["import", 0, preview_id]), "import", JSON.stringify(selection), 1);
  }
  const db = await open_database(path);
  try {
    using sql = new DatabaseSync(path);
    assert.equal(sql.prepare("SELECT request_id FROM preference_changes WHERE scope_key='global' AND version=1").get()?.request_id, "mute");
    assert.equal(sql.prepare("SELECT ordinary_reminders FROM preferences WHERE scope_key='global'").get()?.ordinary_reminders, 0);
    assert.deepEqual(await db.execute("get_model_config_confirmation", import_request),
      { kind: "model_config_applied", action: "import", version: 1 });
  } finally {
    await db.close();
  }
});

test("Core-first upgrade keeps unadopted selections off an already-open #66 Agent connection", async () => {
  const path = join(create_directory_for_tests(), "core-first.sqlite");
  using old_agent = new DatabaseSync(path, { timeout: 1000 });
  seed_legacy_model_for_tests(old_agent);
  const read = old_agent.prepare(legacy_model_read);
  const original = read.get();
  assert.equal(original?.version, 1);
  const candidate = { ...selection, model: "candidate" };
  const core = await open_database(path);
  try {
    const preview = await core.execute("get_model_apply_preview", candidate);
    assert.ok(preview.kind === "model_apply_preview" && preview.preview_id);
    const request = { action: "apply", request_id: "new-candidate",
      change: { confirmed: true, expected_version: 1, preview_id: preview.preview_id, selection: candidate } } as const;
    assert.equal((await core.execute("get_model_config", undefined)).version, 1);
    assert.equal((await core.execute("apply_model_config", { request, selection: null })).kind, "model_config_applied");
    const pending = await core.execute("get_model_config", undefined);
    assert.deepEqual([pending.version, pending.apply_state, pending.effective.selection], [2, "pending", selection]);
    assert.deepEqual(read.get(), original);
    using agent = new DatabaseSync(path, { timeout: 1000 });
    assert.equal(record_model_config_result_if_current(agent, 2, "failed"), true);
    const failed = await core.execute("get_model_config", undefined);
    assert.deepEqual([failed.apply_state, failed.effective.selection], ["failed", selection]);
    assert.deepEqual(read.get(), original);
    const next_preview = await core.execute("get_model_apply_preview", candidate);
    assert.ok(next_preview.kind === "model_apply_preview" && next_preview.preview_id);
    const next_request = { ...request, request_id: "valid-candidate",
      change: { ...request.change, expected_version: 2, preview_id: next_preview.preview_id } };
    assert.equal((await core.execute("apply_model_config", { request: next_request, selection: null })).kind, "model_config_applied");
    assert.equal(record_model_config_result_if_current(agent, 3, "applied"), true);
    assert.deepEqual((await core.execute("get_model_config", undefined)).effective.selection, candidate);
    assert.deepEqual(read.get(), original);

    const last_preview = await core.execute("get_model_apply_preview", candidate);
    assert.ok(last_preview.kind === "model_apply_preview" && last_preview.preview_id);
    const last_request = { ...request, request_id: "pending-at-stop",
      change: { ...request.change, expected_version: 3, preview_id: last_preview.preview_id } };
    assert.equal((await core.execute("apply_model_config", { request: last_request, selection: null })).kind, "model_config_applied");
    disable_legacy_model_for_tests(old_agent.prepare(legacy_model_write));
    assert.equal(read.get()?.action, "disable");
    assert.equal(record_model_config_result_if_current(agent, 4, "applied"), false);
    assert.deepEqual((await core.execute("get_model_config", undefined)).effective, { kind: "disabled", version: 5, selection: null });
    assert.deepEqual(await core.execute("get_model_config_confirmation", request),
      { kind: "model_config_applied", action: "apply", version: 2 });
    assert.deepEqual(await core.execute("get_model_config_confirmation", disable_request),
      { kind: "model_config_applied", action: "disable", version: 2 });
  } finally {
    await core.close();
  }
});

test("the #66 table publishes a first import only upon adoption", async () => {
  for (const result of ["failed", "applied"] as const) {
    const path = join(create_directory_for_tests(), "first-import.sqlite");
    using old_agent = new DatabaseSync(path, { timeout: 1000 });
    old_agent.exec(legacy_model_schema);
    old_agent.exec("INSERT INTO conversation_scopes (id, kind, created_at) VALUES ('general', 'general', 0)");
    const read = old_agent.prepare(legacy_model_read);
    const core = await open_database(path);
    try {
      const preview_id = await core.execute("get_model_import_preview_id", selection);
      const request = { ...import_request, change: { ...import_request.change, preview_id } };
      const receipt = await core.execute("apply_model_config", { request, selection });
      assert.deepEqual(receipt, { kind: "model_config_applied", version: 1, action: "import" });
      assert.equal(read.get(), undefined);
      using agent = new DatabaseSync(path, { timeout: 1000 });
      assert.equal(record_model_config_result_if_current(agent, 1, result), true);
      assert.equal(read.get()?.action, result === "applied" ? "import" : undefined);
      assert.deepEqual(await core.execute("get_model_config_confirmation", request), receipt);
    } finally {
      await core.close();
    }
  }
});

test("Agent-first upgrade accepts immediate disable from an already-open #66 Core connection", async () => {
  const path = join(create_directory_for_tests(), "agent-first.sqlite");
  using old_core = new DatabaseSync(path, { timeout: 1000 });
  seed_legacy_model_for_tests(old_core);
  const write = old_core.prepare(legacy_model_write);
  const agent = await open_database(path);
  using dispatch = new DatabaseSync(path, { timeout: 1000 });
  try {
    assert.equal((await agent.execute("get_model_config", undefined)).effective.kind, "managed");
    const handoff = () => Promise.resolve(new Response());
    assert.ok(await dispatch_run_model(dispatch, false, handoff));
    disable_legacy_model_for_tests(write);
    assert.equal(dispatch_run_model(dispatch, false, handoff), undefined);
    const stopped = await agent.execute("get_model_config", undefined);
    assert.deepEqual([stopped.kind, stopped.version, stopped.effective.version], ["disabled", 2, 2]);
    const preview = await agent.execute("get_model_apply_preview", selection);
    assert.equal(preview.kind, "model_apply_preview");
    assert.equal(preview.conflict, "MODEL_DISABLED");
  } finally {
    await agent.close();
  }
  const core = await open_database(path);
  try {
    assert.deepEqual(await core.execute("get_model_config_confirmation", disable_request),
      { kind: "model_config_applied", action: "disable", version: 2 });
    assert.deepEqual(await core.execute("get_model_config_confirmation", import_request),
      { kind: "model_config_applied", action: "import", version: 1 });
  } finally {
    await core.close();
  }
});

test("opens a database built with standalone schema.sql and preserves committed data", async (t) => {
  const path = join(create_directory_for_tests(), "standalone.sqlite");
  {
    using standalone = new DatabaseSync(path);
    standalone.exec(schema);
    const { schema_version, journal_mode, synchronous, foreign_keys, recursive_triggers, busy_timeout_ms } = get_database_info(standalone);
    assert.deepEqual({ schema_version, journal_mode, synchronous, foreign_keys, recursive_triggers, busy_timeout_ms }, {
      schema_version: 1, journal_mode: "wal", synchronous: 2, foreign_keys: 1, recursive_triggers: 1, busy_timeout_ms: 5000,
    });
    assert.equal(standalone.isTransaction, false);
    standalone.exec("INSERT INTO trading_systems VALUES ('standalone', 'Synthetic', 'draft', 0, 0)");
  }
  const db = await open_fixture_database_for_tests(path, { busy_timeout_ms: 50 });
  t.after(() => db.close());
  assert.equal(await db.execute("get_system", "standalone"), true);
  assert.equal((await db.execute("get_database_info", undefined)).busy_timeout_ms, 50);
});

test("typed operations can read and write atomically; close drains accepted work", async (t) => {
  const path = join(create_directory_for_tests(), "close.sqlite");
  const db = await open_fixture_database_for_tests(path);
  t.after(() => db.close());
  const writes = Array.from({ length: 4 }, () => db.execute("ensure_system", "same"));
  const closing = db.close();
  assert.equal(db.close(), closing);
  await assert.rejects(db.execute("get_system", "same"), is_failure("closed"));
  assert.deepEqual(await Promise.all(writes), [true, false, false, false].map((created) => ({ id: "same", created })));
  await closing;
  await assert.rejects(db.execute("get_system", "same"), is_failure("closed"));
});

test("a later reply settles a missing write reply even before close", async (t) => {
  const path = join(create_directory_for_tests(), "reply-gap.sqlite");
  const db = await open_fixture_database_for_tests(path);
  t.after(() => db.close());
  const outcome = observe_outcome_for_tests(db.execute("write_without_reply", "missing"));

  assert.equal(await db.execute("get_system", "missing"), true);
  assert.equal(outcome(), "outcome_unknown");
  assert.deepEqual(await db.execute("ensure_system", "next"), { id: "next", created: true });
});

test("normal close settles a missing final write reply and preserves an acknowledged write", async (t) => {
  const path = join(create_directory_for_tests(), "final-reply.sqlite");
  const db = await open_fixture_database_for_tests(path);
  t.after(() => db.close());
  const received = db.execute("ensure_system", "received");
  const outcome = observe_outcome_for_tests(db.execute("write_without_reply", "missing"));

  await db.close();
  assert.deepEqual(await received, { id: "received", created: true });
  using reopened = new DatabaseSync(path, { readOnly: true });
  assert.deepEqual(reopened.prepare("SELECT id FROM trading_systems ORDER BY id").all().map((row) => row.id), ["missing", "received"]);
  assert.equal(outcome(), "outcome_unknown");
});

test("messageerror settles an unreadable write reply and leaves the connection usable", async (t) => {
  const db = await open_fixture_database_for_tests(join(create_directory_for_tests(), "unreadable-reply.sqlite"));
  t.after(() => db.close());
  const unreadable = Promise.withResolvers<void>();
  const emit = Worker.prototype.emit;
  t.mock.method(Worker.prototype, "emit", function (this: Worker, event: string | symbol, ...args: unknown[]) {
    const [message] = args;
    if (event === "message" && message && typeof message === "object" && "kind" in message && message.kind === "result") {
      unreadable.resolve();
      return Reflect.apply(emit, this, ["messageerror", new Error("Synthetic deserialization failure")]);
    }
    return Reflect.apply(emit, this, [event, ...args]);
  });

  const outcome = observe_outcome_for_tests(db.execute("ensure_system", "unreadable"));
  await unreadable.promise;
  t.mock.restoreAll();
  await setImmediate();
  assert.equal(outcome(), "outcome_unknown");
  assert.equal(await db.execute("get_system", "unreadable"), true);
});

test("unregistered operation names and invalid payloads leave the connection usable", async (t) => {
  const db = await open_fixture_database_for_tests(join(create_directory_for_tests(), "input.sqlite"));
  t.after(() => db.close());
  await assert.rejects(Reflect.apply(db.execute, db, ["constructor", undefined]), is_failure("operation"));
  await assert.rejects(Reflect.apply(db.execute, db, ["ensure_system", 1]), is_failure("operation"));
  assert.deepEqual(await db.execute("list_systems", undefined), []);
});

test("deferred foreign key COMMIT failure rolls back and the original connection can write", async (t) => {
  const path = join(create_directory_for_tests(), "commit.sqlite");
  const db = await open_fixture_database_for_tests(path);
  t.after(() => db.close());
  await assert.rejects(db.execute("fail_commit", "invalid"), is_sqlite_failure(19, 787));
  assert.equal(await db.execute("get_system", "invalid"), false);
  assert.deepEqual(await db.execute("ensure_system", "valid"), { id: "valid", created: true });
  await db.close();
  const reopened = await open_fixture_database_for_tests(path);
  t.after(() => reopened.close());
  assert.deepEqual(await reopened.execute("list_systems", undefined), ["valid"]);
});

test("rollback failure discards the Worker and settles all queued requests", async (t) => {
  const path = join(create_directory_for_tests(), "rollback.sqlite");
  const db = await open_fixture_database_for_tests(path);
  t.after(() => db.close());
  const failed = db.execute("fail_rollback", "rollback-failure");
  const queued = db.execute("ensure_system", "queued");
  await Promise.all([
    assert.rejects(failed, is_failure("rollback_failed")),
    assert.rejects(queued, is_failure("outcome_unknown")),
  ]);
  await assert.rejects(db.execute("get_system", "queued"), is_failure("closed"));
  await db.close();
  const reopened = await open_fixture_database_for_tests(path);
  t.after(() => reopened.close());
  assert.deepEqual(await reopened.execute("list_systems", undefined), []);
});

test("cancellation cancels queued and uncommitted work and preserves an acknowledged commit", { timeout: 15_000 }, async (t) => {
  const dir = create_directory_for_tests();
  const db = await open_fixture_database_for_tests(join(dir, "cancel.sqlite"));
  const active = new AbortController();
  const queued = new AbortController();
  const gate = { ready: join(dir, "active-ready"), release: join(dir, "active-release") };
  const late = { ready: join(dir, "late-ready"), release: join(dir, "late-release") };
  t.after(async () => {
    writeFileSync(gate.release, "release");
    writeFileSync(late.release, "release");
    await db.close();
  });

  await assert.rejects(db.execute("ensure_system", "pre-aborted", AbortSignal.abort()), is_failure("cancelled"));
  const active_result = assert.rejects(db.execute("pause_write", { id: "active", gate }, active.signal), is_failure("cancelled"));
  const queued_result = assert.rejects(db.execute("ensure_system", "queued", queued.signal), is_failure("cancelled"));
  await wait_for_file_for_tests(gate.ready);
  active.abort();
  queued.abort();
  writeFileSync(gate.release, "release");
  await Promise.all([active_result, queued_result]);

  const late_abort = new AbortController();
  const committed = db.execute("pause_after_commit", { id: "committed", gate: late }, late_abort.signal);
  await wait_for_file_for_tests(late.ready);
  late_abort.abort();
  writeFileSync(late.release, "release");
  await committed;
  assert.deepEqual(await db.execute("list_systems", undefined), ["committed"]);
});

for (const after_commit of [false, true]) {
  test(`Worker exit ${after_commit ? "after COMMIT before receipt" : "before COMMIT"} requires checking the identity`, async (t) => {
    const path = join(create_directory_for_tests(), "exit.sqlite");
    const db = await open_fixture_database_for_tests(path);
    t.after(() => db.close());
    const first = db.execute("exit_during_write", { id: "recover", after_commit });
    const queued = db.execute("ensure_system", "queued");
    await Promise.all([
      assert.rejects(first, is_failure("outcome_unknown")),
      assert.rejects(queued, is_failure("outcome_unknown")),
    ]);
    await db.close();
    const reopened = await open_fixture_database_for_tests(path);
    t.after(() => reopened.close());
    assert.equal(await reopened.execute("get_system", "recover"), after_commit);
    assert.equal(await reopened.execute("get_system", "queued"), false);
    assert.deepEqual(await reopened.execute("ensure_system", "recover"), { id: "recover", created: !after_commit });
  });
}

test("SIGKILL before and after COMMIT retains only the committed identity on reopen", { timeout: 15_000 }, async (t) => {
  const dir = create_directory_for_tests();
  const path = join(dir, "crash.sqlite");
  for (const boundary of ["before_commit", "after_commit"]) {
    const id = `killed_${boundary}`;
    const ready = join(dir, `${boundary}.ready`);
    const release = join(dir, `${boundary}.release`);
    const proc = start_process_for_tests(t, `crash_${boundary}`, path, id, ready, release);
    await wait_for_file_for_tests(ready);
    assert.equal(proc.child.kill("SIGKILL"), true);
    assert.deepEqual(await proc.exit, [null, "SIGKILL"]);
    const reopened = await open_fixture_database_for_tests(path);
    try {
      assert.deepEqual(await reopened.execute("list_systems", undefined), boundary === "before_commit" ? [] : [id]);
    } finally {
      await reopened.close();
    }
  }
});

test("extended BUSY_SNAPSHOT is classified as BUSY and a bounded retry rereads the snapshot", async (t) => {
  const path = join(create_directory_for_tests(), "snapshot.sqlite");
  const db = await open_database(path);
  await db.close();
  using reader = new DatabaseSync(path);
  using writer = new DatabaseSync(path);
  const count = () => Number(reader.prepare("SELECT count(*) AS n FROM trading_systems").get()?.n);
  const insert = (id: string) => writer.prepare("INSERT INTO trading_systems VALUES (?, 'Synthetic', 'draft', 0, 0)").run(id);
  const upgrade = () => reader.exec("UPDATE trading_systems SET updated_at = 1");
  assert.throws(() => run_transaction(reader, "read", 1, undefined, () => {
    count();
    insert("one");
    upgrade();
  }), is_sqlite_failure(5, 517));
  assert.equal(reader.isTransaction, false);
  const reads: number[] = [];
  run_transaction(reader, "read", 2, undefined, () => {
    const seen = count();
    reads.push(seen);
    if (seen === 1) insert("two");
    upgrade();
  });
  assert.deepEqual(reads, [1, 2]);
});

test("a contended write can retry and observe the other process's committed identity", { timeout: 15_000 }, async (t) => {
  const path = join(create_directory_for_tests(), "retry.sqlite");
  const db = await open_fixture_database_for_tests(path, { busy_timeout_ms: 100, max_attempts: 5 });
  t.after(() => db.close());
  const holder = start_process_for_tests(t, "hold", path, "competing-id");
  assert.equal(await holder.message, "locked");
  const result = db.execute("ensure_system", "competing-id");
  const release = setTimeout(225).then(() => holder.child.send("release"));
  const [receipt] = await Promise.all([result, release]);
  assert.deepEqual(receipt, { id: "competing-id", created: false });
  assert.deepEqual(await holder.exit, [0, null]);
  assert.deepEqual(await db.execute("list_systems", undefined), ["competing-id"]);
});

test("five rounds of process contention and 100 acknowledged short writes", { timeout: 25_000 }, async (t) => {
  const dir = create_directory_for_tests();
  for (let round = 1; round <= 5; round++) {
    const path = join(dir, `probe-${round}.sqlite`);
    const db = await open_fixture_database_for_tests(path, { busy_timeout_ms, max_attempts: 1 });
    t.after(() => db.close());
    const info = await db.execute("get_database_info", undefined);
    const holder = start_process_for_tests(t, "hold", path, "contested");
    assert.equal(await holder.message, "locked");

    await db.execute("start_busy_probe", undefined);
    const ticks: bigint[] = [];
    const timer = setInterval(() => ticks.push(process.hrtime.bigint()), 10);
    try {
      await assert.rejects(db.execute("ensure_system", "contested"), is_sqlite_failure(5, 5));
    } finally {
      clearInterval(timer);
    }
    const { begin_ns, busy_ns } = await db.execute("read_busy_probe", undefined);
    assert.ok(begin_ns > 0n && busy_ns > begin_ns);
    const busy_ms = Number(busy_ns - begin_ns) / 1_000_000;
    const callbacks = ticks.filter((tick) => tick >= begin_ns && tick <= busy_ns).length;
    assert.ok(busy_ms > 150, `Expected more than 150 ms waiting for BUSY, got ${busy_ms}`);
    assert.ok(callbacks >= 2, `Only ${callbacks} main-thread callbacks during the BUSY wait`);

    holder.child.send("release");
    assert.deepEqual(await holder.exit, [0, null]);
    assert.deepEqual(await db.execute("ensure_system", "contested"), { id: "contested", created: false });

    let successes = 0;
    const writes_start = performance.now();
    for (let index = 0; index < 100; index++) {
      if ((await db.execute("ensure_system", `short-${index}`)).created) successes++;
    }
    const writes_ms = performance.now() - writes_start;
    assert.equal(successes, 100);
    const expected = ["contested", ...Array.from({ length: 100 }, (_, index) => `short-${index}`)].sort();
    assert.deepEqual(await db.execute("list_systems", undefined), expected);
    await db.close();
    const reopened = await open_fixture_database_for_tests(path);
    try {
      assert.deepEqual(await reopened.execute("list_systems", undefined), expected);
    } finally {
      await reopened.close();
    }
    t.diagnostic(JSON.stringify({ round, node: info.node_version, sqlite: info.sqlite_version, busy_ms, callbacks, primary: 5,
      extended: 5, successful_short_writes: successes, writes_ms }));
  }
});

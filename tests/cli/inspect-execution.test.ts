import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";

const root = resolve(import.meta.dirname, "../..");
const schema = readFileSync(join(root, "src/store/schema.sql"), "utf8");
const private_text = "synthetic-private-execution";
const scope_a = `${private_text}-a`;
const scope_b = `${private_text}-b`;
const general = `${private_text}-general`;

function create_sandbox_for_tests(t: TestContext) {
  const home = mkdtempSync(join(import.meta.dirname, ".inspect-execution-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const data = join(home, "data");
  mkdirSync(data);
  return { home, data, path: join(data, `${private_text}.sqlite`) };
}

function run_cli_for_tests(home: string, ...args: string[]) {
  const result = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", "--import", "tsx", "src/cli/main.ts", ...args], {
    cwd: root,
    encoding: "utf8",
    env: { HOME: home, TMPDIR: home, TSX_DISABLE_CACHE: "1" },
    timeout: 10_000,
    killSignal: "SIGKILL",
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  assert.ok(!(result.stdout + result.stderr).includes(private_text));
  assert.ok(!(result.stdout + result.stderr).includes(home));
  assert.deepEqual(readdirSync(home), ["data"]);
  return result;
}

function snapshot_files_for_tests(directory: string) {
  return readdirSync(directory).sort().map((name) => {
    const path = join(directory, name);
    const stat = statSync(path, { bigint: true });
    return { name, modified: stat.mtimeNs, changed: stat.ctimeNs, bytes: readFileSync(path) };
  });
}

function seed_session_for_tests(db: DatabaseSync, scope: string, session: string) {
  db.exec(`
    BEGIN;
    INSERT INTO trading_systems VALUES ('system-${session}', '${private_text}', 'active', 1, 1);
    INSERT INTO trading_sessions (id, system_id, status, route_json, schema_version, created_at)
      VALUES ('${session}', 'system-${session}', 'active', '{}', 1, 1);
    INSERT INTO conversation_scopes VALUES ('${scope}', 'session', '${session}', 1);
    INSERT INTO accounts (id, exchange, network, external_account_id, credential_config_ref,
      capabilities_json, read_authorization_json, schema_version, created_at)
      VALUES ('account-${session}', 'hyperliquid', 'testnet', '${session}', '${private_text}-credential-ref', '{}', '{}', 1, 1);
    INSERT INTO inbox_events (id, scope_id, source, source_event_id, kind, seq, payload_json, principal_json,
      schema_version, received_at, semantic_status)
      VALUES ('input-${session}', '${scope}', 'http', '${session}', 'user_message', 1,
        '{"text":"${private_text}"}', '{"user":"${private_text}"}', 1, 1, 'pending');
    INSERT INTO proposals VALUES ('proposal-${session}', '${session}', 'presented', 1);
    INSERT INTO proposal_items (id, proposal_id, session_id, system_id, account_id, kind,
      intent_json, schema_version, status, created_at)
      VALUES ('bind-${session}', 'proposal-${session}', '${session}', 'system-${session}', 'account-${session}', 'account_bind', '{}', 1, 'proposed', 1),
        ('item-${session}', 'proposal-${session}', '${session}', 'system-${session}', 'account-${session}', 'order', '{}', 1, 'proposed', 1);
    INSERT INTO proposal_views (id, proposal_id, session_id, revision, display_json,
      calculation_basis_json, replacement_map_json, schema_version, created_at)
      VALUES ('view-${session}', 'proposal-${session}', '${session}', 1, '{}', '{}', '[]', 1, 1);
    INSERT INTO proposal_view_items VALUES
      ('view-${session}', 'bind-${session}', 'proposal-${session}', '${session}', 0),
      ('view-${session}', 'item-${session}', 'proposal-${session}', '${session}', 1);
    UPDATE proposal_views SET sealed_at = 1 WHERE id = 'view-${session}';
    INSERT INTO proposal_decisions (id, request_id, view_id, proposal_id, session_id, input_id, action, outcome,
      selection_count, first_selected_item_id, principal_json, result_json, schema_version, created_at)
      VALUES ('decision-${session}', '${session}', 'view-${session}', 'proposal-${session}', '${session}', 'input-${session}',
        'approve', 'accepted', 2, 'bind-${session}', '{}', '{}', 1, 1);
    INSERT INTO proposal_decision_items (decision_id, view_id, item_id, proposal_id, session_id, ordinal, selection_count)
      SELECT 'decision-${session}', view_id, item_id, proposal_id, session_id, ordinal, 2
      FROM proposal_view_items WHERE view_id = 'view-${session}';
    UPDATE proposal_items SET approval_decision_id = 'decision-${session}', approved_view_id = 'view-${session}', status = 'approved'
      WHERE session_id = '${session}';
    INSERT INTO account_bindings (id, account_id, session_id, approval_item_id, binding_generation, status, opened_at)
      VALUES ('binding-${session}', 'account-${session}', '${session}', 'bind-${session}', 1, 'active', 1);
    WITH kinds(kind) AS (VALUES ('calculation'), ('receipt'), ('observation'))
    INSERT INTO context_records (id, kind, session_id, account_id, scope_json, source, revision, content_json, schema_version, created_at)
      SELECT kind || '-${session}', kind, '${session}', 'account-${session}', '{}', 'fixture', 1, '{"data":"${private_text}"}', 1, 1 FROM kinds;
    COMMIT;
  `);
}

function insert_attempt_for_tests(db: DatabaseSync, arg: {
  session: string; id: string; status: string; outcome: "unknown" | null; manual?: boolean;
}) {
  const { session, id, status, outcome, manual } = arg;
  db.prepare(`INSERT INTO order_attempts (id, item_id, account_id, session_id, binding_id, client_order_id,
    operation_key, request_json, calculation_record_id, receipt_record_id, status, reconciliation_outcome,
    schema_version, created_at, finished_at, manual_review_requested_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, ?, ?)`)
    .run(id, `item-${session}`, `account-${session}`, session, `binding-${session}`, `client-${id}`, `operation-${id}`,
      JSON.stringify({ request: private_text }), `calculation-${session}`, `receipt-${session}`, status, outcome,
      status === "succeeded" || status === "failed" ? 2 : null, manual ? 3 : null);
}

function insert_job_for_tests(db: DatabaseSync, arg: {
  scope: string; session: string; kind: "submit_order" | "reconcile_order"; status: string; attempt?: string;
}) {
  const { scope, session, kind, status, attempt = null } = arg;
  const id = `${scope}-${kind}-${status}`;
  const running = status === "running";
  db.prepare(`INSERT INTO jobs (id, kind, scope_id, item_id, attempt_id, dedupe_key, payload_json, schema_version,
    status, available_at, claim_generation, lease_owner, lease_expires_at, max_attempts, error_json, created_at, finished_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, 1, ?, ?, ?, 5, ?, 1, ?)`)
    .run(id, kind, scope, kind === "submit_order" ? `item-${session}` : null, attempt, id,
      JSON.stringify({ data: private_text }), status, running ? 1 : 0, running ? private_text : null, running ? 3 : null,
      JSON.stringify({ error: private_text }), status === "queued" || running ? null : 2);
}

function insert_order_for_tests(db: DatabaseSync, session: string, status: string, origin: string | null = session) {
  const id = `${session}-order-${status}`;
  db.prepare(`INSERT INTO orders (id, account_id, exchange_namespace, exchange_order_id, origin_session_id,
    attribution_source, status, price, quantity, filled_quantity, last_observation_id, schema_version, recorded_at)
    VALUES (?, ?, ?, ?, ?, 'exchange', ?, '876543.21001', '65432.10987', '65432.10987', ?, 1, 2)`)
    .run(id, `account-${session}`, `${private_text}-market`, `native-${id}`, origin, status, `observation-${session}`);
  return id;
}

function insert_fill_for_tests(db: DatabaseSync, arg: { session: string; suffix: string; origin: string | null; order?: string }) {
  const { session, suffix, origin, order = null } = arg;
  const id = `${session}-fill-${suffix}`;
  db.prepare(`INSERT INTO fills (id, account_id, exchange_namespace, exchange_fill_id, order_id, origin_session_id,
    attribution_source, price, quantity, fee, fee_asset, observation_id, executed_at, recorded_at)
    VALUES (?, ?, ?, ?, ?, ?, 'exchange', '876543.21001', '65432.10987', '543.21008', ?, ?, 2, 2)`)
    .run(id, `account-${session}`, `${private_text}-market`, `native-${id}`, order, origin, `${private_text}-asset`, `observation-${session}`);
}

const no_jobs = { total: 0, queued: 0, running: 0, succeeded: 0, cancelled: 0, dead_letter: 0 };
const no_attempts = {
  total: 0, prepared: 0, running: 0, succeeded: 0, failed: 0, response_lost: 0, unknown: 0, manual_review_requested: 0,
};
const no_orders = { total: 0, unknown: 0, open: 0, partially_filled: 0, filled: 0, cancelled: 0, rejected: 0, expired: 0 };

function read_report_for_tests(home: string, ...args: string[]) {
  const result = run_cli_for_tests(home, "inspect", ...args);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  assert.equal(result.stdout.trimEnd().split("\n").length, 1);
  assert.doesNotMatch(result.stdout, /876543\.21001|65432\.10987|543\.21008|SELECT|PRAGMA/);
  return JSON.parse(result.stdout);
}

test("inspect execution counts committed rows by ConversationScope with a live WAL", (t) => {
  const { home, data, path } = create_sandbox_for_tests(t);
  {
    using seed = new DatabaseSync(path);
    seed.exec(schema);
    seed.exec(`INSERT INTO conversation_scopes VALUES ('${general}', 'general', NULL, 1)`);
    seed_session_for_tests(seed, scope_a, scope_b);
    seed_session_for_tests(seed, scope_b, scope_a);
  }
  const checkpointed = readFileSync(path);
  using writer = new DatabaseSync(path);
  writer.exec("PRAGMA wal_autocheckpoint = 0; BEGIN IMMEDIATE");
  for (const status of ["prepared", "running", "succeeded", "failed", "response_lost"]) {
    insert_attempt_for_tests(writer, { session: scope_b, id: `${private_text}-${status}`, status,
      outcome: status === "running" || status === "response_lost" ? "unknown" : null,
      manual: status === "response_lost" });
  }
  insert_attempt_for_tests(writer, { session: scope_a, id: `${private_text}-other-attempt`, status: "response_lost", outcome: null });
  writer.prepare(`INSERT INTO jobs (id, kind, scope_id, dedupe_key, payload_json, schema_version, status,
    available_at, max_attempts, created_at) VALUES (?, 'session_driver', ?, ?, '{}', 1, 'queued', 1, 1, 1)`)
    .run(`${private_text}-driver`, scope_a, `${private_text}-driver`);
  for (const status of ["queued", "running", "succeeded", "cancelled", "dead_letter"]) {
    insert_job_for_tests(writer, { scope: scope_a, session: scope_b, kind: "submit_order", status });
  }
  insert_job_for_tests(writer, { scope: scope_a, session: scope_b, kind: "reconcile_order", status: "succeeded", attempt: `${private_text}-response_lost` });
  insert_job_for_tests(writer, { scope: scope_b, session: scope_a, kind: "reconcile_order", status: "dead_letter", attempt: `${private_text}-other-attempt` });
  for (const status of ["unknown", "open", "partially_filled", "filled", "cancelled", "rejected", "expired"]) {
    insert_order_for_tests(writer, scope_b, status);
  }
  insert_order_for_tests(writer, scope_a, "open");
  insert_order_for_tests(writer, scope_a, "unknown", null);
  insert_fill_for_tests(writer, { session: scope_b, suffix: "unlinked", origin: scope_b });
  insert_fill_for_tests(writer, { session: scope_b, suffix: "unassigned", origin: null, order: `${scope_b}-order-open` });
  insert_fill_for_tests(writer, { session: scope_a, suffix: "other", origin: scope_a });
  writer.exec("COMMIT");
  assert.deepEqual(writer.prepare("PRAGMA foreign_key_check").all(), []);
  const committed_size = statSync(path + "-wal").size;
  writer.exec("PRAGMA cache_size = 1; BEGIN IMMEDIATE");
  insert_fill_for_tests(writer, { session: scope_b, suffix: "uncommitted", origin: scope_b });
  writer.exec("CREATE TABLE fixture_spill (payload BLOB) STRICT; INSERT INTO fixture_spill VALUES (zeroblob(65536))");
  assert.ok(statSync(path + "-wal").size > committed_size);
  assert.deepEqual(readFileSync(path), checkpointed);
  const before = snapshot_files_for_tests(data);

  const args = ["--db", path, "--limit", "1"];
  const { execution, ...legacy } = read_report_for_tests(home, "--execution", ...args, "--scope", scope_a);
  assert.deepEqual(read_report_for_tests(home, ...args, "--scope", scope_a), legacy);
  assert.equal(legacy.scope, "session");
  const a = {
    jobs: {
      submit_order: { total: 5, queued: 1, running: 1, succeeded: 1, cancelled: 1, dead_letter: 1 },
      reconcile_order: { ...no_jobs, total: 1, succeeded: 1 },
    },
    order_attempts: { total: 5, prepared: 1, running: 1, succeeded: 1, failed: 1, response_lost: 1, unknown: 2, manual_review_requested: 1 },
    orders: { total: 7, unknown: 1, open: 1, partially_filled: 1, filled: 1, cancelled: 1, rejected: 1, expired: 1 },
    fills: { total: 1 },
  };
  assert.deepEqual(execution, a);
  assert.deepEqual(read_report_for_tests(home, "--execution", ...args, "--scope", scope_b).execution, {
    jobs: { submit_order: no_jobs, reconcile_order: { ...no_jobs, total: 1, dead_letter: 1 } },
    order_attempts: { ...no_attempts, total: 1, response_lost: 1, unknown: 1 },
    orders: { ...no_orders, total: 1, open: 1 },
    fills: { total: 1 },
  });
  assert.deepEqual(read_report_for_tests(home, "--execution", ...args, "--scope", general).execution, {
    jobs: { submit_order: no_jobs, reconcile_order: no_jobs }, order_attempts: no_attempts, orders: no_orders, fills: { total: 0 },
  });
  assert.deepEqual(read_report_for_tests(home, "--execution", ...args).execution, {
    jobs: { ...a.jobs, reconcile_order: { ...no_jobs, total: 2, succeeded: 1, dead_letter: 1 } },
    order_attempts: { ...a.order_attempts, total: 6, response_lost: 2, unknown: 3 },
    orders: { ...a.orders, total: 9, unknown: 2, open: 2 },
    fills: { total: 3 },
  });
  assert.deepEqual(snapshot_files_for_tests(data), before);
  writer.exec("ROLLBACK");
});

test("inspect execution fails with redacted errors and preserves the source files", (t) => {
  const { home, data, path } = create_sandbox_for_tests(t);
  const missing = join(data, `${private_text}-missing.sqlite`);
  const incomplete = join(data, `${private_text}-incomplete.sqlite`);
  const legacy = join(data, `${private_text}-legacy.sqlite`);
  {
    using seed = new DatabaseSync(path);
    seed.exec(schema);
  }
  {
    using seed = new DatabaseSync(legacy);
    seed.exec(schema);
    seed.exec("DROP TABLE fills");
  }
  using writer = new DatabaseSync(path);
  writer.exec(`INSERT INTO conversation_scopes VALUES ('${general}', 'general', NULL, 1)`);
  copyFileSync(path, incomplete);
  copyFileSync(path + "-wal", incomplete + "-wal");
  const invalid = join(data, `${private_text}-invalid.sqlite`);
  writeFileSync(invalid, private_text);
  const before = snapshot_files_for_tests(data);

  const help = run_cli_for_tests(home, "inspect", "--help");
  assert.equal(help.status, 0);
  assert.equal(help.stderr, "");
  assert.match(help.stdout, /--execution/);
  assert.equal(Object.hasOwn(read_report_for_tests(home, "--db", legacy), "execution"), false);
  for (const [exit, code, args] of [
    [2, "INVALID_ARGUMENTS", ["--db", path, "--execution"]],
    [3, "DATABASE_UNAVAILABLE", ["--db", missing]],
    [3, "DATABASE_UNAVAILABLE", ["--db", invalid]],
    [3, "DATABASE_UNAVAILABLE", ["--db", legacy]],
    [4, "DATABASE_SNAPSHOT_UNAVAILABLE", ["--db", incomplete]],
    [5, "SCOPE_NOT_FOUND", ["--db", path, "--scope", "' OR 1=1 --"]],
  ] as const) {
    const result = run_cli_for_tests(home, "inspect", "--execution", ...args);
    assert.equal(result.status, exit, result.stderr);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr, `${JSON.stringify({ schema_version: 1, error: { code } })}\n`);
  }
  assert.deepEqual(snapshot_files_for_tests(data), before);
});

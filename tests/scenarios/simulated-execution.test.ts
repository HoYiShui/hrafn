import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { create_core_fixture_for_tests, run_entry_for_tests } from "./core-fixture.js";
import { create_reader_for_tests, create_simulator_for_tests, type Submission } from "./simulator/fixture.js";
import { order_ref, stored_fill } from "./simulator/protocol.js";

const account = "demo-empty";
const quantity = "0.01";
const system = { kind: "system_version", content: {
  trading_logic: "synthetic", entry_exit_conditions: "synthetic", position_management: "synthetic",
} };
const display = z.object({ state: z.literal("presented"), approve: z.looseObject({ kind: z.string() }) });
const order_display = display.extend({ approve: z.object({ kind: z.literal("record_order_confirmation"), args: z.object({
  view_ref: z.uuid(), item_refs: z.tuple([z.uuid()]), decision: z.literal("approve"),
}) }) });
const attempt = z.object({ id: z.uuid(), item_id: z.uuid(), account_id: z.string(), session_id: z.uuid(), binding_id: z.uuid(),
  client_order_id: z.string(), status: z.string(), reconciliation_outcome: z.string().nullable() });
const fill_fact = stored_fill.extend({ price: z.string(), executed_at_ms: z.int().nonnegative() });
const entry = "src/bootstrap/role-process.ts";
const five_rounds = process.argv.includes("--five-rounds");
type App = Awaited<ReturnType<typeof create_core_fixture_for_tests>>;
type Ledger = Awaited<ReturnType<Awaited<ReturnType<typeof create_simulator_for_tests>>["inspect"]>>;
type RoleProcess = ReturnType<typeof run_entry_for_tests>;

async function wait_for_evidence<T>(label: string, read: () => T | Promise<T>, satisfies: (value: T) => boolean, timeout_ms = 15_000) {
  const deadline = performance.now() + timeout_ms;
  for (;;) {
    const value = await read();
    if (satisfies(value)) return value;
    assert.ok(performance.now() < deadline, `${label} timed out. Last observation: ${JSON.stringify(value)}`);
    await delay(20);
  }
}

async function stop_role_for_tests(proc: RoleProcess, signal: "SIGTERM" | "SIGKILL" = "SIGTERM") {
  assert.ok(proc.child.kill(signal), "expected a live role process");
  const kill = setTimeout(() => proc.child.kill("SIGKILL"), 5000);
  try {
    const result = await proc.finished;
    if (signal === "SIGKILL") assert.equal(result.signal, signal);
    else assert.equal(result.status, 0, result.stderr);
  } finally {
    clearTimeout(kill);
  }
}

async function start_execution_for_tests(t: TestContext, fault: Submission["fault"], fill_quantities?: string) {
  const roles = new Set<RoleProcess>();
  t.after(async () => {
    for (const role of roles) role.child.kill("SIGKILL");
    await Promise.allSettled([...roles].map(role => role.finished));
  });
  function track(proc: RoleProcess) {
    roles.add(proc);
    void proc.finished.then(() => roles.delete(proc), () => roles.delete(proc));
    return proc;
  }
  const app = await create_core_fixture_for_tests(t);
  const simulator = await create_simulator_for_tests();
  t.after(() => simulator.dispose());
  const { send_access, read_access } = await simulator.start();
  const sender = { HRAFN_SIM_SEND_PORT: String(send_access.port), HRAFN_SIM_SEND_TOKEN: send_access.token,
    HRAFN_SIM_FAULT: fault, HRAFN_SIM_FILL_QUANTITIES: fill_quantities };
  const reader = { HRAFN_SIM_READ_PORT: String(read_access.port), HRAFN_SIM_READ_TOKEN: read_access.token };
  async function start_core() {
    const proc = track(app.launch(sender, entry));
    await Promise.race([
      wait_for_evidence("core readiness", () => proc.stdout, output => output.includes('"kind":"core_ready"')),
      proc.finished.then(result => assert.fail(`core exited before readiness (${result.status}): ${result.stderr}`)),
    ]);
    return proc;
  }
  function start_reconciler() {
    return track(run_entry_for_tests("src/bootstrap/main.ts", ["--roles=reconciler"], {
      HRAFN_DB_PATH: app.db, HOME: dirname(app.db), ...reader,
    }));
  }
  return { app, simulator, read: create_reader_for_tests(read_access), start_core, start_reconciler };
}

async function post_session(app: App, session: string, body: object, id: string = randomUUID()) {
  const response = await app.api(`/v1/sessions/${session}`, { method: "POST", id, body });
  const receipt = z.looseObject({}).parse(await response.json());
  assert.equal(response.status, 200, JSON.stringify(receipt));
  return receipt;
}

async function call_session_cli(app: App, session: string, body: object) {
  const result = await app.cli(["session", session, "--request-id", randomUUID()], JSON.stringify(body));
  assert.equal(result.status, 0, result.stderr);
  return z.looseObject({}).parse(JSON.parse(result.stdout));
}

async function bind_execution_session(app: App, session: string) {
  const draft = display.parse(await post_session(app, session, { kind: "account_bind", account_ref: account }));
  return z.object({ state: z.literal("active"), binding_ref: z.uuid(), generation: z.int().positive() })
    .parse(await post_session(app, session, draft.approve));
}

async function create_execution_session(app: App) {
  const { session_ref } = z.object({ state: z.literal("created"), session_ref: z.uuid() })
    .parse(await call_session_cli(app, "new", { name: "synthetic execution replay" }));
  const system_draft = display.parse(await post_session(app, session_ref, system));
  const { version_ref } = z.object({ state: z.literal("confirmed"), version_ref: z.uuid() })
    .parse(await post_session(app, session_ref, system_draft.approve));
  const binding = await bind_execution_session(app, session_ref);
  return { session_ref, version_ref, ...binding };
}

type ExecutionSession = Awaited<ReturnType<typeof create_execution_session>>;

function record_execution_observation_for_tests(app: App, session: ExecutionSession) {
  using db = new DatabaseSync(app.db, { timeout: 5000 });
  db.exec("PRAGMA foreign_keys=ON");
  // Sizing selects the latest observation that strictly predates the sealed view.
  const observed_at = Date.now() - 1;
  db.prepare(`INSERT INTO context_records (id,kind,session_id,account_id,scope_json,source,revision,
    content_json,schema_version,observed_at,created_at) VALUES (?,'observation',?,?,?,'synthetic',1,?,1,?,?)`)
    .run(randomUUID(), session.session_ref, account, JSON.stringify({ binding_ref: session.binding_ref,
      generation: session.generation }), JSON.stringify({ positions: [], open_orders: [],
      margin: { kind: "known", value: { asset: "USDC", available: "50000" } },
      execution: { frozen: false, combination: "independent", reducible: [] },
    }), observed_at, observed_at);
}

async function present_order(app: App, session: ExecutionSession) {
  return order_display.parse(await post_session(app, session.session_ref, { kind: "order", items: [{ action: "place",
    account_ref: account, binding_ref: session.binding_ref, system_version_ref: session.version_ref, market: "BTC", side: "buy",
    position_effect: "increase", quantity: { kind: "absolute", quantity, unit: "base" }, method: { kind: "market" },
    protections: [], account_impact: "synthetic replay",
  }] }));
}

async function approve_orders(app: App, session: ExecutionSession, size: number) {
  record_execution_observation_for_tests(app, session);
  const drafts = await Promise.all(Array.from({ length: size }, () => present_order(app, session)));
  for (const [index, { approve }] of drafts.entries()) {
    const receipt = index === 0 ? await call_session_cli(app, session.session_ref, approve)
      : await post_session(app, session.session_ref, approve);
    assert.equal(receipt.state, "approved", JSON.stringify(receipt));
  }
  return drafts.map(({ approve }) => approve.args.item_refs[0]);
}

function list_attempts(db: DatabaseSync) {
  return z.array(attempt).parse(db.prepare(`SELECT id,item_id,account_id,session_id,binding_id,client_order_id,status,
    reconciliation_outcome FROM order_attempts ORDER BY client_order_id`).all());
}

function assert_original_attempts(db: DatabaseSync, session: ExecutionSession, items: string[], ledger: Ledger) {
  const attempts = list_attempts(db);
  assert.deepEqual(attempts.map(row => row.item_id).toSorted(), items.toSorted());
  assert.deepEqual(attempts.map(row => row.client_order_id), ledger.receipts.map(row => row.request.client_order_id).toSorted());
  for (const row of attempts) {
    assert.equal(row.client_order_id, `synthetic-${row.id}`);
    assert.equal(row.account_id, account);
    assert.equal(row.session_id, session.session_ref);
    assert.equal(row.binding_id, session.binding_ref);
  }
}

function assert_reconciled_orders(db: DatabaseSync, session: ExecutionSession, items: string[], ledger: Ledger) {
  assert_original_attempts(db, session, items, ledger);
  for (const row of list_attempts(db)) {
    assert.equal(row.status, "succeeded");
    assert.equal(row.reconciliation_outcome, "succeeded");
  }
  const orders = db.prepare(`SELECT a.client_order_id,o.account_id,o.origin_session_id,o.exchange_order_id,o.status,o.quantity,
    o.filled_quantity,o.attribution_source FROM orders o LEFT JOIN order_attempts a ON o.attempt_id=a.id
    ORDER BY a.client_order_id`).all();
  assert.deepEqual(orders.map(row => ({ ...row })), ledger.orders.toSorted((a, b) => a.client_order_id.localeCompare(b.client_order_id))
    .map(order => ({ client_order_id: order.client_order_id, account_id: account, origin_session_id: session.session_ref,
      exchange_order_id: String(order.order_id), status: order.status, quantity: order.quantity,
      filled_quantity: order.cumulative_filled, attribution_source: "submission" })));
  const fills = db.prepare(`SELECT f.exchange_fill_id,f.account_id,f.origin_session_id,o.exchange_order_id,f.price,f.quantity,
    f.executed_at,f.attribution_source FROM fills f LEFT JOIN orders o ON f.order_id=o.id ORDER BY f.exchange_fill_id`).all();
  const expected = z.array(fill_fact).parse(ledger.fills).toSorted((a, b) => a.fill_id.localeCompare(b.fill_id));
  assert.deepEqual(fills.map(row => ({ ...row })), expected.map(fill => ({ exchange_fill_id: fill.fill_id,
    account_id: account, origin_session_id: session.session_ref, exchange_order_id: String(fill.order_id),
    price: fill.price, quantity: fill.quantity, executed_at: fill.executed_at_ms, attribution_source: "submission" })));
}

function get_counts(db: DatabaseSync) {
  return db.prepare(`SELECT (SELECT count(*) FROM orders) AS orders, (SELECT count(*) FROM fills) AS fills,
    (SELECT count(*) FROM jobs WHERE kind='reconcile_order' AND status='succeeded') AS reconciled,
    (SELECT count(*) FROM jobs WHERE kind='submit_order' AND status IN ('queued','running')) AS pending_sends`).get();
}

async function wait_for_reconciliation(proc: RoleProcess, db: DatabaseSync, orders: number, fills: number) {
  await Promise.race([
    wait_for_evidence("reconciler cleared the backlog", () => get_counts(db), row =>
      row?.orders === orders && row.fills === fills && row.reconciled === orders, 30_000),
    proc.finished.then(result => assert.fail(`reconciler exited before clearing the backlog (${result.status}): ${result.stderr}`)),
  ]);
}

async function replay_lost_replies(t: TestContext, size: number) {
  const f = await start_execution_for_tests(t, "hide_filled_history");
  const core = await f.start_core();
  using db = new DatabaseSync(f.app.db, { readOnly: true, timeout: 500 });
  const session = await create_execution_session(f.app);
  const items = await approve_orders(f.app, session, size);
  await wait_for_evidence("approved intents reached simulator", async () => ({ receipts: (await f.simulator.inspect()).receipts.length,
    attempts: list_attempts(db), jobs: db.prepare("SELECT status,error_json FROM jobs WHERE kind='submit_order'").all() }),
  row => row.receipts >= size);
  await stop_role_for_tests(core, "SIGKILL");
  const hidden = await f.simulator.inspect();
  assert_original_attempts(db, session, items, hidden);
  assert.equal(hidden.receipts.length, size);
  assert.equal(hidden.submissions.length, size);
  assert.equal(hidden.orders.length, size);
  assert.equal(hidden.fills.length, size);
  assert.ok(hidden.receipts.every(row => row.reply_dropped && row.request.quantity === quantity && row.request.account_id === `sim-${account}`));
  assert.ok(hidden.orders.every(row => row.visible_at_ms === null && row.status === "filled"));
  assert.ok(hidden.fills.every(row => row.quantity === quantity));
  const refs = hidden.receipts.map(({ request: { account_id, client_order_id } }) => order_ref.parse({ account_id, client_order_id }));
  await Promise.all(refs.map(async ref => {
    assert.equal((await f.read.get_history(ref)).kind, "unknown");
    assert.equal(await f.read.get_open_order(ref), null);
  }));

  const before_release = f.start_reconciler();
  await Promise.race([
    wait_for_evidence("offline reconciler verified the history gap", () => list_attempts(db),
      rows => rows.every(row => row.reconciliation_outcome === "unknown"), 30_000),
    before_release.finished.then(result => assert.fail(`reconciler exited before observing the gap (${result.status}): ${result.stderr}`)),
  ]);
  assert.equal(get_counts(db)?.orders, 0);
  assert.equal(get_counts(db)?.fills, 0);
  assert.equal(get_counts(db)?.reconciled, 0);

  const hidden_restart = await f.start_core();
  await wait_for_evidence("restarted core drained pending sender work", () => get_counts(db), row => row?.pending_sends === 0, 30_000);
  await stop_role_for_tests(hidden_restart);
  await stop_role_for_tests(before_release);
  assert.deepEqual(await f.simulator.inspect(), hidden);
  assert.ok(list_attempts(db).every(row => row.status === "running" || row.status === "response_lost"));

  await Promise.all(refs.map(ref => f.simulator.release(ref)));
  const visible = await f.simulator.inspect();
  assert.ok(visible.orders.every(row => row.visible_at_ms !== null));
  assert.deepEqual(visible.receipts, hidden.receipts);
  assert.deepEqual(visible.submissions, hidden.submissions);
  assert.deepEqual(visible.fills, hidden.fills);
  const started_at = performance.now();
  const reconciler = f.start_reconciler();
  await wait_for_reconciliation(reconciler, db, size, size);
  const drain_ms = performance.now() - started_at;
  assert_reconciled_orders(db, session, items, visible);
  await stop_role_for_tests(reconciler);

  const recovered = await f.start_core();
  await wait_for_evidence("restarted core settled sender work", () => get_counts(db), row => row?.pending_sends === 0, 30_000);
  await stop_role_for_tests(recovered);
  assert.deepEqual(await f.simulator.inspect(), visible);
  assert_reconciled_orders(db, session, items, visible);
  const evidence = { intents: size, requests: visible.receipts.length, orders: visible.orders.length,
    fills: visible.fills.length, reconciler_start_to_drained_ms: Math.round(drain_ms) };
  t.diagnostic(JSON.stringify(evidence));
  return evidence;
}

test("recover lost submission replies with core stopped and check no resend across restarts", { timeout: 600_000 }, async t => {
  const rounds = five_rounds ? 5 : 1;
  const size = five_rounds ? 50 : 1;
  const timing: number[] = [];
  for (let index = 0; index < rounds; index++) {
    await t.test(`round ${index + 1} with ${size} independent intents`, async round => {
      timing.push((await replay_lost_replies(round, size)).reconciler_start_to_drained_ms);
    });
  }
  if (timing.length === rounds) {
    timing.sort((a, b) => a - b);
    t.diagnostic(JSON.stringify({ rounds, intents: rounds * size, reconciler_start_to_drained_ms: {
      median: timing[Math.floor(rounds / 2)], min: timing[0], max: timing.at(-1),
    } }));
  }
});

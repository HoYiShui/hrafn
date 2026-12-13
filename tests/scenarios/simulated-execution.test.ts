import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { session_history_page } from "../../src/contracts/session-history.js";
import { create_core_fixture_for_tests, run_entry_for_tests } from "./core-fixture.js";
import { create_reader_for_tests, create_sender_for_tests, create_simulator_for_tests, SimulatorHttpError,
  type Access, type History, type Submission } from "./simulator/fixture.js";
import { loopback, order_ref, stored_fill } from "./simulator/protocol.js";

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

async function wait_for_role_evidence<T>(proc: RoleProcess, label: string,
  read: () => T | Promise<T>, satisfies: (value: T) => boolean, timeout_ms = 30_000) {
  return wait_for_evidence(label, async () => {
    if (proc.child.exitCode !== null || proc.child.signalCode !== null) {
      const result = await proc.finished;
      assert.fail(`${label}: role exited (${result.status ?? result.signal}): ${result.stderr}`);
    }
    return read();
  }, satisfies, timeout_ms);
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
    await Promise.allSettled([...roles].map(role => stop_role_for_tests(role)));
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
  async function start_core(enable_sender = true) {
    const proc = track(app.launch(enable_sender ? sender : {}, entry));
    await wait_for_role_evidence(proc, "core readiness", () => proc.stdout, output => output.includes('"kind":"core_ready"'), 15_000);
    return proc;
  }
  function start_reconciler(access: Access<"read"> | "sender_only" = read_access) {
    const capability = access === "sender_only" ? sender : {
      HRAFN_SIM_READ_PORT: String(access.port), HRAFN_SIM_READ_TOKEN: access.token,
    };
    return track(run_entry_for_tests("src/bootstrap/main.ts", ["--roles=reconciler"], {
      HRAFN_DB_PATH: app.db, HOME: dirname(app.db), ...capability,
    }));
  }
  return { app, simulator, send_access, read_access, read: create_reader_for_tests(read_access), start_core, start_reconciler };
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

async function present_order(app: App, session: ExecutionSession) {
  return order_display.parse(await post_session(app, session.session_ref, { kind: "order", items: [{ action: "place",
    account_ref: account, binding_ref: session.binding_ref, system_version_ref: session.version_ref, market: "BTC", side: "buy",
    position_effect: "increase", quantity: { kind: "absolute", quantity, unit: "base" }, method: { kind: "market" },
    protections: [], account_impact: "synthetic replay",
  }] }));
}

async function approve_orders(app: App, session: ExecutionSession, size: number) {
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
  assert_reconciled_facts(db, session, ledger);
}

function assert_reconciled_facts(db: DatabaseSync, session: ExecutionSession, ledger: Ledger) {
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
    (SELECT count(*) FROM jobs WHERE kind='reconcile_order' AND claim_generation>0 AND status<>'running') AS queried,
    (SELECT count(*) FROM jobs WHERE kind='submit_order' AND status IN ('queued','running')) AS pending_sends`).get();
}

async function wait_for_reconciliation(proc: RoleProcess, db: DatabaseSync, orders: number, fills: number) {
  await wait_for_role_evidence(proc, "reconciler cleared the backlog", () => get_counts(db), row =>
    row?.orders === orders && row.fills === fills && row.reconciled === orders);
}

type Simulator = Awaited<ReturnType<typeof create_simulator_for_tests>>;

async function wait_for_submissions_for_tests(simulator: Simulator, db: DatabaseSync, count: number) {
  await wait_for_evidence("approved intents reached simulator", async () => ({
    receipts: (await simulator.inspect()).receipts.length,
    jobs: db.prepare(`SELECT status,error_json,count(*) AS count FROM jobs WHERE kind='submit_order'
      GROUP BY status,error_json ORDER BY status`).all(),
  }), row => row.receipts >= count);
  const ledger = await simulator.inspect();
  assert.equal(ledger.receipts.length, count);
  assert.equal(ledger.submissions.length, count);
  return ledger;
}

function get_submission_ref(ledger: Ledger) {
  const [receipt] = ledger.receipts;
  assert.ok(receipt);
  const { account_id, client_order_id } = receipt.request;
  return order_ref.parse({ account_id, client_order_id });
}

function get_terminal_reconciliation(db: DatabaseSync) {
  return {
    attempts: db.prepare("SELECT * FROM order_attempts ORDER BY id").all(),
    orders: db.prepare("SELECT * FROM orders ORDER BY id").all(),
    fills: db.prepare("SELECT * FROM fills ORDER BY id").all(),
    jobs: db.prepare("SELECT * FROM jobs WHERE kind='reconcile_order' ORDER BY id").all(),
  };
}

async function replay_lost_replies(t: TestContext, size: number) {
  const f = await start_execution_for_tests(t, "hide_filled_history");
  const core = await f.start_core();
  using db = new DatabaseSync(f.app.db, { readOnly: true, timeout: 500 });
  const session = await create_execution_session(f.app);
  const items = await approve_orders(f.app, session, size);
  await wait_for_submissions_for_tests(f.simulator, db, size);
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
  await wait_for_role_evidence(before_release, "offline reconciler verified the history gap", () => ({
    queried: get_counts(db)?.queried,
    unknown: list_attempts(db).filter(row => row.reconciliation_outcome === "unknown").length,
  }), row => row.queried === size && row.unknown === size);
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
  const now = Date.now();
  const claim_wait = z.object({ active_claims: z.int(), latest_lease_remaining_ms: z.int(), latest_retry_wait_ms: z.int() })
    .parse(db.prepare(`SELECT count(CASE WHEN status='running' AND lease_expires_at>? THEN 1 END) active_claims,
      max(0,coalesce(max(CASE WHEN status='running' THEN lease_expires_at-? END),0)) latest_lease_remaining_ms,
      max(0,coalesce(max(CASE WHEN status='queued' THEN available_at-? END),0)) latest_retry_wait_ms
      FROM jobs WHERE kind='reconcile_order'`).get(now, now, now));
  const started_at = performance.now();
  const reconciler = f.start_reconciler();
  await wait_for_reconciliation(reconciler, db, size, size);
  const drain_ms = performance.now() - started_at;
  assert_reconciled_orders(db, session, items, visible);
  await stop_role_for_tests(reconciler);
  const terminal = get_terminal_reconciliation(db);

  const recovered = await f.start_core();
  await wait_for_evidence("restarted core settled sender work", () => get_counts(db), row => row?.pending_sends === 0, 30_000);
  await stop_role_for_tests(recovered);
  assert.deepEqual(await f.simulator.inspect(), visible);
  assert.deepEqual(get_terminal_reconciliation(db), terminal);
  const evidence = { intents: size, requests: visible.receipts.length, orders: visible.orders.length,
    fills: visible.fills.length, ...claim_wait, reconciler_start_to_drained_ms: Math.round(drain_ms) };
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

test("a second market waits for the first receipt and resumes after manual review is requested", { timeout: 60_000 }, async t => {
  const f = await start_execution_for_tests(t, "hide_filled_history");
  const core = await f.start_core();
  const session = await create_execution_session(f.app);
  const items = ["BTC", "ETH"].map(market => ({ action: "place", account_ref: account, binding_ref: session.binding_ref,
    system_version_ref: session.version_ref, market, side: "sell", position_effect: "increase",
    quantity: { kind: "absolute", quantity, unit: "base" }, method: { kind: "market" },
    protections: [], account_impact: "independent simulated markets" }));
  const draft = display.parse(await post_session(f.app, session.session_ref, { kind: "order", items }));
  const approval = await call_session_cli(f.app, session.session_ref, draft.approve);
  const [first, second] = z.tuple([z.uuid(), z.uuid()]).parse(approval.item_refs);
  using db = new DatabaseSync(f.app.db, { readOnly: true, timeout: 1000 });
  const scope = z.string().parse(db.prepare("SELECT id FROM conversation_scopes WHERE session_id=?").get(session.session_ref)?.id);
  const inspect = async () => {
    const result = await wait_for_evidence("stable live WAL snapshot",
      () => f.app.cli(["inspect", "--execution", "--db", f.app.db, "--scope", scope]), value => {
        if (value.status !== 4) return true;
        assert.equal(value.stdout, "");
        assert.deepEqual(JSON.parse(value.stderr), { schema_version: 1, error: { code: "DATABASE_SNAPSHOT_UNAVAILABLE" } });
        return false;
      }, 5000);
    assert.equal(result.status, 0, result.stderr);
    return z.object({ execution: z.object({ order_attempts: z.object({ total: z.int(), unknown: z.int(), manual_review_requested: z.int() }),
      orders: z.object({ total: z.int() }), fills: z.object({ total: z.int() }) }) }).parse(JSON.parse(result.stdout)).execution;
  };
  const waiting = db.prepare(`SELECT status,json_extract(error_json,'$.reason') reason FROM jobs WHERE kind='submit_order' AND item_id=?`);
  await wait_for_role_evidence(core, "second member still pending", () => waiting.get(second),
    row => row?.status === "queued" && row.reason === "awaiting_combination_predecessor");
  const reconciler = f.start_reconciler();
  const reviews = db.prepare("SELECT count(*) n FROM order_attempts WHERE manual_review_requested_at IS NOT NULL");
  await wait_for_role_evidence(reconciler, "durable manual review", () => reviews.get()?.n, n => n === 1);
  const held = await f.simulator.inspect();
  assert_original_attempts(db, session, [first], held);
  assert.equal(held.receipts.length, 1);
  assert.deepEqual(await inspect(), { order_attempts: { total: 1, unknown: 1, manual_review_requested: 1 },
    orders: { total: 0 }, fills: { total: 0 } });
  await f.simulator.release(get_submission_ref(held));
  const resumed = await wait_for_role_evidence(core, "second member dispatched once", () => f.simulator.inspect(),
    ledger => ledger.receipts.length === 2);
  assert.deepEqual(resumed.receipts.map(row => row.request.trade?.market), ["BTC", "ETH"]);
  await f.simulator.release(order_ref.parse({ account_id: resumed.receipts[1]?.request.account_id,
    client_order_id: resumed.receipts[1]?.request.client_order_id }));
  await wait_for_reconciliation(reconciler, db, 2, 2);
  const settled = await inspect();
  assert.equal(settled.order_attempts.unknown, 0);
  assert.equal(settled.order_attempts.manual_review_requested, reviews.get()?.n);
  assert.equal(settled.orders.total, 2);
  assert.equal(settled.fills.total, 2);
  const ledger = await f.simulator.inspect();
  assert_reconciled_orders(db, session, [first, second], ledger);
  assert.equal(ledger.receipts.length, 2);
  assert.equal(db.prepare("SELECT count(*) n FROM outbox_messages WHERE dedupe_key=?").get(`submit_order:${second}:waiting`)?.n, 1);
  assert.equal(db.prepare(`SELECT count(*) n FROM outbox_messages WHERE dedupe_key LIKE 'reconcile_order:%:manual_review'`).get()?.n,
    reviews.get()?.n);
});

test("requires separate simulator capabilities and leaves execution disabled without a sender", { timeout: 30_000 }, async t => {
  const f = await start_execution_for_tests(t, "normal");
  const denied = { account_id: `sim-${account}`, client_order_id: `synthetic-${randomUUID()}` };
  const is_forbidden = (error: unknown) => error instanceof SimulatorHttpError && error.status === 403;
  await assert.rejects(create_sender_for_tests({ ...f.send_access, token: f.read_access.token })
    .submit_order({ ...denied, quantity, fault: "normal" }), is_forbidden);
  await assert.rejects(create_reader_for_tests({ ...f.read_access, token: f.send_access.token })
    .get_history(denied), is_forbidden);
  const core = await f.start_core(false);
  const session = await create_execution_session(f.app);
  await approve_orders(f.app, session, 1);
  await stop_role_for_tests(core);
  using db = new DatabaseSync(f.app.db, { readOnly: true, timeout: 500 });
  assert.equal(get_counts(db)?.pending_sends, 1);
  assert.deepEqual(list_attempts(db), []);
  assert.deepEqual(await f.simulator.inspect(), { receipts: [], submissions: [], orders: [], fills: [] });
  const rejected = f.start_reconciler("sender_only");
  const result = await rejected.finished;
  assert.notEqual(result.status, 0);
  assert.equal(result.signal, null);
  assert.match(result.stderr, /HRAFN_SIM_READ|query authorization|read capability/i);
  assert.deepEqual(await f.simulator.inspect(), { receipts: [], submissions: [], orders: [], fills: [] });
});

test("unbind an in-flight sender and reconcile late acceptance to its original Session and binding", { timeout: 90_000 }, async t => {
  const f = await start_execution_for_tests(t, "defer_acceptance");
  const core = await f.start_core();
  using db = new DatabaseSync(f.app.db, { readOnly: true, timeout: 500 });
  const original = await create_execution_session(f.app);
  const stale = await present_order(f.app, original);
  const unbind = display.parse(await post_session(f.app, original.session_ref, {
    kind: "account_unbind", binding_ref: original.binding_ref,
  }));
  const items = await approve_orders(f.app, original, 1);
  const pending = await wait_for_submissions_for_tests(f.simulator, db, 1);
  const ref = get_submission_ref(pending);
  assert_original_attempts(db, original, items, pending);
  assert.equal(pending.receipts[0]?.peer_closed_at_ms, null);
  assert.deepEqual(pending.orders, []);

  const closing = await post_session(f.app, original.session_ref, unbind.approve);
  assert.equal(closing.state, "closing", JSON.stringify(closing));
  const stopped = await wait_for_evidence("in-flight request disconnected after unbind", () => f.simulator.inspect(),
    ledger => ledger.receipts[0]?.peer_closed_at_ms != null);
  assert.deepEqual(stopped.orders, []);
  assert.deepEqual(stopped.submissions, pending.submissions);
  const released = await wait_for_evidence("core recorded sender exit and released the old binding", () => db.prepare(`SELECT
    b.status,b.closing_at,s.kind AS stopped_kind,r.kind AS release_kind,r.parent_id AS release_parent,s.id AS stopped_id,
    json_extract(s.content_json,'$.remaining') AS remaining, json_extract(s.scope_json,'$.generation') AS stopped_generation
    FROM account_bindings b LEFT JOIN context_records s ON s.id=b.sender_stopped_record_id
    LEFT JOIN context_records r ON r.id=b.release_record_id WHERE b.id=?`).get(original.binding_ref),
  row => row?.status === "closed");
  assert.equal(released?.stopped_kind, "sender_stopped");
  assert.equal(released?.release_kind, "binding_release");
  assert.equal(released?.release_parent, released?.stopped_id);
  assert.equal(released?.remaining, 0);
  assert.equal(released?.stopped_generation, original.generation);
  assert.ok(z.int().parse(stopped.receipts[0]?.peer_closed_at_ms) >= z.int().parse(released?.closing_at));

  const rebound = await create_execution_session(f.app);
  assert.notEqual(rebound.session_ref, original.session_ref);
  assert.notEqual(rebound.binding_ref, original.binding_ref);
  assert.equal(rebound.generation, original.generation + 1);
  const refused = await post_session(f.app, original.session_ref, stale.approve);
  assert.equal(refused.state, "refused", JSON.stringify(refused));
  await stop_role_for_tests(core);
  assert.equal((await f.read.get_history(ref)).kind, "unknown");

  await f.simulator.release(ref);
  const accepted = await f.simulator.inspect();
  assert.deepEqual(accepted.receipts, stopped.receipts);
  assert.deepEqual(accepted.submissions, pending.submissions);
  assert.equal(accepted.orders.length, 1);
  assert.equal(accepted.orders[0]?.status, "open");
  assert.equal(accepted.orders[0]?.cumulative_filled, "0");
  assert.deepEqual(accepted.fills, []);
  const reconciler = f.start_reconciler();
  await wait_for_order_facts_for_tests(reconciler, db, accepted);
  assert_reconciled_orders(db, original, items, accepted);
  await stop_role_for_tests(reconciler);
  const [original_attempt] = list_attempts(db);
  assert.ok(original_attempt);
  assert.partialDeepStrictEqual(db.prepare(`SELECT c.session_id,c.account_id,json_extract(c.scope_json,'$.binding_ref') binding_ref,
    json_extract(c.scope_json,'$.binding_generation') binding_generation FROM orders o
    JOIN context_records c ON c.id=o.last_observation_id WHERE o.attempt_id=?`).get(original_attempt.id), {
    session_id: original.session_ref, account_id: account, binding_ref: original.binding_ref, binding_generation: original.generation,
  });

  const recovered = await f.start_core(false);
  const history = await f.app.api(`/v1/sessions/${original.session_ref}?limit=100`);
  assert.equal(history.status, 200);
  const original_notices = session_history_page.parse(await history.json()).execution_notifications;
  assert.ok(original_notices?.some(notice => notice.attempt_ref === original_attempt.id && notice.item_ref === original_attempt.item_id
    && notice.kind === "order_update" && notice.acceptance === "accepted" && notice.order_status === "open"));
  const rebound_history = await f.app.api(`/v1/sessions/${rebound.session_ref}?limit=100`);
  assert.equal(rebound_history.status, 200);
  assert.equal(session_history_page.parse(await rebound_history.json()).execution_notifications, undefined);
  await stop_role_for_tests(recovered);
  assert.deepEqual(await f.simulator.inspect(), accepted);
});

async function wait_for_order_facts_for_tests(proc: RoleProcess, db: DatabaseSync, ledger: Ledger) {
  const [order] = ledger.orders;
  assert.ok(order);
  await wait_for_role_evidence(proc, `reconciler recorded ${order.status} with ${ledger.fills.length} fills`, () => ({
    order: db.prepare("SELECT status,filled_quantity FROM orders WHERE exchange_order_id=?").get(String(order.order_id)),
    counts: get_counts(db),
  }), row => row.order?.status === order.status && row.order.filled_quantity === order.cumulative_filled
    && row.counts?.orders === ledger.orders.length && row.counts.fills === ledger.fills.length);
}

async function start_history_replay_for_tests(t: TestContext, history: Extract<History, { kind: "found" }>) {
  const token = randomUUID();
  const { account_id, client_order_id } = history.order;
  const body = JSON.stringify(history);
  let count = 0;
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", `http://${loopback}`);
    if (request.headers.authorization !== `Bearer ${token}`) {
      response.writeHead(403).end();
      return;
    }
    if (request.method !== "GET" || url.pathname !== "/history"
      || url.searchParams.get("account_id") !== account_id || url.searchParams.get("client_order_id") !== client_order_id) {
      response.writeHead(404).end();
      return;
    }
    count++;
    response.writeHead(200, { "content-type": "application/json" }).end(body);
  });
  const listening = once(server, "listening");
  server.listen(0, loopback);
  await listening;
  t.after(() => server[Symbol.asyncDispose]());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return { access: { scope: "read", port: address.port, token } satisfies Access<"read">, get count() { return count; } };
}

for (const fault of ["partial_fill", "fail_protection"] satisfies Submission["fault"][]) {
  test(`reconcile ${fault} without replacing the parent order`, { timeout: 180_000 }, async t => {
    const f = await start_execution_for_tests(t, fault, "0.002,0.003");
    const core = await f.start_core();
    using db = new DatabaseSync(f.app.db, { readOnly: true, timeout: 500 });
    const session = await create_execution_session(f.app);
    const items = await approve_orders(f.app, session, 1);
    const initial = await wait_for_submissions_for_tests(f.simulator, db, 1);
    await stop_role_for_tests(core);
    assert_original_attempts(db, session, items, initial);
    assert.equal(initial.orders.length, 1);
    assert.deepEqual(initial.fills.map(fill => fill.quantity).toSorted(), ["0.002", "0.003"]);
    const ref = get_submission_ref(initial);
    const history = await f.read.get_history(ref);
    assert.equal(history.kind, "found");
    assert.equal(history.order.quantity, quantity);
    assert.equal(history.order.status, "partially_filled");
    assert.equal(history.order.cumulative_filled, "0.005");
    assert.equal(history.order.remaining_quantity, "0.005");
    assert.equal(history.order.protection, fault === "fail_protection" ? "failed" : "not_requested");
    assert.deepEqual(await f.read.get_open_order(ref), history.order);
    const events = await f.read.list_events(ref);
    const revisions = events.flatMap(event => event.kind === "order_snapshot" ? [event.revision] : []);
    assert.ok(revisions.slice(1).some((revision, index) => revision < (revisions[index] ?? 0)));
    const fill_events = events.flatMap(event => event.kind === "fill" ? [event.event_id] : []);
    assert.equal(new Set(fill_events).size, initial.fills.length);
    assert.ok(fill_events.length > initial.fills.length);

    const reconciler = f.start_reconciler();
    await wait_for_order_facts_for_tests(reconciler, db, initial);
    assert_reconciled_facts(db, session, initial);

    if (fault === "fail_protection") {
      const notices = db.prepare(`SELECT e.payload_json AS body FROM inbox_events e
        JOIN conversation_scopes c ON c.id=e.scope_id WHERE c.session_id=? AND e.kind IN ('order_update','system')
        UNION ALL SELECT o.content_json AS body FROM outbox_messages o
        JOIN conversation_scopes c ON c.id=o.scope_id WHERE c.session_id=?`);
      await wait_for_role_evidence(reconciler, "original Session recorded a protection failure notice", () =>
        notices.all(session.session_ref, session.session_ref).map(row => z.string().parse(row.body)), bodies =>
        bodies.some(body => /protection.{0,100}fail|fail.{0,100}protection|保护.{0,40}(失败|未生效|不足)/is.test(body)));
      await stop_role_for_tests(reconciler);
      assert.deepEqual(await f.simulator.inspect(), initial);
      assert_reconciled_facts(db, session, initial);
      return;
    }

    assert.ok("fill_next" in f.simulator && typeof f.simulator.fill_next === "function"
      && "cancel_remaining" in f.simulator && typeof f.simulator.cancel_remaining === "function",
    "controlled fill and cancellation require the b70dc2c simulator fixture increment");
    const next = { sequence: 3, quantity: "0.001" };
    const third = await f.simulator.fill_next(ref, next);
    assert.deepEqual(await f.simulator.fill_next(ref, next), third);
    const advanced = await f.simulator.inspect();
    assert.equal(advanced.orders[0]?.cumulative_filled, "0.006");
    assert.equal(advanced.orders[0]?.remaining_quantity, "0.004");
    await wait_for_order_facts_for_tests(reconciler, db, advanced);
    assert_reconciled_facts(db, session, advanced);
    await stop_role_for_tests(reconciler);

    const get_reconciliation_claim = db.prepare(`SELECT claim_generation,status FROM jobs
      WHERE kind='reconcile_order' AND attempt_id=(SELECT id FROM order_attempts WHERE client_order_id=?)`);
    const generation_before = z.int().parse(get_reconciliation_claim.get(ref.client_order_id)?.claim_generation);
    const replay = await start_history_replay_for_tests(t, history);
    const replaying = f.start_reconciler(replay.access);
    await wait_for_role_evidence(replaying, "reconciler processed the earlier history twice", () => ({
      replies: replay.count, claim: get_reconciliation_claim.get(ref.client_order_id),
    }), ({ replies, claim }) => replies >= 2 && z.int().parse(claim?.claim_generation) >= generation_before + 2
      && claim?.status !== "running");
    await stop_role_for_tests(replaying);
    assert_reconciled_facts(db, session, advanced);

    const cancelled = await f.simulator.cancel_remaining(ref);
    assert.deepEqual(await f.simulator.cancel_remaining(ref), cancelled);
    const final = await f.simulator.inspect();
    assert.deepEqual(final.receipts, initial.receipts);
    assert.deepEqual(final.submissions, initial.submissions);
    assert.deepEqual(final.fills, advanced.fills);
    assert.equal(final.fills.length, 3);
    assert.equal(final.orders[0]?.status, "cancelled");
    assert.equal(final.orders[0]?.cumulative_filled, "0.006");
    assert.equal(final.orders[0]?.remaining_quantity, "0");
    assert.equal(await f.read.get_open_order(ref), null);
    const restarted = f.start_reconciler();
    await wait_for_order_facts_for_tests(restarted, db, final);
    assert_reconciled_orders(db, session, items, final);
    await stop_role_for_tests(restarted);
    assert.deepEqual(await f.simulator.inspect(), final);
  });
}

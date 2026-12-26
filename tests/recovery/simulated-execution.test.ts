import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { create_core_fixture_for_tests, reserve_port_for_tests, run_entry_for_tests } from "../scenarios/core-fixture.js";
import { run_transaction } from "../../src/store/db-connection.js";
import { execution_operations } from "../../src/trading/execution.js";
import { reconciliation_operations } from "../../src/trading/reconciliation.js";
import { create_reader_for_tests, create_sender_for_tests, create_simulator_for_tests, type Submission } from "../scenarios/simulator/fixture.js";
import { order_ref, submission } from "../scenarios/simulator/protocol.js";

const entry = "src/bootstrap/role-process.ts";
const preload = new URL("./simulated-execution-cut.mjs", import.meta.url).href;
const account = "demo-empty";
const quantity = "0.01";
const displayed = z.object({ state: z.literal("presented"), approve: z.looseObject({ kind: z.string() }) });
const original = z.object({ id: z.uuid(), item_id: z.uuid(), account_id: z.string(), session_id: z.uuid(), binding_id: z.uuid(),
  binding_generation: z.int().positive(), client_order_id: z.string(), operation_key: z.literal("place"),
  calculation_record_id: z.uuid(), request_json: z.string() });
const cut = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("prepared"), claim: z.object({ attempt_ref: z.uuid(), owner: z.uuid(), generation: z.int() }) }),
  z.object({ kind: z.literal("dispatch"), request: submission, expires_at: z.int() }),
]);
type Proc = ReturnType<typeof run_entry_for_tests>;

async function wait_for_evidence<T>(label: string, read: () => T | Promise<T>, ready: (value: T) => boolean) {
  const deadline = performance.now() + 30_000;
  for (;;) {
    const value = await read();
    if (ready(value)) return value;
    assert.ok(performance.now() < deadline, `${label} timed out. Last observation: ${JSON.stringify(value)}`);
    await delay(20);
  }
}

async function stop_role_for_tests(proc: Proc, signal: "SIGKILL" | "SIGTERM" = "SIGTERM") {
  assert.ok(proc.child.kill(signal), `expected a live role for ${signal}`);
  const timer = setTimeout(() => proc.child.kill("SIGKILL"), 5000);
  try {
    const result = await proc.finished;
    if (signal === "SIGKILL") assert.equal(result.signal, signal);
    else assert.equal(result.status, 0, result.stderr);
  } finally {
    clearTimeout(timer);
  }
}

async function start_fixture_for_tests(t: TestContext, fault: Submission["fault"]) {
  const app = await create_core_fixture_for_tests(t);
  const simulator = await create_simulator_for_tests();
  t.after(() => simulator.dispose());
  const { send_access, read_access } = await simulator.start();
  const sender = { HRAFN_SIM_SEND_PORT: String(send_access.port), HRAFN_SIM_SEND_TOKEN: send_access.token, HRAFN_SIM_FAULT: fault };
  const home = dirname(app.db);

  function launch_core(point?: z.infer<typeof cut>["kind"], env: NodeJS.ProcessEnv = {}) {
    const resume = `${app.db}.${randomUUID()}.resume`;
    const proc = app.launch({ ...sender, ...env, ...(point && { NODE_OPTIONS: `--import=${preload}`,
      HRAFN_TEST_EXECUTION_CUT: point, HRAFN_TEST_EXECUTION_RESUME: resume }) }, entry);
    return { ...proc, get stdout() { return proc.stdout; }, resume };
  }

  async function start_core(point?: z.infer<typeof cut>["kind"]) {
    const proc = launch_core(point);
    await wait_for_evidence("core readiness", () => get_stdout_for_tests(proc), out => out.includes('"kind":"core_ready"'));
    return proc;
  }

  function start_reconciler() {
    const proc = run_entry_for_tests("src/bootstrap/main.ts", ["--roles=reconciler"], {
      HOME: home, HRAFN_DB_PATH: app.db, HRAFN_SIM_READ_PORT: String(read_access.port), HRAFN_SIM_READ_TOKEN: read_access.token,
    });
    t.after(async () => {
      if (proc.child.exitCode === null && proc.child.signalCode === null) await stop_role_for_tests(proc);
    });
    return proc;
  }

  async function post(session: string, body: object) {
    const response = await app.api(`/v1/sessions${session && `/${session}`}`, { method: "POST", id: randomUUID(), body });
    const receipt = z.looseObject({}).parse(await response.json());
    assert.equal(response.status, 200, JSON.stringify(receipt));
    return receipt;
  }

  async function confirm(session: string, body: object) {
    return post(session, displayed.parse(await post(session, body)).approve);
  }

  async function open_session(account_ref = account) {
    const { session_ref } = z.object({ session_ref: z.uuid() }).parse(await post("", { name: "synthetic execution cut" }));
    const { version_ref } = z.object({ version_ref: z.uuid() }).parse(await confirm(session_ref, { kind: "system_version",
      content: { trading_logic: "synthetic", entry_exit_conditions: "synthetic", position_management: "synthetic" } }));
    const binding = z.object({ state: z.literal("active"), binding_ref: z.uuid(), generation: z.int().positive() })
      .parse(await confirm(session_ref, { kind: "account_bind", account_ref }));
    return { session_ref, version_ref, account_ref, ...binding };
  }

  async function present_order(session: Awaited<ReturnType<typeof open_session>>, basis?: { record_ref: string; revision: number }) {
    return displayed.extend({ approve: z.looseObject({ kind: z.literal("record_order_confirmation"),
      args: z.object({ view_ref: z.uuid(), item_refs: z.tuple([z.uuid()]), decision: z.literal("approve") }) }) })
      .parse(await post(session.session_ref, { kind: "order", items: [{ action: "place", account_ref: session.account_ref,
        binding_ref: session.binding_ref, system_version_ref: session.version_ref, market: "BTC", side: basis ? "sell" : "buy",
        position_effect: basis ? "reduce" : "increase", quantity: basis
          ? { kind: "proportion", ratio: "0.5", basis, basis_description: "半仓", rounding_policy: "floor" }
          : { kind: "absolute", quantity, unit: "base" }, method: { kind: "market" },
        protections: [], account_impact: "synthetic recovery" }] }));
  }

  async function approve_order(...args: Parameters<typeof present_order>) {
    const draft = await present_order(...args);
    const receipt = await post(args[0].session_ref, draft.approve);
    assert.equal(receipt.state, "approved", JSON.stringify(receipt));
    return draft.approve.args.item_refs[0];
  }

  return { app, simulator, reader: create_reader_for_tests(read_access), sender: create_sender_for_tests(send_access),
    launch_core, start_core, start_reconciler, open_session, present_order, approve_order, confirm, post };
}

type Session = Awaited<ReturnType<Awaited<ReturnType<typeof start_fixture_for_tests>>["open_session"]>>;

async function get_stdout_for_tests(proc: Proc) {
  if (proc.child.exitCode !== null || proc.child.signalCode !== null) {
    const result = await proc.finished;
    assert.fail(`role exited (${result.status ?? result.signal}): ${result.stderr}\n${result.stdout}`);
  }
  return proc.stdout;
}

async function wait_for_cut_for_tests(proc: Proc) {
  const prefix = '{"kind":"execution_cut",';
  const output = await wait_for_evidence("post-COMMIT cut", () => get_stdout_for_tests(proc), out =>
    out.split("\n").slice(0, -1).some(line => line.startsWith(prefix)));
  const line = output.split("\n").find(line => line.startsWith(prefix));
  assert.ok(line);
  return z.object({ value: cut }).parse(JSON.parse(line)).value;
}

function get_attempt_for_tests(db: DatabaseSync, session: Session, item: string) {
  const [attempt] = z.tuple([original]).parse(db.prepare(`SELECT a.*,b.binding_generation FROM order_attempts a
    JOIN account_bindings b ON b.id=a.binding_id`).all());
  assert.equal(attempt.item_id, item);
  assert.equal(attempt.account_id, session.account_ref);
  assert.equal(attempt.session_id, session.session_ref);
  assert.equal(attempt.binding_id, session.binding_ref);
  assert.equal(attempt.binding_generation, session.generation);
  assert.equal(attempt.client_order_id, `synthetic-${attempt.id}`);
  return attempt;
}

function get_attempt_state_for_tests(db: DatabaseSync, id: string) {
  return { ...db.prepare(`SELECT status,reconciliation_outcome,sent_at FROM order_attempts WHERE id=?`).get(id) };
}

function get_reconciliation_for_tests(db: DatabaseSync, id: string) {
  return { ...db.prepare(`SELECT status,claim_generation,error_json FROM jobs WHERE kind='reconcile_order' AND attempt_id=?`).get(id) };
}

const empty_ledger = { receipts: [], submissions: [], orders: [], fills: [] };

test("SIGKILL after running commits but before core receives dispatch: restart only reconciles", { timeout: 65_000 }, async t => {
  const f = await start_fixture_for_tests(t, "normal");
  const core = await f.start_core("dispatch");
  using db = new DatabaseSync(f.app.db, { readOnly: true, timeout: 500 });
  const session = await f.open_session();
  const item = await f.approve_order(session);
  const point = await wait_for_cut_for_tests(core);
  assert.equal(point.kind, "dispatch");
  const attempt = get_attempt_for_tests(db, session, item);
  const state = get_attempt_state_for_tests(db, attempt.id);
  assert.equal(state.status, "running");
  assert.equal(state.reconciliation_outcome, null);
  assert.ok(z.int().parse(state.sent_at) < point.expires_at);
  assert.deepEqual(point.request, submission.parse(JSON.parse(attempt.request_json)));
  assert.deepEqual(get_reconciliation_for_tests(db, attempt.id), { status: "queued", claim_generation: 0, error_json: null });
  assert.deepEqual(await f.simulator.inspect(), empty_ledger);
  await stop_role_for_tests(core, "SIGKILL");
  assert.deepEqual(get_attempt_state_for_tests(db, attempt.id), state);

  const restarted = await f.start_core();
  assert.equal((await f.confirm(session.session_ref, { kind: "account_unbind", binding_ref: session.binding_ref })).state, "closing");
  await wait_for_evidence("old binding released", () => db.prepare("SELECT status FROM account_bindings WHERE id=?")
    .get(session.binding_ref)?.status, status => status === "closed");
  const rebound = await f.open_session();
  assert.equal(rebound.generation, session.generation + 1);
  assert.notEqual(rebound.binding_ref, session.binding_ref);
  await stop_role_for_tests(restarted);

  const reconciler = f.start_reconciler();
  const ref = order_ref.parse({ account_id: `sim-${account}`, client_order_id: attempt.client_order_id });
  assert.equal((await f.reader.get_history(ref)).kind, "unknown");
  await wait_for_evidence("offline original attempt queried", () => get_reconciliation_for_tests(db, attempt.id),
    row => row.status === "queued" && row.error_json === '{"reason":"history_unknown"}');
  await stop_role_for_tests(reconciler);
  assert.ok(z.int().parse(get_reconciliation_for_tests(db, attempt.id).claim_generation) >= 1);
  assert.deepEqual(get_attempt_state_for_tests(db, attempt.id), { ...state, status: "response_lost", reconciliation_outcome: "unknown" });
  assert.deepEqual(get_attempt_for_tests(db, session, item), attempt);
  assert.deepEqual(db.prepare("SELECT id FROM orders UNION ALL SELECT id FROM fills").all(), []);
  assert.deepEqual(await f.simulator.inspect(), empty_ledger);
  t.diagnostic("dispatch commit survived SIGKILL; 0 submit receipts, original attempt unknown after rebinding");
});

test("stopping generation preserves an unresolved order attempt and its reconciliation job", { timeout: 65_000 }, async t => {
  const f = await start_fixture_for_tests(t, "normal");
  const cut_core = await f.start_core("dispatch");
  using db = new DatabaseSync(f.app.db, { readOnly: true, timeout: 500 });
  const session = await f.open_session();
  const item = await f.approve_order(session);
  assert.equal((await wait_for_cut_for_tests(cut_core)).kind, "dispatch");
  const attempt = get_attempt_for_tests(db, session, item);
  await stop_role_for_tests(cut_core, "SIGKILL");
  const reconciler = f.start_reconciler();
  await wait_for_evidence("unknown original order", () => get_attempt_state_for_tests(db, attempt.id),
    state => state.status === "response_lost" && state.reconciliation_outcome === "unknown");
  await stop_role_for_tests(reconciler);
  const order_state = get_attempt_state_for_tests(db, attempt.id);
  const reconciliation = get_reconciliation_for_tests(db, attempt.id);
  assert.deepEqual(await f.simulator.inspect(), empty_ledger);

  let held: ServerResponse | undefined;
  const provider = createServer(async (request, response) => {
    for await (const _ of request) { /* Drain the model request without producing a reply. */ }
    held = response;
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  t.after(() => { provider.closeAllConnections(); provider.close(); });
  const address = provider.address();
  assert.ok(address && typeof address !== "string");
  const tools = { TOOL_RUNTIME_PORT: String(await reserve_port_for_tests()), TOOL_RUNTIME_TOKEN: randomUUID() };
  await f.app.start(tools, entry);
  const agent = run_entry_for_tests(entry, ["--roles=agent"], { ...tools, HRAFN_DB_PATH: f.app.db,
    TEST_MODEL: "synthetic-stop", TEST_MODEL_KEY: randomUUID(), TEST_MODEL_URL: `http://127.0.0.1:${address.port}` });
  t.after(async () => { if (agent.child.exitCode === null && agent.child.signalCode === null) await stop_role_for_tests(agent); });

  const request_id = randomUUID();
  const input = await f.app.api(`/v1/messages?scope=session:${session.session_ref}`, {
    method: "POST", id: request_id, body: { text: "解释提交结果仍未知时如何查看原订单。" },
  });
  assert.equal(input.status, 201);
  const { event_ref } = z.object({ event_ref: z.uuid() }).parse(await input.json());
  const upstream = await wait_for_evidence("active model request", () => held, Boolean);
  assert.ok(upstream);
  const stopped = await f.app.api(`/v1/sessions/${session.session_ref}/messages/stop`, { method: "POST", body: { request_id, event_ref } });
  assert.equal(stopped.status, 200);
  assert.equal(z.object({ state: z.string() }).parse(await stopped.json()).state, "stopped");
  await wait_for_evidence("aborted model request", () => upstream.destroyed, Boolean);

  assert.deepEqual(get_attempt_for_tests(db, session, item), attempt);
  assert.deepEqual(get_attempt_state_for_tests(db, attempt.id), order_state);
  assert.deepEqual(get_reconciliation_for_tests(db, attempt.id), reconciliation);
  assert.deepEqual(await f.simulator.inspect(), empty_ledger);
});

function get_submit_claim_for_tests(db: DatabaseSync, item: string) {
  return z.object({ id: z.uuid(), status: z.literal("running"), lease_owner: z.uuid(), lease_expires_at: z.int(),
    claim_generation: z.int().positive() }).parse(db.prepare(`SELECT id,status,lease_owner,lease_expires_at,claim_generation
    FROM jobs WHERE kind='submit_order' AND item_id=?`).get(item));
}

test("SIGKILL after prepared commits: reclaim the original attempt once and keep late fills on its binding", { timeout: 65_000 }, async t => {
  const f = await start_fixture_for_tests(t, "defer_acceptance");
  const core = await f.start_core("prepared");
  using db = new DatabaseSync(f.app.db, { readOnly: true, timeout: 500 });
  const session = await f.open_session();
  const item = await f.approve_order(session);
  const point = await wait_for_cut_for_tests(core);
  assert.equal(point.kind, "prepared");
  const attempt = get_attempt_for_tests(db, session, item);
  const claim = get_submit_claim_for_tests(db, item);
  assert.deepEqual(point.claim, { attempt_ref: attempt.id, owner: claim.lease_owner, generation: claim.claim_generation });
  assert.deepEqual(get_attempt_state_for_tests(db, attempt.id), { status: "prepared", reconciliation_outcome: null, sent_at: null });
  assert.deepEqual(get_reconciliation_for_tests(db, attempt.id), {});
  assert.deepEqual(await f.simulator.inspect(), empty_ledger);

  await wait_for_evidence("old live owner's lease expired", Date.now, now => now > claim.lease_expires_at);
  const contender = f.launch_core(undefined, { API_PORT: String(await reserve_port_for_tests()) });
  await wait_for_evidence("contender exited while old core held lock", () => contender.child.exitCode, code => code !== null);
  const refused = await contender.finished;
  assert.equal(refused.status, 1, refused.stderr);
  assert.match(refused.stderr, /core: service unavailable/u);
  assert.doesNotMatch(refused.stdout, /core_ready/u);
  assert.equal(core.child.exitCode, null);
  assert.deepEqual(get_submit_claim_for_tests(db, item), claim);
  assert.deepEqual(await f.simulator.inspect(), empty_ledger);
  await stop_role_for_tests(core, "SIGKILL");

  const restarted = await f.start_core("prepared");
  const reclaimed = await wait_for_cut_for_tests(restarted);
  assert.equal(reclaimed.kind, "prepared");
  const next = get_submit_claim_for_tests(db, item);
  assert.equal(next.id, claim.id);
  assert.equal(next.claim_generation, claim.claim_generation + 1);
  assert.notEqual(next.lease_owner, claim.lease_owner);
  assert.deepEqual(reclaimed.claim, { attempt_ref: attempt.id, owner: next.lease_owner, generation: next.claim_generation });
  assert.deepEqual(get_attempt_for_tests(db, session, item), attempt);
  assert.deepEqual(await f.simulator.inspect(), empty_ledger);
  writeFileSync(restarted.resume, "", { flag: "wx" });

  const inflight = await wait_for_evidence("reclaimed request reached independent ledger", () => f.simulator.inspect(),
    ledger => ledger.receipts.length > 0);
  const request = submission.parse(JSON.parse(attempt.request_json));
  const [receipt] = z.tuple([z.object({ receipt_id: z.int(), request: submission, peer_closed_at_ms: z.null() })]).parse(inflight.receipts);
  assert.deepEqual(receipt.request, request);
  assert.deepEqual(inflight.submissions, [{ first_receipt_id: receipt.receipt_id, request }]);
  assert.deepEqual(inflight.orders, []);
  assert.deepEqual(inflight.fills, []);

  const unbind = await f.confirm(session.session_ref, { kind: "account_unbind", binding_ref: session.binding_ref });
  assert.equal(unbind.state, "closing", JSON.stringify(unbind));
  const cancelled = await wait_for_evidence("old sender disconnected", () => f.simulator.inspect(),
    ledger => ledger.receipts[0]?.peer_closed_at_ms != null);
  const release = await wait_for_evidence("old binding released with sender exit evidence", () => db.prepare(`SELECT
    b.status,b.closing_at,s.id stopped_id,s.kind stopped_kind,r.parent_id release_parent,
    json_extract(s.content_json,'$.exited') exited,json_extract(s.content_json,'$.remaining') remaining,
    json_extract(s.scope_json,'$.generation') generation FROM account_bindings b
    LEFT JOIN context_records s ON s.id=b.sender_stopped_record_id LEFT JOIN context_records r ON r.id=b.release_record_id
    WHERE b.id=?`).get(session.binding_ref), row => row?.status === "closed");
  assert.equal(release?.stopped_kind, "sender_stopped");
  assert.equal(release?.release_parent, release?.stopped_id);
  assert.equal(release?.exited, 1);
  assert.equal(release?.remaining, 0);
  assert.equal(release?.generation, session.generation);
  assert.ok(z.int().parse(cancelled.receipts[0]?.peer_closed_at_ms) >= z.int().parse(release?.closing_at));
  assert.deepEqual(cancelled.submissions, inflight.submissions);
  assert.equal(cancelled.receipts.length, 1);
  assert.deepEqual(cancelled.orders, []);

  const rebound = await f.open_session();
  assert.notEqual(rebound.session_ref, session.session_ref);
  assert.notEqual(rebound.binding_ref, session.binding_ref);
  assert.equal(rebound.generation, session.generation + 1);
  await stop_role_for_tests(restarted);
  assert.deepEqual(await f.simulator.inspect(), cancelled);

  const ref = order_ref.parse({ account_id: request.account_id, client_order_id: request.client_order_id });
  assert.equal((await f.reader.get_history(ref)).kind, "unknown");
  await f.simulator.release(ref);
  await f.simulator.fill_next(ref, { sequence: 1, quantity });
  const accepted = await f.simulator.inspect();
  assert.deepEqual(accepted.receipts, cancelled.receipts);
  assert.deepEqual(accepted.submissions, cancelled.submissions);
  const [order] = accepted.orders;
  const [fill] = accepted.fills;
  assert.equal(accepted.orders.length, 1);
  assert.equal(accepted.fills.length, 1);
  assert.ok(order && fill);
  assert.equal(order.status, "filled");
  assert.equal(order.cumulative_filled, quantity);

  const reconciler = f.start_reconciler();
  await wait_for_evidence("offline reconciler settled original attempt", () => get_reconciliation_for_tests(db, attempt.id),
    row => row.status === "succeeded");
  await stop_role_for_tests(reconciler);
  const recovered = await f.start_core();
  await wait_for_evidence("core applied the reconciled result", () => db.prepare("SELECT status FROM proposal_items WHERE id=?")
    .get(item)?.status, status => status === "completed");
  await stop_role_for_tests(recovered);
  assert.deepEqual(get_attempt_for_tests(db, session, item), attempt);
  const state = get_attempt_state_for_tests(db, attempt.id);
  assert.equal(state.status, "succeeded");
  assert.equal(state.reconciliation_outcome, "succeeded");
  assert.deepEqual(db.prepare(`SELECT o.attempt_id,o.origin_session_id,o.account_id,o.exchange_order_id,o.status,o.filled_quantity,
    o.attribution_source,json_extract(c.scope_json,'$.binding_ref') binding_ref,
    json_extract(c.scope_json,'$.binding_generation') binding_generation FROM orders o
    JOIN context_records c ON c.id=o.last_observation_id`).all().map(row => ({ ...row })), [{ attempt_id: attempt.id,
    origin_session_id: session.session_ref, account_id: account, exchange_order_id: String(order.order_id), status: "filled",
    filled_quantity: quantity, attribution_source: "submission", binding_ref: session.binding_ref, binding_generation: session.generation }]);
  assert.deepEqual(db.prepare(`SELECT o.exchange_order_id,f.exchange_fill_id,f.origin_session_id,f.account_id,f.quantity,f.price,
    f.executed_at,f.attribution_source FROM fills f JOIN orders o ON o.id=f.order_id`).all().map(row => ({ ...row })), [{
    exchange_order_id: String(order.order_id), exchange_fill_id: fill.fill_id, origin_session_id: session.session_ref,
    account_id: account, quantity: fill.quantity, price: fill.price, executed_at: fill.executed_at_ms, attribution_source: "submission" }]);
  assert.deepEqual(await f.simulator.inspect(), accepted);
  t.diagnostic(`expired live owner kept the lock; claim ${claim.claim_generation} -> ${next.claim_generation}; 1 submit receipt, 1 order, 1 fill`);
});

test("a live core that receives a dispatch grant after its lease expires cannot send", { timeout: 65_000 }, async t => {
  const f = await start_fixture_for_tests(t, "normal");
  const core = await f.start_core("dispatch");
  using db = new DatabaseSync(f.app.db, { readOnly: true, timeout: 500 });
  const session = await f.open_session();
  const item = await f.approve_order(session);
  const point = await wait_for_cut_for_tests(core);
  assert.equal(point.kind, "dispatch");
  const attempt = get_attempt_for_tests(db, session, item);
  assert.equal(get_attempt_state_for_tests(db, attempt.id).status, "running");
  await wait_for_evidence("dispatch grant expired while its owner was alive", Date.now, now => now > point.expires_at);
  assert.deepEqual(await f.simulator.inspect(), empty_ledger);
  writeFileSync(core.resume, "", { flag: "wx" });
  const settled = await wait_for_evidence("core handled its expired grant", () => get_attempt_state_for_tests(db, attempt.id),
    row => row.status !== "running");
  await stop_role_for_tests(core);
  assert.deepEqual(await f.simulator.inspect(), empty_ledger);
  assert.equal(settled.status, "response_lost");
  assert.equal(settled.reconciliation_outcome, "unknown");
  assert.deepEqual(get_attempt_for_tests(db, session, item), attempt);

  const reconciler = f.start_reconciler();
  await wait_for_evidence("reconciler handled the same original attempt", () => get_reconciliation_for_tests(db, attempt.id),
    row => row.status === "queued" && row.error_json === '{"reason":"history_unknown"}');
  await stop_role_for_tests(reconciler);
  assert.deepEqual(get_attempt_for_tests(db, session, item), attempt);
  assert.deepEqual(db.prepare("SELECT id FROM orders UNION ALL SELECT id FROM fills").all(), []);
  assert.deepEqual(await f.simulator.inspect(), empty_ledger);
  t.diagnostic("expired dispatch delivered to live core; 0 submit receipts and original attempt remains unknown");
});

test("a committed dispatch cannot send after its proportion observation expires inside the lease", { timeout: 30_000 }, async t => {
  const f = await start_fixture_for_tests(t, "normal");
  const core = await f.start_core("dispatch");
  const session = await f.open_session("demo-open");
  using db = new DatabaseSync(f.app.db, { timeout: 500 });
  const basis = { record_ref: randomUUID(), revision: 1 };
  const observed_at = Date.now() - 28_000;
  db.prepare(`INSERT INTO context_records (id,kind,account_id,scope_json,source,revision,content_json,
    schema_version,observed_at,created_at) VALUES (?,'observation','demo-open','{}','synthetic',1,?,1,?,?)`)
    .run(basis.record_ref, JSON.stringify({ positions: [{ market: "BTC", side: "long", quantity: "1" }] }), observed_at, observed_at);
  const item = await f.approve_order(session, basis);
  const point = await wait_for_cut_for_tests(core);
  assert.equal(point.kind, "dispatch");
  const attempt = get_attempt_for_tests(db, session, item);
  const observation_expires_at = observed_at + 30_001;
  assert.ok(z.int().parse(get_attempt_state_for_tests(db, attempt.id).sent_at) < observation_expires_at);
  await wait_for_evidence("proportion observation expired", Date.now, now => now >= observation_expires_at);
  writeFileSync(core.resume, "", { flag: "wx" });
  const settled = await wait_for_evidence("core handled its dispatch grant", () => get_attempt_state_for_tests(db, attempt.id),
    row => row.status !== "running");
  assert.deepEqual(await f.simulator.inspect(), empty_ledger);
  assert.equal(point.expires_at, observation_expires_at);
  assert.equal(settled.status, "response_lost");
  assert.equal(settled.reconciliation_outcome, "unknown");

  const unbind = await f.confirm(session.session_ref, { kind: "account_unbind", binding_ref: session.binding_ref });
  assert.equal(unbind.state, "closing");
  await wait_for_evidence("old binding released", () => db.prepare("SELECT status FROM account_bindings WHERE id=?")
    .get(session.binding_ref)?.status, status => status === "closed");
  await stop_role_for_tests(core);
  const reconciler = f.start_reconciler();
  await wait_for_evidence("expired dispatch reconciled as unknown", () => get_reconciliation_for_tests(db, attempt.id),
    row => row.status === "queued" && row.error_json === '{"reason":"history_unknown"}');
  await stop_role_for_tests(reconciler);
  assert.deepEqual(get_attempt_for_tests(db, session, item), attempt);
  assert.deepEqual(await f.simulator.inspect(), empty_ledger);
});

test("a real capacity rejection settles the original attempt while a reconciler holds an unknown result", { timeout: 30_000 }, async t => {
  const f = await start_fixture_for_tests(t, "normal");
  const core = await f.start_core("dispatch");
  const session = await f.open_session();
  const item = await f.approve_order(session);
  const point = await wait_for_cut_for_tests(core);
  assert.equal(point.kind, "dispatch");
  using db = new DatabaseSync(f.app.db, { timeout: 500 });
  const attempt = get_attempt_for_tests(db, session, item);
  const competing_order = await f.sender.submit_order({ ...point.request, client_order_id: `synthetic-${randomUUID()}`, quantity: "1" });
  assert.equal(competing_order.kind, "accepted");

  const owner = randomUUID();
  const txn = <T>(apply: () => T) => run_transaction(db, "write", 1, undefined, apply);
  const claim = txn(() => reconciliation_operations.claim_reconciliation.run(db, { owner, now: Date.now() }));
  assert.equal(claim?.attempt_ref, attempt.id);
  const ref = order_ref.parse({ account_id: point.request.account_id, client_order_id: point.request.client_order_id });
  const history = await f.reader.get_history(ref);
  assert.equal(history.kind, "unknown");

  writeFileSync(core.resume, "", { flag: "wx" });
  const settled = await wait_for_evidence("core received the capacity rejection", () => get_attempt_state_for_tests(db, attempt.id),
    row => row.status !== "running");
  const ledger = await f.simulator.inspect();
  assert.equal(ledger.receipts.length, 2);
  assert.deepEqual(ledger.receipts[1]?.request, point.request);
  assert.equal(ledger.orders.length, 1);
  assert.equal(ledger.orders[0]?.order_id, competing_order.order_id);
  assert.equal(settled.status, "failed");
  assert.equal(settled.reconciliation_outcome, "failed");
  assert.deepEqual(get_reconciliation_for_tests(db, attempt.id), { status: "succeeded", claim_generation: claim.generation, error_json: null });
  txn(() => reconciliation_operations.apply_reconciliation.run(db, { owner, now: Date.now(),
    attempt_ref: attempt.id, generation: claim.generation, history }));
  assert.deepEqual(get_attempt_state_for_tests(db, attempt.id), settled);
  assert.equal(db.prepare("SELECT status FROM proposal_items WHERE id=?").get(item)?.status, "failed");
  const receipt = db.prepare(`SELECT r.content_json FROM context_records r JOIN order_attempts a ON a.receipt_record_id=r.id
    WHERE a.id=?`).get(attempt.id);
  assert.deepEqual(JSON.parse(z.string().parse(receipt?.content_json)),
    { kind: "rejected", reason: "insufficient_account_capacity", http_status: 422 });
  const notices = db.prepare("SELECT content_json FROM outbox_messages WHERE dedupe_key=?").all(`reconcile_order:${attempt.id}:rejected`);
  assert.equal(notices.length, 1);
  assert.match(z.string().parse(notices[0]?.content_json), /保证金|可减数量/);
  assert.deepEqual(db.prepare("SELECT id FROM orders UNION ALL SELECT id FROM fills").all(), []);
  await stop_role_for_tests(core);
  assert.deepEqual(await f.simulator.inspect(), ledger);
});

for (const expire_claim of [false, true]) {
  const phase = expire_claim ? "reclaiming" : "starting";
  test(`pending text blocks a new confirmation and permits ${phase} a previously approved submission`, { timeout: 30_000 }, async t => {
    const f = await start_fixture_for_tests(t, "normal");
    const core = await f.start_core("prepared");
    const session = await f.open_session();
    const next = await f.present_order(session);
    const item = await f.approve_order(session);
    const point = await wait_for_cut_for_tests(core);
    assert.equal(point.kind, "prepared");
    using db = new DatabaseSync(f.app.db, { timeout: 500 });
    const attempt = get_attempt_for_tests(db, session, item);
    const text = await f.app.api(`/v1/messages?scope=session:${session.session_ref}`, {
      method: "POST", id: randomUUID(), body: { text: "请讲讲观察记录" },
    });
    assert.equal(text.status, 201);
    const { event_ref } = z.object({ event_ref: z.uuid() }).parse(await text.json());
    if (expire_claim) {
      db.prepare(`UPDATE jobs SET lease_expires_at=created_at+1 WHERE item_id=? AND kind='submit_order'`).run(item);
      assert.equal(execution_operations.get_next_submission.run(db, undefined), item);
      assert.equal(execution_operations.get_submission_binding.run(db, item)?.binding_ref, session.binding_ref);
    }
    writeFileSync(core.resume, "", { flag: "wx" });
    const refused = await f.post(session.session_ref, next.approve);
    assert.equal(refused.state, "refused");
    assert.equal(refused.reason, "pending_text");
    const job = db.prepare("SELECT status,claim_generation FROM jobs WHERE item_id=? AND kind='submit_order'");
    const settled = await wait_for_evidence("approved submission left its send claim", () => job.get(item),
      row => row?.status !== "running");
    assert.equal(settled?.status, "succeeded");
    assert.equal(settled?.claim_generation, point.claim.generation + Number(expire_claim));
    await wait_for_evidence("the original attempt received its acceptance", () => get_attempt_state_for_tests(db, attempt.id),
      row => row.status === "succeeded");
    assert.equal(db.prepare("SELECT semantic_status FROM inbox_events WHERE id=?").get(event_ref)?.semantic_status, "pending");
    assert.equal(job.get(next.approve.args.item_refs[0]), undefined);
    await stop_role_for_tests(core);
    const ledger = await f.simulator.inspect();
    assert.equal(ledger.receipts.length, 1);
    assert.equal(ledger.receipts[0]?.request.client_order_id, attempt.client_order_id);
  });
}

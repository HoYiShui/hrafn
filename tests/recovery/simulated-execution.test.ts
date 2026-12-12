import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { create_core_fixture_for_tests, run_entry_for_tests } from "../scenarios/core-fixture.js";
import { create_reader_for_tests, create_simulator_for_tests, type Submission } from "../scenarios/simulator/fixture.js";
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
  if (proc.child.exitCode !== null || proc.child.signalCode !== null) return;
  assert.ok(proc.child.kill(signal));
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

  function launch_core(point?: z.infer<typeof cut>["kind"]) {
    const resume = `${app.db}.${randomUUID()}.resume`;
    const proc = app.launch({ ...sender, ...(point && { NODE_OPTIONS: `--import=${preload}`,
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
    t.after(() => stop_role_for_tests(proc));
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

  async function open_session() {
    const { session_ref } = z.object({ session_ref: z.uuid() }).parse(await post("", { name: "synthetic execution cut" }));
    const { version_ref } = z.object({ version_ref: z.uuid() }).parse(await confirm(session_ref, { kind: "system_version",
      content: { trading_logic: "synthetic", entry_exit_conditions: "synthetic", position_management: "synthetic" } }));
    const binding = z.object({ state: z.literal("active"), binding_ref: z.uuid(), generation: z.int().positive() })
      .parse(await confirm(session_ref, { kind: "account_bind", account_ref: account }));
    return { session_ref, version_ref, ...binding };
  }

  async function approve_order(session: Awaited<ReturnType<typeof open_session>>) {
    const draft = displayed.extend({ approve: z.looseObject({ kind: z.literal("record_order_confirmation"),
      args: z.object({ view_ref: z.uuid(), item_refs: z.tuple([z.uuid()]), decision: z.literal("approve") }) }) })
      .parse(await post(session.session_ref, { kind: "order", items: [{ action: "place", account_ref: account,
        binding_ref: session.binding_ref, system_version_ref: session.version_ref, market: "BTC", side: "buy",
        position_effect: "increase", quantity: { kind: "absolute", quantity, unit: "base" }, method: { kind: "market" },
        protections: [], account_impact: "synthetic recovery" }] }));
    const receipt = await post(session.session_ref, draft.approve);
    assert.equal(receipt.state, "approved", JSON.stringify(receipt));
    return draft.approve.args.item_refs[0];
  }

  return { app, simulator, reader: create_reader_for_tests(read_access), launch_core, start_core, start_reconciler,
    open_session, approve_order, confirm };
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
  assert.equal(attempt.account_id, account);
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

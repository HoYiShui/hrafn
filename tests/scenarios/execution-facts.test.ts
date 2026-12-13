import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { session_facts } from "../../src/contracts/facts.js";
import { create_core_fixture_for_tests } from "./core-fixture.js";
import { create_simulator_for_tests } from "./simulator/fixture.js";

const display = z.object({ state: z.literal("presented"), text: z.string(), approve: z.looseObject({ kind: z.string() }) });
const binding = z.object({ state: z.literal("active"), binding_ref: z.uuid(), generation: z.int().positive() });
const bind_open = { kind: "account_bind", account_ref: "demo-open" };
const no_binding = { status: "unknown", reason: "no_active_binding" };
const entry = "src/bootstrap/role-process.ts";

type Fixture = Awaited<ReturnType<typeof create_core_fixture_for_tests>>;

async function start_for_tests(t: TestContext) {
  const app = await create_core_fixture_for_tests(t);
  const simulator = await create_simulator_for_tests();
  t.after(() => simulator.dispose());
  const { send_access } = await simulator.start();
  const core = await app.start({ HRAFN_SIM_SEND_PORT: String(send_access.port), HRAFN_SIM_SEND_TOKEN: send_access.token,
    HRAFN_SIM_FAULT: "partial_fill", HRAFN_SIM_FILL_QUANTITIES: "0.1,0.1" }, entry);
  return { app, simulator, core };
}

async function session_command_for_tests(app: Fixture, session: string, body: object) {
  const result = await app.cli(["session", session, "--request-id", randomUUID()], JSON.stringify(body));
  assert.equal(result.status, 0, result.stderr);
  return z.looseObject({ state: z.string() }).parse(JSON.parse(result.stdout));
}

async function create_session_for_tests(app: Fixture) {
  return z.object({ session_ref: z.uuid() }).parse(await session_command_for_tests(app, "new", { name: "synthetic facts" })).session_ref;
}

async function confirm_for_tests(app: Fixture, session: string, draft: object) {
  const { approve } = display.parse(await session_command_for_tests(app, session, draft));
  return session_command_for_tests(app, session, approve);
}

async function query_facts_for_tests(app: Fixture, session: string, refresh = true) {
  const result = await app.cli(["facts", session, ...(refresh ? ["--refresh"] : [])]);
  assert.equal(result.status, 0, result.stderr);
  return session_facts.extend({ schema_version: z.literal(1), session_ref: z.literal(session) }).parse(JSON.parse(result.stdout)).account;
}

async function wait_for_release_for_tests(app: Fixture, session: string) {
  const deadline = performance.now() + 5000;
  while (true) {
    const response = await app.api(`/v1/sessions/${session}`);
    assert.equal(response.status, 200);
    const history = z.object({ bindings: z.array(z.object({ status: z.string() })).min(1) }).parse(await response.json());
    if (history.bindings.every(({ status }) => status === "closed")) return;
    assert.ok(performance.now() < deadline, "binding was not released");
    await delay(20);
  }
}

test("CLI facts supply a usable half-position basis and show the simulator's open remainder", async t => {
  const { app, simulator } = await start_for_tests(t);
  const session = await create_session_for_tests(app);
  assert.deepEqual(await query_facts_for_tests(app, session), no_binding);
  const denied = await app.api(`/v1/sessions/${session}/facts?refresh=1`, { authorized: false });
  assert.equal(denied.status, 401);
  await denied.body?.cancel();
  const { version_ref } = z.object({ version_ref: z.uuid() }).parse(await confirm_for_tests(app, session, {
    kind: "system_version", content: { trading_logic: "synthetic", entry_exit_conditions: "synthetic", position_management: "synthetic" },
  }));
  const { binding_ref, generation } = binding.parse(await confirm_for_tests(app, session, bind_open));
  const observed = await query_facts_for_tests(app, session);
  assert.equal(observed.status, "current", JSON.stringify(observed));
  assert.ok("source" in observed);
  assert.equal(observed.account_ref, "demo-open");
  assert.equal(observed.binding_ref, binding_ref);
  assert.equal(observed.generation, generation);
  const { positions, open_orders } = observed;
  assert.equal(positions.kind, "known");
  assert.deepEqual(positions.value.map(({ market, side, quantity }) => ({ market, side, quantity })),
    [{ market: "BTC", side: "long", quantity: "1" }]);
  assert.deepEqual(open_orders, { kind: "known", value: [] });
  assert.deepEqual(observed.reducible, { kind: "known", value: [{ market: "BTC", side: "long", quantity: "1" }] });
  assert.deepEqual(await query_facts_for_tests(app, session, false), observed);

  const draft = { kind: "order", items: [{ action: "place", account_ref: "demo-open", binding_ref,
    system_version_ref: version_ref, market: "BTC", side: "sell", position_effect: "reduce",
    quantity: { kind: "proportion", ratio: "0.5", basis: observed.source, basis_description: "半仓", rounding_policy: "floor" },
    method: { kind: "market" }, protections: [], account_impact: "synthetic half-position reduction" }] };
  assert.equal((await confirm_for_tests(app, session, draft)).state, "approved");
  const deadline = performance.now() + 5000;
  let ledger = await simulator.inspect();
  while (ledger.orders.length === 0) {
    assert.ok(performance.now() < deadline, JSON.stringify(ledger));
    await delay(20);
    ledger = await simulator.inspect();
  }
  assert.deepEqual(ledger.receipts.map(({ request }) => ({ account_id: request.account_id, quantity: request.quantity, trade: request.trade })),
    [{ account_id: "sim-demo-open", quantity: "0.5", trade: { market: "BTC", side: "sell", position_effect: "reduce" } }]);
  const [order] = ledger.orders;
  assert.ok(order);
  assert.equal(order.remaining_quantity, "0.3");
  const refreshed = await query_facts_for_tests(app, session);
  assert.equal(refreshed.status, "current");
  assert.ok("open_orders" in refreshed);
  assert.deepEqual(refreshed.open_orders, { kind: "known", value: [{ exchange_order_id: String(order.order_id), market: "BTC",
    side: "sell", remaining_quantity: "0.3", price: { kind: "unknown", reason: "not_reported" } }] });
  assert.deepEqual(refreshed.reducible, { kind: "known", value: [{ market: "BTC", side: "long", quantity: "0.5" }] });
  assert.equal((await confirm_for_tests(app, session, { kind: "account_unbind", binding_ref })).state, "closing");
  await wait_for_release_for_tests(app, session);
  const other = await create_session_for_tests(app);
  const other_display = display.parse(await session_command_for_tests(app, other, bind_open));
  assert.match(other_display.text, /持仓和挂单尚未核实/);
  assert.doesNotMatch(other_display.text, /持仓 \d|挂单 \d/);
  const rebound = display.parse(await session_command_for_tests(app, session, bind_open));
  assert.match(rebound.text, /持仓 1 项，挂单 1 项/);
  const next = binding.parse(await session_command_for_tests(app, session, rebound.approve));
  const stale_basis = await session_command_for_tests(app, session, {
    ...draft, items: draft.items.map(item => ({ ...item, binding_ref: next.binding_ref })),
  });
  assert.equal(stale_basis.state, "refused");
  assert.equal(stale_basis.reason, "invalid_order_basis");
});

test("rebinding avoids null counts and simulation-off preserves denied facts", async t => {
  const { app, core } = await start_for_tests(t);
  const session = await create_session_for_tests(app);
  const first = binding.parse(await confirm_for_tests(app, session, bind_open));
  const facts = await query_facts_for_tests(app, session);
  assert.equal((await confirm_for_tests(app, session, { kind: "account_unbind", binding_ref: first.binding_ref })).state, "closing");
  await wait_for_release_for_tests(app, session);
  assert.deepEqual(await query_facts_for_tests(app, session), no_binding);
  const rebound = display.parse(await session_command_for_tests(app, session, bind_open));
  assert.match(rebound.text, /持仓 1 项，挂单 0 项/);
  const second = binding.parse(await session_command_for_tests(app, session, rebound.approve));
  assert.equal(second.generation, first.generation + 1);
  const current = await query_facts_for_tests(app, session);
  assert.equal(current.status, "current");
  assert.ok("source" in facts && "source" in current);
  assert.notDeepEqual(current.source, facts.source);
  assert.equal(current.binding_ref, second.binding_ref);
  assert.equal(current.generation, second.generation);

  const other = await create_session_for_tests(app);
  binding.parse(await confirm_for_tests(app, other, { kind: "account_bind", account_ref: "demo-empty" }));
  const empty = await query_facts_for_tests(app, other);
  assert.equal(empty.status, "current");
  assert.ok("source" in empty);
  assert.equal(empty.account_ref, "demo-empty");
  assert.notDeepEqual(empty.source, current.source);
  assert.deepEqual(empty.positions, { kind: "known", value: [] });

  assert.ok(core.child.kill("SIGTERM"));
  assert.equal((await core.finished).status, 0);
  await app.start({}, entry);
  const denied = { status: "unknown", reason: "no_read_authorization" };
  assert.deepEqual(await query_facts_for_tests(app, session), denied);
  assert.deepEqual(await query_facts_for_tests(app, session, false), denied);
});

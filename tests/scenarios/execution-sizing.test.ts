import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { z } from "zod";
import { order_publication } from "../../src/contracts/order-proposals.js";
import { session_command, session_confirmation } from "../../src/contracts/session.js";
import { initialize_connection, run_transaction } from "../../src/store/db-connection.js";
import { session_operations, type SessionRequest } from "../../src/tool_runtime/session.js";
import { calculate_execution, record_synthetic_execution_observation } from "../../src/trading/execution-sizing.js";
import { demo_empty_btc_execution_facts, record_execution_observation_for_tests } from "./execution-sizing-fixture.js";

function setup_execution_for_tests(db: DatabaseSync, account_ref: "demo-empty" | "demo-open" = "demo-empty") {
  let now = 1_750_000_000_000;
  const invoke = (operation: SessionRequest["operation"]) => {
    const reply = run_transaction(db, "write", 1, undefined, () => session_operations.record_session_command.run(db, {
      operation, origin: { channel: "http" }, request_id: randomUUID(), now: ++now,
    }));
    assert.equal(reply.kind, "receipt");
    return z.object({ result: z.looseObject({}) }).parse(JSON.parse(reply.json)).result;
  };
  const session_ref = z.uuid().parse(invoke({ kind: "create", args: { name: "Synthetic execution" } }).session_ref);
  const command = (command: unknown) => invoke({ kind: "command", session_ref, command: session_command.parse(command) });
  const approve = (draft: object) => command(session_confirmation.parse(command(draft).approve));
  const system_version_ref = z.uuid().parse(approve({ kind: "system_version", content: {
    trading_logic: "synthetic", entry_exit_conditions: "synthetic", position_management: "synthetic",
  } }).version_ref);
  const { binding_ref, generation } = z.object({ binding_ref: z.uuid(), generation: z.int() })
    .parse(approve({ kind: "account_bind", account_ref }));
  const intent = { action: "place", account_ref, binding_ref, system_version_ref, market: "BTC", side: "buy",
    position_effect: "increase", quantity: { kind: "absolute", quantity: "0.01", unit: "base" }, method: { kind: "market" },
    protections: [], account_impact: "Synthetic BTC market order" };
  const present = (intents: object[]) => z.object({ approve: order_publication.shape.approve })
    .parse(command({ kind: "order", items: intents })).approve;
  function approve_orders(intents: object[] = [intent]) {
    const approval = present(intents);
    const result = command(approval);
    assert.equal(result.state, "approved", JSON.stringify(result));
    return { item_refs: approval.args.item_refs, view_ref: approval.args.view_ref, decision_ref: result.decision_ref };
  }
  function approve_order(overrides: object = {}) {
    const [item_ref] = approve_orders([{ ...intent, ...overrides }]).item_refs;
    assert.ok(item_ref);
    return item_ref;
  }
  const scope = { account_ref, session_ref, binding_ref, generation };
  const observe = (content: object, overrides: Partial<Parameters<typeof record_execution_observation_for_tests>[1]> = {}) =>
    record_execution_observation_for_tests(db, { ...scope, observed_at: ++now, content, ...overrides });
  const load = (content: unknown, overrides: object = {}) => {
    ++now;
    return run_transaction(db, "write", 1, undefined, () => record_synthetic_execution_observation(db,
      { ...scope, observed_at: now, now, content, ...overrides }));
  };
  return { command, intent, approve_order, approve_orders, present, observe, load, scope, get now() { return now; } };
}

async function open_sizing_database_for_tests(t: TestContext) {
  const dir = mkdtempSync(join(import.meta.dirname, ".sizing-"));
  const db = new DatabaseSync(join(dir, "sizing.sqlite"));
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await initialize_connection(db, 500);
  return db;
}

test("50 independent approvals size a demo-empty BTC market buy to exactly 0.01 base", async t => {
  const db = await open_sizing_database_for_tests(t);
  const f = setup_execution_for_tests(db);
  const loaded = f.load(demo_empty_btc_execution_facts);
  assert.equal(loaded.kind, "recorded");
  const { record_ref, revision } = loaded;
  const item_refs = new Set<string>();
  for (let i = 0; i < 50; i++) {
    const { item_refs: [item_ref], view_ref, decision_ref } = f.approve_orders();
    assert.ok(item_ref);
    item_refs.add(item_ref);
    const result = calculate_execution(db, item_ref, f.now);
    assert.equal(result.kind, "ready", JSON.stringify(result));
    assert.equal(result.quantity, "0.01");
    assert.deepEqual(Object.fromEntries(Object.entries(result.calculation).filter(([key]) =>
      ["item_ref", "view_ref", "decision_ref", "required_collateral", "available_collateral"].includes(key))), {
      item_ref, view_ref, decision_ref, required_collateral: "500", available_collateral: "50000",
    });
    assert.deepEqual(z.object({ current_observation: z.object({ record_ref: z.uuid(), revision: z.int() }) })
      .parse(result.calculation).current_observation, { record_ref, revision });
  }
  assert.equal(item_refs.size, 50);
  assert.equal(db.prepare("SELECT count(*) n FROM jobs WHERE kind='submit_order'").get()?.n, 50);
  assert.equal(db.prepare("SELECT count(*) n FROM order_attempts").get()?.n, 0);
});

test("floor half a short at each market step and recheck the venue's reducible amount", async t => {
  const db = await open_sizing_database_for_tests(t);
  const f = setup_execution_for_tests(db);
  const positions = ["BTC", "ETH", "SOL"].map(market => ({ market, side: "short", quantity: "1.239" }));
  const facts = { ...demo_empty_btc_execution_facts, positions,
    execution: { ...demo_empty_btc_execution_facts.execution, reducible: positions } };
  const basis = f.observe(facts);
  const quantity = { kind: "proportion", ratio: "0.5", basis, basis_description: "半仓", rounding_policy: "floor" };
  const approved = [];
  for (const [market, expected] of [["BTC", "0.619"], ["ETH", "0.61"], ["SOL", "0.6"]] as const) {
    const item = f.approve_order({ market, position_effect: "reduce", quantity });
    approved.push(item);
    const result = calculate_execution(db, item, f.now);
    assert.equal(result.kind, "ready", JSON.stringify(result));
    assert.equal(result.quantity, expected);
    assert.deepEqual(result.trade, { market, side: "buy", position_effect: "reduce" });
  }
  const loaded = f.load({ ...facts, execution: { ...facts.execution, reducible: positions.map(p => ({ ...p, quantity: "0.5" })) } });
  assert.equal(loaded.kind, "recorded");
  for (const item of approved) assert.deepEqual(calculate_execution(db, item, f.now), { kind: "blocked", reason: "insufficient_reducible" });
});

test("do not borrow collateral, round unapproved quantities or infer permission from free text", async t => {
  const db = await open_sizing_database_for_tests(t);
  const f = setup_execution_for_tests(db);
  const other = setup_execution_for_tests(db, "demo-open");
  assert.equal(other.load(demo_empty_btc_execution_facts).kind, "recorded");
  const facts = { ...demo_empty_btc_execution_facts,
    margin: { kind: "known", value: { asset: "USDC", available: "499.999999999999999999999999999" } } };
  assert.equal(f.load(facts).kind, "recorded");
  const item = f.approve_order({ account_impact: "允许使用所有账户" });
  assert.deepEqual(calculate_execution(db, item, f.now), { kind: "blocked", reason: "insufficient_collateral" });
  const dust = f.approve_order({ quantity: { kind: "absolute", quantity: "0.0011", unit: "base" } });
  assert.deepEqual(calculate_execution(db, dust, f.now), { kind: "blocked", reason: "quantity_step_mismatch" });
  const protected_item = f.approve_order({ protections: [{ purpose: "stop_loss", trigger_price: "48000",
    trigger_basis: "mark", quantity: f.intent.quantity }] });
  assert.deepEqual(calculate_execution(db, protected_item, f.now), { kind: "blocked", reason: "unsupported_protection" });
  assert.deepEqual(calculate_execution(db, item, f.now + 30_001), { kind: "blocked", reason: "stale_account_observation" });
  for (const [override, reason] of [[{ frozen: true }, "account_frozen"], [{ combination: "unresolved" }, "unresolved_combination"]] as const) {
    assert.equal(f.load({ ...facts, execution: { ...facts.execution, ...override } }).kind, "recorded");
    assert.deepEqual(calculate_execution(db, item, f.now), { kind: "blocked", reason });
  }
  assert.equal(f.load(facts, { generation: f.scope.generation + 1 }).kind, "blocked");
  assert.equal(f.load(facts, { observed_at: f.now + 1000 }).kind, "blocked");
});

test("a later approved member waits for its predecessor and conflicting directions stop the group", async t => {
  const db = await open_sizing_database_for_tests(t);
  const f = setup_execution_for_tests(db);
  assert.equal(f.load(demo_empty_btc_execution_facts).kind, "recorded");
  const [first, next] = f.approve_orders([f.intent, { ...f.intent, market: "ETH" }]).item_refs;
  assert.ok(first && next);
  assert.equal(calculate_execution(db, first, f.now).kind, "ready");
  assert.deepEqual(calculate_execution(db, next, f.now), { kind: "blocked", reason: "awaiting_combination_predecessor" });
  const conflict = f.approve_orders([f.intent, { ...f.intent, side: "sell" }]);
  for (const ref of conflict.item_refs) {
    assert.deepEqual(calculate_execution(db, ref, f.now), { kind: "blocked", reason: "unresolved_combination" });
  }
});

test("a demo account's original session seed supplies no execution collateral", async t => {
  const db = await open_sizing_database_for_tests(t);
  const f = setup_execution_for_tests(db);
  const { item_refs: [item_ref] } = f.approve_orders();
  assert.ok(item_ref);
  assert.deepEqual(calculate_execution(db, item_ref, f.now), { kind: "blocked", reason: "missing_account_observation" });
});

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
import { calculate_execution } from "../../src/trading/execution-sizing.js";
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
  function approve_orders(intents: object[] = [intent]) {
    const view = z.object({ approve: order_publication.shape.approve }).parse(command({ kind: "order", items: intents }));
    const result = command(view.approve);
    assert.equal(result.state, "approved", JSON.stringify(result));
    return { item_refs: view.approve.args.item_refs, view_ref: view.approve.args.view_ref, decision_ref: result.decision_ref };
  }
  const observe = (content: object, overrides: Partial<Parameters<typeof record_execution_observation_for_tests>[1]> = {}) =>
    record_execution_observation_for_tests(db, { account_ref, session_ref, binding_ref, generation,
      observed_at: ++now, content, ...overrides });
  return { command, intent, approve_orders, observe, get now() { return now; } };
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
  const observation = f.observe(demo_empty_btc_execution_facts);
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
      .parse(result.calculation).current_observation, observation);
  }
  assert.equal(item_refs.size, 50);
  assert.equal(db.prepare("SELECT count(*) n FROM jobs WHERE kind='submit_order'").get()?.n, 50);
  assert.equal(db.prepare("SELECT count(*) n FROM order_attempts").get()?.n, 0);
});

test("a demo account's original session seed supplies no execution collateral", async t => {
  const db = await open_sizing_database_for_tests(t);
  const f = setup_execution_for_tests(db);
  const { item_refs: [item_ref] } = f.approve_orders();
  assert.ok(item_ref);
  assert.deepEqual(calculate_execution(db, item_ref, f.now), { kind: "blocked", reason: "missing_account_observation" });
});

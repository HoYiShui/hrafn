import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { z } from "zod";
import { simulator_account, type SimulatorAccount } from "../../src/adapters/exchanges/simulator/protocol.js";
import { order_publication } from "../../src/contracts/order-proposals.js";
import { session_command, session_confirmation } from "../../src/contracts/session.js";
import { initialize_connection, run_transaction } from "../../src/store/db-connection.js";
import { session_operations, type SessionRequest } from "../../src/tool_runtime/session.js";
import { binding_identity, release_binding } from "../../src/trading/bindings.js";
import { calculate_execution, record_synthetic_execution_observation } from "../../src/trading/execution-sizing.js";
import { execution_operations } from "../../src/trading/execution.js";

type OrderImpact = NonNullable<SimulatorAccount["execution"]["order_impacts"]>[number];

async function setup_impact_for_tests(t: TestContext, positions: SimulatorAccount["positions"] = []) {
  const dir = mkdtempSync(join(import.meta.dirname, ".impact-"));
  const db = new DatabaseSync(join(dir, "impact.sqlite"));
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await initialize_connection(db, 500);
  let now = Date.now();
  t.mock.method(Date, "now", () => ++now);
  const write = <T>(operation: () => T) => run_transaction(db, "write", 1, undefined, operation);
  function command_for_tests(operation: SessionRequest["operation"]) {
    const reply = write(() => session_operations.record_session_command.run(db, {
      operation, origin: { channel: "http" }, request_id: randomUUID(), now: Date.now(), simulate: true,
    }));
    assert.equal(reply.kind, "receipt");
    return z.object({ result: z.looseObject({}) }).parse(JSON.parse(reply.json)).result;
  }
  const created = command_for_tests({ kind: "create", args: { name: "Synthetic execution impact" } });
  const session_ref = z.uuid().parse(created.session_ref);
  const command = (input: unknown) => command_for_tests({ kind: "command", session_ref, command: session_command.parse(input) });
  const confirm = (draft: object) => command(session_confirmation.parse(command(draft).approve));
  const system_version_ref = z.uuid().parse(confirm({ kind: "system_version", content: {
    trading_logic: "synthetic", entry_exit_conditions: "synthetic", position_management: "synthetic",
  } }).version_ref);
  const account_ref = "demo-empty";
  function bind_account_for_tests() {
    const { binding_ref, generation } = z.object({ binding_ref: z.uuid(), generation: z.int() })
      .parse(confirm({ kind: "account_bind", account_ref }));
    return binding_identity.parse({ account_ref, session_ref, binding_ref, generation });
  }
  let binding = bind_account_for_tests();
  const empty = simulator_account.parse({ account_id: "sim-demo-empty", observed_at_ms: Date.now(), positions,
    margin: { kind: "known", value: { asset: "USDC", available: "50000" } },
    execution: { frozen: false, combination: "independent", reducible: positions, accounted_attempt_refs: [] },
  });
  const record_account_for_tests = (account: SimulatorAccount, observed_at_ms = Date.now()) => write(() =>
    execution_operations.record_simulated_account.run(db, { binding, account: { ...account, observed_at_ms } }));
  assert.equal(record_account_for_tests(empty, empty.observed_at_ms), true);

  function approve_order_for_tests(market: "BTC" | "ETH", overrides: object = {}) {
    const order = { action: "place", account_ref, binding_ref: binding.binding_ref, system_version_ref, market, side: "buy",
      position_effect: "increase", quantity: { kind: "absolute", quantity: "0.01", unit: "base" }, method: { kind: "market" },
      protections: [], account_impact: `Synthetic ${market} market order`, ...overrides };
    const { approve } = z.object({ approve: order_publication.shape.approve }).parse(command({ kind: "order", items: [order] }));
    assert.equal(command(approve).state, "approved");
    const [item_ref] = approve.args.item_refs;
    assert.ok(item_ref);
    return item_ref;
  }
  function prepare_order_for_tests(item_ref: ReturnType<typeof approve_order_for_tests>, account: typeof empty) {
    return write(() => execution_operations.prepare_submission.run(db, {
      item_ref, binding, owner: randomUUID(), account, fault: "drop_reply",
    }));
  }
  function start_order_for_tests(item_ref: ReturnType<typeof approve_order_for_tests>, account = empty) {
    const prepared = prepare_order_for_tests(item_ref, { ...account, observed_at_ms: Date.now() });
    assert.equal(prepared?.kind, "prepared");
    const dispatch = write(() => execution_operations.start_submission.run(db, prepared.claim));
    assert.equal(dispatch?.kind, "dispatch");
    assert.ok(dispatch.request.trade);
    return { attempt_ref: prepared.claim.attempt_ref, client_order_id: dispatch.request.client_order_id,
      trade: dispatch.request.trade, accepted_at_ms: Date.now() };
  }
  function check_account_for_tests(item_ref: ReturnType<typeof approve_order_for_tests>, account: SimulatorAccount) {
    assert.equal(record_account_for_tests(account), true);
    return calculate_execution(db, item_ref, Date.now());
  }
  function rebind_account_for_tests() {
    assert.equal(confirm({ kind: "account_unbind", binding_ref: binding.binding_ref }).state, "closing");
    assert.ok(write(() => release_binding(db, binding, 0, randomUUID(), Date.now())));
    binding = bind_account_for_tests();
    assert.equal(record_account_for_tests(empty), true);
  }
  return { db, get binding() { return binding; }, empty, approve_order_for_tests, prepare_order_for_tests, record_account_for_tests,
    start_order_for_tests, check_account_for_tests, rebind_account_for_tests, write };
}

test("an accounted ETH hold cannot authorize an external BTC increase", async t => {
  const f = await setup_impact_for_tests(t);
  const btc = f.approve_order_for_tests("BTC");
  const eth = f.approve_order_for_tests("ETH");
  const local = f.prepare_order_for_tests(eth, { ...f.empty, observed_at_ms: Date.now() });
  assert.equal(local?.kind, "prepared");
  assert.equal(f.write(() => execution_operations.start_submission.run(f.db, local.claim))?.kind, "dispatch");

  const positions = [{ market: "BTC", side: "long", quantity: "0.5" }] satisfies typeof f.empty.positions;
  const current = { ...f.empty, observed_at_ms: Date.now(), positions,
    margin: { ...f.empty.margin, value: { asset: "USDC", available: "24975" } },
    execution: { ...f.empty.execution, reducible: positions, accounted_attempt_refs: [local.claim.attempt_ref] },
  } satisfies typeof f.empty;
  assert.equal(f.prepare_order_for_tests(btc, current)?.kind, "blocked");
  assert.equal(f.db.prepare("SELECT 1 FROM order_attempts WHERE item_id=?").get(btc), undefined);
});

test("an unknown local receipt explains only its exact venue hold", async t => {
  const f = await setup_impact_for_tests(t);
  const btc = f.approve_order_for_tests("BTC");
  const { attempt_ref, ...identity } = f.start_order_for_tests(f.approve_order_for_tests("ETH"));
  f.write(() => execution_operations.record_submission_result.run(f.db, { attempt_ref, result: { kind: "unknown" } }));
  assert.equal(f.db.prepare("SELECT status FROM order_attempts WHERE id=?").get(attempt_ref)?.status, "response_lost");
  const hold = { ...identity, cumulative_filled: "0", remaining_quantity: "0.01", collateral: "25" } satisfies OrderImpact;
  const current: SimulatorAccount = { ...f.empty, margin: { ...f.empty.margin, value: { asset: "USDC", available: "49975" } },
    execution: { ...f.empty.execution, accounted_attempt_refs: [attempt_ref], order_impacts: [hold] },
  };
  const positions = [{ market: "BTC", side: "long", quantity: "0.5" }] satisfies SimulatorAccount["positions"];
  assert.deepEqual(f.check_account_for_tests(btc, { ...current, positions,
    execution: { ...current.execution, reducible: positions },
    margin: { ...current.margin, value: { asset: "USDC", available: "24975" } },
  }), { kind: "blocked", reason: "position_changed" });
  assert.deepEqual(f.check_account_for_tests(btc, { ...current,
    margin: { ...current.margin, value: { asset: "USDC", available: "49975.0000000000000000000000000001" } },
  }), { kind: "blocked", reason: "collateral_changed" });
  assert.deepEqual(f.check_account_for_tests(btc, { ...current, execution: { ...current.execution, frozen: true } }),
    { kind: "blocked", reason: "account_frozen" });
  const sent_at = z.int().parse(f.db.prepare("SELECT sent_at FROM order_attempts WHERE id=?").get(attempt_ref)?.sent_at);
  const incorrect_impacts = [
    { ...hold, trade: { ...hold.trade, side: "sell" } },
    { ...hold, remaining_quantity: "0.02", collateral: "50" },
    { ...hold, collateral: "26" },
    { ...hold, client_order_id: `synthetic-${randomUUID()}` },
    { ...hold, accepted_at_ms: sent_at - 1 },
  ] satisfies OrderImpact[];
  for (const impact of incorrect_impacts) {
    assert.deepEqual(f.check_account_for_tests(btc, { ...current,
      execution: { ...current.execution, order_impacts: [impact] },
    }), { kind: "blocked", reason: "unverified_account_impact" });
  }
  const dispatch = f.start_order_for_tests(btc, current);
  assert.deepEqual(dispatch.trade, { market: "BTC", side: "buy", position_effect: "increase" });
});

test("a later local fill changes the position and the remainder of its existing hold exactly once", async t => {
  const positions = [{ market: "ETH", side: "long", quantity: "1" }] satisfies SimulatorAccount["positions"];
  const f = await setup_impact_for_tests(t, positions);
  const eth = f.approve_order_for_tests("ETH", { side: "sell", position_effect: "reduce" });
  const { attempt_ref, ...identity } = f.start_order_for_tests(eth);
  const hold = { ...identity, cumulative_filled: "0", remaining_quantity: "0.01", collateral: "0" } satisfies OrderImpact;
  const execution = { ...f.empty.execution, accounted_attempt_refs: [attempt_ref], order_impacts: [hold],
    reducible: [{ market: "ETH", side: "long", quantity: "0.99" }],
  } satisfies SimulatorAccount["execution"];
  assert.equal(f.record_account_for_tests({ ...f.empty, execution }), true);
  const btc = f.approve_order_for_tests("BTC");
  const reduction = f.approve_order_for_tests("ETH", { side: "sell", position_effect: "reduce" });

  const partial = { ...hold, cumulative_filled: "0.004", remaining_quantity: "0.006", collateral: "10" };
  const current: SimulatorAccount = { ...f.empty, positions: [{ market: "ETH", side: "long", quantity: "0.996" }],
    margin: { ...f.empty.margin, value: { asset: "USDC", available: "50010" } },
    execution: { ...execution, order_impacts: [partial] },
  };
  assert.deepEqual(f.check_account_for_tests(reduction, current), { kind: "blocked", reason: "position_changed" });
  assert.deepEqual(f.check_account_for_tests(btc, { ...current, execution: { ...current.execution,
    reducible: [{ market: "ETH", side: "long", quantity: "0.996" }],
  } }), { kind: "blocked", reason: "reducible_changed" });
  assert.equal(f.check_account_for_tests(btc, current).kind, "ready");

  const released = { ...partial, remaining_quantity: "0" };
  assert.equal(f.check_account_for_tests(btc, { ...current, execution: { ...current.execution,
    order_impacts: [released], reducible: current.positions,
  } }).kind, "ready");
});

test("late snapshots leave the latest restriction in force and a corrected approval basis blocks execution", async t => {
  const f = await setup_impact_for_tests(t);
  const original = z.object({ record_ref: z.uuid(), revision: z.int() }).parse(f.db.prepare(
    "SELECT id record_ref,revision FROM context_records WHERE kind='observation' AND source='synthetic' AND session_id=?",
  ).get(f.binding.session_ref));
  const btc = f.approve_order_for_tests("BTC");
  const earlier = Date.now();
  assert.equal(f.record_account_for_tests({ ...f.empty, execution: { ...f.empty.execution, frozen: true } }), true);
  assert.equal(f.record_account_for_tests(f.empty, earlier), true);
  assert.deepEqual(calculate_execution(f.db, btc, Date.now()), { kind: "blocked", reason: "account_frozen" });

  const corrected_at = Date.now();
  const corrected = f.write(() => record_synthetic_execution_observation(f.db, { ...f.binding,
    observed_at: corrected_at, now: Date.now(), content: f.empty, supersedes: original,
  }));
  assert.equal(corrected.kind, "recorded", JSON.stringify(corrected));
  assert.equal(f.record_account_for_tests(f.empty), true);
  assert.deepEqual(calculate_execution(f.db, btc, Date.now()), { kind: "blocked", reason: "original_account_observation_superseded" });
});

test("an order accepted after rebinding cannot explain a change for the new generation", async t => {
  const f = await setup_impact_for_tests(t);
  const previous = f.binding;
  const { attempt_ref, ...identity } = f.start_order_for_tests(f.approve_order_for_tests("ETH"));
  f.rebind_account_for_tests();
  assert.equal(f.binding.account_ref, previous.account_ref);
  assert.equal(f.binding.session_ref, previous.session_ref);
  assert.equal(f.binding.generation, previous.generation + 1);
  const btc = f.approve_order_for_tests("BTC");
  const late = { ...identity, accepted_at_ms: Date.now(), cumulative_filled: "0", remaining_quantity: "0.01", collateral: "25" };
  assert.deepEqual(f.check_account_for_tests(btc, { ...f.empty,
    margin: { ...f.empty.margin, value: { asset: "USDC", available: "49975" } },
    execution: { ...f.empty.execution, accounted_attempt_refs: [attempt_ref], order_impacts: [late] },
  }), { kind: "blocked", reason: "unverified_account_impact" });
});

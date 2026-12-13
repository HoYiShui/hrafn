import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { z } from "zod";
import { create_simulator_sender } from "../../src/adapters/exchanges/simulator/client.js";
import { simulator_account, type SimulatorAccount } from "../../src/adapters/exchanges/simulator/protocol.js";
import { order_publication } from "../../src/contracts/order-proposals.js";
import { session_command, session_confirmation } from "../../src/contracts/session.js";
import { initialize_connection, run_transaction } from "../../src/store/db-connection.js";
import { session_operations, type SessionRequest } from "../../src/tool_runtime/session.js";
import { binding_identity, release_binding } from "../../src/trading/bindings.js";
import { calculate_execution, record_synthetic_execution_observation } from "../../src/trading/execution-sizing.js";
import { execution_operations } from "../../src/trading/execution.js";
import { create_simulator_for_tests } from "./simulator/fixture.js";

type OrderImpact = NonNullable<SimulatorAccount["execution"]["order_impacts"]>[number];

async function setup_impact_for_tests(t: TestContext, positions: SimulatorAccount["positions"] = [], initial_now = Date.now()) {
  const dir = mkdtempSync(join(import.meta.dirname, ".impact-"));
  const db = new DatabaseSync(join(dir, "impact.sqlite"));
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await initialize_connection(db, 500);
  let now = initial_now;
  const clock = t.mock.method(Date, "now", () => ++now);
  const set_time_for_tests = (at: number) => clock.mock.mockImplementation(() => at);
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

  function present_order_for_tests(market: "BTC" | "ETH", overrides: object = {}) {
    const order = { action: "place", account_ref, binding_ref: binding.binding_ref, system_version_ref, market, side: "buy",
      position_effect: "increase", quantity: { kind: "absolute", quantity: "0.01", unit: "base" }, method: { kind: "market" },
      protections: [], account_impact: `Synthetic ${market} market order`, ...overrides };
    const { approve, text } = z.object({ approve: order_publication.shape.approve, text: order_publication.shape.text })
      .parse(command({ kind: "order", items: [order] }));
    const [item_ref] = approve.args.item_refs;
    assert.ok(item_ref);
    return { approve, text, item_ref };
  }
  function approve_order_for_tests(market: "BTC" | "ETH", overrides: object = {}) {
    const { approve, item_ref } = present_order_for_tests(market, overrides);
    assert.equal(command(approve).state, "approved");
    return item_ref;
  }
  function prepare_order_for_tests(item_ref: string, account: SimulatorAccount) {
    return write(() => execution_operations.prepare_submission.run(db, {
      item_ref, binding, owner: randomUUID(), account, fault: "normal",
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
    start_order_for_tests, check_account_for_tests, rebind_account_for_tests, write, command, present_order_for_tests, set_time_for_tests };
}

test("an absolute order can dispatch after a late confirmation with a fresh venue account", async t => {
  const simulator = await create_simulator_for_tests();
  t.after(() => simulator.dispose());
  const { send_access } = await simulator.start();
  const sender = create_simulator_sender(send_access);
  const f = await setup_impact_for_tests(t, [], Date.now() - 31_000);
  const { approve, text, item_ref } = f.present_order_for_tests("BTC");
  const full = f.present_order_for_tests("BTC", { quantity: { kind: "absolute", quantity: "1", unit: "base" } });
  assert.match(text, /数量 0\.01 base/);
  const sealed_at = z.int().parse(f.db.prepare("SELECT sealed_at FROM proposal_views WHERE id=?")
    .get(approve.args.view_ref)?.sealed_at);

  const current = await sender.get_account(f.empty.account_id);
  const confirmed_at = current.observed_at_ms;
  f.set_time_for_tests(confirmed_at);
  assert.ok(confirmed_at - sealed_at > 30_000);
  assert.equal(f.command(approve).state, "approved");
  const prepared = f.prepare_order_for_tests(item_ref, current);
  assert.equal(prepared?.kind, "prepared");
  const grant = f.write(() => execution_operations.start_submission.run(f.db, prepared.claim));
  const item = f.db.prepare("SELECT status,execution_json FROM proposal_items WHERE id=?").get(item_ref);
  assert.equal(grant?.kind, "dispatch", `confirmation ${confirmed_at - sealed_at} ms after sealing, account age 0 ms, `
    + `prepare=${prepared.kind}, start=${grant?.kind}, item=${JSON.stringify(item)}`);
  assert.equal(grant.expires_at, confirmed_at + 15_000);
  assert.equal(grant.request.quantity, "0.01");
  const result = await sender.submit_order(grant.request, undefined, grant.expires_at);
  assert.equal(result.kind, "accepted");
  const with_hold = await sender.get_account(f.empty.account_id);
  f.set_time_for_tests(with_hold.observed_at_ms);
  f.write(() => execution_operations.record_submission_result.run(f.db, { attempt_ref: prepared.claim.attempt_ref, result }));
  assert.equal(with_hold.margin.value.available, "49500");
  assert.equal(f.command(full.approve).state, "approved");
  assert.equal(f.prepare_order_for_tests(full.item_ref, with_hold)?.kind, "blocked");
  assert_blocked_item_for_tests(f.db, full.item_ref, "insufficient_collateral");

  const { account_id, client_order_id } = grant.request;
  const venue_order = { account_id, client_order_id };
  await simulator.fill_next(venue_order, { sequence: 1, quantity: "0.004" });
  const with_position = await sender.get_account(f.empty.account_id);
  f.set_time_for_tests(with_position.observed_at_ms);
  assert.equal(f.record_account_for_tests(with_position), true);
  const reduction = f.approve_order_for_tests("BTC", { side: "sell", position_effect: "reduce",
    quantity: { kind: "absolute", quantity: "0.003", unit: "base" } });
  const pending = f.prepare_order_for_tests(reduction, with_position);
  assert.equal(pending?.kind, "prepared");
  await simulator.fill_next(venue_order, { sequence: 2, quantity: "0.004" });
  const changed = await sender.get_account(f.empty.account_id);
  f.set_time_for_tests(changed.observed_at_ms);
  assert.equal(f.record_account_for_tests(changed), true);
  assert.equal(f.write(() => execution_operations.start_submission.run(f.db, pending.claim))?.kind, "blocked");
  assert_blocked_item_for_tests(f.db, reduction, "position_changed");

  const ledger = await simulator.inspect();
  assert.deepEqual(ledger.receipts.map(receipt => receipt.request), [grant.request]);
  assert.equal(ledger.orders.length, 1);
  assert.equal(ledger.fills.length, 2);
  t.diagnostic(`confirmation ${confirmed_at - sealed_at} ms after sealing, account age 0 ms, prepare=prepared, start=dispatch; `
    + "one submission, venue hold blocked full-size purchase, venue fill blocked stale reduction");
});

function assert_blocked_item_for_tests(db: DatabaseSync, item_ref: string, reason: string) {
  const item = db.prepare("SELECT status,execution_json FROM proposal_items WHERE id=?").get(item_ref);
  assert.equal(item?.status, "failed");
  assert.deepEqual(JSON.parse(z.string().parse(item.execution_json)), { reason });
  assert.equal(db.prepare("SELECT 1 FROM order_attempts WHERE item_id=? AND sent_at IS NOT NULL").get(item_ref), undefined);
}

function get_observation_ref_for_tests(db: DatabaseSync) {
  return z.object({ record_ref: z.uuid(), revision: z.int().positive() }).parse(db.prepare(
    "SELECT id record_ref,revision FROM context_records WHERE kind='observation' AND source='synthetic' ORDER BY rowid DESC LIMIT 1",
  ).get());
}

function half_position_for_tests(basis: ReturnType<typeof get_observation_ref_for_tests>) {
  return { side: "sell", position_effect: "reduce",
    quantity: { kind: "proportion", ratio: "0.5", basis, basis_description: "Half the position", rounding_policy: "floor" } };
}

const btc_long = [{ market: "BTC", side: "long", quantity: "1" }] satisfies SimulatorAccount["positions"];

for (const basis of ["current account", "proportional quantity"]) {
  for (const age of [30_000, 30_001]) {
    test(`${basis} observation at ${age} ms ${age === 30_000 ? "grants dispatch" : "blocks dispatch"}`, async t => {
      const proportional = basis === "proportional quantity";
      const f = await setup_impact_for_tests(t, proportional ? btc_long : []);
      const observed_at = f.empty.observed_at_ms;
      const { approve, item_ref } = f.present_order_for_tests("BTC",
        proportional ? half_position_for_tests(get_observation_ref_for_tests(f.db)) : undefined);
      f.set_time_for_tests(observed_at + 29_999);
      assert.equal(f.command(approve).state, "approved");
      const prepared = f.prepare_order_for_tests(item_ref, { ...f.empty, observed_at_ms: proportional ? Date.now() : observed_at });
      assert.equal(prepared?.kind, "prepared");

      f.set_time_for_tests(observed_at + age);
      const grant = f.write(() => execution_operations.start_submission.run(f.db, prepared.claim));
      if (age === 30_000) {
        assert.equal(grant?.kind, "dispatch");
        assert.equal(grant.expires_at, observed_at + 30_001);
        assert.equal(grant.request.quantity, proportional ? "0.5" : "0.01");
      } else {
        assert.equal(grant?.kind, "blocked");
        assert_blocked_item_for_tests(f.db, item_ref, proportional ? "invalid_proportion_observation" : "stale_account_observation");
      }
    });
  }
}

test("an expired lease can recover the same prepared request after the sealed observation ages", async t => {
  const f = await setup_impact_for_tests(t);
  const item_ref = f.approve_order_for_tests("BTC");
  const prepared_at = f.empty.observed_at_ms + 25_000;
  f.set_time_for_tests(prepared_at);
  const prepared = f.prepare_order_for_tests(item_ref, { ...f.empty, observed_at_ms: prepared_at });
  assert.equal(prepared?.kind, "prepared");
  const get_attempt = f.db.prepare("SELECT id,request_json,calculation_record_id,sent_at FROM order_attempts WHERE item_id=?");
  const original = get_attempt.get(item_ref);
  const start = (claim: typeof prepared.claim) => f.write(() => execution_operations.start_submission.run(f.db, claim));

  const recovered_at = prepared_at + 15_000;
  f.set_time_for_tests(recovered_at);
  assert.equal(start(prepared.claim), null);
  assert.equal(execution_operations.get_next_submission.run(f.db, undefined), item_ref);
  assert.deepEqual(get_attempt.get(item_ref), original);
  const recovered = f.prepare_order_for_tests(item_ref, { ...f.empty, observed_at_ms: recovered_at });
  assert.equal(recovered?.kind, "prepared");
  assert.equal(recovered.claim.attempt_ref, prepared.claim.attempt_ref);
  assert.equal(recovered.claim.generation, prepared.claim.generation + 1);
  assert.notEqual(recovered.claim.owner, prepared.claim.owner);
  assert.deepEqual(get_attempt.get(item_ref), original);
  assert.equal(start(prepared.claim), null);
  const grant = start(recovered.claim);
  assert.equal(grant?.kind, "dispatch");
  assert.equal(grant.expires_at, recovered_at + 15_000);
  assert.equal(JSON.stringify(grant.request), original?.request_json);
  assert.equal(start(recovered.claim), null);
  assert.equal(f.db.prepare("SELECT count(*) n FROM jobs WHERE kind='reconcile_order'").get()?.n, 1);
});

test("a fresh account cannot repair an original observation that was stale at sealing", async t => {
  const f = await setup_impact_for_tests(t);
  f.set_time_for_tests(f.empty.observed_at_ms + 30_001);
  const item_ref = f.approve_order_for_tests("BTC");
  assert.equal(f.prepare_order_for_tests(item_ref, { ...f.empty, observed_at_ms: Date.now() })?.kind, "blocked");
  assert_blocked_item_for_tests(f.db, item_ref, "missing_original_account_observation");
});

for (const basis of ["original account", "current account", "proportional quantity"]) {
  test(`a correction to the ${basis} observation blocks a prepared order`, async t => {
    const proportional = basis === "proportional quantity";
    const f = await setup_impact_for_tests(t, proportional ? btc_long : []);
    const first = get_observation_ref_for_tests(f.db);
    if (proportional) assert.equal(f.record_account_for_tests(f.empty), true);
    const item_ref = f.approve_order_for_tests("BTC", proportional ? half_position_for_tests(first) : undefined);
    const prepared = f.prepare_order_for_tests(item_ref, { ...f.empty, observed_at_ms: Date.now() });
    assert.equal(prepared?.kind, "prepared");

    const current = basis === "current account";
    const content = current ? { ...f.empty, execution: { ...f.empty.execution, frozen: true } } : f.empty;
    const correction = f.write(() => record_synthetic_execution_observation(f.db, { ...f.binding, content,
      supersedes: current ? get_observation_ref_for_tests(f.db) : first, observed_at: Date.now(), now: Date.now(),
    }));
    assert.equal(correction.kind, "recorded", JSON.stringify(correction));
    assert.equal(f.write(() => execution_operations.start_submission.run(f.db, prepared.claim))?.kind, "blocked");
    assert_blocked_item_for_tests(f.db, item_ref,
      current ? "account_frozen" : proportional ? "approval_invalid" : "original_account_observation_superseded");
  });
}

test("deferring an approval revokes the prepared order's eligibility to dispatch", async t => {
  const f = await setup_impact_for_tests(t);
  const { approve, item_ref } = f.present_order_for_tests("BTC");
  assert.equal(f.command(approve).state, "approved");
  const prepared = f.prepare_order_for_tests(item_ref, { ...f.empty, observed_at_ms: Date.now() });
  assert.equal(prepared?.kind, "prepared");
  assert.equal(f.command({ ...approve, args: { ...approve.args, decision: "defer" } }).state, "deferred");
  assert.equal(f.write(() => execution_operations.start_submission.run(f.db, prepared.claim)), null);
  const attempt = f.db.prepare("SELECT status,sent_at FROM order_attempts WHERE id=?").get(prepared.claim.attempt_ref);
  assert.deepEqual({ ...attempt }, { status: "failed", sent_at: null });
  assert.equal(f.db.prepare("SELECT 1 FROM jobs WHERE kind='reconcile_order'").get(), undefined);
});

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

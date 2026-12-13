import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { decimal } from "../../src/contracts/facts.js";
import { prepare_cancel_action, prepare_place_action, type PerpPlace } from "../../src/adapters/exchanges/hyperliquid/actions.js";
import { encode_signing_input, build_agent_typed_data, validate_signing_window } from "../../src/adapters/exchanges/hyperliquid/signing.js";
import { parse_exchange_observation, type Observation } from "../../src/adapters/exchanges/hyperliquid/observations.js";
import { parse_submission_receipt } from "../../src/adapters/exchanges/hyperliquid/receipts.js";
import { plan_fill_inserts, reconcile_order_fact, reconcile_submission } from "../../src/adapters/exchanges/hyperliquid/reconciliation.js";
import { clock, market, native_order, native_fill, read_fills_for_tests, read_order_for_tests, replay_fills_for_tests,
  shared_oid, signer_address, synthetic_accounts, wire_json } from "./hyperliquid-replay.js";

const [testnet, other, mainnet] = synthetic_accounts;
const asset = { network: testnet.network, dex: "", coin: market, index: 4, szDecimals: 4 } as const;
const identity = { item_ref: "00000000-0000-4000-8000-000000000099", operation_key: "place" };
const account = { kind: "direct", scope: testnet, signer_address } as const;
const order: PerpPlace = { market, side: "buy", position_effect: "increase", quantity: decimal.parse("001.0000"),
  limit_price: decimal.parse("1900.000"), time_in_force: "GTC", protections: [] };
const protections: PerpPlace["protections"] = [
  { purpose: "take_profit", trigger_basis: "mark", trigger_price: decimal.parse("2000"),
    limit_price: decimal.parse("1999"), quantity: order.quantity },
  { purpose: "stop_loss", trigger_basis: "mark", trigger_price: decimal.parse("1800"),
    limit_price: decimal.parse("1799"), quantity: order.quantity },
];
const freshness = { now_ms: clock + 1_000, max_age_ms: 15_000 };
const placed = prepare_place_action({ account, asset, identity, order: { ...order, protections } });
assert.equal(placed.kind, "place");
const [parent, tp, sl] = placed.orders;
assert.ok(parent && tp && sl);
const parent_oid = shared_oid;
const tp_oid = shared_oid - 1n;
const sl_oid = shared_oid - 2n;

function read_parent_for_tests(status: string, remaining = "0.5") {
  return read_order_for_tests({ scope: testnet, lookup: { kind: "cloid", value: placed.client_order_id },
    order: native_order({ oid: parent_oid, cloid: placed.client_order_id, sz: remaining }), status });
}

function read_child_for_tests(entry: typeof tp, oid: bigint, status: string, overrides = {}) {
  assert.ok(entry && "trigger" in entry.wire.t);
  return read_order_for_tests({ scope: testnet, lookup: { kind: "cloid", value: entry.wire.c },
    order: native_order({ oid, cloid: entry.wire.c, limitPx: entry.wire.p, side: "A", sz: status === "filled" ? "0" : "1",
      isTrigger: true, reduceOnly: true, triggerPx: entry.wire.t.trigger.triggerPx, ...overrides }), status });
}

function reconcile_place_for_tests(observations: readonly Observation[]) {
  const result = reconcile_submission({ prepared: placed, observations, freshness });
  assert.equal(result.kind, "place");
  return result;
}

function read_ws_order_for_tests(status: string, remaining: string, updated: number) {
  return parse_exchange_observation(testnet, { scope: testnet, market, source: "ws_order_updates", observed_at_ms: clock + 1_000,
    text: wire_json({ channel: "orderUpdates", data: [{ order: native_order({ cloid: placed.client_order_id, sz: remaining }),
      status, statusTimestamp: updated }] }) });
}

test("constructs native limit, cancel and parent-linked protections with scoped deterministic client ids", () => {
  const args = { account, asset, identity, order };
  const prepared = prepare_place_action(args);
  assert.equal(prepared.kind, "place");
  assert.equal(prepared.action.grouping, "na");
  assert.deepEqual(prepared.action.orders[0], { a: 4, b: true, p: "1900", s: "1", r: false,
    t: { limit: { tif: "Gtc" } }, c: "0x042a17c568ddce869b3ac1f2dad17f20" });
  assert.equal(prepare_place_action({ ...args, account: { ...account, signer_address: testnet.external_account_id } }).client_order_id,
    prepared.client_order_id);
  assert.notEqual(prepare_place_action({ ...args, account: { ...account, scope: other } }).client_order_id, prepared.client_order_id);
  assert.notEqual(prepare_place_action({ ...args, account: { ...account, scope: mainnet },
    asset: { ...asset, network: mainnet.network } }).client_order_id, prepared.client_order_id);
  assert.notEqual(prepare_place_action({ ...args, identity: { ...identity, operation_key: "another" } }).client_order_id,
    prepared.client_order_id);
  assert.throws(() => prepare_place_action({ ...args, account: { ...account, scope: mainnet } }), /network/);
  assert.equal(placed.action.grouping, "normalTpsl");
  assert.deepEqual(placed.orders.map(({ role, wire }) => [role, wire.r, wire.b, wire.s]),
    [["parent", false, true, "1"], ["take_profit", true, false, "1"], ["stop_loss", true, false, "1"]]);
  assert.equal(new Set(placed.action.orders.map(entry => entry.c)).size, 3);
  assert.deepEqual(tp?.wire.t, { trigger: { isMarket: false, triggerPx: "2000", tpsl: "tp" } });
  assert.deepEqual(sl?.wire.t, { trigger: { isMarket: false, triggerPx: "1800", tpsl: "sl" } });
  const target = { kind: "cloid", value: prepared.client_order_id } as const;
  const cancel = prepare_cancel_action({ account, asset, identity, order: { scope: testnet, market, target } });
  assert.notEqual(cancel.client_order_id, target.value);
  assert.deepEqual(cancel.action, { type: "cancelByCloid", cancels: [{ asset: 4, cloid: target.value }] });
  assert.throws(() => prepare_cancel_action({ account, asset, identity, order: { scope: mainnet, market, target } }), /cancel target/);
  assert.throws(() => prepare_cancel_action({ account, asset, identity, order: { scope: testnet, market: "BTC", target } }), /market/);
});

test("validates decimal places and significant digits without rounding an approved order", () => {
  const args = { account, asset, identity };
  for (const limit_price of ["12345678901234567890", "1000.1", "0.01"]) {
    const prepared = prepare_place_action({ ...args, order: { ...order, limit_price: decimal.parse(limit_price) } });
    assert.equal(prepared.kind, "place");
    assert.equal(prepared.action.orders[0]?.p, limit_price);
  }
  for (const limit_price of ["12345.6", "0.001", "0", "-2000"]) {
    assert.throws(() => prepare_place_action({ ...args, order: { ...order, limit_price: decimal.parse(limit_price) } }));
  }
  assert.throws(() => prepare_place_action({ ...args, order: { ...order, quantity: decimal.parse("1.00001") } }), /size precision/);
  assert.throws(() => Reflect.apply(prepare_place_action, undefined, [{ ...args, order: { ...order, time_in_force: "FOK" } }]));
  const [first_protection] = protections;
  assert.ok(first_protection);
  assert.throws(() => prepare_place_action({ ...args, order: { ...order, protections: [first_protection, first_protection] } }),
    /protection arrangement/);
});

test("matches independent MessagePack and Keccak vectors for order and large uint64 cancel", () => {
  const order_prepared = prepare_place_action({ account, asset, identity, order });
  const cancel = prepare_cancel_action({ account: { ...account, kind: "vault_or_subaccount" }, asset, identity,
    order: { scope: testnet, market, target: { kind: "oid", value: shared_oid.toString() } } });
  const timing = { nonce: clock, expires_after: clock + 5_000, now_ms: clock };
  const order_input = encode_signing_input({ prepared: order_prepared, ...timing });
  const cancel_input = encode_signing_input({ prepared: cancel, ...timing });
  const vectors = [
    [order_input, "83a474797065a56f72646572a66f72646572739187a16104a162c3a170a431393030a173a131a172c2a17481a56c696d697481a3746966a3477463a163d92230783034326131376335363864646365383639623361633166326461643137663230a867726f7570696e67a26e61000001a3185c50000000000001a3185c6388",
      "2743f6fcf152e37d614d3653facc8ff094b10bed5c3e6975029f40fbef523d70"],
    [cancel_input, "82a474797065a663616e63656ca763616e63656c739182a16104a16fcffffffffffffffffa000001a3185c500001abababababababababababababababababababab00000001a3185c6388",
      "00c53416ba5b6067fd379ca824cfffaa2fea4507d2d4aa2937fec31780d2b246"],
  ] as const;
  for (const [input, expected_bytes, expected_keccak] of vectors) {
    assert.equal(input.action_hash_input.toString("hex"), expected_bytes);
    const typed = build_agent_typed_data(input, bytes => {
      if (process.env.HYPERLIQUID_REPLAY_OPENSSL) {
        const result = spawnSync(process.env.HYPERLIQUID_REPLAY_OPENSSL, ["dgst", "-keccak-256", "-binary"], { input: bytes });
        assert.equal(result.status, 0, result.stderr?.toString());
        return result.stdout;
      }
      assert.equal(Buffer.from(bytes).toString("hex"), expected_bytes);
      return Buffer.from(expected_keccak, "hex");
    });
    assert.deepEqual(typed.domain, { chainId: 1337, name: "Exchange", verifyingContract: "0x" + "0".repeat(40), version: "1" });
    assert.equal(typed.primaryType, "Agent");
    assert.deepEqual(typed.message, { source: "b", connectionId: "0x" + expected_keccak });
  }
  assert.equal(order_input.vaultAddress, null);
  assert.equal(cancel_input.vaultAddress, testnet.external_account_id);
  assert.match(cancel_input.action_json, /"o":18446744073709551610(?=})/);
  const main = prepare_place_action({ account: { ...account, scope: mainnet }, asset: { ...asset, network: "mainnet" }, identity, order });
  assert.equal(encode_signing_input({ prepared: main, ...timing }).source, "a");
  assert.notDeepEqual(encode_signing_input({ prepared: order_prepared, ...timing, expires_after: clock + 5_001 }).action_hash_input,
    order_input.action_hash_input);
  assert.throws(() => validate_signing_window({ ...timing, now_ms: clock + 5_000 }), /expired/);
  assert.throws(() => validate_signing_window({ now_ms: clock, nonce: clock - 30_001, expires_after: clock + 1 }), /window/);
  assert.throws(() => validate_signing_window({ ...timing, nonce: clock + 1_001 }), /window/);
  assert.throws(() => validate_signing_window({ ...timing, expires_after: clock + 60_001 }), /window/);
});

test("keeps a lost response, per-leg reports and cancellation history distinct from execution", () => {
  const reply = (prepared: typeof placed, statuses: readonly unknown[], type = "order") =>
    parse_submission_receipt({ prepared, origin: testnet, reply: { kind: "response", status: 200,
      text: wire_json({ status: "ok", response: { type, data: { statuses } } }) } });
  assert.deepEqual(parse_submission_receipt({ prepared: placed, origin: testnet, reply: { kind: "timeout" } }),
    { kind: "unresolved", reason: "timeout", next_action: "reconcile_only" });
  const absent = parse_exchange_observation(testnet, { scope: testnet, market, source: "rest_order_status",
    lookup: { kind: "cloid", value: placed.client_order_id }, observed_at_ms: clock + 1_000, text: '{"status":"unknownOid"}' });
  const unresolved = reconcile_place_for_tests([absent]);
  assert.deepEqual(unresolved.parent, { state: "unverified" });
  assert.equal(unresolved.next_action, "reconcile_only");
  const reports = reply(placed, [{ filled: { oid: parent_oid, totalSz: "0.3", avgPx: "1890" } },
    "waitingForFill", { error: "synthetic rejection" }]);
  assert.equal(reports.kind, "order_reports");
  assert.deepEqual(reports.reports.map(r => r.state.kind), ["execution_summary", "waiting_for_fill", "rejected"]);
  assert.equal(reply(placed, [{ resting: { oid: parent_oid } }]).kind, "unresolved");
  const target = { kind: "oid", value: shared_oid.toString() } as const;
  const cancel = prepare_cancel_action({ account, asset, identity, order: { scope: testnet, market, target } });
  assert.equal(cancel.kind, "cancel");
  assert.deepEqual(parse_submission_receipt({ prepared: cancel, origin: testnet, reply: { kind: "response", status: 200,
    text: wire_json({ status: "ok", response: { type: "cancel", data: { statuses: ["success"] } } }) } }),
  { kind: "cancel_report", state: "acknowledged", next_action: "reconcile_only" });
  const cancelled = read_order_for_tests({ scope: testnet, lookup: target, order: native_order(), status: "canceled" });
  assert.deepEqual(reconcile_submission({ prepared: cancel, observations: [cancelled], freshness }),
    { kind: "cancel", target: { state: "cancelled", exchange_order_id: target.value, native_status: "canceled" },
      next_action: "reconcile_only" });
});

test("reconciles out-of-order order updates without regressing a terminal status", () => {
  const before = read_ws_order_for_tests("open", "0.7", clock + 200);
  const after = read_parent_for_tests("filled", "0");
  assert.ok(before.kind === "orders" && after.kind === "orders");
  const old = before.orders[0]?.fact;
  const latest = after.orders[0]?.fact;
  assert.ok(old && latest);
  assert.equal(reconcile_order_fact(undefined, latest), "apply");
  assert.equal(reconcile_order_fact(latest, old), "ignore");
  assert.equal(reconcile_order_fact(old, latest), "apply");
  assert.equal(reconcile_order_fact(latest, latest), "ignore");
  assert.equal(reconcile_order_fact(latest, { ...old, exchange_updated_at: latest.exchange_updated_at }), "conflict");
  assert.equal(reconcile_place_for_tests([before, after, before]).parent.state, "filled");
  assert.equal(reconcile_place_for_tests([after, read_ws_order_for_tests("open", "0.7", clock + 900)]).parent.state, "unverified");
});

test("requires child-specific evidence and separates protection orders, triggers and coverage", () => {
  const partial = read_parent_for_tests("open");
  const open_tp = read_child_for_tests(tp, tp_oid, "open");
  const open_sl = read_child_for_tests(sl, sl_oid, "open");
  const full = read_parent_for_tests("filled", "0");
  const state = (observations: readonly Observation[]) => {
    const result = reconcile_place_for_tests(observations);
    assert.equal(result.coverage, "unverified");
    return result.protections.map(child => child.order.state);
  };
  assert.deepEqual(state([partial, open_tp, open_sl]), ["unverified", "unverified"]);
  assert.deepEqual(state([open_tp, full, open_sl]), ["open", "open"]);
  assert.deepEqual(state([full]), ["unverified", "unverified"]);
  assert.deepEqual(state([{ ...full, scope: mainnet }, open_tp, open_sl]), ["unverified", "unverified"]);
  assert.deepEqual(state([full, { ...open_tp, scope: other }, { ...open_sl, scope: mainnet }]), ["unverified", "unverified"]);
  assert.deepEqual(state([full, read_child_for_tests(tp, tp_oid, "open", { reduceOnly: false }),
    read_child_for_tests(sl, sl_oid, "open", { triggerPx: "1890" })]), ["unverified", "unverified"]);
  assert.deepEqual(state([full, read_child_for_tests(tp, parent_oid, "open"), read_child_for_tests(sl, parent_oid, "open")]),
    ["unverified", "unverified"]);
  assert.deepEqual(state([full, open_tp, read_child_for_tests(sl, tp_oid, "open")]), ["unverified", "unverified"]);
  assert.deepEqual(state([read_parent_for_tests("canceled"), read_child_for_tests(tp, tp_oid, "canceled"), open_sl]),
    ["cancelled", "unverified"]);
  const margin = read_parent_for_tests("marginCanceled");
  assert.deepEqual(state([margin, open_tp]), ["unverified", "unverified"]);
  const parent_fill = read_fills_for_tests(testnet, "rest_fills", [native_fill()]);
  assert.deepEqual(state([margin, { ...parent_fill, scope: other }, open_tp]), ["unverified", "unverified"]);
  assert.deepEqual(state([margin, parent_fill, open_tp]), ["open", "unverified"]);
  assert.deepEqual(state([full, read_child_for_tests(tp, tp_oid, "triggered"),
    read_child_for_tests(sl, sl_oid, "siblingFilledCanceled")]), ["triggered", "cancelled"]);
  assert.deepEqual(state([full, read_child_for_tests(tp, tp_oid, "filled"), open_sl]), ["filled", "unverified"]);
  const conflicting_tp = read_child_for_tests(tp, tp_oid, "open", { reduceOnly: false });
  assert.deepEqual(state([full, conflicting_tp, open_tp]), ["unverified", "unverified"]);
  assert.deepEqual(state([full, open_tp, conflicting_tp]), ["unverified", "unverified"]);
});

test("rejects unscoped or aggregated fills, malformed native ids and same-key conflicts", () => {
  const valid = native_fill();
  const frame = (user: string) => wire_json({ channel: "userFills", data: { user, fills: [valid] } });
  const ws = { scope: testnet, market, source: "ws_fills", aggregate_by_time: false,
    observed_at_ms: clock + 1_000, text: frame(testnet.external_account_id) } as const;
  assert.throws(() => parse_exchange_observation(testnet, { ...ws, scope: { ...testnet, network: "mainnet" } }), /account mismatch/);
  assert.throws(() => parse_exchange_observation(testnet, { ...ws, text: frame(signer_address) }), /subscription user mismatch/);
  assert.throws(() => Reflect.apply(parse_exchange_observation, undefined, [testnet, { ...ws, aggregate_by_time: true }]));
  for (const override of [{ oid: shared_oid.toString() }, { tid: 18_446_744_073_709_551_616n }, { px: 1891.4 }, { sz: "1e-4" }]) {
    assert.throws(() => read_fills_for_tests(testnet, "rest_fills", [native_fill(override)]));
  }
  const before = read_fills_for_tests(testnet, "rest_fills", [valid]);
  const copy = read_fills_for_tests(testnet, "ws_fills", [valid]);
  const different = read_fills_for_tests(testnet, "ws_fills", [native_fill({ fee: "0.000002" })]);
  const batch = plan_fill_inserts({ scope: testnet, observations: [before, copy, before], get_fill: () => undefined });
  assert.equal(batch.kind, "ready");
  assert.equal(batch.inserts.length, 1);
  assert.equal(batch.duplicates, 2);
  assert.equal(plan_fill_inserts({ scope: testnet, observations: [before, different], get_fill: () => undefined }).kind, "conflict");
  assert.equal(read_fills_for_tests(testnet, "rest_fills", [native_fill({ coin: "@107" }),
    native_fill({ coin: "xyz:XYZ100" })]).fills.length, 0);
});

test("replays 120 out-of-order REST/WS fill pairs per round through the existing SQLite facts", t => {
  const rounds = process.argv.includes("--five-rounds") ? 5 : 1;
  const times: number[] = [];
  for (let index = 0; index < rounds; index++) {
    const result = replay_fills_for_tests(2_053 + index * 37);
    times.push(result.elapsed_ms);
    const child = read_child_for_tests(tp, tp_oid, "open");
    const full = read_parent_for_tests("filled", "0");
    const scenarios = [[read_parent_for_tests("open"), child], [{ ...full, scope: other }, child],
      [full, { ...child, scope: mainnet }], [read_parent_for_tests("canceled"), child]];
    const false_protection = scenarios.map(reconcile_place_for_tests).filter(outcome =>
      outcome.coverage !== "unverified" || outcome.protections.some(entry => entry.order.state !== "unverified")).length;
    assert.equal(false_protection, 0);
    t.diagnostic(`round=${index + 1} pairs=${result.pairs} inserts=${result.inserted} duplicates=${result.duplicates} ` +
      `rest_first=${result.rest_first} ws_first=${result.ws_first} recounted=${result.recounted} ` +
      `cross_account=${result.cross_account} false_protection=${false_protection} elapsed_ms=${result.elapsed_ms.toFixed(3)}`);
  }
  const sorted = times.toSorted((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  assert.ok(median !== undefined);
  t.diagnostic(`median_ms=${median.toFixed(3)} range_ms=${sorted.at(0)?.toFixed(3)}..${sorted.at(-1)?.toFixed(3)}`);
});

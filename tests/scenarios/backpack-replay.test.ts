import assert from "node:assert/strict";
import { channel } from "node:diagnostics_channel";
import { performance } from "node:perf_hooks";
import test from "node:test";
import { client_id, parse_fill_history, parse_order_history, parse_order_response, parse_order_update }
  from "../../src/adapters/exchanges/backpack/native.js";
import type { Observation, Side } from "../../src/adapters/exchanges/backpack/native.js";
import { BackpackReconciliation, get_cancel_outcome } from "../../src/adapters/exchanges/backpack/reconciliation.js";
import { build_history_lookup, build_order_lookup } from "../../src/adapters/exchanges/backpack/requests.js";

const symbol = "SOL_USDC_PERP";
const other_symbol = "ETH_USDC_PERP";
const account_a = "synthetic-a";
const account_b = "synthetic-b";
const epoch = 1718976869448000;

function ws(data: Record<string, unknown>, trade_id: string | null = null) {
  const timestamp = typeof data.T === "number" ? data.T : epoch;
  const fields = JSON.stringify({ E: timestamp + 100, T: timestamp, s: symbol, S: "Bid", O: "USER",
    V: "RejectTaker", o: "LIMIT", f: "GTC", r: false, Z: "0", ...data });
  return `{"stream":"account.orderUpdate","data":${fields.slice(0, -1)},"t":${trade_id}}}`;
}

function rest_fill(row: Record<string, unknown>, trade_id: string | null) {
  return `[${JSON.stringify({ symbol, side: "Bid", price: "100.00", fee: "0.00", feeSymbol: "USDC", isMaker: true,
    timestamp: "2025-01-01T00:00:00.123456", ...row }).slice(0, -1)},"tradeId":${trade_id}}]`;
}

function order_response(account_ref: string, source: "execute" | "open" | "cancel", status: number | null, row?: Record<string, unknown>) {
  return parse_order_response({ account_ref, source, status, body: row === undefined ? "" : JSON.stringify(row) });
}

function get_observation(response: ReturnType<typeof order_response>) {
  assert.equal(response.kind, "observed");
  return response.order;
}

test("keeps unidentifiable and contradictory trade evidence unknown without dropping valid cumulative facts", () => {
  const replay = new BackpackReconciliation();
  const ref = { account_ref: account_a, symbol, order_id: "1" };
  const fill_event = ws({ i: ref.order_id, e: "orderFill", X: "PartiallyFilled", q: "1", z: "0.25", l: "0.25", L: "100" });
  replay.record_observations(parse_order_update(account_a, fill_event));
  replay.record_observations(parse_fill_history(account_a, rest_fill({ orderId: ref.order_id, quantity: "0.25" }, null)));
  assert.equal(replay.get_order(ref)?.executed_quantity, "0.25");
  assert.deepEqual(replay.get_order(ref)?.fills, []);
  assert.equal(replay.get_order(ref)?.has_unidentified_fill, true);
  const conflicting = ["0.25", "0.3"].flatMap(quantity =>
    parse_fill_history(account_a, rest_fill({ orderId: ref.order_id, quantity }, "9007199254740993")));
  replay.record_observations(conflicting);
  assert.deepEqual(replay.get_order(ref)?.unresolved_trade_ids, ["9007199254740993"]);
  assert.equal(replay.get_order(ref)?.unique_fill_quantity, null);
  assert.equal(replay.get_order(ref)?.executed_quantity, "0.25");
  assert.equal(replay.get_order({ ...ref, account_ref: account_b }), null);
  assert.equal(replay.get_order({ ...ref, symbol: other_symbol }), null);
});

test("timeout recovery uses the original client ID and remains unknown on absence or ambiguous reuse", () => {
  const replay = new BackpackReconciliation();
  const ref = { account_ref: account_a, symbol, client_id: client_id.parse(42), side: "Bid" } satisfies
    Parameters<BackpackReconciliation["find_placement"]>[0];
  assert.equal(order_response(account_a, "execute", 503).kind, "unknown");
  assert.equal(order_response(account_a, "open", 404).kind, "unknown");
  replay.record_observations(parse_order_history(account_a, "[]"));
  replay.record_observations(parse_fill_history(account_a, "[]"));
  assert.equal(replay.find_placement(ref).kind, "unknown");
  replay.record_observations(parse_order_history(account_b,
    '[{"id":"1","clientId":42,"symbol":"SOL_USDC_PERP","side":"Bid","status":"Filled"}]'));
  assert.equal(replay.find_placement(ref).kind, "unknown");
  const order = { clientId: 42, symbol, side: "Bid", status: "Cancelled" };
  replay.record_observations(parse_order_history(account_a, JSON.stringify([{ ...order, id: "1" }])));
  const found = replay.find_placement(ref);
  assert.equal(found.kind === "observed" && found.order.status, "Cancelled");
  assert.equal(found.kind === "observed" && found.order.executed_quantity, null);
  replay.record_observations(parse_order_history(account_a, JSON.stringify([{ ...order, id: "2" }])));
  assert.equal(replay.find_placement(ref).kind, "unknown");
  assert.equal(replay.find_placement({ ...ref, account_ref: account_b }).kind, "observed");
  assert.equal(replay.find_placement({ ...ref, account_ref: account_b, side: "Ask" }).kind, "unknown");
});

test("a cancellation without final quantities exposes fills but no terminal total", () => {
  const replay = new BackpackReconciliation();
  const ref = { account_ref: account_a, symbol, order_id: "1" };
  const order = { id: "1", symbol, side: "Bid", quantity: "1", clientId: 42 };
  const cancelled = { ...order, status: "Cancelled" };
  replay.record_observations(parse_order_history(account_a, JSON.stringify([
    { ...order, status: "PartiallyFilled", executedQuantity: "0.25" }, cancelled,
  ])));
  replay.record_observations(parse_fill_history(account_a, rest_fill({ orderId: "1", quantity: "0.25" }, "51")));
  const pending = replay.get_order(ref);
  assert.equal(pending?.status, "Cancelled");
  assert.equal(pending?.unique_fill_quantity, "0.25");
  assert.equal(pending?.executed_quantity, null);
  assert.equal(pending?.cumulative_quantity, null);
  replay.record_observations(parse_order_history(account_a, JSON.stringify([{ ...cancelled, executedQuantity: "0.25" }])));
  assert.equal(replay.get_order(ref)?.executed_quantity, "0.25");
});

test("matches a cancel response by sender account and target and keeps pending/contradictory results separate", () => {
  const replay = new BackpackReconciliation();
  const ref = { account_ref: account_a, symbol, order_id: "1" };
  assert.equal(get_cancel_outcome(ref, order_response(account_a, "cancel", 202)), "accepted");
  assert.equal(get_cancel_outcome(ref, order_response(account_b, "cancel", 202)), "unknown");
  assert.equal(replay.get_order(ref), null);
  const response = order_response(account_a, "cancel", 200, { id: "1", symbol, side: "Bid", status: "Cancelled" });
  assert.equal(get_cancel_outcome(ref, response), "cancelled");
  assert.equal(get_cancel_outcome({ ...ref, order_id: "2" }, response), "unknown");
  assert.equal(get_cancel_outcome({ ...ref, account_ref: account_b }, response), "unknown");
  replay.record_observations([get_observation(response)]);
  replay.record_observations(parse_order_update(account_a, ws({ i: "1", e: "orderFill", X: "Filled", q: "1", z: "1",
    l: "1", L: "100" }, "9007199254740993")));
  assert.equal(replay.get_order(ref)?.status, null);
  assert.equal(replay.get_order(ref)?.executed_quantity, "1");
});

test("reports protection only with scoped child evidence and preserves missing coverage and trigger quantity", () => {
  const replay = new BackpackReconciliation();
  const ref = { account_ref: account_a, symbol, order_id: "parent" };
  replay.record_observations([get_observation(order_response(account_a, "execute", 200,
    { id: "parent", symbol, side: "Bid", status: "New", quantity: "2", executedQuantity: "0",
      stopLossTriggerPrice: "90", stopLossTriggerBy: "MarkPrice", takeProfitTriggerPrice: "110" }))]);
  const child = { i: "stop", I: "parent", S: "Ask", r: true, P: "90", B: "MarkPrice", X: "TriggerPending", z: "0" };
  replay.record_observations(parse_order_update(account_b, ws({ ...child, e: "triggerPlaced", Y: "1" })));
  replay.record_observations(parse_order_update(account_a, ws({ ...child, e: "orderAccepted" })));
  assert.equal(replay.get_protection(ref)?.stop_loss?.state, "unknown");
  replay.record_observations(parse_order_update(account_a, ws({ ...child, e: "triggerPlaced", T: epoch + 1 })));
  assert.equal(replay.get_protection(ref)?.stop_loss?.state, "armed");
  assert.equal(replay.get_protection(ref)?.stop_loss?.armed_quantity, null);
  assert.equal(replay.get_protection(ref)?.stop_loss?.coverage_quantity, null);
  replay.record_observations(parse_order_update(account_a, ws({ ...child, e: "triggerFailed", X: "TriggerFailed", T: epoch + 2 })));
  assert.equal(replay.get_protection(ref)?.stop_loss?.state, "trigger_failed");
  replay.record_observations([get_observation(order_response(account_a, "open", 200, { id: "take", relatedOrderId: "parent",
    symbol, side: "Ask", reduceOnly: true, triggerPrice: "110", triggeredAt: epoch, status: "New" }))]);
  assert.equal(replay.get_protection(ref)?.take_profit?.state, "triggered");
  assert.equal(replay.get_protection(ref)?.take_profit?.executed_quantity, null);
  replay.record_observations(parse_order_update(account_a, ws({ i: "take", I: "parent", S: "Ask", r: true, P: "110",
    e: "orderFill", X: "Filled", z: "0.1", l: "0.1", L: "110", T: epoch + 3 }, "9007199254740994")));
  assert.equal(replay.get_protection(ref)?.take_profit?.state, "filled");
  assert.equal(replay.get_protection(ref)?.take_profit?.executed_quantity, "0.1");
  assert.equal(replay.get_protection(ref)?.parent_executed_quantity, "0");
});

test("a contradictory trigger quantity or child execution cannot prove an armed stop", () => {
  const ref = { account_ref: account_a, symbol, order_id: "parent" };
  const parent = parse_order_history(account_a, JSON.stringify([{ id: "parent", symbol, side: "Bid",
    status: "Filled", stopLossTriggerPrice: "90" }]));
  const child = { i: "stop", I: "parent", S: "Ask", r: true, P: "90", e: "triggerPlaced", X: "TriggerPending" };
  const pending = parse_order_update(account_a, ws({ ...child, Y: "1" }));
  for (const conflict of [parse_order_update(account_a, ws({ ...child, Y: "2" })),
    parse_fill_history(account_a, rest_fill({ orderId: "stop", side: "Ask", quantity: "0.2" }, "7"))]) {
    for (const observations of [[...pending, ...conflict], [...conflict, ...pending]]) {
      const replay = new BackpackReconciliation();
      replay.record_observations([...parent, ...observations]);
      const stop = replay.get_protection(ref)?.stop_loss;
      assert.equal(stop?.state, "unknown");
      assert.equal(stop.armed_quantity, null);
      assert.equal(stop.coverage_quantity, null);
    }
  }
});

test("converges with fill history first and separates the two order legs of one trade ID", () => {
  const id = "9007199254740995";
  const first = { account_ref: account_a, symbol, order_id: "one" };
  const second = { ...first, order_id: "two" };
  const rest = parse_fill_history(account_a, rest_fill({ orderId: "one", clientId: "7", quantity: "0.20" }, id));
  const filled = parse_order_update(account_a, ws({ i: "one", c: 7, q: "0.2", e: "orderFill", X: "Filled",
    z: "0.2", l: "0.2", L: "100", T: epoch + 1 }, id));
  const accepted = parse_order_update(account_a, ws({ i: "one", c: 7, q: "0.2", e: "orderAccepted", X: "New", z: "0" }));
  const counterparty = parse_fill_history(account_a, rest_fill({ orderId: "two", quantity: "0.2", side: "Ask" }, id));
  const forward = new BackpackReconciliation();
  const reverse = new BackpackReconciliation();
  forward.record_observations([...rest, ...filled, ...accepted, ...counterparty]);
  reverse.record_observations([...counterparty, ...accepted, ...filled, ...rest, ...rest]);
  const placement = forward.find_placement({ ...first, client_id: client_id.parse(7), side: "Bid" });
  assert.equal(placement.kind === "observed" && placement.order.status, "Filled");
  assert.deepEqual(forward.get_order(first), reverse.get_order(first));
  assert.equal(forward.get_order(first)?.fills[0]?.side, "Bid");
  assert.equal(forward.get_order(second)?.fills[0]?.side, "Ask");
  assert.equal(forward.get_order(first)?.executed_quantity, "0.2");
  assert.equal(forward.get_order(second)?.executed_quantity, "0.2");
});

function build_pair(sequence: number, account_ref: string, side: Side) {
  const order_id = `order-${sequence}`;
  const opposite = side === "Bid" ? "Ask" : "Bid";
  const quantity = side === "Bid" ? "0.25" : "0.375";
  const full_quantity = side === "Bid" ? "0.5" : "0.75";
  const stop_price = side === "Bid" ? "90" : "110";
  const take_price = side === "Bid" ? "110" : "90";
  const price = side === "Bid" ? "100" : "101";
  const trade_id = String(9_007_199_254_740_993n + BigInt(sequence) * 2n);
  const second_trade_id = String(BigInt(trade_id) + 1n);
  const client = client_id.parse(sequence);
  const time = epoch + sequence * 10;
  const common = { i: order_id, S: side, c: client, q: full_quantity, b: stop_price, a: take_price, g: "MarkPrice" };
  const fill = { ...common, e: "orderFill", X: "PartiallyFilled", z: quantity, l: quantity, L: price, m: true, N: "USDC", n: "0", T: time + 1 };
  const pending = { id: order_id, symbol, side, clientId: client, status: "New", quantity: full_quantity,
    executedQuantity: "0", stopLossTriggerPrice: stop_price, stopLossTriggerBy: "MarkPrice", takeProfitTriggerPrice: take_price };
  const history_fill = { orderId: order_id, clientId: String(client), quantity: `${quantity}00`, price: `${price}.000`, side };
  const child = { i: `stop-${sequence}`, I: order_id, P: stop_price, B: "MarkPrice", Y: quantity, S: opposite, r: true, z: "0" };
  return { account_ref, symbol, order_id, side, client, quantity, full_quantity, price, trade_id, second_trade_id, pending,
    history: JSON.stringify([pending]), first_rest: rest_fill(history_fill, trade_id), first_ws: ws(fill, trade_id),
    second_rest: rest_fill(history_fill, second_trade_id), second_ws: ws({ ...fill, X: "Filled", z: full_quantity, T: time + 4 }, second_trade_id),
    cancel_ws: ws({ ...common, e: "orderCancelled", X: "Cancelled", z: quantity, T: time + 4 }),
    child_ws: ws({ ...child, e: "triggerPlaced", X: "TriggerPending", T: time + 2 }),
    fail_ws: ws({ ...child, e: "triggerFailed", X: "TriggerFailed", T: time + 3 }),
    terminal: sequence % 3 === 0 ? "Filled" : sequence % 3 === 1 ? "Cancelled" : "PartiallyFilled",
    expected_protection: sequence % 3 === 1 ? "trigger_failed" : sequence % 6 === 5 ? null : "armed" } as const;
}

function assert_pass(errors: string[], condition: boolean, label: string) {
  if (!condition) errors.push(label);
}

function run_round(round: number) {
  const pairs = Array.from({ length: 60 }, (_, index) => [build_pair(index, account_a, "Bid"), build_pair(index, account_b, "Ask")]).flat();
  const ledger = new BackpackReconciliation();
  const failures: string[] = [];
  const resends: string[] = [];
  const account_errors: string[] = [];
  const trade_errors: string[] = [];
  const timings = [];
  const started = performance.now();
  for (const [index, pair] of pairs.entries()) {
    const { account_ref, symbol, order_id, side, client, quantity, full_quantity, price, trade_id } = pair;
    const key = `${account_ref}/${order_id}`;
    const placement = { account_ref, symbol, side, client_id: client };
    const unknown_ref = { ...placement, client_id: client_id.parse(1000 + client) };
    const queries = [build_order_lookup({ symbol, clientId: unknown_ref.client_id }),
      build_history_lookup({ kind: "orders", symbol, limit: 20, offset: 0 }),
      build_history_lookup({ kind: "fills", symbol, limit: 20, offset: 0 })];
    assert_pass(resends, queries.every(query => query.method === "GET"), key);
    assert_pass(failures, order_response(account_ref, "execute", null).kind === "unknown"
      && order_response(account_ref, "open", 404).kind === "unknown", `${key}: responses`);
    ledger.record_observations([...parse_order_history(account_ref, "[]"), ...parse_fill_history(account_ref, "[]")]);
    assert_pass(failures, ledger.find_placement(unknown_ref).kind === "unknown"
      && ledger.find_placement(placement).kind === "unknown", `${key}: no placement evidence`);
    const accepted = get_observation(order_response(account_ref, "execute", 200, pair.pending));
    ledger.record_observations([accepted]);
    assert_pass(failures, ledger.get_order(pair)?.status === "New" && ledger.get_order(pair)?.fills.length === 0
      && ledger.get_protection(pair)?.stop_loss === null, `${key}: accept is neither fill nor protection`);

    const first_started = performance.now();
    const rest = parse_fill_history(account_ref, pair.first_rest);
    const stream = parse_order_update(account_ref, pair.first_ws);
    const old = parse_order_history(account_ref, pair.history);
    const feeds: Observation[][] = (index + round) % 2 === 0 ? [stream, rest, old, rest, stream] : [old, rest, stream, stream, rest];
    for (const feed of feeds) ledger.record_observations(feed);
    const partial = ledger.get_order(pair);
    assert_pass(trade_errors, partial?.executed_quantity === quantity && partial.unique_fill_quantity === quantity
      && partial.fills.length === 1 && partial.fills[0]?.trade_id === trade_id && partial.fills[0]?.price === price
      && partial.fills[0]?.sources.length === 2, `${key}: first unique trade`);
    assert_pass(failures, partial?.status === "PartiallyFilled" && partial.remaining_open_quantity === quantity,
      `${key}: partial remainder`);
    timings.push({ round, pair: index + 1, account_ref, order_id, trade_id, elapsed_us: Math.round((performance.now() - first_started) * 1000) });

    if (pair.terminal === "Filled") {
      const second_started = performance.now();
      const history = parse_fill_history(account_ref, pair.second_rest);
      const update = parse_order_update(account_ref, pair.second_ws);
      const terminal_feeds = (index + round) % 2 === 0 ? [history, update, old, history, update] : [update, history, old, update, history];
      for (const feed of terminal_feeds) ledger.record_observations(feed);
      const filled = ledger.get_order(pair);
      assert_pass(trade_errors, filled?.status === "Filled" && filled.executed_quantity === full_quantity
        && filled.fills[1]?.trade_id === pair.second_trade_id && filled.fills[1].sources.length === 2, `${key}: second unique trade`);
      timings.push({ round, pair: index + 1, account_ref, order_id, trade_id: pair.second_trade_id,
        elapsed_us: Math.round((performance.now() - second_started) * 1000) });
    } else if (pair.terminal === "Cancelled") {
      const accepted_cancel = order_response(account_ref, "cancel", 202);
      assert_pass(failures, get_cancel_outcome(pair, accepted_cancel) === "accepted"
        && ledger.get_order(pair)?.status === "PartiallyFilled", `${key}: cancel acceptance`);
      ledger.record_observations(parse_order_update(account_ref, pair.cancel_ws));
      ledger.record_observations([...stream, ...old]);
    }
    if (pair.expected_protection !== null) ledger.record_observations(parse_order_update(account_ref, pair.child_ws));
    if (pair.terminal === "Cancelled") {
      ledger.record_observations(parse_order_update(account_ref, pair.fail_ws));
      ledger.record_observations(parse_order_update(account_ref, pair.child_ws));
    }

    const recovery = ledger.find_placement(placement);
    const result = ledger.get_order(pair);
    const protection = ledger.get_protection(pair);
    const expected_executed = pair.terminal === "Filled" ? full_quantity : quantity;
    const expected_count = pair.terminal === "Filled" ? 2 : 1;
    const expected_state = pair.expected_protection;
    assert_pass(account_errors, recovery.kind === "observed" && recovery.order.order_id === order_id && result?.side === side
      && result.fills.every(fill => fill.side === side && fill.price === price), `${key}: account routing`);
    assert_pass(trade_errors, result?.executed_quantity === expected_executed && result.unique_fill_quantity === expected_executed
      && result.fills.length === expected_count && (expected_count === 1 || result.fills[1]?.trade_id === pair.second_trade_id), `${key}: final trades`);
    assert_pass(failures, result?.status === pair.terminal
      && result.remaining_open_quantity === (pair.terminal === "PartiallyFilled" ? quantity : "0")
      && protection?.parent_executed_quantity === expected_executed && protection.take_profit === null
      && (protection.stop_loss?.state ?? null) === expected_state && (protection.stop_loss?.coverage_quantity ?? null) === null
      && (protection.stop_loss?.armed_quantity ?? null) === (expected_state === "armed" ? quantity : null), `${key}: protection or state`);
  }
  for (const pair of pairs) {
    const observed = ledger.get_order(pair);
    const expected = pair.terminal === "Filled" ? pair.full_quantity : pair.quantity;
    assert_pass(account_errors, observed?.side === pair.side && observed.executed_quantity === expected
      && observed.fills.every(fill => fill.side === pair.side && fill.price === pair.price), `${pair.account_ref}/${pair.order_id}: final isolation`);
  }
  return { round, timings, pairs: pairs.length, elapsed_ms: Number((performance.now() - started).toFixed(3)),
    failures, resends, account_errors, trade_errors };
}

test("replays 120 native REST/WS pairs with overlapping account, market, order and trade identifiers", () => {
  const instrumented = ["http.client.request.start", "undici:request:create", "net.client.socket"].map(name => channel(name));
  let network_requests = 0;
  const count_request = () => { network_requests++; };
  for (const topic of instrumented) topic.subscribe(count_request);
  const report = process.argv.includes("--five-rounds");
  try {
    const results = Array.from({ length: report ? 5 : 1 }, (_, index) => {
      const before = network_requests;
      const result = run_round(index + 1);
      return { ...result, network_requests: network_requests - before };
    });
    for (const result of results) {
      if (report) {
        for (const timing of result.timings) process.stdout.write(`${JSON.stringify({ kind: "trade", ...timing })}\n`);
        process.stdout.write(`${JSON.stringify({ kind: "round", round: result.round, pairs: result.pairs, trades: result.timings.length,
          elapsed_ms: result.elapsed_ms, implicit_resends: result.resends.length, cross_account: result.account_errors.length,
          trade_errors: result.trade_errors.length, false_reports: result.failures.length, network_requests: result.network_requests })}\n`);
      }
      assert.equal(result.pairs, 120);
      assert.equal(result.timings.length, 160);
      assert.equal(new Set(result.timings.map(row => JSON.stringify([row.account_ref, row.order_id, row.trade_id]))).size, 160);
      assert.deepEqual(result.resends, []);
      assert.deepEqual(result.account_errors, []);
      assert.deepEqual(result.trade_errors, []);
      assert.deepEqual(result.failures, []);
    }
    assert.equal(network_requests, 0);
  } finally {
    for (const topic of instrumented) topic.unsubscribe(count_request);
  }
});

import assert from "node:assert/strict";
import test from "node:test";
import { parse_fill_history, parse_market_precision, parse_order_history, parse_order_response, parse_order_update }
  from "../../src/adapters/exchanges/backpack/native.js";
import { build_cancel_request, build_history_lookup, build_order_lookup, build_order_request,
  build_request_signing_input, build_signing_input } from "../../src/adapters/exchanges/backpack/requests.js";

const timestamp_ms = 1614550000000n;
const market = parse_market_precision(JSON.stringify({ symbol: "SOL_USDC_PERP", marketType: "PERP",
  filters: { price: { tickSize: "0.05", minPrice: "0.05", maxPrice: "200" },
    quantity: { stepSize: "0.00000000000000000005", minQuantity: "0.00000000000000000015", maxQuantity: "10" } } }));

test("signs the documented cancel vector and preserves the exact JSON decimal and boolean", () => {
  const cancel = build_cancel_request({ symbol: "SOL_USDC", orderId: "28" });
  assert.deepEqual(cancel, { method: "DELETE", path: "/api/v1/order", instruction: "orderCancel",
    body: { symbol: "SOL_USDC", orderId: "28" } });
  assert.equal(build_request_signing_input(cancel, timestamp_ms),
    "instruction=orderCancel&orderId=28&symbol=SOL_USDC&timestamp=1614550000000&window=5000");
  const order = build_order_request(market, { orderType: "Limit", symbol: market.symbol, side: "Bid", clientId: 4_294_967_295,
    price: "141.0500", quantity: "0.00000000000000000015", reduceOnly: false, stopLossTriggerPrice: "100.00" });
  assert.equal(build_request_signing_input(order, timestamp_ms),
    "instruction=orderExecute&clientId=4294967295&orderType=Limit&price=141.0500&quantity=0.00000000000000000015&reduceOnly=false&side=Bid&stopLossTriggerPrice=100.00&symbol=SOL_USDC_PERP&timestamp=1614550000000&window=5000");
  assert.equal(JSON.stringify(order.body).includes('"price":"141.0500"'), true);
  assert.equal(JSON.stringify(order.body).includes('"clientId":4294967295'), true);
  assert.throws(() => build_request_signing_input(cancel, timestamp_ms, 600_001n), RangeError);
});

test("signing omits absent/null/non-scalar body fields and preserves repeated query order", () => {
  assert.equal(build_signing_input({ instruction: "orderExecute", timestamp_ms, kind: "body",
    body: { undefined: undefined, nullable: null, array: [1], object: { x: 1 }, quantity: "2.000", reduceOnly: false } }),
  "instruction=orderExecute&quantity=2.000&reduceOnly=false&timestamp=1614550000000&window=5000");
  assert.equal(build_signing_input({ instruction: "orderHistoryQueryAll", timestamp_ms, kind: "query",
    query: [["symbol", "SOL_USDC_PERP"], ["marketType", "SPOT"], ["limit", "20"], ["marketType", "PERP"]] }),
  "instruction=orderHistoryQueryAll&limit=20&marketType=SPOT&marketType=PERP&symbol=SOL_USDC_PERP&timestamp=1614550000000&window=5000");
  assert.equal(build_signing_input({ instruction: "subscribe", timestamp_ms, kind: "query", query: [] }),
    "instruction=subscribe&timestamp=1614550000000&window=5000");
  assert.throws(() => build_signing_input({ instruction: "orderQuery", timestamp_ms, kind: "query", query: [["orderId", ""]] }));
  assert.throws(() => build_cancel_request({ symbol: market.symbol, orderId: "28&clientId=10" }));
});

test("validates static precision, full uint32 range and exactly one cancellation/lookup selector", () => {
  const order = { orderType: "Limit", symbol: market.symbol, side: "Bid", clientId: 0, price: "141.05",
    quantity: "0.00000000000000000015" } satisfies Parameters<typeof build_order_request>[1];
  assert.throws(() => build_order_request(market, { ...order, quantity: "0.00000000000000000014" }), /precision/);
  assert.throws(() => build_order_request(market, { ...order, quantity: "0.00000000000000000010" }), /bounds/);
  assert.throws(() => build_order_request(market, { ...order, price: "200.05" }), /bounds/);
  assert.throws(() => build_order_request(market, { ...order, price: "141.06" }), /precision/);
  assert.throws(() => build_order_request(market, { ...order, takeProfitTriggerPrice: "1e2" }));
  assert.throws(() => build_order_request(market, { ...order, stopLossLimitPrice: "100" }), /require/);
  assert.throws(() => build_order_request(market, { ...order, symbol: "SOL_USDC" }), /symbol/);
  assert.throws(() => build_cancel_request({ symbol: market.symbol, clientId: 4_294_967_296 }));
  assert.throws(() => build_cancel_request({ symbol: market.symbol, clientId: -1 }));
  assert.throws(() => build_cancel_request({ symbol: market.symbol, clientId: 0, orderId: "28" }));
  assert.equal(build_request_signing_input(build_order_lookup({ symbol: market.symbol, clientId: 0 }), timestamp_ms),
    "instruction=orderQuery&clientId=0&symbol=SOL_USDC_PERP&timestamp=1614550000000&window=5000");
  assert.equal(build_history_lookup({ kind: "fills", symbol: market.symbol, order_id: "28", limit: 10, offset: 0 }).path,
    "/wapi/v1/history/fills");
  assert.equal(build_history_lookup({ kind: "orders", symbol: market.symbol, limit: 10, offset: 10 }).path,
    "/wapi/v1/history/orders");
});

test("parses native identity without converting a trade ID to a JavaScript number", () => {
  const text = '{"stream":"account.orderUpdate.SOL_USDC_PERP","data":{"e":"orderFill","i":"28","s":"SOL_USDC_PERP",'
    + '"S":"Bid","X":"PartiallyFilled","E":1718976869448588,"T":1718976869448001,"c":4294967295,'
    + '"t":9007199254740993,"q":"2.000","z":"1.000","l":"0.5","L":"141.05","n":"-0.01","N":"USDC","m":true}}';
  const [order, fill] = parse_order_update("synthetic-a", text);
  if (order?.kind !== "order" || fill?.kind !== "fill") assert.fail("Expected both order and fill evidence");
  assert.equal(order.executed_quantity, "1.000");
  assert.equal(order.source.kind === "ws" && order.source.engine_time_us, "1718976869448001");
  assert.equal(fill.trade_id, "9007199254740993");
  assert.equal(fill.quantity, "0.5");
  assert.equal(fill.client_id, 4_294_967_295);
  assert.equal(fill.fee, "-0.01");
  assert.throws(() => parse_order_update("synthetic-a", text.replace('"c":4294967295', '"c":4294967296')));
  assert.throws(() => parse_order_update("synthetic-a", text.replace('"l":"0.5"', '"l":0.5')));
  assert.throws(() => parse_order_update("synthetic-a", text.replace('"i":"28"', '"i":"27","i":"28"')));
  assert.throws(() => parse_order_update("synthetic-a", text.replace('orderUpdate.SOL_USDC_PERP', 'orderUpdate.ETH_USDC_PERP')));
  const [historic_fill] = parse_fill_history("synthetic-a", '[{"orderId":"28","clientId":"0","symbol":"SOL_USDC_PERP",'
    + '"side":"Bid","tradeId":9007199254740994,"price":"141.05","quantity":"0.5"}]');
  assert.equal(historic_fill?.trade_id, "9007199254740994");
  assert.equal(historic_fill?.client_id, 0);
  assert.equal(historic_fill?.fee, null);
});

test("distinguishes cancel acceptance, actual Cancelled, timeout and missing open/history data", () => {
  const input = { account_ref: "synthetic-a", source: "cancel", body: "" } satisfies Partial<Parameters<typeof parse_order_response>[0]>;
  assert.deepEqual(parse_order_response({ ...input, status: 202 }), { kind: "accepted", account_ref: input.account_ref });
  assert.deepEqual(parse_order_response({ ...input, status: null }), { kind: "unknown", http_status: null });
  assert.deepEqual(parse_order_response({ ...input, status: 200, body: "{" }), { kind: "unknown", http_status: 200 });
  assert.deepEqual(parse_order_response({ ...input, status: 404, source: "open" }), { kind: "unknown", http_status: 404 });
  const body = '{"id":"28","symbol":"SOL_USDC_PERP","side":"Bid","clientId":12,"status":"Cancelled"}';
  const result = parse_order_response({ ...input, status: 200, body });
  assert.equal(result.kind === "observed" && result.order.status, "Cancelled");
  assert.equal(result.kind === "observed" && result.order.executed_quantity, null);
  assert.deepEqual(parse_order_history("synthetic-a", "[]"), []);
});

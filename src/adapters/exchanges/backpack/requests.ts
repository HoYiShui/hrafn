import { z } from "zod";
import { client_id, decimal_units, order_id, positive_decimal, side, symbol, trigger_by } from "./native.js";
import type { MarketPrecision } from "./native.js";

const signing_component = z.string().regex(/^[A-Za-z0-9_.~-]+$/);
const selectable_order_id = order_id.refine(value => signing_component.safeParse(value).success);
const order_selector = z.union([
  z.strictObject({ symbol, orderId: selectable_order_id }),
  z.strictObject({ symbol, clientId: client_id }),
]);
const draft = {
  symbol, side, clientId: client_id, quantity: positive_decimal,
  reduceOnly: z.boolean().optional(), timeInForce: z.enum(["GTC", "IOC", "FOK"]).optional(),
  triggerPrice: positive_decimal.optional(), triggerQuantity: positive_decimal.optional(), triggerBy: trigger_by.optional(),
  stopLossTriggerPrice: positive_decimal.optional(), stopLossLimitPrice: positive_decimal.optional(),
  stopLossTriggerBy: trigger_by.optional(), takeProfitTriggerPrice: positive_decimal.optional(),
  takeProfitLimitPrice: positive_decimal.optional(), takeProfitTriggerBy: trigger_by.optional(),
};
const order_draft = z.discriminatedUnion("orderType", [
  z.strictObject({ ...draft, orderType: z.literal("Limit"), price: positive_decimal, postOnly: z.boolean().optional() }),
  z.strictObject({ ...draft, orderType: z.literal("Market") }),
]);

export type OrderRequestInput = z.input<typeof order_draft>;
export type OrderSelector = z.input<typeof order_selector>;
type Scalar = string | number | boolean;
type Body = Readonly<Record<string, Scalar | null | undefined | readonly unknown[] | object>>;
type Query = readonly (readonly [string, string])[];
type WriteRequest = { path: "/api/v1/order"; body: Body } & (
  | { method: "POST"; instruction: "orderExecute" }
  | { method: "DELETE"; instruction: "orderCancel" }
);
type QueryRequest = { method: "GET"; query: Query } & (
  | { path: "/api/v1/order"; instruction: "orderQuery" }
  | { path: "/wapi/v1/history/orders"; instruction: "orderHistoryQueryAll" }
  | { path: "/wapi/v1/history/fills"; instruction: "fillHistoryQueryAll" }
);
type SigningInput = { timestamp_ms: bigint; window_ms?: bigint } & (
  | { instruction: string; kind: "body"; body: Body }
  | { instruction: string; kind: "query"; query: Query }
);

export function build_signing_input(input: SigningInput): string {
  const window = input.window_ms ?? 5_000n;
  if (input.timestamp_ms <= 0n || input.timestamp_ms > 2n ** 63n - 1n || window <= 0n || window > 600_000n) {
    throw new RangeError("Invalid Backpack signing time or window");
  }
  const fields: [string, string][] = [];
  if (input.kind === "body") {
    for (const [key, value] of Object.entries(input.body)) {
      if (value == null || typeof value === "object") continue;
      if (typeof value === "number" && !Number.isSafeInteger(value)) throw new RangeError("Invalid Backpack integer");
      fields.push([key, String(value)]);
    }
  } else {
    for (const [key, value] of input.query) fields.push([key, value]);
  }
  fields.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  const parameters = fields.map(([key, value]) => {
    if (key === "instruction" || key === "timestamp" || key === "window") throw new Error("Reserved Backpack signing key");
    return `${signing_component.parse(key)}=${signing_component.parse(value)}`;
  });
  return [`instruction=${signing_component.parse(input.instruction)}`, ...parameters,
    `timestamp=${input.timestamp_ms}`, `window=${window}`].join("&");
}

export function build_request_signing_input(request: WriteRequest | QueryRequest, timestamp_ms: bigint, window_ms = 5_000n): string {
  return request.method === "GET"
    ? build_signing_input({ ...request, kind: "query", timestamp_ms, window_ms })
    : build_signing_input({ ...request, kind: "body", timestamp_ms, window_ms });
}

function check_increment(value: string | undefined, step: string, min: string, max: string | null | undefined, field: string) {
  if (value === undefined) return;
  const units = decimal_units(value);
  if (units % decimal_units(step) !== 0n || units < decimal_units(min) || (max != null && units > decimal_units(max))) {
    throw new RangeError(`Backpack ${field} violates market precision or bounds`);
  }
}

export function build_order_request(market: MarketPrecision, input: OrderRequestInput): WriteRequest {
  const body = order_draft.parse(input);
  if (body.symbol !== market.symbol || market.marketType === "RFQ" || market.marketType === "PREDICTION") {
    throw new RangeError("Backpack order symbol or market type is unsupported by this prototype");
  }
  if (body.reduceOnly && market.marketType === "SPOT") throw new RangeError("Backpack reduceOnly requires a futures market");
  if ((body.stopLossLimitPrice || body.stopLossTriggerBy) && !body.stopLossTriggerPrice
    || (body.takeProfitLimitPrice || body.takeProfitTriggerBy) && !body.takeProfitTriggerPrice
    || (body.triggerQuantity || body.triggerBy) && !body.triggerPrice) {
    throw new RangeError("Backpack protection parameters require their trigger price");
  }
  const { price, quantity } = market.filters;
  for (const value of [body.quantity, body.triggerQuantity]) {
    check_increment(value, quantity.stepSize, quantity.minQuantity, quantity.maxQuantity, "quantity");
  }
  for (const value of [body.orderType === "Limit" ? body.price : undefined, body.triggerPrice,
    body.stopLossTriggerPrice, body.stopLossLimitPrice, body.takeProfitTriggerPrice, body.takeProfitLimitPrice]) {
    check_increment(value, price.tickSize, price.minPrice, price.maxPrice, "price");
  }
  return { method: "POST", path: "/api/v1/order", instruction: "orderExecute", body };
}

export function build_cancel_request(input: OrderSelector): WriteRequest {
  return { method: "DELETE", path: "/api/v1/order", instruction: "orderCancel", body: order_selector.parse(input) };
}

export function build_order_lookup(input: OrderSelector): QueryRequest {
  const selector = order_selector.parse(input);
  const query: Query = "orderId" in selector
    ? [["symbol", selector.symbol], ["orderId", selector.orderId]]
    : [["symbol", selector.symbol], ["clientId", String(selector.clientId)]];
  return { method: "GET", path: "/api/v1/order", instruction: "orderQuery", query };
}

export function build_history_lookup(input: { kind: "orders" | "fills"; symbol: string; order_id?: string; limit: number; offset: number }): QueryRequest {
  const query: [string, string][] = [["symbol", symbol.parse(input.symbol)],
    ["limit", String(z.int().positive().parse(input.limit))], ["offset", String(z.int().nonnegative().parse(input.offset))]];
  if (input.order_id !== undefined) query.push(["orderId", selectable_order_id.parse(input.order_id)]);
  return input.kind === "orders"
    ? { method: "GET", path: "/wapi/v1/history/orders", instruction: "orderHistoryQueryAll", query }
    : { method: "GET", path: "/wapi/v1/history/fills", instruction: "fillHistoryQueryAll", query };
}

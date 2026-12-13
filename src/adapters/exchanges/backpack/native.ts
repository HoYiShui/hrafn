import { LosslessNumber, parse } from "lossless-json";
import { z } from "zod";
import { decimal } from "../../../contracts/facts.js";
import { check_json_keys } from "../../../contracts/strict-json.js";

export const symbol = z.string().regex(/^[A-Z0-9_.-]{1,80}$/);
export const order_id = z.string().min(1).max(256).brand<"BackpackOrderId">();
export const side = z.enum(["Bid", "Ask"]);
export const trigger_by = z.enum(["IndexPrice", "LastPrice", "MarkPrice"]);
export const unsigned_decimal = z.string().refine(value => !value.startsWith("-") && decimal.safeParse(value).success);
export const positive_decimal = unsigned_decimal.refine(value => /[1-9]/.test(value));
export const client_id = z.int().min(0).max(4_294_967_295).brand<"BackpackClientId">();
const client_id_text = z.string().regex(/^(?:0|[1-9]\d{0,9})$/).transform(Number).pipe(client_id);
const native_integer = z.instanceof(LosslessNumber).transform(value => value.value);
const native_client_id = native_integer.pipe(client_id_text);
const signed_int64 = native_integer.pipe(z.string().regex(/^-?(?:0|[1-9]\d{0,18})$/))
  .transform(BigInt).refine(value => value >= -(2n ** 63n) && value < 2n ** 63n).transform(String);
const native_time = signed_int64.refine(value => !value.startsWith("-"));

const order_status = z.enum(["Cancelled", "Expired", "Filled", "New", "PartiallyFilled", "TriggerPending", "TriggerFailed"]);
const event_type = z.enum(["orderAccepted", "orderCancelled", "orderExpired", "orderFill", "orderModified",
  "triggerPlaced", "triggerFailed"]);
const rest_order = z.object({
  id: order_id, symbol, side, clientId: native_client_id.nullish(), status: order_status.nullish(),
  quantity: unsigned_decimal.nullish(), executedQuantity: unsigned_decimal.nullish(),
  relatedOrderId: order_id.nullish(), reduceOnly: z.boolean().nullish(),
  triggerPrice: positive_decimal.nullish(), triggerQuantity: unsigned_decimal.nullish(),
  triggerBy: trigger_by.nullish(), triggeredAt: native_time.nullish(),
  stopLossTriggerPrice: positive_decimal.nullish(), takeProfitTriggerPrice: positive_decimal.nullish(),
  stopLossTriggerBy: trigger_by.nullish(), takeProfitTriggerBy: trigger_by.nullish(),
});
const rest_fill = z.object({
  orderId: order_id, symbol, side, clientId: client_id_text.nullish(), tradeId: signed_int64.nullish(),
  quantity: positive_decimal.nullish(), price: positive_decimal.nullish(),
  fee: decimal.nullish(), feeSymbol: symbol.nullish(), isMaker: z.boolean().nullish(),
  timestamp: z.iso.datetime({ local: true, offset: true }).nullish(),
});
const ws_order = z.object({
  stream: z.string(),
  data: z.object({
    i: order_id, s: symbol, S: side, c: native_client_id.nullish(), X: order_status.nullish(),
    e: event_type, E: native_time, T: native_time, q: unsigned_decimal.nullish(), z: unsigned_decimal.nullish(),
    I: order_id.nullish(), r: z.boolean().nullish(), P: positive_decimal.nullish(), Y: unsigned_decimal.nullish(),
    B: trigger_by.nullish(), a: positive_decimal.nullish(), b: positive_decimal.nullish(),
    d: trigger_by.nullish(), g: trigger_by.nullish(),
    t: signed_int64.nullish(), l: positive_decimal.nullish(), L: positive_decimal.nullish(),
    n: decimal.nullish(), N: symbol.nullish(), m: z.boolean().nullish(),
  }),
}).refine(({ stream, data }) => stream === "account.orderUpdate" || stream === `account.orderUpdate.${data.s}`);

export type ClientId = z.output<typeof client_id>;
export type OrderId = z.output<typeof order_id>;
export type Side = z.output<typeof side>;
export type OrderStatus = z.output<typeof order_status>;
export type TriggerBy = z.output<typeof trigger_by>;
export type RestOrderSource = "execute" | "cancel" | "open" | "order_history";

const identity = { account_ref: z.string(), symbol, order_id, side, client_id: client_id.nullable() };
const time_text = z.string().regex(/^\d{1,19}$/);
const order_observation = z.strictObject({
  ...identity, kind: z.literal("order"), source: z.union([
    z.strictObject({ kind: z.literal("ws"), event: event_type, engine_time_us: time_text, event_time_us: time_text }),
    z.strictObject({ kind: z.enum(["execute", "cancel", "open", "order_history"]), triggered_at: time_text.nullable() }),
  ]),
  status: order_status.nullable(), quantity: unsigned_decimal.nullable(), executed_quantity: unsigned_decimal.nullable(),
  related_order_id: order_id.nullable(), reduce_only: z.boolean().nullable(), trigger_price: positive_decimal.nullable(),
  trigger_quantity: unsigned_decimal.nullable(), trigger_by: trigger_by.nullable(), stop_loss_price: positive_decimal.nullable(),
  stop_loss_by: trigger_by.nullable(), take_profit_price: positive_decimal.nullable(), take_profit_by: trigger_by.nullable(),
});
const fill_observation = z.strictObject({
  ...identity, kind: z.literal("fill"), source: z.enum(["ws", "fill_history"]), engine_time_us: time_text.nullable(),
  history_timestamp_utc: rest_fill.shape.timestamp.unwrap(), trade_id: z.string().regex(/^-?\d{1,19}$/).nullable(),
  quantity: positive_decimal.nullable(), price: positive_decimal.nullable(), fee: decimal.nullable(),
  fee_symbol: symbol.nullable(), is_maker: z.boolean().nullable(),
});
export const observation = z.discriminatedUnion("kind", [order_observation, fill_observation]);
export type OrderObservation = z.output<typeof order_observation>;
export type FillObservation = z.output<typeof fill_observation>;
export type Observation = z.output<typeof observation>;

function parse_native_json(text: string): unknown {
  const value = parse(text);
  check_json_keys(text, "__proto__");
  return value;
}

function map_rest_order(account_ref: string, kind: RestOrderSource, row: z.output<typeof rest_order>): OrderObservation {
  return {
    kind: "order", source: { kind, triggered_at: row.triggeredAt ?? null }, account_ref,
    symbol: row.symbol, order_id: row.id, side: row.side, client_id: row.clientId ?? null, status: row.status ?? null,
    quantity: row.quantity ?? null, executed_quantity: row.executedQuantity ?? null,
    related_order_id: row.relatedOrderId ?? null, reduce_only: row.reduceOnly ?? null,
    trigger_price: row.triggerPrice ?? null, trigger_quantity: row.triggerQuantity ?? null,
    trigger_by: row.triggerBy ?? null, stop_loss_price: row.stopLossTriggerPrice ?? null,
    stop_loss_by: row.stopLossTriggerBy ?? null, take_profit_price: row.takeProfitTriggerPrice ?? null,
    take_profit_by: row.takeProfitTriggerBy ?? null,
  };
}

export type OrderResponse = { kind: "accepted"; account_ref: string } | { kind: "unknown"; http_status: number | null }
  | { kind: "observed"; order: OrderObservation };

export function parse_order_response(input: { account_ref: string; source: "execute" | "cancel" | "open"; status: number | null; body: string }): OrderResponse {
  if (input.source === "cancel" && input.status === 202) return { kind: "accepted", account_ref: input.account_ref };
  if (input.status !== 200) return { kind: "unknown", http_status: input.status };
  try {
    const row = rest_order.parse(parse_native_json(input.body));
    return { kind: "observed", order: map_rest_order(input.account_ref, input.source, row) };
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof z.ZodError) return { kind: "unknown", http_status: input.status };
    throw error;
  }
}

export function parse_order_history(account_ref: string, text: string): OrderObservation[] {
  return z.array(rest_order).parse(parse_native_json(text)).map(row => map_rest_order(account_ref, "order_history", row));
}

export function parse_fill_history(account_ref: string, text: string): FillObservation[] {
  return z.array(rest_fill).parse(parse_native_json(text)).map(row => ({
    kind: "fill", source: "fill_history", account_ref, symbol: row.symbol, order_id: row.orderId, side: row.side,
    client_id: row.clientId ?? null, trade_id: row.tradeId ?? null, quantity: row.quantity ?? null, price: row.price ?? null,
    fee: row.fee ?? null, fee_symbol: row.feeSymbol ?? null, is_maker: row.isMaker ?? null,
    engine_time_us: null, history_timestamp_utc: row.timestamp ?? null,
  }));
}

export function parse_order_update(account_ref: string, text: string): Observation[] {
  const { data } = ws_order.parse(parse_native_json(text));
  const identity = { account_ref, order_id: data.i, symbol: data.s, side: data.S, client_id: data.c ?? null };
  const order: OrderObservation = {
    kind: "order", ...identity, source: { kind: "ws", event: data.e, engine_time_us: data.T, event_time_us: data.E },
    status: data.X ?? null, quantity: data.q ?? null, executed_quantity: data.z ?? null,
    related_order_id: data.I ?? null, reduce_only: data.r ?? null, trigger_price: data.P ?? null,
    trigger_quantity: data.Y ?? null, trigger_by: data.B ?? null, stop_loss_price: data.b ?? null,
    stop_loss_by: data.g ?? null, take_profit_price: data.a ?? null, take_profit_by: data.d ?? null,
  };
  if (data.e !== "orderFill") return [order];
  return [order, {
    kind: "fill", ...identity, source: "ws", trade_id: data.t ?? null, quantity: data.l ?? null, price: data.L ?? null,
    fee: data.n ?? null, fee_symbol: data.N ?? null, is_maker: data.m ?? null,
    engine_time_us: data.T, history_timestamp_utc: null,
  }];
}

const market_precision = z.object({
  symbol, marketType: z.enum(["SPOT", "PERP", "IPERP", "DATED", "PREDICTION", "RFQ"]),
  filters: z.object({
    price: z.object({ minPrice: unsigned_decimal, maxPrice: positive_decimal.nullish(), tickSize: positive_decimal }),
    quantity: z.object({ minQuantity: unsigned_decimal, maxQuantity: positive_decimal.nullish(), stepSize: positive_decimal }),
  }),
});

export type MarketPrecision = z.output<typeof market_precision>;

export function parse_market_precision(text: string): MarketPrecision {
  const market = market_precision.parse(parse_native_json(text));
  const { price, quantity } = market.filters;
  if ((price.maxPrice && decimal_units(price.maxPrice) < decimal_units(price.minPrice))
    || (quantity.maxQuantity && decimal_units(quantity.maxQuantity) < decimal_units(quantity.minQuantity))) {
    throw new RangeError("Backpack market bounds are inverted");
  }
  return market;
}

export function decimal_units(value: string): bigint {
  const [integer, fraction = ""] = value.split(".");
  if (integer === undefined) throw new RangeError("Missing decimal integer");
  return BigInt(`${integer}${fraction.padEnd(64, "0")}`);
}

export function format_decimal(units: bigint): string {
  const digits = (units < 0n ? -units : units).toString().padStart(65, "0");
  const fraction = digits.slice(-64).replace(/0+$/, "");
  return `${units < 0n ? "-" : ""}${digits.slice(0, -64)}${fraction ? `.${fraction}` : ""}`;
}

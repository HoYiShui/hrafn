import { z } from "zod";
import { Finance } from "../wire.js";
import { canonical_decimal, nonnegative_decimal, parse_native_json, positive_decimal, wire_id, wire_time } from "./native.js";
import { account_id, account_scope, address, cloid, exchange_namespace, is_same_account, market, native_id, order_lookup,
  timestamp_ms, type AccountScope, type OrderLookup } from "./scope.js";

const side = z.enum(["B", "A"]).transform((value): "buy" | "sell" => value === "B" ? "buy" : "sell");
const hash = z.string().regex(/^0x[0-9a-fA-F]{64}$/).transform(value => value.toLowerCase());
const coin = z.string().min(1).max(128);
const fill = z.object({ coin: market, side, hash, tid: wire_id, oid: wire_id, time: wire_time,
  px: positive_decimal, sz: positive_decimal, fee: canonical_decimal, feeToken: z.string().regex(/^[A-Z][A-Z0-9]{0,31}$/) });
const basic_order = z.object({ coin: market, side, limitPx: nonnegative_decimal, sz: nonnegative_decimal, oid: wire_id,
  timestamp: wire_time, origSz: positive_decimal, cloid: cloid.nullish() });
const detailed_order = basic_order.extend({ isTrigger: z.boolean(), triggerPx: nonnegative_decimal,
  reduceOnly: z.boolean(), isPositionTpsl: z.boolean(), children: z.array(z.unknown()),
  orderType: z.unknown().optional(), triggerCondition: z.unknown().optional(), tif: z.unknown().optional() });
const protection_limit_type = z.enum(["Take Profit Limit", "Stop Limit"]);
const triggered_protection = z.object({ orderType: protection_limit_type, isTrigger: z.literal(false), triggerPx: z.literal("0"),
  triggerCondition: z.literal("Triggered"), tif: z.literal("Gtc"), reduceOnly: z.literal(true),
  isPositionTpsl: z.literal(false), children: z.tuple([]) });
const untyped_triggered_protection = triggered_protection.extend({ orderType: z.undefined().optional() });
type ProtectionOrder = { kind: "original"; order_type: z.output<typeof protection_limit_type> | undefined }
  | { kind: "triggered"; order_type: z.output<typeof protection_limit_type> }
  | { kind: "triggered_missing_type" } | { kind: "unsupported" };

function parse_optional_native_order_text(value: unknown) {
  return value === undefined || typeof value === "string" ? value : null;
}

function parse_testnet_protection_order(order: z.output<typeof detailed_order>): ProtectionOrder {
  if (order.isTrigger) {
    const order_type = protection_limit_type.safeParse(order.orderType).data;
    if (order.children.length === 0 && (order.orderType === undefined || order_type !== undefined)) {
      return { kind: "original", order_type };
    }
  } else {
    const triggered = triggered_protection.safeParse(order);
    if (triggered.success) return { kind: "triggered", order_type: triggered.data.orderType };
    if (untyped_triggered_protection.safeParse(order).success) return { kind: "triggered_missing_type" };
  }
  return { kind: "unsupported" };
}

export const native_order_status = z.enum(["open", "filled", "canceled", "triggered", "rejected", "marginCanceled",
  "vaultWithdrawalCanceled", "openInterestCapCanceled", "selfTradeCanceled", "reduceOnlyCanceled", "siblingFilledCanceled",
  "delistedCanceled", "liquidatedCanceled", "outcomeSettledCanceled", "scheduledCancel", "internalCancel",
  "tickRejected", "minTradeNtlRejected", "perpMarginRejected",
  "reduceOnlyRejected", "badAloPxRejected", "iocCancelRejected", "badTriggerPxRejected", "marketOrderNoLiquidityRejected",
  "positionIncreaseAtOpenInterestCapRejected", "positionFlipAtOpenInterestCapRejected", "tooAggressiveAtOpenInterestCapRejected",
  "openInterestIncreaseRejected", "insufficientSpotBalanceRejected", "oracleRejected", "perpMaxPositionRejected", "tooManyOpenOrdersRejected"]);
const status_fields = { status: native_order_status, statusTimestamp: wire_time };
const rest_order = z.discriminatedUnion("status", [z.object({ status: z.literal("unknownOid") }),
  z.object({ status: z.literal("order"), order: z.object({ order: detailed_order, ...status_fields }) })]);
const ws_order = z.object({ order: basic_order.extend({ reduceOnly: z.boolean().optional() }), ...status_fields });
const ws_orders = z.object({ channel: z.literal("orderUpdates"), data: z.array(z.looseObject({ order: z.looseObject({ coin }) })) });
const ws_fills = z.object({ channel: z.literal("userFills"), data: z.object({ user: address,
  isSnapshot: z.boolean().optional(), fills: z.array(z.object({ coin }).passthrough()) }) });
const rest_fills = z.array(z.object({ coin }).passthrough());

const provenance_fields = { scope: account_scope, market, observed_at_ms: z.int().nonnegative().transform(value => timestamp_ms.parse(value)), text: z.string() };
export const observation_envelope = z.discriminatedUnion("source", [
  z.strictObject({ ...provenance_fields, source: z.literal("rest_fills"), aggregate_by_time: z.literal(false) }),
  z.strictObject({ ...provenance_fields, source: z.literal("ws_fills"), aggregate_by_time: z.literal(false) }),
  z.strictObject({ ...provenance_fields, source: z.literal("rest_order_status"), lookup: order_lookup }),
  z.strictObject({ ...provenance_fields, source: z.literal("ws_order_updates") }),
]);
export type ObservationEnvelope = z.input<typeof observation_envelope>;

type FactIdentity = Readonly<{ account_id: AccountScope["account_id"]; exchange_namespace: typeof exchange_namespace;
  exchange_order_id: string }>;
export const fill_fact = z.object({ account_id, exchange_namespace: z.literal(exchange_namespace), exchange_order_id: native_id,
  exchange_fill_id: z.string().max(74), price: positive_decimal, quantity: positive_decimal, fee: canonical_decimal,
  fee_asset: z.string().max(32), executed_at: timestamp_ms, market, side: z.enum(["buy", "sell"]), native_hash: hash }).readonly();
export type FillFact = z.output<typeof fill_fact>;
type OrderFact = Readonly<FactIdentity & {
  status: "unknown" | "open" | "partially_filled" | "filled" | "cancelled" | "rejected";
  price: z.output<typeof nonnegative_decimal>; quantity: z.output<typeof positive_decimal>;
  filled_quantity: z.output<typeof nonnegative_decimal> | null;
  exchange_updated_at: z.output<typeof wire_time>; native_status: z.output<typeof native_order_status>;
  created_at_ms: z.output<typeof wire_time>; remaining_quantity: z.output<typeof nonnegative_decimal>;
  market: string; side: z.output<typeof side>; client_order_id: string | null;
}>;
export type OrderObservation = Readonly<{ fact: OrderFact } & (
  { source: "rest_order_status"; lookup: OrderLookup; details: Readonly<{ is_trigger: boolean;
      trigger_price: z.output<typeof nonnegative_decimal>; reduce_only: boolean; position_tpsl: boolean; children: readonly unknown[];
      time_in_force?: string | null | undefined; order_type?: string | null | undefined; trigger_condition?: string | null | undefined;
      protection_order?: ProtectionOrder }> } |
  { source: "ws_order_updates"; reduce_only?: boolean }
)>;
export type Observation = Readonly<{ scope: AccountScope; observed_at_ms: z.output<typeof timestamp_ms>;
  market: string; raw_json: string } & (
    { kind: "fills"; source: "rest_fills" | "ws_fills"; fills: readonly FillFact[] } |
    { kind: "orders"; source: "rest_order_status" | "ws_order_updates"; orders: readonly OrderObservation[] } |
    { kind: "unknown_order"; source: "rest_order_status"; lookup: OrderLookup }
  )>;

function parse_fill_fact(scope: AccountScope, input: unknown, observed_at_ms: number): FillFact {
  const row = fill.parse(input);
  if (row.time > observed_at_ms) throw new Error("Hyperliquid fill is newer than its observation");
  return {
    account_id: scope.account_id, exchange_namespace, exchange_order_id: row.oid,
    exchange_fill_id: `${row.coin}:${row.time}:${row.tid}`, price: row.px, quantity: row.sz, fee: row.fee,
    fee_asset: row.feeToken, executed_at: row.time, market: row.coin, side: row.side, native_hash: row.hash,
  };
}

function parse_order_fact(scope: AccountScope, row: z.output<typeof ws_order>, observed_at_ms: number): OrderFact {
  const { order, status, statusTimestamp } = row;
  if (order.timestamp > statusTimestamp || statusTimestamp > observed_at_ms || new Finance(order.sz).gt(order.origSz)) {
    throw new Error("Inconsistent Hyperliquid order timestamp or quantity");
  }
  let fact_status: OrderFact["status"] = "unknown";
  let filled_quantity: OrderFact["filled_quantity"] = null;
  if (status === "open") {
    filled_quantity = nonnegative_decimal.parse(new Finance(order.origSz).minus(order.sz).toFixed());
    fact_status = filled_quantity === "0" ? "open" : "partially_filled";
    if (order.sz === "0") throw new Error("Hyperliquid open order has no remainder");
  } else if (status === "filled") {
    if (order.sz !== "0") throw new Error("Hyperliquid filled order has a remainder");
    fact_status = "filled";
    filled_quantity = order.origSz;
  } else if (status === "canceled" || status.endsWith("Canceled") || status === "scheduledCancel" || status === "internalCancel") {
    fact_status = "cancelled";
    if (scope.network === "replay" && order.sz !== "0") {
      filled_quantity = nonnegative_decimal.parse(new Finance(order.origSz).minus(order.sz).toFixed());
    }
  } else if (status === "rejected" || status.endsWith("Rejected")) {
    fact_status = "rejected";
  }
  return { account_id: scope.account_id, exchange_namespace, exchange_order_id: order.oid,
    status: fact_status, price: order.limitPx, quantity: order.origSz, filled_quantity, exchange_updated_at: statusTimestamp,
    native_status: status, created_at_ms: order.timestamp, remaining_quantity: order.sz,
    market: order.coin, side: order.side, client_order_id: order.cloid ?? null };
}

const testnet_fill_page_limit = 2000;
const testnet_fill_rows = rest_fills.max(testnet_fill_page_limit);
export type TestnetFillRange = { start_ms: number; end_ms: number };

export function parse_testnet_fill_page(expected_scope: AccountScope, input: ObservationEnvelope, range: TestnetFillRange) {
  const { scope, market, observed_at_ms, source, text } = observation_envelope.parse(input);
  if (source !== "rest_fills" || scope.network === "replay" || !is_same_account(expected_scope, scope)) {
    throw new Error("Hyperliquid fill page identity mismatch");
  }
  const rows = testnet_fill_rows.parse(parse_native_json(text));
  for (const row of rows) {
    const time = wire_time.parse(row.time);
    if (time < range.start_ms || time > range.end_ms || time > observed_at_ms) {
      throw new Error("Hyperliquid fill is outside its query range");
    }
  }
  const fills = rows.filter(row => row.coin === market).map(row => parse_fill_fact(scope, row, observed_at_ms));
  const observation = { scope, market, observed_at_ms, raw_json: text, kind: "fills", source, fills } satisfies Observation;
  // The limit applies to the account-wide response, before market filtering or deduplication.
  return { observation, saturated: rows.length === testnet_fill_page_limit };
}

export function parse_exchange_observation(expected_scope: AccountScope, input: ObservationEnvelope): Observation {
  const parsed = observation_envelope.parse(input);
  const { scope, market: requested_market, observed_at_ms, source, text } = parsed;
  if (!is_same_account(account_scope.parse(expected_scope), scope)) throw new Error("Hyperliquid observation account mismatch");
  const raw = parse_native_json(text);
  const metadata = { scope, observed_at_ms, market: requested_market, raw_json: text };
  switch (source) {
    case "rest_fills":
    case "ws_fills": {
      const frame = source === "ws_fills" ? ws_fills.parse(raw).data : null;
      if (frame && frame.user !== scope.external_account_id) throw new Error("Hyperliquid fill subscription user mismatch");
      const fills = (frame ? frame.fills : rest_fills.parse(raw)).filter(row => row.coin === requested_market)
        .map(row => parse_fill_fact(scope, row, observed_at_ms));
      return { ...metadata, kind: "fills", source, fills };
    }
    case "rest_order_status": {
      const { lookup } = parsed;
      const result = rest_order.parse(raw);
      if (result.status === "unknownOid") return { ...metadata, kind: "unknown_order", source, lookup };
      const { order } = result.order;
      if (order.coin !== requested_market || (lookup.kind === "oid" ? order.oid : order.cloid) !== lookup.value) {
        throw new Error("Hyperliquid order status does not match its lookup");
      }
      const details = { is_trigger: order.isTrigger, trigger_price: order.triggerPx, reduce_only: order.reduceOnly,
        position_tpsl: order.isPositionTpsl, children: order.children,
        ...(scope.network !== "replay" && {
          time_in_force: parse_optional_native_order_text(order.tif), order_type: parse_optional_native_order_text(order.orderType),
          trigger_condition: parse_optional_native_order_text(order.triggerCondition),
          ...((order.isTrigger || order.triggerCondition === "Triggered") && { protection_order: parse_testnet_protection_order(order) }),
        }) };
      return { ...metadata, kind: "orders", source, orders: [{ source, lookup, details,
        fact: parse_order_fact(scope, result.order, observed_at_ms) }] };
    }
    case "ws_order_updates": {
      const orders = ws_orders.parse(raw).data.filter(row => row.order.coin === requested_market).map(row => {
        const update = ws_order.parse(row);
        const reduce_only = update.order.reduceOnly;
        return { source, fact: parse_order_fact(scope, update, observed_at_ms), ...(reduce_only !== undefined && { reduce_only }) };
      });
      return { ...metadata, kind: "orders", source, orders };
    }
  }
}
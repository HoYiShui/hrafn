import { z } from "zod";
import { Finance } from "../wire.js";
import { canonical_decimal, nonnegative_decimal, parse_native_json, positive_decimal, wire_id, wire_time } from "./native.js";
import { account_scope, address, cloid, exchange_namespace, is_same_account, market, order_lookup,
  timestamp_ms, type AccountScope, type OrderLookup } from "./scope.js";

const side = z.enum(["B", "A"]).transform(value => value === "B" ? "buy" : "sell");
const hash = z.string().regex(/^0x[0-9a-fA-F]{64}$/).transform(value => value.toLowerCase());
const coin = z.string().min(1).max(128);
const fill = z.object({ coin: market, side, hash, tid: wire_id, oid: wire_id, time: wire_time,
  px: positive_decimal, sz: positive_decimal, fee: canonical_decimal, feeToken: z.string().regex(/^[A-Z][A-Z0-9]{0,31}$/) });
const basic_order = z.object({ coin: market, side, limitPx: nonnegative_decimal, sz: nonnegative_decimal, oid: wire_id,
  timestamp: wire_time, origSz: positive_decimal, cloid: cloid.nullish() });
const detailed_order = basic_order.extend({ isTrigger: z.boolean(), triggerPx: nonnegative_decimal,
  reduceOnly: z.boolean(), isPositionTpsl: z.boolean(), children: z.array(z.unknown()) });
export const native_order_status = z.enum(["open", "filled", "canceled", "triggered", "rejected", "marginCanceled",
  "vaultWithdrawalCanceled", "openInterestCapCanceled", "selfTradeCanceled", "reduceOnlyCanceled", "siblingFilledCanceled",
  "delistedCanceled", "liquidatedCanceled", "scheduledCancel", "tickRejected", "minTradeNtlRejected", "perpMarginRejected",
  "reduceOnlyRejected", "badAloPxRejected", "iocCancelRejected", "badTriggerPxRejected", "marketOrderNoLiquidityRejected",
  "positionIncreaseAtOpenInterestCapRejected", "positionFlipAtOpenInterestCapRejected", "tooAggressiveAtOpenInterestCapRejected",
  "openInterestIncreaseRejected", "insufficientSpotBalanceRejected", "oracleRejected", "perpMaxPositionRejected"]);
const status_fields = { status: native_order_status, statusTimestamp: wire_time };
const rest_order = z.discriminatedUnion("status", [z.object({ status: z.literal("unknownOid") }),
  z.object({ status: z.literal("order"), order: z.object({ order: detailed_order, ...status_fields }) })]);
const ws_order = z.object({ order: basic_order, ...status_fields });
const ws_orders = z.object({ channel: z.literal("orderUpdates"), data: z.array(z.looseObject({ order: z.looseObject({ coin }) })) });
const ws_fills = z.object({ channel: z.literal("userFills"), data: z.object({ user: address,
  isSnapshot: z.boolean().optional(), fills: z.array(z.object({ coin }).passthrough()) }) });
const rest_fills = z.array(z.object({ coin }).passthrough());

const provenance_fields = { scope: account_scope, market, observed_at_ms: z.int().nonnegative().transform(value => timestamp_ms.parse(value)), text: z.string() };
const envelope = z.discriminatedUnion("source", [
  z.strictObject({ ...provenance_fields, source: z.literal("rest_fills"), aggregate_by_time: z.literal(false) }),
  z.strictObject({ ...provenance_fields, source: z.literal("ws_fills"), aggregate_by_time: z.literal(false) }),
  z.strictObject({ ...provenance_fields, source: z.literal("rest_order_status"), lookup: order_lookup }),
  z.strictObject({ ...provenance_fields, source: z.literal("ws_order_updates") }),
]);
export type ObservationEnvelope = z.input<typeof envelope>;

type FactIdentity = Readonly<{ account_id: AccountScope["account_id"]; exchange_namespace: typeof exchange_namespace;
  exchange_order_id: string }>;
export type FillFact = Readonly<FactIdentity & {
  exchange_fill_id: string; price: z.output<typeof positive_decimal>; quantity: z.output<typeof positive_decimal>;
  fee: z.output<typeof canonical_decimal>; fee_asset: string; executed_at: z.output<typeof wire_time>;
  market: string; side: z.output<typeof side>; native_hash: string;
}>;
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
      trigger_price: z.output<typeof nonnegative_decimal>; reduce_only: boolean; position_tpsl: boolean; children: readonly unknown[] }> } |
  { source: "ws_order_updates" }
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
  } else if (status === "canceled" || status.endsWith("Canceled") || status === "scheduledCancel") {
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

export function parse_exchange_observation(expected_scope: AccountScope, input: ObservationEnvelope): Observation {
  const parsed = envelope.parse(input);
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
        position_tpsl: order.isPositionTpsl, children: order.children };
      return { ...metadata, kind: "orders", source, orders: [{ source, lookup, details,
        fact: parse_order_fact(scope, result.order, observed_at_ms) }] };
    }
    case "ws_order_updates": {
      const orders = ws_orders.parse(raw).data.filter(row => row.order.coin === requested_market)
        .map(row => ({ source, fact: parse_order_fact(scope, ws_order.parse(row), observed_at_ms) }));
      return { ...metadata, kind: "orders", source, orders };
    }
  }
}
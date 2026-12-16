import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { native_order_status, type OrderObservation } from "../adapters/exchanges/hyperliquid/observations.js";
import { Finance } from "../adapters/exchanges/wire.js";
import type { TestnetAttemptScope, TestnetOrderIdentity } from "./hl-testnet-records.js";

const exchange_time = z.int().nonnegative();
const order_snapshot = z.object({ oid: z.string(), cloid: z.string(), created_at: exchange_time, exchange_updated_at: exchange_time,
  native_status: native_order_status, status: z.string(), quantity: z.string().nullable(), shape: z.enum(["limit", "original", "activated"]),
  order_type: z.string().nullable(), auxiliary: z.literal(0).or(z.literal(1)), pending_type: z.literal(0).or(z.literal(1)),
  observation_ref: z.uuid().optional() });
export type OrderSnapshot = z.output<typeof order_snapshot>;
export type RestOrderStatus = Extract<OrderObservation, { source: "rest_order_status" }>;
type ProtectionOrderDetails = Omit<RestOrderStatus["details"], "protection_order"> & {
  protection_order?: { kind: "original" | "triggered" | "triggered_missing_type" | "unsupported"; order_type?: string | undefined } | undefined;
};
export type TestnetOrderEvidence = { fact: Pick<RestOrderStatus["fact"], "exchange_order_id" | "client_order_id" | "price" | "quantity" | "side"
  | "filled_quantity" | "status" | "native_status"> & { created_at_ms: number; exchange_updated_at: number }; details: ProtectionOrderDetails };
export const testnet_terminal_order = new Set(["filled", "cancelled", "rejected", "expired"]);

export function is_testnet_order_identity({ fact, details }: TestnetOrderEvidence, identity: TestnetOrderIdentity, oid: string) {
  return fact.exchange_order_id === oid && fact.client_order_id === identity.cloid && fact.price === identity.price
    && fact.quantity === identity.quantity && fact.side === identity.side && details.reduce_only === identity.reduce_only
    && !details.position_tpsl;
}

export function get_testnet_protection_order_shape(order: TestnetOrderEvidence, identity: TestnetOrderIdentity, oid: string) {
  const { fact, details } = order;
  if (identity.role === "parent" || !is_testnet_order_identity(order, identity, oid) || details.children.length !== 0) return;
  const shape = details.protection_order;
  const expected_type = identity.role === "take_profit" ? "Take Profit Limit" : "Stop Limit";
  if (shape?.kind === "original" && details.is_trigger && details.trigger_price === identity.trigger_price
    && (shape.order_type === expected_type || shape.order_type === undefined)) return "original";
  if (details.is_trigger || details.trigger_price !== "0") return;
  if (shape?.kind === "triggered" && shape.order_type === expected_type) return "activated";
  if (shape?.kind === "triggered_missing_type" && (fact.native_status === "triggered" || fact.native_status === "filled")) return "untyped";
}

export function compare_testnet_order_statuses(a: Pick<OrderSnapshot, "exchange_updated_at" | "status">,
  b: Pick<OrderSnapshot, "exchange_updated_at" | "status">) {
  const precedence = (status: string) => testnet_terminal_order.has(status) ? 3 : status === "partially_filled" ? 2 : status === "open" ? 1 : 0;
  return a.exchange_updated_at - b.exchange_updated_at || precedence(a.status) - precedence(b.status);
}

export function build_testnet_order_snapshot({ fact, details }: RestOrderStatus, cloid: string): OrderSnapshot {
  const shape = details.protection_order;
  return { oid: fact.exchange_order_id, cloid, created_at: fact.created_at_ms,
    exchange_updated_at: fact.exchange_updated_at, native_status: fact.native_status, status: fact.status,
    quantity: shape?.kind === "triggered_missing_type" ? null : fact.filled_quantity, shape: details.is_trigger ? "original"
      : shape?.kind === "triggered" || shape?.kind === "triggered_missing_type" ? "activated" : "limit",
    order_type: shape?.kind === "original" || shape?.kind === "triggered" ? shape.order_type ?? null : null,
    auxiliary: 0, pending_type: shape?.kind === "triggered_missing_type" ? 1 : 0 };
}

export function list_testnet_order_snapshots_by_oid(db: DatabaseSync, row: TestnetAttemptScope & { sent_at: number }) {
  const by_oid = new Map<string, OrderSnapshot[]>();
  const records = db.prepare(`SELECT r.id observation_ref, r.content_json->>'$.fact.exchange_order_id' oid,
    r.content_json->>'$.fact.client_order_id' cloid,r.content_json->>'$.fact.created_at_ms' created_at,
    r.content_json->>'$.fact.exchange_updated_at' exchange_updated_at,
    CASE WHEN r.source<>'hyperliquid:testnet:protection_type_pending' THEN r.content_json->>'$.fact.filled_quantity' END quantity,
    r.content_json->>'$.fact.native_status' native_status,r.content_json->>'$.fact.status' status,
    r.content_json->>'$.details.protection_order.order_type' order_type,
    CASE WHEN r.content_json->>'$.details.is_trigger'=1 THEN 'original'
      WHEN r.content_json->>'$.details.protection_order.kind' IN ('triggered','triggered_missing_type')
        OR r.content_json->'$.protection_trigger' IS NOT NULL THEN 'activated'
      ELSE 'limit' END shape,
    r.source IN ('hyperliquid:testnet:cancel_preflight_status','hyperliquid:testnet:cancel_target_status',
      'hyperliquid:testnet:protection_type_pending') auxiliary,
    r.source='hyperliquid:testnet:protection_type_pending' pending_type
    FROM context_records r WHERE r.session_id=? AND r.kind='observation' AND r.created_at>=? AND r.account_id=?
      AND r.scope_json->>'binding_ref'=? AND (
        (r.scope_json->>'attempt_ref'=? AND r.source IN ('hyperliquid:testnet:rest_order_status',
          'hyperliquid:testnet:protection_original','hyperliquid:testnet:order_history','hyperliquid:testnet:cancel_preflight_status',
          'hyperliquid:testnet:protection_type_pending'))
        OR (r.source='hyperliquid:testnet:cancel_target_status' AND EXISTS (
          SELECT 1 FROM order_attempts a WHERE a.id=r.scope_json->>'attempt_ref' AND a.account_id=r.account_id
            AND a.session_id=r.session_id AND a.binding_id=r.scope_json->>'binding_ref' AND a.operation_key='cancel'
            AND a.request_json->>'mode'='hyperliquid_testnet' AND a.request_json->>'$.target.protection.attempt_ref'=?
            AND a.request_json->>'$.target.oid'=r.content_json->>'$.fact.exchange_order_id'
            AND a.request_json->>'$.target.identity.cloid'=r.content_json->>'$.fact.client_order_id'
        ))) ORDER BY exchange_updated_at`).all(row.session_ref, row.sent_at, row.account_ref, row.binding_ref, row.attempt_ref, row.attempt_ref);
  for (const record of records) {
    const snapshot = order_snapshot.parse(record);
    const snapshots = by_oid.get(snapshot.oid) ?? [];
    snapshots.push(snapshot);
    by_oid.set(snapshot.oid, snapshots);
  }
  return by_oid;
}

export function is_testnet_protection_type_supplement(pending: OrderSnapshot, typed: OrderSnapshot) {
  return pending.pending_type === 1 && typed.shape === "activated" && typed.order_type !== null
    && typed.oid === pending.oid && typed.cloid === pending.cloid && typed.created_at === pending.created_at
    && typed.exchange_updated_at >= pending.exchange_updated_at && (pending.status !== "filled" || typed.status === "filled");
}

export function has_unresolved_testnet_protection_type(snapshots: readonly OrderSnapshot[]) {
  return snapshots.some(pending => pending.pending_type && !snapshots.some(typed => is_testnet_protection_type_supplement(pending, typed)));
}

export function get_testnet_order_timeline(snapshots: readonly OrderSnapshot[],
  basis?: { cloid: string | null; original_created_at_ms: number | null | undefined; approved_open_at?: number }) {
  let original_created_at = basis?.original_created_at_ms ?? undefined;
  let activated_at: number | undefined;
  let first_activated_status_at = Infinity;
  let last_activated_trigger_at = -Infinity;
  let first_activated_open_at = Infinity;
  let first_original_trigger_at = Infinity;
  let last_original_trigger_at = -Infinity;
  let last_original_open_at = -Infinity;
  let last_unconverted_open_at = basis?.approved_open_at ?? -Infinity;
  let incompatible_original = false;
  let terminal: OrderSnapshot | undefined;
  let pending_terminal: OrderSnapshot | undefined;
  let last_nonterminal_at = -Infinity;
  for (const snapshot of snapshots) {
    const { shape, created_at, exchange_updated_at, status, native_status, quantity } = snapshot;
    if (basis && snapshot.cloid !== basis.cloid) return;
    if (testnet_terminal_order.has(status)) {
      const prior = snapshot.pending_type ? pending_terminal : terminal;
      if (prior && (prior.exchange_updated_at !== exchange_updated_at || prior.native_status !== native_status)) return;
      if (snapshot.pending_type) pending_terminal = snapshot;
      else terminal = snapshot;
    } else {
      last_nonterminal_at = Math.max(last_nonterminal_at, exchange_updated_at);
    }
    if (shape === "activated") {
      activated_at ??= created_at;
      if (activated_at !== created_at) return;
      first_activated_status_at = Math.min(first_activated_status_at, exchange_updated_at);
      if (!snapshot.pending_type && native_status === "triggered") {
        last_activated_trigger_at = Math.max(last_activated_trigger_at, exchange_updated_at);
      }
      if (native_status === "open") first_activated_open_at = Math.min(first_activated_open_at, exchange_updated_at);
      continue;
    }
    original_created_at ??= created_at;
    if (original_created_at !== created_at) return;
    if (native_status === "open") last_unconverted_open_at = Math.max(last_unconverted_open_at, exchange_updated_at);
    if (shape === "original" && native_status === "triggered") {
      first_original_trigger_at = Math.min(first_original_trigger_at, exchange_updated_at);
      last_original_trigger_at = Math.max(last_original_trigger_at, exchange_updated_at);
    } else if (shape === "original" && native_status === "open" && quantity === "0") {
      last_original_open_at = Math.max(last_original_open_at, exchange_updated_at);
    } else {
      incompatible_original = true;
    }
  }
  if (pending_terminal && terminal && !is_testnet_protection_type_supplement(pending_terminal, terminal)) return;
  // Even after type supplementation, the earlier snapshot still bounds the chronology.
  const terminal_at = pending_terminal?.exchange_updated_at ?? terminal?.exchange_updated_at;
  if (last_nonterminal_at > (terminal_at ?? Infinity) || last_activated_trigger_at > first_activated_open_at
    || (activated_at !== undefined && (incompatible_original || (original_created_at ?? 0) > activated_at
      || last_original_open_at > activated_at || last_original_trigger_at > first_activated_status_at))) return;
  const first_trigger_at = Math.min(activated_at ?? Infinity, first_original_trigger_at);
  // The sealed approval attests that the target was still open at this exchange time.
  if (basis?.approved_open_at !== undefined && Math.min(first_trigger_at, terminal_at ?? Infinity) < last_unconverted_open_at) return;
  return { terminal: terminal ?? pending_terminal, terminal_at, first_trigger_at,
    terminal_status: (terminal ?? pending_terminal)?.status,
    first_fill_at: Math.max(original_created_at ?? 0, activated_at ?? 0, last_original_trigger_at) };
}

export function has_testnet_fill_conflict(timeline: Pick<NonNullable<ReturnType<typeof get_testnet_order_timeline>>,
  "first_trigger_at" | "first_fill_at" | "terminal_at" | "terminal_status">,
  bounds: ReturnType<typeof get_testnet_fill_history_bounds>, parent_created_at = 0) {
  return timeline.first_trigger_at < parent_created_at || bounds.first_positive_snapshot_at < parent_created_at
    || bounds.first_execution_at < Math.max(timeline.first_fill_at, parent_created_at)
    || bounds.last_execution_at > (timeline.terminal_at ?? Infinity)
    || (timeline.terminal_status === "rejected" && bounds.quantity_lower_bound.gt(0));
}

export type SnapshotCumulativeConflict = { kind: "snapshot_cumulative"; exchange_order_id: string; exchange_updated_at: number;
  snapshot_quantity: string; quantity_before_snapshot: string };
const execution_quantity = z.object({ executed_at: exchange_time, quantity: z.string() });
type ExecutionQuantity = z.output<typeof execution_quantity>;

export function get_testnet_saved_fill_bounds(db: DatabaseSync, order_ref: string, oid: string,
  snapshots: readonly OrderSnapshot[], persisted_quantity: string | null) {
  const fills = db.prepare("SELECT quantity,executed_at FROM fills WHERE order_id=? ORDER BY executed_at").all(order_ref)
    .map(fill => execution_quantity.parse(fill));
  const total = fills.reduce((sum, fill) => sum.plus(fill.quantity), new Finance(0));
  return get_testnet_fill_history_bounds(oid, snapshots, fills, total, persisted_quantity);
}

export function get_testnet_fill_history_bounds(oid: string, snapshots: readonly OrderSnapshot[], fills: readonly ExecutionQuantity[],
  execution_quantity: InstanceType<typeof Finance>, persisted_quantity: string | null) {
  let first_gap_at: number | undefined;
  let first_positive_snapshot_at = Infinity;
  let snapshot_conflict: SnapshotCumulativeConflict | undefined;
  let previous_snapshot_at: number | undefined;
  let through_snapshot = new Finance(0);
  let before_snapshot = through_snapshot;
  let lower_bound = through_snapshot;
  let index = 0;
  let fill = fills[index];
  for (const { exchange_updated_at, quantity } of [...snapshots].sort((a, b) => a.exchange_updated_at - b.exchange_updated_at)) {
    if (quantity === null) continue;
    if (exchange_updated_at !== previous_snapshot_at) {
      while (fill && fill.executed_at < exchange_updated_at) {
        through_snapshot = through_snapshot.plus(fill.quantity);
        lower_bound = lower_bound.plus(fill.quantity);
        fill = fills[++index];
      }
      before_snapshot = lower_bound;
      while (fill && fill.executed_at === exchange_updated_at) {
        through_snapshot = through_snapshot.plus(fill.quantity);
        lower_bound = lower_bound.plus(fill.quantity);
        fill = fills[++index];
      }
      previous_snapshot_at = exchange_updated_at;
    }
    // A cumulative snapshot can overlap any of the fills in its millisecond.
    const cumulative = new Finance(quantity);
    if (cumulative.gt(0)) first_positive_snapshot_at = Math.min(first_positive_snapshot_at, exchange_updated_at);
    if (!snapshot_conflict && before_snapshot.gt(cumulative)) {
      snapshot_conflict = { kind: "snapshot_cumulative", exchange_order_id: oid, exchange_updated_at,
        snapshot_quantity: quantity, quantity_before_snapshot: before_snapshot.toFixed() };
    }
    lower_bound = Finance.max(lower_bound, cumulative);
    if (through_snapshot.lt(cumulative)) first_gap_at ??= exchange_updated_at;
  }
  const quantity_lower_bound = Finance.max(lower_bound.plus(execution_quantity.minus(through_snapshot)), persisted_quantity ?? "0");
  return { first_gap_at, first_positive_snapshot_at, quantity_lower_bound, snapshot_conflict,
    first_execution_at: fills[0]?.executed_at ?? Infinity, last_execution_at: fills.at(-1)?.executed_at ?? -Infinity };
}

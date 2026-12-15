import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { native_order_status, type OrderObservation } from "../adapters/exchanges/hyperliquid/observations.js";
import { Finance } from "../adapters/exchanges/wire.js";
import type { TestnetAttemptScope } from "./hl-testnet-records.js";

const exchange_time = z.int().nonnegative();
const order_snapshot = z.object({ oid: z.string(), cloid: z.string(), created_at: exchange_time, exchange_updated_at: exchange_time,
  native_status: native_order_status, status: z.string(), quantity: z.string().nullable(), shape: z.enum(["limit", "original", "activated"]),
  order_type: z.string().nullable(), auxiliary: z.literal(0).or(z.literal(1)), pending_type: z.literal(0).or(z.literal(1)),
  observation_ref: z.uuid().optional() });
export type OrderSnapshot = z.output<typeof order_snapshot>;
export type RestOrderStatus = Extract<OrderObservation, { source: "rest_order_status" }>;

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

export type SnapshotCumulativeConflict = { kind: "snapshot_cumulative"; exchange_order_id: string; exchange_updated_at: number;
  snapshot_quantity: string; quantity_before_snapshot: string };
const execution_quantity = z.object({ executed_at: exchange_time, quantity: z.string() });
type ExecutionQuantity = z.output<typeof execution_quantity>;

export function get_testnet_saved_fill_bounds(db: DatabaseSync, order_ref: string, oid: string,
  snapshots: readonly OrderSnapshot[], persisted_quantity: string | null) {
  const fills = db.prepare("SELECT quantity,executed_at FROM fills WHERE order_id=? ORDER BY executed_at").all(order_ref)
    .map(fill => execution_quantity.parse(fill));
  const total = fills.reduce((sum, fill) => sum.plus(fill.quantity), new Finance(0));
  return { ...get_testnet_fill_history_bounds(oid, snapshots, fills, total, persisted_quantity), last_fill_at: fills.at(-1)?.executed_at ?? 0 };
}

export function get_testnet_fill_history_bounds(oid: string, snapshots: readonly OrderSnapshot[], fills: readonly ExecutionQuantity[],
  execution_quantity: InstanceType<typeof Finance>, persisted_quantity: string | null) {
  let first_gap_at: number | undefined;
  let snapshot_conflict: SnapshotCumulativeConflict | undefined;
  let previous_snapshot_at: number | undefined;
  let through_snapshot = new Finance(0);
  let before_snapshot = through_snapshot;
  let lower_bound = through_snapshot;
  let index = 0;
  let fill = fills[index];
  for (const { exchange_updated_at, quantity } of snapshots) {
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
    if (!snapshot_conflict && before_snapshot.gt(cumulative)) {
      snapshot_conflict = { kind: "snapshot_cumulative", exchange_order_id: oid, exchange_updated_at,
        snapshot_quantity: quantity, quantity_before_snapshot: before_snapshot.toFixed() };
    }
    lower_bound = Finance.max(lower_bound, cumulative);
    if (through_snapshot.lt(cumulative)) first_gap_at ??= exchange_updated_at;
  }
  const quantity_lower_bound = Finance.max(lower_bound.plus(execution_quantity.minus(through_snapshot)), persisted_quantity ?? "0");
  return { first_gap_at, quantity_lower_bound, snapshot_conflict };
}

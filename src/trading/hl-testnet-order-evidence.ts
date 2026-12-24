import type { DatabaseSync } from "node:sqlite";
import { is_same_fill } from "../adapters/exchanges/hyperliquid/reconciliation.js";
import { decimal } from "../contracts/facts.js";
import { z } from "zod";
import { fill_fact, native_order_status, type FillFact, type OrderObservation } from "../adapters/exchanges/hyperliquid/observations.js";
import { Finance } from "../adapters/exchanges/wire.js";
import { get_hl_job, get_hl_mode, get_hl_network } from "../contracts/hl-testnet.js";
import { get_hl_account_network, testnet_fill_evidence_version, type TestnetAttemptScope, type TestnetOrderIdentity } from "./hl-testnet-records.js";

const exchange_time = z.int().nonnegative();
const order_snapshot = z.object({ oid: z.string(), cloid: z.string(), created_at: exchange_time, exchange_updated_at: exchange_time,
  native_status: native_order_status, status: z.string(), quantity: z.string().nullable(), shape: z.enum(["limit", "original", "activated"]),
  order_type: z.string().nullable(), auxiliary: z.literal(0).or(z.literal(1)), pending_type: z.literal(0).or(z.literal(1)),
  oid_preflight: z.literal(0).or(z.literal(1)).optional(), observation_ref: z.uuid().optional() });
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
  const network = get_hl_account_network(db, row.account_ref);
  const prefix = `hyperliquid:${get_hl_network(network)}:`;
  const records = db.prepare(`SELECT r.id observation_ref, r.content_json->>'$.fact.exchange_order_id' oid,
    r.content_json->>'$.fact.client_order_id' cloid,r.content_json->>'$.fact.created_at_ms' created_at,
    r.content_json->>'$.fact.exchange_updated_at' exchange_updated_at,
    CASE WHEN r.source<>$pending_type THEN r.content_json->>'$.fact.filled_quantity' END quantity,
    r.content_json->>'$.fact.native_status' native_status,r.content_json->>'$.fact.status' status,
    r.content_json->>'$.details.protection_order.order_type' order_type,
    CASE WHEN r.content_json->>'$.details.is_trigger'=1 THEN 'original'
      WHEN r.content_json->>'$.details.protection_order.kind' IN ('triggered','triggered_missing_type')
        OR r.content_json->'$.protection_trigger' IS NOT NULL THEN 'activated'
      ELSE 'limit' END shape,
    r.source IN ($preflight,$cancel_target,$pending_type) auxiliary,
    r.source=$pending_type pending_type,
    CASE WHEN r.source=$preflight AND r.content_json->>'$.lookup.kind'='oid'
      AND r.content_json->>'$.lookup.value'=r.content_json->>'$.fact.exchange_order_id' THEN 1 ELSE 0 END oid_preflight
    FROM context_records r WHERE r.session_id=? AND r.kind='observation' AND r.created_at>=? AND r.account_id=?
      AND r.scope_json->>'binding_ref'=? AND (
        (r.scope_json->>'attempt_ref'=$attempt_ref AND r.source IN (?,?,?,$preflight,$pending_type))
        OR (r.source=$cancel_target AND EXISTS (
          SELECT 1 FROM order_attempts a WHERE a.id=r.scope_json->>'attempt_ref' AND a.account_id=r.account_id
            AND a.session_id=r.session_id AND a.binding_id=r.scope_json->>'binding_ref' AND a.operation_key='cancel'
            AND a.request_json->>'mode'=? AND a.request_json->>'$.target.protection.attempt_ref'=$attempt_ref
            AND a.request_json->>'$.target.oid'=r.content_json->>'$.fact.exchange_order_id'
            AND a.request_json->>'$.target.identity.cloid'=r.content_json->>'$.fact.client_order_id'
        ))) ORDER BY exchange_updated_at`).all({ $attempt_ref: row.attempt_ref, $preflight: `${prefix}cancel_preflight_status`,
    $cancel_target: `${prefix}cancel_target_status`, $pending_type: `${prefix}protection_type_pending` },
    row.session_ref, row.sent_at, row.account_ref, row.binding_ref,
    `${prefix}rest_order_status`, `${prefix}protection_original`, `${prefix}order_history`, get_hl_mode(network));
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
  basis?: { cloid: string | null; original_created_at_ms: number | null | undefined; approved_open_at?: number;
    approved_activation?: { created_at: number; open_at: number } }) {
  let original_created_at = basis?.original_created_at_ms ?? undefined;
  let activated_at = basis?.approved_activation?.created_at;
  let first_activated_status_at = basis?.approved_activation?.open_at ?? Infinity;
  let last_activated_trigger_at = -Infinity;
  let first_activated_open_at = basis?.approved_activation?.open_at ?? Infinity;
  let first_original_trigger_at = Infinity;
  let last_original_trigger_at = -Infinity;
  let last_original_open_at = -Infinity;
  let last_preflight_original_open_at = -Infinity;
  let last_unconverted_open_at = basis?.approved_open_at ?? -Infinity;
  let incompatible_original = false;
  let terminal: OrderSnapshot | undefined;
  let pending_terminal: OrderSnapshot | undefined;
  let last_nonterminal_at = basis?.approved_activation?.open_at ?? -Infinity;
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
      if (snapshot.oid_preflight) last_preflight_original_open_at = Math.max(last_preflight_original_open_at, exchange_updated_at);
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
  // A verified OID preflight can establish a later native open even before dispatch.
  if (first_original_trigger_at < last_preflight_original_open_at
    || (basis?.approved_open_at !== undefined && Math.min(first_trigger_at, terminal_at ?? Infinity) < last_unconverted_open_at)) return;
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
export const max_fill_range_ms = 24 * 60 * 60 * 1000;
export const max_pending_fills = 2000;
export const history_cursor = z.object({ start_ms: exchange_time, end_ms: exchange_time, through_ms: exchange_time })
  .refine(({ start_ms, end_ms, through_ms }) => start_ms <= end_ms && end_ms <= through_ms && end_ms - start_ms < max_fill_range_ms);
const fill_evidence = z.object({ fact: fill_fact, observed_at_ms: exchange_time });
export type FillEvidence = z.output<typeof fill_evidence>;
export const reconciliation_progress = z.object({ history: history_cursor.optional(),
  reason: z.enum(["conflict", "unknown", "missing_fill_page", "saturated_fill_millisecond", "unretained_fill_evidence"]).optional(),
  order_evidence_conflict: z.literal(true).optional(), saturated_millisecond: z.boolean().optional(), first_saturated_ms: exchange_time.optional(),
  pending_ioc_type: z.literal(true).optional(),
  fills_covered_through: exchange_time.optional(),
  pending_fills: z.array(fill_evidence).max(max_pending_fills).optional(),
  outside_fill_ids: z.array(fill_fact.unwrap().shape.exchange_fill_id).max(max_pending_fills).optional(),
  fill_evidence_truncated: z.boolean().optional(), evidence_version: z.literal(testnet_fill_evidence_version).optional(),
  legacy_fill_evidence_gap: z.boolean().optional() });

type SentPlacement = TestnetAttemptScope & { sent_at: number };

export function list_testnet_placement_oid_claims(db: DatabaseSync, attempt_ref: string, receipt_record_id: string | null,
  orders: readonly TestnetOrderIdentity[]) {
  const claims: { oid: string; cloid: string | undefined }[] = [];
  for (const identity of orders) {
    // An array slot in a group is insufficient to bind an OID to a particular CLOID.
    const reports = db.prepare(`SELECT report.value->>'exchange_order_id' oid FROM order_attempts a
      JOIN accounts ac ON ac.id=a.account_id AND ac.exchange='hyperliquid' AND ac.network IN ('MAINNET','TESTNET')
      JOIN context_records r ON r.id=? AND r.account_id=a.account_id
        AND r.source='hyperliquid:'||lower(ac.network)||':submission', json_each(r.content_json,'$.orders') report
      WHERE a.id=? AND report.value->>'exchange_order_id' IS NOT NULL
        AND (report.value->>'echoed_cloid'=? OR (?=1 AND report.value->>'echoed_cloid' IS NULL
          AND report.value->>'role'=? AND report.value->>'cloid'=?))`)
      .all(receipt_record_id, attempt_ref, identity.cloid, Number(orders.length === 1), identity.role, identity.cloid);
    for (const report of reports) claims.push({ cloid: identity.cloid, oid: z.string().parse(report.oid) });
  }
  // Check saved facts even when every current status query timed out or the receipt arrived late.
  const saved = db.prepare(`SELECT exchange_order_id oid,native_relationship_json->>'cloid' cloid,
    native_relationship_json->>'role' role FROM orders WHERE attempt_id=?`).all(attempt_ref);
  for (const order of saved) {
    const identity = orders.find(identity => identity.cloid === order.cloid && identity.role === order.role);
    claims.push({ cloid: identity?.cloid, oid: z.string().parse(order.oid) });
  }
  return claims;
}

export function has_testnet_protection_conflict(db: DatabaseSync,
  { account_ref, session_ref, binding_ref, attempt_ref }: TestnetAttemptScope) {
  const network = get_hl_account_network(db, account_ref);
  return db.prepare(`SELECT 1 FROM context_records WHERE kind='observation' AND source=?
    AND account_id=? AND session_id=? AND scope_json->>'binding_ref'=? AND scope_json->>'attempt_ref'=?
    AND content_json->>'reason'='conflict'
    UNION ALL
    SELECT 1 FROM order_attempts a JOIN jobs j ON j.attempt_id=a.id
    WHERE a.account_id=? AND a.session_id=? AND a.binding_id=? AND a.request_json->>'mode'=?
      AND j.kind='reconcile_order' AND j.dedupe_key='reconcile_order:'||a.id AND j.payload_json=? AND j.error_json->>'reason'='conflict'
      AND ((a.operation_key='place' AND a.id=?) OR (a.operation_key='cancel' AND j.error_json->>'order_evidence_conflict'=1
        AND a.request_json->>'$.target.protection.attempt_ref'=?)) LIMIT 1`)
    .get(`hyperliquid:${get_hl_network(network)}:manual_review`, account_ref, session_ref, binding_ref, attempt_ref,
      account_ref, session_ref, binding_ref, get_hl_mode(network), get_hl_job(network), attempt_ref, attempt_ref) !== undefined;
}

export function list_testnet_deferred_child_fills(db: DatabaseSync, row: SentPlacement) {
  const records = db.prepare(`SELECT content_json->'$.fills' fills FROM context_records WHERE session_id=? AND kind='observation'
    AND created_at>=? AND account_id=? AND scope_json->>'attempt_ref'=? AND scope_json->>'binding_ref'=?
    AND source=?`).all(row.session_ref, row.sent_at, row.account_ref, row.attempt_ref, row.binding_ref,
      `hyperliquid:${get_hl_network(get_hl_account_network(db, row.account_ref))}:deferred_child_fills`);
  return records.flatMap(record => fill_evidence.array().parse(JSON.parse(z.string().parse(record.fills))));
}

export function list_testnet_scoped_fill_evidence({ account_ref, sent_at }: SentPlacement, market: string,
  fills_since: number, evidence: readonly FillEvidence[]) {
  const distinct = new Map<string, FillEvidence>();
  for (const entry of evidence) {
    const { fact, observed_at_ms } = entry;
    if (fact.account_id !== account_ref || fact.market !== market || fact.exchange_namespace !== "perp"
      || observed_at_ms < sent_at || fact.executed_at < fills_since || fact.executed_at > observed_at_ms) continue;
    const key = JSON.stringify(fact);
    if (!distinct.has(key)) distinct.set(key, entry);
  }
  return [...distinct.values()];
}

export function get_testnet_placement_fill_evidence(db: DatabaseSync, placement: SentPlacement, market: string) {
  const network = get_hl_account_network(db, placement.account_ref);
  const job = db.prepare(`SELECT j.error_json FROM jobs j JOIN order_attempts a ON a.id=j.attempt_id
    WHERE a.id=? AND a.account_id=? AND a.session_id=? AND a.binding_id=? AND a.operation_key='place' AND a.sent_at=?
      AND a.request_json->>'mode'=? AND a.request_json->>'market'=?
      AND j.kind='reconcile_order' AND j.dedupe_key='reconcile_order:'||a.id AND j.payload_json=?`)
    .get(placement.attempt_ref, placement.account_ref, placement.session_ref, placement.binding_ref, placement.sent_at,
      get_hl_mode(network), market, get_hl_job(network));
  if (!job) return { pending: [], covered_through: undefined };
  const progress = reconciliation_progress.parse(JSON.parse(z.string().parse(job.error_json ?? "{}")));
  const pending = list_testnet_scoped_fill_evidence(placement, market, Math.max(0, placement.sent_at - 2000),
    [...progress.pending_fills ?? [], ...list_testnet_deferred_child_fills(db, placement)]);
  return { pending, covered_through: progress.fills_covered_through };
}

export function list_testnet_placement_fill_candidates(db: DatabaseSync, placement: SentPlacement, market: string) {
  return get_testnet_placement_fill_evidence(db, placement, market).pending;
}

export const testnet_execution = z.object({ exchange_fill_id: z.string(), price: z.string(), quantity: z.string(), executed_at: exchange_time });
export type TestnetExecution = z.output<typeof testnet_execution>;

export function get_testnet_execution_quantity(fills: readonly Pick<TestnetExecution, "quantity">[]) {
  return fills.reduce((quantity, fill) => quantity.plus(fill.quantity), new Finance(0));
}

type FillTarget = { order_ref?: string | undefined; oid: string; identity: TestnetOrderIdentity };

const replay_execution = testnet_execution.extend({ quantity: decimal });
type ReplayFillTarget = { order_ref: string | undefined; oid: string; side: FillFact["side"];
  get_saved_fill(fact: FillFact): FillFact | undefined | null };

export function get_hyperliquid_order_executions<T extends FillEvidence>(db: DatabaseSync, account_ref: string,
  target: FillTarget | ReplayFillTarget, evidence: readonly T[]) {
  const { order_ref, oid } = target;
  const live = "identity" in target;
  const by_id = new Map<string, FillFact>();
  const new_fills: T[] = [];
  for (const entry of evidence) {
    const { fact } = entry;
    const prior = by_id.get(fact.exchange_fill_id);
    if (prior && (live ? JSON.stringify(prior) === JSON.stringify(fact) : is_same_fill(prior, fact))) continue;
    if (prior && (prior.exchange_order_id === oid || fact.exchange_order_id === oid)) return;
    by_id.set(fact.exchange_fill_id, fact);
    if (fact.exchange_order_id !== oid) continue;
    if (fact.side !== (live ? target.identity.side : target.side)) return;
    if (!live) {
      const saved = target.get_saved_fill(fact);
      if (saved === undefined) new_fills.push(entry);
      else if (!saved || !is_same_fill(saved, fact)) return;
      continue;
    }
    const existing = db.prepare(`SELECT f.order_id,r.content_json FROM fills f JOIN context_records r ON r.id=f.observation_id
      WHERE f.account_id=? AND f.exchange_namespace='perp' AND f.exchange_fill_id=?`).get(account_ref, fact.exchange_fill_id);
    if (!existing) new_fills.push(entry);
    else if (existing.order_id !== order_ref || existing.content_json !== JSON.stringify(fact)) return;
  }
  const columns = "SELECT exchange_fill_id,price,quantity,executed_at FROM fills";
  const saved = order_ref === undefined ? [] : live
    ? db.prepare(`${columns} WHERE account_id=? AND exchange_namespace='perp' AND order_id=?`).all(account_ref, order_ref).map(fill => testnet_execution.parse(fill))
    : db.prepare(`${columns} WHERE order_id=?`).all(order_ref).map(fill => replay_execution.parse(fill));
  const executions = [...saved, ...new_fills.map(({ fact }) => fact)].sort((a, b) => a.executed_at - b.executed_at);
  if (live) for (const { exchange_fill_id, price } of executions) {
    const candidate = by_id.get(exchange_fill_id);
    const fill_price = new Finance(price);
    if ((candidate && candidate.exchange_order_id !== oid)
      || (target.identity.side === "buy" ? fill_price.gt(target.identity.price) : fill_price.lt(target.identity.price))) return;
  }
  return { executions, new_fills, total: get_testnet_execution_quantity(executions) };
}

export function get_testnet_saved_fill_bounds(db: DatabaseSync, account_ref: string, target: FillTarget,
  snapshots: readonly OrderSnapshot[], persisted_quantity: string | null, pending: readonly FillEvidence[]) {
  const checked = get_hyperliquid_order_executions(db, account_ref, target, pending);
  if (checked) return { ...checked, ...get_testnet_fill_history_bounds(target.oid, snapshots, checked.executions, checked.total, persisted_quantity) };
}

export function get_testnet_fill_history_bounds(oid: string, snapshots: readonly OrderSnapshot[],
  fills: readonly Pick<TestnetExecution, "quantity" | "executed_at">[],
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

type CheckedFillBounds = NonNullable<ReturnType<typeof get_testnet_saved_fill_bounds>>;

export function get_testnet_protection_quantity_issue(submitted_quantity: string,
  terminal: { at: number; quantity: string | null } | undefined, parent: CheckedFillBounds | undefined,
  children: readonly { identity: TestnetOrderIdentity; oid: string | undefined;
    snapshots: readonly OrderSnapshot[]; checked: CheckedFillBounds | undefined }[],
  covered_through: number | undefined) {
  const limit = Finance.min(submitted_quantity, terminal?.quantity ?? submitted_quantity);
  if (parent?.quantity_lower_bound.gt(limit)) {
    return { kind: "conflict" as const, role: "parent" as const,
      quantities: { parent_limit: limit.toFixed(), parent_quantity: parent.quantity_lower_bound.toFixed() } };
  }
  const child_quantity = children.reduce((total, { checked }) => total.plus(checked?.quantity_lower_bound ?? "0"), new Finance(0));
  if (child_quantity.gt(limit)) {
    return { kind: "conflict" as const, role: "parent" as const,
      quantities: { parent_limit: limit.toFixed(), child_quantity: child_quantity.toFixed() } };
  }
  for (const { identity, checked } of children) {
    if (checked?.quantity_lower_bound.gt(identity.quantity)) {
      return { kind: "conflict" as const, role: identity.role,
        quantities: { child_limit: identity.quantity, child_quantity: checked.quantity_lower_bound.toFixed() } };
    }
  }
  if (terminal?.quantity !== null || !parent || child_quantity.lte(parent.total)) return;

  // A terminal snapshot without a cumulative quantity needs contiguous fill history to establish the parent's final total.
  if (covered_through !== undefined && covered_through >= terminal.at && parent.last_execution_at <= terminal.at
    && !parent.snapshot_conflict && parent.first_gap_at === undefined && parent.total.eq(parent.quantity_lower_bound)) {
    let covered_child_quantity = new Finance(0);
    for (const { checked, oid, snapshots } of children) {
      if (!checked || oid === undefined) continue;
      const fills = checked.executions.filter(fill => fill.executed_at <= covered_through);
      const covered_snapshots = snapshots.filter(snapshot => snapshot.exchange_updated_at <= covered_through);
      const bounds = get_testnet_fill_history_bounds(oid, covered_snapshots, fills, get_testnet_execution_quantity(fills), null);
      covered_child_quantity = covered_child_quantity.plus(bounds.quantity_lower_bound);
    }
    if (covered_child_quantity.gt(parent.total)) {
      return { kind: "conflict" as const, role: "parent" as const,
        quantities: { parent_limit: parent.total.toFixed(), child_quantity: covered_child_quantity.toFixed() } };
    }
  }
  return { kind: "pending" as const };
}

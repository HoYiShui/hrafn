import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { isDeepStrictEqual } from "node:util";
import { native_order_status, observation_envelope, parse_exchange_observation, parse_testnet_fill_page,
  type FillFact, type Observation } from "../adapters/exchanges/hyperliquid/observations.js";
import { get_mainnet_account_binding, list_mainnet_fill_candidates, mainnet_access, mainnet_account_event, mainnet_subscription,
  record_mainnet_account_event, record_mainnet_stream_evidence, wake_mainnet_reconciliation_if_current,
  type MainnetFillCandidate, type MainnetOrderUpdate } from "./hyperliquid-account-events.js";
import { Finance } from "../adapters/exchanges/wire.js";
import { get_hl_job, get_hl_network, testnet_read_access, type TestnetReadAccess } from "../contracts/hl-testnet.js";
import { define_operation } from "../store/db-operation.js";
import { get_testnet_read_revision } from "./hl-testnet-grant.js";
import { enqueue_testnet_notice_if_current, record_testnet_manual_review_if_new, type TestnetNoticeDelivery } from "./hl-testnet-notices.js";
import { build_testnet_order_snapshot, compare_testnet_order_statuses, get_testnet_execution_quantity, get_testnet_fill_history_bounds,
  get_testnet_order_executions, get_testnet_order_timeline, get_testnet_protection_order_shape, get_testnet_protection_quantity_issue, get_testnet_saved_fill_bounds,
  has_testnet_fill_conflict, has_testnet_protection_conflict, has_unresolved_testnet_protection_type, history_cursor, is_testnet_order_identity,
  list_testnet_deferred_child_fills, list_testnet_order_snapshots_by_oid, list_testnet_placement_fill_candidates,
  list_testnet_placement_oid_claims, list_testnet_scoped_fill_evidence,
  max_fill_range_ms, max_pending_fills, reconciliation_progress, testnet_execution, testnet_terminal_order as terminal_order,
  type FillEvidence, type OrderSnapshot, type RestOrderStatus, type SnapshotCumulativeConflict, type TestnetExecution } from "./hl-testnet-order-evidence.js";
import { get_protected_cancel_parent_created_at, get_protected_cancel_timeline, get_testnet_sent_cancel_open_at,
  has_testnet_protected_cancel_receipt, is_activated_cancel_order, is_protected_cancel_order } from "./hl-testnet-protected-cancel.js";
import { get_hl_account_network, record_testnet_evidence, require_testnet_update, testnet_fill_evidence_version, testnet_request, type TestnetAttemptScope,
  type TestnetOrderIdentity, type TestnetRequest } from "./hl-testnet-records.js";
import { settle_testnet_cancels_if_saved_blocker } from "./order-proposals.js";

const row_schema = z.object({ attempt_ref: z.uuid(), account_ref: z.uuid(), session_ref: z.uuid(), binding_ref: z.uuid(),
  item_ref: z.uuid(), job_ref: z.uuid(), request_json: z.string(), sent_at: z.int(), revision: z.int(), attempts: z.int(),
  status: z.enum(["running", "response_lost", "succeeded", "failed"]), receipt_record_id: z.uuid().nullable(),
  history_json: z.string().nullable(), manual_review_requested_at: z.int().nullable() });
type Row = z.infer<typeof row_schema>;
const history_time = z.int().nonnegative();
type HistoryCursor = z.infer<typeof history_cursor>;
type HistoryCoverage = { through: number; complete: boolean; has_prior_gap: boolean };

function build_testnet_history_range(start_ms: number, through_ms: number): HistoryCursor {
  return { start_ms, end_ms: Math.min(through_ms, start_ms + max_fill_range_ms - 1), through_ms };
}

const select_job = `SELECT a.id attempt_ref,a.account_id account_ref,a.session_id session_ref,a.binding_id binding_ref,
  a.item_id item_ref,j.id job_ref,a.request_json,a.sent_at,a.revision,j.attempts,a.status,a.receipt_record_id,
  j.error_json->>'$.history' history_json,a.manual_review_requested_at
  FROM jobs j JOIN order_attempts a ON a.id=j.attempt_id JOIN accounts ac ON ac.id=a.account_id
  WHERE j.kind='reconcile_order' AND j.payload_json=? AND j.status='queued' AND j.dedupe_key='reconcile_order:'||a.id
    AND a.status<>'prepared' AND a.sent_at IS NOT NULL AND a.request_json->>'mode'=j.payload_json->>'mode'
    AND ac.id=? AND ac.exchange='hyperliquid' AND ac.network=? AND ac.external_account_id=?`;

function get_testnet_reconciliation(db: DatabaseSync, access: TestnetReadAccess, attempt_ref?: string, through_ms?: number,
  binding_ref?: string) {
  const { account_ref, account_address, network = "TESTNET", read_revision } = access;
  if (binding_ref === undefined && get_testnet_read_revision(db, account_ref, account_address, network) !== read_revision) return;
  const now = Date.now();
  const raw = db.prepare(`${select_job} AND a.request_json->>'$.scope.network'=?
    AND (? IS NULL OR a.id=?) AND (j.available_at<=? OR a.binding_id=?) ORDER BY j.available_at,j.rowid LIMIT 1`)
    .get(get_hl_job(network), account_ref, network, account_address, get_hl_network(network), attempt_ref ?? null, attempt_ref ?? null,
      now, binding_ref ?? null);
  if (!raw) return;
  const row = row_schema.parse(raw);
  const request = testnet_request.parse(JSON.parse(row.request_json));
  if (request.scope.account_id !== access.account_ref || request.scope.external_account_id !== access.account_address) return;
  const placement = request.operation_key === "cancel" ? db.prepare(`SELECT a.sent_at,
    r.content_json->>'$.fact.created_at_ms' created_at FROM orders o
    JOIN order_attempts a ON a.id=o.attempt_id JOIN context_records r ON r.id=o.last_observation_id
    WHERE o.id=? AND o.account_id=? AND o.origin_session_id=?`).get(request.target.order_ref, row.account_ref, row.session_ref) : undefined;
  const fills_since = Math.max(0, Math.min(row.sent_at, z.int().parse(placement?.sent_at ?? row.sent_at),
    z.int().parse(placement?.created_at ?? row.sent_at)) - 2000);
  const history = row.history_json === null ? build_testnet_history_range(fills_since, through_ms ?? now)
    : history_cursor.parse(JSON.parse(row.history_json));
  if (history.start_ms < fills_since || history.start_ms > history.end_ms || history.through_ms > now
    || (through_ms !== undefined && history.through_ms !== through_ms)) return;
  return { row, request, history, fills_since };
}

const stored_order = z.object({ id: z.uuid(), attempt_id: z.uuid().nullable(), origin_session_id: z.uuid().nullable(),
  attribution_source: z.string(), revision: z.int(), exchange_order_id: z.string(), status: z.string(), parent_order_id: z.uuid().nullable(),
  filled_quantity: z.string().nullable(), price: z.string().nullable(), quantity: z.string().nullable(), exchange_updated_at: z.int().nullable(),
  role: z.string().nullable(), cloid: z.string().nullable() });
const protection_trigger = z.object({ original_created_at_ms: history_time.nullable() });
const observed_order = stored_order.extend({ quantity: z.string(), exchange_updated_at: z.int(), observed_at: z.int(),
  created_at: z.int(), native_status: native_order_status, snapshot_filled_quantity: z.string().nullable(),
  order_type: z.string().nullable(), observation_source: z.string(),
  protection_trigger: z.string().nullable().transform(value => value === null ? undefined : protection_trigger.parse(JSON.parse(value))) });
const order_columns = `o.id,o.attempt_id,o.origin_session_id,o.attribution_source,o.revision,o.exchange_order_id,o.status,o.parent_order_id,
  o.filled_quantity,o.price,o.quantity,o.exchange_updated_at,o.native_relationship_json->>'role' role,o.native_relationship_json->>'cloid' cloid,
  r.observed_at,r.content_json->>'$.fact.created_at_ms' created_at,r.content_json->>'$.fact.native_status' native_status,
  r.content_json->>'$.fact.filled_quantity' snapshot_filled_quantity,r.content_json->>'$.protection_trigger' protection_trigger,
  r.content_json->>'$.details.protection_order.order_type' order_type,r.source observation_source`;
type ObservedOrder = z.infer<typeof observed_order>;
type TestnetConflictComparison = SnapshotCumulativeConflict | { kind: "rejected_parent_protection";
  parent_exchange_order_id: string; child_exchange_order_id: string; child_snapshot_quantity: string | null }
  | { kind: "fill_id_ownership"; exchange_fill_id: string };
class TestnetEvidenceConflict extends Error {
  constructor(readonly order?: ObservedOrder, readonly comparison?: TestnetConflictComparison) { super(); }
}
class TestnetOrderFactConflict extends TestnetEvidenceConflict {}
class TestnetProtectionQuantityConflict extends TestnetEvidenceConflict {
  constructor(order: ObservedOrder | undefined,
    readonly quantities: Extract<ReturnType<typeof get_testnet_protection_quantity_issue>, { kind: "conflict" }>["quantities"]) { super(order); }
}

function list_testnet_observed_orders(db: DatabaseSync, row: Row, request: TestnetRequest) {
  return db.prepare(`SELECT ${order_columns} FROM orders o JOIN context_records r ON r.id=o.last_observation_id
    WHERE o.account_id=? AND o.origin_session_id=? AND o.attribution_source='submission' AND o.exchange_namespace='perp'
    AND ${request.operation_key === "place" ? "o.attempt_id" : "o.id"}=?`)
    .all(row.account_ref, row.session_ref, request.operation_key === "place" ? row.attempt_ref : request.target.order_ref)
    .map(record => observed_order.parse(record));
}

function list_testnet_order_oid_claims(db: DatabaseSync, row: Row, request: TestnetRequest) {
  if (request.operation_key === "cancel") return [{ oid: request.target.oid, cloid: request.target.identity.cloid }];
  return list_testnet_placement_oid_claims(db, row.attempt_ref, row.receipt_record_id, request.orders);
}

function get_testnet_order_oids_by_cloid(claims: ReturnType<typeof list_testnet_order_oid_claims>,
  order_statuses: ReturnType<typeof list_testnet_order_status_matches>) {
  const cloids_by_oid = new Map<string, string>();
  const oids_by_cloid = new Map<string, string>();
  function assert_oid_owner(cloid: string, oid: string) {
    const owner = cloids_by_oid.get(oid);
    const prior_oid = oids_by_cloid.get(cloid);
    if ((owner !== undefined && owner !== cloid) || (prior_oid !== undefined && prior_oid !== oid)) {
      throw new TestnetEvidenceConflict();
    }
  }
  function record_oid_owner(cloid: string, oid: string) {
    assert_oid_owner(cloid, oid);
    cloids_by_oid.set(oid, cloid);
    oids_by_cloid.set(cloid, oid);
  }
  for (const { cloid, oid } of claims) {
    if (cloid === undefined) throw new TestnetEvidenceConflict();
    record_oid_owner(cloid, oid);
  }
  const pending_ioc_oids: { cloid: string; oid: string }[] = [];
  for (const { identity, matches } of order_statuses) {
    for (const { observation: { fact }, pending_ioc_type } of matches) {
      if (fact.client_order_id !== identity.cloid) throw new TestnetEvidenceConflict();
      if (pending_ioc_type) pending_ioc_oids.push({ cloid: identity.cloid, oid: fact.exchange_order_id });
      else record_oid_owner(identity.cloid, fact.exchange_order_id);
    }
  }
  // An untyped IOC status can contradict a known binding but cannot establish one.
  for (const { cloid, oid } of pending_ioc_oids) assert_oid_owner(cloid, oid);
  return oids_by_cloid;
}

type StatusEvidence = { observation: RestOrderStatus; observed_at_ms: number };

function get_testnet_trigger_bounds(snapshots: readonly OrderSnapshot[], order?: ObservedOrder, approved_open_at?: number) {
  const timeline = get_testnet_order_timeline(snapshots, order && {
    cloid: order.cloid, original_created_at_ms: order.protection_trigger?.original_created_at_ms,
    ...(approved_open_at !== undefined && { approved_open_at }),
  });
  if (!timeline) throw new TestnetEvidenceConflict(order);
  return timeline;
}

function record_testnet_protection_type_if_pending(db: DatabaseSync, row: TestnetAttemptScope, { observation, observed_at_ms }: StatusEvidence,
  snapshots: readonly OrderSnapshot[], candidate: OrderSnapshot, now: number) {
  if (!has_unresolved_testnet_protection_type([...snapshots, candidate]) || snapshots.some(snapshot => snapshot.pending_type
    && snapshot.cloid === candidate.cloid && snapshot.created_at === candidate.created_at
    && snapshot.exchange_updated_at === candidate.exchange_updated_at && snapshot.native_status === candidate.native_status)) return;
  record_testnet_evidence(db, row, "observation", "protection_type_pending", observation, now, observed_at_ms);
}

function get_testnet_order_owner(db: DatabaseSync, row: Row, request: TestnetRequest, identity: TestnetOrderIdentity, oid: string) {
  const is_cancel = request.operation_key === "cancel";
  const by_oid = db.prepare(`SELECT ${order_columns} FROM orders o JOIN context_records r ON r.id=o.last_observation_id
    WHERE o.account_id=? AND o.exchange_namespace='perp' AND o.exchange_order_id=?`).get(row.account_ref, oid);
  const by_identity = is_cancel ? [] : db.prepare(`SELECT id FROM orders
    WHERE attempt_id=? AND (native_relationship_json->>'role'=? OR native_relationship_json->>'cloid'=?)`)
    .all(row.attempt_ref, identity.role, identity.cloid);
  if (by_identity.length > 1
    || (by_identity[0] && by_identity[0].id !== by_oid?.id) || (is_cancel && by_oid?.id !== request.target.order_ref)
    || (by_oid && ((!is_cancel && by_oid.attempt_id !== row.attempt_ref) || by_oid.origin_session_id !== row.session_ref
      || by_oid.attribution_source !== "submission" || by_oid.role !== identity.role || by_oid.cloid !== identity.cloid))) {
    throw new TestnetEvidenceConflict();
  }
  return by_oid ? observed_order.parse(by_oid) : undefined;
}

function record_testnet_order(db: DatabaseSync, row: Row, request: TestnetRequest, identity: TestnetOrderIdentity,
  { observation, observed_at_ms: observed_at }: { observation: RestOrderStatus | MainnetOrderUpdate; observed_at_ms: number },
  now: number, delivery: TestnetNoticeDelivery, snapshots_by_oid: Map<string, OrderSnapshot[]> | undefined) {
  const { fact } = observation;
  const triggered = request.operation_key === "place" && identity.role !== "parent" && observation.source === "rest_order_status"
    && observation.details.protection_order?.kind === "triggered";
  const prior = get_testnet_order_owner(db, row, request, identity, fact.exchange_order_id);
  const prior_trigger = prior?.protection_trigger;
  const activates = triggered && !prior_trigger;
  const quantity_change = prior?.filled_quantity != null && fact.filled_quantity !== null
    ? new Finance(fact.filled_quantity).cmp(prior.filled_quantity) : 0;
  const same_time = prior?.exchange_updated_at === fact.exchange_updated_at;
  if (snapshots_by_oid && observation.source === "rest_order_status") {
    const snapshot = build_testnet_order_snapshot(observation, identity.cloid);
    const saved = snapshots_by_oid.get(snapshot.oid) ?? [];
    const duplicate = saved.some(entry => !entry.auxiliary && entry.shape === snapshot.shape && entry.cloid === snapshot.cloid && entry.created_at === snapshot.created_at
      && entry.exchange_updated_at === snapshot.exchange_updated_at && entry.native_status === snapshot.native_status
      && entry.quantity === snapshot.quantity && (snapshot.order_type === null || entry.order_type === snapshot.order_type));
    if (duplicate) {
      // A cancellable child still needs a read at or after the parent's terminal time.
      if (!prior || identity.role === "parent" || !same_time || prior.native_status !== fact.native_status
        || prior.snapshot_filled_quantity !== fact.filled_quantity || prior.created_at !== fact.created_at_ms) return;
      const cancellable = prior_trigger ? is_activated_cancel_order(observation, identity, snapshot.oid)
        : fact.status === "open" && is_protected_cancel_order(observation, identity, snapshot.oid, prior.created_at);
      if (!cancellable || !db.prepare(`SELECT 1 FROM orders WHERE attempt_id=? AND native_relationship_json->>'role'='parent'
          AND status IN ('filled','cancelled') AND exchange_updated_at>? AND exchange_updated_at<=?`)
          .get(row.attempt_ref, prior.observed_at, observed_at)) return;
    } else {
      const snapshots = [...saved, snapshot].sort((a, b) => a.exchange_updated_at - b.exchange_updated_at);
      get_testnet_trigger_bounds(snapshots, prior);
      snapshots_by_oid.set(snapshot.oid, snapshots);
    }
    const supplements_type = same_time && prior?.order_type === null && snapshot.order_type !== null
      && prior.native_status === snapshot.native_status && prior.created_at === snapshot.created_at
      && prior.snapshot_filled_quantity === snapshot.quantity;
    // Keep historical observations that cannot replace or supplement the current status.
    if (prior && !activates && ((prior_trigger && !triggered) || fact.exchange_updated_at < prior.exchange_updated_at
      || (identity.role !== "parent" && !triggered && prior.native_status === "triggered" && fact.native_status === "open")
      || (same_time && ((terminal_order.has(prior.status) && !supplements_type)
        || (prior_trigger && triggered && compare_testnet_order_statuses(fact, prior) < 0)
        || (fact.native_status === "open" && quantity_change < 0))))) {
      const source = snapshot.shape === "original" ? "protection_original" : "order_history";
      record_testnet_evidence(db, row, "observation", source, observation, now, observed_at);
      return;
    }
  } else if (prior) {
    if (prior.created_at !== fact.created_at_ms
      || (fact.status === "rejected" && prior.filled_quantity !== null && prior.filled_quantity !== "0")
      || (prior.status === "rejected" && fact.filled_quantity !== null && fact.filled_quantity !== "0")) throw new TestnetEvidenceConflict();
    if (fact.exchange_updated_at < prior.exchange_updated_at) {
      if (terminal_order.has(fact.status) || (prior.snapshot_filled_quantity !== null && quantity_change > 0)) {
        throw new TestnetEvidenceConflict();
      }
      return;
    }
    if (terminal_order.has(prior.status) && (!same_time || prior.native_status !== fact.native_status)) {
      if (same_time && !terminal_order.has(fact.status)) return;
      throw new TestnetEvidenceConflict();
    }
    if (quantity_change < 0) {
      if (same_time && !terminal_order.has(fact.status)) return;
      throw new TestnetEvidenceConflict();
    }
    const supplements_ws = prior.observation_source === "hyperliquid:mainnet:ws_order_updates"
      && observation.source === "rest_order_status";
    if (!supplements_ws && same_time && prior.native_status === fact.native_status && prior.status === fact.status
      && (fact.filled_quantity === null || fact.filled_quantity === prior.filled_quantity)) return;
  }

  const trigger = activates ? { original_created_at_ms: prior?.created_at ?? null } : prior_trigger;
  const ref = observation.source === "ws_order_updates"
    ? record_mainnet_stream_evidence(db, row, observation.source, observation, observed_at, now)
    : record_testnet_evidence(db, row, "observation", observation.source, { ...observation, protection_trigger: trigger }, now, observed_at);
  if (prior) require_testnet_update(db.prepare(`UPDATE orders SET status=?,filled_quantity=coalesce(?,filled_quantity),last_observation_id=?,
    exchange_updated_at=?,revision=revision+1 WHERE id=? AND revision=?`)
    .run(fact.status, fact.filled_quantity, ref, fact.exchange_updated_at, prior.id, prior.revision));
  const order_ref = prior?.id ?? randomUUID();
  if (!prior) db.prepare(`INSERT INTO orders (id,account_id,exchange_namespace,exchange_order_id,attempt_id,origin_session_id,attribution_source,
    native_relationship_json,status,price,quantity,filled_quantity,last_observation_id,schema_version,exchange_updated_at,recorded_at)
    VALUES (?,?,'perp',?,?,?,'submission',?,?,?,?,?,?,1,?,?)`).run(order_ref, row.account_ref, fact.exchange_order_id, row.attempt_ref,
    row.session_ref, JSON.stringify({ role: identity.role, cloid: identity.cloid }), fact.status, fact.price,
    fact.quantity, fact.filled_quantity, ref, fact.exchange_updated_at, now);
  const origin = prior ? prior.attempt_id : row.attempt_ref;
  if (!origin) return;
  if (fact.native_status === "marginCanceled") {
    enqueue_testnet_notice_if_current(db, delivery, origin, order_ref, { kind: "account_anomaly", role: identity.role }, now);
  }
}

function get_testnet_protection_fill_support(executions: TestnetExecution[], new_ids: ReadonlySet<string>, parent_fills: readonly TestnetExecution[]) {
  executions.sort((a, b) => a.executed_at - b.executed_at);
  const batches: { start: number; end: number; available: InstanceType<typeof Finance>;
    required: InstanceType<typeof Finance> }[] = [];
  let parent_index = 0;
  let parent_quantity = new Finance(0);
  let saved_quantity = new Finance(0);
  let new_quantity = new Finance(0);
  let start = 0;
  const verified_new_ids = new Set<string>();
  for (const [index, execution] of executions.entries()) {
    if (new_ids.has(execution.exchange_fill_id)) new_quantity = new_quantity.plus(execution.quantity);
    else saved_quantity = saved_quantity.plus(execution.quantity);
    // Both protection legs share one budget. The exchange does not order fills within a millisecond.
    if (executions[index + 1]?.executed_at === execution.executed_at) continue;
    let parent_fill = parent_fills[parent_index];
    while (parent_fill && parent_fill.executed_at <= execution.executed_at) {
      parent_quantity = parent_quantity.plus(parent_fill.quantity);
      parent_fill = parent_fills[++parent_index];
    }
    const available = parent_quantity.minus(saved_quantity);
    if (available.lt(0)) return { verified_new_ids, saved_gap_at: execution.executed_at };
    batches.push({ start, end: index + 1, available, required: new_quantity });
    start = index + 1;
  }
  // The minimum remaining capacity from here onward reserves all later saved fills.
  let remaining = new Finance(Infinity);
  for (const batch of batches.reverse()) {
    remaining = Finance.min(remaining, batch.available);
    // Required includes earlier candidates even when their own batch stays pending.
    if (batch.required.gt(remaining)) continue;
    for (const { exchange_fill_id } of executions.slice(batch.start, batch.end)) {
      if (new_ids.has(exchange_fill_id)) verified_new_ids.add(exchange_fill_id);
    }
  }
  return { verified_new_ids };
}

function get_testnet_fill_evidence(db: DatabaseSync, row: Row, order: ObservedOrder, identity: TestnetOrderIdentity,
  evidence: readonly FillEvidence[], snapshots: readonly OrderSnapshot[],
  timeline: ReturnType<typeof get_testnet_trigger_bounds>, parent_created_at?: number) {
  const checked = get_testnet_order_executions(db, row.account_ref, { order_ref: order.id, oid: order.exchange_order_id, identity }, evidence);
  if (!checked) throw new TestnetEvidenceConflict(order);
  const { executions, total } = checked;
  // Independent reads can see executions in the same millisecond or after the status timestamp.
  const before_snapshot = get_testnet_execution_quantity(executions.filter(fill => fill.executed_at < order.exchange_updated_at));
  if (order.snapshot_filled_quantity !== null && before_snapshot.gt(order.snapshot_filled_quantity)) {
    throw new TestnetEvidenceConflict(order, { kind: "snapshot_cumulative", exchange_order_id: order.exchange_order_id,
      exchange_updated_at: order.exchange_updated_at, snapshot_quantity: order.snapshot_filled_quantity,
      quantity_before_snapshot: before_snapshot.toFixed() });
  }
  if (total.gt(order.quantity)) throw new TestnetEvidenceConflict(order);
  const bounds = get_testnet_fill_history_bounds(order.exchange_order_id, snapshots, executions, total, order.filled_quantity);
  if (has_testnet_fill_conflict({ ...timeline, first_fill_at: Math.max(order.created_at, timeline.first_fill_at),
    terminal_at: timeline.terminal_at ?? (terminal_order.has(order.status) ? order.exchange_updated_at : undefined),
    terminal_status: timeline.terminal_status ?? order.status }, bounds, parent_created_at)) throw new TestnetEvidenceConflict(order);
  return { ...checked, ...bounds };
}

function record_testnet_fill(db: DatabaseSync, row: Row, order: ObservedOrder, role: TestnetOrderIdentity["role"],
  { fact, observed_at_ms }: FillEvidence, now: number, delivery: TestnetNoticeDelivery, candidate?: MainnetFillCandidate) {
  const ref = candidate
    ? record_mainnet_stream_evidence(db, row, "ws_fills", fact, candidate.observed_at_ms, now, candidate.evidence_ref)
    : record_testnet_evidence(db, row, "observation", "rest_fills", fact, now, observed_at_ms);
  const fill_ref = randomUUID();
  db.prepare(`INSERT INTO fills (id,account_id,exchange_namespace,exchange_fill_id,order_id,origin_session_id,attribution_source,
    price,quantity,fee,fee_asset,observation_id,executed_at,recorded_at)
    VALUES (?,?,'perp',?,?,?,'submission',?,?,?,?,?,?,?)`).run(fill_ref, row.account_ref, fact.exchange_fill_id, order.id,
    row.session_ref, fact.price, fact.quantity, fact.fee, fact.fee_asset, ref, fact.executed_at, now);
  if (order.attempt_id) enqueue_testnet_notice_if_current(db, delivery, order.attempt_id, fill_ref,
    { kind: "fill", role, quantity: fact.quantity, price: fact.price }, now);
}

function record_testnet_fill_conflict(db: DatabaseSync, row: Row, request: TestnetRequest,
  evidence: readonly FillEvidence[], statuses: readonly StatusEvidence[], claims: ReturnType<typeof list_testnet_order_oid_claims>,
  error: TestnetEvidenceConflict | undefined, now: number) {
  if (!error && evidence.length === 0 && statuses.length === 0) return;
  const scope = [row.session_ref, row.account_ref, row.attempt_ref, row.binding_ref];
  const conflict_records = `r.session_id=? AND r.account_id=? AND r.scope_json->>'attempt_ref'=? AND r.scope_json->>'binding_ref'=?
    AND r.kind='observation' AND r.source='hyperliquid:${get_hl_network(get_hl_account_network(db, row.account_ref))}:fill_conflict'`;
  const archived = db.prepare(`SELECT entry.value->'$.observation' observation,
    entry.value->>'$.observation.fact.exchange_order_id' oid FROM context_records r, json_each(r.content_json,'$.snapshots') entry
    WHERE ${conflict_records}`).all(...scope);
  const oids = new Set([...claims.flatMap(({ oid, cloid }) => cloid === undefined ? [] : [oid]),
    ...statuses.map(({ observation }) => observation.fact.exchange_order_id), ...archived.map(entry => z.string().parse(entry.oid))]);
  const orders = list_testnet_observed_orders(db, row, request);
  const other_orders = db.prepare(`SELECT exchange_order_id oid FROM orders WHERE account_id=? AND exchange_namespace='perp'
    AND exchange_order_id IN (SELECT value FROM json_each(?)) AND id NOT IN (SELECT value FROM json_each(?))`)
    .all(row.account_ref, JSON.stringify([...oids]), JSON.stringify(orders.map(order => order.id)));
  for (const { oid } of other_orders) oids.delete(z.string().parse(oid));
  const candidates = evidence.filter(({ fact }) => oids.has(fact.exchange_order_id));
  const saved_facts = db.prepare(`SELECT r.id,r.content_json fact FROM fills f JOIN context_records r ON r.id=f.observation_id
    WHERE f.order_id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(orders.map(order => order.id)));
  // Compare full facts so a conflicting version of a saved fill stays available for review.
  const recorded_fills = new Set([...saved_facts, ...db.prepare(`SELECT entry.value->'$.fact' fact
    FROM context_records r, json_each(r.content_json,'$.fills') entry WHERE ${conflict_records}`).all(...scope)].map(entry => entry.fact));
  const fills = candidates.filter(({ fact }) => !recorded_fills.has(JSON.stringify(fact)));
  const saved_snapshots = db.prepare(`SELECT r.id,json_remove(r.content_json,'$.details.children','$.protection_trigger') observation
    FROM context_records r WHERE r.kind='observation' AND r.session_id=? AND r.account_id=? AND (
      (r.scope_json->>'attempt_ref'=? AND r.scope_json->>'binding_ref'=?
        AND r.source IN ('hyperliquid:${request.scope.network}:rest_order_status','hyperliquid:${request.scope.network}:protection_original',
          'hyperliquid:${request.scope.network}:order_history'))
      OR r.id IN (SELECT last_observation_id FROM orders WHERE id IN (SELECT value FROM json_each(?))))`)
    .all(...scope, JSON.stringify(orders.map(order => order.id)));
  const recorded_statuses = new Set([...saved_snapshots, ...archived].map(entry => entry.observation));
  const snapshots = statuses.flatMap(({ observation, observed_at_ms }) => {
    if (!oids.has(observation.fact.exchange_order_id)) return [];
    // Nested order data is outside the target cloid lookup. Keep the validated native fields and the observation time.
    const { children: _, ...details } = observation.details;
    const snapshot = { ...observation, details };
    const key = JSON.stringify(snapshot);
    if (recorded_statuses.has(key)) return [];
    recorded_statuses.add(key);
    return [{ observation: snapshot, observed_at_ms }];
  });
  if (!error && fills.length === 0 && snapshots.length === 0) return;
  const quantity_conflict = error instanceof TestnetProtectionQuantityConflict ? error.quantities : undefined;
  const order = error?.order;
  const order_evidence = order && { exchange_order_id: order.exchange_order_id, native_status: order.native_status,
    exchange_updated_at: order.exchange_updated_at, snapshot_filled_quantity: order.snapshot_filled_quantity };
  const protected_target = request.operation_key === "cancel" && request.target.protection ? request.target : undefined;
  const original_ref = protected_target?.protection?.attempt_ref ?? row.attempt_ref;
  const retain_basis = error || (protected_target && snapshots.length > 0);
  const previous = retain_basis ? list_testnet_order_snapshots_by_oid(db, {
    ...row, attempt_ref: original_ref, sent_at: protected_target ? 0 : row.sent_at,
  }) : new Map<string, OrderSnapshot[]>();
  const related = protected_target ? previous.get(protected_target.oid) ?? [] : [...previous.values()].flat().filter(entry => entry.auxiliary);
  const order_refs = new Set([...saved_snapshots.map(entry => entry.id), ...related.flatMap(entry => entry.observation_ref ?? [])]);
  const basis = retain_basis && { order_observations: [...order_refs],
    fill_observations: saved_facts.map(entry => entry.id), submission_receipt: row.receipt_record_id };
  record_testnet_evidence(db, row, "observation", "fill_conflict", { ...order_evidence, quantity_conflict,
    comparison: error?.comparison, basis, snapshots, fills }, now);
}

function list_testnet_fill_order_owners(db: DatabaseSync, row: Row, evidence: readonly FillEvidence[]) {
  const owners = new Map<string, string | null>();
  if (evidence.length === 0) return owners;
  const oids = [...new Set(evidence.map(({ fact }) => fact.exchange_order_id))];
  const orders = db.prepare(`SELECT exchange_order_id,attempt_id FROM orders WHERE account_id=? AND exchange_namespace='perp'
    AND exchange_order_id IN (SELECT value FROM json_each(?))`).all(row.account_ref, JSON.stringify(oids));
  for (const order of orders) owners.set(z.string().parse(order.exchange_order_id), z.uuid().nullable().parse(order.attempt_id));
  return owners;
}

function get_testnet_outside_fill_ids_bounded(db: DatabaseSync, row: Row, fills: readonly FillEvidence[],
  owners: ReturnType<typeof list_testnet_fill_order_owners>, group_oids: ReadonlySet<string>, prior_ids: readonly string[]) {
  const prior_outside_ids = new Set(prior_ids);
  const outside_ids = new Set(prior_outside_ids);
  for (const { fact: { exchange_order_id, exchange_fill_id } } of fills) {
    const owner = owners.get(exchange_order_id);
    if (owner && owner !== row.attempt_ref) {
      outside_ids.add(exchange_fill_id);
    } else if (group_oids.has(exchange_order_id) && prior_outside_ids.has(exchange_fill_id)) {
      throw new TestnetEvidenceConflict(undefined, { kind: "fill_id_ownership", exchange_fill_id });
    }
  }
  if (outside_ids.size > 0) {
    // Another Attempt's booking preserves outside ownership. A booking by this group leaves the outside claim relevant.
    const booked_outside = db.prepare(`SELECT f.exchange_fill_id FROM fills f JOIN orders o
      ON o.id=f.order_id AND o.account_id=f.account_id AND o.exchange_namespace=f.exchange_namespace
      WHERE f.account_id=? AND f.exchange_namespace='perp' AND o.attempt_id<>?
        AND f.exchange_fill_id IN (SELECT value FROM json_each(?))`)
      .all(row.account_ref, row.attempt_ref, JSON.stringify([...outside_ids]));
    for (const { exchange_fill_id } of booked_outside) outside_ids.delete(z.string().parse(exchange_fill_id));
  }
  return { outside_fill_ids: [...outside_ids].slice(0, max_pending_fills), truncated: outside_ids.size > max_pending_fills };
}

function get_testnet_cancel_outcome(db: DatabaseSync, row: Row,
  order: Pick<ObservedOrder, "status" | "native_status" | "observed_at" | "exchange_updated_at">, target_verified: boolean) {
  const receipt = db.prepare(`SELECT content_json->>'state' state FROM context_records
    WHERE id=? AND source='hyperliquid:${get_hl_network(get_hl_account_network(db, row.account_ref))}:submission' AND content_json->>'kind'='cancel_report'`).get(row.receipt_record_id);
  if (order.status === "cancelled" && order.native_status === "canceled") {
    if (receipt?.state === "rejected") return "failed";
    // The status timestamp is on the exchange clock. An overlap with local dispatch leaves causality unresolved.
    return receipt?.state === "acknowledged" && order.observed_at >= row.sent_at && order.exchange_updated_at > row.sent_at
      ? "succeeded" : "unknown";
  }
  if (terminal_order.has(order.status) || (receipt?.state === "rejected" && (target_verified || row.status === "failed"))) return "failed";
  return "unknown";
}

function get_protected_cancel_observation(db: DatabaseSync, row: Row,
  request: Extract<TestnetRequest, { operation_key: "cancel" }>, observations: Observation[]) {
  const { target } = request;
  const basis = target.protection;
  if (!basis || basis.created_at > basis.updated_at || target.filled_quantity === undefined) throw new TestnetEvidenceConflict();
  const original = db.prepare(`SELECT a.request_json,a.sent_at,
    o.native_relationship_json->>'role' role,o.native_relationship_json->>'cloid' cloid
    FROM orders o JOIN order_attempts a ON a.id=o.attempt_id AND a.account_id=o.account_id AND a.session_id=o.origin_session_id
    WHERE o.id=? AND o.exchange_order_id=? AND o.exchange_namespace='perp' AND o.attribution_source='submission'
      AND a.operation_key='place' AND a.account_id=? AND a.session_id=? AND a.binding_id=? AND a.id=?`)
    .get(target.order_ref, target.oid, row.account_ref, row.session_ref, row.binding_ref, basis.attempt_ref);
  if (!original || original.cloid !== target.identity.cloid || original.role !== target.identity.role) throw new TestnetEvidenceConflict();
  const placement = testnet_request.parse(JSON.parse(z.string().parse(original.request_json)));
  if (placement.operation_key !== "place" || placement.orders.length < 2 || placement.action_hash !== basis.action_hash
    || !isDeepStrictEqual(placement.scope, request.scope) || placement.market !== request.market
    || placement.read_revision !== basis.read_revision || placement.read_revision !== request.read_revision
    || !placement.orders.some(identity => isDeepStrictEqual(identity, target.identity))
    || !isDeepStrictEqual(basis.identity, target.identity)) throw new TestnetEvidenceConflict();
  const placement_scope = { ...row, attempt_ref: basis.attempt_ref, sent_at: z.int().parse(original.sent_at) };
  const { identity, oid } = target;
  const parent_created_at = identity.role !== "parent" && basis.parent?.cloid === placement.orders[0]?.cloid && basis.parent
    ? get_protected_cancel_parent_created_at(db, target.order_ref, basis.parent) : undefined;
  if (identity.role !== "parent" && parent_created_at === undefined) throw new TestnetEvidenceConflict();
  const matches = observations.flatMap(entry => entry.kind === "orders" ? entry.orders.flatMap(observation =>
    observation.source === "rest_order_status" && observation.lookup.kind === "cloid" && observation.lookup.value === identity.cloid
      ? [{ observation, observed_at_ms: entry.observed_at_ms }] : []) : []);
  const [match] = matches;
  if (matches.length > 1) throw new TestnetEvidenceConflict();
  const context = { basis, placement_scope, parent_created_at, approved_fill: target.filled_quantity };
  if (!match) return { ...context, match: undefined };
  const { observation } = match;
  const { fact } = observation;
  const observed_oid = fact.exchange_order_id;
  const shape = get_testnet_protection_order_shape(observation, identity, observed_oid);
  const candidate = build_testnet_order_snapshot(observation, identity.cloid);
  if (fact.created_at_ms < placement_scope.sent_at - 2000) throw new TestnetEvidenceConflict();
  const original_created_at = basis.version === 2 ? basis.original_created_at : basis.created_at;
  if (shape === "untyped") {
    if (basis.version !== 1 || fact.created_at_ms < basis.updated_at
      || !has_testnet_protected_cancel_receipt(db, placement_scope, placement, identity, candidate, row.attempt_ref)) {
      throw new TestnetEvidenceConflict();
    }
  } else if (shape !== "activated" && !(shape === "original" && (candidate.order_type !== null
    || ((fact.native_status === "triggered" || fact.status === "partially_filled" || fact.status === "filled")
      && fact.created_at_ms === original_created_at)))
    && (original_created_at === null
      || !is_protected_cancel_order(observation, identity, observed_oid, original_created_at, { allow_missing_type: true }))) {
    throw new TestnetEvidenceConflict();
  }
  // Only an otherwise verified CLOID response can contradict the group's OID binding.
  if (observed_oid !== oid) throw new TestnetOrderFactConflict();
  return { ...context, match: { ...match, candidate } };
}

const cancel_target_status = observed_order.pick({ status: true, native_status: true, exchange_updated_at: true, observed_at: true });

function apply_protected_cancel_observation(db: DatabaseSync, row: Row, target: Extract<TestnetRequest, { operation_key: "cancel" }>["target"],
  { basis, placement_scope, parent_created_at, approved_fill, match }: ReturnType<typeof get_protected_cancel_observation>,
  pending: readonly FillEvidence[], conflicted: boolean, now: number, delivery: TestnetNoticeDelivery) {
  const { identity, oid } = target;
  let snapshots = list_testnet_order_snapshots_by_oid(db, placement_scope).get(oid) ?? [];
  if (match) {
    if (match.candidate.pending_type) record_testnet_protection_type_if_pending(db, placement_scope, match, snapshots, match.candidate, now);
    snapshots = [...snapshots, match.candidate].sort((a, b) => a.exchange_updated_at - b.exchange_updated_at);
  }
  const timeline = get_protected_cancel_timeline(snapshots, basis);
  if (!timeline) throw new TestnetOrderFactConflict();
  const bounds = get_testnet_saved_fill_bounds(db, placement_scope.account_ref, target, snapshots, approved_fill, pending);
  if (!bounds) throw new TestnetOrderFactConflict();
  if (bounds.snapshot_conflict) throw new TestnetOrderFactConflict(undefined, bounds.snapshot_conflict);
  if (has_testnet_fill_conflict(timeline, bounds, parent_created_at) || bounds.quantity_lower_bound.gt(identity.quantity)) {
    throw new TestnetOrderFactConflict();
  }
  if (conflicted) throw new TestnetEvidenceConflict();
  if (match && !match.candidate.pending_type) {
    const duplicate = db.prepare(`SELECT 1 FROM context_records WHERE account_id=? AND session_id=?
      AND source='hyperliquid:${get_hl_network(get_hl_account_network(db, row.account_ref))}:cancel_target_status' AND scope_json->>'attempt_ref'=? AND scope_json->>'binding_ref'=? AND content_json=?`)
      .get(row.account_ref, row.session_ref, row.attempt_ref, row.binding_ref, JSON.stringify(match.observation));
    if (!duplicate) record_testnet_evidence(db, row, "observation", "cancel_target_status", match.observation, now, match.observed_at_ms);
  }
  const latest_verified = db.prepare(`SELECT content_json->>'$.fact.status' status,content_json->>'$.fact.native_status' native_status,
    content_json->>'$.fact.exchange_updated_at' exchange_updated_at,observed_at
    FROM context_records WHERE account_id=? AND session_id=? AND kind='observation' AND created_at>=?
      AND source='hyperliquid:${get_hl_network(get_hl_account_network(db, row.account_ref))}:cancel_target_status' AND scope_json->>'attempt_ref'=? AND scope_json->>'binding_ref'=?
      AND content_json->>'$.fact.exchange_order_id'=? AND content_json->>'$.fact.client_order_id'=?
      AND (?=1 OR content_json->>'$.details.protection_order.kind'='triggered') ORDER BY rowid`)
    .all(row.account_ref, row.session_ref, row.sent_at, row.attempt_ref, row.binding_ref, oid, identity.cloid, basis.version)
    .map(record => cancel_target_status.parse(record)).sort(compare_testnet_order_statuses).at(-1);
  const verified = latest_verified && latest_verified.exchange_updated_at >= basis.updated_at && !has_unresolved_testnet_protection_type(snapshots)
    && !snapshots.some(snapshot => snapshot.exchange_updated_at > latest_verified.exchange_updated_at
      || (terminal_order.has(snapshot.status) && snapshot.native_status !== latest_verified.native_status)) ? latest_verified : undefined;
  // Independent confirmation shares the placement's notice key even if the group read misses this leg.
  if (verified?.native_status === "marginCanceled") {
    enqueue_testnet_notice_if_current(db, delivery, basis.attempt_ref, target.order_ref,
      { kind: "account_anomaly", role: target.identity.role }, now);
  }
  const state = verified ? get_testnet_cancel_outcome(db, row, verified, true) : "unknown";
  const status = verified?.status ?? "unknown";
  return { state, complete: state !== "unknown", evidence: { orders: [{ role: target.identity.role, oid: target.oid, status }] },
    pending_fills_truncated: false, pending_fills: [], deferred_child_fills: [] } as const;
}

function get_testnet_ioc_order_shape({ fact, details }: RestOrderStatus) {
  const { time_in_force, order_type, trigger_condition } = details;
  if (!terminal_order.has(fact.status) || fact.native_status === "siblingFilledCanceled"
    || details.is_trigger || details.trigger_price !== "0" || details.children.length !== 0
    || (time_in_force !== undefined && time_in_force !== "Ioc") || (order_type !== undefined && order_type !== "Limit")
    || (trigger_condition !== undefined && trigger_condition !== "N/A")) return "conflict";
  if (time_in_force === undefined || order_type === undefined || trigger_condition === undefined) return "missing";
  return "terminal";
}

function list_testnet_order_status_matches(row: Row, request: TestnetRequest, observations: Observation[]) {
  const identities = request.operation_key === "place" ? request.orders : [request.target.identity];
  return identities.map(identity => ({ identity, matches: observations.flatMap(entry => {
    if (entry.kind !== "orders" || entry.source !== "rest_order_status") return [];
    return entry.orders.flatMap(observation => {
      if (observation.source !== "rest_order_status" || observation.lookup.kind !== "cloid" || observation.lookup.value !== identity.cloid) return [];
      const { fact, details } = observation;
      const oid = request.operation_key === "cancel" ? request.target.oid : fact.exchange_order_id;
      const matches_identity = fact.market === request.market && fact.created_at_ms >= (request.operation_key === "cancel" ? 0 : row.sent_at - 2000)
        && is_testnet_order_identity(observation, identity, oid);
      const status = { observation, observed_at_ms: entry.observed_at_ms };
      if (identity.time_in_force === "Ioc") {
        const shape = get_testnet_ioc_order_shape(observation);
        return [{ ...status, verified: matches_identity && shape === "terminal", pending_type: false,
          pending_ioc_type: matches_identity && shape === "missing", retain_on_conflict: matches_identity }];
      }
      const protection = request.operation_key === "place" && identity.role !== "parent";
      const shape = protection && matches_identity ? get_testnet_protection_order_shape(observation, identity, oid) : undefined;
      const verified = matches_identity && (protection ? shape === "original" || shape === "activated"
        : details.is_trigger === !!identity.trigger_price && (!identity.trigger_price || details.trigger_price === identity.trigger_price));
      return [{ ...status, verified, pending_type: shape === "untyped", pending_ioc_type: false, retain_on_conflict: verified }];
    });
  }) }));
}

function apply_testnet_observations(db: DatabaseSync, row: Row, request: TestnetRequest,
  order_statuses: ReturnType<typeof list_testnet_order_status_matches>, claims: ReturnType<typeof list_testnet_order_oid_claims>,
  fills: readonly FillEvidence[], coverage: HistoryCoverage | undefined, has_prior_fill_evidence_gap: boolean,
  prior_outside_fill_ids: readonly string[], prior_pending_ioc_type: boolean, now: number, delivery: TestnetNoticeDelivery,
  stream_fills: ReadonlyMap<string, MainnetFillCandidate>) {
  const identities = order_statuses.map(({ identity }) => identity);
  const has_protection = identities.length > 1;
  const snapshots_by_oid = has_protection ? list_testnet_order_snapshots_by_oid(db, row) : undefined;
  const oids = request.operation_key === "place" ? get_testnet_order_oids_by_cloid(claims, order_statuses) : undefined;
  let target_verified = false;
  let pending_ioc_type = prior_pending_ioc_type;
  for (const { identity, matches } of order_statuses) {
    for (const match of matches) {
      if (match.pending_ioc_type) get_testnet_order_owner(db, row, request, identity, match.observation.fact.exchange_order_id);
    }
    const [match, duplicate] = matches.filter(match => !match.pending_ioc_type);
    if (!match) {
      pending_ioc_type ||= matches.length > 0;
      continue;
    }
    if (duplicate) throw new TestnetEvidenceConflict();
    if (match.pending_type && snapshots_by_oid) {
      const candidate = build_testnet_order_snapshot(match.observation, identity.cloid);
      const saved = snapshots_by_oid.get(candidate.oid) ?? [];
      record_testnet_protection_type_if_pending(db, row, match, saved, candidate, now);
      snapshots_by_oid.set(candidate.oid, [...saved, candidate].sort((a, b) => a.exchange_updated_at - b.exchange_updated_at));
      continue;
    }
    if (!match.verified) throw new TestnetEvidenceConflict();
    record_testnet_order(db, row, request, identity, match, now, delivery, snapshots_by_oid);
    // Only a new, fully typed terminal status that passes ownership checks can clear this hold.
    if (identity.time_in_force === "Ioc") pending_ioc_type = false;
    if (request.operation_key === "cancel") target_verified = true;
  }
  const saved = list_testnet_observed_orders(db, row, request);
  const parent = saved.find(order => order.role === "parent");
  const matched = identities.map(identity => ({ identity,
    order: saved.find(candidate => candidate.role === identity.role && candidate.cloid === identity.cloid) }));
  const has_unmatched_order = matched.some(({ order }) => !order);
  const fill_owners = has_protection || has_unmatched_order ? list_testnet_fill_order_owners(db, row, fills) : undefined;
  const outside = oids && fill_owners && has_protection
    ? get_testnet_outside_fill_ids_bounded(db, row, fills, fill_owners, new Set(oids.values()), prior_outside_fill_ids) : undefined;
  const pending_fills: FillEvidence[] = [];
  const parent_unknown = pending_ioc_type || !parent || parent.status === "unknown";
  const checked_orders = matched.map(entry => {
    const { identity, order } = entry;
    const oid = oids?.get(identity.cloid);
    const all_snapshots = oid === undefined ? [] : snapshots_by_oid?.get(oid) ?? [];
    // Recheck the stored snapshots, including those written before receipt matching was required.
    if (request.operation_key === "place" && all_snapshots.some(snapshot => snapshot.pending_type
      && !has_testnet_protected_cancel_receipt(db, row, request, identity, snapshot))) throw new TestnetEvidenceConflict();
    const pending_type = has_unresolved_testnet_protection_type(all_snapshots);
    const snapshots = all_snapshots.filter(snapshot => !snapshot.pending_type);
    const approved_open_at = has_protection && order && request.operation_key === "place"
      ? get_testnet_sent_cancel_open_at(db, row, request, identity, order.id, order.exchange_order_id) : undefined;
    const all_bounds = get_testnet_trigger_bounds(all_snapshots, order, approved_open_at);
    const trigger_bounds = pending_type ? get_testnet_trigger_bounds(snapshots, order, approved_open_at) : all_bounds;
    const { terminal, first_trigger_at } = trigger_bounds;
    const parent_created_at = identity.role === "parent" ? undefined : parent?.created_at;
    if (parent_created_at !== undefined && parent) {
      const parent_rejected = parent.status === "rejected";
      if ((!order && first_trigger_at < parent_created_at)
        || (oid !== undefined && fills.some(({ fact }) => fact.exchange_order_id === oid
          && (parent_rejected || (!order && fact.executed_at < parent_created_at))))
        || (parent_rejected && order && (first_trigger_at !== Infinity
          || snapshots.some(snapshot => snapshot.quantity !== null && snapshot.quantity !== "0")
          || (order.filled_quantity !== null && order.filled_quantity !== "0")
          || db.prepare("SELECT 1 FROM fills WHERE order_id=? LIMIT 1").get(order.id)))) {
        throw new TestnetEvidenceConflict(order, parent_rejected && oid !== undefined ? {
          kind: "rejected_parent_protection", parent_exchange_order_id: parent.exchange_order_id,
          child_exchange_order_id: oid, child_snapshot_quantity: order?.snapshot_filled_quantity ?? null,
        } : undefined);
      }
    }
    // An echoed CLOID can bind a fill candidate before a status read creates its order row.
    const checked = order ? get_testnet_fill_evidence(db, row, order, identity, fills, snapshots, trigger_bounds, parent_created_at)
      : oid === undefined ? undefined : get_testnet_saved_fill_bounds(db, row.account_ref, { oid, identity }, snapshots, null, fills);
    if (oid !== undefined && !checked) throw new TestnetEvidenceConflict();
    return { ...entry, oid, snapshots, checked: order || identity.role !== "parent" ? checked : undefined, terminal, pending_type };
  });
  const parent_evidence = checked_orders.find(({ identity }) => identity.role === "parent");
  const checked_parent = parent_evidence?.checked;
  const parent_fills = parent_unknown ? [] : checked_parent?.executions ?? [];
  const child_oid_set = new Set(identities.filter(identity => identity.role !== "parent").flatMap(identity => {
    const oid = oids?.get(identity.cloid);
    return oid === undefined ? [] : [oid];
  }));
  const child_orders = checked_orders.filter(({ identity }) => identity.role !== "parent");
  const child_fills = child_orders.flatMap(({ checked }) => checked?.executions ?? []);
  const new_child_ids = new Set(child_orders.flatMap(({ checked }) => checked?.new_fills.map(({ fact }) => fact.exchange_fill_id) ?? []));
  if (request.operation_key === "place" && has_protection) {
    const submitted_quantity = request.orders[0]?.quantity ?? "0";
    const terminal_snapshot = parent_evidence?.terminal;
    const terminal = terminal_snapshot ? { at: terminal_snapshot.exchange_updated_at, quantity: terminal_snapshot.quantity }
      : parent && terminal_order.has(parent.status) ? { at: parent.exchange_updated_at, quantity: parent.snapshot_filled_quantity } : undefined;
    const conflict = get_testnet_protection_quantity_issue(submitted_quantity, terminal, checked_parent, child_orders,
      coverage?.has_prior_gap === false ? coverage.through : undefined);
    if (conflict?.kind === "conflict") {
      const order = checked_orders.find(({ identity }) => identity.role === conflict.role)?.order;
      throw new TestnetProtectionQuantityConflict(order, conflict.quantities);
    }
  }
  for (const { order, checked } of checked_orders) {
    if (checked?.snapshot_conflict) throw new TestnetEvidenceConflict(order, checked.snapshot_conflict);
  }
  const unverified_child_times = new Set<number>();
  for (const { order, pending_type, checked } of child_orders) {
    if (order && !pending_type) continue;
    for (const { fact } of checked?.new_fills ?? []) unverified_child_times.add(fact.executed_at);
  }
  const support = get_testnet_protection_fill_support(child_fills, new_child_ids, parent_fills);
  const covered_through = coverage?.complete ? coverage.through : undefined;
  let complete = covered_through !== undefined && support.saved_gap_at === undefined;
  let first_gap_at = support.saved_gap_at ?? Infinity;
  const verified_fills: { order: ObservedOrder; role: TestnetOrderIdentity["role"]; entry: FillEvidence }[] = [];
  const orders = checked_orders.map(({ identity, order, snapshots, checked, pending_type }) => {
    const { role } = identity;
    if (pending_ioc_type || !order || !checked) {
      complete = false;
      return { role, status: "unknown" };
    }
    if (request.operation_key === "place") {
      const parent_ref = role === "parent" ? undefined : parent?.id;
      if (order.parent_order_id !== null && order.parent_order_id !== parent_ref) throw new TestnetEvidenceConflict();
      if (order.parent_order_id === null && parent_ref) {
        require_testnet_update(db.prepare(`UPDATE orders SET parent_order_id=?,revision=revision+1 WHERE id=? AND revision=?`)
          .run(parent_ref, order.id, order.revision));
      }
    }
    const deferred_ids = new Set<string>();
    for (const entry of checked.new_fills) {
      const { fact } = entry;
      // A verified order and contiguous coverage through this millisecond are both needed for the batch.
      if (role !== "parent" && (fact.executed_at > (coverage?.through ?? -1)
        || unverified_child_times.has(fact.executed_at) || !support.verified_new_ids.has(fact.exchange_fill_id))) {
        pending_fills.push(entry);
        deferred_ids.add(fact.exchange_fill_id);
        continue;
      }
      verified_fills.push({ order, role, entry });
    }
    const deferred = deferred_ids.size > 0;
    const verified = deferred ? checked.executions.filter(fill => !deferred_ids.has(fill.exchange_fill_id)) : checked.executions;
    const total = deferred ? get_testnet_execution_quantity(verified) : checked.total;
    const gap_at = deferred
      ? get_testnet_fill_history_bounds(order.exchange_order_id, snapshots, verified, total, order.filled_quantity).first_gap_at : checked.first_gap_at;
    if (gap_at !== undefined) first_gap_at = Math.min(first_gap_at, gap_at);
    const status_covered = order.exchange_updated_at <= (covered_through ?? -1);
    // Testnet cancelled snapshots lack an independently verified final cumulative quantity.
    complete &&= !pending_type && status_covered && (order.status === "rejected" || (order.status === "filled" && total.eq(order.quantity)));
    return { role, oid: order.exchange_order_id, status: order.status, verified_fill_quantity: total.toFixed() };
  });
  // Keep parent notices first, then record eligible child executions in exchange-time order.
  for (const { order, role, entry } of verified_fills.sort((a, b) =>
    Number(b.role === "parent") - Number(a.role === "parent") || a.entry.fact.executed_at - b.entry.fact.executed_at)) {
    record_testnet_fill(db, row, order, role, entry, now, delivery, stream_fills.get(JSON.stringify(entry.fact)));
  }
  const unbooked_fills: FillEvidence[] = pending_ioc_type ? [...checked_parent?.new_fills ?? []] : [];
  if (has_unmatched_order) {
    for (const entry of fills) {
      if (fill_owners?.has(entry.fact.exchange_order_id)) continue;
      (child_oid_set.has(entry.fact.exchange_order_id) ? pending_fills : unbooked_fills).push(entry);
    }
  }
  for (const { fact } of pending_fills) first_gap_at = Math.min(first_gap_at, fact.executed_at);
  const pending_fills_truncated = unbooked_fills.length > max_pending_fills || outside?.truncated === true;
  const retained_unbooked_fills = unbooked_fills.slice(0, max_pending_fills);
  const available_pending_slots = max_pending_fills - retained_unbooked_fills.length;
  const can_evaluate_protection = coverage !== undefined && !has_prior_fill_evidence_gap && !pending_fills_truncated
    && has_protection && oids?.size === identities.length && checked_orders.every(order => !order.pending_type);
  const rejections = can_evaluate_protection ? matched.flatMap(({ identity: { role }, order }) =>
    role !== "parent" && order?.status === "rejected" && order.attempt_id && order.exchange_updated_at <= coverage.through
      ? [{ role, order_ref: order.id, attempt_ref: order.attempt_id, rejected_at: order.exchange_updated_at }] : []) : [];
  let has_rejected_protection = false;
  for (const { role, order_ref, attempt_ref, rejected_at } of rejections) {
    const has_gap = first_gap_at <= rejected_at;
    if (!has_gap && covered_through === undefined) continue;
    complete &&= !has_gap;
    has_rejected_protection ||= !has_gap;
    enqueue_testnet_notice_if_current(db, delivery, attempt_ref, order_ref, { kind: has_gap ? "order_update" : "protection_failed", role }, now);
  }
  let uncovered_quantity: string | undefined;
  if (can_evaluate_protection && covered_through !== undefined && first_gap_at === Infinity
    && parent?.native_status === "canceled" && checked_parent?.total.lt(parent.quantity)
    && matched.every(({ order }) => order?.status === "cancelled" && order.exchange_updated_at <= covered_through)) {
    // Every leg has a terminal status and contiguous execution evidence through those statuses.
    const closed = get_testnet_execution_quantity(child_fills);
    const uncovered = checked_parent.total.minus(closed);
    if (uncovered.gt(0)) {
      uncovered_quantity = uncovered.toFixed();
      enqueue_testnet_notice_if_current(db, delivery, row.attempt_ref, "cancelled_group",
        { kind: "protection_failed", parent_filled: checked_parent.total.toFixed(), uncovered: uncovered_quantity }, now);
    }
  }
  let protection_coverage;
  if (can_evaluate_protection && covered_through !== undefined && !has_unmatched_order && first_gap_at === Infinity
    && parent && checked_parent && terminal_order.has(parent.status) && parent.exchange_updated_at <= covered_through
    && child_orders.every(({ order }) => order && order.exchange_updated_at <= covered_through)
    && checked_parent.executions.every(fill => fill.executed_at <= covered_through)
    && child_fills.every(fill => fill.executed_at <= covered_through)) {
    const remaining = checked_parent.total.minus(get_testnet_execution_quantity(child_fills));
    const legs = child_orders.map(({ identity, order, checked }) => {
      const { role } = identity;
      if (order && terminal_order.has(order.status)) return { role, covered_quantity: "0" };
      const current = order_statuses.find(status => status.identity.cloid === identity.cloid)?.matches.find(match =>
        match.verified && !match.pending_type && match.observation.fact.exchange_updated_at === order?.exchange_updated_at
        && match.observation.fact.status === order?.status && match.observed_at_ms >= parent.exchange_updated_at)?.observation;
      const active = current && order && current.fact.native_status === "open"
        && (is_activated_cancel_order(current, identity, order.exchange_order_id)
          || is_protected_cancel_order(current, identity, order.exchange_order_id, order.created_at));
      // A re-read of an open snapshot must still account for every verified fill on that leg, including same-ms fills.
      if (!active || (parent.status !== "filled" && parent.native_status !== "marginCanceled")
        || current.fact.filled_quantity === null || !checked?.total.eq(current.fact.filled_quantity)) return { role, covered_quantity: null };
      return { role, covered_quantity: Finance.min(remaining, current.fact.remaining_quantity).toFixed() };
    });
    protection_coverage = { fills_covered_through_ms: covered_through, remaining_group_quantity: remaining.toFixed(), legs };
  }
  const protection = has_rejected_protection || uncovered_quantity !== undefined ? "insufficient" : has_protection ? "unknown" : "not_requested";
  const evidence = { orders, protection, ...(protection_coverage && { protection_coverage }),
    ...(uncovered_quantity !== undefined && { uncovered_quantity }) };
  const state = parent_unknown ? "unknown"
    : request.operation_key === "cancel" ? get_testnet_cancel_outcome(db, row, parent, target_verified)
    : parent.status === "rejected" ? "failed" : "succeeded";
  return { state, complete: state !== "unknown" && complete, evidence, pending_ioc_type, pending_fills_truncated,
    pending_fills: pending_fills.slice(0, available_pending_slots).concat(retained_unbooked_fills),
    deferred_child_fills: pending_fills.slice(available_pending_slots), outside_fill_ids: outside?.outside_fill_ids } as const;
}

function advance_testnet_history_range(cursor: HistoryCursor, saturated: boolean): HistoryCursor | undefined {
  const { start_ms, end_ms, through_ms } = cursor;
  if (saturated && start_ms < end_ms) {
    // A full account page provides no ordering guarantee. Bisect inclusive ranges without dropping a millisecond.
    return { ...cursor, end_ms: start_ms + Math.floor((end_ms - start_ms) / 2) };
  }
  if (end_ms < through_ms) return build_testnet_history_range(end_ms + 1, through_ms);
}

const apply = z.object({ access: testnet_read_access, attempt_ref: z.uuid(), revision: z.int(),
  fills_through: history_time, observations: z.array(observation_envelope).max(4), notify_telegram: z.boolean().optional() });
function apply_testnet_reconciliation(db: DatabaseSync, args: z.output<typeof apply>) {
  const selected = get_testnet_reconciliation(db, args.access, args.attempt_ref, args.fills_through);
  if (!selected || args.revision !== selected.row.revision) return;
  const { request, row, history, fills_since } = selected;
  const stored = db.prepare(`SELECT coalesce(j.error_json,'{}') progress,
    p.execution_json->>'attempt_ref'=j.attempt_id AND p.execution_json->>'history_complete'=0 incomplete_history,
    p.execution_json->>'attempt_ref'=j.attempt_id AND p.execution_json->>'state'='unknown' unknown_outcome
    FROM jobs j JOIN proposal_items p ON p.id=? WHERE j.id=?`).get(row.item_ref, row.job_ref);
  const progress = reconciliation_progress.parse(JSON.parse(z.string().parse(stored?.progress)));
  // Legacy attempts reset the retry count on a known outcome, even when a child was still missing.
  const legacy_fill_evidence_gap = progress.legacy_fill_evidence_gap === true || (progress.evidence_version === undefined
    && (row.attempts > 0 || progress.history !== undefined || stored?.incomplete_history === 1));
  const delivery = { read_revision: args.access.read_revision, telegram: args.notify_telegram === true };
  const now = Date.now();
  const envelopes = args.observations.filter(envelope => envelope.observed_at_ms >= row.sent_at
    && envelope.observed_at_ms <= now && envelope.market === request.market);
  const observations = envelopes.flatMap(envelope => {
    if (envelope.source !== "rest_order_status") return [];
    try { return [parse_exchange_observation(request.scope, envelope)]; } catch { return []; }
  });
  const cancel_protection = request.operation_key === "cancel" && request.target.protection;
  const order_statuses = cancel_protection ? [] : list_testnet_order_status_matches(row, request, observations);
  const claims = list_testnet_order_oid_claims(db, row, request);
  const pages = cancel_protection ? [] : envelopes.filter(envelope => envelope.source === "rest_fills" && envelope.observed_at_ms >= history.through_ms);
  const [page] = pages;
  let fills;
  if (page && pages.length === 1) {
    try { fills = parse_testnet_fill_page(request.scope, page, history); } catch { /* Retry the same range. */ }
  }
  const next_history = cancel_protection ? undefined : fills ? advance_testnet_history_range(history, fills.saturated) : history;
  const saturated_page = fills?.saturated === true && history.start_ms === history.end_ms;
  const saturated_millisecond = progress.saturated_millisecond === true || saturated_page;
  let first_saturated_ms = progress.first_saturated_ms;
  // A legacy saturation flag alone cannot locate the end of the contiguous prefix.
  if (saturated_page && (!progress.saturated_millisecond || first_saturated_ms !== undefined)) {
    first_saturated_ms = Math.min(first_saturated_ms ?? history.start_ms, history.start_ms);
  }
  // A restarted scan must establish its own prefix, even when a previous scan reached the saturation boundary.
  const scanned_through = fills && !fills.saturated ? history.end_ms : history.start_ms - 1;
  const prefix_through = saturated_millisecond ? Math.min(scanned_through, (first_saturated_ms ?? 0) - 1) : scanned_through;
  let fill_evidence_truncated = progress.fill_evidence_truncated === true
    || (history.start_ms > fills_since && progress.pending_fills === undefined);
  const coverage = prefix_through >= fills_since
    ? { through: prefix_through, complete: !saturated_millisecond && next_history === undefined,
      has_prior_gap: legacy_fill_evidence_gap || fill_evidence_truncated } : undefined;
  const page_fills = fills?.observation.fills.map(fact => ({ fact, observed_at_ms: fills.observation.observed_at_ms })) ?? [];
  // Attributed children can outlive the bounded job buffer while awaiting parent executions.
  const retained_child_fills = request.operation_key === "place" && request.orders.length > 1 && progress.reason !== "conflict"
    ? list_testnet_deferred_child_fills(db, row) : [];
  const stream_oids = new Set([...claims.map(claim => claim.oid), ...order_statuses.flatMap(({ matches }) =>
    matches.filter(match => match.verified).map(({ observation }) => observation.fact.exchange_order_id))]);
  const candidates = list_mainnet_fill_candidates(db, row, request.scope, request.market, fills_since, stream_oids);
  const stream_fills = new Map(candidates.map(candidate => [JSON.stringify(candidate.fact), candidate]));
  let evidence = list_testnet_scoped_fill_evidence(row, request.market, fills_since,
    [...candidates, ...progress.pending_fills ?? [], ...retained_child_fills, ...page_fills]);
  let pending_fills: readonly FillEvidence[] = [];
  let outside_fill_ids: readonly string[] | undefined;
  let result;
  let conflict = false;
  let placement_conflict = false;
  let order_evidence_conflict = progress.order_evidence_conflict;
  // Older IOC jobs retained an unknown summary after an untyped read.
  let pending_ioc_type = progress.pending_ioc_type === true || (stored?.unknown_outcome === 1
    && request.operation_key === "place" && request.orders[0]?.time_in_force === "Ioc");
  let cancel_status: StatusEvidence | undefined;
  db.exec("SAVEPOINT testnet_evidence");
  try {
    if (cancel_protection) {
      const placement = { ...row, attempt_ref: cancel_protection.attempt_ref };
      placement_conflict = has_testnet_protection_conflict(db, placement);
      const checked = get_protected_cancel_observation(db, row, request, observations);
      cancel_status = checked.match;
      if (placement_conflict) throw new TestnetEvidenceConflict();
      evidence = list_testnet_placement_fill_candidates(db, checked.placement_scope, request.market);
      result = apply_protected_cancel_observation(db, row, request.target, checked, evidence, progress.reason === "conflict", now, delivery);
    } else {
      if (progress.reason === "conflict" || (request.operation_key === "place" && request.orders.length > 1
        && has_testnet_protection_conflict(db, row))) throw new TestnetEvidenceConflict();
      const observed = apply_testnet_observations(db, row, request, order_statuses, claims, evidence, coverage,
        legacy_fill_evidence_gap || fill_evidence_truncated || saturated_millisecond,
        progress.outside_fill_ids ?? [], pending_ioc_type, now, delivery, stream_fills);
      pending_ioc_type = observed.pending_ioc_type;
      outside_fill_ids = observed.outside_fill_ids;
      result = observed;
    }
    fill_evidence_truncated ||= result.pending_fills_truncated;
    pending_fills = result.pending_fills;
    const retained = new Set(retained_child_fills.map(({ fact }) => JSON.stringify(fact)));
    const deferred = result.deferred_child_fills.filter(({ fact }) => !retained.has(JSON.stringify(fact)));
    if (deferred.length > 0) record_testnet_evidence(db, row, "observation", "deferred_child_fills", { fills: deferred }, now);
    db.exec("RELEASE testnet_evidence");
  } catch (error) {
    db.exec("ROLLBACK TO testnet_evidence; RELEASE testnet_evidence");
    if (!(error instanceof TestnetEvidenceConflict)) throw error;
    // A late submission receipt can reopen a completed job for another read.
    if (placement_conflict && progress.reason !== "conflict" && (row.status === "succeeded" || row.status === "failed")) {
      require_testnet_update(db.prepare(`UPDATE jobs SET status='succeeded',finished_at=?,attempts=0,error_json=NULL
        WHERE id=? AND status='queued'`).run(now, row.job_ref));
      return;
    }
    conflict = true;
    if (error instanceof TestnetOrderFactConflict) order_evidence_conflict = true;
    const conflict_statuses = cancel_status ? [cancel_status]
      : order_statuses.flatMap(({ matches }) => matches.filter(match => match.retain_on_conflict));
    record_testnet_fill_conflict(db, row, request, evidence, conflict_statuses, claims,
      progress.reason === "conflict" ? undefined : error, now);
    const saved = list_testnet_observed_orders(db, row, request);
    const identities = request.operation_key === "place" ? request.orders : [request.target.identity];
    const orders = saved.length === 0 ? [] : identities.map(({ role, cloid }) => {
      const order = saved.find(candidate => candidate.role === role && candidate.cloid === cloid);
      if (!order) return { role, status: "unknown" };
      const executions = db.prepare("SELECT exchange_fill_id,price,quantity,executed_at FROM fills WHERE order_id=?")
        .all(order.id).map(fill => testnet_execution.parse(fill));
      return { role, oid: order.exchange_order_id, status: order.status, verified_fill_quantity: get_testnet_execution_quantity(executions).toFixed() };
    });
    result = { state: "unknown", complete: false, evidence: { orders,
      protection: request.operation_key === "place" && request.orders.length > 1 ? "unknown" : "not_requested" } } as const;
  }
  const has_fill_evidence_gap = legacy_fill_evidence_gap || fill_evidence_truncated;
  const review = conflict || has_fill_evidence_gap || (result.state === "unknown" && row.attempts >= 2);
  if (review) {
    const reason = conflict ? "conflict" : "insufficient_evidence";
    record_testnet_manual_review_if_new(db, row, delivery, { reason }, now);
  }
  if (result.state === "unknown") {
    require_testnet_update(db.prepare(`UPDATE order_attempts SET status=CASE WHEN status='running' THEN 'response_lost' ELSE status END,
      reconciliation_outcome=CASE WHEN status IN ('running','response_lost') THEN 'unknown' ELSE reconciliation_outcome END,
      manual_review_requested_at=coalesce(manual_review_requested_at,?),revision=revision+1 WHERE id=? AND revision=?`)
      .run(review ? now : null, row.attempt_ref, row.revision));
  } else if (row.status === "running" || row.status === "response_lost") {
    const receipt = record_testnet_evidence(db, row, "receipt", "reconciled", { outcome: result.state }, now);
    require_testnet_update(db.prepare(`UPDATE order_attempts SET status=?,reconciliation_outcome=?,receipt_record_id=coalesce(receipt_record_id,?),
      finished_at=?,manual_review_requested_at=coalesce(manual_review_requested_at,?),revision=revision+1 WHERE id=? AND revision=?`)
      .run(result.state, result.state, receipt, now, review ? now : null, row.attempt_ref, row.revision));
    db.prepare("UPDATE proposal_items SET status=? WHERE id=? AND status='executing'")
      .run(result.state === "succeeded" ? "completed" : "failed", row.item_ref);
  } else {
    // A settled attempt may still have queued fill history. Version every cursor update.
    require_testnet_update(db.prepare(`UPDATE order_attempts SET manual_review_requested_at=coalesce(manual_review_requested_at,?),
      revision=revision+1 WHERE id=? AND revision=?`).run(review ? now : null, row.attempt_ref, row.revision));
  }
  if (!conflict && request.operation_key === "place" && request.orders.length > 1) {
    settle_testnet_cancels_if_saved_blocker(db, args.access, request.market, row, now);
  }
  const done = result.complete && !has_fill_evidence_gap;
  const summary = JSON.stringify({ attempt_ref: row.attempt_ref, network: args.access.network ?? "TESTNET", state: conflict ? "conflict" : result.state,
    ...result.evidence, history_complete: !cancel_protection && done,
    ...(cancel_protection && { protection: "unknown", original_attempt_ref: cancel_protection.attempt_ref }) });
  db.prepare("UPDATE proposal_items SET execution_json=? WHERE id=? AND execution_json IS NOT ?")
    .run(summary, row.item_ref, summary);
  const delay = result.state === "unknown" ? Math.min(30_000, 500 * 2 ** Math.min(row.attempts, 6)) : 1000;
  // Commit the cursor and its pending evidence together so a retry sees both or neither.
  const next_progress: z.infer<typeof reconciliation_progress> = {
    evidence_version: testnet_fill_evidence_version,
    order_evidence_conflict,
    history: conflict ? history : next_history,
    saturated_millisecond: saturated_millisecond || undefined,
    first_saturated_ms,
    pending_ioc_type: pending_ioc_type || undefined,
    fills_covered_through: !conflict && !has_fill_evidence_gap && request.operation_key === "place" && request.orders.length > 1
      ? coverage?.through : undefined,
    pending_fills: pending_fills.length > 0 || next_history || result.state === "unknown" ? [...pending_fills] : undefined,
    outside_fill_ids: outside_fill_ids?.length ? [...outside_fill_ids] : undefined,
    fill_evidence_truncated: fill_evidence_truncated || undefined,
    legacy_fill_evidence_gap: legacy_fill_evidence_gap || undefined,
    reason: conflict ? "conflict" : !fills && !cancel_protection ? "missing_fill_page" : saturated_millisecond ? "saturated_fill_millisecond" :
      has_fill_evidence_gap ? "unretained_fill_evidence" : result.state === "unknown" ? "unknown" : undefined,
  };
  require_testnet_update(db.prepare(`UPDATE jobs SET status=?,available_at=?,finished_at=?,attempts=?,error_json=? WHERE id=? AND status='queued'`)
    .run(done ? "succeeded" : "queued", now + delay, done ? now : null, result.state === "unknown" ? row.attempts + 1 : 0,
      done ? null : JSON.stringify(next_progress), row.job_ref));
  return undefined;
}

function apply_mainnet_account_event(db: DatabaseSync, event: z.output<typeof mainnet_account_event>) {
  const now = Date.now();
  const delivery = { read_revision: event.access.read_revision, telegram: event.notify_telegram };
  for (const { attempt_ref, observation } of record_mainnet_account_event(db, event, now)) {
    const selected = get_testnet_reconciliation(db, event.access, attempt_ref, undefined, event.binding_ref);
    if (!selected) continue;
    const { row, request, fills_since } = selected;
    if (row.binding_ref !== event.binding_ref || request.operation_key !== "place" || request.orders.length !== 1) continue;
    const [identity] = request.orders;
    if (!identity || row.history_json && observation.observed_at_ms < row.sent_at || has_testnet_protection_conflict(db, row)) continue;
    const claims = list_testnet_order_oid_claims(db, row, request);
    db.exec("SAVEPOINT mainnet_stream");
    try {
      if (observation.kind === "orders" && identity.time_in_force !== "Ioc") {
        for (const update of [...observation.orders].sort((a, b) => compare_testnet_order_statuses(a.fact, b.fact))) {
          const { fact } = update;
          const known_oid = claims.some(claim => claim.oid === fact.exchange_order_id && claim.cloid === identity.cloid);
          if (update.source !== "ws_order_updates" || fact.status === "unknown" || fact.created_at_ms < row.sent_at - 2000
            || (fact.client_order_id !== identity.cloid && !(fact.client_order_id === null && known_oid))
            || (update.reduce_only !== undefined && update.reduce_only !== identity.reduce_only)
            || fact.side !== identity.side || fact.price !== identity.price || fact.quantity !== identity.quantity) continue;
          if (claims.some(claim => claim.oid !== fact.exchange_order_id || claim.cloid !== identity.cloid)) throw new TestnetEvidenceConflict();
          record_testnet_order(db, row, request, identity, { observation: update, observed_at_ms: observation.observed_at_ms },
            now, delivery, undefined);
          if (!known_oid) claims.push({ cloid: identity.cloid, oid: fact.exchange_order_id });
        }
      }
      // REST confirms the terminal history window. The stream can book verified executions before that scan finishes.
      const candidates = list_mainnet_fill_candidates(db, row, request.scope, request.market, fills_since,
        new Set(claims.map(claim => claim.oid)));
      const stream_fills = new Map(candidates.map(candidate => [JSON.stringify(candidate.fact), candidate]));
      apply_testnet_observations(db, row, request, [{ identity, matches: [] }], claims, candidates, undefined,
        false, [], false, now, delivery, stream_fills);
      db.exec("RELEASE mainnet_stream");
    } catch (error) {
      db.exec("ROLLBACK TO mainnet_stream; RELEASE mainnet_stream");
      if (!(error instanceof TestnetEvidenceConflict)) throw error;
    }
  }
  return undefined;
}

export const testnet_reconciliation_operations = {
  get_testnet_reconciliation: define_operation("read", testnet_read_access, get_testnet_reconciliation),
  apply_testnet_reconciliation: define_operation("write", apply, apply_testnet_reconciliation),
  get_mainnet_account_binding: define_operation("read", mainnet_access, get_mainnet_account_binding),
  apply_mainnet_account_event: define_operation("write", mainnet_account_event, apply_mainnet_account_event),
  wake_mainnet_reconciliation_if_current: define_operation("write", mainnet_subscription, wake_mainnet_reconciliation_if_current),
};
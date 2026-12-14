import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { fill_fact, native_order_status, observation_envelope, parse_exchange_observation, parse_testnet_fill_page,
  type FillFact, type Observation, type OrderObservation } from "../adapters/exchanges/hyperliquid/observations.js";
import { testnet_read_access, testnet_job, type TestnetReadAccess } from "../contracts/hl-testnet.js";
import { define_operation } from "../store/db-operation.js";
import { get_testnet_read_revision, TestnetDecimal } from "./hl-testnet-grant.js";
import { enqueue_testnet_notice_if_current, type TestnetNoticeDelivery } from "./hl-testnet-notices.js";
import { record_testnet_evidence, require_testnet_update, testnet_request, type TestnetOrderIdentity, type TestnetRequest } from "./hl-testnet-records.js";

const row_schema = z.object({ attempt_ref: z.uuid(), account_ref: z.uuid(), session_ref: z.uuid(), binding_ref: z.uuid(),
  item_ref: z.uuid(), job_ref: z.uuid(), request_json: z.string(), sent_at: z.int(), revision: z.int(), attempts: z.int(),
  status: z.enum(["running", "response_lost", "succeeded", "failed"]), receipt_record_id: z.uuid().nullable(),
  history_json: z.string().nullable(), manual_review_requested_at: z.int().nullable() });
type Row = z.infer<typeof row_schema>;
const max_fill_range_ms = 24 * 60 * 60 * 1000;
const max_pending_fills = 2000;
const fill_evidence_version = 1;
const history_time = z.int().nonnegative();
const history_cursor = z.object({ start_ms: history_time, end_ms: history_time, through_ms: history_time })
  .refine(({ start_ms, end_ms, through_ms }) => start_ms <= end_ms && end_ms <= through_ms && end_ms - start_ms < max_fill_range_ms);
const fill_evidence = z.object({ fact: fill_fact, observed_at_ms: history_time });
type FillEvidence = z.output<typeof fill_evidence>;
const reconciliation_progress = z.object({ history: history_cursor.optional(),
  reason: z.enum(["conflict", "unknown", "missing_fill_page", "saturated_fill_millisecond", "unretained_fill_evidence"]).optional(),
  saturated_millisecond: z.boolean().optional(), first_saturated_ms: history_time.optional(),
  pending_fills: z.array(fill_evidence).max(max_pending_fills).optional(),
  fill_evidence_truncated: z.boolean().optional(), evidence_version: z.literal(fill_evidence_version).optional(),
  legacy_fill_evidence_gap: z.boolean().optional() });
type HistoryCursor = z.infer<typeof history_cursor>;
type HistoryCoverage = { through: number; complete: boolean };

function build_testnet_history_range(start_ms: number, through_ms: number): HistoryCursor {
  return { start_ms, end_ms: Math.min(through_ms, start_ms + max_fill_range_ms - 1), through_ms };
}

const select_job = `SELECT a.id attempt_ref,a.account_id account_ref,a.session_id session_ref,a.binding_id binding_ref,
  a.item_id item_ref,j.id job_ref,a.request_json,a.sent_at,a.revision,j.attempts,a.status,a.receipt_record_id,
  j.error_json->>'$.history' history_json,a.manual_review_requested_at
  FROM jobs j JOIN order_attempts a ON a.id=j.attempt_id JOIN accounts ac ON ac.id=a.account_id
  WHERE j.kind='reconcile_order' AND j.payload_json=? AND j.status='queued' AND j.dedupe_key='reconcile_order:'||a.id
    AND a.status<>'prepared' AND a.sent_at IS NOT NULL AND a.request_json->>'mode'='hyperliquid_testnet'
    AND ac.id=? AND ac.exchange='hyperliquid' AND ac.network='TESTNET' AND ac.external_account_id=?`;

function get_testnet_reconciliation(db: DatabaseSync, access: TestnetReadAccess, attempt_ref?: string, through_ms?: number) {
  if (get_testnet_read_revision(db, access.account_ref, access.account_address) !== access.read_revision) return;
  const now = Date.now();
  const raw = db.prepare(`${select_job} AND (? IS NULL OR a.id=?) AND j.available_at<=? ORDER BY j.available_at,j.rowid LIMIT 1`)
    .get(testnet_job, access.account_ref, access.account_address, attempt_ref ?? null, attempt_ref ?? null, now);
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
  protection_trigger: z.string().nullable().transform(value => value === null ? undefined : protection_trigger.parse(JSON.parse(value))) });
const order_columns = `o.id,o.attempt_id,o.origin_session_id,o.attribution_source,o.revision,o.exchange_order_id,o.status,o.parent_order_id,
  o.filled_quantity,o.price,o.quantity,o.exchange_updated_at,o.native_relationship_json->>'role' role,o.native_relationship_json->>'cloid' cloid,
  r.observed_at,r.content_json->>'$.fact.created_at_ms' created_at,r.content_json->>'$.fact.native_status' native_status,
  r.content_json->>'$.fact.filled_quantity' snapshot_filled_quantity,r.content_json->>'$.protection_trigger' protection_trigger`;
const terminal_order = new Set(["filled", "cancelled", "rejected", "expired"]);
type ObservedOrder = z.infer<typeof observed_order>;
class TestnetEvidenceConflict extends Error {
  constructor(readonly order?: ObservedOrder) { super(); }
}
class TestnetProtectionQuantityConflict extends TestnetEvidenceConflict {
  constructor(order: ObservedOrder | undefined, readonly quantities: { parent_limit: string; parent_quantity: string }
    | ({ child_quantity: string } & ({ parent_limit: string } | { child_limit: string }))) { super(order); }
}

function list_testnet_observed_orders(db: DatabaseSync, row: Row, request: TestnetRequest) {
  return db.prepare(`SELECT ${order_columns} FROM orders o JOIN context_records r ON r.id=o.last_observation_id
    WHERE o.account_id=? AND o.origin_session_id=? AND o.attribution_source='submission' AND o.exchange_namespace='perp'
    AND ${request.operation_key === "place" ? "o.attempt_id" : "o.id"}=?`)
    .all(row.account_ref, row.session_ref, request.operation_key === "place" ? row.attempt_ref : request.target.order_ref)
    .map(record => observed_order.parse(record));
}

function get_testnet_order_oids_by_cloid(db: DatabaseSync, row: Row,
  request: Extract<TestnetRequest, { operation_key: "place" }>, observations: Observation[]) {
  const cloids_by_oid = new Map<string, string>();
  const oids_by_cloid = new Map<string, string>();
  function record_oid_owner(cloid: string, oid: string) {
    const owner = cloids_by_oid.get(oid);
    const prior_oid = oids_by_cloid.get(cloid);
    if ((owner !== undefined && owner !== cloid) || (prior_oid !== undefined && prior_oid !== oid)) {
      throw new TestnetEvidenceConflict();
    }
    cloids_by_oid.set(oid, cloid);
    oids_by_cloid.set(cloid, oid);
  }
  for (const identity of request.orders) {
    // An array slot in a group is insufficient to bind an OID to a particular cloid.
    const reports = db.prepare(`SELECT report.value->>'exchange_order_id' oid FROM context_records r, json_each(r.content_json,'$.orders') report
      WHERE r.id=? AND r.source='hyperliquid:testnet:submission' AND report.value->>'exchange_order_id' IS NOT NULL
        AND (report.value->>'echoed_cloid'=? OR (?=1 AND report.value->>'echoed_cloid' IS NULL
          AND report.value->>'role'=? AND report.value->>'cloid'=?))`)
      .all(row.receipt_record_id, identity.cloid, Number(request.orders.length === 1), identity.role, identity.cloid);
    for (const report of reports) record_oid_owner(identity.cloid, z.string().parse(report.oid));
  }
  // Check saved facts even when every current status query timed out or the receipt arrived late.
  const saved = db.prepare(`SELECT exchange_order_id oid,native_relationship_json->>'cloid' cloid,
    native_relationship_json->>'role' role FROM orders WHERE attempt_id=?`).all(row.attempt_ref);
  for (const order of saved) {
    const identity = request.orders.find(identity => identity.cloid === order.cloid && identity.role === order.role);
    if (!identity) throw new TestnetEvidenceConflict();
    record_oid_owner(identity.cloid, z.string().parse(order.oid));
  }
  for (const observation of observations) {
    if (observation.kind !== "orders" || observation.source !== "rest_order_status") continue;
    for (const order of observation.orders) {
      if (order.source !== "rest_order_status" || order.lookup.kind !== "cloid") continue;
      const identity = request.orders.find(identity => identity.cloid === order.lookup.value);
      if (!identity) continue;
      if (order.fact.client_order_id !== identity.cloid) throw new TestnetEvidenceConflict();
      record_oid_owner(identity.cloid, order.fact.exchange_order_id);
    }
  }
  return oids_by_cloid;
}

type RestOrderStatus = Extract<OrderObservation, { source: "rest_order_status" }>;
type RecordLateOriginal = (observation: RestOrderStatus, observed_at: number) => void;

function record_testnet_late_original_if_new(db: DatabaseSync, row: Row, observation: RestOrderStatus, observed_at: number,
  prior: ObservedOrder, record: RecordLateOriginal) {
  const { fact } = observation;
  const saved = db.prepare(`SELECT content_json->>'$.fact.created_at_ms' created_at,
    content_json->>'$.fact.native_status' native_status,content_json->>'$.fact.exchange_updated_at' updated_at,
    content_json->>'$.fact.filled_quantity' quantity
    FROM context_records WHERE session_id=? AND account_id=? AND kind='observation' AND created_at>=?
      AND scope_json->>'attempt_ref'=? AND scope_json->>'binding_ref'=?
      AND source IN ('hyperliquid:testnet:rest_order_status','hyperliquid:testnet:protection_original')
      AND content_json->>'$.details.is_trigger'=1
      AND content_json->>'$.fact.exchange_order_id'=? AND content_json->>'$.fact.client_order_id'=?`)
    .all(row.session_ref, row.account_ref, row.sent_at, row.attempt_ref, row.binding_ref, fact.exchange_order_id, fact.client_order_id);
  const created_at = prior.protection_trigger ? prior.protection_trigger.original_created_at_ms ?? saved[0]?.created_at : prior.created_at;
  if (created_at !== undefined && fact.created_at_ms !== created_at) throw new TestnetEvidenceConflict();
  if (!saved.some(entry => entry.native_status === fact.native_status && entry.updated_at === fact.exchange_updated_at
    && entry.quantity === fact.filled_quantity)) record(observation, observed_at);
}

function record_testnet_order(db: DatabaseSync, row: Row, request: TestnetRequest, identity: TestnetOrderIdentity,
  observation: RestOrderStatus, observed_at: number, now: number, delivery: TestnetNoticeDelivery, record_late_original: RecordLateOriginal) {
  const { fact, details } = observation;
  const is_cancel = request.operation_key === "cancel";
  const is_protection = !is_cancel && identity.role !== "parent";
  const protection = is_protection ? details.protection_order : undefined;
  const expected_type = identity.role === "take_profit" ? "Take Profit Limit" : "Stop Limit";
  const triggered = protection?.kind === "triggered";
  const original_open = protection?.kind === "original" && fact.native_status === "open";
  const min_time = is_cancel ? 0 : row.sent_at - 2000;
  if (fact.created_at_ms < min_time || fact.client_order_id !== identity.cloid || fact.market !== request.market
    || fact.side !== identity.side || fact.quantity !== identity.quantity || fact.price !== identity.price || details.reduce_only !== identity.reduce_only
    || details.position_tpsl || (is_cancel && request.target.oid !== fact.exchange_order_id)) throw new TestnetEvidenceConflict();
  if (is_protection && (!protection || protection.kind === "unsupported"
    || (protection.order_type !== undefined && protection.order_type !== expected_type))) throw new TestnetEvidenceConflict();
  if (triggered ? fact.native_status !== "triggered" && fact.native_status !== "filled"
    : details.is_trigger !== !!identity.trigger_price || (identity.trigger_price && details.trigger_price !== identity.trigger_price)) {
    throw new TestnetEvidenceConflict();
  }
  const by_oid = db.prepare(`SELECT ${order_columns} FROM orders o JOIN context_records r ON r.id=o.last_observation_id
    WHERE o.account_id=? AND o.exchange_namespace='perp' AND o.exchange_order_id=?`).get(row.account_ref, fact.exchange_order_id);
  const by_identity = is_cancel ? [] : db.prepare(`SELECT id FROM orders
    WHERE attempt_id=? AND (native_relationship_json->>'role'=? OR native_relationship_json->>'cloid'=?)`)
    .all(row.attempt_ref, identity.role, identity.cloid);
  if (by_identity.length > 1
    || (by_identity[0] && by_identity[0].id !== by_oid?.id) || (is_cancel && by_oid?.id !== request.target.order_ref)
    || (by_oid && ((!is_cancel && by_oid.attempt_id !== row.attempt_ref) || by_oid.origin_session_id !== row.session_ref
      || by_oid.attribution_source !== "submission" || by_oid.role !== identity.role || by_oid.cloid !== identity.cloid))) {
    throw new TestnetEvidenceConflict();
  }
  const prior = by_oid ? observed_order.parse(by_oid) : undefined;
  const prior_trigger = prior?.protection_trigger;
  const activates = triggered && !prior_trigger;
  if (activates && prior) {
    // An original trigger constrains executions, and may be reported after activation was created.
    const precedes_prior = prior.native_status === "triggered" ? fact.exchange_updated_at < prior.exchange_updated_at
      : fact.created_at_ms < prior.exchange_updated_at;
    if (terminal_order.has(prior.status) || fact.created_at_ms < prior.created_at || precedes_prior
      || (prior.filled_quantity !== null && prior.filled_quantity !== "0")) throw new TestnetEvidenceConflict();
  }
  if (is_protection && prior && prior_trigger && !triggered) {
    // Original snapshots can constrain executions without replacing the saved state.
    const latest = fact.native_status === "triggered" ? prior.exchange_updated_at : prior.created_at;
    if ((!original_open && fact.native_status !== "triggered") || fact.exchange_updated_at > latest
      || fact.created_at_ms > prior.created_at) throw new TestnetEvidenceConflict();
    record_testnet_late_original_if_new(db, row, observation, observed_at, prior, record_late_original);
    return;
  }
  if (prior) {
    if ((!activates && prior.created_at !== fact.created_at_ms)
      || (fact.status === "rejected" && prior.filled_quantity !== null && prior.filled_quantity !== "0")
      || (prior.status === "rejected" && fact.filled_quantity !== null && fact.filled_quantity !== "0")) {
      throw new TestnetEvidenceConflict();
    }
    const quantity_change = prior.filled_quantity !== null && fact.filled_quantity !== null
      ? new TestnetDecimal(fact.filled_quantity).cmp(prior.filled_quantity) : 0;
    const same_time = fact.exchange_updated_at === prior.exchange_updated_at;
    if (protection?.kind === "original" && fact.native_status === "triggered"
      && (fact.exchange_updated_at < prior.exchange_updated_at || (same_time && terminal_order.has(prior.status)))) {
      record_testnet_late_original_if_new(db, row, observation, observed_at, prior, record_late_original);
      return;
    }
    if (original_open && (fact.exchange_updated_at < prior.exchange_updated_at
      || (same_time && (prior.native_status === "triggered" || terminal_order.has(prior.status) || quantity_change < 0)))) {
      record_testnet_late_original_if_new(db, row, observation, observed_at, prior, record_late_original);
      return;
    }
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
    if (!activates && same_time && prior.native_status === fact.native_status && prior.status === fact.status
      && (fact.filled_quantity === null || fact.filled_quantity === prior.filled_quantity)) return;
  }

  const trigger = activates ? { original_created_at_ms: prior?.created_at ?? null } : prior_trigger;
  const ref = record_testnet_evidence(db, row, "observation", "rest_order_status",
    { ...observation, protection_trigger: trigger }, now, observed_at);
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

const cumulative_snapshot = z.object({ oid: z.string(), cloid: z.string(), exchange_updated_at: z.int(), quantity: z.string() });
type CumulativeSnapshot = z.output<typeof cumulative_snapshot>;
const saved_fill = z.object({ exchange_fill_id: z.string(), price: z.string(), quantity: z.string(), executed_at: z.int() });
type Execution = z.output<typeof saved_fill>;

const protection_trigger_snapshot = cumulative_snapshot.omit({ quantity: true });
type OrderHistory = { snapshots: CumulativeSnapshot[]; first_original_trigger_at?: number; last_original_trigger_at?: number;
  last_original_open_at?: number; has_original_open_fill?: boolean };

function list_testnet_order_history_by_oid(db: DatabaseSync, row: Row) {
  // Use the session, kind, and creation range index to read this attempt's accepted history.
  const histories = new Map<string, OrderHistory>();
  const records = db.prepare(`SELECT content_json->>'$.fact.exchange_order_id' oid,content_json->>'$.fact.client_order_id' cloid,
    content_json->>'$.fact.exchange_updated_at' exchange_updated_at,content_json->>'$.fact.filled_quantity' quantity,
    content_json->>'$.details.is_trigger' is_trigger,content_json->>'$.fact.native_status' native_status
    FROM context_records WHERE session_id=? AND kind='observation' AND created_at>=? AND account_id=?
      AND scope_json->>'attempt_ref'=? AND scope_json->>'binding_ref'=?
      AND source IN ('hyperliquid:testnet:rest_order_status','hyperliquid:testnet:protection_original')
      AND (content_json->>'$.fact.filled_quantity' IS NOT NULL
        OR (content_json->>'$.details.is_trigger'=1 AND content_json->>'$.fact.native_status'='triggered'))
    ORDER BY exchange_updated_at`).all(row.session_ref, row.sent_at, row.account_ref, row.attempt_ref, row.binding_ref);
  for (const record of records) {
    const oid = z.string().parse(record.oid);
    const history = histories.get(oid) ?? { snapshots: [] };
    if (record.is_trigger === 1 && record.native_status === "triggered") {
      const triggered_at = protection_trigger_snapshot.parse(record).exchange_updated_at;
      history.first_original_trigger_at ??= triggered_at;
      history.last_original_trigger_at = triggered_at;
    } else if (record.quantity !== null) {
      const snapshot = cumulative_snapshot.parse(record);
      if (record.is_trigger === 1 && record.native_status === "open") {
        history.last_original_open_at = snapshot.exchange_updated_at;
        if (snapshot.quantity !== "0") history.has_original_open_fill = true;
      }
      history.snapshots.push(snapshot);
    }
    histories.set(oid, history);
  }
  return histories;
}

function get_testnet_fill_history_bounds(order: ObservedOrder, snapshots: readonly CumulativeSnapshot[], fills: readonly Execution[],
  execution_quantity: InstanceType<typeof TestnetDecimal>) {
  let first_gap_at: number | undefined;
  let previous_snapshot_at: number | undefined;
  let through_snapshot = new TestnetDecimal(0);
  let strictly_before = through_snapshot;
  let previous_cumulative = through_snapshot;
  let max_cumulative = through_snapshot;
  let quantity_lower_bound = TestnetDecimal.max(execution_quantity, order.filled_quantity ?? "0");
  let index = 0;
  let fill = fills[index];
  for (const { cloid, exchange_updated_at, quantity } of snapshots) {
    if (cloid !== order.cloid) throw new TestnetEvidenceConflict(order);
    // A fill at the snapshot timestamp can close a gap without creating an excess conflict.
    if (exchange_updated_at !== previous_snapshot_at) {
      previous_cumulative = max_cumulative;
      while (fill && fill.executed_at < exchange_updated_at) {
        through_snapshot = through_snapshot.plus(fill.quantity);
        fill = fills[++index];
      }
      strictly_before = through_snapshot;
      while (fill && fill.executed_at === exchange_updated_at) {
        through_snapshot = through_snapshot.plus(fill.quantity);
        fill = fills[++index];
      }
      previous_snapshot_at = exchange_updated_at;
    }
    const cumulative = new TestnetDecimal(quantity);
    if (cumulative.lt(previous_cumulative) || strictly_before.gt(cumulative)) throw new TestnetEvidenceConflict(order);
    max_cumulative = TestnetDecimal.max(max_cumulative, cumulative);
    if (through_snapshot.lt(cumulative)) first_gap_at ??= exchange_updated_at;
    // The earlier snapshot and strictly later executions prove disjoint quantities.
    const after_snapshot = execution_quantity.minus(through_snapshot);
    quantity_lower_bound = TestnetDecimal.max(quantity_lower_bound, after_snapshot.plus(cumulative));
  }
  return { first_gap_at, quantity_lower_bound };
}

function get_testnet_protection_fill_support(executions: Execution[], new_ids: ReadonlySet<string>, parent_fills: readonly Execution[]) {
  executions.sort((a, b) => a.executed_at - b.executed_at);
  const batches: { start: number; end: number; available: InstanceType<typeof TestnetDecimal>;
    required: InstanceType<typeof TestnetDecimal> }[] = [];
  let parent_index = 0;
  let parent_quantity = new TestnetDecimal(0);
  let saved_quantity = new TestnetDecimal(0);
  let new_quantity = new TestnetDecimal(0);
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
  let remaining = new TestnetDecimal(Infinity);
  for (const batch of batches.reverse()) {
    remaining = TestnetDecimal.min(remaining, batch.available);
    // Required includes earlier candidates even when their own batch stays pending.
    if (batch.required.gt(remaining)) continue;
    for (const { exchange_fill_id } of executions.slice(batch.start, batch.end)) {
      if (new_ids.has(exchange_fill_id)) verified_new_ids.add(exchange_fill_id);
    }
  }
  return { verified_new_ids };
}

function get_testnet_execution_quantity(fills: readonly Pick<Execution, "quantity">[]) {
  return fills.reduce((quantity, fill) => quantity.plus(fill.quantity), new TestnetDecimal(0));
}

function get_testnet_fill_evidence(db: DatabaseSync, row: Row, order: ObservedOrder, identity: TestnetOrderIdentity,
  evidence: readonly FillEvidence[], history: OrderHistory | undefined, parent_created_at?: number) {
  const earliest_fill = Math.max(order.created_at, history?.last_original_trigger_at ?? 0, parent_created_at ?? 0);
  if ((order.protection_trigger && ((history?.last_original_open_at ?? 0) > order.created_at || history?.has_original_open_fill))
    || (parent_created_at !== undefined && history?.snapshots.some(snapshot =>
      snapshot.exchange_updated_at < parent_created_at && snapshot.quantity !== "0"))) {
    throw new TestnetEvidenceConflict(order);
  }
  const fills = new Map<string, FillFact>();
  const new_fills: FillEvidence[] = [];
  for (const entry of evidence) {
    const { fact: fill } = entry;
    const prior = fills.get(fill.exchange_fill_id);
    if (prior && JSON.stringify(prior) === JSON.stringify(fill)) continue;
    if (prior && (prior.exchange_order_id === order.exchange_order_id || fill.exchange_order_id === order.exchange_order_id)) {
      throw new TestnetEvidenceConflict(order);
    }
    fills.set(fill.exchange_fill_id, fill);
    if (fill.exchange_order_id !== order.exchange_order_id) continue;
    if (fill.side !== identity.side) throw new TestnetEvidenceConflict(order);
    const existing = db.prepare(`SELECT f.order_id, r.content_json FROM fills f JOIN context_records r ON r.id=f.observation_id
      WHERE f.account_id=? AND f.exchange_namespace='perp' AND f.exchange_fill_id=?`).get(row.account_ref, fill.exchange_fill_id);
    if (!existing) new_fills.push(entry);
    else if (existing.order_id !== order.id || existing.content_json !== JSON.stringify(fill)) throw new TestnetEvidenceConflict(order);
  }
  const saved = db.prepare("SELECT exchange_fill_id,price,quantity,executed_at FROM fills WHERE order_id=?")
    .all(order.id).map(fill => saved_fill.parse(fill));
  const executions = [...saved, ...new_fills.map(({ fact }) => fact)];
  const terminal = terminal_order.has(order.status);
  let total = new TestnetDecimal(0);
  let before_snapshot = new TestnetDecimal(0);
  for (const { exchange_fill_id, executed_at, price, quantity } of executions) {
    const duplicate = fills.get(exchange_fill_id);
    const fill_price = new TestnetDecimal(price);
    if ((duplicate && duplicate.exchange_order_id !== order.exchange_order_id) || executed_at < earliest_fill
      || (terminal && executed_at > order.exchange_updated_at)
      || (identity.side === "buy" ? fill_price.gt(identity.price) : fill_price.lt(identity.price))) {
      throw new TestnetEvidenceConflict(order);
    }
    total = total.plus(quantity);
    // Independent reads can see executions in the same millisecond or after the status timestamp.
    if (executed_at < order.exchange_updated_at) before_snapshot = before_snapshot.plus(quantity);
  }
  if (total.gt(order.quantity) || (order.snapshot_filled_quantity !== null && before_snapshot.gt(order.snapshot_filled_quantity))) {
    throw new TestnetEvidenceConflict(order);
  }
  executions.sort((a, b) => a.executed_at - b.executed_at);
  const bounds = get_testnet_fill_history_bounds(order, history?.snapshots ?? [], executions, total);
  if (order.status === "rejected" && !bounds.quantity_lower_bound.isZero()) throw new TestnetEvidenceConflict(order);
  return { total, ...bounds, new_fills, executions };
}

function record_testnet_fill(db: DatabaseSync, row: Row, order: ObservedOrder, fill: FillFact, observed_at: number, now: number) {
  const ref = record_testnet_evidence(db, row, "observation", "rest_fills", fill, now, observed_at);
  const fill_ref = randomUUID();
  db.prepare(`INSERT INTO fills (id,account_id,exchange_namespace,exchange_fill_id,order_id,origin_session_id,attribution_source,
    price,quantity,fee,fee_asset,observation_id,executed_at,recorded_at)
    VALUES (?,?,'perp',?,?,?,'submission',?,?,?,?,?,?,?)`).run(fill_ref, row.account_ref, fill.exchange_fill_id, order.id,
    row.session_ref, fill.price, fill.quantity, fill.fee, fill.fee_asset, ref, fill.executed_at, now);
  return fill_ref;
}

function record_testnet_fill_conflict(db: DatabaseSync, row: Row, evidence: readonly FillEvidence[], error: TestnetEvidenceConflict, now: number) {
  const { order } = error;
  if (evidence.length === 0 && !(error instanceof TestnetProtectionQuantityConflict)) return;
  // Compare full facts so a conflicting version of a saved fill stays available for review.
  const fill_ids = [...new Set(evidence.map(({ fact }) => fact.exchange_fill_id))];
  const recorded = new Set(db.prepare(`SELECT r.content_json fact FROM fills f JOIN context_records r ON r.id=f.observation_id
    WHERE f.account_id=? AND f.exchange_namespace='perp' AND f.exchange_fill_id IN (SELECT value FROM json_each(?))
    UNION ALL SELECT entry.value->'$.fact' FROM context_records r, json_each(r.content_json,'$.fills') entry
    WHERE r.session_id=? AND r.kind='observation' AND r.source='hyperliquid:testnet:fill_conflict' AND r.scope_json->>'attempt_ref'=?`)
    .all(row.account_ref, JSON.stringify(fill_ids), row.session_ref, row.attempt_ref).map(record => record.fact));
  const fills = evidence.filter(({ fact }) => !recorded.has(JSON.stringify(fact)));
  const quantity_conflict = error instanceof TestnetProtectionQuantityConflict ? error.quantities : undefined;
  if (fills.length === 0 && !quantity_conflict) return;
  const order_evidence = order && { exchange_order_id: order.exchange_order_id, native_status: order.native_status,
    exchange_updated_at: order.exchange_updated_at, snapshot_filled_quantity: order.snapshot_filled_quantity };
  record_testnet_evidence(db, row, "observation", "fill_conflict", { ...order_evidence, quantity_conflict, fills }, now);
}

function list_unverified_testnet_fills(db: DatabaseSync, row: Row, evidence: readonly FillEvidence[]) {
  if (evidence.length === 0) return [];
  const oids = [...new Set(evidence.map(({ fact }) => fact.exchange_order_id))];
  const known = new Set(db.prepare(`SELECT exchange_order_id FROM orders WHERE account_id=? AND exchange_namespace='perp'
    AND exchange_order_id IN (SELECT value FROM json_each(?))`).all(row.account_ref, JSON.stringify(oids))
    .map(order => order.exchange_order_id));
  return evidence.filter(({ fact }) => !known.has(fact.exchange_order_id));
}

function get_testnet_cancel_outcome(db: DatabaseSync, row: Row, order: ObservedOrder, target_verified: boolean) {
  const receipt = db.prepare(`SELECT content_json->>'state' state FROM context_records
    WHERE id=? AND source='hyperliquid:testnet:submission' AND content_json->>'kind'='cancel_report'`).get(row.receipt_record_id);
  if (order.status === "cancelled" && order.native_status === "canceled") {
    if (receipt?.state === "rejected") return "failed";
    // The status timestamp is on the exchange clock. An overlap with local dispatch leaves causality unresolved.
    return receipt?.state === "acknowledged" && order.observed_at >= row.sent_at && order.exchange_updated_at > row.sent_at
      ? "succeeded" : "unknown";
  }
  if (terminal_order.has(order.status) || (receipt?.state === "rejected" && (target_verified || row.status === "failed"))) return "failed";
  return "unknown";
}

function apply_testnet_observations(db: DatabaseSync, row: Row, request: TestnetRequest, observations: Observation[],
  fills: readonly FillEvidence[], coverage: HistoryCoverage | undefined, has_prior_fill_evidence_gap: boolean,
  now: number, delivery: TestnetNoticeDelivery, record_late_original: RecordLateOriginal) {
  const identities = request.operation_key === "place" ? request.orders : [request.target.identity];
  const oids = request.operation_key === "place" ? get_testnet_order_oids_by_cloid(db, row, request, observations) : undefined;
  let target_verified = false;
  for (const identity of identities) {
    const matches = observations.flatMap(entry => entry.kind === "orders" && entry.source === "rest_order_status"
      ? entry.orders.filter(found => found.source === "rest_order_status" && found.lookup.kind === "cloid" && found.lookup.value === identity.cloid)
        .map(found => ({ found, observed_at: entry.observed_at_ms })) : []);
    const [match] = matches;
    if (matches.length > 1) throw new TestnetEvidenceConflict();
    if (match?.found.source === "rest_order_status") {
      record_testnet_order(db, row, request, identity, match.found, match.observed_at, now, delivery, record_late_original);
      if (request.operation_key === "cancel") target_verified = true;
    }
  }
  const saved = list_testnet_observed_orders(db, row, request);
  const parent = saved.find(order => order.role === "parent");
  const matched = identities.map(identity => ({ identity,
    order: saved.find(candidate => candidate.role === identity.role && candidate.cloid === identity.cloid) }));
  const has_protection = identities.length > 1;
  const histories = has_protection ? list_testnet_order_history_by_oid(db, row) : undefined;
  if (has_protection && parent) {
    const parent_rejected = parent.status === "rejected";
    for (const { identity, order } of matched) {
      if (identity.role === "parent") continue;
      const oid = oids?.get(identity.cloid);
      const history = oid === undefined ? undefined : histories?.get(oid);
      const first_activation = Math.min(order?.protection_trigger ? order.created_at : Infinity, history?.first_original_trigger_at ?? Infinity);
      if (first_activation < parent.created_at
        || (oid !== undefined && fills.some(({ fact }) => fact.exchange_order_id === oid
          && (parent_rejected || fact.executed_at < parent.created_at)))
        || (parent_rejected && order && (first_activation !== Infinity
          || history?.snapshots.some(snapshot => snapshot.quantity !== "0")
          || (order.filled_quantity !== null && order.filled_quantity !== "0")
          || db.prepare("SELECT 1 FROM fills WHERE order_id=? LIMIT 1").get(order.id)))) {
        throw new TestnetEvidenceConflict(order);
      }
    }
  }
  const pending_fills: FillEvidence[] = [];
  const parent_unknown = !parent || parent.status === "unknown";
  const checked_orders = matched.map(entry => {
    const { identity, order } = entry;
    const history = order && histories?.get(order.exchange_order_id);
    const checked = order && get_testnet_fill_evidence(db, row, order, identity, fills, history,
      identity.role === "parent" ? undefined : parent?.created_at);
    return { ...entry, history, checked };
  });
  const checked_parent = checked_orders.find(({ identity }) => identity.role === "parent")?.checked;
  const parent_fills = parent_unknown ? [] : checked_parent?.executions ?? [];
  const child_oid_set = new Set(identities.filter(identity => identity.role !== "parent").flatMap(identity => {
    const oid = oids?.get(identity.cloid);
    return oid === undefined ? [] : [oid];
  }));
  const child_orders = checked_orders.filter(({ identity }) => identity.role !== "parent");
  const child_fills = child_orders.flatMap(({ checked }) => checked?.executions ?? []);
  const new_child_ids = new Set(child_orders.flatMap(({ checked }) => checked?.new_fills.map(({ fact }) => fact.exchange_fill_id) ?? []));
  const matched_child_oids = new Set(child_orders.flatMap(({ order }) => order ? [order.exchange_order_id] : []));
  const unlinked_child_fills = fills.filter(({ fact }) => child_oid_set.has(fact.exchange_order_id) && !matched_child_oids.has(fact.exchange_order_id));
  if (request.operation_key === "place" && has_protection) {
    const submitted_quantity = request.orders[0]?.quantity ?? "0";
    const terminal_quantity = parent && terminal_order.has(parent.status) ? parent.snapshot_filled_quantity : null;
    const limit = TestnetDecimal.min(submitted_quantity, terminal_quantity ?? submitted_quantity);
    if (checked_parent?.quantity_lower_bound.gt(limit)) {
      throw new TestnetProtectionQuantityConflict(parent,
        { parent_limit: limit.toFixed(), parent_quantity: checked_parent.quantity_lower_bound.toFixed() });
    }
    const known_child_quantity = child_orders.reduce((total, { checked }) => total.plus(checked?.quantity_lower_bound ?? "0"),
      get_testnet_execution_quantity(unlinked_child_fills.map(({ fact }) => fact)));
    if (known_child_quantity.gt(limit)) {
      throw new TestnetProtectionQuantityConflict(parent, { parent_limit: limit.toFixed(), child_quantity: known_child_quantity.toFixed() });
    }
    for (const { identity, order, checked } of child_orders) {
      if (checked?.quantity_lower_bound.gt(identity.quantity)) {
        throw new TestnetProtectionQuantityConflict(order,
          { child_limit: identity.quantity, child_quantity: checked.quantity_lower_bound.toFixed() });
      }
    }
  }
  const unverified_child_times = new Set<number>();
  for (const { fact } of unlinked_child_fills) {
    child_fills.push(fact);
    new_child_ids.add(fact.exchange_fill_id);
    unverified_child_times.add(fact.executed_at);
  }
  const support = get_testnet_protection_fill_support(child_fills, new_child_ids, parent_fills);
  const covered_through = coverage?.complete ? coverage.through : undefined;
  let complete = covered_through !== undefined && support.saved_gap_at === undefined;
  let first_gap_at = support.saved_gap_at ?? Infinity;
  const verified_fills: { order: ObservedOrder; role: TestnetOrderIdentity["role"]; entry: FillEvidence }[] = [];
  const orders = checked_orders.map(({ identity, order, history, checked }) => {
    const { role } = identity;
    if (!order || !checked) {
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
    const gap_at = deferred && history?.snapshots.length
      ? get_testnet_fill_history_bounds(order, history.snapshots, verified, total).first_gap_at : checked.first_gap_at;
    if (gap_at !== undefined) first_gap_at = Math.min(first_gap_at, gap_at);
    const status_covered = order.exchange_updated_at <= (covered_through ?? -1);
    // Testnet cancelled snapshots lack an independently verified final cumulative quantity.
    complete &&= status_covered && (order.status === "rejected" || (order.status === "filled" && total.eq(order.quantity)));
    return { role, oid: order.exchange_order_id, status: order.status, verified_fill_quantity: total.toFixed() };
  });
  // Keep parent notices first, then record eligible child executions in exchange-time order.
  for (const { order, role, entry: { fact, observed_at_ms } } of verified_fills.sort((a, b) =>
    Number(b.role === "parent") - Number(a.role === "parent") || a.entry.fact.executed_at - b.entry.fact.executed_at)) {
    const fill_ref = record_testnet_fill(db, row, order, fact, observed_at_ms, now);
    if (order.attempt_id) enqueue_testnet_notice_if_current(db, delivery, order.attempt_id, fill_ref,
      { kind: "fill", role, quantity: fact.quantity, price: fact.price }, now);
  }
  const unowned_fills: FillEvidence[] = [];
  if (matched.some(({ order }) => !order)) {
    for (const entry of list_unverified_testnet_fills(db, row, fills)) {
      (child_oid_set.has(entry.fact.exchange_order_id) ? pending_fills : unowned_fills).push(entry);
    }
  }
  for (const { fact } of pending_fills) first_gap_at = Math.min(first_gap_at, fact.executed_at);
  const pending_fills_truncated = unowned_fills.length > max_pending_fills;
  const retained_unowned_fills = unowned_fills.slice(0, max_pending_fills);
  const available_pending_slots = max_pending_fills - retained_unowned_fills.length;
  const can_evaluate_rejections = coverage !== undefined && !has_prior_fill_evidence_gap && !pending_fills_truncated
    && has_protection && oids?.size === identities.length;
  const rejections = can_evaluate_rejections ? matched.flatMap(({ identity: { role }, order }) =>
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
  const protection = has_rejected_protection ? "insufficient" : has_protection ? "unknown" : "not_requested";
  const evidence = { orders, protection };
  const state = parent_unknown ? "unknown"
    : request.operation_key === "cancel" ? get_testnet_cancel_outcome(db, row, parent, target_verified)
    : parent.status === "rejected" ? "failed" : "succeeded";
  return { state, complete: state !== "unknown" && complete, evidence, pending_fills_truncated,
    pending_fills: pending_fills.slice(0, available_pending_slots).concat(retained_unowned_fills),
    deferred_child_fills: pending_fills.slice(available_pending_slots) } as const;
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
    p.execution_json->>'attempt_ref'=j.attempt_id AND p.execution_json->>'history_complete'=0 incomplete_history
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
  const pages = envelopes.filter(envelope => envelope.source === "rest_fills" && envelope.observed_at_ms >= history.through_ms);
  const [page] = pages;
  let fills;
  if (page && pages.length === 1) {
    try { fills = parse_testnet_fill_page(request.scope, page, history); } catch { /* Retry the same range. */ }
  }
  const next_history = fills ? advance_testnet_history_range(history, fills.saturated) : history;
  const saturated_page = fills?.saturated === true && history.start_ms === history.end_ms;
  const saturated_millisecond = progress.saturated_millisecond === true || saturated_page;
  let first_saturated_ms = progress.first_saturated_ms;
  // A legacy saturation flag alone cannot locate the end of the contiguous prefix.
  if (saturated_page && (!progress.saturated_millisecond || first_saturated_ms !== undefined)) {
    first_saturated_ms = Math.min(first_saturated_ms ?? history.start_ms, history.start_ms);
  }
  // The cursor can advance across a saturated millisecond, but the continuous prefix stops before it.
  const prefix_through = saturated_millisecond ? (first_saturated_ms ?? 0) - 1
    : (fills && !fills.saturated ? history.end_ms : history.start_ms - 1);
  const coverage = prefix_through >= fills_since
    ? { through: prefix_through, complete: !saturated_millisecond && next_history === undefined } : undefined;
  const page_fills = fills?.observation.fills.map(fact => ({ fact, observed_at_ms: fills.observation.observed_at_ms })) ?? [];
  // Attributed children can outlive the bounded job buffer while awaiting parent executions.
  const retained_child_fills = new Map<string, FillEvidence>();
  if (request.operation_key === "place" && request.orders.length > 1 && progress.reason !== "conflict") {
    const records = db.prepare(`SELECT content_json->'$.fills' fills FROM context_records WHERE session_id=? AND kind='observation'
      AND created_at>=? AND account_id=? AND scope_json->>'attempt_ref'=? AND scope_json->>'binding_ref'=?
      AND source='hyperliquid:testnet:deferred_child_fills'`).all(row.session_ref, row.sent_at, row.account_ref, row.attempt_ref, row.binding_ref);
    for (const record of records) {
      for (const entry of fill_evidence.array().parse(JSON.parse(z.string().parse(record.fills)))) {
        retained_child_fills.set(JSON.stringify(entry.fact), entry);
      }
    }
  }
  const distinct = new Map<string, FillEvidence>();
  for (const entry of [...progress.pending_fills ?? [], ...retained_child_fills.values(), ...page_fills]) {
    const key = JSON.stringify(entry.fact);
    if (!distinct.has(key)) distinct.set(key, entry);
  }
  const evidence = [...distinct.values()];
  let fill_evidence_truncated = progress.fill_evidence_truncated === true
    || (history.start_ms > fills_since && progress.pending_fills === undefined);
  let pending_fills: FillEvidence[] = [];
  let result;
  let conflict = false;
  const late_originals: (() => void)[] = [];
  const record_late_original: RecordLateOriginal = (observation, observed_at) => {
    const record = () => record_testnet_evidence(db, row, "observation", "protection_original", observation, now, observed_at);
    record();
    late_originals.push(record);
  };
  db.exec("SAVEPOINT testnet_evidence");
  try {
    if (progress.reason === "conflict") throw new TestnetEvidenceConflict();
    result = apply_testnet_observations(db, row, request, observations, evidence, coverage,
      legacy_fill_evidence_gap || fill_evidence_truncated || saturated_millisecond, now, delivery, record_late_original);
    fill_evidence_truncated ||= result.pending_fills_truncated;
    pending_fills = result.pending_fills;
    const deferred = result.deferred_child_fills.filter(({ fact }) => !retained_child_fills.has(JSON.stringify(fact)));
    if (deferred.length > 0) record_testnet_evidence(db, row, "observation", "deferred_child_fills", { fills: deferred }, now);
    db.exec("RELEASE testnet_evidence");
  } catch (error) {
    db.exec("ROLLBACK TO testnet_evidence; RELEASE testnet_evidence");
    if (!(error instanceof TestnetEvidenceConflict)) throw error;
    conflict = true;
    for (const record of late_originals) record();
    record_testnet_fill_conflict(db, row, evidence, error, now);
    const saved = list_testnet_observed_orders(db, row, request);
    const identities = request.operation_key === "place" ? request.orders : [request.target.identity];
    const orders = saved.length === 0 ? [] : identities.map(({ role, cloid }) => {
      const order = saved.find(candidate => candidate.role === role && candidate.cloid === cloid);
      if (!order) return { role, status: "unknown" };
      const executions = db.prepare("SELECT exchange_fill_id,price,quantity,executed_at FROM fills WHERE order_id=?")
        .all(order.id).map(fill => saved_fill.parse(fill));
      return { role, oid: order.exchange_order_id, status: order.status, verified_fill_quantity: get_testnet_execution_quantity(executions).toFixed() };
    });
    result = { state: "unknown", complete: false, evidence: { orders,
      protection: request.operation_key === "place" && request.orders.length > 1 ? "unknown" : "not_requested" } } as const;
  }
  const has_fill_evidence_gap = legacy_fill_evidence_gap || fill_evidence_truncated;
  const review = conflict || has_fill_evidence_gap || (result.state === "unknown" && row.attempts >= 2);
  if (review) {
    const reason = conflict ? "conflict" : "insufficient_evidence";
    const recorded_review = db.prepare(`SELECT 1 FROM context_records WHERE account_id=? AND session_id=?
      AND source='hyperliquid:testnet:manual_review' AND scope_json->>'attempt_ref'=? AND content_json->>'reason'=?`)
      .get(row.account_ref, row.session_ref, row.attempt_ref, reason);
    if (!recorded_review) record_testnet_evidence(db, row, "observation", "manual_review", { reason }, now);
    if (row.manual_review_requested_at === null) {
      enqueue_testnet_notice_if_current(db, delivery, row.attempt_ref, reason, { kind: "manual_review", reason }, now);
    }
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
  const done = result.complete && !has_fill_evidence_gap;
  const summary = JSON.stringify({ attempt_ref: row.attempt_ref, network: "TESTNET", state: conflict ? "conflict" : result.state,
    ...result.evidence, history_complete: done });
  db.prepare("UPDATE proposal_items SET execution_json=? WHERE id=? AND execution_json IS NOT ?")
    .run(summary, row.item_ref, summary);
  const delay = result.state === "unknown" ? Math.min(30_000, 500 * 2 ** Math.min(row.attempts, 6)) : 1000;
  // Commit the cursor and its pending evidence together so a retry sees both or neither.
  const next_progress: z.infer<typeof reconciliation_progress> = {
    evidence_version: fill_evidence_version,
    history: conflict ? history : next_history,
    saturated_millisecond: saturated_millisecond || undefined,
    first_saturated_ms,
    pending_fills: pending_fills.length > 0 || next_history || result.state === "unknown" ? pending_fills : undefined,
    fill_evidence_truncated: fill_evidence_truncated || undefined,
    legacy_fill_evidence_gap: legacy_fill_evidence_gap || undefined,
    reason: conflict ? "conflict" : !fills ? "missing_fill_page" : saturated_millisecond ? "saturated_fill_millisecond" :
      has_fill_evidence_gap ? "unretained_fill_evidence" : result.state === "unknown" ? "unknown" : undefined,
  };
  require_testnet_update(db.prepare(`UPDATE jobs SET status=?,available_at=?,finished_at=?,attempts=?,error_json=? WHERE id=? AND status='queued'`)
    .run(done ? "succeeded" : "queued", now + delay, done ? now : null, result.state === "unknown" ? row.attempts + 1 : 0,
      done ? null : JSON.stringify(next_progress), row.job_ref));
  return undefined;
}

export const testnet_reconciliation_operations = {
  get_testnet_reconciliation: define_operation("read", testnet_read_access, get_testnet_reconciliation),
  apply_testnet_reconciliation: define_operation("write", apply, apply_testnet_reconciliation),
};
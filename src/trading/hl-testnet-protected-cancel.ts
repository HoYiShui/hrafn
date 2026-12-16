import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { nonnegative_decimal, positive_decimal } from "../adapters/exchanges/hyperliquid/native.js";
import { native_order_status, type OrderObservation } from "../adapters/exchanges/hyperliquid/observations.js";
import { native_id, order_lookup } from "../adapters/exchanges/hyperliquid/scope.js";
import { testnet_job, type TestnetReadAccess } from "../contracts/hl-testnet.js";
import { TestnetDecimal } from "./hl-testnet-grant.js";
import { enqueue_testnet_notice_if_current, record_testnet_manual_review_if_new, type TestnetNoticeDelivery } from "./hl-testnet-notices.js";
import { get_testnet_saved_fill_bounds, has_unresolved_testnet_protection_type, list_testnet_order_snapshots_by_oid,
  type OrderSnapshot } from "./hl-testnet-order-evidence.js";
import { protected_cancel_basis, protected_parent_anchor, record_testnet_evidence, testnet_order_identity, testnet_request,
  type ProtectedCancelBasis, type TestnetAttemptScope, type TestnetOrderIdentity, type TestnetRequest } from "./hl-testnet-records.js";

export const testnet_terminal_status = z.enum(["filled", "cancelled", "rejected"]);
export const testnet_target_status = z.enum(["open", "partially_filled", ...testnet_terminal_status.options]);

export const protected_parent_cancel_warning = "按 Hyperliquid 官方说明，父单部分成交时附属 TP/SL 尚未放置。主动撤余会使已成交部分失去附属保护，交易所会取消所有附属 TP/SL。保证金不足取消则按父单全成处理。各目标实际状态须独立查询。";
export const protected_leg_cancel_warning = "仅撤销这一保护子单。该腿可能停止提供保护，其余订单状态、成交和覆盖量须独立核对。";

export function get_protected_cancel_warning(basis: ProtectedCancelBasis) {
  return basis.identity.role === "parent" ? protected_parent_cancel_warning : protected_leg_cancel_warning;
}

export function get_previous_testnet_cancel(db: DatabaseSync, account_ref: string, order_ref: string) {
  const row = db.prepare(`SELECT a.id attempt_ref,
    CASE WHEN a.status='failed' AND a.reconciliation_outcome='failed' THEN a.id END failed_attempt_ref
    FROM order_attempts a WHERE a.account_id=? AND a.operation_key='cancel'
      AND a.request_json->>'mode'='hyperliquid_testnet' AND a.request_json->>'$.target.order_ref'=?
      AND (a.sent_at IS NOT NULL OR a.status IN ('running','response_lost','succeeded'))
    ORDER BY (a.status IN ('running','response_lost','succeeded')) DESC,a.rowid DESC LIMIT 1`).get(account_ref, order_ref);
  // A submission receipt can arrive late. Only the persisted reconciliation outcome establishes failure.
  return row && z.object({ attempt_ref: z.uuid(), failed_attempt_ref: z.uuid().nullable() }).parse(row);
}

export function has_testnet_protected_cancel_receipt(db: DatabaseSync, placement: TestnetAttemptScope & { sent_at: number },
  request: Extract<TestnetRequest, { operation_key: "place" }>, identity: TestnetOrderIdentity,
  { oid, cloid, created_at }: Pick<OrderSnapshot, "oid" | "cloid" | "created_at">, cancel_ref?: string) {
  if (identity.role === "parent" || request.orders.length < 2 || cloid !== identity.cloid) return false;
  // Registration sets sent_at before dispatch. Only a recognized exchange reply proves this cancel reached the exchange.
  const received = db.prepare(`SELECT a.request_json FROM orders o
    JOIN order_attempts a ON a.request_json->>'$.target.order_ref'=o.id
    JOIN context_records r ON r.id=a.receipt_record_id AND r.account_id=a.account_id AND r.session_id=a.session_id
      AND r.scope_json->>'attempt_ref'=a.id AND r.scope_json->>'binding_ref'=a.binding_id
    WHERE o.attempt_id=? AND o.account_id=? AND o.origin_session_id=? AND o.exchange_namespace='perp'
      AND o.attribution_source='submission' AND o.exchange_order_id=?
      AND o.native_relationship_json->>'cloid'=? AND o.native_relationship_json->>'role'=?
      AND a.account_id=o.account_id AND a.session_id=o.origin_session_id AND a.binding_id=? AND a.operation_key='cancel'
      AND a.request_json->>'$.target.protection.attempt_ref'=o.attempt_id AND (? IS NULL OR a.id=?)
      AND a.sent_at>=? AND a.sent_at<=? AND (a.finished_at IS NULL OR a.finished_at>=?)
      AND r.kind='receipt' AND r.source='hyperliquid:testnet:submission' AND r.observed_at>=a.sent_at
      AND r.content_json->>'kind'='cancel_report' AND r.content_json->>'state' IN ('acknowledged','rejected')`)
    .all(placement.attempt_ref, placement.account_ref, placement.session_ref, oid, identity.cloid, identity.role,
      placement.binding_ref, cancel_ref ?? null, cancel_ref ?? null, placement.sent_at, created_at, created_at);
  return received.some(row => {
    const parsed = testnet_request.safeParse(JSON.parse(z.string().parse(row.request_json)));
    if (!parsed.success || parsed.data.operation_key !== "cancel") return false;
    const cancel = parsed.data;
    const { target } = cancel;
    const basis = target.protection;
    return basis !== undefined && target.filled_quantity !== undefined && target.oid === oid
      && cancel.market === request.market && isDeepStrictEqual(cancel.scope, request.scope)
      && basis.action_hash === request.action_hash && basis.read_revision === request.read_revision
      && cancel.read_revision === request.read_revision && created_at >= basis.updated_at
      && isDeepStrictEqual(target.identity, identity) && isDeepStrictEqual(basis.identity, identity);
  });
}

type RestOrder = Extract<OrderObservation, { source: "rest_order_status" }>;
type CancelOrderFact = Pick<RestOrder["fact"], "exchange_order_id" | "client_order_id" | "price" | "quantity" | "side"
  | "filled_quantity" | "status" | "native_status"> & { created_at_ms: number; exchange_updated_at: number };

type CancelOrderDetails = Omit<RestOrder["details"], "protection_order"> & {
  protection_order?: { kind: "original" | "triggered" | "triggered_missing_type" | "unsupported"; order_type?: string | undefined } | undefined;
};

type ProtectedOrder = { fact: CancelOrderFact; details: CancelOrderDetails };

function is_protected_order_identity({ fact, details }: ProtectedOrder, expected: TestnetOrderIdentity, oid: string) {
  return fact.exchange_order_id === oid && fact.client_order_id === expected.cloid && fact.price === expected.price
    && fact.quantity === expected.quantity && fact.side === expected.side && details.reduce_only === expected.reduce_only
    && !details.position_tpsl;
}

export function is_compatible_testnet_protection_type(shape: CancelOrderDetails["protection_order"],
  role: Exclude<TestnetOrderIdentity["role"], "parent">, { allow_missing_type = false } = {}) {
  if (!shape || shape.kind === "unsupported") return false;
  const expected = role === "take_profit" ? "Take Profit Limit" : "Stop Limit";
  return shape.order_type === expected || (allow_missing_type && shape.kind === "original" && shape.order_type === undefined);
}

export function is_protected_cancel_order(order: ProtectedOrder, expected: TestnetOrderIdentity, oid: string, created_at: number,
  options: { allow_missing_type?: boolean } = {}) {
  const { fact, details } = order;
  if (!is_protected_order_identity(order, expected, oid) || fact.created_at_ms !== created_at) return false;
  if (expected.role === "parent") {
    return !details.is_trigger && details.trigger_price === "0" && !details.protection_order;
  }
  const shape = details.protection_order;
  return details.is_trigger && details.trigger_price === expected.trigger_price && details.children.length === 0
    && shape?.kind === "original" && is_compatible_testnet_protection_type(shape, expected.role, options)
    && (fact.filled_quantity === "0" || (fact.filled_quantity === null && testnet_terminal_status.safeParse(fact.status).success));
}

export function is_untyped_testnet_protection_conversion(order: ProtectedOrder, identity: TestnetOrderIdentity, oid: string,
  earliest_activation: number) {
  const { fact, details } = order;
  return identity.role !== "parent" && details.protection_order?.kind === "triggered_missing_type"
    && is_protected_order_identity(order, identity, oid) && fact.created_at_ms >= earliest_activation
    && (fact.native_status === "triggered" || fact.native_status === "filled");
}

export function is_protected_cancel_conversion(order: ProtectedOrder, oid: string,
  { identity, created_at, updated_at }: Pick<ProtectedCancelBasis, "identity" | "created_at" | "updated_at">,
  { allow_resting_limit = false } = {}) {
  const { fact, details } = order;
  if (identity.role === "parent" || !is_protected_order_identity(order, identity, oid) || details.children.length !== 0
    || fact.exchange_updated_at < updated_at) return false;
  const shape = details.protection_order;
  if (!is_compatible_testnet_protection_type(shape, identity.role, { allow_missing_type: true })) return false;
  if (shape?.kind === "triggered") {
    return !details.is_trigger && details.trigger_price === "0" && fact.created_at_ms >= updated_at
      && (fact.native_status === "triggered" || testnet_terminal_status.safeParse(fact.status).success
        || (allow_resting_limit && fact.native_status === "open"));
  }
  return shape?.kind === "original" && fact.native_status === "triggered" && fact.created_at_ms === created_at
    && details.is_trigger && details.trigger_price === identity.trigger_price;
}

const observed_target_status = testnet_target_status.or(z.literal("unknown"));
const saved_observation = z.object({ fact: z.object({ account_id: z.uuid(), market: z.string(), exchange_namespace: z.literal("perp"),
  exchange_order_id: native_id, client_order_id: z.string(), price: positive_decimal, quantity: positive_decimal,
  filled_quantity: nonnegative_decimal.nullable(), remaining_quantity: nonnegative_decimal, side: z.enum(["buy", "sell"]),
  status: observed_target_status, native_status: native_order_status, created_at_ms: z.int().nonnegative(),
  exchange_updated_at: z.int().nonnegative() }), details: z.object({ reduce_only: z.boolean(), position_tpsl: z.boolean(),
  is_trigger: z.boolean(), trigger_price: nonnegative_decimal, children: z.array(z.unknown()),
  protection_order: z.discriminatedUnion("kind", [z.object({ kind: z.literal("unsupported") }),
    z.object({ kind: z.literal("original"), order_type: z.enum(["Take Profit Limit", "Stop Limit"]).optional() }),
    z.object({ kind: z.literal("triggered"), order_type: z.enum(["Take Profit Limit", "Stop Limit"]) })]).optional() }),
  protection_trigger: z.object({ original_created_at_ms: z.int().nonnegative().nullable() }).optional() });
const saved_order = z.object({ order_ref: z.uuid(), oid: native_id, cloid: z.string(), role: testnet_order_identity.shape.role,
  status: observed_target_status, price: positive_decimal, quantity: positive_decimal, filled_quantity: nonnegative_decimal.nullable(),
  revision: z.int().positive(), observation_ref: z.uuid(), observed_at: z.int().nonnegative(), exchange_updated_at: z.int().nonnegative(),
  parent_order_id: z.uuid().nullable(), observation: z.string() });
const select_protected_order = `SELECT o.id order_ref,o.exchange_order_id oid,o.native_relationship_json->>'cloid' cloid,
  o.native_relationship_json->>'role' role,o.status,o.price,o.quantity,o.filled_quantity,o.revision,o.exchange_updated_at,
  o.parent_order_id,r.id observation_ref,r.observed_at,r.content_json observation
  FROM orders o JOIN context_records r ON r.id=o.last_observation_id AND r.session_id=o.origin_session_id
    AND r.account_id=o.account_id AND r.kind='observation' AND r.source='hyperliquid:testnet:rest_order_status'
    AND r.scope_json->>'attempt_ref'=o.attempt_id AND r.scope_json->>'binding_ref'=?
  WHERE o.attempt_id=? AND o.account_id=? AND o.origin_session_id=? AND o.exchange_namespace='perp' AND o.attribution_source='submission'`;

function is_current_protected_cancel_target(db: DatabaseSync, target: z.output<typeof saved_order>, snapshots: readonly OrderSnapshot[]) {
  const terminal = testnet_terminal_status.safeParse(target.status).success;
  const bounds = get_testnet_saved_fill_bounds(db, target.order_ref, target.oid, snapshots, target.filled_quantity);
  return !bounds.snapshot_conflict && !has_unresolved_testnet_protection_type(snapshots)
    && bounds.quantity_lower_bound.lte(terminal ? target.quantity : target.filled_quantity ?? "0")
    && !snapshots.some(snapshot => snapshot.cloid !== target.cloid || snapshot.exchange_updated_at > target.exchange_updated_at
      || (!terminal && (testnet_terminal_status.safeParse(snapshot.status).success
        || snapshot.shape === "activated" || snapshot.native_status === "triggered")));
}

type ProtectedCancelScope = { order_ref: string; session_ref: string; binding_ref: string };
function get_verified_protected_order(db: DatabaseSync, raw: unknown, identity: TestnetOrderIdentity, account_ref: string,
  market: string, sent_at: number, now: number, approved?: ProtectedCancelBasis) {
  const order = saved_order.safeParse(raw);
  if (!order.success) return;
  const { data } = order;
  const observation = saved_observation.safeParse(JSON.parse(data.observation));
  if (!observation.success) return;
  const { fact } = observation.data;
  const terminal_basis = testnet_terminal_status.safeParse(fact.status).success ? approved : undefined;
  const original_created_at = observation.data.protection_trigger?.original_created_at_ms;
  const terminal_conversion = terminal_basis && fact.status === "filled" && original_created_at === terminal_basis.created_at
    && is_protected_cancel_conversion(observation.data, data.oid, terminal_basis);
  if (fact.status === "unknown"
    || (!terminal_conversion && !is_protected_cancel_order(observation.data, identity, data.oid,
      terminal_basis?.created_at ?? fact.created_at_ms, { allow_missing_type: terminal_basis !== undefined }))
    || fact.account_id !== account_ref || fact.market !== market || data.role !== identity.role || data.cloid !== identity.cloid || data.status !== fact.status
    || data.price !== fact.price || data.quantity !== fact.quantity || data.exchange_updated_at !== fact.exchange_updated_at
    || fact.created_at_ms < sent_at - 2000 || fact.created_at_ms > fact.exchange_updated_at
    || data.observed_at < sent_at || fact.exchange_updated_at > data.observed_at || data.observed_at > now
    || (fact.filled_quantity !== null && fact.filled_quantity !== data.filled_quantity)
    || (data.filled_quantity !== null && new TestnetDecimal(data.filled_quantity).gt(data.quantity))) return;
  const known = db.prepare("SELECT quantity,executed_at FROM fills WHERE order_id=?").all(data.order_ref);
  const total = known.reduce((sum, fill) => sum.plus(positive_decimal.parse(fill.quantity)), new TestnetDecimal(0));
  if (total.gt(fact.filled_quantity ?? data.quantity) || known.some(fill =>
    z.int().parse(fill.executed_at) > fact.exchange_updated_at)) return;
  const created_at = terminal_conversion ? terminal_basis.created_at : fact.created_at_ms;
  return { ...data, created_at, native_status: fact.native_status, has_verified_fills: total.gt(0) };
}

function get_protected_cancel_placement(db: DatabaseSync, access: TestnetReadAccess,
  { order_ref, session_ref, binding_ref }: ProtectedCancelScope, market: string) {
  const row = z.object({ id: z.uuid(), request_json: z.string(), sent_at: z.int().nonnegative(), client_order_id: z.string(),
    oid: native_id, cloid: z.string(), role: testnet_order_identity.shape.role }).safeParse(db.prepare(`
    SELECT a.id,a.request_json,a.sent_at,a.client_order_id,o.exchange_order_id oid,
      o.native_relationship_json->>'cloid' cloid,o.native_relationship_json->>'role' role
    FROM orders o JOIN order_attempts a ON a.id=o.attempt_id AND a.account_id=o.account_id AND a.session_id=o.origin_session_id
    WHERE o.id=? AND a.session_id=? AND a.binding_id=? AND a.account_id=? AND a.operation_key='place' AND a.status='succeeded'
      AND o.exchange_namespace='perp' AND o.attribution_source='submission'`)
    .get(order_ref, session_ref, binding_ref, access.account_ref));
  if (!row.success) return;
  const { id: attempt_ref, sent_at, client_order_id } = row.data;
  const parsed = testnet_request.safeParse(JSON.parse(row.data.request_json));
  if (!parsed.success) return;
  const request = parsed.data;
  if (request.operation_key !== "place" || request.orders.length < 2 || request.scope.account_id !== access.account_ref
    || request.scope.external_account_id !== access.account_address || request.market !== market || request.read_revision !== access.read_revision) return;
  const [parent_identity] = request.orders;
  if (!parent_identity || parent_identity.cloid !== client_order_id || request.client_order_id !== client_order_id) return;
  const { oid, role, cloid } = row.data;
  const identity = request.orders.find(order => order.cloid === cloid && order.role === role);
  if (!identity || db.prepare(`SELECT 1 FROM orders WHERE attempt_id=? AND id<>?
    AND (native_relationship_json->>'role'=? OR native_relationship_json->>'cloid'=?)`)
    .get(attempt_ref, order_ref, identity.role, identity.cloid)) return;
  const scope = { account_ref: access.account_ref, session_ref, binding_ref, attempt_ref, sent_at };
  return { scope, request, identity, parent_identity, oid };
}

type ProtectedCancelTarget = ProtectedCancelScope & { oid: string };
type ProtectedCancelApproval = ProtectedCancelTarget & { filled_quantity: string | null };

function get_protected_cancel_evidence_placement(db: DatabaseSync, access: TestnetReadAccess,
  scope: ProtectedCancelTarget, market: string, basis: ProtectedCancelBasis) {
  const placement = get_protected_cancel_placement(db, access, scope, market);
  if (!placement || scope.oid !== placement.oid || basis.attempt_ref !== placement.scope.attempt_ref
    || basis.action_hash !== placement.request.action_hash || basis.read_revision !== placement.request.read_revision
    || !isDeepStrictEqual(basis.identity, placement.identity) || basis.created_at > basis.updated_at) return;
  if (placement.identity.role === "parent") {
    if (basis.parent === undefined && db.prepare("SELECT 1 FROM orders WHERE id=? AND parent_order_id IS NULL").get(scope.order_ref)) {
      return placement;
    }
    return;
  }
  if (basis.parent?.cloid !== placement.parent_identity.cloid) return;
  const parent = db.prepare(`SELECT 1 FROM orders o JOIN orders p ON p.id=o.parent_order_id
    AND p.attempt_id=o.attempt_id AND p.account_id=o.account_id AND p.origin_session_id=o.origin_session_id
    WHERE o.id=? AND p.exchange_namespace='perp' AND p.attribution_source='submission' AND p.exchange_order_id=?
      AND p.native_relationship_json->>'role'='parent' AND p.native_relationship_json->>'cloid'=?`)
    .get(scope.order_ref, basis.parent.oid, basis.parent.cloid);
  if (parent) return placement;
}

function get_protected_cancel_invalidation(order: ProtectedOrder & { fact: { account_id: string; market: string } }, observed_at: number,
  placement: NonNullable<ReturnType<typeof get_protected_cancel_evidence_placement>>, basis: ProtectedCancelBasis, approved_fill: string | null) {
  const { fact } = order;
  if (fact.account_id !== placement.scope.account_ref || fact.market !== placement.request.market
    || observed_at < Math.max(placement.scope.sent_at, basis.parent?.updated_at ?? 0)
    || fact.created_at_ms < placement.scope.sent_at - 2000 || fact.created_at_ms > fact.exchange_updated_at
    || fact.exchange_updated_at > observed_at) return;
  // An older exchange event can contradict the approved open snapshot and still rule out using it to send.
  const conversion = is_protected_cancel_conversion(order, placement.oid, { ...basis, updated_at: basis.created_at },
    { allow_resting_limit: true });
  const terminal = testnet_terminal_status.safeParse(fact.status);
  if (terminal.success && (conversion || is_protected_cancel_order(order, basis.identity, placement.oid, basis.created_at,
    { allow_missing_type: true }))
    && (terminal.data !== "filled" || (fact.native_status === "filled" && fact.filled_quantity === basis.identity.quantity))) {
    return { status: terminal.data, reason: "target_already_terminal" } as const;
  }
  if (conversion && (fact.native_status === "open"
    || (fact.native_status === "triggered" && fact.status === "unknown" && fact.filled_quantity === null))) {
    return { status: "unknown", reason: "target_already_triggered" } as const;
  }
  if (fact.native_status !== "open" || (fact.status !== "open" && fact.status !== "partially_filled")
    || fact.filled_quantity === null || approved_fill === null
    || !is_protected_cancel_order(order, basis.identity, placement.oid, basis.created_at)) return;
  const fill_change = new TestnetDecimal(fact.filled_quantity).cmp(approved_fill);
  if (fill_change > 0 || (fill_change === 0 && fact.exchange_updated_at > basis.updated_at)) {
    return { status: fact.status, reason: "cancel_basis_changed" } as const;
  }
}

type ProtectedCancelInvalidation = NonNullable<ReturnType<typeof get_protected_cancel_invalidation>>;

export function record_protected_cancel_preflight_blocker_if_verified(db: DatabaseSync, access: TestnetReadAccess,
  scope: ProtectedCancelApproval, market: string, basis: ProtectedCancelBasis, { order, observed_at }: { order: RestOrder; observed_at: number },
  now: number, delivery: TestnetNoticeDelivery) {
  const { fact, details, lookup } = order;
  if (lookup.kind !== "oid" || lookup.value !== scope.oid) return;
  const placement = get_protected_cancel_evidence_placement(db, access, scope, market, basis);
  if (!placement) return;
  const invalidation = get_protected_cancel_invalidation(order, observed_at, placement, basis, scope.filled_quantity);
  if (!invalidation) return;
  const observation_ref = record_testnet_evidence(db, placement.scope, "observation", "cancel_preflight_status", order, now, observed_at);
  if (invalidation.reason !== "cancel_basis_changed") {
    const event_at = details.protection_order?.kind === "triggered" ? fact.created_at_ms : fact.exchange_updated_at;
    const newer_open = event_at < basis.updated_at
      || list_testnet_order_snapshots_by_oid(db, placement.scope).get(scope.oid)?.some(snapshot =>
        snapshot.shape === (basis.identity.role === "parent" ? "limit" : "original")
        && snapshot.cloid === placement.identity.cloid && snapshot.created_at === basis.created_at
        && snapshot.native_status === "open" && snapshot.exchange_updated_at > event_at);
    if (newer_open) record_testnet_manual_review_if_new(db, placement.scope, delivery, { reason: "conflict", observation_ref }, now);
  }
  if (fact.native_status === "marginCanceled") {
    enqueue_testnet_notice_if_current(db, delivery, placement.scope.attempt_ref, scope.order_ref,
      { kind: "account_anomaly", role: placement.identity.role }, now);
  }
  return observation_ref;
}

const saved_status_observation = saved_observation.extend({ source: z.literal("rest_order_status"), lookup: order_lookup });

export function get_saved_protected_cancel_blocker(db: DatabaseSync, access: TestnetReadAccess,
  scope: ProtectedCancelApproval, market: string, basis: ProtectedCancelBasis) {
  const placement = get_protected_cancel_evidence_placement(db, access, scope, market, basis);
  if (!placement) return;
  const { identity, oid, scope: { account_ref, session_ref, binding_ref, attempt_ref, sent_at } } = placement;
  // These sources committed an independent status check. Pending types and cancel-attempt evidence remain for reconciliation.
  const records = db.prepare(`SELECT id,source,observed_at,content_json FROM context_records
    WHERE kind='observation' AND account_id=? AND session_id=? AND scope_json->>'binding_ref'=? AND scope_json->>'attempt_ref'=?
      AND observed_at>=? AND source IN ('hyperliquid:testnet:cancel_preflight_status','hyperliquid:testnet:rest_order_status',
        'hyperliquid:testnet:protection_original','hyperliquid:testnet:order_history')
      AND content_json->>'$.fact.exchange_order_id'=? AND content_json->>'$.fact.client_order_id'=?
    ORDER BY rowid`).iterate(account_ref, session_ref, binding_ref, attempt_ref, sent_at, oid, identity.cloid);
  let changed: (ProtectedCancelInvalidation & { observation_ref: string }) | undefined;
  for (const row of records) {
    const parsed = saved_status_observation.safeParse(JSON.parse(z.string().parse(row.content_json)));
    if (!parsed.success) continue;
    const { lookup, protection_trigger } = parsed.data;
    const preflight = row.source === "hyperliquid:testnet:cancel_preflight_status";
    const original_created_at = protection_trigger?.original_created_at_ms;
    if (lookup.kind !== (preflight ? "oid" : "cloid") || lookup.value !== (preflight ? oid : identity.cloid)
      || (original_created_at != null && original_created_at !== basis.created_at)) continue;
    const invalidation = get_protected_cancel_invalidation(parsed.data, z.int().parse(row.observed_at), placement, basis, scope.filled_quantity);
    if (!invalidation) continue;
    const evidence = { ...invalidation, observation_ref: z.uuid().parse(row.id) };
    if (evidence.reason !== "cancel_basis_changed") return evidence;
    changed ??= evidence;
  }
  return changed;
}

export function get_protected_cancel_target(db: DatabaseSync, access: TestnetReadAccess,
  scope: ProtectedCancelScope, market: string, now: number, terminal_basis?: ProtectedCancelBasis) {
  const placement = get_protected_cancel_placement(db, access, scope, market);
  if (!placement) return;
  const { identity, parent_identity, request, scope: { account_ref, binding_ref, session_ref, attempt_ref, sent_at } } = placement;
  const args = [binding_ref, attempt_ref, account_ref, session_ref] as const;
  const raw = db.prepare(`${select_protected_order} AND o.id=? AND EXISTS (SELECT 1 FROM jobs j WHERE j.attempt_id=o.attempt_id
    AND j.kind='reconcile_order' AND j.dedupe_key='reconcile_order:'||o.attempt_id AND j.payload_json=?
    AND j.error_json->>'reason' IS NOT 'conflict'
    AND (j.status='queued' OR (j.status='succeeded' AND o.status IN ('filled','cancelled','rejected'))))`).get(...args, scope.order_ref, testnet_job);
  const target = get_verified_protected_order(db, raw, identity, account_ref, market, sent_at, now, terminal_basis);
  if (!target) return;
  const snapshots = list_testnet_order_snapshots_by_oid(db, placement.scope);
  if (!is_current_protected_cancel_target(db, target, snapshots.get(target.oid) ?? [])) return;
  let parent: z.output<typeof protected_parent_anchor> | undefined;
  if (identity.role === "parent") {
    if (target.parent_order_id !== null || target.status === "open" || !target.filled_quantity || target.filled_quantity === "0") return;
  } else {
    const raw_parent = db.prepare(`${select_protected_order} AND o.id=?`).get(...args, target.parent_order_id);
    const original = get_verified_protected_order(db, raw_parent, parent_identity, access.account_ref, market, sent_at, now);
    if (!original || !is_current_protected_cancel_target(db, original, snapshots.get(original.oid) ?? [])
      || original.parent_order_id !== null || (original.status !== "filled" && original.status !== "cancelled")
      || (!(original.filled_quantity && original.filled_quantity !== "0") && !original.has_verified_fills)
      || target.observed_at < original.exchange_updated_at) return;
    parent = { oid: original.oid, cloid: original.cloid, updated_at: original.exchange_updated_at, status: original.status };
  }
  const protection = protected_cancel_basis.parse({ version: 1, attempt_ref, action_hash: request.action_hash, identity,
    read_revision: request.read_revision, created_at: target.created_at, updated_at: target.exchange_updated_at, ...(parent && { parent }) });
  return { ...target, identity, attempt_ref, protection };
}

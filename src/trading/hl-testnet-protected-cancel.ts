import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { nonnegative_decimal, positive_decimal } from "../adapters/exchanges/hyperliquid/native.js";
import { native_order_status } from "../adapters/exchanges/hyperliquid/observations.js";
import { native_id, order_lookup } from "../adapters/exchanges/hyperliquid/scope.js";
import { get_hl_job, get_hl_mode, get_hl_network, type TestnetReadAccess } from "../contracts/hl-testnet.js";
import { TestnetDecimal } from "./hl-testnet-grant.js";
import { enqueue_testnet_notice_if_current, record_testnet_manual_review_if_new, type TestnetNoticeDelivery } from "./hl-testnet-notices.js";
import { build_testnet_order_snapshot, get_testnet_order_timeline, get_testnet_placement_fill_evidence, get_testnet_protection_order_shape,
  get_testnet_protection_quantity_issue, get_testnet_saved_fill_bounds,
  has_testnet_fill_conflict, has_testnet_protection_conflict, has_unresolved_testnet_protection_type, is_testnet_order_identity, list_testnet_order_snapshots_by_oid,
  list_testnet_placement_fill_candidates, list_testnet_placement_oid_claims,
  type FillEvidence, type OrderSnapshot, type RestOrderStatus, type TestnetOrderEvidence } from "./hl-testnet-order-evidence.js";
import { get_hl_account_network, protected_cancel_basis, protected_parent_anchor, record_testnet_evidence, testnet_order_identity, testnet_request,
  type ProtectedCancelBasis, type TestnetAttemptScope, type TestnetOrderIdentity, type TestnetRequest } from "./hl-testnet-records.js";

export const testnet_terminal_status = z.enum(["filled", "cancelled", "rejected"]);
export const testnet_target_status = z.enum(["open", "partially_filled", ...testnet_terminal_status.options]);

export const protected_parent_cancel_warning = "按 Hyperliquid 官方说明，父单部分成交时附属 TP/SL 尚未放置。主动撤余会使已成交部分失去附属保护，交易所会取消所有附属 TP/SL。保证金不足取消则按父单全成处理。各目标实际状态须独立查询。";
export const protected_leg_cancel_warning = "仅撤销这一保护子单。该腿可能停止提供保护，其余订单状态、成交和覆盖量须独立核对。";

export function get_protected_cancel_warning(basis: ProtectedCancelBasis, filled_quantity?: string) {
  if (basis.version === 2) return "仅撤销这一已触发的仅减仓 GTC 限价子单余量。未平仓位可能失去该腿的保护，成交、兄弟单状态和实际覆盖量须独立核对。";
  if (basis.identity.role !== "parent") return protected_leg_cancel_warning;
  if (filled_quantity === "0") {
    return "仅撤销这一零成交父单。附属 TP/SL 的状态须独立查询。若预检核实父单已部分成交，须更新展示并重新批准。";
  }
  return protected_parent_cancel_warning;
}

export function get_previous_testnet_cancel(db: DatabaseSync, account_ref: string, order_ref: string) {
  const row = db.prepare(`SELECT a.id attempt_ref,
    CASE WHEN a.status='failed' AND a.reconciliation_outcome='failed' THEN a.id END failed_attempt_ref
    FROM order_attempts a WHERE a.account_id=? AND a.operation_key='cancel'
      AND a.request_json->>'mode'=? AND a.request_json->>'$.target.order_ref'=?
      AND (a.sent_at IS NOT NULL OR a.status IN ('running','response_lost','succeeded'))
    ORDER BY (a.status IN ('running','response_lost','succeeded')) DESC,a.rowid DESC LIMIT 1`)
    .get(account_ref, get_hl_mode(get_hl_account_network(db, account_ref)), order_ref);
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
      AND r.kind='receipt' AND r.source=? AND r.observed_at>=a.sent_at
      AND r.content_json->>'kind'='cancel_report' AND r.content_json->>'state' IN ('acknowledged','rejected')`)
    .all(placement.attempt_ref, placement.account_ref, placement.session_ref, oid, identity.cloid, identity.role,
      placement.binding_ref, cancel_ref ?? null, cancel_ref ?? null, placement.sent_at, created_at, created_at,
      `hyperliquid:${request.scope.network}:submission`);
  return received.some(row => {
    const parsed = testnet_request.safeParse(JSON.parse(z.string().parse(row.request_json)));
    if (!parsed.success || parsed.data.operation_key !== "cancel") return false;
    const cancel = parsed.data;
    const { target } = cancel;
    const basis = target.protection;
    return basis?.version === 1 && target.filled_quantity !== undefined && target.oid === oid
      && cancel.market === request.market && isDeepStrictEqual(cancel.scope, request.scope)
      && basis.action_hash === request.action_hash && basis.read_revision === request.read_revision
      && cancel.read_revision === request.read_revision && created_at >= basis.updated_at
      && isDeepStrictEqual(target.identity, identity) && isDeepStrictEqual(basis.identity, identity);
  });
}

export function get_testnet_sent_cancel_open_at(db: DatabaseSync, placement: TestnetAttemptScope & { sent_at: number },
  request: Extract<TestnetRequest, { operation_key: "place" }>, identity: TestnetOrderIdentity, order_ref: string, oid: string) {
  const attempts = db.prepare(`SELECT request_json,sent_at FROM order_attempts WHERE account_id=? AND session_id=? AND binding_id=?
    AND operation_key='cancel' AND request_json->>'mode'=? AND sent_at>=?
    AND request_json->>'$.target.protection.attempt_ref'=? AND request_json->>'$.target.order_ref'=? AND request_json->>'$.target.oid'=?`)
    .all(placement.account_ref, placement.session_ref, placement.binding_ref, request.mode, placement.sent_at, placement.attempt_ref, order_ref, oid);
  let approved_open_at: number | undefined;
  for (const attempt of attempts) {
    const parsed = testnet_request.safeParse(JSON.parse(z.string().parse(attempt.request_json)));
    if (!parsed.success || parsed.data.operation_key !== "cancel") continue;
    const cancel = parsed.data;
    const basis = cancel.target.protection;
    if (basis?.version !== 1 || cancel.target.filled_quantity === undefined || basis.created_at < placement.sent_at - 2000
      || basis.created_at > basis.updated_at || basis.updated_at > z.int().parse(attempt.sent_at)
      || cancel.market !== request.market || !isDeepStrictEqual(cancel.scope, request.scope)
      || basis.action_hash !== request.action_hash || basis.read_revision !== request.read_revision || cancel.read_revision !== request.read_revision
      || !isDeepStrictEqual(cancel.target.identity, identity) || !isDeepStrictEqual(basis.identity, identity)
      || (identity.role === "parent" ? basis.parent !== undefined : basis.parent?.cloid !== request.orders[0]?.cloid)) continue;
    approved_open_at = Math.max(approved_open_at ?? -Infinity, basis.updated_at);
  }
  return approved_open_at;
}

export function is_protected_cancel_order(order: TestnetOrderEvidence, expected: TestnetOrderIdentity, oid: string, created_at: number,
  { allow_missing_type = false } = {}) {
  const { fact, details } = order;
  if (fact.created_at_ms !== created_at) return false;
  if (expected.role === "parent") {
    return is_testnet_order_identity(order, expected, oid) && !details.is_trigger && details.trigger_price === "0" && !details.protection_order;
  }
  return get_testnet_protection_order_shape(order, expected, oid) === "original"
    && (details.protection_order?.order_type !== undefined || allow_missing_type)
    && (fact.filled_quantity === "0" || (fact.filled_quantity === null && testnet_terminal_status.safeParse(fact.status).success));
}

export function is_activated_cancel_order(order: TestnetOrderEvidence & { fact: { remaining_quantity: string } },
  identity: TestnetOrderIdentity, oid: string) {
  const { fact } = order;
  return identity.reduce_only && get_testnet_protection_order_shape(order, identity, oid) === "activated"
    && fact.native_status === "open" && (fact.status === "open" || fact.status === "partially_filled")
    && fact.filled_quantity !== null && fact.remaining_quantity !== "0"
    && new TestnetDecimal(fact.quantity).minus(fact.filled_quantity).eq(fact.remaining_quantity);
}

export function get_protected_cancel_timeline(snapshots: readonly OrderSnapshot[], basis: ProtectedCancelBasis) {
  return get_testnet_order_timeline(snapshots, basis.version === 2 ? { cloid: basis.identity.cloid,
    original_created_at_ms: basis.original_created_at, approved_activation: { created_at: basis.created_at, open_at: basis.updated_at },
  } : { cloid: basis.identity.cloid, original_created_at_ms: basis.created_at, approved_open_at: basis.updated_at });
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
  source: z.literal("rest_order_status"), lookup: order_lookup,
  protection_trigger: z.object({ original_created_at_ms: z.int().nonnegative().nullable() }).optional() });
const saved_order = z.object({ order_ref: z.uuid(), oid: native_id, cloid: z.string(), role: testnet_order_identity.shape.role,
  status: observed_target_status, price: positive_decimal, quantity: positive_decimal, filled_quantity: nonnegative_decimal.nullable(),
  revision: z.int().positive(), observation_ref: z.uuid(), observed_at: z.int().nonnegative(), exchange_updated_at: z.int().nonnegative(),
  parent_order_id: z.uuid().nullable(), observation: z.string() });
const select_protected_order = `SELECT o.id order_ref,o.exchange_order_id oid,o.native_relationship_json->>'cloid' cloid,
  o.native_relationship_json->>'role' role,o.status,o.price,o.quantity,o.filled_quantity,o.revision,o.exchange_updated_at,
  o.parent_order_id,r.id observation_ref,r.observed_at,r.content_json observation
  FROM orders o JOIN context_records r ON r.id=o.last_observation_id AND r.session_id=o.origin_session_id
    AND r.account_id=o.account_id AND r.kind='observation' AND r.source=?
    AND r.scope_json->>'attempt_ref'=o.attempt_id AND r.scope_json->>'binding_ref'=?
  WHERE o.attempt_id=? AND o.account_id=? AND o.origin_session_id=? AND o.exchange_namespace='perp' AND o.attribution_source='submission'`;

function is_current_protected_cancel_target(db: DatabaseSync, account_ref: string,
  target: z.output<typeof saved_order> & { identity: TestnetOrderIdentity; created_at: number; activation?: { original_created_at_ms: number | null } },
  snapshots: readonly OrderSnapshot[], pending: readonly FillEvidence[], parent_created_at?: number) {
  const { activation } = target;
  const terminal = testnet_terminal_status.safeParse(target.status).success;
  const timeline = get_testnet_order_timeline(snapshots, { cloid: target.cloid,
    original_created_at_ms: activation ? activation.original_created_at_ms : target.created_at,
    ...(activation && { approved_activation: { created_at: target.created_at, open_at: target.exchange_updated_at } }) });
  const bounds = get_testnet_saved_fill_bounds(db, account_ref, target, snapshots, target.filled_quantity, pending);
  return timeline !== undefined && bounds !== undefined && !has_testnet_fill_conflict(timeline, bounds, parent_created_at)
    && !bounds.snapshot_conflict && !has_unresolved_testnet_protection_type(snapshots)
    && bounds.quantity_lower_bound.lte(terminal ? target.quantity : target.filled_quantity ?? "0")
    && (!activation || bounds.last_execution_at <= target.exchange_updated_at)
    && !snapshots.some(snapshot => snapshot.cloid !== target.cloid || snapshot.exchange_updated_at > target.exchange_updated_at
      || (!terminal && (testnet_terminal_status.safeParse(snapshot.status).success
        || (!activation && (snapshot.shape === "activated" || snapshot.native_status === "triggered")))));
}

type ProtectedCancelScope = { order_ref: string; session_ref: string; binding_ref: string };
function get_verified_protected_order(db: DatabaseSync, raw: unknown, identity: TestnetOrderIdentity, account_ref: string,
  market: string, sent_at: number, now: number, approved?: ProtectedCancelBasis) {
  const order = saved_order.safeParse(raw);
  if (!order.success) return;
  const { data } = order;
  const observation = saved_observation.safeParse(JSON.parse(data.observation));
  if (!observation.success) return;
  const { fact, lookup, protection_trigger } = observation.data;
  const terminal_basis = approved?.version === 1 && testnet_terminal_status.safeParse(fact.status).success ? approved : undefined;
  const terminal_conversion = terminal_basis && fact.status === "filled" && protection_trigger?.original_created_at_ms === terminal_basis.created_at
    && fact.created_at_ms >= terminal_basis.updated_at
    && get_testnet_protection_order_shape(observation.data, identity, data.oid) === "activated";
  const activation = protection_trigger && lookup.kind === "cloid" && lookup.value === identity.cloid
    && is_activated_cancel_order(observation.data, identity, data.oid) ? protection_trigger : undefined;
  if (fact.status === "unknown"
    || (!activation && !terminal_conversion && !is_protected_cancel_order(observation.data, identity, data.oid,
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
  return { ...data, created_at, native_status: fact.native_status, has_verified_fills: total.gt(0), ...(activation && { activation }) };
}

function get_protected_cancel_placement(db: DatabaseSync, access: TestnetReadAccess,
  { order_ref, session_ref, binding_ref }: ProtectedCancelScope, market: string) {
  const row = z.object({ id: z.uuid(), request_json: z.string(), sent_at: z.int().nonnegative(), client_order_id: z.string(),
    receipt_record_id: z.uuid().nullable(), oid: native_id, cloid: z.string(), role: testnet_order_identity.shape.role }).safeParse(db.prepare(`
    SELECT a.id,a.request_json,a.sent_at,a.client_order_id,a.receipt_record_id,o.exchange_order_id oid,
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
    || request.scope.external_account_id !== access.account_address || request.scope.network !== get_hl_network(access.network)
    || request.market !== market || request.read_revision !== access.read_revision) return;
  const [parent_identity] = request.orders;
  if (!parent_identity || parent_identity.cloid !== client_order_id || request.client_order_id !== client_order_id) return;
  const { oid, role, cloid } = row.data;
  const identity = request.orders.find(order => order.cloid === cloid && order.role === role);
  if (!identity || db.prepare(`SELECT 1 FROM orders WHERE attempt_id=? AND id<>?
    AND (native_relationship_json->>'role'=? OR native_relationship_json->>'cloid'=?)`)
    .get(attempt_ref, order_ref, identity.role, identity.cloid)) return;
  const scope = { account_ref: access.account_ref, session_ref, binding_ref, attempt_ref, sent_at };
  return { scope, request, identity, parent_identity, oid, receipt_record_id: row.data.receipt_record_id };
}

type ProtectedCancelTarget = ProtectedCancelScope & { oid: string };
type ProtectedCancelApproval = ProtectedCancelTarget & { filled_quantity: string | null };

export function get_protected_cancel_parent_created_at(db: DatabaseSync, order_ref: string, parent: z.output<typeof protected_parent_anchor>) {
  const row = db.prepare(`SELECT r.content_json->>'$.fact.created_at_ms' created_at FROM orders o JOIN orders p ON p.id=o.parent_order_id
    AND p.attempt_id=o.attempt_id AND p.account_id=o.account_id AND p.origin_session_id=o.origin_session_id
    JOIN context_records r ON r.id=p.last_observation_id AND r.account_id=p.account_id AND r.session_id=p.origin_session_id
    WHERE o.id=? AND p.exchange_namespace='perp' AND p.attribution_source='submission' AND p.exchange_order_id=?
      AND p.native_relationship_json->>'role'='parent' AND p.native_relationship_json->>'cloid'=?`).get(order_ref, parent.oid, parent.cloid);
  return z.int().nonnegative().safeParse(row?.created_at).data;
}

function get_protected_cancel_evidence_placement(db: DatabaseSync, access: TestnetReadAccess,
  scope: ProtectedCancelTarget, market: string, basis: ProtectedCancelBasis) {
  const placement = get_protected_cancel_placement(db, access, scope, market);
  if (!placement || scope.oid !== placement.oid || basis.attempt_ref !== placement.scope.attempt_ref
    || basis.action_hash !== placement.request.action_hash || basis.read_revision !== placement.request.read_revision
    || !isDeepStrictEqual(basis.identity, placement.identity) || basis.created_at > basis.updated_at) return;
  if (placement.identity.role === "parent") {
    if (basis.parent === undefined && db.prepare("SELECT 1 FROM orders WHERE id=? AND parent_order_id IS NULL").get(scope.order_ref)) {
      return { ...placement, parent_created_at: undefined };
    }
    return;
  }
  if (basis.parent?.cloid !== placement.parent_identity.cloid) return;
  const parent_created_at = get_protected_cancel_parent_created_at(db, scope.order_ref, basis.parent);
  if (parent_created_at !== undefined) return { ...placement, parent_created_at };
}

export function is_protected_cancel_group_quantity_consistent(db: DatabaseSync, access: TestnetReadAccess,
  target: ProtectedCancelTarget, market: string, basis: Extract<ProtectedCancelBasis, { version: 2 }>) {
  const placement = get_protected_cancel_evidence_placement(db, access, target, market, basis);
  if (!placement) return false;
  const { scope, request, parent_identity, receipt_record_id } = placement;
  const snapshots_by_oid = list_testnet_order_snapshots_by_oid(db, scope);
  const { pending, covered_through } = get_testnet_placement_fill_evidence(db, scope, market);
  const claims = list_testnet_placement_oid_claims(db, scope.attempt_ref, receipt_record_id, request.orders);
  const orders = db.prepare(select_protected_order).all(`hyperliquid:${request.scope.network}:rest_order_status`,
    scope.binding_ref, scope.attempt_ref, scope.account_ref, scope.session_ref)
    .map(row => saved_order.parse(row));
  const parent = orders.find(order => order.observation_ref === basis.parent.observation_ref);
  if (!parent) return false;
  const parent_timeline = get_testnet_order_timeline(snapshots_by_oid.get(parent.oid) ?? []);
  if (!parent_timeline) return false;
  const { terminal } = parent_timeline;
  const parent_fact = saved_observation.parse(JSON.parse(parent.observation)).fact;
  const terminal_evidence = terminal ? { at: terminal.exchange_updated_at, quantity: terminal.quantity }
    : { at: parent.exchange_updated_at, quantity: parent_fact.filled_quantity };
  const checked_orders = [];
  for (const identity of request.orders) {
    // A receipt and a saved order can claim the same OID. Check that order's quantity only once.
    const [oid, duplicate_oid] = new Set(claims.filter(claim => claim.cloid === identity.cloid).map(claim => claim.oid));
    if (oid === undefined) continue;
    if (duplicate_oid !== undefined || claims.some(claim => claim.oid === oid && claim.cloid !== identity.cloid)) return false;
    const order = orders.find(order => order.oid === oid && order.cloid === identity.cloid && order.role === identity.role);
    const snapshots = snapshots_by_oid.get(oid) ?? [];
    if (snapshots.some(snapshot => snapshot.cloid !== identity.cloid)) return false;
    const checked = get_testnet_saved_fill_bounds(db, scope.account_ref, { order_ref: order?.order_ref, oid, identity },
      snapshots, order?.filled_quantity ?? null, pending);
    if (!checked || checked.snapshot_conflict) return false;
    checked_orders.push({ identity, oid, snapshots, checked });
  }
  const parent_bound = checked_orders.find(({ identity }) => identity.role === "parent")?.checked;
  const children = checked_orders.filter(({ identity }) => identity.role !== "parent");
  return !get_testnet_protection_quantity_issue(parent_identity.quantity, terminal_evidence, parent_bound, children, covered_through);
}

type ProtectedCancelPlacement = NonNullable<ReturnType<typeof get_protected_cancel_evidence_placement>>;
type ScopedOrderEvidence = TestnetOrderEvidence & { fact: { account_id: string; market: string } };

function is_scoped_protected_cancel_observation({ fact }: ScopedOrderEvidence, observed_at: number,
  placement: ProtectedCancelPlacement, basis: ProtectedCancelBasis) {
  return fact.account_id === placement.scope.account_ref && fact.market === placement.request.market
    && observed_at >= Math.max(placement.scope.sent_at, basis.parent?.updated_at ?? 0, basis.version === 2 ? basis.evidence.observed_at : 0)
    && fact.created_at_ms >= placement.scope.sent_at - 2000 && fact.created_at_ms <= fact.exchange_updated_at
    && fact.exchange_updated_at <= observed_at;
}

function get_protected_cancel_invalidation(order: ScopedOrderEvidence, observed_at: number,
  placement: ProtectedCancelPlacement, basis: ProtectedCancelBasis, approved_fill: string | null) {
  const { fact } = order;
  if (!is_scoped_protected_cancel_observation(order, observed_at, placement, basis)) return;
  const shape = get_testnet_protection_order_shape(order, basis.identity, placement.oid);
  // An older exchange event can contradict the approved open snapshot and still rule out using it to send.
  const converted = shape === "activated" && (basis.version === 2 ? fact.created_at_ms === basis.created_at : fact.created_at_ms >= basis.created_at);
  const original = shape === "original" && fact.created_at_ms === basis.created_at;
  const terminal = testnet_terminal_status.safeParse(fact.status);
  const matches_terminal = converted || (basis.version === 1
    && (original || is_protected_cancel_order(order, basis.identity, placement.oid, basis.created_at)));
  if (terminal.success && matches_terminal
    && (terminal.data !== "filled" || (fact.native_status === "filled" && fact.filled_quantity === basis.identity.quantity))) {
    return { status: terminal.data, reason: "target_already_terminal" } as const;
  }
  if (basis.version === 1 && ((converted && fact.native_status === "open")
    || ((converted || original) && fact.native_status === "triggered" && fact.status === "unknown" && fact.filled_quantity === null))) {
    return { status: "unknown", reason: "target_already_triggered" } as const;
  }
  if (fact.native_status !== "open" || (fact.status !== "open" && fact.status !== "partially_filled")
    || fact.filled_quantity === null || approved_fill === null) return;
  const fill_change = new TestnetDecimal(fact.filled_quantity).cmp(approved_fill);
  const can_compare_open = basis.version === 2 ? converted : basis.identity.role === "parent"
    ? is_protected_cancel_order(order, basis.identity, placement.oid, basis.created_at) : original;
  if (can_compare_open && (fill_change > 0 || (fill_change === 0 && fact.exchange_updated_at > basis.updated_at))) {
    return { status: fact.status, reason: "cancel_basis_changed" } as const;
  }
}

type ProtectedCancelInvalidation = NonNullable<ReturnType<typeof get_protected_cancel_invalidation>>;

export function record_protected_cancel_preflight_blocker_if_verified(db: DatabaseSync, access: TestnetReadAccess,
  scope: ProtectedCancelApproval, market: string, basis: ProtectedCancelBasis, { order, observed_at }: { order: RestOrderStatus; observed_at: number },
  now: number, delivery: TestnetNoticeDelivery) {
  const { fact, lookup } = order;
  if (lookup.kind !== "oid" || lookup.value !== scope.oid) return;
  const placement = get_protected_cancel_evidence_placement(db, access, scope, market, basis);
  if (!placement || has_testnet_protection_conflict(db, placement.scope)) return;
  const invalidation = get_protected_cancel_invalidation(order, observed_at, placement, basis, scope.filled_quantity);
  if (!invalidation) {
    if (basis.version !== 2 || !is_scoped_protected_cancel_observation(order, observed_at, placement, basis)) return;
    const shape = get_testnet_protection_order_shape(order, basis.identity, scope.oid);
    if (shape === "activated" && fact.native_status === "open" && fact.created_at_ms === basis.created_at
      && fact.exchange_updated_at === basis.updated_at && fact.filled_quantity === scope.filled_quantity) return;
    if (shape !== "activated") {
      if (shape !== "original") return;
      // A fill reported on the original trigger contradicts conversion even at the approved cumulative quantity.
      const original_with_fill = (basis.original_created_at === null || fact.created_at_ms === basis.original_created_at)
        && (fact.status === "filled" || fact.status === "partially_filled");
      const protection_order = order.details.protection_order;
      if ((protection_order?.kind !== "original" || protection_order.order_type === undefined) && !original_with_fill) return;
    }
  }
  const saved = list_testnet_order_snapshots_by_oid(db, placement.scope).get(scope.oid) ?? [];
  const snapshots = [...saved, { ...build_testnet_order_snapshot(order, basis.identity.cloid), oid_preflight: 1 as const }];
  const timeline = get_protected_cancel_timeline(snapshots, basis);
  const pending = list_testnet_placement_fill_candidates(db, placement.scope, market);
  const bounds = get_testnet_saved_fill_bounds(db, placement.scope.account_ref, { ...scope, identity: placement.identity },
    snapshots, scope.filled_quantity, pending);
  const conflict = !timeline || !bounds || has_testnet_fill_conflict(timeline, bounds, placement.parent_created_at)
    || bounds.snapshot_conflict || bounds.quantity_lower_bound.gt(basis.identity.quantity);
  if (!invalidation && !conflict) return;
  const observation_ref = record_testnet_evidence(db, placement.scope, "observation", "cancel_preflight_status", order, now, observed_at);
  if (conflict) {
    record_testnet_manual_review_if_new(db, placement.scope, delivery, { reason: "conflict", observation_ref }, now);
  } else if (fact.native_status === "marginCanceled") {
    enqueue_testnet_notice_if_current(db, delivery, placement.scope.attempt_ref, scope.order_ref,
      { kind: "account_anomaly", role: placement.identity.role }, now);
  }
  return observation_ref;
}

function get_protected_child_activation(snapshots: ReadonlyMap<string, readonly OrderSnapshot[]>, orders: readonly TestnetOrderIdentity[]) {
  const child_cloids = new Set(orders.filter(order => order.role !== "parent").map(order => order.cloid));
  return [...snapshots.values()].flat().find(snapshot => child_cloids.has(snapshot.cloid)
    && (snapshot.shape === "activated" || snapshot.native_status === "triggered"
      || (snapshot.quantity !== null && snapshot.quantity !== "0")));
}

export function get_saved_protected_cancel_blocker(db: DatabaseSync, access: TestnetReadAccess,
  scope: ProtectedCancelApproval, market: string, basis: ProtectedCancelBasis, preflight_ref?: string) {
  const placement = get_protected_cancel_evidence_placement(db, access, scope, market, basis);
  if (!placement) return;
  const conflict = has_testnet_protection_conflict(db, placement.scope);
  // A conflicting preflight can retire an armed approval. An activated cancel waits for manual review.
  if (conflict && (!preflight_ref || basis.version === 2)) return;
  const { identity, oid, request, scope: { account_ref, session_ref, binding_ref, attempt_ref, sent_at } } = placement;
  const source_prefix = `hyperliquid:${request.scope.network}:`;
  const preflight_source = `${source_prefix}cancel_preflight_status`;
  // These sources committed an independent status check. Pending types and cancel-attempt evidence remain for reconciliation.
  const records = db.prepare(`SELECT id,source,observed_at,content_json FROM context_records
    WHERE kind='observation' AND account_id=? AND session_id=? AND scope_json->>'binding_ref'=? AND scope_json->>'attempt_ref'=?
      AND observed_at>=? AND source IN ($preflight,?,?,?)
      AND content_json->>'$.fact.exchange_order_id'=? AND content_json->>'$.fact.client_order_id'=?
      AND (?=0 OR (id=? AND source=$preflight))
    ORDER BY rowid`).iterate({ $preflight: preflight_source }, account_ref, session_ref, binding_ref, attempt_ref, sent_at,
      `${source_prefix}rest_order_status`, `${source_prefix}protection_original`, `${source_prefix}order_history`,
      oid, identity.cloid, Number(conflict), preflight_ref ?? null);
  let changed: (ProtectedCancelInvalidation & { observation_ref: string }) | undefined;
  for (const row of records) {
    const parsed = saved_observation.safeParse(JSON.parse(z.string().parse(row.content_json)));
    if (!parsed.success) continue;
    const { lookup, protection_trigger } = parsed.data;
    const preflight = row.source === preflight_source;
    const original_created_at = protection_trigger?.original_created_at_ms;
    const approved_original_created_at = basis.version === 2 ? basis.original_created_at : basis.created_at;
    if (lookup.kind !== (preflight ? "oid" : "cloid") || lookup.value !== (preflight ? oid : identity.cloid)
      || (original_created_at != null && original_created_at !== approved_original_created_at)) continue;
    const invalidation = get_protected_cancel_invalidation(parsed.data, z.int().parse(row.observed_at), placement, basis, scope.filled_quantity);
    if (!invalidation) continue;
    const evidence = { ...invalidation, observation_ref: z.uuid().parse(row.id) };
    if (evidence.reason !== "cancel_basis_changed") return evidence;
    changed ??= evidence;
  }
  if (changed || conflict || identity.role !== "parent" || scope.filled_quantity !== "0") return changed;
  const activation = get_protected_child_activation(list_testnet_order_snapshots_by_oid(db, placement.scope), placement.request.orders);
  if (activation?.observation_ref) {
    return { status: "open", reason: "cancel_basis_changed", observation_ref: activation.observation_ref } as const;
  }
}

export function get_protected_cancel_target(db: DatabaseSync, access: TestnetReadAccess,
  scope: ProtectedCancelScope, market: string, now: number, terminal_basis?: ProtectedCancelBasis) {
  const placement = get_protected_cancel_placement(db, access, scope, market);
  if (!placement || has_testnet_protection_conflict(db, placement.scope)) return;
  const { identity, parent_identity, request, receipt_record_id, scope: { account_ref, binding_ref, session_ref, attempt_ref, sent_at } } = placement;
  const args = [`hyperliquid:${request.scope.network}:rest_order_status`, binding_ref, attempt_ref, account_ref, session_ref] as const;
  const raw = db.prepare(`${select_protected_order} AND o.id=? AND EXISTS (SELECT 1 FROM jobs j WHERE j.attempt_id=o.attempt_id
    AND j.kind='reconcile_order' AND j.dedupe_key='reconcile_order:'||o.attempt_id AND j.payload_json=?
    AND (j.status='queued' OR (j.status='succeeded' AND o.status IN ('filled','cancelled','rejected'))))`)
    .get(...args, scope.order_ref, get_hl_job(access.network));
  const target = get_verified_protected_order(db, raw, identity, account_ref, market, sent_at, now, terminal_basis);
  if (!target) return;
  const snapshots = list_testnet_order_snapshots_by_oid(db, placement.scope);
  const pending = list_testnet_placement_fill_candidates(db, placement.scope, market);
  let parent: z.output<typeof protected_parent_anchor> & { observation_ref: string; revision: number; observed_at: number } | undefined;
  let parent_created_at: number | undefined;
  if (identity.role === "parent") {
    if (target.parent_order_id !== null || target.filled_quantity === null) return;
    if (target.status === "open") {
      if (target.filled_quantity !== "0" || get_protected_child_activation(snapshots, request.orders)) return;
      // Hold the cancel while a fill attributed to a child still needs reconciliation.
      if (pending.length > 0) {
        const pending_oids = new Set(pending.map(({ fact }) => fact.exchange_order_id));
        const claims = list_testnet_placement_oid_claims(db, attempt_ref, receipt_record_id, request.orders);
        if (claims.some(({ oid, cloid }) => pending_oids.has(oid)
          && request.orders.some(order => order.role !== "parent" && order.cloid === cloid))) return;
      }
    } else if (target.filled_quantity === "0") return;
  } else {
    const raw_parent = db.prepare(`${select_protected_order} AND o.id=?`).get(...args, target.parent_order_id);
    const original = get_verified_protected_order(db, raw_parent, parent_identity, access.account_ref, market, sent_at, now);
    if (!original || !is_current_protected_cancel_target(db, account_ref, { ...original, identity: parent_identity },
      snapshots.get(original.oid) ?? [], pending)
      || original.parent_order_id !== null || (original.status !== "filled" && original.status !== "cancelled")
      || (!(original.filled_quantity && original.filled_quantity !== "0") && !original.has_verified_fills)
      || target.observed_at < original.exchange_updated_at) return;
    parent = { oid: original.oid, cloid: original.cloid, updated_at: original.exchange_updated_at, status: original.status,
      observation_ref: original.observation_ref, revision: original.revision, observed_at: original.observed_at };
    parent_created_at = original.created_at;
  }
  if (!is_current_protected_cancel_target(db, account_ref, { ...target, identity }, snapshots.get(target.oid) ?? [], pending, parent_created_at)) return;
  const { activation, created_at, exchange_updated_at: updated_at, observation_ref, revision, observed_at } = target;
  const protection = protected_cancel_basis.parse({ attempt_ref, action_hash: request.action_hash, identity,
    read_revision: request.read_revision, created_at, updated_at, ...(parent && { parent }),
    ...(activation ? { version: 2, original_created_at: activation.original_created_at_ms, evidence: { observation_ref, revision, observed_at } }
      : { version: 1 }) });
  return { ...target, identity, attempt_ref, protection };
}

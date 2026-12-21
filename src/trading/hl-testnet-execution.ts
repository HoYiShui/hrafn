import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { prepare_cancel_action, prepare_place_action, type PreparedAction } from "../adapters/exchanges/hyperliquid/actions.js";
import { nonnegative_decimal, positive_decimal } from "../adapters/exchanges/hyperliquid/native.js";
import { allocate_testnet_nonce_if_available } from "../adapters/exchanges/hyperliquid/nonce.js";
import { native_order_status, observation_envelope, parse_exchange_observation, parse_testnet_fill_page } from "../adapters/exchanges/hyperliquid/observations.js";
import { encode_signing_input } from "../adapters/exchanges/hyperliquid/signing.js";
import { get_mainnet_subaccount_signer_expiry, get_testnet_increase_capacity, get_testnet_subaccount_signer_expiry, testnet_freshness_ms,
  testnet_snapshot } from "../adapters/exchanges/hyperliquid/testnet-info.js";
import { build_testnet_basis, get_hl_job, get_hl_mode, get_hl_network, testnet_grant, type TestnetGrant } from "../contracts/hl-testnet.js";
import { define_operation } from "../store/db-operation.js";
import { build_testnet_protections, TestnetDecimal, get_testnet_execution_target, get_testnet_limit_tif, get_testnet_read_revision,
  is_testnet_grant_active } from "./hl-testnet-grant.js";
import { enqueue_testnet_notice_if_current } from "./hl-testnet-notices.js";
import { has_testnet_protection_conflict } from "./hl-testnet-order-evidence.js";
import { get_previous_testnet_cancel, get_protected_cancel_target, is_activated_cancel_order, is_protected_cancel_group_quantity_consistent,
  is_protected_cancel_order, record_protected_cancel_preflight_blocker_if_verified, testnet_target_status as order_status,
  testnet_terminal_status as terminal_order_status } from "./hl-testnet-protected-cancel.js";
import { get_hl_account_network, protected_cancel_basis, record_testnet_evidence, require_testnet_update, testnet_cancel_target, testnet_fill_evidence_version,
  testnet_order_identity, testnet_request, testnet_scope, type ProtectedCancelBasis } from "./hl-testnet-records.js";
import { cancel_order_job, get_approved_testnet_item, settle_testnet_approval_if_legacy, settle_testnet_cancel_approval_if_saved_blocker,
  settle_testnet_cancels_if_saved_blocker, settle_unsent_testnet_cancel } from "./order-proposals.js";

const dispatch = z.object({ grant: testnet_grant, item_ref: z.uuid(), facts: testnet_snapshot,
  cancel: observation_envelope.optional(), notify_telegram: z.boolean().optional() });

type CancelScope = { order_ref: string; session_ref: string; binding_ref: string };

function get_testnet_cancel_target(db: DatabaseSync, grant: TestnetGrant, scope: CancelScope, now: number,
  terminal_basis?: ProtectedCancelBasis) {
  const { order_ref, session_ref, binding_ref } = scope;
  const row = z.object({ request_json: z.string(), oid: z.string(), cloid: z.string(), status: order_status,
    price: positive_decimal, quantity: positive_decimal, filled_quantity: nonnegative_decimal.nullable(),
    attempt_ref: z.uuid(), revision: z.int(), observation_ref: z.uuid(), exchange_updated_at: z.int(),
    created_at: z.int(), observed_at: z.int(), native_status: native_order_status }).safeParse(db.prepare(`
    SELECT a.request_json,o.exchange_order_id oid,o.native_relationship_json->>'cloid' cloid,o.status,o.price,o.quantity,
      o.filled_quantity,o.attempt_id attempt_ref,o.revision,o.last_observation_id observation_ref,o.exchange_updated_at,
      r.observed_at,r.content_json->>'$.fact.created_at_ms' created_at,r.content_json->>'$.fact.native_status' native_status
    FROM orders o JOIN order_attempts a ON a.id=o.attempt_id
    JOIN context_records r ON r.id=o.last_observation_id AND r.kind='observation' AND r.source=?
      AND r.account_id=o.account_id AND r.session_id=o.origin_session_id AND r.scope_json->>'binding_ref'=a.binding_id
      AND r.content_json->>'$.fact.exchange_order_id'=o.exchange_order_id
      AND r.content_json->>'$.fact.client_order_id'=o.native_relationship_json->>'cloid'
      AND r.content_json->>'$.fact.status'=o.status AND r.content_json->>'$.fact.exchange_updated_at'=o.exchange_updated_at
    WHERE o.id=? AND o.account_id=? AND o.origin_session_id=? AND a.binding_id=? AND a.operation_key='place'
      AND a.request_json->>'mode'=? AND o.exchange_namespace='perp' AND o.attribution_source='submission'`)
    .get(`hyperliquid:${get_hl_network(grant.network)}:rest_order_status`, order_ref, grant.account_ref, session_ref, binding_ref, get_hl_mode(grant.network)));
  if (!row.success) return;
  const { request_json, oid, cloid, price, quantity, ...state } = row.data;
  const request = testnet_request.parse(JSON.parse(request_json));
  if (request.operation_key !== "place" || request.scope.account_id !== grant.account_ref
    || request.scope.external_account_id !== grant.account_address || request.scope.network !== get_hl_network(grant.network)
    || request.market !== grant.market) return;
  if (request.orders.length !== 1) return get_protected_cancel_target(db, grant, scope, grant.market, now, terminal_basis);
  const [identity] = request.orders;
  if (!identity || identity.cloid !== cloid || identity.price !== price || identity.quantity !== quantity) return;
  return { ...testnet_cancel_target.parse({ order_ref, oid, identity }), ...state };
}

type CancelTarget = NonNullable<ReturnType<typeof get_testnet_cancel_target>>;

function get_testnet_cancel_approval_basis(db: DatabaseSync, item_ref: string, grant: TestnetGrant, observed_at?: number) {
  // An in-flight read can outlive the approval that selected its target. Its sealed basis still identifies that read.
  const row = z.object({ order_ref: z.uuid(), session_ref: z.uuid(), binding_ref: z.uuid(),
    oid: z.string(), price: positive_decimal, quantity: positive_decimal, filled_quantity: nonnegative_decimal.nullable(),
    failed_attempt_ref: z.uuid().nullable(),
    protection: z.string().nullable().transform(value => value === null ? undefined : protected_cancel_basis.parse(JSON.parse(value))) }).safeParse(db.prepare(`
    SELECT i.intent_json->>'order_ref' order_ref,i.session_id session_ref,b.id binding_ref,
      basis.value->>'$.cancellation.exchange_order_id' oid,basis.value->>'$.cancellation.price' price,
      basis.value->>'$.cancellation.quantity' quantity,basis.value->>'$.cancellation.filled_quantity' filled_quantity,
      basis.value->>'$.cancellation.failed_attempt_ref' failed_attempt_ref,basis.value->'$.cancellation.protection' protection
    FROM proposal_items i JOIN proposal_views v ON v.id=i.approved_view_id AND v.proposal_id=i.proposal_id
    JOIN account_bindings b ON b.id=i.intent_json->>'binding_ref' AND b.account_id=i.account_id AND b.session_id=i.session_id
      AND b.status='active' AND b.closed_at IS NULL
    JOIN json_each(v.calculation_basis_json,'$.items') basis ON basis.value->>'item_ref'=i.id
    WHERE i.id=? AND i.account_id=? AND i.kind='order' AND (
      (? IS NULL AND i.status='approved' AND i.superseded_by_view_id IS NULL) OR EXISTS (
        SELECT 1 FROM jobs j WHERE j.item_id=i.id AND j.kind='submit_order' AND j.dedupe_key='submit_order:'||i.id
          AND j.payload_json=? AND j.attempts=0 AND j.created_at<=? AND (
            (j.status='queued' AND i.status='approved' AND i.superseded_by_view_id IS NULL) OR
            (j.status='cancelled' AND i.status IN ('rejected','deferred','superseded','failed')))))
      AND i.intent_json->>'action'='cancel' AND basis.value->>'$.cancellation.exchange_namespace'='perp'
      AND basis.value->>'$.testnet.fingerprint'=? AND NOT EXISTS (SELECT 1 FROM order_attempts a WHERE a.item_id=i.id)`)
    .get(item_ref, grant.account_ref, observed_at ?? null, get_hl_job(grant.network), observed_at ?? null, build_testnet_basis(grant).fingerprint));
  return row.success ? row.data : undefined;
}

function get_testnet_cancel_observation(scope: z.output<typeof testnet_scope>, market: string,
  envelope: z.output<typeof observation_envelope> | undefined, now: number) {
  if (envelope?.source !== "rest_order_status" || envelope.lookup.kind !== "oid" || envelope.market !== market
    || envelope.observed_at_ms > now || now - envelope.observed_at_ms > testnet_freshness_ms) return;
  try {
    const observation = parse_exchange_observation(scope, envelope);
    if (observation.kind !== "orders") return;
    const [order] = observation.orders;
    if (order?.source === "rest_order_status") return { order, observed_at: observation.observed_at_ms };
  } catch { return; }
}

type CancelObservation = NonNullable<ReturnType<typeof get_testnet_cancel_observation>>;

function is_current_testnet_cancel_observation(db: DatabaseSync, target: CancelTarget, { order, observed_at }: CancelObservation) {
  const { fact, details } = order;
  const expected = target.identity;
  if (order.lookup.kind !== "oid" || order.lookup.value !== target.oid) return false;
  const matches = target.protection?.version === 2
    ? fact.created_at_ms === target.created_at && is_activated_cancel_order(order, expected, target.oid)
    : target.protection ? is_protected_cancel_order(order, expected, target.oid, target.created_at)
    : fact.exchange_order_id === target.oid && fact.client_order_id === expected.cloid && fact.price === expected.price
      && fact.quantity === expected.quantity && fact.side === expected.side && details.reduce_only === expected.reduce_only
      && details.is_trigger === !!expected.trigger_price && (!expected.trigger_price || details.trigger_price === expected.trigger_price)
      && !details.position_tpsl && details.children.length === 0 && fact.created_at_ms === target.created_at;
  if (!matches || observed_at < target.observed_at || fact.exchange_updated_at < target.exchange_updated_at
    || (target.protection?.parent && observed_at < target.protection.parent.updated_at)
    || (terminal_order_status.safeParse(target.status).success && (fact.status !== target.status || fact.native_status !== target.native_status))) return false;

  const fills = db.prepare("SELECT quantity,executed_at FROM fills WHERE order_id=?").all(target.order_ref);
  const filled = fills.reduce((sum, fill) => sum.plus(positive_decimal.parse(fill.quantity)), new TestnetDecimal(0));
  const known = TestnetDecimal.max(filled, target.filled_quantity ?? "0");
  const terminal = terminal_order_status.safeParse(fact.status).success;
  return known.lte(expected.quantity) && (fact.filled_quantity === null || known.lte(fact.filled_quantity))
    && (fact.status !== "rejected" || known.isZero())
    && (!terminal || fills.every(fill => z.int().parse(fill.executed_at) <= fact.exchange_updated_at));
}

function record_testnet_cancel_target_observation(db: DatabaseSync, scope: CancelScope & { account_ref: string }, target: CancelTarget,
  { order, observed_at }: CancelObservation, now: number) {
  const observation_ref = record_testnet_evidence(db, { ...scope, attempt_ref: target.attempt_ref },
    "observation", "rest_order_status", order, now, observed_at);
  const { fact } = order;
  require_testnet_update(db.prepare(`UPDATE orders SET status=?,filled_quantity=coalesce(?,filled_quantity),last_observation_id=?,
    exchange_updated_at=?,revision=revision+1 WHERE id=? AND revision=?`)
    .run(fact.status, fact.filled_quantity, observation_ref, fact.exchange_updated_at, target.order_ref, target.revision));
  return observation_ref;
}

function settle_testnet_cancel_if_already_sent(db: DatabaseSync, item_ref: string, account_ref: string,
  { order_ref, failed_attempt_ref }: { order_ref: string; failed_attempt_ref: string | null }, now: number) {
  const previous = get_previous_testnet_cancel(db, account_ref, order_ref);
  if (!previous || (previous.failed_attempt_ref !== null && previous.failed_attempt_ref === failed_attempt_ref)) return;
  const execution = { network: get_hl_account_network(db, account_ref), state: "failed", reason: "cancel_already_sent", order_ref,
    previous_attempt_ref: previous.attempt_ref, requires_confirmation: true };
  require_testnet_update(db.prepare("UPDATE proposal_items SET status='failed',execution_json=? WHERE id=? AND status='approved'")
    .run(JSON.stringify(execution), item_ref));
  cancel_order_job(db, item_ref, now);
  return { kind: "settled" } as const;
}

function settle_testnet_cancel_if_saved_target_changed(db: DatabaseSync, item_ref: string, grant: TestnetGrant, now: number) {
  // This path only closes unsent jobs on persisted evidence, including changes that invalidate the original basis.
  if (!grant.allow_cancel || !is_testnet_grant_active(db, grant, now)) return;
  const approved = get_approved_testnet_item(db, item_ref, grant, now, { allow_terminal_cancel_target: true });
  if (approved?.item.intent.action === "cancel") {
    const { intent, basis: { cancellation } } = approved.item;
    const protection = typeof cancellation === "object" ? cancellation?.protection : undefined;
    if (protection) {
      const scope = { ...intent, session_ref: approved.session_ref };
      const target = get_testnet_cancel_target(db, grant, scope, now, protection);
      const terminal = terminal_order_status.safeParse(target?.status);
      if (target && terminal.success) {
        return settle_unsent_testnet_cancel(db, item_ref, scope, terminal.data, target.observation_ref, "target_already_terminal", now);
      }
    }
  }
  const basis = get_testnet_cancel_approval_basis(db, item_ref, grant);
  if (basis?.protection) {
    if (has_testnet_protection_conflict(db, { ...basis, account_ref: grant.account_ref, attempt_ref: basis.protection.attempt_ref })) return;
    const blocked = settle_testnet_cancel_approval_if_saved_blocker(db, item_ref, grant, grant.market, basis, now);
    if (blocked) return blocked;
    const duplicate = settle_testnet_cancel_if_already_sent(db, item_ref, grant.account_ref, basis, now);
    if (duplicate) return duplicate;
  }
  const target = basis && get_testnet_cancel_target(db, grant, basis, now);
  if (!target || !basis || target.filled_quantity === null || terminal_order_status.safeParse(target.status).success
    || basis.oid !== target.oid || basis.price !== target.identity.price || basis.quantity !== target.identity.quantity) return;
  const saved_protection = basis.protection;
  const current_protection = target.protection;
  if ((saved_protection || current_protection) && (!saved_protection || !current_protection
    || current_protection.updated_at < saved_protection.updated_at
    || !isDeepStrictEqual({ ...current_protection, updated_at: saved_protection.updated_at }, saved_protection))) return;
  if (basis.filled_quantity === null || new TestnetDecimal(basis.filled_quantity).lt(target.filled_quantity)
    || (saved_protection && current_protection && saved_protection.updated_at < current_protection.updated_at)) {
    return settle_unsent_testnet_cancel(db, item_ref, basis, target.status, target.observation_ref, "cancel_basis_changed", now);
  }
}

function get_next_testnet_submission(db: DatabaseSync, grant: TestnetGrant) {
  const now = Date.now();
  const execution_target = get_testnet_execution_target(db, grant, now);
  if (!execution_target) return;
  const earliest = db.prepare(`SELECT j.item_id FROM jobs j JOIN proposal_items i ON i.id=j.item_id
    WHERE j.kind='submit_order' AND j.status='queued' AND j.payload_json=? AND j.available_at<=? AND i.account_id=?
    ORDER BY j.available_at,j.rowid LIMIT 1`).get(get_hl_job(grant.network), now, grant.account_ref);
  if (!earliest) return;
  const item_ref = z.uuid().parse(earliest.item_id);
  const approval = get_approved_testnet_item(db, item_ref, grant, now, { allow_terminal_cancel_target: true });
  if (!approval) return { kind: "inapplicable", item_ref } as const;
  const { intent } = approval.item;
  const session_ref = approval.session_ref;
  if (intent.action === "place") return { kind: "place", item_ref, execution_target, session_ref, position_effect: intent.position_effect } as const;
  const { cancellation } = approval.item.basis;
  const protection = typeof cancellation === "object" ? cancellation?.protection : undefined;
  const target = get_testnet_cancel_target(db, grant, { ...intent, session_ref }, now, protection);
  if (!target || (protection && terminal_order_status.safeParse(target.status).success)) return { kind: "inapplicable", item_ref } as const;
  return { kind: "cancel", item_ref, execution_target, target, session_ref } as const;
}

function get_testnet_protection_notional(orders: readonly z.output<typeof testnet_order_identity>[]) {
  return orders.filter(order => order.role !== "parent").reduce((sum, order) =>
    sum.plus(new TestnetDecimal(order.quantity).times(order.price)), new TestnetDecimal(0));
}

function can_spend_testnet_grant(db: DatabaseSync, grant: TestnetGrant, notional: InstanceType<typeof TestnetDecimal>) {
  const previous = db.prepare(`SELECT request_json FROM order_attempts WHERE account_id=?
    AND request_json->>'mode'=? AND request_json->>'$.grant.grant_ref'=?`).all(grant.account_ref, get_hl_mode(grant.network), grant.grant_ref);
  if (previous.length >= grant.max_actions) return false;
  const used = previous.reduce((sum, row) => {
    const request = testnet_request.parse(JSON.parse(z.string().parse(row.request_json)));
    const with_parent = sum.plus(request.notional_usdc);
    return request.operation_key === "place" ? with_parent.plus(get_testnet_protection_notional(request.orders)) : with_parent;
  }, notional);
  return used.lte(grant.max_total_usdc);
}

function has_current_testnet_reduction_fills(db: DatabaseSync, facts: z.output<typeof testnet_snapshot>, now: number) {
  const evidence = facts.reduction_fills;
  if (!evidence) return false;
  const { through, orders_observed_at, page } = evidence;
  if (orders_observed_at < facts.observed_at || through < Math.max(orders_observed_at, facts.account_at)
    || page.observed_at_ms < through || page.observed_at_ms > now || page.market !== facts.asset.coin) return false;
  try {
    const { observation, saturated } = parse_testnet_fill_page(testnet_scope.parse(facts.scope), page,
      { start_ms: facts.account_at, end_ms: through });
    if (saturated || observation.fills.length !== 0) return false;
  } catch { return false; }
  // A fresh page can still lag an execution already verified by the independent reconciler.
  return !db.prepare(`SELECT 1 FROM fills WHERE account_id=? AND exchange_namespace='perp'
    AND exchange_fill_id GLOB ? AND executed_at>=? LIMIT 1`)
    .get(facts.scope.account_id, `${facts.asset.coin}:*`, facts.account_at);
}

function start_testnet_submission(db: DatabaseSync, { grant, item_ref, facts, cancel, notify_telegram }: z.output<typeof dispatch>) {
  const now = Date.now();
  const exchange_scope = testnet_scope.parse({ account_id: grant.account_ref, external_account_id: grant.account_address,
    exchange: "hyperliquid", network: get_hl_network(grant.network) });
  const observation = get_testnet_cancel_observation(exchange_scope, grant.market, cancel, now);
  // Persist read evidence independently of dispatch eligibility. Only still-approved items can be settled.
  if (observation && get_testnet_read_revision(db, grant.account_ref, grant.account_address, grant.network) === grant.read_revision) {
    const basis = get_testnet_cancel_approval_basis(db, item_ref, grant, observation.observed_at);
    const protection = basis?.protection;
    const preflight_ref = basis && protection && record_protected_cancel_preflight_blocker_if_verified(db, grant, basis, grant.market,
      protection, observation, now, { read_revision: grant.read_revision, telegram: notify_telegram === true });
    if (preflight_ref) {
      settle_testnet_cancels_if_saved_blocker(db, grant, grant.market, { ...basis, attempt_ref: protection.attempt_ref }, now, preflight_ref);
      return { kind: "settled" } as const;
    }
  }
  if (facts.scope.account_id !== grant.account_ref || facts.scope.external_account_id !== grant.account_address
    || facts.scope.network !== exchange_scope.network || facts.asset.network !== exchange_scope.network
    || facts.asset.coin !== grant.market || facts.signer_address !== grant.signer_address) return;
  const terminal_status = terminal_order_status.safeParse(observation?.order.fact.status);
  if (grant.allow_cancel && is_testnet_grant_active(db, grant, now)) {
    const approved_cancel = get_testnet_cancel_approval_basis(db, item_ref, grant);
    const settled = approved_cancel && settle_testnet_cancel_approval_if_saved_blocker(db, item_ref, grant, grant.market, approved_cancel, now);
    if (settled) return settled;
  }
  const approval = get_approved_testnet_item(db, item_ref, grant, now, { allow_terminal_cancel_target: terminal_status.success });
  if (!approval) return;
  const { intent, basis } = approval.item;
  const execution_target = get_testnet_execution_target(db, grant, now);
  if (!execution_target) return;
  const { account } = execution_target;
  const signer_expiry = "master_address" in execution_target
    ? grant.network === "MAINNET"
      ? get_mainnet_subaccount_signer_expiry(facts, execution_target.master_address, now)
      : get_testnet_subaccount_signer_expiry(facts, execution_target.master_address, intent.action === "place" ? "order" : "cancel", now)
    : facts.subaccount_authorization === undefined ? facts.signer_valid_until : undefined;
  if (signer_expiry === undefined) return;
  const capacity = intent.action === "place" && intent.position_effect === "increase"
    ? get_testnet_increase_capacity(facts, now) : undefined;
  if (intent.action === "place" && intent.position_effect === "increase" && !capacity) return;
  const expiry = Math.min(grant.expires_at_ms, signer_expiry, now + 5000,
    capacity?.valid_until ?? Infinity, Math.min(facts.observed_at, facts.account_at, facts.book_at,
      intent.action === "cancel" && typeof basis.cancellation === "object" && basis.cancellation?.protection
        ? observation?.observed_at ?? Infinity : Infinity) + testnet_freshness_ms);
  if (expiry <= now + 1000 || facts.observed_at > now || facts.account_at > now || facts.book_at > now
    || new TestnetDecimal(facts.bid).gte(facts.ask)) return;
  // Older attempts can have a saved reconciliation conflict without a corresponding review record.
  if (db.prepare(`SELECT 1 FROM order_attempts a WHERE a.account_id=? AND a.request_json->>'mode'=?
    AND (a.status IN ('running','response_lost') OR EXISTS (SELECT 1 FROM context_records r WHERE r.account_id=a.account_id
      AND r.session_id=a.session_id AND r.source=? AND r.scope_json->>'attempt_ref'=a.id
      AND r.content_json->>'reason'='conflict') OR EXISTS (SELECT 1 FROM jobs j WHERE j.attempt_id=a.id
      AND j.kind='reconcile_order' AND j.payload_json=? AND j.dedupe_key='reconcile_order:'||a.id
      AND j.error_json->>'reason'='conflict'))`).get(grant.account_ref, get_hl_mode(grant.network), `hyperliquid:${exchange_scope.network}:manual_review`, get_hl_job(grant.network))) return;
  const identity = { item_ref, operation_key: intent.action };
  const asset = facts.asset;
  let prepared: PreparedAction;
  let notional = new TestnetDecimal(0);
  let target;
  if (intent.action === "cancel") {
    const scope = { ...intent, session_ref: approval.session_ref };
    const approved_basis = basis.cancellation;
    target = get_testnet_cancel_target(db, grant, scope, now);
    if (!observation || !target || !is_current_testnet_cancel_observation(db, target, observation)) return;
    const { fact } = observation.order;
    if (terminal_status.success) {
      if (target.protection) return;
      const observation_ref = record_testnet_cancel_target_observation(db, scope, target, observation, now);
      if (fact.native_status === "marginCanceled") {
        enqueue_testnet_notice_if_current(db, { read_revision: grant.read_revision, telegram: notify_telegram === true },
          target.attempt_ref, scope.order_ref, { kind: "account_anomaly", role: target.identity.role }, now);
      }
      return settle_unsent_testnet_cancel(db, item_ref, scope, terminal_status.data, observation_ref, "target_already_terminal", now);
    }
    if ((fact.status !== "open" && fact.status !== "partially_filled") || fact.filled_quantity === null) return;
    if (!approved_basis || typeof approved_basis === "string" || approved_basis.filled_quantity === undefined) return;
    const approved_fill = new TestnetDecimal(approved_basis.filled_quantity);
    if (approved_fill.gt(fact.filled_quantity)) return;
    if (approved_basis.status !== fact.status || approved_fill.lt(fact.filled_quantity)
      || (target.protection && approved_basis.protection?.updated_at !== fact.exchange_updated_at)) {
      if (target.protection) return;
      const observation_ref = record_testnet_cancel_target_observation(db, scope, target, observation, now);
      return settle_unsent_testnet_cancel(db, item_ref, scope, fact.status, observation_ref, "cancel_basis_changed", now);
    }
    if (target.protection && !isDeepStrictEqual(approved_basis.protection, target.protection)) return;
    if (target.protection?.version === 2
      && !is_protected_cancel_group_quantity_consistent(db, grant, { ...scope, oid: target.oid }, grant.market, target.protection)) return;
    prepared = prepare_cancel_action({ account, asset, identity,
      order: { scope: account.scope, market: grant.market, target: { kind: "oid", value: target.oid } } });
  } else {
    const time_in_force = get_testnet_limit_tif(intent);
    if (intent.quantity.kind !== "absolute" || intent.quantity.unit !== "base" || intent.method.kind !== "limit"
      || time_in_force === undefined || facts.open_orders !== 0) return;
    const size = new TestnetDecimal(intent.quantity.quantity);
    const position = new TestnetDecimal(facts.position);
    const protections = build_testnet_protections(intent, intent.quantity.quantity, facts.mark);
    if (!protections || (protections.length && !position.isZero())
      || protections.some(child => size.times(child.limit_price).gt(grant.max_order_usdc))) return;
    const opposite = !position.isZero() && position.isNeg() === (intent.side === "buy");
    notional = size.times(TestnetDecimal.max(intent.method.price, facts.ask));
    if (notional.gt(grant.max_order_usdc)) return;
    if (intent.position_effect === "increase"
      ? opposite || !capacity || notional.gt(capacity.available) || (capacity.max_quantity !== undefined && size.gt(capacity.max_quantity))
      : !opposite || size.gt(position.abs()) || !has_current_testnet_reduction_fills(db, facts, now)) return;
    try {
      prepared = prepare_place_action({ account, asset, identity, order: { market: intent.market, side: intent.side,
        position_effect: intent.position_effect, quantity: intent.quantity.quantity, limit_price: intent.method.price,
        time_in_force, protections } });
    } catch { return; }
  }
  const orders = prepared.kind === "place" ? prepared.orders.map(({ role, wire }) => testnet_order_identity.parse({
    role, cloid: wire.c, quantity: wire.s, price: wire.p, side: wire.b ? "buy" : "sell", reduce_only: wire.r,
    ...("trigger" in wire.t && { trigger_price: wire.t.trigger.triggerPx }),
    ...("limit" in wire.t && wire.t.limit.tif === "Ioc" && { time_in_force: wire.t.limit.tif }),
  })) : undefined;
  const total = orders ? notional.plus(get_testnet_protection_notional(orders)) : notional;
  if (!can_spend_testnet_grant(db, grant, total)) return;
  const nonce = allocate_testnet_nonce_if_available(db, grant.signer_address, now, expiry, exchange_scope.network);
  if (nonce === undefined) return;
  const wire = encode_signing_input({ prepared, nonce, expires_after: expiry, now_ms: now });
  const request = testnet_request.parse({ mode: get_hl_mode(grant.network), scope: account.scope, market: grant.market,
    client_order_id: prepared.client_order_id, operation_key: prepared.kind, signer_address: grant.signer_address,
    grant: build_testnet_basis(grant), read_revision: grant.read_revision, nonce, expires_at_ms: expiry,
    ...(wire.vaultAddress !== null && { vault_address: wire.vaultAddress }),
    notional_usdc: notional.toFixed(), action_hash: createHash("sha256").update(wire.action_json).digest("hex"),
    ...(orders ? { orders } : { target: target && { order_ref: target.order_ref, oid: target.oid, identity: target.identity,
      ...(target.protection && { protection: target.protection, filled_quantity: target.filled_quantity }) } }) });
  const attempt_ref = randomUUID();
  const scope = { attempt_ref, account_ref: grant.account_ref, session_ref: approval.session_ref, binding_ref: intent.binding_ref };
  const { reduction_fills, ...snapshot } = facts;
  const calculation_facts = intent.action === "place" && intent.position_effect === "reduce" && reduction_fills
    ? { ...snapshot, reduction_fills: { orders_observed_at: reduction_fills.orders_observed_at, through: reduction_fills.through,
      observed_at_ms: reduction_fills.page.observed_at_ms, market_fill_count: 0 } } : snapshot;
  const calculation_ref = record_testnet_evidence(db, scope, "calculation", "preflight", { facts: calculation_facts, cancel, basis,
    view_ref: approval.view_ref, decision_ref: approval.decision_ref, action_json: wire.action_json }, now);
  db.prepare(`INSERT INTO order_attempts (id,item_id,account_id,session_id,binding_id,client_order_id,operation_key,
    request_json,calculation_record_id,status,schema_version,created_at,sent_at) VALUES (?,?,?,?,?,?,?,?,?,'running',1,?,?)`)
    .run(attempt_ref, item_ref, scope.account_ref, scope.session_ref, scope.binding_ref, request.client_order_id,
      request.operation_key, JSON.stringify(request), calculation_ref, now, now);
  require_testnet_update(db.prepare("UPDATE proposal_items SET status='executing' WHERE id=? AND status='approved'").run(item_ref));
  require_testnet_update(db.prepare(`UPDATE jobs SET status='succeeded',finished_at=?,attempts=1,claim_generation=claim_generation+1
    WHERE id=? AND status='queued'`).run(now, approval.job_ref));
  db.prepare(`INSERT INTO jobs (id,kind,scope_id,attempt_id,dedupe_key,payload_json,schema_version,status,available_at,max_attempts,created_at)
    VALUES (?,'reconcile_order',?,?,?,?,1,'queued',?,3,?)`).run(randomUUID(), approval.scope_ref, attempt_ref,
      `reconcile_order:${attempt_ref}`, get_hl_job(grant.network), now, now);
  return { kind: "dispatch", scope, prepared, request } as const;
}

export const testnet_execution_operations = {
  get_next_testnet_submission: define_operation("read", testnet_grant, get_next_testnet_submission),
  start_testnet_submission: define_operation("write", dispatch, start_testnet_submission),
  delay_testnet_submission: define_operation("write", z.object({ item_ref: z.uuid(), grant: testnet_grant }), (db, { item_ref, grant }) => {
    const now = Date.now();
    if (settle_testnet_approval_if_legacy(db, item_ref, grant.account_ref, now)
      || settle_testnet_cancel_if_saved_target_changed(db, item_ref, grant, now)) return;
    db.prepare(`UPDATE jobs SET available_at=? WHERE item_id=? AND kind='submit_order' AND status='queued' AND payload_json=?
      AND EXISTS (SELECT 1 FROM proposal_items i WHERE i.id=item_id AND i.account_id=?)`)
      .run(now + 2000, item_ref, get_hl_job(grant.network), grant.account_ref);
    return undefined;
  }),
  record_testnet_submission: define_operation("write", z.object({ attempt_ref: z.uuid(), receipt: z.object({ kind: z.enum(["order_reports", "cancel_report", "unresolved"]), state: z.string().optional(),
    orders: z.array(z.object({ role: z.string(), cloid: z.string(), state: z.string(), exchange_order_id: z.string().optional(),
      echoed_cloid: z.string().optional() })).optional() }) }),
    (db, { attempt_ref, receipt }) => {
      const row = db.prepare(`SELECT a.revision,a.account_id account_ref,a.session_id session_ref,a.binding_id binding_ref,ac.network
        FROM order_attempts a JOIN accounts ac ON ac.id=a.account_id AND ac.exchange='hyperliquid'
        WHERE a.id=? AND ac.network IN ('MAINNET','TESTNET') AND a.request_json->>'mode'='hyperliquid_'||lower(ac.network)
          AND (status='running' OR ((operation_key='place' OR request_json->'$.target.protection' IS NOT NULL)
            AND status IN ('response_lost','succeeded','failed')
            AND NOT EXISTS (SELECT 1 FROM context_records WHERE id=receipt_record_id AND source='hyperliquid:'||lower(ac.network)||':submission')))`)
        .get(attempt_ref);
      if (!row) return;
      const now = Date.now();
      const scope = z.object({ account_ref: z.uuid(), session_ref: z.uuid(), binding_ref: z.uuid(), revision: z.int(), network: z.enum(["MAINNET", "TESTNET"]) }).parse(row);
      const record = record_testnet_evidence(db, { ...scope, attempt_ref }, "receipt", "submission", receipt, now);
      // A concurrent reconciler may have advanced the attempt before the sender received its reply.
      require_testnet_update(db.prepare(`UPDATE order_attempts SET receipt_record_id=?,
        status=CASE WHEN status='running' THEN 'response_lost' ELSE status END,
        revision=revision+1 WHERE id=? AND revision=?`).run(record, attempt_ref, scope.revision));
      // A completed job starts fresh on a late receipt. A queued job retains its cursor and any evidence gap.
      db.prepare(`UPDATE jobs SET status='queued',available_at=?,finished_at=NULL,
        error_json=CASE WHEN status='succeeded' THEN json_object('evidence_version',?) ELSE error_json END
        WHERE attempt_id=? AND kind='reconcile_order' AND payload_json=? AND status IN ('queued','succeeded')`)
        .run(now, testnet_fill_evidence_version, attempt_ref, get_hl_job(scope.network));
      return undefined;
    }),
};

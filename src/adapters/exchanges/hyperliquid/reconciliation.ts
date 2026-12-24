import { z } from "zod";
import { Finance } from "../wire.js";
import type { OrderRole, PreparedAction } from "./actions.js";
import type { FillFact, Observation, OrderObservation } from "./observations.js";
import { exchange_namespace, is_same_account, timestamp_ms, type AccountScope, type OrderLookup } from "./scope.js";

type FillObservation = Extract<Observation, { kind: "fills" }>;
type FillKey = Pick<FillFact, "account_id" | "exchange_namespace" | "exchange_fill_id">;

export function is_same_fill(left: FillFact, right: FillFact): boolean {
  return left.account_id === right.account_id && left.exchange_namespace === right.exchange_namespace &&
    left.exchange_fill_id === right.exchange_fill_id && left.exchange_order_id === right.exchange_order_id &&
    left.market === right.market && left.side === right.side && left.native_hash === right.native_hash &&
    left.price === right.price && left.quantity === right.quantity && left.fee === right.fee &&
    left.fee_asset === right.fee_asset && left.executed_at === right.executed_at;
}

// Call inside the transaction that inserts the returned facts under the existing fills unique key.
export function plan_fill_inserts(args: {
  scope: AccountScope; observations: readonly FillObservation[]; get_fill: (key: FillKey) => FillFact | undefined;
}): { kind: "ready"; inserts: readonly { fact: FillFact; observation: FillObservation }[]; duplicates: number }
  | { kind: "conflict"; reason: "scope_mismatch" | "conflicting_fill"; exchange_fill_id?: string } {
  const batch = new Map<string, { fact: FillFact; observation: FillObservation }>();
  let duplicates = 0;
  for (const observation of args.observations) {
    if (!is_same_account(args.scope, observation.scope)) return { kind: "conflict", reason: "scope_mismatch" };
    for (const fact of observation.fills) {
      if (fact.account_id !== args.scope.account_id || fact.exchange_namespace !== exchange_namespace) {
        return { kind: "conflict", reason: "scope_mismatch" };
      }
      const previous = batch.get(fact.exchange_fill_id)?.fact ?? args.get_fill({ account_id: fact.account_id,
        exchange_namespace, exchange_fill_id: fact.exchange_fill_id });
      if (previous) {
        if (!is_same_fill(previous, fact)) return { kind: "conflict", reason: "conflicting_fill",
          exchange_fill_id: fact.exchange_fill_id };
        duplicates++;
      } else {
        batch.set(fact.exchange_fill_id, { fact, observation });
      }
    }
  }
  return { kind: "ready", inserts: [...batch.values()], duplicates };
}

type OrderFact = OrderObservation["fact"];

function is_terminal_order(fact: OrderFact): boolean {
  return fact.status === "filled" || fact.status === "cancelled" || fact.status === "rejected";
}

export function reconcile_order_fact(current: OrderFact | undefined, incoming: OrderFact): "apply" | "ignore" | "conflict" {
  if (!current) return "apply";
  if (current.account_id !== incoming.account_id || current.exchange_namespace !== incoming.exchange_namespace ||
      current.exchange_order_id !== incoming.exchange_order_id || current.market !== incoming.market ||
      current.side !== incoming.side || current.created_at_ms !== incoming.created_at_ms ||
      (current.client_order_id && incoming.client_order_id && current.client_order_id !== incoming.client_order_id)) {
    return "conflict";
  }
  if (incoming.exchange_updated_at < current.exchange_updated_at) {
    return is_terminal_order(incoming) && incoming.native_status !== current.native_status ? "conflict" : "ignore";
  }
  if (incoming.exchange_updated_at === current.exchange_updated_at) {
    if (current.native_status !== incoming.native_status || current.price !== incoming.price || current.quantity !== incoming.quantity ||
        current.remaining_quantity !== incoming.remaining_quantity) return "conflict";
    return !current.client_order_id && incoming.client_order_id ? "apply" : "ignore";
  }
  if (is_terminal_order(current) && (incoming.native_status !== current.native_status
    || incoming.remaining_quantity !== current.remaining_quantity)) return "conflict";
  if (incoming.status === "cancelled" && current.filled_quantity !== null && incoming.filled_quantity !== null
    && new Finance(incoming.filled_quantity).lt(current.filled_quantity)) return "conflict";
  return "apply";
}

type Freshness = { now_ms: number; max_age_ms: number };
type OrderHistory = Extract<OrderObservation, { source: "rest_order_status" }>;

function is_lookup_match(left: OrderLookup, right: OrderLookup): boolean {
  return left.kind === right.kind && left.value === right.value;
}

function find_order_history(args: { scope: AccountScope; market: string; lookup: OrderLookup;
  observations: readonly Observation[]; freshness: Freshness }): OrderHistory | undefined {
  const now = timestamp_ms.parse(args.freshness.now_ms);
  const max_age = z.int().positive().parse(args.freshness.max_age_ms);
  let latest: { history: OrderHistory; observed_at_ms: number } | undefined;
  let missing_at = -1;
  for (const observation of args.observations) {
    if (!is_same_account(args.scope, observation.scope) || observation.market !== args.market ||
        observation.observed_at_ms > now) continue;
    if (observation.kind === "unknown_order" && is_lookup_match(observation.lookup, args.lookup)) {
      missing_at = Math.max(missing_at, observation.observed_at_ms);
    }
    if (observation.kind !== "orders") continue;
    for (const history of observation.orders) {
      if (history.source !== "rest_order_status" || !is_lookup_match(history.lookup, args.lookup) ||
          history.fact.market !== args.market || history.fact.account_id !== args.scope.account_id) continue;
      const decision = reconcile_order_fact(latest?.history.fact, history.fact);
      if (decision === "conflict") return;
      const same_update = latest && history.fact.exchange_updated_at === latest.history.fact.exchange_updated_at;
      if (latest && same_update) {
        const before = latest.history.details;
        const after = history.details;
        if (before.is_trigger !== after.is_trigger || before.trigger_price !== after.trigger_price ||
            before.reduce_only !== after.reduce_only || before.position_tpsl !== after.position_tpsl) return;
      }
      if (decision === "apply" || (latest && same_update && observation.observed_at_ms > latest.observed_at_ms)) {
        latest = { history, observed_at_ms: observation.observed_at_ms };
      }
    }
  }
  if (!latest || latest.observed_at_ms <= missing_at || now - latest.observed_at_ms > max_age) return;
  for (const observation of args.observations) {
    if (observation.kind !== "orders" || observation.source !== "ws_order_updates" ||
        !is_same_account(args.scope, observation.scope) || observation.market !== args.market ||
        observation.observed_at_ms > now) continue;
    const { fact } = latest.history;
    if (observation.orders.some(({ fact: update }) => update.exchange_order_id === fact.exchange_order_id &&
        (reconcile_order_fact(fact, update) === "conflict" || update.exchange_updated_at > fact.exchange_updated_at))) return;
  }
  return latest.history;
}

type ObservedOrder = { state: "unverified" } | {
  state: "open" | "partially_filled" | "filled" | "cancelled" | "rejected" | "triggered";
  exchange_order_id: string; native_status: OrderFact["native_status"];
};

function report_order_state(history: OrderHistory | undefined): ObservedOrder {
  if (!history) return { state: "unverified" };
  const { fact } = history;
  const state = fact.native_status === "triggered" ? "triggered" : fact.status;
  if (state === "unknown") return { state: "unverified" };
  return { state, exchange_order_id: fact.exchange_order_id, native_status: fact.native_status };
}

type ProtectionOrder = { role: Exclude<OrderRole, "parent">; parent_client_order_id: string;
  parent_exchange_order_id: string | null; client_order_id: string; order: ObservedOrder };

function has_parent_fill(parent: OrderFact, scope: AccountScope, observations: readonly Observation[], now: number): boolean {
  return observations.some(observation => observation.kind === "fills" && observation.observed_at_ms <= now &&
    is_same_account(scope, observation.scope) && observation.fills.some(fill => fill.account_id === parent.account_id &&
      fill.exchange_order_id === parent.exchange_order_id && fill.market === parent.market && fill.side === parent.side &&
      fill.executed_at >= parent.created_at_ms && fill.executed_at <= parent.exchange_updated_at));
}

export function reconcile_submission(args: { prepared: PreparedAction; observations: readonly Observation[]; freshness: Freshness }) {
  const { prepared, observations, freshness } = args;
  const scope = prepared.account.scope;
  if (prepared.kind === "cancel") {
    const target = find_order_history({ scope, market: prepared.market, lookup: prepared.target, observations, freshness });
    return { kind: "cancel", target: report_order_state(target), next_action: "reconcile_only" } as const;
  }
  const lookup_order = (entry: (typeof prepared.orders)[number]) => {
    const order = find_order_history({ scope, market: prepared.market, lookup: { kind: "cloid", value: entry.wire.c },
      observations, freshness });
    if (!order) return;
    const { wire } = entry;
    const { fact, details } = order;
    if (fact.side !== (wire.b ? "buy" : "sell") || fact.quantity !== wire.s || fact.price !== wire.p ||
        details.reduce_only !== wire.r || details.position_tpsl) return;
    if ("trigger" in wire.t) {
      if (!details.is_trigger || details.trigger_price !== wire.t.trigger.triggerPx) return;
    } else if (details.is_trigger) return;
    return order;
  };
  const parent_entry = prepared.orders.find(entry => entry.role === "parent");
  const parent_history = parent_entry && lookup_order(parent_entry);
  const parent = parent_history?.fact;
  const can_activate_children = parent?.native_status === "filled" ||
    (parent?.native_status === "marginCanceled" && has_parent_fill(parent, scope, observations, freshness.now_ms));
  const protections: ProtectionOrder[] = [];
  for (const entry of prepared.orders) {
    if (entry.role === "parent") continue;
    const history = parent && lookup_order(entry);
    const distinct_order = history && history.fact.exchange_order_id !== parent?.exchange_order_id;
    const inactive = history?.fact.status === "cancelled" || history?.fact.status === "rejected";
    protections.push({ role: entry.role, parent_client_order_id: prepared.client_order_id,
      parent_exchange_order_id: parent?.exchange_order_id ?? null, client_order_id: entry.wire.c,
      order: report_order_state(distinct_order && (can_activate_children || inactive) ? history : undefined) });
  }
  const child_ids = protections.flatMap(child => child.order.state === "unverified" ? [] : [child.order.exchange_order_id]);
  const shares_native_id = new Set(child_ids).size !== child_ids.length;
  const has_filled_child = protections.some(child => child.order.state === "filled");
  const consistent_protections = protections.map(child => {
    const sibling_may_be_stale = has_filled_child && (child.order.state === "open" || child.order.state === "partially_filled");
    return shares_native_id || sibling_may_be_stale ? { ...child, order: { state: "unverified" } as const } : child;
  });
  return { kind: "place", parent: report_order_state(parent_history), protections: consistent_protections,
    coverage: protections.length ? "unverified" : "not_requested", next_action: "reconcile_only" } as const;
}
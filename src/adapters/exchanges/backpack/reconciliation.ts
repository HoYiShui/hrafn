import { decimal_units, format_decimal } from "./native.js";
import type { ClientId, FillObservation, Observation, OrderId, OrderObservation, OrderResponse, OrderStatus, Side,
  TriggerBy } from "./native.js";

export type OrderRef = { account_ref: string; symbol: string; order_id: string };
export type PlacementRef = { account_ref: string; symbol: string; client_id: ClientId; side: Side };
type CancelRef = Omit<OrderRef, "order_id"> & ({ order_id: string } | { client_id: ClientId });
type OrderEvidence = { order_id: OrderId; orders: Map<string, OrderObservation>; fills: Map<string, FillObservation> };
export const terminal_order_statuses: ReadonlySet<OrderStatus> = new Set(["Filled", "Cancelled", "Expired", "TriggerFailed"]);

function unique_value<T>(values: readonly (T | null)[]): T | null {
  const present = new Set(values.filter(value => value !== null));
  return present.size === 1 ? present.values().next().value ?? null : null;
}

function canonical_decimal(value: string | null): string | null {
  return value === null ? null : format_decimal(decimal_units(value));
}

function get_maximum(values: readonly (string | null)[]): bigint | null {
  let maximum: bigint | null = null;
  for (const value of values) {
    if (value === null) continue;
    const units = decimal_units(value);
    if (maximum === null || units > maximum) maximum = units;
  }
  return maximum;
}

function get_latest_ws(orders: readonly OrderObservation[]) {
  let latest: OrderObservation[] = [];
  let latest_time = -1n;
  for (const order of orders) {
    if (order.source.kind !== "ws") continue;
    const time = BigInt(order.source.engine_time_us);
    if (time > latest_time) {
      latest = [order];
      latest_time = time;
    } else if (time === latest_time) latest.push(order);
  }
  return latest;
}

function get_order_status(orders: readonly OrderObservation[]): OrderStatus | null {
  const statuses = orders.map(order => order.status).filter(status => status !== null);
  const terminal_statuses = statuses.filter(status => terminal_order_statuses.has(status));
  if (terminal_statuses.length) {
    const status = unique_value(terminal_statuses);
    if (status === null) return null;
    const timed_terminal = orders.some(order => order.source.kind === "ws" && order.status === status);
    if (timed_terminal && get_latest_ws(orders.filter(order => order.status !== null)).some(order => order.status !== status)) {
      return null;
    }
    return status;
  }
  for (const status of ["PartiallyFilled", "New", "TriggerPending"] as const) {
    if (statuses.includes(status)) return status;
  }
  return null;
}

function merge_fills(observations: readonly FillObservation[]) {
  const by_trade = new Map<string, FillObservation[]>();
  let has_unidentified_fill = false;
  for (const fill of observations) {
    if (fill.trade_id === null) {
      has_unidentified_fill = true;
      continue;
    }
    const rows = by_trade.get(fill.trade_id) ?? [];
    rows.push(fill);
    by_trade.set(fill.trade_id, rows);
  }
  const fills = [];
  const unresolved_trade_ids: string[] = [];
  let quantity = 0n;
  for (const [trade_id, rows] of [...by_trade].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
    const filled_quantity = unique_value(rows.map(row => canonical_decimal(row.quantity)));
    const price = unique_value(rows.map(row => canonical_decimal(row.price)));
    const side = unique_value(rows.map(row => row.side));
    const fees = rows.map(row => canonical_decimal(row.fee));
    const fee = unique_value(fees);
    const fee_symbol = unique_value(rows.map(row => row.fee_symbol));
    const conflicting_fee = (fee === null && fees.some(value => value !== null))
      || (fee_symbol === null && rows.some(row => row.fee_symbol !== null));
    if (filled_quantity === null || price === null || side === null || conflicting_fee) {
      unresolved_trade_ids.push(trade_id);
      continue;
    }
    quantity += decimal_units(filled_quantity);
    fills.push({ trade_id, quantity: filled_quantity, price, side,
      fee, fee_symbol, is_maker: unique_value(rows.map(row => row.is_maker)),
      engine_time_us: unique_value(rows.map(row => row.engine_time_us)),
      history_timestamp_utc: unique_value(rows.map(row => row.history_timestamp_utc)),
      sources: [...new Set(rows.map(row => row.source))].sort() });
  }
  return { fills, quantity, has_unidentified_fill, unresolved_trade_ids };
}

function get_order_view(evidence: OrderEvidence) {
  const orders = [...evidence.orders.values()];
  const observed_fills = [...evidence.fills.values()];
  const all = [...orders, ...observed_fills];
  const order_side = unique_value(all.map(row => row.side));
  const unique_fills = merge_fills(order_side === null ? [] : observed_fills);
  const latest_ws = get_latest_ws(orders);
  const quantities = latest_ws.length ? latest_ws : orders;
  const quantity = unique_value(quantities.map(row => canonical_decimal(row.quantity)));
  const cumulative = order_side === null ? null : get_maximum(orders.map(row => row.executed_quantity));
  const fill_quantity = unique_fills.fills.length ? unique_fills.quantity : null;
  const executed = cumulative === null || (fill_quantity !== null && fill_quantity > cumulative) ? fill_quantity : cumulative;
  const native_status = order_side === null ? null : get_order_status(orders);
  const total = quantity === null ? null : decimal_units(quantity);
  const status = native_status === "New" && executed !== null && executed > 0n
    ? total !== null && executed < total ? "PartiallyFilled" : null
    : native_status;
  const missing_final_quantity = (status === "Cancelled" || status === "Expired")
    && !orders.some(row => row.status === status && row.executed_quantity !== null);
  const has_remaining_snapshot = quantities.some(row => canonical_decimal(row.quantity) === quantity
    && row.status === status && row.executed_quantity !== null && decimal_units(row.executed_quantity) === executed);
  const remaining = status !== null && terminal_order_statuses.has(status) ? 0n
    : (status === "New" || status === "PartiallyFilled") && has_remaining_snapshot && executed !== null
      && total !== null && total >= executed ? total - executed : null;
  return {
    order_id: evidence.order_id, side: order_side, client_id: unique_value(all.map(row => row.client_id)),
    status, quantity, executed_quantity: missing_final_quantity || executed === null ? null : format_decimal(executed),
    cumulative_quantity: missing_final_quantity || cumulative === null ? null : format_decimal(cumulative),
    unique_fill_quantity: fill_quantity === null ? null : format_decimal(fill_quantity),
    remaining_open_quantity: remaining === null ? null : format_decimal(remaining),
    fills: unique_fills.fills, unresolved_trade_ids: unique_fills.unresolved_trade_ids,
    has_unidentified_fill: unique_fills.has_unidentified_fill,
  };
}

export function get_cancel_outcome(ref: CancelRef, response: OrderResponse): "accepted" | "cancelled" | "unknown" {
  if (response.kind === "accepted") return response.account_ref === ref.account_ref ? "accepted" : "unknown";
  if (response.kind !== "observed") return "unknown";
  const order = response.order;
  if (order.source.kind !== "cancel" || order.status !== "Cancelled" || order.account_ref !== ref.account_ref
    || order.symbol !== ref.symbol) return "unknown";
  const matches = "order_id" in ref ? order.order_id === ref.order_id : order.client_id === ref.client_id;
  return matches ? "cancelled" : "unknown";
}

type ProtectionState = "unknown" | "armed" | "triggered" | "partially_filled" | "filled" | "cancelled" | "expired" | "trigger_failed";
type TriggerTerms = { declared: boolean; price: string | null; by: TriggerBy | null };
type ParentProtectionTerms = Pick<OrderObservation, "stop_loss_price" | "stop_loss_by" | "take_profit_price" | "take_profit_by">;

function has_complete_protection_terminal(orders: readonly OrderObservation[], view: ReturnType<typeof get_order_view>): boolean {
  const { status } = view;
  if (status === null || !terminal_order_statuses.has(status) || view.has_unidentified_fill || view.unresolved_trade_ids.length > 0) {
    return false;
  }
  const quantities = new Set(orders.flatMap(row => row.quantity === null ? [] : [decimal_units(row.quantity)]));
  const final_quantities = new Set(orders.flatMap(row => row.status === status && row.executed_quantity !== null
    ? [decimal_units(row.executed_quantity)] : []));
  if (quantities.size > 1 || final_quantities.size > 1) return false;
  const total = quantities.values().next().value;
  const final = final_quantities.values().next().value;
  const has_execution = view.unique_fill_quantity !== null || orders.some(row => row.status === "PartiallyFilled"
    || (row.executed_quantity !== null && decimal_units(row.executed_quantity) > 0n));

  if (status === "TriggerFailed") return !has_execution;
  if (status !== "Filled" && !has_execution) return true;

  const expected = final ?? (status === "Filled" ? total : undefined);
  if (expected === undefined || expected === 0n || view.unique_fill_quantity !== format_decimal(expected)
    || (total !== undefined && (expected > total || (status === "Filled" && expected !== total)))) return false;
  const limit = status === "Filled" ? expected : total;
  return orders.every(row => {
    if (row.executed_quantity === null) return true;
    const cumulative = decimal_units(row.executed_quantity);
    return cumulative <= expected && (row.status !== "PartiallyFilled"
      || (cumulative > 0n && (limit === undefined || cumulative < limit)));
  });
}

function get_protection_leg(evidence: OrderEvidence) {
  const orders = [...evidence.orders.values()];
  const view = get_order_view(evidence);
  const latest = get_latest_ws(orders);
  const armed_quantity = unique_value(latest.map(row => canonical_decimal(row.trigger_quantity)));
  const witnessed_trigger = orders.some(row => row.source.kind !== "ws" && row.source.triggered_at !== null
    && row.source.triggered_at !== "0");
  let state: ProtectionState = "unknown";
  switch (view.status) {
    case "Cancelled": state = "cancelled"; break;
    case "Expired": state = "expired"; break;
    case "TriggerFailed": state = "trigger_failed"; break;
    case "Filled": state = "filled"; break;
    case "PartiallyFilled": state = "partially_filled"; break;
    default:
      if (witnessed_trigger && (view.status === "New" || orders.every(row => row.status === null))) state = "triggered";
      if (!witnessed_trigger && view.status === "TriggerPending" && evidence.fills.size === 0
        && (view.executed_quantity === null || view.executed_quantity === "0") && armed_quantity !== "0"
        && latest.length > 0 && latest.every(row => row.source.kind === "ws" && row.source.event === "triggerPlaced"
          && row.status === "TriggerPending" && canonical_decimal(row.trigger_quantity) === armed_quantity)) state = "armed";
  }
  return { leg: { state, order_id: view.order_id, armed_quantity: state === "armed" ? armed_quantity : null,
    executed_quantity: view.executed_quantity, coverage_quantity: null },
  terminal_complete: has_complete_protection_terminal(orders, view) };
}

function get_trigger_terms(prices: (string | null)[], references: (TriggerBy | null)[]): TriggerTerms {
  const by = new Set(references.filter(reference => reference !== null));
  return { declared: by.size > 0 || prices.some(price => price !== null),
    price: by.size > 1 ? null : unique_value(prices.map(canonical_decimal)), by: by.values().next().value ?? null };
}

function matches_trigger(terms: TriggerTerms, price: string, by: TriggerBy | null): boolean {
  return terms.price === price && (terms.by === null || terms.by === by);
}

export class BackpackReconciliation {
  private readonly scopes = new Map<string, Map<string, OrderEvidence>>();

  record_observations(observations: readonly Observation[]): void {
    for (const fact of observations) {
      const scope = JSON.stringify([fact.account_ref, fact.symbol]);
      const orders = this.scopes.get(scope) ?? new Map<string, OrderEvidence>();
      const evidence = orders.get(fact.order_id) ?? { order_id: fact.order_id,
        orders: new Map<string, OrderObservation>(), fills: new Map<string, FillObservation>() };
      const key = JSON.stringify(fact);
      if (fact.kind === "order") evidence.orders.set(key, fact);
      else evidence.fills.set(key, fact);
      orders.set(fact.order_id, evidence);
      this.scopes.set(scope, orders);
    }
  }

  get_order(ref: OrderRef) {
    const evidence = this.get_scope(ref)?.get(ref.order_id);
    return evidence === undefined ? null : get_order_view(evidence);
  }

  find_placement(ref: PlacementRef) {
    const scope = this.get_scope(ref);
    const matching = [...scope?.values() ?? []].filter(evidence => [...evidence.orders.values(), ...evidence.fills.values()]
      .some(row => row.client_id === ref.client_id));
    const [match] = matching;
    if (matching.length !== 1 || !match) return { kind: "unknown" } as const;
    const order = get_order_view(match);
    if (order.client_id !== ref.client_id || order.side !== ref.side) return { kind: "unknown" } as const;
    const witnessed_order = [...match.orders.values()].some(row => row.client_id === ref.client_id);
    const witnessed_fill = [...match.fills.values()].some(row => row.client_id === ref.client_id
      && order.fills.some(fill => fill.trade_id === row.trade_id));
    if (!witnessed_order && !witnessed_fill) return { kind: "unknown" } as const;
    return { kind: "observed", order } as const;
  }

  get_protection(ref: OrderRef, receipt_terms: ParentProtectionTerms | null = null) {
    const scope = this.get_scope(ref);
    const parent = scope?.get(ref.order_id);
    if (!parent || !scope) return null;
    const declarations: ParentProtectionTerms[] = [...parent.orders.values()];
    if (receipt_terms !== null) declarations.push(receipt_terms);
    const parent_view = get_order_view(parent);
    const stop_loss = get_trigger_terms(declarations.map(row => row.stop_loss_price), declarations.map(row => row.stop_loss_by));
    const take_profit = get_trigger_terms(declarations.map(row => row.take_profit_price), declarations.map(row => row.take_profit_by));
    const stop_children = [];
    const profit_children = [];
    for (const child of scope.values()) {
      if (child.order_id === ref.order_id || parent_view.side === null) continue;
      const children = [...child.orders.values()];
      if (unique_value(children.map(row => row.related_order_id)) !== ref.order_id
        || unique_value(children.map(row => row.reduce_only)) !== true) continue;
      const child_side = unique_value([...children, ...child.fills.values()].map(row => row.side));
      const { price, by } = get_trigger_terms(children.map(row => row.trigger_price), children.map(row => row.trigger_by));
      if (price === null || child_side === null || child_side === parent_view.side) continue;
      const is_stop = matches_trigger(stop_loss, price, by);
      const is_profit = matches_trigger(take_profit, price, by);
      if (is_stop && !is_profit) stop_children.push(get_protection_leg(child));
      if (is_profit && !is_stop) profit_children.push(get_protection_leg(child));
    }
    const stop = stop_children.length === 1 ? stop_children[0] ?? null : null;
    const profit = profit_children.length === 1 ? profit_children[0] ?? null : null;
    const requires_monitoring = (stop_loss.declared && stop?.terminal_complete !== true)
      || (take_profit.declared && profit?.terminal_complete !== true);
    return { parent_executed_quantity: parent_view.executed_quantity, parent_remaining_open_quantity: parent_view.remaining_open_quantity,
      stop_loss: stop?.leg ?? null, take_profit: profit?.leg ?? null, requires_monitoring };
  }

  private get_scope(ref: { account_ref: string; symbol: string }) {
    return this.scopes.get(JSON.stringify([ref.account_ref, ref.symbol]));
  }
}

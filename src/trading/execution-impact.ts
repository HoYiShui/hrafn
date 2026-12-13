import type { DatabaseSync } from "node:sqlite";
import { simulator_collateral_per_unit, submission, type SimulatorAccount } from "../adapters/exchanges/simulator/protocol.js";
import { Finance } from "../adapters/exchanges/wire.js";
import { parse_json_with_unique_keys } from "../contracts/strict-json.js";
import type { ExecutionScope, ObservedPosition, get_execution_observation } from "./synthetic-execution-facts.js";

type Observation = Extract<ReturnType<typeof get_execution_observation>, { kind: "observation" }>;
type OrderImpact = NonNullable<SimulatorAccount["execution"]["order_impacts"]>[number];
type Trade = OrderImpact["trade"];
type Amount = InstanceType<typeof Finance>;
const zero = new Finance("0");

function is_same_trade(left: Trade, right: Trade) {
  return left.market === right.market && left.side === right.side && left.position_effect === right.position_effect;
}

function get_attempt_quantity(json: unknown, client_order_id: string, account_ref: string, trade: Trade) {
  if (typeof json !== "string") return;
  try {
    const request = submission.safeParse(parse_json_with_unique_keys(json));
    if (request.success && request.data.client_order_id === client_order_id && request.data.account_id === `sim-${account_ref}`
      && request.data.trade && is_same_trade(request.data.trade, trade)) return new Finance(request.data.quantity);
  } catch { return undefined; }
}

function get_order_amounts(impact?: OrderImpact) {
  return {
    filled: new Finance(impact?.cumulative_filled ?? "0"),
    remaining: new Finance(impact?.remaining_quantity ?? "0"),
    collateral: new Finance(impact?.collateral ?? "0"),
  };
}

function get_position_quantities(positions: ObservedPosition[]) {
  return new Map(positions.map(({ market, side, quantity }) => [`${market}/${side}`, new Finance(quantity)]));
}

function add_position_delta(quantities: Map<string, Amount>, key: string, delta: Amount) {
  quantities.set(key, (quantities.get(key) ?? zero).plus(delta));
}

function has_expected_quantities(actual: ObservedPosition[], expected: Map<string, Amount>) {
  const quantities = get_position_quantities(actual);
  return [...new Set([...quantities.keys(), ...expected.keys()])]
    .every(key => (quantities.get(key) ?? zero).eq(expected.get(key) ?? zero));
}

export function get_execution_impact_block(db: DatabaseSync, args: {
  scope: ExecutionScope; original: Observation; current: Observation; trade: Trade;
}) {
  const { scope, original, current, trade } = args;
  if (db.prepare("SELECT 1 FROM context_records WHERE supersedes_id=?").get(original.source.record_ref)) {
    return "original_account_observation_superseded";
  }
  const previous_execution = original.facts.execution;
  const current_execution = current.facts.execution;
  const previous_refs = new Set(previous_execution.accounted_attempt_refs);
  const current_refs = new Set(current_execution.accounted_attempt_refs);
  const unexplained_refs = new Set([...previous_refs, ...current_refs].filter(ref => previous_refs.has(ref) !== current_refs.has(ref)));
  const previous_orders = new Map(previous_execution.order_impacts?.map(impact => [impact.client_order_id, impact]));
  const current_orders = current_execution.order_impacts ?? [];
  const expected_positions = get_position_quantities(original.facts.positions);
  const expected_reducible = get_position_quantities(previous_execution.reducible);
  let available_delta = zero;
  const find_attempt = db.prepare(`SELECT a.id,a.request_json FROM order_attempts a
    JOIN account_bindings b ON b.id=a.binding_id AND b.account_id=a.account_id AND b.session_id=a.session_id
    WHERE a.client_order_id=? AND a.client_order_id='synthetic-'||a.id AND a.account_id=? AND a.session_id=?
      AND a.binding_id=? AND b.binding_generation=? AND a.operation_key='place' AND a.sent_at<=?
      AND a.status IN ('running','response_lost','succeeded')`);

  for (const impact of current_orders) {
    const { client_order_id, accepted_at_ms } = impact;
    const previous = previous_orders.get(client_order_id);
    previous_orders.delete(client_order_id);
    const before = get_order_amounts(previous);
    const after = get_order_amounts(impact);
    if (previous && (accepted_at_ms !== previous.accepted_at_ms || !is_same_trade(previous.trade, impact.trade))) {
      return "unverified_account_impact";
    }
    const filled_delta = after.filled.minus(before.filled);
    const remaining_delta = after.remaining.minus(before.remaining);
    const collateral_delta = after.collateral.minus(before.collateral);
    if (previous && filled_delta.isZero() && remaining_delta.isZero() && collateral_delta.isZero()) continue;
    if (accepted_at_ms > current.source.observed_at || current.source.observed_at <= original.source.observed_at
      || (previous ? accepted_at_ms > original.source.observed_at : accepted_at_ms < original.source.observed_at)) {
      return "unverified_account_impact";
    }
    const attempt = find_attempt.get(client_order_id, scope.account_ref, scope.session_ref, scope.binding_ref,
      scope.generation, accepted_at_ms);
    const id = attempt?.id;
    const requested = get_attempt_quantity(attempt?.request_json, client_order_id, scope.account_ref, impact.trade);
    if (typeof id !== "string" || !requested) return "unverified_account_impact";

    const { market, side, position_effect } = impact.trade;
    const increase = position_effect === "increase";
    const rate = simulator_collateral_per_unit[market].toString();
    for (const [amounts, refs] of [[before, previous_refs], [after, current_refs]] as const) {
      const total = amounts.filled.plus(amounts.remaining);
      if (total.gt(requested) || refs.has(id) !== total.gt(0)
        || !amounts.collateral.eq((increase ? total : amounts.filled).times(rate))) return "unverified_account_impact";
    }
    if (filled_delta.lt(0) || (previous && (remaining_delta.gt(0) || filled_delta.plus(remaining_delta).gt(0)))) {
      return "unverified_account_impact";
    }
    unexplained_refs.delete(id);

    const position_delta = increase ? filled_delta : filled_delta.neg();
    const reducible_delta = increase ? filled_delta : position_delta.minus(remaining_delta);
    if (market === trade.market) {
      if (trade.position_effect === "increase" && !is_same_trade(trade, impact.trade)) return "position_changed";
      if (trade.position_effect === "reduce" && !position_delta.isZero()) return "position_changed";
      if (trade.position_effect === "reduce" && !reducible_delta.isZero()) return "reducible_changed";
    }
    const position_side = (side === "buy") === increase ? "long" : "short";
    const key = `${market}/${position_side}`;
    add_position_delta(expected_positions, key, position_delta);
    add_position_delta(expected_reducible, key, reducible_delta);
    available_delta = available_delta.plus(increase ? collateral_delta.neg() : collateral_delta);
  }
  if (previous_orders.size > 0 || unexplained_refs.size > 0) return "unverified_account_impact";
  if (!has_expected_quantities(current.facts.positions, expected_positions)) return "position_changed";
  if (!has_expected_quantities(current_execution.reducible, expected_reducible)) return "reducible_changed";
  if (!new Finance(current.facts.margin.value.available).minus(original.facts.margin.value.available).eq(available_delta)) {
    return "collateral_changed";
  }
}

import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { submission, type SimulatorAccount, type Submission } from "../adapters/exchanges/simulator/protocol.js";
import { Finance } from "../adapters/exchanges/wire.js";
import type { BindingIdentity } from "../trading/bindings.js";
import type { PositionDelta } from "./position-review.js";

const evidence = z.object({ id: z.uuid(), client_order_id: z.string(), request_json: z.string() });
type Trade = NonNullable<Submission["trade"]>;
type Impact = NonNullable<SimulatorAccount["execution"]["order_impacts"]>[number];
type Sample = Pick<SimulatorAccount["execution"], "order_impacts" | "accounted_attempt_refs"> & { observed_at: number };
const attempt_scope = `a.account_id=? AND a.session_id=? AND a.binding_id=? AND a.operation_key='place'
  AND a.client_order_id='synthetic-'||a.id AND a.status IN ('running','response_lost','succeeded')`;
const ended_episode = `e.id=o.episode_id AND e.session_id=o.origin_session_id AND e.status='ended'`;

function get_trade(row: z.infer<typeof evidence>, account_ref: string) {
  const parsed = submission.safeParse(JSON.parse(row.request_json));
  if (parsed.success && parsed.data.client_order_id === row.client_order_id && parsed.data.account_id === `sim-${account_ref}`
    && parsed.data.trade) return { trade: parsed.data.trade, quantity: new Finance(parsed.data.quantity) };
}

function is_same_trade(left: Trade, right: Trade) {
  return left.market === right.market && left.side === right.side && left.position_effect === right.position_effect;
}

function to_position_delta(trade: Trade, amount: InstanceType<typeof Finance>): PositionDelta {
  const increase = trade.position_effect === "increase";
  return { market: trade.market, side: (trade.side === "buy") === increase ? "long" : "short",
    quantity: increase ? amount : amount.neg() };
}

function get_reported_deltas(db: DatabaseSync, scope: BindingIdentity, previous: Sample, current: Sample,
  before: Impact[], after: Impact[]) {
  const previous_orders = new Map(before.map(impact => [impact.client_order_id, impact]));
  const previous_refs = new Set(previous.accounted_attempt_refs);
  const current_refs = new Set(current.accounted_attempt_refs);
  // Cumulative impacts have no execution time. A baseline at or after episode closure puts the increment after it.
  const find = db.prepare(`SELECT a.id,a.client_order_id,a.request_json FROM order_attempts a
    WHERE ${attempt_scope} AND a.client_order_id=? AND a.sent_at<=?
      AND NOT EXISTS (SELECT 1 FROM orders o JOIN trading_episodes e ON ${ended_episode}
        WHERE o.attempt_id=a.id AND o.account_id=a.account_id AND o.origin_session_id=a.session_id
          AND o.exchange_namespace='simulator' AND o.attribution_source='submission' AND e.finished_at<=?)`);
  const deltas: PositionDelta[] = [];
  for (const impact of after) {
    const prior = previous_orders.get(impact.client_order_id);
    const filled = new Finance(impact.cumulative_filled);
    const delta = filled.minus(prior?.cumulative_filled ?? "0");
    if (delta.lte(0) || impact.accepted_at_ms > current.observed_at) continue;
    if (prior ? impact.accepted_at_ms !== prior.accepted_at_ms || !is_same_trade(impact.trade, prior.trade)
      || impact.accepted_at_ms > previous.observed_at : impact.accepted_at_ms < previous.observed_at) continue;
    const row = evidence.safeParse(find.get(scope.account_ref, scope.session_ref, scope.binding_ref,
      impact.client_order_id, impact.accepted_at_ms, previous.observed_at));
    if (!row.success || !current_refs.has(row.data.id) || (prior && !previous_refs.has(row.data.id))) continue;
    const request = get_trade(row.data, scope.account_ref);
    if (!request || !is_same_trade(impact.trade, request.trade) || filled.plus(impact.remaining_quantity).gt(request.quantity)) continue;
    if (prior && (new Finance(prior.remaining_quantity).lt(impact.remaining_quantity)
      || delta.plus(impact.remaining_quantity).gt(prior.remaining_quantity))) continue;
    deltas.push(to_position_delta(request.trade, delta));
  }
  return deltas;
}

export function get_synthetic_position_deltas(db: DatabaseSync, scope: BindingIdentity, previous: Sample, current: Sample) {
  if (previous.order_impacts && current.order_impacts) {
    return get_reported_deltas(db, scope, previous, current, previous.order_impacts, current.order_impacts);
  }
  const rows = db.prepare(`SELECT a.id,a.client_order_id,a.request_json,f.quantity FROM fills f
    JOIN orders o ON o.id=f.order_id AND o.account_id=f.account_id AND o.exchange_namespace=f.exchange_namespace
    JOIN order_attempts a ON a.id=o.attempt_id AND a.account_id=o.account_id AND a.session_id=o.origin_session_id
    LEFT JOIN trading_episodes e ON ${ended_episode} AND o.attribution_source='submission'
    WHERE ${attempt_scope} AND f.origin_session_id=a.session_id AND f.exchange_namespace='simulator'
      AND f.executed_at>? AND f.executed_at<=? AND f.executed_at>=a.sent_at
      AND (e.id IS NULL OR f.executed_at<=e.finished_at)`)
    .all(scope.account_ref, scope.session_ref, scope.binding_ref, previous.observed_at, current.observed_at);
  return rows.flatMap(raw => {
    const row = evidence.extend({ quantity: z.string().regex(/^\d{1,80}(?:\.\d{1,80})?$/) }).safeParse(raw);
    if (!row.success) return [];
    const request = get_trade(row.data, scope.account_ref);
    const quantity = new Finance(row.data.quantity);
    return request && quantity.gt(0) && quantity.lte(request.quantity) ? [to_position_delta(request.trade, quantity)] : [];
  });
}

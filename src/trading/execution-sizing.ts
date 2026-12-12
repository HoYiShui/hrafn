import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { Finance } from "../adapters/exchanges/wire.js";
import { order_intent, type OrderIntentFields } from "../contracts/order-proposals.js";
import { parse_json_with_unique_keys } from "../contracts/strict-json.js";
import { has_demo_account } from "./bindings.js";
import { get_execution_observation, get_ratio_observation, is_fresh_execution_observation,
  parse_market_positions, type ExecutionScope, type ObservedPosition } from "./synthetic-execution-facts.js";
export { record_synthetic_execution_observation } from "./synthetic-execution-facts.js";

const rules = {
  BTC: { quantity_step: "0.001", sizing_price: "50000" },
  ETH: { quantity_step: "0.01", sizing_price: "2500" },
  SOL: { quantity_step: "0.1", sizing_price: "100" },
} as const;
const market = z.enum(["BTC", "ETH", "SOL"]);
const sealed_basis = z.object({ items: z.array(z.object({ item_ref: z.uuid(), generation: z.int().positive(),
  version_ref: z.uuid(), quantities: z.array(z.string()), cancellation: z.unknown() })) });
const approved_item = z.object({ intent_json: z.string(), calculation_basis_json: z.string(), account_id: z.string(),
  session_id: z.uuid(), proposal_id: z.uuid(), view_id: z.uuid(), decision_id: z.uuid(),
  sealed_at: z.int().nonnegative(), approved_at: z.int().nonnegative(), ordinal: z.int().nonnegative() });
const view_item = z.object({ intent_json: z.string(), status: z.string(), item_ref: z.uuid(), ordinal: z.int().nonnegative() });
const attempt = z.object({ attempt_ref: z.uuid(), status: z.string(), sent_at: z.int().nonnegative().nullable(),
  finished_at: z.int().nonnegative().nullable(), reconciliation_outcome: z.string().nullable(), binding_id: z.uuid() });
const floor_policies = new Set(["floor", "向下", "向下取整", "向下按合成市场步长"]);

type Blocked = { kind: "blocked"; reason: string };
type ExecutionSizing = Blocked | { kind: "ready"; quantity: string; calculation: object;
  trade: { market: z.infer<typeof market>; side: Place["side"]; position_effect: Place["position_effect"] } };
type Place = Extract<OrderIntentFields, { action: "place" }>;

function blocked(reason: string): Blocked {
  return { kind: "blocked", reason };
}

function parse_stored_json(json: string): unknown {
  try {
    return parse_json_with_unique_keys(json);
  } catch { return undefined; }
}

function get_approved_item(db: DatabaseSync, item_ref: string) {
  return approved_item.safeParse(db.prepare(`SELECT i.intent_json,i.account_id,i.session_id,i.proposal_id,
    v.id view_id,v.calculation_basis_json,v.sealed_at,d.id decision_id,d.created_at approved_at,m.ordinal
    FROM proposal_items i JOIN proposal_views v ON v.id=i.approved_view_id
    JOIN proposal_decisions d ON d.id=i.approval_decision_id AND d.action='approve' AND d.outcome='accepted'
    JOIN proposal_view_items m ON m.view_id=v.id AND m.item_id=i.id
    WHERE i.id=? AND i.kind='order' AND i.status IN ('approved','executing')`).get(item_ref));
}

function get_combination_predecessors(db: DatabaseSync, item: z.infer<typeof approved_item>, intent: Place, item_ref: string) {
  if (db.prepare(`SELECT 1 FROM proposal_items i
    WHERE (i.kind='order' AND i.proposal_id=? AND i.approval_decision_id IS NOT NULL AND EXISTS (
      SELECT 1 FROM order_attempts a WHERE a.item_id=i.id) AND NOT EXISTS (
      SELECT 1 FROM proposal_view_items m WHERE m.view_id=? AND m.item_id=i.id))
    OR (i.kind='arrangement' AND i.session_id=? AND i.status IN ('approved','executing','completed')) LIMIT 1`)
    .get(item.proposal_id, item.view_id, item.session_id)) return blocked("unresolved_combination");
  const siblings = z.array(view_item).safeParse(db.prepare(`SELECT i.id item_ref,i.intent_json,i.status,m.ordinal
    FROM proposal_view_items m JOIN proposal_items i ON i.id=m.item_id
    WHERE m.view_id=? AND (i.approval_decision_id IS NOT NULL OR i.id=?) ORDER BY m.ordinal`).all(item.view_id, item_ref));
  if (!siblings.success) return blocked("unresolved_combination");
  if (siblings.data.length === 1) return { kind: "known" as const, attempts: [] };
  for (const sibling of siblings.data) {
    const parsed = order_intent.safeParse(parse_stored_json(sibling.intent_json));
    if (!parsed.success || parsed.data.action !== "place" || parsed.data.account_ref !== intent.account_ref
      || parsed.data.binding_ref !== intent.binding_ref || (parsed.data.market === intent.market
        && (parsed.data.side !== intent.side || parsed.data.position_effect !== intent.position_effect))) {
      return blocked("unresolved_combination");
    }
  }
  const attempts: { attempt_ref: string; finished_at: number }[] = [];
  for (const sibling of siblings.data.filter(entry => entry.ordinal < item.ordinal)) {
    if (!["completed", "failed", "deferred", "rejected"].includes(sibling.status)) return blocked("awaiting_combination_predecessor");
    const observed = z.array(attempt).safeParse(db.prepare(`SELECT id attempt_ref,status,sent_at,finished_at,reconciliation_outcome,binding_id
      FROM order_attempts WHERE item_id=?`).all(sibling.item_ref));
    if (!observed.success || observed.data.some(entry => entry.binding_id !== intent.binding_ref)) return blocked("unresolved_combination");
    for (const entry of observed.data) {
      if (entry.finished_at === null || entry.reconciliation_outcome === "unknown"
        || (entry.status !== "succeeded" && entry.status !== "failed")) {
        return blocked("awaiting_combination_predecessor");
      }
      if (entry.sent_at !== null || entry.status === "succeeded") {
        attempts.push({ attempt_ref: entry.attempt_ref, finished_at: entry.finished_at });
      }
    }
    if (sibling.status === "completed" && observed.data.length === 0) return blocked("awaiting_combination_predecessor");
  }
  return { kind: "known" as const, attempts };
}

function get_market_position_signature(entries: ObservedPosition[], market: string) {
  return entries.filter(p => p.market === market && new Finance(p.quantity).gt(0))
    .map(p => `${p.side}:${new Finance(p.quantity).toFixed()}`).sort().join("|");
}

function calculate_order_quantity(db: DatabaseSync, intent: Place, scope: ExecutionScope, step: string,
  sealed_quantity: string, sealed_at: number, now: number, side: ObservedPosition["side"]) {
  const requested = intent.quantity;
  if (requested.kind === "absolute") {
    if (requested.unit !== "base" || sealed_quantity !== `${requested.quantity} ${requested.unit}`) {
      return blocked("invalid_sealed_quantity");
    }
    const quantity = new Finance(requested.quantity);
    if (!quantity.mod(step).isZero()) return blocked("quantity_step_mismatch");
    return { kind: "quantity" as const, quantity, target: quantity, ratio_basis: null };
  }
  if (intent.position_effect !== "reduce" || !floor_policies.has(requested.rounding_policy)) {
    return blocked("unsupported_quantity_basis");
  }
  const ratio_basis = get_ratio_observation(db, scope, requested.basis);
  if (!ratio_basis || !is_fresh_execution_observation(ratio_basis, sealed_at)
    || !is_fresh_execution_observation(ratio_basis, now)) return blocked("invalid_proportion_observation");
  const positions = parse_market_positions(ratio_basis.positions, intent.market);
  const original_quantity = positions?.find(entry => entry.side === side)?.quantity;
  if (!original_quantity || new Finance(original_quantity).lte(0)) return blocked("invalid_proportion_observation");
  const date = new Date(ratio_basis.observed_at).toISOString();
  const position = `${side === "short" ? "空仓" : "多仓"} ${original_quantity}`;
  const expected = `比例 ${requested.ratio} × ${position}（${ratio_basis.record_ref} v${ratio_basis.revision}，${date}）；${requested.basis_description}；${requested.rounding_policy}`;
  if (sealed_quantity !== expected) return blocked("invalid_sealed_quantity");
  const target = new Finance(original_quantity).times(requested.ratio);
  const quantity = target.minus(target.mod(step));
  if (quantity.lte(0)) return blocked("quantity_below_step");
  const { positions: _, ...source } = ratio_basis;
  return { kind: "quantity" as const, quantity, target, ratio_basis: { ...source, position_quantity: original_quantity,
    position_side: side, ratio: requested.ratio, rounding_policy: requested.rounding_policy } };
}

export function calculate_execution(db: DatabaseSync, item_ref: string, now: number): ExecutionSizing {
  const approved = get_approved_item(db, item_ref);
  if (!approved.success) return blocked("missing_approved_item");
  const item = approved.data;
  const parsed = order_intent.safeParse(parse_stored_json(item.intent_json));
  if (!parsed.success || parsed.data.account_ref !== item.account_id) return blocked("invalid_order_intent");
  const intent = parsed.data;
  if (!has_demo_account(db, intent.account_ref)) return blocked("unsupported_account");
  if (intent.action !== "place" || intent.method.kind !== "market") return blocked("unsupported_operation");
  const symbol = market.safeParse(intent.market);
  if (!symbol.success) return blocked("unsupported_market");
  if (intent.protections.length > 0) return blocked("unsupported_protection");
  const rule = { id: "synthetic-market-v1", market: symbol.data, quantity_unit: "base", collateral_asset: "USDC",
    ...rules[symbol.data] };
  const group = get_combination_predecessors(db, item, intent, item_ref);
  if (group.kind === "blocked") return group;
  const sealed = sealed_basis.safeParse(parse_stored_json(item.calculation_basis_json));
  const bases = sealed.success ? sealed.data.items.filter(entry => entry.item_ref === item_ref) : [];
  const [basis] = bases;
  if (bases.length !== 1 || !basis || basis.cancellation !== null || basis.version_ref !== intent.system_version_ref
    || item.sealed_at > item.approved_at || item.approved_at > now) return blocked("invalid_sealed_basis");
  const [sealed_quantity] = basis.quantities;
  if (basis.quantities.length !== 1 || !sealed_quantity) return blocked("invalid_sealed_quantity");
  const scope = { account_ref: intent.account_ref, session_ref: item.session_id, binding_ref: intent.binding_ref,
    generation: basis.generation };
  const opposite = intent.side === "buy" ? "short" : "long";
  const sized = calculate_order_quantity(db, intent, scope, rule.quantity_step, sealed_quantity, item.sealed_at, now, opposite);
  if (sized.kind === "blocked") return sized;
  const { quantity, target, ratio_basis } = sized;

  const current = get_execution_observation(db, scope, null);
  if (current.kind === "blocked") return current;
  if (!is_fresh_execution_observation(current.source, now)) return blocked("stale_account_observation");
  if (current.facts.execution.frozen) return blocked("account_frozen");
  if (current.facts.execution.combination !== "independent") return blocked("unresolved_combination");
  if (group.attempts.some(entry => current.source.observed_at < entry.finished_at
    || !current.facts.execution.accounted_attempt_refs.includes(entry.attempt_ref))) return blocked("awaiting_combination_observation");

  const original = get_execution_observation(db, scope, item.sealed_at);
  if (original.kind === "blocked" || !is_fresh_execution_observation(original.source, item.sealed_at)) {
    return blocked("missing_original_account_observation");
  }
  if (current.source.observed_at < original.source.observed_at) return blocked("stale_account_observation");
  if (original.facts.execution.frozen || original.facts.execution.combination !== "independent") return blocked("original_account_restricted");
  const changed = get_market_position_signature(current.facts.positions, rule.market)
    !== get_market_position_signature(original.facts.positions, rule.market);
  const newly_accounted = current.facts.execution.accounted_attempt_refs
    .some(ref => !original.facts.execution.accounted_attempt_refs.includes(ref));
  if (changed && (intent.position_effect === "reduce" || !newly_accounted)) return blocked("position_changed");

  const position = current.facts.positions.find(p => p.market === rule.market && p.side === opposite);
  const available = new Finance(current.facts.margin.value.available);
  const required = intent.position_effect === "increase" ? quantity.times(rule.sizing_price) : new Finance("0");
  const reducible = current.facts.execution.reducible.find(p => p.market === rule.market && p.side === opposite);
  if (intent.position_effect === "reduce") {
    if (!position || !reducible || quantity.gt(position.quantity) || quantity.gt(reducible.quantity)) return blocked("insufficient_reducible");
    if (ratio_basis && !new Finance(position.quantity).eq(ratio_basis.position_quantity)) return blocked("position_changed");
    const original_reducible = original.facts.execution.reducible.find(p => p.market === rule.market && p.side === opposite);
    if (!original_reducible || !new Finance(reducible.quantity).eq(original_reducible.quantity)) return blocked("reducible_changed");
  } else if (position && new Finance(position.quantity).gt(0)) {
    return blocked("position_direction_conflict");
  }
  if (available.lt(required)) return blocked("insufficient_collateral");
  if (!available.eq(original.facts.margin.value.available) && !newly_accounted) return blocked("collateral_changed");

  const trade = { market: symbol.data, side: intent.side, position_effect: intent.position_effect };
  return { kind: "ready", quantity: quantity.toFixed(), trade, calculation: {
    item_ref, view_ref: item.view_id, decision_ref: item.decision_id, account_ref: intent.account_ref,
    binding_ref: intent.binding_ref, position_effect: intent.position_effect, side: intent.side, sealed_basis: basis, rule,
    original_observation: original.source, current_observation: current.source, ratio_basis,
    preceding_attempt_refs: group.attempts.map(entry => entry.attempt_ref), available_collateral: available.toFixed(),
    required_collateral: required.toFixed(), observed_position: position?.quantity ?? null,
    observed_reducible: reducible?.quantity ?? null, target_quantity: target.toFixed(), submitted_quantity: quantity.toFixed(),
  } };
}

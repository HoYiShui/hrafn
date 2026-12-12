import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { Finance } from "../adapters/exchanges/wire.js";
import { decimal } from "../contracts/facts.js";
import { order_intent } from "../contracts/order-proposals.js";
import { has_demo_account } from "./bindings.js";

const rule = {
  id: "synthetic-btc-market-v1",
  market: "BTC",
  quantity_unit: "base",
  quantity_step: "0.001",
  collateral_asset: "USDC",
  sizing_price: "50000",
  max_observation_age_ms: 30_000,
} as const;

const sealed_basis = z.object({ items: z.array(z.object({ item_ref: z.uuid(), generation: z.int().positive(),
  version_ref: z.uuid(), quantities: z.array(z.string()), cancellation: z.null() })) });
const approved_item = z.object({ intent_json: z.string(), calculation_basis_json: z.string(), account_id: z.string(),
  session_id: z.uuid(), proposal_id: z.uuid(), view_id: z.uuid(), decision_id: z.uuid(), selection_count: z.int().positive(),
  sealed_at: z.int().nonnegative(), approved_at: z.int().nonnegative() });

const nonnegative = decimal.refine(value => new Finance(value).gte(0));
const position = z.object({ market: z.string(), side: z.enum(["long", "short"]), quantity: nonnegative });
const positions = z.union([z.array(position), z.object({ kind: z.literal("known"), value: z.array(position) })]);
const snapshot = z.object({ positions, margin: z.object({ kind: z.literal("known"), value: z.object({
  asset: z.literal(rule.collateral_asset), available: nonnegative,
}) }), execution: z.object({ frozen: z.boolean(), combination: z.enum(["independent", "unresolved"]),
  reducible: z.array(position) }) });
const observation = z.object({ record_ref: z.uuid(), revision: z.int().positive(), observed_at: z.int().nonnegative(),
  created_at: z.int().nonnegative(), content_json: z.string() });

type Blocked = { kind: "blocked"; reason: string };
type ExecutionSizing = Blocked | { kind: "ready"; quantity: string; calculation: object };

function blocked(reason: string): Blocked {
  return { kind: "blocked", reason };
}

function get_approved_item(db: DatabaseSync, item_ref: string) {
  return approved_item.safeParse(db.prepare(`SELECT i.intent_json,i.account_id,i.session_id,i.proposal_id,
    v.id view_id,v.calculation_basis_json,v.sealed_at,d.id decision_id,d.created_at approved_at,d.selection_count
    FROM proposal_items i JOIN proposal_views v ON v.id=i.approved_view_id
    JOIN proposal_decisions d ON d.id=i.approval_decision_id AND d.action='approve' AND d.outcome='accepted'
    WHERE i.id=? AND i.kind='order' AND i.status IN ('approved','executing')`).get(item_ref));
}

function has_unresolved_combination(db: DatabaseSync, item: z.infer<typeof approved_item>, item_ref: string) {
  return item.selection_count > 1 || !!db.prepare(`SELECT 1 FROM proposal_items
    WHERE (kind='order' AND proposal_id=? AND id<>? AND status IN ('approved','executing'))
      OR (kind='arrangement' AND session_id=? AND status IN ('approved','executing','completed')) LIMIT 1`)
    .get(item.proposal_id, item_ref, item.session_id);
}

function get_observation(db: DatabaseSync, item: z.infer<typeof approved_item>, binding_ref: string, generation: number,
  before: number | null) {
  const result = observation.safeParse(db.prepare(`SELECT r.id record_ref,r.revision,r.observed_at,r.created_at,r.content_json
    FROM context_records r WHERE r.kind='observation' AND r.source='synthetic' AND r.account_id=?
      AND r.session_id=? AND json_extract(r.scope_json,'$.binding_ref')=? AND json_extract(r.scope_json,'$.generation')=?
      AND (? IS NULL OR r.created_at<?)
      AND NOT EXISTS (SELECT 1 FROM context_records n WHERE n.supersedes_id=r.id AND (? IS NULL OR n.created_at<?))
    ORDER BY r.created_at DESC,r.rowid DESC LIMIT 1`).get(item.account_id, item.session_id, binding_ref, generation,
    before, before, before, before));
  if (!result.success) return blocked("missing_account_observation");
  const { content_json, ...source } = result.data;
  const facts = snapshot.safeParse(JSON.parse(content_json));
  if (!facts.success) return blocked("incomplete_account_observation");
  const entries = Array.isArray(facts.data.positions) ? facts.data.positions : facts.data.positions.value;
  return { kind: "observation" as const, source, facts: facts.data, entries };
}

function is_fresh(source: Omit<z.infer<typeof observation>, "content_json">, now: number) {
  return source.observed_at <= source.created_at && source.created_at <= now
    && now - source.observed_at <= rule.max_observation_age_ms;
}

function get_market_positions(entries: z.infer<typeof position>[]) {
  return entries.filter(p => p.market === rule.market).map(p => `${p.side}:${new Finance(p.quantity).toFixed()}`).sort();
}

export function calculate_execution(db: DatabaseSync, item_ref: string, now: number): ExecutionSizing {
  const approved = get_approved_item(db, item_ref);
  if (!approved.success) return blocked("missing_approved_item");
  const item = approved.data;
  const parsed = order_intent.safeParse(JSON.parse(item.intent_json));
  if (!parsed.success || parsed.data.account_ref !== item.account_id) return blocked("invalid_order_intent");
  const intent = parsed.data;
  if (!has_demo_account(db, intent.account_ref)) return blocked("unsupported_account");
  if (intent.action !== "place" || intent.method.kind !== "market") return blocked("unsupported_operation");
  if (intent.market !== rule.market) return blocked("unsupported_market");
  if (intent.protections.length > 0) return blocked("unsupported_protection");
  if (has_unresolved_combination(db, item, item_ref)) return blocked("unresolved_combination");
  const sealed = sealed_basis.safeParse(JSON.parse(item.calculation_basis_json));
  const bases = sealed.success ? sealed.data.items.filter(entry => entry.item_ref === item_ref) : [];
  const [basis] = bases;
  if (bases.length !== 1 || !basis || basis.version_ref !== intent.system_version_ref
    || item.sealed_at > item.approved_at || item.approved_at > now) return blocked("invalid_sealed_basis");
  if (intent.quantity.kind !== "absolute" || intent.position_effect !== "increase") return blocked("unsupported_quantity_basis");
  if (intent.quantity.unit !== rule.quantity_unit || basis.quantities.length !== 1
    || basis.quantities[0] !== `${intent.quantity.quantity} ${intent.quantity.unit}`) return blocked("invalid_sealed_quantity");
  const quantity = new Finance(intent.quantity.quantity);
  if (!quantity.mod(rule.quantity_step).isZero()) return blocked("quantity_step_mismatch");

  const current = get_observation(db, item, intent.binding_ref, basis.generation, null);
  if (current.kind === "blocked") return current;
  if (!is_fresh(current.source, now)) return blocked("stale_account_observation");
  if (current.facts.execution.frozen) return blocked("account_frozen");
  if (current.facts.execution.combination !== "independent") return blocked("unresolved_combination");
  if (current.entries.some(p => p.market === rule.market && p.side === (intent.side === "buy" ? "short" : "long")
    && new Finance(p.quantity).gt(0))) return blocked("position_direction_conflict");
  const required = quantity.times(rule.sizing_price);
  const available = new Finance(current.facts.margin.value.available);
  if (available.lt(required)) return blocked("insufficient_collateral");

  const original = get_observation(db, item, intent.binding_ref, basis.generation, item.sealed_at);
  if (original.kind === "blocked" || !is_fresh(original.source, item.sealed_at)) return blocked("missing_original_account_observation");
  if (original.facts.execution.frozen || original.facts.execution.combination !== "independent") return blocked("original_account_restricted");
  if (get_market_positions(current.entries).join("|") !== get_market_positions(original.entries).join("|")) return blocked("position_changed");
  if (!available.eq(original.facts.margin.value.available)) return blocked("collateral_changed");

  return { kind: "ready", quantity: quantity.toFixed(), calculation: {
    item_ref, view_ref: item.view_id, decision_ref: item.decision_id, account_ref: intent.account_ref,
    binding_ref: intent.binding_ref, sealed_basis: basis, rule, original_observation: original.source,
    current_observation: current.source, available_collateral: available.toFixed(), required_collateral: required.toFixed(),
    submitted_quantity: quantity.toFixed(),
  } };
}

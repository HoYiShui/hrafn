import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { found_history, published_order_snapshot, submission } from "../adapters/exchanges/simulator/protocol.js";
import { Finance } from "../adapters/exchanges/wire.js";
import { source_version } from "../contracts/facts.js";
import { order_intent } from "../contracts/order-proposals.js";
import { parse_json_with_unique_keys } from "../contracts/strict-json.js";
import { has_demo_account } from "./bindings.js";

const revision = z.int().positive();
const instant = z.int().nonnegative();
const fill_events = z.strictObject({ order_id: z.int().positive(), fills: found_history.shape.fills });
const calculation = z.object({ current_observation: z.object(source_version.shape), submitted_quantity: z.string() });
const native_fill = z.object({
  fill_ref: z.uuid(), fill_revision: revision, fill_episode: z.uuid().nullable(), exchange_fill_id: z.string().min(1), executed_at: instant,
  quantity: z.string(), price: z.string(), fee: z.string().nullable(), fee_asset: z.string().nullable(),
  order_ref: z.uuid(), order_revision: revision, exchange_order_id: z.string(), order_episode: z.uuid().nullable(),
  order_quantity: z.string(), filled_quantity: z.string(), order_status: z.string(),
  attempt_ref: z.uuid(), attempt_revision: revision, client_order_id: z.string(), sent_at: instant,
  binding_ref: z.uuid(), generation: revision, account_ref: z.string(), session_ref: z.uuid(),
  item_ref: z.uuid(), decision_ref: z.uuid(), system_ref: z.uuid(), version_ref: z.uuid(),
  request_json: z.string(), intent_json: z.string(), calculation_json: z.string(),
  calculation_ref: z.uuid(), calculation_revision: revision, order_observation: z.uuid(), order_source: z.string(),
  order_json: z.string(), order_observed_at: instant, order_observation_revision: revision,
  fill_observation: z.uuid(), fill_source: z.string(), fill_json: z.string(), fill_observed_at: instant,
  fill_observation_revision: revision,
});

export function parse_fact_json(text: string): unknown {
  try { return parse_json_with_unique_keys(text); } catch { return undefined; }
}

function observation_scope(alias: "r" | "s") {
  return `${alias}.kind='observation' AND ${alias}.account_id=a.account_id AND ${alias}.session_id=a.session_id
    AND json_extract(${alias}.scope_json,'$.attempt_ref')=a.id
    AND json_extract(${alias}.scope_json,'$.client_order_id')=a.client_order_id
    AND json_extract(${alias}.scope_json,'$.binding_ref')=b.id
    AND json_extract(${alias}.scope_json,'$.binding_generation')=b.binding_generation
    AND ${alias}.scope_json->>'read_grant_revision' IS NULL
    AND (${alias}.scope_json->>'generation' IS NULL OR ${alias}.scope_json->>'generation'=b.binding_generation)
    AND NOT EXISTS (SELECT 1 FROM context_records next WHERE next.supersedes_id=${alias}.id)`;
}

// An explicit user assignment can still be missing the native participation record.
// Unresolved decisions and re-affirmations of an existing participation never enter this scan.
export const pending_participation = `f.attribution_source='submission' AND (o.episode_id IS NOT NULL OR o.attribution_record_id IS NULL)
  AND ((f.episode_id IS NULL AND f.attribution_record_id IS NULL) OR EXISTS (
    SELECT 1 FROM context_records u JOIN trading_episodes e ON e.id=f.episode_id AND e.status='ongoing'
    WHERE u.id=f.attribution_record_id AND u.kind='attribution' AND u.source='user' AND u.session_id=e.session_id
      AND NOT EXISTS (SELECT 1 FROM context_records p WHERE p.session_id=e.session_id AND p.kind='attribution'
        AND p.source='episode:participation' AND p.scope_json->>'episode_ref'=e.id AND p.content_json->>'fill_ref'=f.id)))`;

export function is_current_user_attribution(fact: "f" | "o") {
  const kind = fact === "f" ? "fill" : "order";
  const observation = fact === "f" ? "f.observation_id" : "o.last_observation_id";
  return `EXISTS (SELECT 1 FROM context_records u JOIN context_records v ON v.id=${observation}
    JOIN account_bindings b ON b.id=a.binding_id AND b.session_id=a.session_id AND b.account_id=a.account_id
    JOIN conversation_scopes s ON s.id=u.scope_json->>'scope_ref' AND s.session_id=a.session_id
    WHERE u.id=${fact}.attribution_record_id AND u.kind='attribution' AND u.source='user'
      AND u.session_id=a.session_id AND u.account_id=a.account_id AND u.scope_json->>'binding_ref'=b.id
      AND u.scope_json->>'generation'=b.binding_generation AND u.content_json->>'revision'=${fact}.revision
      AND u.content_json->>'$.fact.kind'='${kind}' AND u.content_json->>'$.fact.${kind}_ref'=${fact}.id
      AND u.content_json->>'$.target.kind'='episode' AND u.content_json->>'$.target.episode_ref'=${fact}.episode_id
      AND u.content_json->>'$.observation.record_ref'=v.id AND u.content_json->>'$.observation.revision'=v.revision
      AND NOT EXISTS (SELECT 1 FROM context_records n WHERE n.supersedes_id IN (u.id,v.id)))`;
}

const confirmed_fill = `SELECT f.id fill_ref,f.revision fill_revision,f.episode_id fill_episode,f.exchange_fill_id,f.executed_at,
  f.quantity,f.price,f.fee,f.fee_asset,o.id order_ref,o.revision order_revision,o.exchange_order_id,
  o.episode_id order_episode,o.quantity order_quantity,o.filled_quantity,o.status order_status,
  a.id attempt_ref,a.revision attempt_revision,a.client_order_id,a.sent_at,b.id binding_ref,
  b.binding_generation generation,a.account_id account_ref,a.session_id session_ref,i.id item_ref,
  d.id decision_ref,i.system_id system_ref,i.pinned_version_id version_ref,a.request_json,i.intent_json,
  c.content_json calculation_json,c.id calculation_ref,c.revision calculation_revision,
  r.id order_observation,r.source order_source,r.content_json order_json,r.observed_at order_observed_at,
  r.revision order_observation_revision,s.id fill_observation,s.source fill_source,s.content_json fill_json,
  s.observed_at fill_observed_at,s.revision fill_observation_revision
  FROM fills f JOIN orders o ON o.id=f.order_id AND o.exchange_namespace=f.exchange_namespace
    AND o.account_id=f.account_id AND o.origin_session_id=f.origin_session_id
  JOIN order_attempts a ON a.id=o.attempt_id AND a.operation_key='place' AND a.status='succeeded'
    AND a.client_order_id='synthetic-'||a.id AND a.sent_at<=f.executed_at
  JOIN account_bindings b ON b.id=a.binding_id AND b.opened_at<=a.sent_at
    AND (b.closed_at IS NULL OR f.executed_at<b.closed_at)
  JOIN proposal_items i ON i.id=a.item_id AND i.kind='order' AND i.status IN ('executing','completed')
  JOIN proposal_decisions d ON d.id=i.approval_decision_id AND d.action='approve' AND d.outcome='accepted'
    AND d.created_at<=a.sent_at
  JOIN context_records c ON c.id=a.calculation_record_id AND c.kind='calculation' AND c.source='core'
    AND c.session_id=a.session_id AND c.account_id=a.account_id AND json_extract(c.scope_json,'$.attempt_ref')=a.id
    AND json_extract(c.scope_json,'$.binding_ref')=b.id AND json_extract(c.scope_json,'$.generation')=b.binding_generation
    AND json_extract(c.content_json,'$.item_ref')=i.id AND json_extract(c.content_json,'$.decision_ref')=d.id
  JOIN context_records r ON r.id=o.last_observation_id AND ${observation_scope("r")}
  JOIN context_records s ON s.id=f.observation_id AND ${observation_scope("s")}
  WHERE f.id=? AND f.exchange_namespace='simulator' AND o.attribution_source='submission'
    AND ${pending_participation} AND (f.episode_id IS NULL OR ${is_current_user_attribution("f")})
    AND NOT EXISTS (SELECT 1 FROM context_records n WHERE n.supersedes_id=c.id)
    AND f.executed_at<=s.observed_at AND s.observed_at<=s.created_at AND s.created_at<=f.recorded_at
    AND f.recorded_at<=? AND r.observed_at<=r.created_at AND r.created_at<=o.recorded_at AND o.recorded_at<=?`;

export function get_confirmed_fill(db: DatabaseSync, fill_ref: string, now: number) {
  const parsed = native_fill.safeParse(db.prepare(confirmed_fill).get(fill_ref, now, now));
  if (!parsed.success) return;
  const row = parsed.data;
  if (!has_demo_account(db, row.account_ref)) return;
  const request = submission.safeParse(parse_fact_json(row.request_json));
  const intent = order_intent.safeParse(parse_fact_json(row.intent_json));
  const basis = calculation.safeParse(parse_fact_json(row.calculation_json));
  if (!request.success || !intent.success || !basis.success || intent.data.action !== "place") return;
  const { trade, account_id, client_order_id, quantity } = request.data;
  const item = intent.data;
  if (!trade || account_id !== `sim-${row.account_ref}` || client_order_id !== row.client_order_id
    || item.binding_ref !== row.binding_ref || item.account_ref !== row.account_ref || item.system_version_ref !== row.version_ref
    || item.market !== trade.market || item.side !== trade.side || item.position_effect !== trade.position_effect
    || quantity !== basis.data.submitted_quantity) return;

  const snapshot = row.order_source === "simulator:history" ? found_history.safeParse(parse_fact_json(row.order_json))
    : row.order_source === "simulator:order_event" ? published_order_snapshot.safeParse(parse_fact_json(row.order_json)) : null;
  if (!snapshot?.success || snapshot.data.observed_at_ms !== row.order_observed_at) return;
  const { order } = snapshot.data;
  if (order.client_order_id !== client_order_id || order.account_id !== account_id || String(order.order_id) !== row.exchange_order_id
    || order.accepted_at_ms < row.sent_at || order.accepted_at_ms > row.executed_at || order.status !== row.order_status
    || order.quantity !== row.order_quantity || !new Finance(quantity).eq(order.quantity)
    || order.cumulative_filled !== row.filled_quantity || new Finance(row.filled_quantity).gt(quantity)) return;

  const source = row.fill_source === "simulator:history" ? found_history.safeParse(parse_fact_json(row.fill_json))
    : row.fill_source === "simulator:fill_events" ? fill_events.safeParse(parse_fact_json(row.fill_json)) : null;
  if (!source?.success) return;
  const evidence = source.data;
  if ("order" in evidence ? evidence.order.order_id !== order.order_id || evidence.order.client_order_id !== client_order_id
    || evidence.order.account_id !== account_id || evidence.observed_at_ms !== row.fill_observed_at
    : evidence.order_id !== order.order_id) return;
  const fill = evidence.fills.find(entry => entry.fill_id === row.exchange_fill_id);
  if (!fill || fill.executed_at_ms !== row.executed_at || fill.quantity !== row.quantity || fill.price !== row.price
    || new Finance(fill.quantity).gt(row.filled_quantity)) return;
  return { row, trade, order, basis: basis.data.current_observation, sources: [
    source_version.parse({ record_ref: row.calculation_ref, revision: row.calculation_revision }),
    source_version.parse({ record_ref: row.order_observation, revision: row.order_observation_revision }),
    source_version.parse({ record_ref: row.fill_observation, revision: row.fill_observation_revision }),
  ] };
}

export type ConfirmedFill = NonNullable<ReturnType<typeof get_confirmed_fill>>;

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

export function is_current_user_attribution(subject: "f" | "o" | "ended_order") {
  const fact = subject === "f" ? "f" : "o";
  const kind = fact === "f" ? "fill" : "order";
  const observation = fact === "f" ? "f.observation_id" : "o.last_observation_id";
  const attestation = subject !== "ended_order"
    ? `v.id=${observation} AND u.content_json->>'revision'=${fact}.revision`
    : `v.account_id=a.account_id AND v.session_id=a.session_id AND v.kind IN ('observation','receipt')
      AND v.scope_json->>'attempt_ref'=a.id AND v.scope_json->>'client_order_id'=a.client_order_id
      AND v.scope_json->>'binding_ref'=b.id AND v.scope_json->>'binding_generation'=b.binding_generation
      AND json_type(u.content_json,'$.revision')='integer' AND u.content_json->>'revision' BETWEEN 2 AND ${fact}.revision`;
  return `EXISTS (SELECT 1 FROM context_records u JOIN context_records v ON v.id=u.content_json->>'$.observation.record_ref'
    JOIN account_bindings b ON b.id=a.binding_id AND b.session_id=a.session_id AND b.account_id=a.account_id
    JOIN conversation_scopes s ON s.id=u.scope_json->>'scope_ref' AND s.session_id=a.session_id
    WHERE u.id=${fact}.attribution_record_id AND u.kind='attribution' AND u.source='user'
      AND u.session_id=a.session_id AND u.account_id=a.account_id AND u.scope_json->>'binding_ref'=b.id
      AND u.scope_json->>'generation'=b.binding_generation AND ${attestation}
      AND u.content_json->>'$.fact.kind'='${kind}' AND u.content_json->>'$.fact.${kind}_ref'=${fact}.id
      AND u.content_json->>'$.target.kind'='episode' AND u.content_json->>'$.target.episode_ref'=${fact}.episode_id
      AND u.content_json->>'$.observation.revision'=v.revision
      AND u.content_json->>'$.prior.revision'=u.content_json->>'revision'-1
      AND EXISTS (SELECT 1 FROM context_links l WHERE l.source_record_id=u.id AND l.relation='derived_from' AND l.target_record_id=v.id)
      AND NOT EXISTS (SELECT 1 FROM context_records n WHERE n.supersedes_id IN (u.id,v.id)))`;
}

// A later fill may participate by explicit assignment while its order still belongs to an ended episode.
export const cross_episode_fill = `(${is_current_user_attribution("f")} AND EXISTS (
  SELECT 1 FROM trading_episodes e JOIN trading_episodes next ON next.id=f.episode_id AND next.session_id=e.session_id
  JOIN account_bindings b ON b.id=a.binding_id AND b.session_id=e.session_id AND b.account_id=a.account_id
  JOIN context_records c ON c.id=e.closure_record_id AND c.kind='attribution' AND c.source='episode:closure'
    AND c.session_id=e.session_id AND c.account_id IS NULL AND c.scope_json->>'episode_ref'=e.id
    AND c.scope_json->>'binding_ref'=b.id AND c.scope_json->>'generation'=b.binding_generation
    AND c.observed_at=e.finished_at AND c.content_json->>'finished_at_ms'=e.finished_at
    AND c.content_json->>'pinned_version_ref'=e.pinned_version_id
  JOIN json_each(c.content_json,'$.participation') s
  JOIN context_records p ON p.id=s.value->>'record_ref' AND p.revision=s.value->>'revision' AND p.kind='attribution'
    AND p.source='episode:participation' AND p.session_id=e.session_id AND p.account_id IS NULL
    AND p.scope_json->>'episode_ref'=e.id AND p.scope_json->>'binding_ref'=b.id AND p.scope_json->>'generation'=b.binding_generation
    AND p.content_json->>'order_ref'=o.id AND p.content_json->>'attempt_ref'=a.id AND p.content_json->>'order_episode_ref' IS NULL
    AND p.content_json->>'pinned_version_ref'=e.pinned_version_id
  JOIN fills prior ON prior.id=p.content_json->>'fill_ref' AND prior.order_id=o.id AND prior.episode_id=e.id
    AND prior.attribution_source='submission' AND prior.origin_session_id=e.session_id AND prior.account_id=o.account_id
    AND prior.executed_at BETWEEN e.started_at AND e.finished_at AND prior.executed_at=p.content_json->>'executed_at_ms'
    AND prior.quantity=p.content_json->>'quantity' AND prior.price=p.content_json->>'price'
  WHERE e.id=o.episode_id AND e.session_id=a.session_id AND e.status='ended'
    AND e.finished_at<next.started_at AND f.executed_at>=next.started_at
    AND (o.attribution_record_id=p.id OR ${is_current_user_attribution("ended_order")})
    AND NOT EXISTS (SELECT 1 FROM context_records n WHERE n.supersedes_id IN (c.id,p.id))
    AND NOT EXISTS (SELECT 1 FROM json_each(p.content_json,'$.sources') s JOIN context_records n
      ON n.supersedes_id=s.value->>'record_ref')))`;

export const episode_boundary = z.object({ closure: source_version, snapshot: source_version });

export function get_previous_episode_boundary(db: DatabaseSync, episode: {
  session_id: string; binding_ref: string; generation: number; started_at: number;
}, closure_ref?: string) {
  const predecessor = closure_ref === undefined ? `SELECT id FROM trading_episodes WHERE session_id=:session_id AND status='ended'
      AND finished_at<:started_at ORDER BY finished_at DESC,started_at DESC,rowid DESC LIMIT 1`
    : `SELECT scope_json->>'episode_ref' FROM context_records WHERE id=:closure_ref`;
  const row = db.prepare(`SELECT e.id episode_ref,c.id closure_ref,c.revision closure_revision,v.id snapshot_ref,v.revision snapshot_revision
    FROM trading_episodes e JOIN context_records c ON c.id=e.closure_record_id AND c.session_id=e.session_id
    JOIN account_bindings b ON b.id=:binding_ref AND b.binding_generation=:generation AND b.session_id=e.session_id
    JOIN context_records v ON v.id=c.content_json->>'$.sources[0].record_ref' AND v.revision=c.content_json->>'$.sources[0].revision'
      AND v.kind='observation' AND v.source='synthetic' AND v.session_id=e.session_id AND v.account_id=b.account_id
      AND v.scope_json->>'binding_ref'=b.id AND v.scope_json->>'generation'=b.binding_generation
      AND json_type(v.scope_json,'$.simulator')='true' AND v.observed_at BETWEEN e.finished_at AND :started_at
      AND v.created_at<=c.created_at
      AND (v.scope_json->>'binding_generation' IS NULL OR v.scope_json->>'binding_generation'=b.binding_generation)
      AND v.scope_json->>'read_grant_revision' IS NULL
    JOIN context_links l ON l.source_record_id=c.id AND l.relation='derived_from' AND l.target_record_id=v.id
    WHERE e.id=(${predecessor}) AND e.session_id=:session_id AND e.status='ended' AND e.finished_at<:started_at
      AND (:closure_ref IS NULL OR c.id=:closure_ref)
      AND c.kind='attribution' AND c.source='episode:closure' AND c.account_id IS NULL AND c.scope_json->>'episode_ref'=e.id
      AND c.scope_json->>'binding_ref'=b.id AND c.scope_json->>'generation'=b.binding_generation
      AND c.observed_at=e.finished_at AND c.content_json->>'finished_at_ms'=e.finished_at
      AND c.content_json->>'pinned_version_ref'=e.pinned_version_id
      AND NOT EXISTS (SELECT 1 FROM context_records n WHERE n.supersedes_id IN (c.id,v.id))`)
    .get({ session_id: episode.session_id, binding_ref: episode.binding_ref, generation: episode.generation,
      started_at: episode.started_at, closure_ref: closure_ref ?? null });
  const result = episode_boundary.safeParse({ closure: { record_ref: row?.closure_ref, revision: row?.closure_revision },
    snapshot: { record_ref: row?.snapshot_ref, revision: row?.snapshot_revision } });
  if (result.success && typeof row?.episode_ref === "string") return { episode_ref: row.episode_ref, boundary: result.data };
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
    AND (f.episode_id IS NULL OR o.episode_id IS NULL OR o.episode_id=f.episode_id OR ${cross_episode_fill})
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

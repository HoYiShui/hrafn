import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { found_history, simulator_account, simulator_order_impacts, simulator_trade } from "../adapters/exchanges/simulator/protocol.js";
import { Finance } from "../adapters/exchanges/wire.js";
import { source_version } from "../contracts/facts.js";
import type { SourceVersion } from "../contracts/protocols.js";
import { has_demo_account } from "./bindings.js";
import { parse_fact_json } from "./episode-facts.js";
import type { Episode } from "./episodes.js";
import { is_fresh_execution_observation } from "./synthetic-execution-facts.js";

const account = simulator_account.omit({ account_id: true, observed_at_ms: true }).extend({
  execution: simulator_account.shape.execution.extend({ order_impacts: simulator_order_impacts }),
});
const observation = z.object({ id: z.uuid(), revision: z.int().positive(), observed_at: z.int().nonnegative(),
  created_at: z.int().nonnegative(), content_json: z.string(), simulator: z.literal("true") });
const component = simulator_trade.extend({
  attempt_ref: z.uuid(), client_order_id: z.string(), accepted_at: z.int(), executed_at: z.int(),
  quantity: found_history.shape.fills.element.shape.quantity, order_quantity: found_history.shape.order.shape.quantity,
  filled_quantity: found_history.shape.order.shape.cumulative_filled, record_ref: z.uuid(), revision: z.int().positive(),
  basis_ref: z.uuid(), basis_revision: z.int().positive(), sent_at: z.int(),
});
type Component = z.infer<typeof component>;
type Account = z.infer<typeof account>;
type Amount = InstanceType<typeof Finance>;
const zero = new Finance("0");

function get_position_key(trade: z.infer<typeof simulator_trade>) {
  const long = (trade.side === "buy") === (trade.position_effect === "increase");
  return `${trade.market}/${long ? "long" : "short"}`;
}

function get_components(db: DatabaseSync, episode: Episode) {
  const rows = db.prepare(`SELECT f.quantity,f.executed_at,o.quantity order_quantity,o.filled_quantity,
    a.id attempt_ref,a.client_order_id,a.sent_at,
    r.id record_ref,r.revision,json_extract(r.content_json,'$.market') market,json_extract(r.content_json,'$.side') side,
    json_extract(r.content_json,'$.position_effect') position_effect,json_extract(r.content_json,'$.accepted_at_ms') accepted_at,
    json_extract(r.content_json,'$.basis.record_ref') basis_ref,json_extract(r.content_json,'$.basis.revision') basis_revision
    FROM context_records r
    LEFT JOIN fills f ON f.id=r.content_json->>'fill_ref' AND f.episode_id=:episode AND f.attribution_source='submission'
      AND f.executed_at=r.content_json->>'executed_at_ms' AND f.quantity=r.content_json->>'quantity' AND f.price=r.content_json->>'price'
      AND ((f.attribution_record_id=r.id AND f.revision=r.content_json->>'fill_revision') OR EXISTS (
        SELECT 1 FROM context_records u WHERE u.id=f.attribution_record_id AND u.kind='attribution' AND u.source='user'
          AND u.session_id=r.session_id AND u.account_id=f.account_id AND u.scope_json->>'binding_ref'=:binding
          AND u.scope_json->>'generation'=:generation AND u.content_json->>'revision'=f.revision
          AND u.content_json->>'$.fact.kind'='fill' AND u.content_json->>'$.fact.fill_ref'=f.id
          AND u.content_json->>'$.target.kind'='episode' AND u.content_json->>'$.target.episode_ref'=:episode
          AND u.content_json->>'$.observation.record_ref'=f.observation_id
          AND NOT EXISTS (SELECT 1 FROM context_records n WHERE n.supersedes_id=u.id)))
    LEFT JOIN orders o ON o.id=f.order_id AND o.episode_id=f.episode_id AND o.attribution_source='submission'
      AND o.id=r.content_json->>'order_ref'
    LEFT JOIN order_attempts a ON a.id=o.attempt_id AND a.binding_id=:binding AND a.session_id=:session
      AND a.id=r.content_json->>'attempt_ref'
    WHERE r.session_id=:session AND r.kind='attribution' AND r.source='episode:participation' AND r.account_id IS NULL
      AND r.scope_json->>'episode_ref'=:episode AND NOT EXISTS (SELECT 1 FROM context_records n WHERE n.supersedes_id=r.id)
    ORDER BY f.executed_at,f.rowid`).all({ episode: episode.id, binding: episode.binding_ref,
      generation: episode.generation, session: episode.session_id });
  if (rows.length !== db.prepare("SELECT count(*) n FROM fills WHERE episode_id=?").get(episode.id)?.n) return;
  const result = z.array(component).safeParse(rows);
  if (!result.success || !result.data.some(row => row.record_ref === episode.attribution_record_id)) return;
  const orders = new Map<string, Component[]>();
  const quantities = new Map<string, Amount>();
  for (const fill of result.data) {
    const key = get_position_key(fill);
    const before = quantities.get(key) ?? zero;
    const after = fill.position_effect === "increase" ? before.plus(fill.quantity) : before.minus(fill.quantity);
    if (after.isNegative()) return;
    quantities.set(key, after);
    const group = orders.get(fill.client_order_id) ?? [];
    group.push(fill);
    orders.set(fill.client_order_id, group);
  }
  if ([...quantities.values()].some(q => !q.isZero())) return;
  for (const fills of orders.values()) {
    const total = fills.reduce((sum, fill) => sum.plus(fill.quantity), zero);
    if (!total.eq(fills[0]!.filled_quantity)) return;
  }
  return { fills: result.data, orders, keys: new Set(quantities.keys()) };
}

type Components = NonNullable<ReturnType<typeof get_components>>;

// The first confirmed fill may arrive after another entry was already visible in the account.
function has_unresolved_entry(db: DatabaseSync, episode: Episode, account_id: string, baseline: Account) {
  const held = new Set(baseline.positions.filter(p => new Finance(p.quantity).gt(0)).map(p => `${p.market}/${p.side}`));
  if (!held.size) return false;
  const unresolved = db.prepare(`SELECT 1 FROM order_attempts a
    WHERE a.account_id=? AND a.client_order_id=? AND a.session_id=? AND a.binding_id=?
      AND NOT EXISTS (SELECT 1 FROM orders o JOIN trading_episodes e ON e.id=o.episode_id
        WHERE o.attempt_id=a.id AND e.status='ended')`);
  return baseline.execution.order_impacts.some(impact => impact.trade.position_effect === "increase"
    && held.has(get_position_key(impact.trade)) && new Finance(impact.cumulative_filled).gt(0)
    && unresolved.get(account_id, impact.client_order_id, episode.session_id, episode.binding_ref));
}

// Compare the venue's observed quantities with its own per-order impacts. An unexplained change cannot be allocated locally.
function get_evidence_state(parts: Components, baseline: Account, current: Account, at: number, previous: Map<string, Amount>) {
  const quantities = new Map<string, Amount>();
  const seen = new Set<string>();
  let complete = true;
  const accounted = new Set(current.execution.accounted_attempt_refs);
  const prior = new Map(baseline.execution.order_impacts.map(impact => [impact.client_order_id, impact]));
  for (const impact of current.execution.order_impacts) {
    const { client_order_id, trade, cumulative_filled, accepted_at_ms } = impact;
    const amount = new Finance(cumulative_filled);
    const key = get_position_key(trade);
    const fills = parts.orders.get(client_order_id);
    if (!fills) {
      if (!amount.eq(prior.get(client_order_id)?.cumulative_filled ?? "0")) return "conflict";
      continue;
    }
    const first = fills[0]!;
    if (trade.market !== first.market || trade.side !== first.side || trade.position_effect !== first.position_effect
      || accepted_at_ms !== first.accepted_at || accepted_at_ms > at || !accounted.has(first.attempt_ref)) return "conflict";
    // Within one millisecond the observation can include a prefix of the fills, never part of a fill.
    let total = zero;
    for (const fill of fills) {
      if (fill.executed_at > at || (fill.executed_at === at && total.eq(amount))) break;
      total = total.plus(fill.quantity);
    }
    if (!amount.eq(total) || amount.lt(previous.get(client_order_id) ?? zero)
      || amount.plus(impact.remaining_quantity).gt(first.order_quantity)) return "conflict";
    previous.set(client_order_id, amount);
    if (!amount.eq(first.filled_quantity)) complete = false;
    const before = quantities.get(key) ?? zero;
    quantities.set(key, trade.position_effect === "increase" ? before.plus(amount) : before.minus(amount));
    seen.add(client_order_id);
  }
  for (const [client, fills] of parts.orders) {
    if (!seen.has(client) && (previous.has(client) || fills[0]!.executed_at < at)) return "conflict";
  }
  const actual = new Map<string, string>();
  for (const position of current.positions) {
    const key = `${position.market}/${position.side}`;
    if (actual.has(key)) return "conflict";
    actual.set(key, position.quantity);
  }
  for (const position of baseline.positions) {
    const key = `${position.market}/${position.side}`;
    if (!parts.keys.has(key)) quantities.set(key, new Finance(position.quantity));
  }
  for (const key of new Set([...quantities.keys(), ...actual.keys()])) {
    if (!(quantities.get(key) ?? zero).eq(actual.get(key) ?? "0")) return "conflict";
  }
  return complete && seen.size === parts.orders.size ? "complete" : "partial";
}

export function get_closure(db: DatabaseSync, episode: Episode, now: number, before_execution?: number) {
  const parts = get_components(db, episode);
  if (!parts) return;
  const last = parts.fills.at(-1)!;
  const first = parts.fills.reduce((a, b) => a.sent_at <= b.sent_at ? a : b);
  const binding = db.prepare(`SELECT account_id FROM account_bindings WHERE id=? AND session_id=? AND binding_generation=?`)
    .get(episode.binding_ref, episode.session_id, episode.generation);
  if (typeof binding?.account_id !== "string" || !has_demo_account(db, binding.account_id)) return;
  const snapshots = db.prepare(`SELECT r.id,r.revision,r.observed_at,r.created_at,r.content_json,
    json_type(r.scope_json,'$.simulator') simulator FROM context_records r
    WHERE r.session_id=? AND r.kind='observation' AND r.account_id=? AND r.source='synthetic'
      AND r.created_at>=(SELECT created_at FROM context_records WHERE id=?)
      AND json_extract(r.scope_json,'$.binding_ref')=? AND json_extract(r.scope_json,'$.generation')=?
      AND NOT EXISTS (SELECT 1 FROM context_records n WHERE n.supersedes_id=r.id)
    ORDER BY r.created_at,r.rowid`).iterate(episode.session_id, binding.account_id, first.basis_ref,
      episode.binding_ref, episode.generation);
  let baseline: Account | undefined;
  let previous_at = 0;
  const previous = new Map<string, Amount>();
  const bases = new Map(parts.fills.map(fill => [`${fill.basis_ref}/${fill.basis_revision}`, fill.sent_at]));
  for (const raw of snapshots) {
    if (!baseline && raw.id !== first.basis_ref) continue;
    const result = observation.safeParse(raw);
    if (!result.success) return;
    const snapshot = result.data;
    if (snapshot.created_at > now) return { kind: "deferred" as const, retry_at: snapshot.created_at };
    const facts = account.safeParse(parse_fact_json(snapshot.content_json));
    if (!facts.success || snapshot.observed_at < previous_at || !is_fresh_execution_observation(snapshot, snapshot.created_at)) return;
    if (before_execution !== undefined && snapshot.observed_at >= before_execution) return;
    const key = `${snapshot.id}/${snapshot.revision}`;
    const sent_at = bases.get(key);
    if (sent_at !== undefined && !is_fresh_execution_observation(snapshot, sent_at)) return;
    bases.delete(key);
    if (!baseline) {
      baseline = facts.data;
      if (has_unresolved_entry(db, episode, binding.account_id, baseline)) return;
    }
    previous_at = snapshot.observed_at;
    const state = get_evidence_state(parts, baseline, facts.data, previous_at, previous);
    if (state === "conflict") return;
    // A later execution bounds a historical interval. Only a current observation must still be fresh at the poll.
    if (state === "complete" && snapshot.observed_at >= last.executed_at && !bases.size
      && (before_execution !== undefined || is_fresh_execution_observation(snapshot, now))) {
      if (db.prepare(`SELECT 1 FROM fills WHERE account_id=? AND (origin_session_id=? OR origin_session_id IS NULL)
        AND episode_id IS NULL AND executed_at BETWEEN ? AND ? LIMIT 1`)
        .get(binding.account_id, episode.session_id, episode.started_at, snapshot.observed_at)) return;
      const sources: SourceVersion[] = parts.fills.map(({ record_ref, revision }) => source_version.parse({ record_ref, revision }));
      return { kind: "verified" as const, finished_at: last.executed_at, sources, historical: before_execution !== undefined,
        observed_at: snapshot.observed_at, created_at: snapshot.created_at,
        snapshot: source_version.parse({ record_ref: snapshot.id, revision: snapshot.revision }) };
    }
  }
}

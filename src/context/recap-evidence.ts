import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { simulator_trade } from "../adapters/exchanges/simulator/protocol.js";
import { decimal, source_version } from "../contracts/facts.js";
import { cross_episode_fill, episode_boundary, get_previous_episode_boundary, parse_fact_json } from "../trading/episode-facts.js";

const instant = z.int().min(0).max(8_640_000_000_000_000);
const revision = z.int().positive();
const sources = z.array(source_version).refine(rows => new Set(rows.map(row => row.record_ref)).size === rows.length);
const episode = z.object({ pinned_version_ref: z.uuid(), started_at_ms: instant, finished_at_ms: instant,
  attribution_record_id: z.uuid(), closure_record_id: z.uuid() });
const scope = z.object({ binding_ref: z.uuid().optional(), generation: revision.optional(),
  binding_generation: revision.optional(), scope_ref: z.uuid().optional(), read_grant_revision: z.int().nonnegative().optional() });
const evidence_row = z.object({ id: z.uuid(), scope_json: z.string(), content_json: z.string() });
const fact_row = z.object({ fill_revision: revision, fill_attribution: z.uuid(), order_revision: revision,
  order_attribution: z.uuid(), order_episode: z.uuid(), observation_ref: z.uuid(), observation_revision: revision });
const closure_content = z.object({ pinned_version_ref: z.uuid(), finished_at_ms: instant, participation: sources,
  boundary: episode_boundary.optional() });
const participation_content = z.looseObject({ pinned_version_ref: z.uuid(), executed_at_ms: instant });
const fact_identity = { fill_ref: z.uuid(), fill_revision: revision, order_ref: z.uuid(), order_revision: revision,
  order_episode_ref: z.uuid().optional(), attempt_ref: z.uuid(), attempt_revision: revision, sources: sources.refine(rows => rows.length > 0) };
const native_participation = participation_content.extend({ ...fact_identity, ...simulator_trade.shape, quantity: decimal, price: decimal });
const amount = decimal.refine(value => !value.startsWith("-") && /[1-9]/.test(value)).optional().catch(undefined);
const trade = z.object({ ...simulator_trade.shape, quantity: amount, price: amount });
export type RecapTrade = z.output<typeof trade>;

type Evidence = { record_ref: string; content: z.output<typeof participation_content>; scope: z.output<typeof scope> };
type RecapEvidenceRequest = { session_ref: string; episode_ref: string;
  sources: readonly { record_ref: string; revision: number }[] };

const current_fact = `SELECT f.revision fill_revision,f.attribution_record_id fill_attribution,o.revision order_revision,
    o.attribution_record_id order_attribution,o.episode_id order_episode,v.id observation_ref,v.revision observation_revision
  FROM fills f JOIN orders o ON o.id=f.order_id AND o.account_id=f.account_id AND o.exchange_namespace=f.exchange_namespace
  JOIN order_attempts a ON a.id=o.attempt_id AND a.id=:attempt_ref AND a.binding_id=:binding_ref
    AND a.operation_key='place' AND a.status='succeeded' AND a.account_id=f.account_id AND a.session_id=:session_ref
    AND a.request_json->>'$.trade.market'=:market AND a.request_json->>'$.trade.side'=:side
    AND a.request_json->>'$.trade.position_effect'=:position_effect
  JOIN proposal_items i ON i.id=a.item_id AND i.pinned_version_id=:version
  JOIN context_records v ON v.id=f.observation_id AND v.kind='observation' AND v.account_id=f.account_id AND v.session_id=:session_ref
    AND v.scope_json->>'attempt_ref'=a.id AND v.scope_json->>'binding_ref'=:binding_ref
    AND v.scope_json->>'binding_generation'=:generation
    AND NOT EXISTS (SELECT 1 FROM context_records n WHERE n.supersedes_id=v.id)
  WHERE f.id=:fill_ref AND f.account_id=:account AND f.origin_session_id=:session_ref AND f.episode_id=:episode_ref
    AND o.id=:order_ref AND o.origin_session_id=:session_ref AND (o.episode_id=:episode_ref OR ${cross_episode_fill})
    AND f.attribution_source='submission' AND o.attribution_source='submission'
    AND f.executed_at=:executed_at_ms AND f.quantity=:quantity AND f.price=:price
    AND f.revision>=:fill_revision AND o.revision>=:order_revision AND a.revision>=:attempt_revision`;

const current_user_attribution = `SELECT 1 FROM context_records u
  JOIN conversation_scopes s ON s.id=u.scope_json->>'scope_ref' AND s.kind='session' AND s.session_id=u.session_id
  JOIN account_bindings b ON b.id=u.scope_json->>'binding_ref' AND b.binding_generation=u.scope_json->>'generation'
    AND b.account_id=u.account_id AND b.session_id=u.session_id
  JOIN context_records v ON v.id=u.content_json->>'$.observation.record_ref' AND v.account_id=u.account_id
    AND v.revision=u.content_json->>'$.observation.revision' AND (v.session_id IS NULL OR v.session_id=u.session_id)
    AND (v.kind='observation' OR (:kind='order' AND v.kind='receipt'))
  WHERE u.id=:attribution AND u.kind='attribution' AND u.source='user' AND u.session_id=:session_ref AND u.account_id=:account
    AND u.content_json->>'$.fact.kind'=:kind AND u.content_json->>(:fact_path)=:fact_ref
    AND u.content_json->>'$.target.kind'='episode' AND u.content_json->>'$.target.episode_ref'=:episode_ref
    AND json_type(u.content_json,'$.revision')='integer' AND u.content_json->>'revision'>=:minimum_revision
    AND u.content_json->>'revision'<=:current_revision AND u.content_json->>'$.prior.revision'=u.content_json->>'revision'-1
    AND (:observation IS NULL OR v.id=:observation)
    AND EXISTS (SELECT 1 FROM context_links l WHERE l.source_record_id=u.id AND l.relation='derived_from' AND l.target_record_id=v.id)
    AND NOT EXISTS (SELECT 1 FROM context_records n WHERE n.supersedes_id=u.id OR n.supersedes_id=v.id)`;

function has_current_native_participation(db: DatabaseSync, refs: Omit<RecapEvidenceRequest, "sources">,
  version: string, started_at: number, closure_scope: z.output<typeof scope>, boundary: z.output<typeof episode_boundary> | undefined,
  participation: Evidence[]) {
  const { binding_ref, generation } = closure_scope;
  const { session_ref, episode_ref } = refs;
  if (!binding_ref || generation === undefined || (closure_scope.binding_generation ?? generation) !== generation) return false;
  const account = db.prepare("SELECT account_id FROM account_bindings WHERE id=? AND binding_generation=? AND session_id=?")
    .get(binding_ref, generation, session_ref)?.account_id;
  if (typeof account !== "string") return false;
  const facts = [];
  const orders = new Map<string, string>();
  const fills = new Set<string>();
  for (const entry of participation) {
    const parsed = native_participation.safeParse(entry.content);
    if (!parsed.success || entry.scope.binding_ref !== binding_ref || entry.scope.generation !== generation
      || (entry.scope.binding_generation ?? generation) !== generation) return false;
    const proof = parsed.data;
    if (fills.has(proof.fill_ref)) return false;
    fills.add(proof.fill_ref);
    orders.set(entry.record_ref, proof.order_ref);
    facts.push({ record_ref: entry.record_ref, proof });
  }
  if (db.prepare("SELECT count(*) n FROM fills WHERE episode_id=?").get(episode_ref)?.n !== fills.size) return false;
  if (facts.some(({ proof }) => proof.order_episode_ref !== undefined) !== Boolean(boundary)) return false;
  if (boundary) {
    const current = get_previous_episode_boundary(db, { session_id: session_ref, binding_ref, generation, started_at });
    if (!current || current.closure.record_ref !== boundary.closure.record_ref || current.closure.revision !== boundary.closure.revision
      || current.snapshot.record_ref !== boundary.snapshot.record_ref || current.snapshot.revision !== boundary.snapshot.revision) return false;
  }

  const lookup = db.prepare(current_fact);
  const user = db.prepare(current_user_attribution);
  const refs_and_account = { session_ref, episode_ref, account };
  for (const { record_ref, proof } of facts) {
    const { fill_ref, fill_revision, order_ref, order_revision, attempt_ref, attempt_revision, executed_at_ms,
      quantity, price, market, side, position_effect } = proof;
    const result = fact_row.safeParse(lookup.get({ ...refs_and_account, binding_ref, generation, version, fill_ref, fill_revision,
      order_ref, order_revision, attempt_ref, attempt_revision, executed_at_ms, quantity, price, market, side, position_effect }));
    if (!result.success) return false;
    const current = result.data;
    if (proof.order_episode_ref !== (current.order_episode === episode_ref ? undefined : current.order_episode)) return false;
    if (!proof.sources.some(s => s.record_ref === current.observation_ref && s.revision === current.observation_revision)) return false;

    // A manual opening can precede its native participation record at the same fill revision.
    if (current.fill_attribution === record_ref) {
      if (current.fill_revision !== fill_revision) return false;
    } else if (!user.get({ ...refs_and_account, attribution: current.fill_attribution,
      kind: "fill", fact_path: "$.fact.fill_ref", fact_ref: fill_ref, observation: current.observation_ref,
      minimum_revision: current.fill_revision, current_revision: current.fill_revision })) return false;
    // Multiple fills may share an order. Its native attribution can point to any verified participation for that order.
    if (current.order_episode === episode_ref && orders.get(current.order_attribution) !== order_ref) {
      if (!user.get({ ...refs_and_account, attribution: current.order_attribution, kind: "order", fact_path: "$.fact.order_ref",
        fact_ref: order_ref, observation: null, minimum_revision: 2, current_revision: current.order_revision })) return false;
    }
  }
  return true;
}

// Historical session-only evidence has no binding or fact identity. Partial native evidence must fail closed.
function is_session_only_evidence(db: DatabaseSync, { session_ref, episode_ref }: Omit<RecapEvidenceRequest, "sources">,
  closure_scope: z.output<typeof scope>, participation: Evidence[]) {
  const native_keys = Object.keys(fact_identity);
  return Object.keys(closure_scope).length === 0
    && participation.every(({ scope, content }) => Object.keys(scope).length === 0 && native_keys.every(key => !(key in content)))
    && !db.prepare(`SELECT 1 FROM account_bindings WHERE session_id=? UNION ALL
      SELECT 1 FROM fills WHERE episode_id=? UNION ALL SELECT 1 FROM orders WHERE episode_id=? LIMIT 1`)
      .get(session_ref, episode_ref, episode_ref);
}

/** Checks the frozen sources against an ended Episode's current facts. Use within the caller's SQLite transaction. */
export function get_current_recap_evidence(db: DatabaseSync, { session_ref, episode_ref, sources: authorized }: RecapEvidenceRequest) {
  const parsed = sources.safeParse(authorized);
  if (!parsed.success || parsed.data.length < 2) return null;
  const ended = episode.safeParse(db.prepare(`SELECT pinned_version_id pinned_version_ref,started_at started_at_ms,
    finished_at finished_at_ms,attribution_record_id,closure_record_id FROM trading_episodes
    WHERE id=? AND session_id=? AND status='ended'`).get(episode_ref, session_ref));
  if (!ended.success) return null;
  const { pinned_version_ref, started_at_ms, finished_at_ms, attribution_record_id, closure_record_id } = ended.data;
  const participation = parsed.data.find(s => s.record_ref === attribution_record_id);
  const closure = parsed.data.find(s => s.record_ref === closure_record_id);
  if (!participation || !closure || participation === closure) return null;
  const rows = db.prepare(`SELECT r.id,r.scope_json,r.content_json FROM json_each(?) s JOIN context_records r
    ON r.id=s.value->>'record_ref' AND r.revision=s.value->>'revision'
    WHERE r.session_id=? AND r.account_id IS NULL AND r.kind='attribution' AND r.scope_json->>'episode_ref'=?
      AND r.source=CASE WHEN r.id=? THEN 'episode:closure' ELSE 'episode:participation' END
      AND (json_type(r.scope_json,'$.scope_ref') IS NULL OR EXISTS (SELECT 1 FROM conversation_scopes c
        WHERE c.kind='session' AND c.session_id=r.session_id AND c.id=r.scope_json->>'scope_ref'))
      AND NOT EXISTS (SELECT 1 FROM context_records n WHERE n.supersedes_id=r.id)
    ORDER BY r.content_json->>'executed_at_ms',s.key`).all(JSON.stringify(parsed.data), session_ref, episode_ref, closure_record_id);
  if (rows.length !== parsed.data.length) return null;
  const revisions = new Map(parsed.data.map(s => [s.record_ref, s.revision]));
  revisions.delete(closure.record_ref);
  const evidence: Evidence[] = [];
  const trades: RecapTrade[] = [];
  let closure_scope: z.output<typeof scope> | undefined;
  let boundary: z.output<typeof episode_boundary> | undefined;
  for (const raw of rows) {
    const row = evidence_row.parse(raw);
    const record_scope = scope.safeParse(parse_fact_json(row.scope_json));
    if (!record_scope.success) return null;
    const content = parse_fact_json(row.content_json);
    if (row.id === closure_record_id) {
      const proof = closure_content.safeParse(content);
      if (!proof.success || proof.data.pinned_version_ref !== pinned_version_ref || proof.data.finished_at_ms !== finished_at_ms
        || proof.data.participation.length !== revisions.size
        || proof.data.participation.some(s => revisions.get(s.record_ref) !== s.revision)) return null;
      closure_scope = record_scope.data;
      boundary = proof.data.boundary;
    } else {
      const proof = participation_content.safeParse(content);
      if (!proof.success || proof.data.pinned_version_ref !== pinned_version_ref || proof.data.executed_at_ms < started_at_ms
        || proof.data.executed_at_ms > finished_at_ms) return null;
      evidence.push({ record_ref: row.id, scope: record_scope.data, content: proof.data });
      const detail = trade.safeParse(content);
      if (detail.success) trades.push(detail.data);
    }
  }
  const refs = { session_ref, episode_ref };
  if (!closure_scope || ((boundary || !is_session_only_evidence(db, refs, closure_scope, evidence))
    && !has_current_native_participation(db, refs, pinned_version_ref, started_at_ms, closure_scope, boundary, evidence))) return null;
  return { pinned_version_ref, started_at_ms, finished_at_ms, participation, closure, trades };
}

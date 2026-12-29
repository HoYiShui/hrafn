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
  boundary: episode_boundary.optional(), sources: sources.optional(), manual_start_ref: z.uuid().nullable().optional() });
const previous_episode = z.discriminatedUnion("kind", [z.object({ kind: z.literal("first_episode") }),
  z.object({ kind: z.literal("ended_episode"), episode_ref: z.uuid(), closure: source_version })]);
const participation_content = z.looseObject({ pinned_version_ref: z.uuid(), executed_at_ms: instant });
const fact_identity = { fill_ref: z.uuid(), fill_revision: revision, order_ref: z.uuid(), order_revision: revision,
  order_episode_ref: z.uuid().optional(), attempt_ref: z.uuid(), attempt_revision: revision, sources: sources.refine(rows => rows.length > 0) };
const native_participation = participation_content.extend({ ...fact_identity, ...simulator_trade.shape, quantity: decimal, price: decimal });
const amount = decimal.refine(value => !value.startsWith("-") && /[1-9]/.test(value)).optional().catch(undefined);
const trade = z.object({ ...simulator_trade.shape, quantity: amount, price: amount });
export type RecapTrade = z.output<typeof trade>;

const order_trace = z.object({ view_ref: z.uuid(), proposed_input_ref: z.uuid(), presented_at_ms: instant,
  decision_ref: z.uuid(), approval_input_ref: z.uuid(), approved_at_ms: instant, item_ref: z.uuid(),
  calculation: source_version, account_check: source_version });
type OrderTrace = z.output<typeof order_trace>;

export function get_episode_order_trace(db: DatabaseSync, participation_ref: string): OrderTrace | undefined {
  const row = db.prepare(`SELECT v.id view_ref,p.id proposed_input_ref,v.sealed_at presented_at_ms,
    d.id decision_ref,d.input_id approval_input_ref,d.created_at approved_at_ms,i.id item_ref,
    calc.id calculation_ref,calc.revision calculation_revision,b.id check_ref,b.revision check_revision
    FROM context_records r
    JOIN order_attempts a ON a.id=r.content_json->>'attempt_ref' AND a.session_id=r.session_id
      AND a.binding_id=r.scope_json->>'binding_ref' AND a.status='succeeded' AND a.operation_key='place'
    JOIN proposal_items i ON i.id=a.item_id AND i.id=r.content_json->>'item_ref' AND i.session_id=r.session_id
      AND i.kind='order' AND i.pinned_version_id=r.content_json->>'pinned_version_ref'
    JOIN proposal_decisions d ON d.id=i.approval_decision_id AND d.id=r.content_json->>'decision_ref'
      AND d.session_id=r.session_id AND d.action='approve' AND d.outcome='accepted' AND d.created_at<=a.sent_at
    JOIN proposal_views v ON v.id=d.view_id AND v.id=i.approved_view_id AND v.session_id=r.session_id AND v.sealed_at<=d.created_at
    JOIN proposal_decision_items selected ON selected.decision_id=d.id AND selected.item_id=i.id AND selected.view_id=v.id
    JOIN conversation_scopes s ON s.session_id=r.session_id AND s.kind='session'
    JOIN inbox_events p ON p.id=v.calculation_basis_json->>'input_ref' AND p.scope_id=s.id AND p.received_at<=v.sealed_at
    JOIN inbox_events approval ON approval.id=d.input_id AND approval.scope_id=s.id AND approval.received_at<=d.created_at
    JOIN context_records calc ON calc.id=a.calculation_record_id AND calc.session_id=r.session_id AND calc.account_id=a.account_id
      AND calc.kind='calculation' AND calc.content_json->>'view_ref'=v.id AND calc.content_json->>'decision_ref'=d.id
    JOIN context_records b ON b.id=r.content_json->>'$.basis.record_ref' AND b.revision=r.content_json->>'$.basis.revision'
      AND b.account_id=a.account_id AND b.session_id=r.session_id AND b.kind='observation'
      AND b.id=calc.content_json->>'$.current_observation.record_ref' AND b.revision=calc.content_json->>'$.current_observation.revision'
      AND b.created_at<=a.sent_at
    WHERE r.id=? AND r.source='episode:participation' AND r.kind='attribution'
      AND NOT EXISTS (SELECT 1 FROM context_records n WHERE n.supersedes_id IN (r.id,calc.id,b.id))
      AND (SELECT count(*) FROM json_each(r.content_json,'$.sources') source
        JOIN context_links link ON link.source_record_id=r.id AND link.relation='derived_from'
          AND link.target_record_id=source.value->>'record_ref'
        WHERE (link.target_record_id=calc.id AND source.value->>'revision'=calc.revision)
          OR (link.target_record_id=b.id AND source.value->>'revision'=b.revision))=2`).get(participation_ref);
  if (!row) return;
  const result = order_trace.safeParse({ ...row, calculation: { record_ref: row.calculation_ref, revision: row.calculation_revision },
    account_check: { record_ref: row.check_ref, revision: row.check_revision } });
  if (result.success) return result.data;
}

const fee_amount = z.object({ fee: decimal, fee_asset: z.string().regex(/^[A-Za-z0-9_-]{1,32}$/) });
export type RecapFill = RecapTrade & { source: z.output<typeof source_version>; order?: OrderTrace;
  fee?: z.output<typeof fee_amount> };

type Evidence = { record_ref: string; content: z.output<typeof participation_content>; scope: z.output<typeof scope> };
type RecapEvidenceRequest = { session_ref: string; episode_ref: string;
  sources: readonly { record_ref: string; revision: number }[]; include_review?: boolean; include_fees?: boolean };

const current_fact = `SELECT f.revision fill_revision,f.attribution_record_id fill_attribution,o.revision order_revision,
    o.attribution_record_id order_attribution,o.episode_id order_episode,v.id observation_ref,v.revision observation_revision,
    f.fee,f.fee_asset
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

const current_sources = `SELECT NOT EXISTS (SELECT 1 FROM json_each(:sources) s
  WHERE NOT EXISTS (SELECT 1 FROM context_records r JOIN context_links l ON l.target_record_id=r.id
    AND l.source_record_id=:record_ref AND l.relation='derived_from'
    WHERE r.id=s.value->>'record_ref' AND r.revision=s.value->>'revision' AND r.session_id=:session_ref
      AND (r.account_id IS NULL OR r.account_id=:account) AND r.scope_json->>'binding_ref'=:binding_ref
      AND coalesce(r.scope_json->>'generation',r.scope_json->>'binding_generation')=:generation
      AND NOT EXISTS (SELECT 1 FROM context_records n WHERE n.supersedes_id=r.id))) current`;

type ClosureProof = { record_ref: string; scope: z.output<typeof scope>; content: z.output<typeof closure_content> };

function get_current_native_participation_fees(db: DatabaseSync, refs: Omit<RecapEvidenceRequest, "sources">,
  version: string, closure: ClosureProof, participation: Evidence[], include_fees: boolean) {
  const { binding_ref, generation, binding_generation } = closure.scope;
  const { session_ref, episode_ref } = refs;
  if (!binding_ref || generation === undefined || (binding_generation ?? generation) !== generation) return null;
  const account = db.prepare("SELECT account_id FROM account_bindings WHERE id=? AND binding_generation=? AND session_id=?")
    .get(binding_ref, generation, session_ref)?.account_id;
  if (typeof account !== "string") return null;
  const dependencies = db.prepare(current_sources);
  const refs_and_account = { session_ref, episode_ref, account };
  const are_current = (record_ref: string, sources: z.output<typeof source_version>[]) => dependencies.get({
    record_ref, sources: JSON.stringify(sources), session_ref, account, binding_ref, generation,
  })?.current === 1;
  if (!closure.content.sources?.length || !are_current(closure.record_ref, closure.content.sources)) return null;
  const facts = [];
  const orders = new Map<string, string>();
  const fills = new Set<string>();
  for (const entry of participation) {
    const parsed = native_participation.safeParse(entry.content);
    if (!parsed.success || entry.scope.binding_ref !== binding_ref || entry.scope.generation !== generation
      || (entry.scope.binding_generation ?? generation) !== generation) return null;
    const proof = parsed.data;
    if (fills.has(proof.fill_ref)) return null;
    fills.add(proof.fill_ref);
    orders.set(entry.record_ref, proof.order_ref);
    facts.push({ record_ref: entry.record_ref, proof });
  }
  if (db.prepare("SELECT count(*) n FROM fills WHERE episode_id=?").get(episode_ref)?.n !== fills.size) return null;
  if (facts.some(({ proof }) => proof.order_episode_ref !== undefined) !== Boolean(closure.content.boundary)) return null;

  const lookup = db.prepare(current_fact);
  const user = db.prepare(current_user_attribution);
  const fees = new Map<string, NonNullable<RecapFill["fee"]>>();
  for (const { record_ref, proof } of facts) {
    const { fill_ref, fill_revision, order_ref, order_revision, attempt_ref, attempt_revision, executed_at_ms,
      quantity, price, market, side, position_effect } = proof;
    const row = lookup.get({ ...refs_and_account, binding_ref, generation, version, fill_ref, fill_revision,
      order_ref, order_revision, attempt_ref, attempt_revision, executed_at_ms, quantity, price, market, side, position_effect });
    const result = fact_row.safeParse(row);
    if (!result.success) return null;
    const current = result.data;
    if (proof.order_episode_ref !== (current.order_episode === episode_ref ? undefined : current.order_episode)) return null;
    if (!proof.sources.some(s => s.record_ref === current.observation_ref && s.revision === current.observation_revision)
      || !are_current(record_ref, proof.sources)) return null;

    // A manual opening can precede its native participation record at the same fill revision.
    if (current.fill_attribution === record_ref) {
      if (current.fill_revision !== fill_revision) return null;
    } else if (!user.get({ ...refs_and_account, attribution: current.fill_attribution,
      kind: "fill", fact_path: "$.fact.fill_ref", fact_ref: fill_ref, observation: current.observation_ref,
      minimum_revision: current.fill_revision, current_revision: current.fill_revision })) return null;
    // Multiple fills may share an order. Its native attribution can point to any verified participation for that order.
    if (current.order_episode === episode_ref && orders.get(current.order_attribution) !== order_ref) {
      if (!user.get({ ...refs_and_account, attribution: current.order_attribution, kind: "order", fact_path: "$.fact.order_ref",
        fact_ref: order_ref, observation: null, minimum_revision: 2, current_revision: current.order_revision })) return null;
    }
    if (include_fees && typeof row?.fee === "string" && row.fee === proof.fee && row.fee_asset === proof.fee_asset) {
      const fee = fee_amount.safeParse(row);
      if (fee.success) fees.set(record_ref, fee.data);
    }
  }
  return fees;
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

function get_ended_episode_evidence(db: DatabaseSync, { session_ref, episode_ref, sources: authorized,
  include_review, include_fees }: RecapEvidenceRequest) {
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
  const revisions = new Map<string, number>(parsed.data.map(s => [s.record_ref, s.revision]));
  revisions.delete(closure.record_ref);
  const evidence: Evidence[] = [];
  const trades: RecapFill[] = [];
  let closure_proof: ClosureProof | undefined;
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
      closure_proof = { record_ref: row.id, scope: record_scope.data, content: proof.data };
    } else {
      const proof = participation_content.safeParse(content);
      if (!proof.success || proof.data.pinned_version_ref !== pinned_version_ref || proof.data.executed_at_ms < started_at_ms
        || proof.data.executed_at_ms > finished_at_ms) return null;
      evidence.push({ record_ref: row.id, scope: record_scope.data, content: proof.data });
      const detail = trade.safeParse(content);
      if (detail.success) trades.push({ ...detail.data, source: source_version.parse({ record_ref: row.id, revision: revisions.get(row.id) }) });
    }
  }
  const refs = { session_ref, episode_ref };
  if (!closure_proof) return null;
  const native = !is_session_only_evidence(db, refs, closure_proof.scope, evidence);
  if (native || closure_proof.content.boundary || closure_proof.content.manual_start_ref) {
    const fees = get_current_native_participation_fees(db, refs, pinned_version_ref, closure_proof, evidence, !!(include_review || include_fees));
    if (!fees) return null;
    if (native && (include_review || include_fees)) {
      for (const fill of trades) {
        const fee = fees.get(fill.source.record_ref);
        if (fee) fill.fee = fee;
        if (include_review) {
          const order = get_episode_order_trace(db, fill.source.record_ref);
          if (order) fill.order = order;
        }
      }
    }
  }
  return { result: { pinned_version_ref, started_at_ms, finished_at_ms, participation, closure, trades }, closure_proof, native };
}

type EpisodeStart = { id: string; session_id: string; started_at: number; pinned_version_id: string;
  binding_ref: string; generation: number };
type PreviousClosure = Pick<Extract<z.output<typeof previous_episode>, { kind: "ended_episode" }>, "episode_ref" | "closure">;
type Predecessor = PreviousClosure & { before: number; account_id: string | null };
const manual_start = z.object({ previous: previous_episode });

function get_manual_episode_predecessor(db: DatabaseSync, episode: EpisodeStart, record_ref: string, ended: boolean) {
  const row = db.prepare(`SELECT u.content_json,u.account_id FROM context_records u
    JOIN account_bindings b ON b.id=:binding_ref AND b.binding_generation=:generation
      AND b.session_id=u.session_id AND b.account_id=u.account_id
    JOIN conversation_scopes s ON s.id=u.scope_json->>'scope_ref' AND s.kind='session' AND s.session_id=u.session_id
    WHERE u.id=:record_ref AND u.session_id=:session_id AND u.source='user' AND u.kind='attribution'
      AND u.scope_json->>'binding_ref'=b.id AND u.scope_json->>'generation'=b.binding_generation
      AND u.content_json->>'$.target.kind'='episode' AND u.content_json->>'$.target.disposition'='created'
      AND u.content_json->>'$.target.episode_ref'=:id AND u.content_json->>'system_version_ref'=:pinned_version_id
      AND u.content_json->>'$.start.started_at_ms'=:started_at
      AND (:ended=0 OR EXISTS (SELECT 1 FROM context_links l WHERE l.source_record_id=u.id
        AND l.relation='supports' AND l.target_episode_id=:id))
      AND NOT EXISTS (SELECT 1 FROM context_records n WHERE n.supersedes_id=u.id)`)
    .get({ id: episode.id, session_id: episode.session_id, started_at: episode.started_at, pinned_version_id: episode.pinned_version_id,
      binding_ref: episode.binding_ref, generation: episode.generation, record_ref, ended: Number(ended) });
  if (typeof row?.content_json !== "string" || typeof row.account_id !== "string") return;
  const parsed = manual_start.safeParse(parse_fact_json(row.content_json));
  if (!parsed.success) return;
  const { previous } = parsed.data;
  if (previous.kind === "first_episode") return { predecessor: null };
  if (!db.prepare(`SELECT 1 FROM context_links WHERE source_record_id=? AND relation='derived_from' AND target_record_id=?`)
    .get(record_ref, previous.closure.record_ref)) return;
  return { predecessor: { episode_ref: previous.episode_ref, closure: previous.closure,
    account_id: row.account_id, before: episode.started_at } };
}

function get_ended_predecessor_lookup(db: DatabaseSync, session_ref: string) {
  let starts: Map<string, string | null> | undefined;
  function list_original_starts() {
    // Pre-existing closures only recorded the private starting decision in a supports link.
    const found = new Map<string, string | null>();
    const rows = db.prepare(`SELECT l.target_episode_id,u.id FROM context_records u JOIN context_links l
      ON l.source_record_id=u.id AND l.relation='supports' AND l.target_episode_id IS NOT NULL
      WHERE u.session_id=? AND u.kind='attribution' AND u.source='user'
        AND u.content_json->>'$.target.disposition'='created'`).iterate(session_ref);
    for (const row of rows) {
      if (typeof row.target_episode_id === "string" && typeof row.id === "string") {
        found.set(row.target_episode_id, found.has(row.target_episode_id) ? null : row.id);
      }
    }
    return found;
  }
  return (episode_ref: string, evidence: NonNullable<ReturnType<typeof get_ended_episode_evidence>>) => {
    if (!evidence.native) return { predecessor: null };
    const { result, closure_proof } = evidence;
    const { binding_ref, generation } = closure_proof.scope;
    if (!binding_ref || generation === undefined) return;
    const episode = { id: episode_ref, session_id: session_ref, binding_ref, generation,
      started_at: result.started_at_ms, pinned_version_id: result.pinned_version_ref };
    const { boundary } = closure_proof.content;
    let { manual_start_ref } = closure_proof.content;
    if (manual_start_ref === undefined) {
      starts ??= list_original_starts();
      manual_start_ref = starts.get(episode_ref);
      if (manual_start_ref === null) return;
    }
    const previous = boundary ? get_previous_episode_boundary(db, episode, boundary.closure.record_ref) : undefined;
    if (boundary && (!previous || previous.boundary.closure.revision !== boundary.closure.revision
      || previous.boundary.snapshot.record_ref !== boundary.snapshot.record_ref
      || previous.boundary.snapshot.revision !== boundary.snapshot.revision)) return;
    return get_episode_predecessor(db, episode, manual_start_ref, previous, true);
  };
}

function get_episode_predecessor(db: DatabaseSync, episode: EpisodeStart, manual_start_ref: string | null | undefined,
  previous: ReturnType<typeof get_previous_episode_boundary>, ended: boolean) {
  const manual = manual_start_ref ? get_manual_episode_predecessor(db, episode, manual_start_ref, ended) : undefined;
  if (manual_start_ref && !manual) return;
  if (!previous) return { predecessor: manual?.predecessor ?? null };
  const { episode_ref, boundary: { closure } } = previous;
  if (manual && (manual.predecessor?.episode_ref !== episode_ref
    || manual.predecessor.closure.record_ref !== closure.record_ref || manual.predecessor.closure.revision !== closure.revision)) return;
  return { predecessor: { episode_ref, closure, before: episode.started_at, account_id: manual?.predecessor?.account_id ?? null } };
}

function has_current_predecessor_chain(db: DatabaseSync, session_ref: string, predecessor: Predecessor | null,
  get_predecessor: ReturnType<typeof get_ended_predecessor_lookup>) {
  if (!predecessor) return true;
  const lookup = db.prepare(`SELECT c.source,c.content_json FROM trading_episodes e
    JOIN context_records c ON c.id=e.closure_record_id AND c.session_id=e.session_id
    WHERE e.id=:episode_ref AND e.session_id=:session_ref AND e.status='ended' AND e.finished_at<:before
      AND c.id=:closure_ref AND c.revision=:revision AND (c.account_id IS NULL OR c.account_id=:account_id)
      AND NOT EXISTS (SELECT 1 FROM context_records n WHERE n.supersedes_id=c.id)
      AND ((c.source='episode:closure' AND c.kind='attribution' AND c.observed_at=e.finished_at)
        OR (c.source='core' AND c.kind='observation' AND EXISTS (SELECT 1 FROM context_records p
          WHERE p.id=e.attribution_record_id AND p.session_id=e.session_id AND p.source='core')))`);
  // Each step follows a frozen closure and strictly decreases the episode time, excluding cycles.
  while (predecessor) {
    const { episode_ref, closure, before, account_id } = predecessor;
    const row = lookup.get({ session_ref, episode_ref, before, account_id, closure_ref: closure.record_ref, revision: closure.revision });
    if (typeof row?.content_json !== "string") return false;
    if (row.source === "core") return true;
    const frozen = closure_content.safeParse(parse_fact_json(row.content_json));
    if (!frozen.success) return false;
    const evidence = get_ended_episode_evidence(db, { session_ref, episode_ref, sources: [closure, ...frozen.data.participation] });
    if (!evidence) return false;
    const next = get_predecessor(episode_ref, evidence);
    if (!next) return false;
    predecessor = next.predecessor;
  }
  return true;
}

export function has_current_episode_predecessor(db: DatabaseSync, episode: EpisodeStart, manual_start_ref: string | null,
  previous: ReturnType<typeof get_previous_episode_boundary>) {
  const start = get_episode_predecessor(db, episode, manual_start_ref, previous, false);
  return !!start && has_current_predecessor_chain(db, episode.session_id, start.predecessor, get_ended_predecessor_lookup(db, episode.session_id));
}

/** Checks the frozen sources against an ended Episode's current facts. Use within the caller's SQLite transaction. */
export function get_current_recap_evidence(db: DatabaseSync, request: RecapEvidenceRequest) {
  const evidence = get_ended_episode_evidence(db, request);
  if (!evidence) return null;
  const { session_ref, episode_ref } = request;
  const get_predecessor = get_ended_predecessor_lookup(db, session_ref);
  const previous = get_predecessor(episode_ref, evidence);
  if (!previous || !has_current_predecessor_chain(db, session_ref, previous.predecessor, get_predecessor)) return null;
  return evidence.result;
}

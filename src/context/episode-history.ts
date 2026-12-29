import { createHash } from "node:crypto";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { z } from "zod";
import { read_account_identity } from "../contracts/account-read.js";
import { source_version } from "../contracts/facts.js";
import { generated_recap, stored_recap_authorization } from "../contracts/recap.js";
import { episode_evidence_source, history_episode, history_episode_closure, history_episode_participation,
  history_fill, history_order, max_episode_participation_refs } from "../contracts/session-history.js";
import { get_available_read_grant_revision } from "../trading/account-read.js";
import { has_demo_account } from "../trading/bindings.js";
import { get_current_recap_evidence, get_episode_order_trace, type RecapFill } from "./recap-evidence.js";

type Row = Record<string, SQLOutputValue>;

const read_account = z.object({ account_ref: z.string(), exchange: read_account_identity.shape.exchange, credential_config_ref: z.string(),
  capabilities_json: z.string(), read_authorization_json: z.string() });

export function get_episode_history_grants(db: DatabaseSync, session: string, account_ref?: string) {
  const accounts = db.prepare(`SELECT a.id account_ref,a.exchange,a.credential_config_ref,a.capabilities_json,a.read_authorization_json
    FROM accounts a WHERE a.id IN (SELECT account_id FROM account_bindings WHERE session_id=?1) AND (?2 IS NULL OR a.id=?2)`)
    .all(session, account_ref ?? null);
  const grants: Record<string, number | null> = {};
  for (const row of accounts) {
    const account = read_account.parse(row);
    const revision = get_available_read_grant_revision(db, account);
    if (revision !== undefined) grants[account.account_ref] = revision;
    else if (has_demo_account(db, account.account_ref)) grants[account.account_ref] = null;
  }
  return JSON.stringify(grants);
}

export function is_readable_account_attribution(record: "a" | "r") {
  return `(${record}.kind='attribution' AND ${record}.source='user' AND EXISTS (
    SELECT 1 FROM account_bindings b JOIN json_each(?2) grant ON grant.key=b.account_id
    JOIN conversation_scopes s ON s.session_id=b.session_id AND s.id=${record}.scope_json->>'scope_ref'
    WHERE b.account_id=${record}.account_id AND b.session_id=${record}.session_id
      AND b.id=${record}.scope_json->>'binding_ref' AND b.binding_generation=${record}.scope_json->>'generation'
      AND json_type(${record}.scope_json,'$.generation')='integer'
      AND ${record}.created_at>=b.opened_at AND (b.closed_at IS NULL OR ${record}.created_at<=b.closed_at)
      AND (${record}.scope_json->>'read_grant_revision') IS grant.value))`;
}

const same_session_records = `LEFT JOIN context_records a ON a.id=e.attribution_record_id AND a.session_id=e.session_id
    AND (a.account_id IS NULL OR ${is_readable_account_attribution("a")})
  LEFT JOIN context_records c ON c.id=e.closure_record_id AND c.session_id=e.session_id AND c.account_id IS NULL`;

export const episode_history_query = {
  columns: `e.id episode_ref,e.pinned_version_id pinned_version_ref,e.status,e.started_at started_at_ms,
    e.finished_at finished_at_ms,a.id attribution_record_ref,c.id closure_record_ref`,
  scope: `FROM trading_episodes e ${same_session_records} WHERE e.session_id=?1`,
  key: "e.rowid",
  account_scoped: true,
  parse: (row: Row) => history_episode.parse(row),
} as const;

const fact_scope = `JOIN trading_sessions s ON s.id=?1 JOIN json_each(?2) permitted ON permitted.key=f.account_id`;
const fact_attribution = `LEFT JOIN context_records a ON a.id=f.attribution_record_id AND a.session_id=s.id
  AND a.account_id=f.account_id AND ${is_readable_account_attribution("a")}`;
function is_readable_session_fact(fact: "f" | "p", observation: "o" | "po") {
  const scope = `${observation}.scope_json`;
  const binding = `${scope}->>'binding_ref'`;
  const generation = `coalesce(${scope}->>'binding_generation',${scope}->>'generation')`;
  const matching_binding = `b.session_id=s.id AND b.account_id=${fact}.account_id
    AND coalesce(${binding},b.id)=b.id AND coalesce(${generation},b.binding_generation)=b.binding_generation`;
  return `${observation}.account_id=${fact}.account_id
    AND ((${scope}->>'read_grant_revision') IS NULL OR (${scope}->>'read_grant_revision') IS permitted.value)
    AND ((${fact}.origin_session_id=s.id AND (${observation}.session_id IS NULL OR ${observation}.session_id=s.id)
      AND ((${binding} IS NULL AND ${generation} IS NULL) OR EXISTS (SELECT 1 FROM account_bindings b WHERE ${matching_binding})))
    OR (${fact}.origin_session_id IS NULL AND ${observation}.session_id=s.id AND EXISTS (SELECT 1 FROM account_bindings b
      WHERE ${matching_binding} AND b.status='active' AND b.closed_at IS NULL AND ${observation}.observed_at>=b.opened_at)))`;
}
const session_fact = is_readable_session_fact("f", "o");
const attribution_fields = `f.revision,f.account_id account_ref,f.episode_id episode_ref,f.attribution_source,
  a.id attribution_ref,a.revision attribution_revision,
  CASE WHEN o.session_id=s.id AND o.kind='observation' THEN o.id END observation_ref,
  o.revision observation_revision,o.observed_at observed_at_ms`;

function get_source_version(record_ref: unknown, revision: unknown) {
  const source = source_version.safeParse({ record_ref, revision });
  return source.success ? source.data : null;
}

function project_attribution(row: Row) {
  return { ...row, source: get_source_version(row.observation_ref, row.observation_revision),
    attribution: get_source_version(row.attribution_ref, row.attribution_revision) ?? undefined };
}

export const order_history_query = {
  columns: `f.id order_ref,${attribution_fields},f.status,f.quantity,f.filled_quantity,f.recorded_at recorded_at_ms,
    coalesce(f.exchange_updated_at,CASE WHEN o.source IN ('simulator:history','simulator:order_event')
      AND CAST(o.content_json->>'$.order.order_id' AS TEXT)=f.exchange_order_id
      THEN o.content_json->>'$.order.accepted_at_ms' END) occurred_at_ms`,
  scope: `FROM orders f ${fact_scope} JOIN context_records o ON o.id=f.last_observation_id
    ${fact_attribution} WHERE ${session_fact}`,
  key: "f.rowid",
  account_scoped: true,
  parse(row: Row) {
    const occurred_at = history_order.shape.occurred_at_ms.safeParse(row.occurred_at_ms);
    return history_order.parse({ ...project_attribution(row), occurred_at_ms: occurred_at.success ? occurred_at.data : null });
  },
} as const;

const history_fill_fee = history_fill.pick({ fee: true, fee_asset: true }).required();

export const fill_history_query = {
  columns: `f.id fill_ref,${attribution_fields},p.id order_ref,f.price,f.quantity,f.executed_at executed_at_ms,f.fee,f.fee_asset,
    (f.attribution_source='submission' AND f.exchange_namespace='perp' AND o.kind='observation' AND o.source IN (
      'hyperliquid:mainnet:rest_fills','hyperliquid:mainnet:ws_fills','hyperliquid:testnet:rest_fills',
      'hyperliquid:replay:rest_fills','hyperliquid:replay:ws_fills')) verified_fee_source`,
  scope: `FROM fills f ${fact_scope} JOIN context_records o ON o.id=f.observation_id
    ${fact_attribution} LEFT JOIN orders p ON p.id=f.order_id AND p.account_id=f.account_id
      AND EXISTS (SELECT 1 FROM context_records po WHERE po.id=p.last_observation_id AND ${is_readable_session_fact("p", "po")})
    WHERE ${session_fact} AND NOT EXISTS (SELECT 1 FROM orders parent WHERE parent.id=f.order_id
      AND parent.origin_session_id IS NOT NULL AND parent.origin_session_id<>s.id)`,
  key: "f.rowid",
  account_scoped: true,
  parse(row: Row) {
    const { fee, fee_asset, verified_fee_source, ...fact } = row;
    const reported_fee = verified_fee_source === 1 ? history_fill_fee.safeParse({ fee, fee_asset }).data : undefined;
    return history_fill.parse({ ...project_attribution(fact), ...reported_fee });
  },
} as const;

export function build_episode_context(db: DatabaseSync, session: string, grants: string) {
  const { columns, scope, key, parse } = episode_history_query;
  const episodes = db.prepare(`SELECT ${columns},a.revision attribution_revision,c.revision closure_revision ${scope}
    ORDER BY e.status='ongoing' DESC,e.finished_at DESC,e.started_at DESC,${key} DESC LIMIT 6`).all(session, grants).map(row => {
    const episode = parse(row);
    return { ...episode, closure: get_source_version(episode.closure_record_ref, row.closure_revision),
      attribution: get_source_version(episode.attribution_record_ref, row.attribution_revision) };
  });
  const orders = list_recent_model_facts(db, order_history_query, session, grants);
  const fills = list_recent_model_facts(db, fill_history_query, session, grants);
  return { episodes, orders: orders.map(row => row.fact), fills: fills.map(row => row.fact),
    fact_snapshot_digests: { orders: orders.map(row => row.snapshot_digest), fills: fills.map(row => row.snapshot_digest) } };
}

type FactQuery<Result> = { columns: string; scope: string; key: string; parse: (row: Row) => Result };

export function select_model_facts(query: Pick<FactQuery<unknown>, "columns" | "scope">) {
  return `SELECT ${query.columns},o.id source_ref,permitted.value grant_revision,
    (SELECT json_array(b.id,b.binding_generation,b.status) FROM account_bindings b
      WHERE b.session_id=s.id AND b.account_id=f.account_id
        AND (o.scope_json->>'binding_ref' IS NULL OR b.id=o.scope_json->>'binding_ref')
        AND (coalesce(o.scope_json->>'binding_generation',o.scope_json->>'generation') IS NULL
          OR b.binding_generation=coalesce(o.scope_json->>'binding_generation',o.scope_json->>'generation'))
        AND (o.scope_json->>'binding_ref' IS NOT NULL
          OR coalesce(o.scope_json->>'binding_generation',o.scope_json->>'generation') IS NOT NULL
          OR (coalesce(o.observed_at,o.created_at)>=b.opened_at
            AND (b.closed_at IS NULL OR coalesce(o.observed_at,o.created_at)<=b.closed_at)))
      ORDER BY b.binding_generation DESC LIMIT 1) fact_binding
    ${query.scope} AND fact_binding IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM context_records n WHERE n.supersedes_id IN (o.id,a.id))`;
}

function project_model_fact<Result>(query: FactQuery<Result>, row: Row) {
  const fact = query.parse(row);
  // The digest pins even sources whose references are omitted from the model projection.
  const snapshot_digest = createHash("sha256").update(JSON.stringify([
    fact, row.grant_revision, row.fact_binding, row.source_ref, row.observation_revision,
  ])).digest("hex");
  return { fact, snapshot_digest };
}

function list_recent_model_facts<Result>(db: DatabaseSync, query: FactQuery<Result>, session: string, grants: string) {
  return db.prepare(`${select_model_facts(query)} ORDER BY ${query.key} DESC LIMIT 8`)
    .all(session, grants).map(row => project_model_fact(query, row));
}

const fact_snapshot_digest = z.string().regex(/^[0-9a-f]{64}$/);
const order_snapshots = z.array(history_order.pick({ order_ref: true }));
const fill_snapshots = z.array(history_fill.pick({ fill_ref: true }));
const fact_snapshot_digests = z.object({ orders: z.array(fact_snapshot_digest), fills: z.array(fact_snapshot_digest) });

export function are_model_facts_current(db: DatabaseSync, session: string, context: { orders?: unknown; fills?: unknown;
  fact_snapshot_digests?: unknown }) {
  const orders = order_snapshots.safeParse(context.orders ?? []);
  const fills = fill_snapshots.safeParse(context.fills ?? []);
  if (!orders.success || !fills.success) return false;
  if (!orders.data.length && !fills.data.length) return true;
  const digests = fact_snapshot_digests.safeParse(context.fact_snapshot_digests);
  if (!digests.success || digests.data.orders.length !== orders.data.length || digests.data.fills.length !== fills.data.length) return false;
  const { orders: order_digests, fills: fill_digests } = digests.data;
  const grants = get_episode_history_grants(db, session);
  function is_fact_current(query: FactQuery<unknown>, ref: string, digest: string | undefined) {
    const row = db.prepare(`${select_model_facts(query)} AND f.id=?3`).get(session, grants, ref);
    return !!row && project_model_fact(query, row).snapshot_digest === digest;
  }
  return orders.data.every((order, index) => is_fact_current(order_history_query, order.order_ref, order_digests[index]))
    && fills.data.every((fill, index) => is_fact_current(fill_history_query, fill.fill_ref, fill_digests[index]));
}

export const is_episode_evidence = `EXISTS (SELECT 1 FROM trading_episodes e WHERE e.session_id=r.session_id
  AND (e.attribution_record_id=r.id OR e.closure_record_id=r.id))`;
const episode_evidence_scope = z.object({ record_ref: z.uuid(), content_json: z.string(), episode_ref: z.uuid(),
  pinned_version_ref: z.uuid(), account_ref: z.string(), binding_ref: z.uuid(), generation: z.int().positive(),
  read_grant_revision: z.int().nonnegative().nullable(), finished_at_ms: z.int().nonnegative().nullable() });
const participation_content = history_episode_participation.omit({ kind: true, episode_ref: true });
const closure_content = history_episode_closure.omit({ kind: true, episode_ref: true, participation: true, partial: true }).extend({
  participation: z.array(source_version).min(1),
});

export function get_episode_evidence_content(db: DatabaseSync, session: string, grants: string, record_ref: string,
  source: z.output<typeof episode_evidence_source>, include_order_trace = false) {
  const get_evidence = db.prepare(`SELECT r.id record_ref,r.content_json,e.id episode_ref,e.pinned_version_id pinned_version_ref,
      b.account_id account_ref,b.id binding_ref,b.binding_generation generation,g.value read_grant_revision,e.finished_at finished_at_ms
    FROM context_records r
    JOIN trading_episodes e ON e.id=r.scope_json->>'episode_ref' AND e.session_id=r.session_id
    JOIN account_bindings b ON b.id=r.scope_json->>'binding_ref' AND b.session_id=r.session_id
      AND b.binding_generation=r.scope_json->>'generation' AND json_type(r.scope_json,'$.generation')='integer'
    JOIN json_each(:grants) g ON g.key=b.account_id
    WHERE r.session_id=:session AND r.id=:ref AND (:revision IS NULL OR r.revision=:revision)
      AND r.source=:source AND r.kind='attribution' AND r.account_id IS NULL AND b.status='active' AND b.closed_at IS NULL
      AND r.observed_at>=b.opened_at AND (r.scope_json->>'read_grant_revision') IS g.value
      AND NOT EXISTS (SELECT 1 FROM context_records n WHERE n.supersedes_id=r.id)
      AND (r.source='episode:participation' OR (e.status='ended' AND e.closure_record_id=r.id))`);
  const binding = episode_evidence_scope.safeParse(get_evidence.get({ session, grants, ref: record_ref, source, revision: null }));
  if (!binding.success) return null;
  const { episode_ref, pinned_version_ref, content_json, finished_at_ms, binding_ref, account_ref, generation,
    read_grant_revision } = binding.data;
  const source_is_readable = db.prepare(`SELECT 1 FROM context_records r
    JOIN context_links l ON l.target_record_id=r.id AND l.source_record_id=:evidence AND l.relation='derived_from'
    WHERE r.id=:record_ref AND r.revision=:revision AND r.session_id=:session AND r.account_id=:account_ref
      AND r.kind IN ('observation','calculation') AND r.scope_json->>'binding_ref'=:binding_ref
      AND coalesce(r.scope_json->>'generation',r.scope_json->>'binding_generation')=:generation
      AND (r.scope_json->>'read_grant_revision') IS :read_grant_revision
      AND NOT EXISTS (SELECT 1 FROM context_records n WHERE n.supersedes_id=r.id)`);
  const sources_are_readable = (evidence: string, sources: z.output<typeof source_version>[]) =>
    sources.every(ref => !!source_is_readable.get({ ...ref, session, evidence, account_ref, binding_ref, generation, read_grant_revision }));

  const get_participation = db.prepare(`SELECT 1 FROM fills f
    JOIN orders p ON p.id=f.order_id AND p.account_id=f.account_id AND p.exchange_namespace=f.exchange_namespace
    JOIN order_attempts t ON t.id=p.attempt_id AND t.session_id=:session AND t.binding_id=:binding_ref AND t.account_id=f.account_id
    JOIN trading_sessions s ON s.id=:session JOIN json_each(:grants) permitted ON permitted.key=f.account_id
    JOIN context_records o ON o.id=f.observation_id JOIN context_records po ON po.id=p.last_observation_id
    JOIN context_records a ON a.id=p.attribution_record_id AND a.kind='attribution' AND a.source='episode:participation'
      AND a.session_id=s.id AND a.account_id IS NULL AND a.scope_json->>'episode_ref'=:episode_ref
      AND a.scope_json->>'binding_ref'=:binding_ref AND a.scope_json->>'generation'=:generation
      AND (a.scope_json->>'read_grant_revision') IS permitted.value
    WHERE f.id=:fill_ref AND f.revision=:fill_revision AND f.executed_at=:executed_at_ms AND f.attribution_record_id=:evidence
      AND p.id=:order_ref AND p.revision>=:order_revision AND f.account_id=:account_ref
      AND f.episode_id=:episode_ref AND p.episode_id=f.episode_id AND f.origin_session_id=s.id AND p.origin_session_id=s.id
      AND f.attribution_source='submission' AND p.attribution_source='submission'
      AND ${is_readable_session_fact("f", "o")} AND ${is_readable_session_fact("p", "po")}
      AND NOT EXISTS (SELECT 1 FROM context_records n WHERE n.supersedes_id=a.id)`);
  function project_participation(evidence: string, json: string) {
    const parsed = participation_content.safeParse(JSON.parse(json));
    if (!parsed.success) return null;
    const { basis, sources, pinned_version_ref: version, ...fact } = parsed.data;
    if (version !== pinned_version_ref || !sources.some(ref => ref.record_ref === basis.record_ref && ref.revision === basis.revision)
      || !get_participation.get({ ...fact, session, grants, evidence, episode_ref, account_ref, binding_ref, generation })
      || !sources_are_readable(evidence, sources)) return null;
    return { kind: "participation" as const, episode_ref, ...parsed.data };
  }

  if (source === "episode:participation") {
    const participation = project_participation(record_ref, content_json);
    const approved_order = participation && include_order_trace ? get_episode_order_trace(db, record_ref) : undefined;
    return approved_order ? { ...participation, approved_order } : participation;
  }
  const parsed = closure_content.safeParse(JSON.parse(content_json));
  if (!parsed.success) return null;
  const closure = parsed.data;
  if (closure.pinned_version_ref !== pinned_version_ref || closure.finished_at_ms !== finished_at_ms
    || !sources_are_readable(record_ref, closure.sources)) return null;
  for (const ref of closure.participation) {
    const row = get_evidence.get({ session, grants, ref: ref.record_ref, revision: ref.revision, source: "episode:participation" });
    if (row?.episode_ref !== episode_ref || row.binding_ref !== binding_ref || typeof row.content_json !== "string"
      || !project_participation(ref.record_ref, row.content_json)) return null;
  }
  return { kind: "closure" as const, ...closure, episode_ref, participation: closure.participation.slice(0, max_episode_participation_refs),
    ...(closure.participation.length > max_episode_participation_refs && { partial: true as const }) };
}

export const is_session_recap = `(r.kind='recap' AND json_type(r.content_json,'$.episode_refs')='array'
  AND json_array_length(r.content_json,'$.episode_refs')>0
  AND NOT EXISTS (SELECT 1 FROM json_each(r.content_json,'$.episode_refs') ref
    WHERE NOT EXISTS (SELECT 1 FROM trading_episodes e WHERE e.id=ref.value AND e.session_id=r.session_id AND e.status='ended')))`;

const recap_target = z.discriminatedUnion("kind", [z.object({ kind: z.literal("create") }),
  z.object({ kind: z.literal("revise"), record_ref: z.uuid(), expected_revision: z.int().positive() })]);
const recap_product = z.object({ kind: z.literal("recap"), episode_refs: z.array(z.uuid()).min(1),
  sources: z.array(z.object(source_version.shape)), target: recap_target, content: z.string() });

function get_recap_product(db: DatabaseSync, session: string, record_ref: string, json: string) {
  const row = db.prepare(`SELECT r.source,e.id episode_ref,j.payload_json
    FROM context_records r JOIN conversation_scopes c ON c.session_id=r.session_id AND c.kind='session'
    LEFT JOIN trading_episodes e ON e.id=r.scope_json->>'episode_ref' AND e.session_id=r.session_id AND e.status='ended'
      AND e.pinned_version_id=r.scope_json->>'system_version_ref'
    LEFT JOIN jobs j ON j.scope_id=c.id AND j.kind='recap' AND j.dedupe_key='recap:'||e.id AND j.status='succeeded'
    WHERE r.session_id=? AND r.id=? AND r.kind='recap' AND r.account_id IS NULL`).get(session, record_ref);
  if (!row) return null;
  const value = JSON.parse(json);
  if (row.source !== "recap") {
    // Older Session records may have a revision target and no background Job.
    const legacy = recap_product.safeParse(value);
    return !row.payload_json && legacy.success ? { product: legacy.data } : null;
  }
  if (typeof row.payload_json !== "string") return null;
  const job = stored_recap_authorization.safeParse(JSON.parse(row.payload_json));
  const product = generated_recap.safeParse(value);
  if (!job.success || !product.success) return null;
  const { authorized } = job.data;
  if (authorized.episode_refs[0] !== row.episode_ref || product.data.episode_refs[0] !== row.episode_ref) return null;
  const versions = new Map(authorized.sources.map(source => [source.record_ref, source.revision]));
  if (product.data.sources.length !== versions.size || product.data.sources.some(s => versions.get(s.record_ref) !== s.revision)) return null;
  const links = db.prepare(`SELECT target_record_id,target_episode_id FROM context_links
    WHERE source_record_id=? AND relation='derived_from'`).all(record_ref);
  const linked = new Set(links.map(link => link.target_record_id));
  if (!links.some(link => link.target_episode_id === row.episode_ref) || !authorized.sources.every(s => linked.has(s.record_ref))) return null;
  return { product: product.data, format: job.data.format };
}

const recap_source = z.object({ session_id: z.uuid().nullable(), account_id: z.string().nullable(),
  binding_ref: z.uuid().nullable(), generation: z.int().positive().nullable(), binding_generation: z.int().positive().nullable(),
  read_grant_revision: z.int().nonnegative().nullable(), dependencies: z.string().nullable(),
  episode_ref: z.uuid().nullable(), native_participation: z.literal([0, 1]),
  trade: z.literal([0, 1]), superseded: z.literal([0, 1]), matching_scope: z.literal([0, 1]) });

function get_readable_recap_basis(db: DatabaseSync, session: string, record_ref: string, grants: string,
  { episode_refs, sources }: z.output<typeof recap_product>, include_fees = false): { fills: RecapFill[] | undefined } | null {
  if (db.prepare("SELECT 1 FROM context_records WHERE supersedes_id=?").get(record_ref) || !sources.length) return null;
  const binding = db.prepare(`SELECT b.id,b.account_id,b.binding_generation,g.value grant_revision
    FROM account_bindings b JOIN json_each(?) g ON g.key=b.account_id
    WHERE b.session_id=? AND b.status='active' AND b.closed_at IS NULL`).get(grants, session);
  const lookup = db.prepare(`SELECT r.session_id,r.account_id,r.scope_json->>'binding_ref' binding_ref,
      r.scope_json->>'generation' generation,r.scope_json->>'binding_generation' binding_generation,
      r.scope_json->>'read_grant_revision' read_grant_revision,r.content_json->'sources' dependencies,
      (json_type(r.content_json,'$.quantity') IS NOT NULL OR json_type(r.content_json,'$.price') IS NOT NULL
        OR json_type(r.content_json,'$.fill_ref') IS NOT NULL OR json_type(r.content_json,'$.order_ref') IS NOT NULL) trade,
      EXISTS (SELECT 1 FROM context_records successor WHERE successor.supersedes_id=r.id) superseded,
      r.scope_json->>'episode_ref' episode_ref,
      (r.source='episode:participation' AND r.content_json->>'fill_ref' IS NOT NULL) native_participation,
      (r.scope_json->>'scope_ref' IS NULL OR EXISTS (SELECT 1 FROM conversation_scopes c WHERE c.kind='session'
          AND c.id=r.scope_json->>'scope_ref' AND c.session_id=r.session_id)) matching_scope
    FROM context_records r WHERE r.id=? AND r.revision=?`);
  const anchors = db.prepare(`SELECT e.id episode_ref,r.id record_ref,r.revision FROM trading_episodes e
    JOIN context_records r ON r.id IN (e.attribution_record_id,e.closure_record_id)
    WHERE e.session_id=? AND e.status='ended' AND e.id IN (SELECT value FROM json_each(?))`)
    .all(session, JSON.stringify(episode_refs)).map(row => source_version.extend({ episode_ref: z.uuid() }).parse(row));
  const pending = [...sources, ...anchors];
  const seen = new Map<string, number>();
  let fills: RecapFill[] | undefined;
  let account_scoped = false;
  let grant_attested = false;
  for (const { record_ref, revision } of pending) {
    const prior = seen.get(record_ref);
    if (prior !== undefined) {
      if (prior !== revision) return null;
      continue;
    }
    const found = recap_source.safeParse(lookup.get(record_ref, revision));
    if (!found.success) return null;
    seen.set(record_ref, revision);
    const source = found.data;
    if (source.superseded || !source.matching_scope
      || (source.session_id !== session && (source.session_id !== null || source.account_id === null))) return null;
    if (source.native_participation) {
      const episode_ref = source.episode_ref;
      if (!episode_ref || episode_refs.length !== 1 || episode_refs[0] !== episode_ref) return null;
      if (!fills) {
        const evidence = get_current_recap_evidence(db, { session_ref: session, episode_ref, sources, include_fees });
        if (!evidence) return null;
        fills = evidence.trades;
      }
    }
    const { binding_ref, generation, binding_generation, read_grant_revision } = source;
    if (source.account_id !== null || binding_ref !== null || generation !== null || binding_generation !== null
      || read_grant_revision !== null || source.trade) {
      account_scoped = true;
      if (!binding || (source.account_id !== null && source.account_id !== binding.account_id)
        || (binding_ref !== null && binding_ref !== binding.id)
        || (generation !== null && generation !== binding.binding_generation)
        || (binding_generation !== null && binding_generation !== binding.binding_generation)
        || (read_grant_revision !== null && read_grant_revision !== binding.grant_revision)) return null;
      if (source.trade && (binding_ref === null || (generation ?? binding_generation) === null)) return null;
      grant_attested ||= read_grant_revision !== null;
    }
    if (source.dependencies !== null) {
      const dependencies = z.array(source_version).safeParse(JSON.parse(source.dependencies));
      if (!dependencies.success) return null;
      for (const dependency of dependencies.data) pending.push(dependency);
    }
  }
  if (!account_scoped) return { fills: undefined };
  // Bind the account-scoped sources to the Episode itself. A source without a binding cannot establish its generation.
  if (!binding || (binding.grant_revision !== null && !grant_attested)) return null;
  const bound_episodes = new Set(anchors.filter(anchor => {
    const source = lookup.get(anchor.record_ref, anchor.revision);
    return source?.binding_ref === binding.id && (source?.generation ?? source?.binding_generation) === binding.binding_generation;
  }).map(anchor => anchor.episode_ref));
  return episode_refs.every(ref => bound_episodes.has(ref)) ? { fills } : null;
}

export function has_readable_recap_body(db: DatabaseSync, session: string, grants: string, record_ref: string, json: string) {
  const recap = get_recap_product(db, session, record_ref, json);
  return recap !== null && get_readable_recap_basis(db, session, record_ref, grants, recap.product) !== null;
}

export function get_recap_content(db: DatabaseSync, session: string, grants: string | undefined, record_ref: string, json: string,
  model = false, include_fees = false) {
  const recap = get_recap_product(db, session, record_ref, json);
  if (!recap) return null;
  const { format, product } = recap;
  const { content, episode_refs, target, sources } = product;
  if (target.kind === "revise" && !db.prepare(`SELECT 1 FROM context_records
    WHERE session_id=? AND account_id IS NULL AND id=? AND revision=?`).get(session, target.record_ref, target.expected_revision)) return null;
  const account_grants = grants ?? get_episode_history_grants(db, session);
  const readable = db.prepare(`SELECT 1 FROM context_records r WHERE r.session_id=?1 AND r.id=?3 AND r.revision=?4
    AND (r.account_id IS NULL OR ${is_readable_account_attribution("r")})
    AND NOT EXISTS (SELECT 1 FROM context_records successor WHERE successor.supersedes_id=r.id)`);
  const visible = sources.filter(source => readable.get(session, account_grants, source.record_ref, source.revision));
  const basis = get_readable_recap_basis(db, session, record_ref, account_grants, product, include_fees);
  const body = basis ? content : "交易轮次已结束。当前只能查看回顾摘要和可读的依据。余单和观察安排独立跟进。";
  if (!model) return { ...product, sources: visible, content: body, ...(include_fees && basis?.fills && { fills: basis.fills }) };
  // The brief model excerpt keeps execution facts within its existing budget. Direct reads retain sections in full.
  const execution = "\n执行事实\n";
  const start = format === "episode_review" ? body.indexOf(execution) : -1;
  const preview = start === -1 ? body : body.slice(0, body.indexOf("\n")) + body.slice(start);
  const text = preview.slice(0, 384).toWellFormed();
  return { ...product, episode_refs: episode_refs.slice(0, 3), sources: visible.slice(0, 4), content: text,
    ...(text !== body || episode_refs.length > 3 || visible.length > 4 ? { partial: true } : {}) };
}

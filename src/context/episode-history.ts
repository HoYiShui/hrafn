import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { z } from "zod";
import { read_account_identity } from "../contracts/account-read.js";
import { source_version } from "../contracts/facts.js";
import { history_episode, history_fill, history_order } from "../contracts/session-history.js";
import { get_read_grant_revision } from "../trading/account-read.js";
import { has_demo_account } from "../trading/bindings.js";

type Row = Record<string, SQLOutputValue>;

const read_account = z.object({ account_ref: z.string(), exchange: read_account_identity.shape.exchange, credential_config_ref: z.string(),
  capabilities_json: z.string(), read_authorization_json: z.string() });

export function get_episode_history_grants(db: DatabaseSync, session: string) {
  const accounts = db.prepare(`SELECT a.id account_ref,a.exchange,a.credential_config_ref,a.capabilities_json,a.read_authorization_json
    FROM accounts a WHERE a.id IN (SELECT account_id FROM account_bindings WHERE session_id=?)`).all(session);
  const grants: Record<string, number | null> = {};
  for (const row of accounts) {
    const account = read_account.parse(row);
    const revision = get_read_grant_revision(account);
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

export const fill_history_query = {
  columns: `f.id fill_ref,${attribution_fields},p.id order_ref,f.price,f.quantity,f.executed_at executed_at_ms`,
  scope: `FROM fills f ${fact_scope} JOIN context_records o ON o.id=f.observation_id
    ${fact_attribution} LEFT JOIN orders p ON p.id=f.order_id AND p.account_id=f.account_id
      AND EXISTS (SELECT 1 FROM context_records po WHERE po.id=p.last_observation_id AND ${is_readable_session_fact("p", "po")})
    WHERE ${session_fact} AND NOT EXISTS (SELECT 1 FROM orders parent WHERE parent.id=f.order_id
      AND parent.origin_session_id IS NOT NULL AND parent.origin_session_id<>s.id)`,
  key: "f.rowid",
  account_scoped: true,
  parse: (row: Row) => history_fill.parse(project_attribution(row)),
} as const;

export function build_episode_context(db: DatabaseSync, session: string, grants: string) {
  const { columns, scope, key, parse } = episode_history_query;
  const episodes = db.prepare(`SELECT ${columns},a.revision attribution_revision,c.revision closure_revision ${scope}
    ORDER BY e.status='ongoing' DESC,e.finished_at DESC,e.started_at DESC,${key} DESC LIMIT 6`).all(session, grants).map(row => {
    const episode = parse(row);
    return { ...episode, closure: get_source_version(episode.closure_record_ref, row.closure_revision),
      attribution: get_source_version(episode.attribution_record_ref, row.attribution_revision) };
  });
  const orders = list_recent_facts(db, order_history_query, session, grants);
  const fills = list_recent_facts(db, fill_history_query, session, grants);
  return { episodes, orders, fills };
}

function list_recent_facts<Result>(db: DatabaseSync, query: { columns: string; scope: string; key: string; parse: (row: Row) => Result },
  session: string, grants: string) {
  return db.prepare(`SELECT ${query.columns} ${query.scope} ORDER BY ${query.key} DESC LIMIT 8`)
    .all(session, grants).map(query.parse);
}

export const is_episode_evidence = `EXISTS (SELECT 1 FROM trading_episodes e WHERE e.session_id=r.session_id
  AND (e.attribution_record_id=r.id OR e.closure_record_id=r.id))`;
export const is_session_recap = `(r.kind='recap' AND json_type(r.content_json,'$.episode_refs')='array'
  AND json_array_length(r.content_json,'$.episode_refs')>0
  AND NOT EXISTS (SELECT 1 FROM json_each(r.content_json,'$.episode_refs') ref
    WHERE NOT EXISTS (SELECT 1 FROM trading_episodes e WHERE e.id=ref.value AND e.session_id=r.session_id AND e.status='ended')))`;

const recap_target = z.discriminatedUnion("kind", [z.object({ kind: z.literal("create") }),
  z.object({ kind: z.literal("revise"), record_ref: z.uuid(), expected_revision: z.int().positive() })]);
const recap_product = z.object({ kind: z.literal("recap"), episode_refs: z.array(z.uuid()).min(1),
  sources: z.array(z.object(source_version.shape)), target: recap_target, content: z.string() });

export function get_recap_content(db: DatabaseSync, session: string, grants: string, json: string, model = false) {
  const parsed = recap_product.safeParse(JSON.parse(json));
  if (!parsed.success) return null;
  const { content, episode_refs, target, sources } = parsed.data;
  if (target.kind === "revise" && !db.prepare(`SELECT 1 FROM context_records
    WHERE session_id=? AND account_id IS NULL AND id=? AND revision=?`).get(session, target.record_ref, target.expected_revision)) return null;
  const readable = db.prepare(`SELECT 1 FROM context_records r WHERE r.session_id=?1 AND r.id=?3 AND r.revision=?4
    AND (r.account_id IS NULL OR ${is_readable_account_attribution("r")})`);
  const visible = sources.filter(source => readable.get(session, grants, source.record_ref, source.revision));
  if (!model) return { ...parsed.data, sources: visible };
  const text = content.slice(0, 384).toWellFormed();
  return { ...parsed.data, episode_refs: episode_refs.slice(0, 3), sources: visible.slice(0, 4), content: text,
    ...(text !== content || episode_refs.length > 3 || visible.length > 4 ? { partial: true } : {}) };
}

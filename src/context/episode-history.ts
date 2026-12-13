import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { z } from "zod";
import { read_account_identity } from "../contracts/account-read.js";
import { history_episode, history_fill, history_order } from "../contracts/session-history.js";
import { get_read_grant_revision } from "../trading/account-read.js";
import { has_demo_account } from "../trading/bindings.js";

type Row = Record<string, SQLOutputValue>;

const read_account = z.object({ account_ref: z.string(), exchange: read_account_identity.shape.exchange, credential_config_ref: z.string(),
  capabilities_json: z.string(), read_authorization_json: z.string() });

export function list_episode_history_accounts(db: DatabaseSync, session: string) {
  return db.prepare(`SELECT a.id account_ref,a.exchange,a.credential_config_ref,a.capabilities_json,a.read_authorization_json
    FROM accounts a WHERE a.id IN (SELECT account_id FROM account_bindings WHERE session_id=?)`).all(session)
    .map(row => read_account.parse(row))
    .filter(account => has_demo_account(db, account.account_ref) || get_read_grant_revision(account) !== undefined)
    .map(account => account.account_ref);
}

const same_session_records = `JOIN context_records a ON a.id=e.attribution_record_id AND a.session_id=e.session_id AND a.account_id IS NULL
  LEFT JOIN context_records c ON c.id=e.closure_record_id AND c.session_id=e.session_id AND c.account_id IS NULL`;

export const episode_history_query = {
  columns: `e.id episode_ref,e.pinned_version_id pinned_version_ref,e.status,e.started_at started_at_ms,
    e.finished_at finished_at_ms,a.id attribution_record_ref,c.id closure_record_ref`,
  scope: `FROM trading_episodes e ${same_session_records} WHERE e.session_id=? AND (e.closure_record_id IS NULL OR c.id IS NOT NULL)`,
  key: "e.rowid",
  parse: (row: Row) => history_episode.parse(row),
};

const fact_scope = `JOIN trading_sessions s ON s.id=? JOIN json_each(?) permitted ON permitted.value=f.account_id`;
const session_fact = `o.account_id=f.account_id AND (
  (f.origin_session_id=s.id AND (o.session_id IS NULL OR o.session_id=s.id)) OR
  (f.origin_session_id IS NULL AND o.session_id=s.id AND EXISTS (SELECT 1 FROM account_bindings b
    WHERE b.session_id=s.id AND b.account_id=f.account_id AND b.status='active' AND b.closed_at IS NULL
      AND o.observed_at>=b.opened_at
      AND COALESCE(o.scope_json->>'binding_ref',b.id)=b.id
      AND COALESCE(o.scope_json->>'binding_generation',o.scope_json->>'generation',b.binding_generation)=b.binding_generation)))`;
const attribution_fields = `f.revision,f.account_id account_ref,f.episode_id episode_ref,f.attribution_source,
  CASE WHEN o.session_id=s.id AND o.kind='observation' THEN o.id END observation_ref,
  o.revision observation_revision,o.observed_at observed_at_ms`;

function get_fact_source(row: Row) {
  const parsed = history_order.shape.source.safeParse({ record_ref: row.observation_ref, revision: row.observation_revision });
  return parsed.success ? parsed.data : null;
}

export const order_history_query = {
  columns: `f.id order_ref,${attribution_fields},f.status,f.quantity,f.filled_quantity,f.recorded_at recorded_at_ms`,
  scope: `FROM orders f ${fact_scope} JOIN context_records o ON o.id=f.last_observation_id WHERE ${session_fact}`,
  key: "f.rowid",
  account_scoped: true,
  parse: (row: Row) => history_order.parse({ ...row, source: get_fact_source(row) }),
} as const;

export const fill_history_query = {
  columns: `f.id fill_ref,${attribution_fields},p.id order_ref,f.price,f.quantity,f.executed_at executed_at_ms`,
  scope: `FROM fills f ${fact_scope} JOIN context_records o ON o.id=f.observation_id
    LEFT JOIN orders p ON p.id=f.order_id AND p.origin_session_id=s.id
    WHERE ${session_fact} AND NOT EXISTS (SELECT 1 FROM orders parent WHERE parent.id=f.order_id
      AND parent.origin_session_id IS NOT NULL AND parent.origin_session_id<>s.id)`,
  key: "f.rowid",
  account_scoped: true,
  parse: (row: Row) => history_fill.parse({ ...row, source: get_fact_source(row) }),
} as const;

export function build_episode_context(db: DatabaseSync, session: string) {
  const accounts = JSON.stringify(list_episode_history_accounts(db, session));
  const { columns, scope, key, parse } = episode_history_query;
  const episodes = db.prepare(`SELECT ${columns},c.revision closure_revision ${scope}
    ORDER BY e.status='ongoing' DESC,e.started_at DESC,${key} DESC LIMIT 6`).all(session).map(row => {
    const episode = parse(row);
    const closure = episode.closure_record_ref === null ? null
      : { record_ref: episode.closure_record_ref, revision: z.int().positive().parse(row.closure_revision) };
    return { ...episode, closure };
  });
  const orders = list_recent_facts(db, order_history_query, session, accounts);
  const fills = list_recent_facts(db, fill_history_query, session, accounts);
  return { episodes, orders, fills };
}

function list_recent_facts<Result>(db: DatabaseSync, query: { columns: string; scope: string; key: string; parse: (row: Row) => Result },
  session: string, accounts: string) {
  return db.prepare(`SELECT ${query.columns} ${query.scope} ORDER BY ${query.key} DESC LIMIT 8`)
    .all(session, accounts).map(query.parse);
}

export const is_episode_evidence = `EXISTS (SELECT 1 FROM trading_episodes e WHERE e.session_id=r.session_id
  AND (e.attribution_record_id=r.id OR e.closure_record_id=r.id))`;
export const is_session_recap = `(r.kind='recap' AND json_type(r.content_json,'$.episode_refs')='array'
  AND json_array_length(r.content_json,'$.episode_refs')>0
  AND NOT EXISTS (SELECT 1 FROM json_each(r.content_json,'$.episode_refs') ref
    WHERE NOT EXISTS (SELECT 1 FROM trading_episodes e WHERE e.id=ref.value AND e.session_id=r.session_id AND e.status='ended')))`;

const source_ref = z.object({ record_ref: z.uuid(), revision: z.int().positive() });
const recap_target = z.discriminatedUnion("kind", [z.object({ kind: z.literal("create") }),
  z.object({ kind: z.literal("revise"), record_ref: z.uuid(), expected_revision: z.int().positive() })]);
const recap_product = z.object({ kind: z.literal("recap"), episode_refs: z.array(z.uuid()).min(1),
  sources: z.array(source_ref), target: recap_target, content: z.string() });

export function get_recap_content(db: DatabaseSync, session: string, json: string, model = false) {
  const parsed = recap_product.safeParse(JSON.parse(json));
  if (!parsed.success) return null;
  const { content, episode_refs, target, sources } = parsed.data;
  const readable = db.prepare("SELECT 1 FROM context_records WHERE session_id=? AND account_id IS NULL AND id=? AND revision=?");
  if (target.kind === "revise" && !readable.get(session, target.record_ref, target.expected_revision)) return null;
  const visible = sources.filter(source => readable.get(session, source.record_ref, source.revision));
  if (!model) return { ...parsed.data, sources: visible };
  const text = content.slice(0, 384).toWellFormed();
  return { ...parsed.data, episode_refs: episode_refs.slice(0, 3), sources: visible.slice(0, 4), content: text,
    ...(text !== content || episode_refs.length > 3 || visible.length > 4 ? { partial: true } : {}) };
}

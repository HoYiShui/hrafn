import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { watch_registration_receipt } from "../contracts/conversation.js";
import { source_version } from "../contracts/facts.js";
import { session_history_snapshot, type SessionHistoryQuery } from "../contracts/session-search.js";
import { applicable } from "../watch/lifecycle.js";
import { episode_history_query, get_episode_history_grants } from "./episode-history.js";

const default_limit = 6;
const excerpt_length = 360;
const query_scope = z.object({ input_ref: z.uuid(), scope_ref: z.uuid(), session_ref: z.uuid(), seq: z.int(),
  received_at_ms: z.int(), kind: z.string(), source: z.string(), principal_json: z.string().nullable(), route_json: z.string() });
type QueryScope = z.infer<typeof query_scope>;
export type WatchCancellationBatch = { input_ref: string; model_call_ref: string };
type ReadRecord = (db: DatabaseSync, session: string, source: z.output<typeof source_version>, active: string) =>
  { kind?: unknown; content_json?: unknown; successor_ref?: unknown } | undefined;

function get_query_scope(db: DatabaseSync, session: string, active: string) {
  const row = db.prepare(`SELECT a.id input_ref,c.id scope_ref,s.id session_ref,a.seq,a.received_at received_at_ms,
    a.kind,a.source,a.principal_json,s.route_json FROM inbox_events a
    JOIN conversation_scopes c ON c.id=a.scope_id AND c.kind='session'
    JOIN trading_sessions s ON s.id=c.session_id AND s.status='active'
    JOIN trading_systems t ON t.id=s.system_id AND t.status<>'archived' WHERE s.id=? AND a.id=?`).get(session, active);
  return row && query_scope.parse(row);
}

function get_history_access_digest(db: DatabaseSync, scope: QueryScope, grants: string) {
  const binding = db.prepare(`SELECT id,account_id,binding_generation,status FROM account_bindings
    WHERE session_id=? AND closed_at IS NULL`).get(scope.session_ref);
  return createHash("sha256").update(JSON.stringify([scope, binding, grants])).digest("hex");
}

const same_discussion = `e.seq<a.seq AND e.kind='user_message' AND e.source=a.source AND e.principal_json=a.principal_json
  AND (e.source='http' OR e.payload_json->>'$.target' IS a.payload_json->>'$.target')
  AND e.semantic_status IN ('processed','resolved','needs_clarification')`;
const searchable_text = `CASE r.kind
  WHEN 'evidence' THEN r.content_json->>'$.content.claim'
  WHEN 'correction' THEN r.content_json->>'$.content.claim'
  WHEN 'receipt' THEN (r.content_json->>'$.text') || coalesce(char(10) || (
    SELECT group_concat(value,char(10)) FROM json_each(r.content_json,'$.branches') WHERE type='text'), '')
  ELSE r.content_json->>'$.content' END`;
const search_candidate = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("discussion"), text: z.string(), input_ref: z.uuid(), seq: z.int(), at_ms: z.int() }),
  z.object({ kind: z.literal("record"), record_ref: z.uuid(), revision: z.int().positive(), text: z.string(),
    record_kind: z.enum(["evidence", "correction", "receipt", "memory", "recap"]), input_ref: z.uuid().nullable(),
    seq: z.int().nullable(), at_ms: z.int() }),
]);

function fold_ascii(text: string) {
  return text.replace(/[A-Z]/gu, letter => letter.toLowerCase());
}

function get_excerpt(text: string, query: string) {
  const match = fold_ascii(text).indexOf(fold_ascii(query));
  if (match < 0) return;
  const start = Math.max(0, match - 64);
  const end = Math.min(text.length, start + excerpt_length);
  return { excerpt: text.slice(start, end).toWellFormed(), partial: start > 0 || end < text.length };
}

function search_context(db: DatabaseSync, scope: QueryScope, { query, limit = default_limit }: Extract<SessionHistoryQuery,
  { tool_name: "search_context" }>["args"], read_record: ReadRecord) {
  const candidates = db.prepare(`WITH active AS (SELECT * FROM inbox_events WHERE id=:active), candidates AS (
    SELECT 'discussion' kind,e.id input_ref,e.seq,e.received_at at_ms,e.payload_json->>'$.text' text,
      NULL record_ref,NULL revision,NULL record_kind FROM active a JOIN inbox_events e ON e.scope_id=a.scope_id
    WHERE ${same_discussion} AND a.kind='user_message' AND e.processing_json->>'$.kind'='session'
    UNION ALL
    SELECT 'record',e.id,e.seq,r.created_at,${searchable_text},r.id,r.revision,r.kind
    FROM active a JOIN context_records r ON r.session_id=:session AND r.account_id IS NULL
    LEFT JOIN inbox_events e ON e.scope_id=a.scope_id AND e.id=r.content_json->>'$.input_ref'
    WHERE (r.kind IN ('evidence','correction','memory','recap') OR (r.kind='receipt' AND r.source='discussion'))
      AND NOT EXISTS (SELECT 1 FROM context_records n WHERE n.supersedes_id=r.id)
      AND (r.content_json->>'$.input_ref' IS NULL OR (a.kind='user_message' AND ${same_discussion}))
  ) SELECT * FROM candidates WHERE typeof(text)='text' AND instr(lower(text),lower(:query))>0
    ORDER BY at_ms DESC,coalesce(record_ref,input_ref) DESC`);
  const matches = [];
  for (const row of candidates.iterate({ active: scope.input_ref, session: scope.session_ref, query })) {
    const candidate = search_candidate.parse(row);
    if (candidate.kind === "discussion") {
      const excerpt = get_excerpt(candidate.text, query);
      if (!excerpt) continue;
      const { input_ref, seq, at_ms } = candidate;
      matches.push({ kind: candidate.kind, input_ref, seq, received_at_ms: at_ms, ...excerpt });
    } else {
      const { record_ref, revision, record_kind, input_ref, seq, at_ms } = candidate;
      const source = source_version.parse({ record_ref, revision });
      const record = read_record(db, scope.session_ref, source, scope.input_ref);
      if (!record || record.successor_ref || typeof record.content_json !== "string" || record.content_json === "null") continue;
      const recap = z.object({ content: z.string() }).safeParse(JSON.parse(record.content_json));
      const text = record_kind === "recap" ? (recap.success ? recap.data.content : "") : candidate.text;
      const excerpt = get_excerpt(text, query);
      if (!excerpt) continue;
      matches.push({ kind: candidate.kind, record_kind, source, created_at_ms: at_ms,
        discussion: input_ref === null ? null : { input_ref, seq }, ...excerpt });
    }
    if (matches.length > limit) break;
  }
  return { matches: matches.slice(0, limit), truncated: matches.length > limit };
}

const episode_version = z.object({ version_revision: z.int().positive() });
const episode_columns = `${episode_history_query.columns},
  (SELECT revision FROM system_versions WHERE id=e.pinned_version_id AND system_id=e.system_id) version_revision`;

function project_episode(row: Parameters<typeof episode_history_query.parse>[0]) {
  const { episode_ref, pinned_version_ref, status, started_at_ms, finished_at_ms } = episode_history_query.parse(row);
  const { version_revision } = episode_version.parse(row);
  return { episode_ref, pinned_version_ref, version_revision, status, started_at_ms, finished_at_ms };
}

function list_episodes(db: DatabaseSync, session: string, grants: string, { limit = default_limit, offset = 0, status }:
  Extract<SessionHistoryQuery, { tool_name: "list_episodes" }>["args"]) {
  const rows = db.prepare(`SELECT ${episode_columns} ${episode_history_query.scope} AND (?3 IS NULL OR e.status=?3)
    ORDER BY e.started_at DESC,e.id DESC LIMIT ?4 OFFSET ?5`).all(session, grants, status ?? null, limit + 1, offset);
  return { episodes: rows.slice(0, limit).map(project_episode), truncated: rows.length > limit };
}

function get_episode(db: DatabaseSync, { session_ref, input_ref }: QueryScope, grants: string, episode_ref: string, read_record: ReadRecord) {
  const row = db.prepare(`SELECT ${episode_columns},a.revision attribution_revision,c.revision closure_revision
    ${episode_history_query.scope} AND e.id=?3`).get(session_ref, grants, episode_ref);
  if (!row) return { episode: null };
  function get_evidence(record_ref: unknown, revision: unknown) {
    const source = source_version.safeParse({ record_ref, revision });
    if (!source.success) return null;
    const record = read_record(db, session_ref, source.data, input_ref);
    if (!record || record.successor_ref || typeof record.content_json !== "string"
      || (record.kind === "attribution" && record.content_json === "null")) return null;
    return { ...source.data, content_digest: createHash("sha256").update(record.content_json).digest("hex") };
  }
  return { episode: { ...project_episode(row), participation: get_evidence(row.attribution_record_ref, row.attribution_revision),
    closure: get_evidence(row.closure_record_ref, row.closure_revision) } };
}

const watch_cancellation_join = `LEFT JOIN tool_calls t ON t.id=w.registration_json->>'$.cancellation.tool_call_ref'
  AND t.model_call_id=:model AND t.input_id=:cancellation_input AND t.input_id=w.registration_json->>'$.ended_by'
  AND t.tool_name='cancel_watch' AND t.status='succeeded' AND t.canonical_call_id IS NULL
  AND w.status='cancelled' AND t.result_json->>'$.status'=w.status
  AND t.result_json->>'$.watch_ref'=w.id AND t.result_json->>'$.revision'=w.revision`;

export function list_input_watch_registrations(db: DatabaseSync, session: string, registration_input: string,
  cancellation?: WatchCancellationBatch, { finishing_model_call_ref }: { finishing_model_call_ref?: string } = {}) {
  // The finishing tool can report a committed registration before its own step finishes.
  const rows = db.prepare(`SELECT w.id watch_ref,r.result_json->>'$.revision' revision,r.result_json->>'$.registration' registration
    FROM inbox_events e JOIN conversation_scopes c ON c.id=e.scope_id AND c.kind='session'
    JOIN tool_calls r ON r.input_id=e.id AND r.tool_name='register_watch' AND r.status='succeeded' AND r.canonical_call_id IS NULL
    JOIN model_calls m ON m.id=r.model_call_id AND m.status='succeeded' AND m.provider='anthropic'
    JOIN agent_steps s ON s.id=m.step_id AND s.id=r.step_id AND s.run_id=e.run_id
      AND (s.status='succeeded' OR (s.status='running' AND m.id=:finishing_model))
    JOIN checkpoints cp ON cp.id=m.input_checkpoint_id AND cp.run_id=s.run_id AND cp.state_json->>'$.active_input_ref'=e.id
    JOIN watches w ON w.id=r.result_json->>'$.watch_ref' AND w.session_id=c.session_id
      AND w.kind='observation' AND w.registration_json->>'$.input_ref'=e.id
    ${watch_cancellation_join}
    WHERE e.id=:registration_input AND e.kind='user_message' AND c.session_id=:session AND ${applicable}
      AND (w.status NOT IN ('cancelled','superseded') OR t.id IS NOT NULL)
    ORDER BY cp.sequence DESC, r.rowid DESC`).all({ session, registration_input, finishing_model: finishing_model_call_ref ?? null,
      model: cancellation?.model_call_ref ?? null, cancellation_input: cancellation?.input_ref ?? null });
  return z.array(watch_registration_receipt).parse(rows);
}

function list_watches(db: DatabaseSync, session: string, { limit = default_limit, offset = 0, kind, status }:
  Extract<SessionHistoryQuery, { tool_name: "list_watches" }>["args"], batch?: WatchCancellationBatch) {
  // Reconstruct this batch's input page before filtering and pagination. A later revision invalidates the receipt's match.
  const rows = db.prepare(`WITH watch_page_source AS (
    SELECT w.id watch_ref,w.kind,
      CASE WHEN t.id IS NULL THEN w.status ELSE w.registration_json->>'$.cancellation.previous_status' END status,
      w.revision-(t.id IS NOT NULL) revision,
      CASE WHEN t.id IS NULL THEN w.next_due_at ELSE w.registration_json->>'$.cancellation.previous_due_at_ms' END due_at_ms,
      w.created_at created_at_ms,CASE WHEN t.id IS NULL THEN w.finished_at END finished_at_ms,
      w.pinned_version_id version_ref,v.revision version_revision,w.episode_id episode_ref,w.capability_status
    FROM watches w JOIN system_versions v ON v.id=w.pinned_version_id AND v.system_id=w.system_id
    ${watch_cancellation_join}
    WHERE w.session_id=:session AND (:kind IS NULL OR w.kind=:kind)
  ) SELECT * FROM watch_page_source WHERE :status IS NULL OR status=:status
    ORDER BY created_at_ms DESC,watch_ref DESC LIMIT :limit OFFSET :offset`)
    .all({ session, kind: kind ?? null, status: status ?? null, limit: limit + 1, offset,
      model: batch?.model_call_ref ?? null, cancellation_input: batch?.input_ref ?? null });
  return { watches: rows.slice(0, limit), truncated: rows.length > limit };
}

export function get_session_history_result(db: DatabaseSync, session: string, active: string, query: SessionHistoryQuery,
  read_record: ReadRecord, batch?: WatchCancellationBatch) {
  const scope = get_query_scope(db, session, active);
  if (!scope) return;
  const grants = get_episode_history_grants(db, session);
  const metadata = { history_query: { tool_name: query.tool_name, args: query.args },
    input_ref: active, access_digest: get_history_access_digest(db, scope, grants) };
  switch (query.tool_name) {
    case "search_context": return { ...metadata, ...search_context(db, scope, query.args, read_record) };
    case "list_episodes": return { ...metadata, ...list_episodes(db, session, grants, query.args) };
    case "get_episode": return { ...metadata, ...get_episode(db, scope, grants, query.args.episode_ref, read_record) };
    case "list_watches": return { ...metadata, ...list_watches(db, session, query.args, batch) };
  }
}

export function is_session_history_snapshot_current(db: DatabaseSync, session: string, snapshot: unknown, read_record: ReadRecord,
  batch?: WatchCancellationBatch) {
  if (typeof snapshot !== "object" || snapshot === null || !("history_query" in snapshot)) return true;
  const saved = session_history_snapshot.safeParse(snapshot);
  if (!saved.success) return false;
  const { input_ref, history_query } = saved.data;
  return JSON.stringify(get_session_history_result(db, session, input_ref, history_query, read_record, batch)) === JSON.stringify(snapshot);
}

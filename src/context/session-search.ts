import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { api_principal, get_attachment_lines, is_discussion_only_input, restore_user_message } from "../adapters/http/protocol.js";
import { candle_reclaim_trigger, channel_close_trigger, cross_interval_close_trigger, market_watch_source } from "../contracts/watch.js";
import { is_trend_line_watch, trend_line_origin } from "../watch/trend-line.js";
import { list_cross_interval_close_checks } from "./cross-interval-check.js";
import { watch_registration_receipt } from "../contracts/conversation.js";
import { source_version } from "../contracts/facts.js";
import { search_context_args, session_history_snapshot, type SessionHistoryQuery } from "../contracts/session-search.js";
import { applicable, build_watch_sampling_status_sql, watch_list_stage } from "../watch/lifecycle.js";
import { episode_history_query, get_episode_history_grants } from "./episode-history.js";
import { get_latest_candle_reclaim_check } from "./reclaim-check.js";

const default_limit = 6;
const excerpt_length = 360;
const query_scope = z.object({ input_ref: z.uuid(), scope_ref: z.uuid(), session_ref: z.uuid(), seq: z.int(),
  received_at_ms: z.int(), kind: z.string(), source: z.string(), principal_json: z.string().nullable(), route_json: z.string() });
type QueryScope = z.infer<typeof query_scope>;
export type WatchCancellationBatch = { input_ref: string; model_call_ref: string };
type RecordSource = z.output<typeof source_version>;
type ReadRecord = (db: DatabaseSync, session: string, source: RecordSource, active: string, history_at?: number) =>
  { kind?: unknown; content_json?: unknown; successor_ref?: unknown } | undefined;
export type HistoryReader = { read_record: ReadRecord; is_reply_current: (input_ref: string) => boolean;
  can_include_source?: ((input_ref: string) => boolean) | undefined };

function get_query_scope(db: DatabaseSync, session: string, active: string) {
  const row = db.prepare(`SELECT a.id input_ref,c.id scope_ref,s.id session_ref,a.seq,a.received_at received_at_ms,
    a.kind,a.source,a.principal_json,s.route_json FROM inbox_events a
    JOIN conversation_scopes c ON c.id=a.scope_id AND c.kind='session'
    JOIN trading_sessions s ON s.id=c.session_id AND s.status='active'
    JOIN trading_systems t ON t.id=s.system_id AND t.status<>'archived' WHERE s.id=? AND a.id=?`).get(session, active);
  return row && query_scope.parse(row);
}

function get_history_access_digest(db: DatabaseSync, scope: QueryScope, grants: string, recall = false) {
  if (recall) return createHash("sha256").update(JSON.stringify(["recall", scope])).digest("hex");
  const binding = db.prepare(`SELECT id,account_id,binding_generation,status FROM account_bindings
    WHERE session_id=? AND closed_at IS NULL`).get(scope.session_ref);
  return createHash("sha256").update(JSON.stringify([scope, binding, grants])).digest("hex");
}

const same_discussion = `e.seq<a.seq AND e.kind='user_message' AND e.source=a.source AND e.principal_json=a.principal_json
  AND NOT EXISTS (SELECT 1 FROM study_analyses sa WHERE sa.event_ref=e.id)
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

function search_legacy_context(db: DatabaseSync, scope: QueryScope, { query, limit = default_limit }: SearchArgs, reader: HistoryReader,
  memory_successors: ReadonlySet<string> = new Set()) {
  const candidates = db.prepare(`WITH active AS (SELECT * FROM inbox_events WHERE id=:active), candidates AS (
    SELECT 'discussion' kind,e.id input_ref,e.seq,e.received_at at_ms,e.payload_json->>'$.text' text,
      NULL record_ref,NULL revision,NULL record_kind FROM active a JOIN inbox_events e ON e.scope_id=a.scope_id
    WHERE ${same_discussion} AND a.kind='user_message' AND e.processing_json->>'$.kind'='session'
    UNION ALL
    SELECT 'record',e.id,e.seq,r.created_at,${searchable_text},r.id,r.revision,r.kind
    FROM active a JOIN context_records r ON r.session_id=:session AND r.account_id IS NULL
    LEFT JOIN inbox_events e ON e.scope_id=a.scope_id AND e.id=r.content_json->>'$.input_ref'
    WHERE (r.kind IN ('evidence','correction','memory','recap') OR (r.kind='receipt' AND r.source='discussion'))
      AND r.id NOT IN (SELECT value FROM json_each(:memory_successors))
      AND NOT EXISTS (SELECT 1 FROM context_records n WHERE n.supersedes_id=r.id
        AND n.id NOT IN (SELECT value FROM json_each(:memory_successors)))
      AND (r.content_json->>'$.input_ref' IS NULL OR (a.kind='user_message' AND ${same_discussion}))
  ) SELECT * FROM candidates WHERE typeof(text)='text' AND instr(lower(text),lower(:query))>0
    ORDER BY at_ms DESC,coalesce(record_ref,input_ref) DESC`);
  const matches = [];
  for (const row of candidates.iterate({ active: scope.input_ref, session: scope.session_ref, query,
    memory_successors: JSON.stringify([...memory_successors]) })) {
    const candidate = search_candidate.parse(row);
    if (candidate.input_ref && reader.can_include_source && !reader.can_include_source(candidate.input_ref)) continue;
    if (candidate.kind === "discussion") {
      const excerpt = get_excerpt(candidate.text, query);
      if (!excerpt) continue;
      const { input_ref, seq, at_ms } = candidate;
      matches.push({ kind: candidate.kind, input_ref, seq, received_at_ms: at_ms, ...excerpt });
    } else {
      const { record_ref, revision, record_kind, input_ref, seq, at_ms } = candidate;
      const source = source_version.parse({ record_ref, revision });
      const record = reader.read_record(db, scope.session_ref, source, scope.input_ref);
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

type SearchArgs = z.infer<typeof search_context_args>;
const max_search_rows = 2000;
const max_source_citations = 4;
const search_version = 1;
const speaker = z.object({ kind: z.literal("user"), id: z.string() });

function get_search_scope(db: DatabaseSync, session: string, active: string) {
  const scope = get_query_scope(db, session, active);
  if (scope?.kind !== "user_message" || scope.principal_json === null) return;
  const principal = speaker.safeParse(JSON.parse(scope.principal_json));
  if (!principal.success) return;
  const origin = db.prepare(`SELECT payload_json->>'$.target' target FROM inbox_events WHERE id=?
    AND semantic_status IN ('pending','processed','resolved','needs_clarification')`).get(active);
  if (!origin) return;
  if (scope.source === "http") return principal.data.id === api_principal.id ? scope : undefined;
  if (scope.source.startsWith("telegram:") && typeof origin.target === "string"
    && isDeepStrictEqual(JSON.parse(origin.target), JSON.parse(scope.route_json))) return scope;
}

const history_turn = z.object({ input_ref: z.uuid(), seq: z.int(), received_at_ms: z.int(), text: z.string().nullable(),
  message_ref: z.uuid().nullable(), reply: z.string().nullable(), delivered_at_ms: z.int().nullable() });
const visible_prior_user = `e.scope_id=a.scope_id AND ${same_discussion} AND e.received_at<=:cutoff`;

function list_history_turns(db: DatabaseSync, scope: QueryScope, cutoff: number, limit: number, selected: string | null,
  recent: boolean) {
  return db.prepare(`SELECT e.id input_ref,e.seq,e.received_at received_at_ms,e.payload_json->>'$.text' text,
    e.processing_json->>'$.message_ref' message_ref,coalesce(o.delivery_result_json->>'replacement_text',o.content_json->>'$.text') reply,
    o.finished_at delivered_at_ms
    FROM inbox_events a JOIN inbox_events e ON ${visible_prior_user}
    LEFT JOIN outbox_messages o ON o.scope_id=e.scope_id AND o.id=e.processing_json->>'$.message_ref'
      AND o.operation='send' AND o.status='sent' AND o.finished_at<=:cutoff
      AND o.target_snapshot_json=CASE WHEN e.source='http' THEN '{"channel":"http"}' ELSE e.payload_json->>'$.target' END
      AND ((:recent=1 AND e.source='http') OR o.dedupe_key=(CASE WHEN e.source='http' THEN 'http' ELSE 'telegram' END)||':reply:'||e.id)
      AND (e.source='http' OR (o.delivery_result_json->>'kind'='sent' AND o.result_remote_message_id GLOB '[1-9]*'
        AND o.result_remote_message_id NOT GLOB '*[^0-9]*'))
    WHERE a.id=:active AND (a.semantic_status IN ('pending','processed','resolved','needs_clarification'))
      AND e.processing_json->>'$.kind'='session' AND (:recent=0 OR e.semantic_status IN ('processed','resolved'))
      AND (:selected IS NULL OR e.id IN (SELECT value FROM json_each(:selected)))
    ORDER BY ${recent && scope.source !== "http" ? "e.id IS (a.payload_json->>'$.dialogue_parent.event_ref') DESC," : ""}
      e.seq DESC LIMIT :limit`).iterate({ active: scope.input_ref, cutoff, limit, selected, recent: Number(recent) });
}

function get_history_turn(scope: QueryScope, row: unknown, is_reply_current: HistoryReader["is_reply_current"]) {
  const { text, reply, message_ref, delivered_at_ms, ...origin } = history_turn.parse(row);
  const original = scope.source === "http" && text !== null ? restore_user_message(text) : { text, discussion: null, discussion_only: undefined, attachment: undefined };
  const delivered = reply !== null && message_ref !== null && delivered_at_ms !== null && is_reply_current(origin.input_ref);
  return { ...origin, ...original, reply: delivered ? reply : null,
    reply_source: delivered ? { message_ref, delivered_at_ms } : null, reply_unavailable: message_ref !== null && !delivered };
}

export function get_recent_history(db: DatabaseSync, session: string, active: string, is_reply_current: HistoryReader["is_reply_current"],
  selected?: readonly string[], can_include_source?: HistoryReader["can_include_source"]) {
  const scope = get_search_scope(db, session, active);
  if (!scope) return { turns: [], truncated: false };
  const limit = selected?.length ?? 7;
  const rows = [];
  for (const row of list_history_turns(db, scope, scope.received_at_ms, can_include_source ? -1 : limit,
    selected ? JSON.stringify(selected) : null, true)) {
    if (can_include_source && !can_include_source(z.uuid().parse(row.input_ref))) continue;
    rows.push(row);
    if (rows.length === limit) break;
  }
  return { turns: rows.slice(0, selected?.length ?? 6).map(row => get_history_turn(scope, row, is_reply_current))
    .sort((left, right) => left.seq - right.seq),
    truncated: !selected && rows.length > 6 };
}

// These substitutions are for retrieval only. Excerpts and citations always use the stored wording.
const aliases = /(?:\b(?:bitcoin|xbt|btc)\b|比特币)|(?:\b(?:ethereum|eth)\b|以太坊|以太币)|(?:\b(?:solana|sol)\b|索拉纳)|企稳|站稳|稳住|止跌回稳|回测支撑|回踩|回测/gu;
const canonical_terms = new Map(Object.entries({ bitcoin: "btc", xbt: "btc", 比特币: "btc", ethereum: "eth", 以太坊: "eth", 以太币: "eth",
  solana: "sol", 索拉纳: "sol", 企稳: "站稳", 稳住: "站稳", 止跌回稳: "站稳", 回测支撑: "回踩", 回测: "回踩" }));
const segmenter = new Intl.Segmenter("zh", { granularity: "word" });
const stop_words = new Set(["this", "that", "the", "and", "what", "with", "please", "还是", "之前", "现在", "当时", "是什么", "是不是", "一下"]);

function get_lexemes(text: string) {
  return [...segmenter.segment(text)].filter(part => part.isWordLike && part.segment.length > 1 && !stop_words.has(part.segment));
}

function build_search_phrases({ query, alternatives = [] }: SearchArgs) {
  return [query, ...alternatives].map((phrase, index) => {
    const literal = fold_ascii(phrase);
    const canonical = literal.replace(aliases, word => canonical_terms.get(word) ?? word);
    const terms = [...new Set(get_lexemes(canonical).map(part => part.segment))];
    const bigrams = [...new Set(Array.from(canonical.matchAll(/(?=(\p{Script=Han}{2}))/gu), match => match[1]!))];
    return { literal, canonical, terms, bigrams, penalty: index === 0 ? 0 : 8 };
  });
}

function rank_history_text(text: string, phrases: ReturnType<typeof build_search_phrases>) {
  const literal = fold_ascii(text);
  const canonical = literal.replace(aliases, word => canonical_terms.get(word) ?? word);
  let best: { score: number; match: number } | undefined;
  let words: Map<string, number> | undefined;
  for (const phrase of phrases) {
    const exact = literal.indexOf(phrase.literal);
    const alias = phrase.canonical !== phrase.literal || canonical !== literal ? canonical.indexOf(phrase.canonical) : -1;
    let score = 0, match = 0;
    if (exact >= 0) {
      score = 100;
      match = exact;
    } else if (alias >= 0) {
      score = 88;
    } else {
      words ??= new Map(get_lexemes(canonical).map(part => [part.segment, part.index]));
      const hits = phrase.terms.filter(term => words!.has(term));
      const pairs = phrase.bigrams.filter(pair => canonical.includes(pair));
      if (hits.length >= 2 && hits.length * 2 >= phrase.terms.length) score = 55 + Math.min(15, 3 * hits.length);
      else if (pairs.length >= 2 && pairs.length * 2 >= phrase.bigrams.length) score = 42 + Math.min(10, pairs.length);
      match = literal.indexOf(hits.find(term => literal.includes(term)) ?? pairs.find(pair => literal.includes(pair)) ?? "");
    }
    score -= phrase.penalty;
    if (score > 0 && (!best || score > best.score)) {
      if (alias >= 0 && exact < 0) {
        // Map the start of a canonical match back to the untouched text.
        let delta = 0;
        for (const entry of literal.matchAll(aliases)) {
          const start = entry.index - delta;
          if (start >= alias) break;
          const length = (canonical_terms.get(entry[0]) ?? entry[0]).length;
          if (start + length > alias) { delta = entry.index - alias; break; }
          delta += entry[0].length - length;
        }
        match = alias + delta;
      }
      best = { score, match: Math.max(0, match) };
    }
  }
  if (!best) return;
  const start = Math.max(0, best.match - 64);
  const end = Math.min(text.length, start + excerpt_length);
  return { score: best.score, excerpt: text.slice(start, end).toWellFormed(), partial: start > 0 || end < text.length };
}

const record_content = z.object({ text: z.string().optional(), branches: z.array(z.string()).optional() });
// The discussion job stores an exact, newline-joined copy. Prefer its receipt in the default record window.
export const discussion_memory_copy = `r.kind='memory' AND r.source='discussion' AND EXISTS (
  SELECT 1 FROM context_links l JOIN context_records d ON d.id=l.target_record_id
  WHERE l.source_record_id=r.id AND l.relation='derived_from' AND d.kind='receipt' AND d.source='discussion'
    AND d.session_id=r.session_id AND d.account_id IS NULL
    AND r.content_json->>'$.content'=(d.content_json->>'$.text') || coalesce(char(10) || (
      SELECT group_concat(value,char(10) ORDER BY key) FROM json_each(d.content_json,'$.branches') WHERE type='text'), '')
)`;
const record_row = z.object({ record_ref: z.uuid(), revision: z.int().positive(), record_kind: z.enum(["evidence", "correction", "receipt", "memory", "recap"]),
  input_ref: z.uuid().nullable(), seq: z.int().nullable(), at_ms: z.int(), text: z.string().nullable().catch(null), quote: z.string().nullable().catch(null),
  independent: z.literal([0, 1]), counterevidence: z.literal([0, 1]), supersedes: z.uuid().nullable(),
  related: z.string(), receipt: z.string().nullable(), receipt_ref: z.uuid().nullable() });
const citation = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("discussion"), input_ref: z.uuid(), seq: z.int(), received_at_ms: z.int() }),
  z.object({ kind: z.literal("assistant"), input_ref: z.uuid(), seq: z.int(), message_ref: z.uuid(), delivered_at_ms: z.int() }),
  z.object({ kind: z.literal("record"), record_kind: record_row.shape.record_kind, source: source_version, created_at_ms: z.int(),
    discussion: z.object({ input_ref: z.uuid(), seq: z.int() }).nullable(), branch_index: z.int().nonnegative().optional(),
    replacement: z.literal(true).optional(), counterevidence: z.literal(true).optional(),
    original_quote: z.object({ excerpt: z.string().max(excerpt_length), partial: z.boolean() }).optional() }),
]);
type Citation = z.infer<typeof citation>;
const history_match = z.object({ excerpt: z.string().max(excerpt_length), partial: z.boolean(),
  sources: z.array(citation).max(max_source_citations).optional(), sources_truncated: z.literal(true).optional() });
const recall_match = z.intersection(citation, history_match);

function list_history_records(db: DatabaseSync, scope: QueryScope, cutoff: number, selected: string | null) {
  return db.prepare(`SELECT r.id record_ref,r.revision,r.kind record_kind,e.id input_ref,e.seq,r.created_at at_ms,
    CASE WHEN r.kind='receipt' THEN r.content_json ELSE ${searchable_text} END text,
    r.content_json->>'$.quote' quote,r.supersedes_id supersedes,
    (r.kind IN ('evidence','correction','recap') OR r.supersedes_id IS NOT NULL OR EXISTS (
      SELECT 1 FROM context_links l WHERE l.source_record_id=r.id AND l.relation IN ('supports','contradicts') AND l.created_at<=:cutoff)) independent,
    EXISTS (SELECT 1 FROM context_links l WHERE l.source_record_id=r.id AND l.relation='contradicts' AND l.created_at<=:cutoff) counterevidence,
    (SELECT json_group_array(target_record_id ORDER BY target_record_id) FROM context_links l
      WHERE l.source_record_id=r.id AND l.relation='derived_from' AND l.target_record_id IS NOT NULL AND l.created_at<=:cutoff) related,
    d.id receipt_ref,d.content_json receipt
    FROM inbox_events a JOIN context_records r ON r.session_id=:session AND r.account_id IS NULL
    LEFT JOIN inbox_events e ON e.id=r.content_json->>'$.input_ref' AND e.scope_id=a.scope_id
    LEFT JOIN context_records d ON r.kind='memory' AND r.source='discussion' AND d.kind='receipt' AND d.source='discussion'
      AND d.session_id=r.session_id AND d.account_id IS NULL AND d.id=(SELECT l.target_record_id FROM context_links l
        WHERE l.source_record_id=r.id AND l.relation='derived_from' AND l.target_record_id IS NOT NULL AND l.created_at<=:cutoff LIMIT 1)
    WHERE a.id=:active AND (a.semantic_status IN ('pending','processed','resolved','needs_clarification'))
      AND (r.kind IN ('evidence','correction','memory','recap') OR (r.kind='receipt' AND r.source='discussion'))
      AND r.created_at<=:cutoff AND coalesce(r.observed_at,r.created_at)<=:cutoff
      AND NOT EXISTS (SELECT 1 FROM context_records n WHERE n.supersedes_id=r.id AND n.created_at<=:cutoff)
      AND (r.content_json->>'$.input_ref' IS NULL OR (${visible_prior_user}))
      AND (:selected IS NULL OR r.id IN (SELECT value FROM json_each(:selected)))
    ORDER BY r.created_at DESC,r.id DESC LIMIT :limit`).iterate({ active: scope.input_ref, session: scope.session_ref,
    cutoff, selected, limit: max_search_rows + 1 });
}

type RankedMatch = Citation & { excerpt: string; partial: boolean; score: number; key: string; joins: string[]; at: number };
type SearchOptions = { selected?: Set<string>; exclude_inputs?: Set<string>; exclude_records?: Set<string> };

function get_citation_ref(source: Citation) {
  return source.kind === "record" ? source.source.record_ref : source.input_ref;
}

function rank_search_context(db: DatabaseSync, scope: QueryScope, args: SearchArgs, cutoff: number, reader: HistoryReader,
  { selected, exclude_inputs, exclude_records }: SearchOptions = {}) {
  const phrases = build_search_phrases(args);
  const selection = selected ? JSON.stringify([...selected]) : null;
  const ranked: RankedMatch[] = [];
  let scan_truncated = false, unavailable = false, scanned = 0;
  function add(source: Citation, text: string, at: number, key: string, joins: string[] = [], rank = rank_history_text(text, phrases)) {
    if (rank) ranked.push({ ...source, ...rank, at, key, joins });
  }
  const paired: RankedMatch[] = [];
  // A new tool call can read current record revisions. A reply that arrived after its question stays outside that turn.
  for (const row of list_history_turns(db, scope, Math.min(cutoff, scope.received_at_ms), max_search_rows + 1, selection, false)) {
    if (++scanned > max_search_rows) { scan_truncated = true; break; }
    if (reader.can_include_source && !reader.can_include_source(z.uuid().parse(row.input_ref))) continue;
    const turn = get_history_turn(scope, row, () => true);
    const { input_ref, seq, received_at_ms, text, reply, reply_source } = turn;
    unavailable ||= turn.reply_unavailable;
    if (exclude_inputs?.has(input_ref)) continue;
    // Find older files by name without indexing the body or replaying discussion-only instructions.
    const searchable = turn.discussion_only ? turn.attachment?.name ?? null : text;
    const input_rank = searchable === null ? undefined : rank_history_text(searchable, phrases);
    if (searchable !== null && input_rank) {
      add({ kind: "discussion", input_ref, seq, received_at_ms }, searchable, received_at_ms, `input:${input_ref}:${searchable}`, [], input_rank);
    }
    const reply_rank = reply === null ? undefined : rank_history_text(reply, phrases);
    // An answer can use entirely different words from the question. Preserve its own
    // attribution, delivery cutoff and authorization. Direct hits take priority.
    if (reply !== null && reply_source && !reply_rank && input_rank) {
      paired.push({ kind: "assistant", input_ref, seq, ...reply_source, at: received_at_ms,
        key: `assistant:${reply_source.message_ref}`, joins: [], score: input_rank.score / 1000,
        excerpt: reply.slice(0, excerpt_length).toWellFormed(), partial: reply.length > excerpt_length });
    }
    if (reply_rank && reply !== null && reply_source && reader.is_reply_current(input_ref)) {
      add({ kind: "assistant", input_ref, seq, ...reply_source }, reply,
        reply_source.delivered_at_ms, `assistant:${reply_source.message_ref}`, [], reply_rank);
    }
  }
  // Each direct dialogue hit has its own key and outranks all paired excerpts.
  // With more than a page of hits, even truncation is already known. Do not
  // traverse the reply's entire provenance for a result that cannot be shown.
  const limit = args.limit ?? default_limit;
  if (selected || ranked.length <= limit) {
    const candidates = paired.sort((a, b) => b.score - a.score || b.at - a.at);
    for (const part of selected ? candidates : candidates.slice(0, limit)) {
      if (part.kind === "assistant" && reader.is_reply_current(part.input_ref)) ranked.push(part);
    }
  }
  scanned = 0;
  for (const row of list_history_records(db, scope, cutoff, selection)) {
    if (++scanned > max_search_rows) { scan_truncated = true; break; }
    const candidate = record_row.parse(row);
    const { record_ref, revision, record_kind, input_ref, seq, at_ms, quote, receipt_ref } = candidate;
    if (exclude_records?.has(record_ref)) continue;
    const source = source_version.parse({ record_ref, revision });
    const receipt = record_kind === "receipt" ? candidate.text : candidate.receipt;
    const discussion = receipt === null ? undefined : record_content.safeParse(JSON.parse(receipt)).data;
    const original_parts = discussion?.text ? [discussion.text, ...discussion.branches ?? []] : [];
    const copy = receipt_ref !== null && candidate.text === original_parts.join("\n");
    if (copy && exclude_records?.has(receipt_ref)) continue;
    const parts = copy || record_kind === "receipt" ? original_parts : [candidate.text];
    const related = z.array(z.uuid()).parse(JSON.parse(candidate.related));
    const ranks = parts.map(text => text === null ? undefined : rank_history_text(text, phrases));
    const quote_rank = quote === null || quote === candidate.text ? undefined : rank_history_text(quote, phrases);
    // The recap's authorized projection can differ from stored content. Never return its unprojected text.
    if (record_kind !== "recap" && !ranks.some(Boolean) && !quote_rank) continue;
    const record = reader.read_record(db, scope.session_ref, source, scope.input_ref, cutoff);
    if (!record || (args.known_at_ms === undefined && record.successor_ref)
      || typeof record.content_json !== "string" || record.content_json === "null") continue;
    const citation: Citation = { kind: "record", record_kind, source, created_at_ms: at_ms,
      discussion: input_ref === null || seq === null ? null : { input_ref, seq },
      ...(candidate.supersedes && { replacement: true as const }),
      ...(candidate.counterevidence === 1 && { counterevidence: true as const }),
      ...(quote !== null && quote !== candidate.text && { original_quote: {
        excerpt: quote.slice(0, excerpt_length).toWellFormed(), partial: quote.length > excerpt_length,
      } }) };
    if (record_kind === "recap") {
      const recap = z.object({ content: z.string() }).safeParse(JSON.parse(record.content_json));
      if (recap.success) add(citation, recap.data.content, at_ms, `record:${record_ref}`);
      continue;
    }
    for (const [index, text] of parts.entries()) {
      const rank = ranks[index];
      if (text === null || !rank) continue;
      const branch = index > 0 ? { branch_index: index - 1 } : {};
      const key = `record:${record_ref}:${index}:${text}`;
      const joins = candidate.independent ? [] : [
        ...(copy ? [`record:${receipt_ref}:${index}:${text}`] : related.map(ref => `record:${ref}:${index}:${text}`)),
        ...(input_ref !== null && index === 0 ? [`input:${input_ref}:${text}`] : []),
      ];
      add({ ...citation, ...branch }, text, at_ms, key, joins, rank);
    }
    if (quote !== null && quote_rank && !ranks.some(Boolean)) add(citation, quote, at_ms, `quote:${record_ref}`, [], quote_rank);
  }
  return { ranked, scan_truncated, unavailable };
}

function search_context(db: DatabaseSync, scope: QueryScope, args: SearchArgs, cutoff: number, reader: HistoryReader, options?: SearchOptions) {
  const { ranked, scan_truncated, unavailable } = rank_search_context(db, scope, args, cutoff, reader, options);
  const groups = new Map<string, RankedMatch[]>();
  const keys = new Map(ranked.map(part => [part.key, part]));
  for (const part of ranked) {
    // Only join exact copies with a proven shared source; absent or unrelated sources cannot union judgments.
    let root = part;
    const seen = new Set([root.key]);
    for (let parent; (parent = root.joins.map(key => keys.get(key)).find(value => value && !seen.has(value.key)));) {
      root = parent;
      seen.add(root.key);
    }
    const group = groups.get(root.key);
    if (group) group.push(part);
    else groups.set(root.key, [part]);
  }
  function source_priority(part: RankedMatch) {
    if (part.kind !== "record") return 0;
    return part.record_kind === "receipt" ? 1 : 2;
  }
  const matches = [...groups.values()].map(group => {
    group.sort((a, b) => source_priority(a) - source_priority(b) || a.at - b.at || a.key.localeCompare(b.key));
    const [first, ...others] = group;
    const hit = { ...citation.parse(first), excerpt: first!.excerpt, partial: first!.partial,
      ...(others.length && { sources: others.slice(0, max_source_citations).map(part => citation.parse(part)) }),
      ...(others.length > max_source_citations && { sources_truncated: true as const }) };
    return { hit, score: Math.max(...group.map(member => member.score)), at: first!.at, key: first!.key };
  }).sort((a, b) => b.score - a.score || b.at - a.at || a.key.localeCompare(b.key));
  const limit = args.limit ?? default_limit;
  return { matches: matches.slice(0, limit).map(part => part.hit), truncated: matches.length > limit || scan_truncated,
    coverage: { scope: "currently_readable" as const, scan_truncated, unavailable } };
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

function list_watches(db: DatabaseSync, session: string, received_at_ms: number, { limit = default_limit, offset = 0, kind, status }:
  Extract<SessionHistoryQuery, { tool_name: "list_watches" }>["args"], batch?: WatchCancellationBatch,
  prior_page?: { input_ref: string; snapshot: string; by: string | null }, page_version = 3, historical_rows?: string) {
  const legacy = page_version === 1;
  // Reconstruct this batch's input page before filtering and pagination. A later revision invalidates the receipt's match.
  const watch_status = `(CASE WHEN h.key IS NOT NULL THEN 'active' WHEN t.id IS NULL THEN w.status
    ELSE w.registration_json->>'$.cancellation.previous_status' END)`;
  const rows = db.prepare(`WITH watch_page_source AS (
    SELECT w.id watch_ref,w.kind,${watch_status} status,
      coalesce(h.value->>'$.revision',w.revision-(t.id IS NOT NULL)) revision,
      CASE WHEN t.id IS NULL THEN w.next_due_at ELSE w.registration_json->>'$.cancellation.previous_due_at_ms' END due_at_ms,
      w.created_at created_at_ms,CASE WHEN t.id IS NULL AND h.key IS NULL THEN w.finished_at END finished_at_ms,
      w.pinned_version_id version_ref,v.revision version_revision,w.episode_id episode_ref,
      coalesce(h.value->>'$.capability_status',w.capability_status) capability_status
      ${legacy ? "" : `,CASE WHEN h.key IS NOT NULL THEN NULL WHEN t.id IS NULL THEN ${watch_list_stage}
        WHEN w.registration_json->>'$.paused'=1 THEN 'paused' END stage,
        w.intent_json->>'$.purpose' purpose,w.intent_json->>'$.trigger.kind' trigger,
        w.intent_json->>'$.trigger.price' price,w.intent_json->>'$.trigger.interval' interval,
        w.intent_json->>'$.trigger.expires_at_ms' expires_at_ms,
        CASE WHEN w.intent_json->>'$.trigger.kind'='channel_close' THEN w.registration_json->'$.channel' END channel_json,
        CASE WHEN w.intent_json->>'$.trigger.kind'='channel_close' THEN w.registration_json->>'$.detail' END channel_detail,
        CASE WHEN w.intent_json->>'$.trigger.kind' IN ('channel_close','candle_reclaim') THEN w.intent_json->'$.trigger' END reclaim_trigger_json,
        CASE WHEN w.intent_json->>'$.trigger.kind'='candle_reclaim' THEN w.intent_json->>'$.condition' END reclaim_condition`}
      ${page_version === 3 ? `,coalesce(h.value->>'$.sampling_status',${build_watch_sampling_status_sql(watch_status)}) sampling_status,
        w.intent_json->>'$.trigger.instrument' instrument,
        CASE WHEN w.intent_json->>'$.trigger.kind'='cross_interval_close' THEN w.intent_json->'$.trigger' END cross_interval_trigger_json,
        CASE WHEN w.intent_json->>'$.trigger.kind'='cross_interval_close' THEN w.intent_json->>'$.condition' END cross_interval_condition,
        CASE WHEN w.intent_json->>'$.trigger.kind'='cross_interval_close' THEN w.registration_json->>'$.input_ref' END cross_interval_origin` : ""}
    FROM watches w JOIN system_versions v ON v.id=w.pinned_version_id AND v.system_id=w.system_id
    LEFT JOIN json_each(:historical_rows) h ON h.key=w.id
    ${page_version === 3 ? "LEFT JOIN market_watch_state sampling ON sampling.watch_id=w.id" : ""}
    ${watch_cancellation_join}
    WHERE w.session_id=:session AND (:kind IS NULL OR w.kind=:kind)
      AND (:prior_page IS NULL OR NOT EXISTS (
        SELECT 1 FROM tool_calls r JOIN tool_calls q ON q.input_id=r.input_id AND q.rowid<r.rowid
        JOIN agent_steps rs ON rs.id=r.step_id JOIN agent_steps qs ON qs.id=q.step_id AND qs.run_id=rs.run_id
        JOIN inbox_events e ON e.id=r.input_id AND e.run_id=rs.run_id
        WHERE r.tool_name='register_watch' AND r.status='succeeded' AND r.canonical_call_id IS NULL
          AND (:by IS NULL OR (r.model_call_id=:by AND rs.status='running' AND w.revision=1 AND w.status='pending'))
          AND r.input_id=:owner AND r.input_id=w.registration_json->>'$.input_ref' AND r.result_json->>'$.watch_ref'=w.id
          AND w.kind='observation' AND r.result_json->>'$.registration'='pending'
          AND r.result_json->>'$.revision'=1 AND w.revision>=1
          AND q.tool_name='list_watches' AND q.status='succeeded' AND q.result_json->>'$.context_json'=:prior_page))
  ) SELECT * FROM watch_page_source WHERE :status IS NULL OR ${legacy ? "status" : "coalesce(stage,status)"}=:status
    ORDER BY created_at_ms DESC,watch_ref DESC LIMIT :limit OFFSET :offset`)
    .all({ session, owner: prior_page?.input_ref ?? null, prior_page: prior_page?.snapshot ?? null,
      historical_rows: historical_rows ?? null, by: prior_page?.by ?? null, kind: kind ?? null, status: status ?? null, limit: limit + 1, offset,
      model: batch?.model_call_ref ?? null, cancellation_input: batch?.input_ref ?? null,
      ...(legacy ? {} : { now: Date.now() }) });
  return { ...(!legacy && { watch_page_version: page_version }),
    watches: rows.slice(0, limit).map(({ stage, channel_json, channel_detail, reclaim_trigger_json, reclaim_condition,
      cross_interval_trigger_json, cross_interval_condition, cross_interval_origin, ...row }) => {
      const listed = { ...row, status: stage ?? row.status };
      if (typeof row.watch_ref !== "string") return listed;
      if (typeof cross_interval_trigger_json === "string") return { ...listed,
        trigger_details: cross_interval_close_trigger.parse(JSON.parse(cross_interval_trigger_json)),
        ...(cross_interval_condition !== null && { condition: cross_interval_condition }), origin_ref: cross_interval_origin,
        recent_checks: list_cross_interval_close_checks(db, session, row.watch_ref, received_at_ms) };
      if (typeof reclaim_trigger_json !== "string") return listed;
      if (typeof channel_json === "string") return { ...listed, channel: JSON.parse(channel_json), detail: channel_detail,
        trigger_details: channel_close_trigger.parse(JSON.parse(reclaim_trigger_json)) };
      const trigger_details = candle_reclaim_trigger.parse(JSON.parse(reclaim_trigger_json));
      const last_check = listed.status === "active" ? get_latest_candle_reclaim_check(db, row.watch_ref) : undefined;
      return { ...listed, trigger_details, ...(reclaim_condition !== null && { condition: reclaim_condition }),
        ...(last_check && { last_check }) };
    }), truncated: rows.length > limit };
}

function is_discussion_reanswer(db: DatabaseSync, scope: QueryScope) {
  if (scope.source !== "http") return false;
  const row = db.prepare(`SELECT payload_json->>'$.text' text FROM inbox_events WHERE id=?`).get(scope.input_ref);
  return typeof row?.text === "string" && is_discussion_only_input(row.text);
}

function get_input_history_cutoff(scope: QueryScope, args: SearchArgs) {
  return Math.min(scope.received_at_ms, args.known_at_ms ?? scope.received_at_ms);
}

function get_search_result(db: DatabaseSync, scope: QueryScope, args: SearchArgs, reader: HistoryReader, options?: SearchOptions) {
  const recall = options !== undefined;
  const query_time = !recall && args.known_at_ms === undefined && !is_discussion_reanswer(db, scope);
  const known_at_ms = query_time ? Math.max(Date.now(), scope.received_at_ms) : get_input_history_cutoff(scope, args);
  const grants = recall ? "" : get_episode_history_grants(db, scope.session_ref);
  return { history_query: { tool_name: "search_context" as const, args }, input_ref: scope.input_ref,
    access_digest: get_history_access_digest(db, scope, grants, recall), search_version, known_at_ms,
    ...(query_time && { cutoff_basis: "query_time" as const }), ...(recall && { recall: true as const }),
    ...search_context(db, scope, args, known_at_ms, reader, options) };
}

export function get_history_recall(db: DatabaseSync, session: string, active: string, reader: HistoryReader,
  recent_inputs: Set<string>, recent_records: Set<string>) {
  const scope = get_search_scope(db, session, active);
  if (!scope) return;
  const row = db.prepare(`SELECT payload_json->>'$.text' text FROM inbox_events WHERE id=?`).get(active);
  if (typeof row?.text !== "string") return;
  const text = scope.source === "http" ? restore_user_message(row.text).text : row.text;
  if (!text?.trim()) return;
  const args = { query: text.trim().slice(0, 160).toWellFormed(), limit: 4 };
  const { matches, ...result } = get_search_result(db, scope, args, reader, { exclude_inputs: recent_inputs, exclude_records: recent_records });
  if (matches.length || result.truncated || result.coverage.unavailable) return { ...result, matches };
}

function read_attachment(db: DatabaseSync, scope: QueryScope,
  { input_ref, start_line, limit = 32 }: Extract<SessionHistoryQuery, { tool_name: "read_attachment" }>["args"]) {
  if (scope.source !== "http") return;
  const row = db.prepare(`SELECT e.seq,e.received_at,e.payload_json->>'$.text' text,e.payload_json->>'$.attachment_body' body
    FROM inbox_events a JOIN inbox_events e ON e.scope_id=a.scope_id
    WHERE a.id=? AND e.id=? AND (e.id=a.id OR (${same_discussion} AND e.processing_json->>'$.kind'='session'
      AND e.received_at<=a.received_at))`).get(scope.input_ref, input_ref);
  if (typeof row?.text !== "string" || typeof row.body !== "string") return;
  const attachment = restore_user_message(row.text).attachment;
  const source = get_attachment_lines(row.body);
  if (!attachment || attachment.line_count !== source.length || start_line > source.length) return;
  const lines = [];
  let size = 0;
  for (const text of source.slice(start_line - 1, start_line - 1 + limit)) {
    size += text.length;
    if (size > 4096) break;
    lines.push({ line: start_line + lines.length, text });
  }
  const next = start_line + lines.length;
  return { attachment: { ...attachment, input_ref, seq: row.seq, received_at_ms: row.received_at },
    lines, next_line: next <= source.length ? next : null };
}

export function get_session_history_result(db: DatabaseSync, session: string, active: string, query: SessionHistoryQuery,
  reader: HistoryReader, batch?: WatchCancellationBatch, prior_page?: { input_ref: string; snapshot: string; by: string | null },
  watch_page_version = 3) {
  const scope = query.tool_name === "search_context" || query.tool_name === "read_attachment"
    ? get_search_scope(db, session, active) : get_query_scope(db, session, active);
  if (!scope) return;
  if (query.tool_name === "search_context") return get_search_result(db, scope, query.args, reader);
  const grants = get_episode_history_grants(db, session);
  const metadata = { history_query: { tool_name: query.tool_name, args: query.args },
    input_ref: active, access_digest: get_history_access_digest(db, scope, grants) };
  switch (query.tool_name) {
    case "read_attachment": {
      const page = read_attachment(db, scope, query.args);
      return page && { ...metadata, ...page };
    }
    case "list_episodes": return { ...metadata, ...list_episodes(db, session, grants, query.args) };
    case "get_episode": return { ...metadata, ...get_episode(db, scope, grants, query.args.episode_ref, reader.read_record) };
    case "list_watches": return { ...metadata, ...list_watches(db, session, scope.received_at_ms, query.args, batch, prior_page, watch_page_version) };
  }
}

const saved_search = z.object({ search_version: z.literal(search_version), known_at_ms: z.int(), matches: z.array(recall_match).max(12),
  recall: z.literal(true).optional(), cutoff_basis: z.literal("query_time").optional() });

function are_search_matches_current(db: DatabaseSync, scope: QueryScope, args: SearchArgs, snapshot: unknown, reader: HistoryReader) {
  const saved = saved_search.safeParse(snapshot);
  if (!saved.success) return false;
  const { known_at_ms, cutoff_basis, recall } = saved.data;
  if (cutoff_basis === "query_time") {
    if (recall || args.known_at_ms !== undefined || known_at_ms < scope.received_at_ms || is_discussion_reanswer(db, scope)) return false;
  } else if (known_at_ms !== get_input_history_cutoff(scope, args)) return false;
  // Check the saved selection against current permissions and its original cutoff. A later search can rank other material.
  const citations = saved.data.matches.flatMap(hit => [hit, ...hit.sources ?? []]);
  const selected = new Set(citations.map(get_citation_ref));
  const assistants = new Set(citations.filter(source => source.kind === "assistant").map(source => source.input_ref));
  const { ranked } = rank_search_context(db, scope, args, saved.data.known_at_ms, {
    ...reader, is_reply_current: ref => assistants.has(ref) && reader.is_reply_current(ref),
  }, { selected });
  const current = ranked.map(part => ({ ...citation.parse(part), excerpt: part.excerpt, partial: part.partial }));
  return saved.data.matches.every(({ sources, sources_truncated: _truncated, ...hit }) =>
    current.some(part => isDeepStrictEqual(hit, part)) && (sources ?? []).every(source =>
      current.some(part => isDeepStrictEqual({ ...source, excerpt: hit.excerpt, partial: hit.partial }, part))));
}

const sampled_page = z.looseObject({ watches: z.array(z.looseObject({ watch_ref: z.uuid(), revision: z.int().positive() })) });

// Projected prices are absent from the page. A new valid sample can advance the
// revision during a model turn while the page still has the same visible values.
function is_trend_line_page_current(db: DatabaseSync, session: string, input: string, saved: unknown, current: unknown) {
  const before = sampled_page.safeParse(saved).data;
  const after = sampled_page.safeParse(current).data;
  if (!before || !after || before.watches.length !== after.watches.length) return false;
  for (const [index, row] of before.watches.entries()) {
    const latest = after.watches[index];
    if (!latest || row.watch_ref !== latest.watch_ref || row.revision > latest.revision) return false;
    if (row.revision === latest.revision) continue;
    if (row.status !== "active" || row.sampling_status !== "sampled" || row.capability_status !== "available") return false;
    const proof = db.prepare(`SELECT count(DISTINCT r.content_json->>'$.watch_revision') n
      FROM watches w JOIN context_records r ON r.session_id=w.session_id AND r.kind='receipt' AND r.source=:source
        AND r.scope_json->>'$.watch_ref'=w.id AND r.scope_json->>'$.system_version_ref'=w.pinned_version_id
      WHERE w.id=:watch AND w.session_id=:session AND w.revision=:latest AND w.status='active'
        AND w.registration_json->>'$.input_ref'=:input AND coalesce(w.registration_json->>'$.control_revision',0)<=:prior
        AND ${is_trend_line_watch} AND EXISTS (SELECT 1 ${trend_line_origin})
        AND r.content_json->>'$.sample.status'='current' AND r.content_json->>'$.stage' IN ('waiting','touched','confirmed')
        AND r.content_json->>'$.watch_revision'>=:prior AND r.content_json->>'$.watch_revision'<:latest`)
      .get({ watch: row.watch_ref, source: market_watch_source, session, input, prior: row.revision, latest: latest.revision });
    if (proof?.n !== latest.revision - row.revision) return false;
    row.revision = latest.revision;
  }
  return isDeepStrictEqual(before, after);
}

const watch_page = z.object({ watches: z.array(z.object({ watch_ref: z.uuid(), revision: z.int().positive(),
  status: z.string(), sampling_status: z.string().nullable(), capability_status: z.string() })) });

function list_historical_trend_line_rows(db: DatabaseSync, session: string, input: string, snapshot: unknown) {
  const page = watch_page.safeParse(snapshot).data;
  if (!page?.watches.some(row => row.status === "active")) return [];
  const registrations = new Map(list_input_watch_registrations(db, session, input).map(row => [row.watch_ref, row]));
  // Each intervening revision must be backed by this Watch's Core receipt. A terminal
  // revision also needs the exact receipt and outcome committed with the completion.
  const proof = db.prepare(`SELECT w.id FROM watches w
    JOIN context_records r ON r.session_id=w.session_id AND r.kind='receipt' AND r.account_id IS NULL AND r.source=:source
      AND r.scope_json->>'$.watch_ref'=w.id AND r.scope_json->>'$.system_version_ref'=w.pinned_version_id
      AND r.content_json->>'$.watch_ref'=w.id AND r.content_json->>'$.system_version_ref'=w.pinned_version_id
      AND r.content_json->'$.trigger'=w.intent_json->'$.trigger'
      AND r.source_revision=CAST(r.content_json->>'$.slot_ms' AS TEXT) AND r.created_at=r.content_json->>'$.checked_at_ms'
      AND r.observed_at IS r.content_json->>'$.sample.observed_at_ms'
    WHERE w.id=:watch AND w.session_id=:session AND w.revision>:prior AND ${applicable} AND ${is_trend_line_watch}
      AND w.registration_json->>'$.registration'='registered' AND coalesce(w.registration_json->>'$.control_revision',0)<=:prior
      AND (w.status='completed' AND w.capability_status='available' OR (w.status='active' AND (${watch_list_stage}) IS NULL))
      AND json_type(r.content_json,'$.watch_revision')='integer'
      AND r.content_json->>'$.watch_revision'>=:prior AND r.content_json->>'$.watch_revision'<w.revision
      AND (CASE WHEN w.status='completed' AND r.content_json->>'$.watch_revision'=w.revision-1 THEN
        r.id=w.registration_json->>'$.terminal_record_ref' AND r.created_at=w.finished_at
        AND r.content_json->>'$.stage'=w.registration_json->>'$.outcome' AND r.content_json->>'$.sample.status'='current'
        AND (r.content_json->>'$.stage'='retested' AND r.content_json->>'$.disposition'='triggered'
          OR r.content_json->>'$.stage'='invalidated' AND r.content_json->>'$.disposition'='invalidated')
        ELSE (r.content_json->>'$.stage' IN ('waiting','touched','confirmed') AND r.content_json->>'$.sample.status'='current')
          OR (r.content_json->>'$.stage'='interrupted' AND r.content_json->>'$.disposition'='unknown'
            AND r.content_json->>'$.sample.status' IN ('current','unknown')) END)
      AND NOT EXISTS (SELECT 1 FROM context_records n WHERE n.supersedes_id=r.id)
    GROUP BY w.id HAVING count(DISTINCT r.content_json->>'$.watch_revision')=w.revision-:prior`);
  return page.watches.filter(row => {
    const registration = registrations.get(row.watch_ref);
    if (!registration || row.status !== "active") return false;
    const sampled = row.sampling_status === "sampled" && row.capability_status === "available";
    const awaiting_first = row.sampling_status === "awaiting_first_sample" && row.capability_status === "degraded"
      && row.revision === registration.revision + 1;
    return (sampled || awaiting_first) && !!proof.get({ watch: row.watch_ref, source: market_watch_source,
      session, prior: row.revision, now: Date.now() });
  });
}

export function is_session_history_snapshot_current(db: DatabaseSync, session: string, snapshot: unknown, reader: HistoryReader,
  batch?: WatchCancellationBatch, memory_successors?: ReadonlySet<string>,
  origin?: { kind: "reply" } | { kind: "model"; model_call_ref: string }) {
  if (typeof snapshot !== "object" || snapshot === null || !("history_query" in snapshot)) return true;
  const saved = session_history_snapshot.safeParse(snapshot);
  if (!saved.success) return false;
  const { input_ref, history_query, access_digest } = saved.data;
  if (history_query.tool_name === "search_context") {
    const scope = get_search_scope(db, session, input_ref);
    const recall = "recall" in snapshot && snapshot.recall === true;
    const grants = recall ? "" : get_episode_history_grants(db, session);
    if (!scope || get_history_access_digest(db, scope, grants, recall) !== access_digest) return false;
    if ("search_version" in snapshot) return are_search_matches_current(db, scope, history_query.args, snapshot, reader);
    // Batches written before ranked search had no cutoff or ranking marker and must retain literal replay semantics.
    if (history_query.args.alternatives || history_query.args.known_at_ms !== undefined) return false;
    return JSON.stringify({ history_query, input_ref, access_digest,
      ...search_legacy_context(db, scope, history_query.args, reader, memory_successors) }) === JSON.stringify(snapshot);
  }
  const encoded = JSON.stringify(snapshot);
  const watch_page_version = !("watch_page_version" in snapshot) ? 1 : snapshot.watch_page_version;
  if (watch_page_version !== 1 && watch_page_version !== 2 && watch_page_version !== 3) return false;
  const current = get_session_history_result(db, session, input_ref, history_query, reader, batch, undefined, watch_page_version);
  if (JSON.stringify(current) === encoded) return true;
  if (history_query.tool_name !== "list_watches") return false;
  if (!batch && watch_page_version === 3 && is_trend_line_page_current(db, session, input_ref, snapshot, current)) return true;
  if (!origin) return false;
  if (!batch && origin.kind === "reply" && watch_page_version === 3 && current?.access_digest === access_digest) {
    const rows = list_historical_trend_line_rows(db, session, input_ref, snapshot);
    const scope = rows.length ? get_query_scope(db, session, input_ref) : undefined;
    // Restore the proven rows before applying filters and pagination.
    if (scope) {
      const historical_rows = JSON.stringify(Object.fromEntries(rows.map(row => [row.watch_ref, row])));
      if (JSON.stringify({ ...current, ...list_watches(db, session, scope.received_at_ms, history_query.args,
        undefined, undefined, watch_page_version, historical_rows) }) === encoded) return true;
    }
  }
  // A lookup that predates our own pending registrations remains a valid provenance check.
  return JSON.stringify(get_session_history_result(db, session, input_ref, history_query, reader, batch,
    { input_ref, snapshot: encoded, by: origin.kind === "reply" ? null : origin.model_call_ref }, watch_page_version)) === encoded;
}

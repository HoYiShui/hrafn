import { recall_candidate_limit, recall_ranking, type PersonalCandidates, type PersonalRanking, type RecallCandidates } from "./personal-ranking.js";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { api_principal, restore_user_message } from "../adapters/http/protocol.js";
import { personal_binding, type PersonalBinding } from "../contracts/personal.js";
import { memory_correction_source, memory_edit, memory_query, memory_record, personal_source_path, recall_query,
  type PersonalMemory, type PersonalRecall } from "../contracts/personal-memory.js";
import { http_session_input_owner } from "../runtime/session-stop.js";
import { define_operation } from "../store/db-operation.js";
import { is_fact_attribution_input } from "../trading/fact-attribution.js";
import { is_entry_period_query } from "./entry-periods.js";
import { get_entry_review, get_entry_window, is_entry_timing_review_query } from "./entry-review.js";
import { get_dialogue_access } from "./dialogue-access.js";
import { get_personal_access, get_saved_personal_memory, is_personal_input } from "./personal.js";

type MemoryRecord = PersonalMemory["records"][number];
type EntryWindow = NonNullable<ReturnType<typeof get_entry_window>>;
const excerpt_length = 480;
const entry_timing_terms = ["入场", "进场", "开仓", "抢跑"];
const entry_report = /收(?:盘|线)[前后][^，。；\n]{0,16}(?:入场|进场|开仓)|等到收(?:盘|线)[^，。；\n]{0,12}才(?:入场|进场|开仓)|(?:入场|进场|开仓)比计划(?:早|晚)|(?:没有|没)抢跑/;

function quote_record(source: MemoryRecord, text: string): MemoryRecord {
  return { ...source, text, partial: text !== source.text };
}

function build_excerpt(source: MemoryRecord, index: number): MemoryRecord {
  const start = Math.max(0, index - 80);
  return quote_record(source, source.text.slice(start, start + excerpt_length).toWellFormed());
}

// Search only the author's own words. A Session grant alone never grants its other participants' inputs.
function create_record_reader(db: DatabaseSync, binding?: PersonalBinding) {
  const general = get_personal_access(db, binding);
  const session = get_dialogue_access(db, general.grant);
  const params = { ...general.params, ...session.params };
  const records = `SELECT e.id event_ref,c.session_id session_ref,e.received_at received_at_ms,
      e.payload_json->>'$.text' text,CASE WHEN e.source='http' THEN 'http' ELSE 'telegram' END origin
    FROM inbox_events e JOIN conversation_scopes c ON c.id=e.scope_id
    LEFT JOIN trading_sessions s ON s.id=c.session_id LEFT JOIN trading_systems t ON t.id=s.system_id
    WHERE e.semantic_status IN ('processed','resolved','needs_clarification')
      AND e.processing_json->>'$.kind' IS NOT 'withdrawn_text'
      AND e.processing_json->>'$.resolution.kind' IS NOT 'withdrawn_text'
      AND NOT EXISTS (SELECT 1 FROM study_analyses sa WHERE sa.event_ref=e.id)
      AND ((${general.filter}) OR (c.kind='session' AND s.status='active' AND t.status<>'archived'
        AND (${session.input}) AND (e.source<>'http' OR json_type(e.payload_json,'$.target') IS NULL)))`;
  const by_id = db.prepare(`${records} AND e.id=:ref`);
  function get_original(row: ReturnType<typeof by_id.get>) {
    if (!row || typeof row.text !== "string") return;
    const original = row.origin === "http" ? restore_user_message(row.text) : { text: row.text, discussion_only: false };
    if (original.text && !original.discussion_only) return memory_record.parse({ ...row, text: original.text, partial: false });
  }
  function get_record(row: ReturnType<typeof by_id.get>, terms: string[] = []) {
    const original = get_original(row);
    if (!original) return;
    const index = terms.length ? terms.map(term => original.text.toLowerCase().indexOf(term)).find(i => i >= 0) : 0;
    if (index !== undefined) return build_excerpt(original, index);
  }
  function list_sources(refs: string[]) {
    const sources = [];
    for (const ref of refs) {
      const record = get_record(by_id.get({ ...params, ref }));
      if (!record) return;
      sources.push(record);
    }
    return sources;
  }
  function search_records(terms: string[], limit: number, active?: string, full_text = false) {
    const matches = [];
    const query = db.prepare(`${records} AND (:active IS NULL OR e.id<>:active)
      AND (:terms='[]' OR EXISTS (SELECT 1 FROM json_each(:terms) WHERE instr(lower(e.payload_json->>'$.text'),value)>0))
      ORDER BY e.received_at DESC,e.id DESC`);
    for (const row of query.iterate({ ...params, active: active ?? null, terms: JSON.stringify(terms) })) {
      const record = full_text ? get_original(row) : get_record(row, terms);
      if (record) matches.push(record);
      if (matches.length > limit) break;
    }
    return matches;
  }
  function search_full_text(query: RegExp, limit: number, session_window?: Pick<EntryWindow, "from_ms" | "through_ms"> & { active: string }) {
    const matches = [];
    const bounds = session_window ? `AND c.kind='session' AND e.source='http' AND e.id<>:active
      AND json_type(e.payload_json,'$.forum_audience') IS NULL AND e.received_at BETWEEN :from_ms AND :through_ms` : "";
    const rows = db.prepare(`${records} ${bounds} ORDER BY e.received_at DESC,e.id DESC`).iterate({ ...params, ...session_window });
    for (const row of rows) {
      const original = get_original(row);
      if (session_window && original && /[?？]/.test(original.text)) continue;
      const match = original && query.exec(original.text);
      if (match) matches.push(build_excerpt(original, match.index));
      if (matches.length > limit) break;
    }
    return matches;
  }
  function get_source(ref: string) {
    return get_original(by_id.get({ ...params, ref }));
  }
  function is_current_record(saved: PersonalMemory["records"][number]) {
    const source = get_source(saved.event_ref);
    return !!source && !!saved.text && source.text.includes(saved.text)
      && isDeepStrictEqual(saved, { ...source, text: saved.text, partial: saved.text !== source.text });
  }
  return { list_sources, search_records, search_full_text, get_source, is_current_record };
}

const current_memory = `SELECT r.id record_ref,r.revision,r.content_json,r.created_at created_at_ms
  FROM context_records r WHERE r.kind='memory' AND r.source='personal_http' AND r.session_id IS NULL
    AND r.account_id IS NULL AND r.content_json->>'$.action'<>'delete'
    AND NOT EXISTS (SELECT 1 FROM context_records n WHERE n.supersedes_id=r.id)`;
const row_schema = z.object({ record_ref: z.uuid(), revision: z.int(), created_at_ms: z.int(), content_json: z.string() });
function get_memory(row: unknown, reader: ReturnType<typeof create_record_reader>) {
  const { content_json, ...identity } = row_schema.parse(row);
  const { correction: provenance, ...data } = JSON.parse(content_json);
  const edit = memory_edit.parse(data);
  if (edit.action === "delete" || (edit.expires_at_ms != null && edit.expires_at_ms <= Date.now())) return;
  const sources = reader.list_sources(edit.source_refs ?? []);
  const counterexamples = reader.list_sources(edit.counterexample_refs ?? []);
  if (!sources || !counterexamples) return;
  let correction: MemoryRecord | undefined;
  if (provenance !== undefined) {
    const { event_ref, quote } = memory_correction_source.parse(provenance);
    const original = reader.get_source(event_ref);
    if (!original?.text.includes(quote)) return;
    correction = { ...original, text: quote, partial: original.text !== quote };
  }
  return { ...identity, kind: edit.kind, text: edit.text, sources, counterexamples,
    ...(correction && { correction }), ...(edit.expires_at_ms != null && { expires_at_ms: edit.expires_at_ms }) };
}

function matches_memory(item: PersonalMemory["memories"][number], terms: string[]) {
  return [item, ...item.sources, ...item.counterexamples, ...(item.correction ? [item.correction] : [])]
    .some(value => terms.some(term => value.text.toLowerCase().includes(term)));
}

function list_memory_notes(db: DatabaseSync, reader: ReturnType<typeof create_record_reader>, terms: string[], limit: number, include_background: boolean) {
  const memories: PersonalMemory["memories"] = [];
  const background: PersonalMemory["memories"] = [];
  for (const row of db.prepare(`${current_memory} ORDER BY r.created_at DESC,r.rowid DESC`).iterate()) {
    const item = get_memory(row, reader);
    if (!item) continue;
    if (!terms.length || matches_memory(item, terms)) memories.push(item);
    else if (include_background && background.length <= limit) background.push(item);
    if (memories.length > limit) break;
  }
  // An older matching judgment can outrank recent unrelated notes.
  memories.push(...background);
  return memories;
}

function list_memory(db: DatabaseSync, binding: PersonalBinding | undefined, terms: string[], limit: number,
  active?: string, note_terms = terms): PersonalMemory {
  const reader = create_record_reader(db, binding);
  const memories = list_memory_notes(db, reader, note_terms, limit, !!active);
  const records = active && !terms.length ? [] : reader.search_records(terms, limit, active);
  return { memories: memories.slice(0, limit), records: records.slice(0, limit), more: memories.length > limit || records.length > limit };
}

function get_private_session_memory_query(db: DatabaseSync, session_ref: string, active: string) {
  const row = db.prepare(`SELECT e.received_at,e.payload_json->>'$.text' text ${http_session_input_owner}
    AND s.id=? AND e.id=? AND json_type(e.payload_json,'$.target') IS NULL
    AND json_type(e.payload_json,'$.forum_audience') IS NULL
    AND NOT EXISTS (SELECT 1 FROM study_analyses WHERE event_ref=e.id)`)
    .get(JSON.stringify(api_principal), session_ref, active);
  if (typeof row?.text !== "string" || is_fact_attribution_input(row.text)) return;
  const text = restore_user_message(row.text).text;
  if (!text) return;
  const timing_query = is_entry_period_query(text) || is_entry_timing_review_query(text);
  const window = timing_query ? get_entry_window(text, Number(row.received_at)) : undefined;
  return { text, timing_query, window };
}

function get_entry_timing(db: DatabaseSync, window: EntryWindow) {
  const { from_ms, through_ms, counts, evaluated, cases, more } = get_entry_review(db, window, true);
  return { from_ms, through_ms, counts, evaluated, cases, more };
}

const memory_segmenter = new Intl.Segmenter("zh", { granularity: "word" });

export function get_session_personal_memory(db: DatabaseSync, session_ref: string, active: string): PersonalMemory | undefined {
  const query = get_private_session_memory_query(db, session_ref, active);
  if (!query?.text) return;
  const { text, timing_query, window } = query;
  const terms = [...new Set([...memory_segmenter.segment(text.toLowerCase())]
    .filter(part => part.isWordLike && part.segment.length > 1).map(part => part.segment))].slice(0, 8);
  // ICU can split 入场 into two discarded characters. Match the trading terms directly for habit reviews.
  if (timing_query) terms.push(...entry_timing_terms);
  if (!terms.length) return;
  // TradingSession replay has no Personal Telegram grant. Use Desktop originals throughout the dependency chain.
  const limit = 6;
  const reader = create_record_reader(db);
  const memories = list_memory_notes(db, reader, terms, limit, false);
  const records = window ? reader.search_full_text(entry_report, limit, { from_ms: window.from_ms, through_ms: window.through_ms, active }) : [];
  const entry_periods = window?.time_zone ? get_entry_review(db, window, true).entry_periods : undefined;
  if (memories.length || window) return { memories: memories.slice(0, limit), records: records.slice(0, limit),
    more: memories.length > limit || records.length > limit, retrieval: "literal",
    ...(entry_periods && { entry_periods }), ...(window && !window.time_zone && { entry_timing: get_entry_timing(db, window) }) };
}

export function is_session_personal_memory_current(db: DatabaseSync, session_ref: string, active: string, saved: PersonalMemory) {
  const query = get_private_session_memory_query(db, session_ref, active);
  if (!query?.text || saved.entry_review) return false;
  const { window } = query;
  if (saved.entry_timing && (!window || window.time_zone || !isDeepStrictEqual(saved.entry_timing, get_entry_timing(db, window)))) return false;
  if (saved.entry_periods && (!window || window.time_zone !== saved.entry_periods.time_zone
    || window.from_ms !== saved.entry_periods.from_ms || window.through_ms !== saved.entry_periods.through_ms)) return false;
  if (saved.records.some(record => !window || record.origin !== "http" || !record.session_ref || record.event_ref === active
    || record.received_at_ms < window.from_ms || record.received_at_ms > window.through_ms)) return false;
  return can_read_personal_memory(db, saved);
}

function* recall_passages(text: string): Generator<string, void> {
  if (text.length <= excerpt_length) {
    yield text;
    return;
  }
  // Give the conclusion its own embedding, even when the batch has no space for other passages.
  let tail = text.length - excerpt_length;
  if (/^[\uDC00-\uDFFF]/.test(text[tail]!)) tail++;
  const ending = text.slice(tail).trimEnd().replace(/[。！？!?；;」』”’）】]+$/u, "");
  const boundary = ending.search(/[。！？!?；;\n][^。！？!?；;\n]+$/u);
  if (boundary >= 0) tail += boundary + 1;
  const conclusion = text.slice(tail);
  const seen = new Set([conclusion]);
  yield conclusion;
  for (let start = 0; start < tail;) {
    let end = Math.min(start + excerpt_length, tail);
    if (/^[\uDC00-\uDFFF]/.test(text[end]!)) end--;
    const passage = text.slice(start, end);
    start = end;
    if (seen.has(passage)) continue;
    seen.add(passage);
    yield passage;
  }
}

function list_recall_candidates(db: DatabaseSync, query: string, binding?: PersonalBinding, active?: string): RecallCandidates {
  const reader = create_record_reader(db, binding);
  const records = reader.search_records([], 96, active, true);
  let passages = records.slice(0, 96).map(({ event_ref: ref, text }) => ({ ref, parts: recall_passages(text) }));
  const candidates: RecallCandidates["candidates"] = passages.map(({ ref, parts }) => ({ ref, text: parts.next().value! }));
  let memories = 0;
  for (const row of db.prepare(`${current_memory} ORDER BY r.created_at DESC,r.rowid DESC`).iterate()) {
    const item = get_memory(row, reader);
    if (!item) continue;
    if (++memories > 32) break;
    candidates.push({ ref: item.record_ref, text: item.text });
  }
  const more = records.length > 96 || memories > 32;
  // Share the remaining slots across originals. Multiple passages from one event still yield one result.
  while (passages.length) {
    const next = [];
    for (const passage of passages) {
      const part = passage.parts.next();
      if (part.done) continue;
      if (candidates.length === recall_candidate_limit) return { query, candidates, more: true };
      candidates.push({ ref: passage.ref, text: part.value });
      next.push(passage);
    }
    passages = next;
  }
  return { query, candidates, more };
}

export function list_personal_candidates(db: DatabaseSync, input_ref: string, binding?: PersonalBinding): PersonalCandidates | null {
  if (!is_personal_input(db, input_ref)) return null;
  const query = String(db.prepare("SELECT payload_json->>'$.text' text FROM inbox_events WHERE id=?").get(input_ref)?.text);
  return { input_ref, ...list_recall_candidates(db, query, binding, input_ref) };
}

// Rebuild the bounded set inside the final read. Revoked or revised candidates must not
// affect either the matches or the reported coverage. Only aggregate flags leave Core.
function get_current_ranking(db: DatabaseSync, query: string, binding: PersonalBinding | undefined,
  scored?: PersonalRanking["scored"], active?: string) {
  const batch = scored && list_recall_candidates(db, query, binding, active);
  const current = new Map<string, Set<string>>();
  for (const { ref, text } of batch?.candidates ?? []) {
    const passages = current.get(ref) ?? new Set<string>();
    passages.add(text);
    current.set(ref, passages);
  }
  const matches = new Map<string, string>();
  let valid = 0;
  // Scores are sorted highest first. Only the best matching passage per source is displayed.
  for (const { ref, text, match } of scored ?? []) {
    if (!current.get(ref)?.delete(text)) continue;
    valid++;
    if (match && !matches.has(ref)) matches.set(ref, text);
  }
  const scoring = !valid ? "unavailable" : valid < (batch?.candidates.length ?? 0) ? "partial" : "complete";
  return { matches, scoring, candidate_limit: batch?.more ?? false } as const;
}

function apply_recall_coverage(page: PersonalMemory | PersonalRecall, ranking: ReturnType<typeof get_current_ranking>) {
  const { scoring, candidate_limit } = ranking;
  page.retrieval = scoring === "unavailable" ? "literal" : "literal_and_sentence_embedding";
  page.coverage = { scoring, candidate_limit, more_matches: page.more };
  page.more ||= candidate_limit || scoring === "partial";
}

function merge_matches<T>(literal: T[], ranked: T[], key: (value: T) => string) {
  const unique = new Map<string, T>();
  for (const item of [...literal.slice(0, 3), ...ranked, ...literal.slice(3)]) {
    if (!unique.has(key(item))) unique.set(key(item), item);
  }
  return [...unique.values()];
}

function merge_recall_records(literal: MemoryRecord[], ranked: Map<string, MemoryRecord>) {
  return merge_matches(literal, [...ranked.values()], item => item.event_ref)
    .map(item => ranked.get(item.event_ref) ?? item);
}

// Reopen every candidate under the current grant. Scores never authorize a read.
function apply_personal_ranking(db: DatabaseSync, binding: PersonalBinding | undefined, snapshot: PersonalMemory,
  matches: Map<string, string>, terms: string[]) {
  const reader = create_record_reader(db, binding);
  const current = db.prepare(`${current_memory} AND r.id=?`);
  const records = new Map<string, MemoryRecord>();
  const memories: PersonalMemory["memories"] = [];
  for (const [ref, text] of matches) {
    const row = current.get(ref);
    if (row) {
      const item = get_memory(row, reader);
      if (item) memories.push(item);
    } else {
      const original = reader.get_source(ref);
      if (original) records.set(ref, quote_record(original, text));
    }
  }
  const merged = merge_recall_records(snapshot.records, records);
  const selected = new Set(merged.slice(0, 6).map(item => item.event_ref));
  const related = snapshot.memories.filter(item => matches_memory(item, terms));
  // A matching original can have a newer attribution whose wording is unrelated to the query.
  const linked = db.prepare(`${current_memory} AND (r.content_json->>'$.correction.event_ref' IN (SELECT value FROM json_each(:refs))
    OR EXISTS (SELECT 1 FROM json_each(r.content_json, '$.source_refs')
      WHERE value IN (SELECT value FROM json_each(:refs)) UNION ALL SELECT 1 FROM json_each(r.content_json, '$.counterexample_refs')
      WHERE value IN (SELECT value FROM json_each(:refs)))) ORDER BY r.created_at DESC,r.rowid DESC`);
  const revisions: PersonalMemory["memories"] = [];
  for (const row of linked.iterate({ refs: JSON.stringify([...selected]) })) {
    const item = get_memory(row, reader);
    if (item) revisions.push(item);
    if (revisions.length > 6) break;
  }
  const notes = merge_matches(revisions, [...related, ...memories, ...snapshot.memories], item => item.record_ref);
  snapshot.records = merged.slice(0, 6);
  snapshot.memories = notes.slice(0, 6);
  snapshot.more ||= merged.length > 6 || notes.length > 6;
}

function build_personal_memory_terms(text: string) {
  const phrases = [...new Set(text.toLowerCase().match(/[a-z][a-z0-9._-]+|[\p{Script=Han}]{2,}/gu))];
  // Keep whole phrases and symbols, then add words that can match inside a Han sentence.
  const terms = new Set(phrases.slice(0, 8));
  for (const phrase of phrases) {
    if (!/\p{Script=Han}/u.test(phrase)) continue;
    for (const { segment, isWordLike } of memory_segmenter.segment(phrase)) {
      if (isWordLike && segment.length > 1) terms.add(segment);
      if (terms.size >= 24) return [...terms];
    }
  }
  return [...terms];
}

export function get_personal_memory(db: DatabaseSync, active: string, binding?: PersonalBinding, previous?: unknown, ranking?: PersonalRanking) {
  if (!is_personal_input(db, active)) return;
  // Earlier tool messages in this input may still quote the original snapshot.
  const saved = get_saved_personal_memory(previous);
  if (saved) return can_read_personal_memory(db, saved, binding) ? saved : null;
  const input = db.prepare("SELECT payload_json->>'$.text' text,received_at FROM inbox_events WHERE id=?").get(active)!;
  const text = String(input.text);
  const user_text = restore_user_message(text).text;
  const terms = build_personal_memory_terms(text);
  const note_terms = user_text && is_entry_timing_review_query(user_text) ? [...terms, ...entry_timing_terms] : terms;
  const snapshot = list_memory(db, binding, terms, 6, active, note_terms);
  const current = get_current_ranking(db, text, binding, ranking?.input_ref === active ? ranking.scored : undefined, active);
  if (current.scoring !== "unavailable") apply_personal_ranking(db, binding, snapshot, current.matches, note_terms);
  apply_recall_coverage(snapshot, current);
  const period_query = !!user_text && is_entry_period_query(user_text);
  const window = period_query ? get_entry_window(user_text, Number(input.received_at)) : get_entry_window(text, Date.now());
  if (window?.time_zone) {
    const { entry_periods } = get_entry_review(db, window, true);
    if (entry_periods) snapshot.entry_periods = entry_periods;
  } else if (window) snapshot.entry_review = get_entry_review(db, window, true);
  // The authorized read succeeded even if no saved notes or matching originals exist.
  return snapshot;
}

function is_personal_entry_review_current(db: DatabaseSync, saved: PersonalMemory) {
  return (!saved.entry_review || isDeepStrictEqual(saved.entry_review, get_entry_review(db, saved.entry_review, true)))
    && (!saved.entry_periods || isDeepStrictEqual(saved.entry_periods, get_entry_review(db, saved.entry_periods, true).entry_periods));
}

export function can_read_personal_memory(db: DatabaseSync, saved: PersonalMemory, binding?: PersonalBinding) {
  if (!is_personal_entry_review_current(db, saved)) return false;
  const reader = create_record_reader(db, binding);
  const current = db.prepare(`${current_memory} AND r.id=? AND r.revision=?`);
  return saved.memories.every(item => {
    const row = current.get(item.record_ref, item.revision);
    return !!row && isDeepStrictEqual(item, get_memory(row, reader));
  }) && saved.records.every(reader.is_current_record);
}

export function can_read_personal_memory_sources(db: DatabaseSync, saved: PersonalMemory, binding?: PersonalBinding) {
  if (!is_personal_entry_review_current(db, saved)) return false;
  const reader = create_record_reader(db, binding);
  return saved.records.every(reader.is_current_record) && saved.memories.every(item =>
    isDeepStrictEqual(item.sources, reader.list_sources(item.sources.map(source => source.event_ref)))
    && isDeepStrictEqual(item.counterexamples, reader.list_sources(item.counterexamples.map(source => source.event_ref)))
    && (!item.correction || reader.is_current_record(item.correction)));
}

function link_source(source: MemoryRecord) {
  return { ...source, source_path: `${personal_source_path}?event_ref=${source.event_ref}` };
}

const personal = personal_binding.optional();
const recall_request = recall_query.extend({ personal });
const search_request = recall_request.extend({
  scored: recall_ranking.optional(),
});

// Reopen ranked candidates inside this read transaction. Compare the scored text and use only current grants and revisions.
function search_personal_recall(db: DatabaseSync, { q, limit, personal, scored }: z.infer<typeof search_request>): PersonalRecall {
  const query = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "iu");
  const reader = create_record_reader(db, personal);
  const ranking = get_current_ranking(db, q, personal, scored);
  const literal = reader.search_full_text(query, limit);
  const literal_refs = new Set(literal.map(item => item.event_ref));
  const semantic = new Map<string, MemoryRecord>();
  for (const [ref, text] of ranking.matches) {
    const original = reader.get_source(ref);
    if (!original) continue;
    const literal_match = query.exec(original.text);
    if (literal_match) literal_refs.add(ref);
    semantic.set(ref, literal_match ? build_excerpt(original, literal_match.index) : quote_record(original, text));
  }
  const records = merge_recall_records(literal, semantic).map(item => {
    const matches: PersonalRecall["records"][number]["matches"] = [];
    if (literal_refs.has(item.event_ref)) matches.push("literal");
    if (semantic.has(item.event_ref)) matches.push("semantic");
    return { ...link_source(item), matches };
  });

  function matches_source({ event_ref }: MemoryRecord) {
    if (semantic.has(event_ref)) return true;
    const original = reader.get_source(event_ref);
    return !!original && query.test(original.text);
  }
  const memories: PersonalRecall["memories"] = [];
  for (const row of db.prepare(`${current_memory} ORDER BY r.created_at DESC,r.rowid DESC`).iterate()) {
    const item = get_memory(row, reader);
    if (!item) continue;
    const matches: PersonalRecall["memories"][number]["matches"] = [];
    if (query.test(item.text)) matches.push("literal");
    if (ranking.matches.has(item.record_ref)) matches.push("semantic");
    if (item.sources.some(matches_source) || (item.correction && matches_source(item.correction))) matches.push("source");
    if (item.counterexamples.some(matches_source)) matches.push("counterexample");
    if (!matches.length) continue;
    const { correction, ...memory } = item;
    memories.push({ ...memory, matches, sources: item.sources.map(link_source), counterexamples: item.counterexamples.map(link_source),
      ...(correction && { correction: link_source(correction) }) });
    if (memories.length > limit) break;
  }
  const page: PersonalRecall = { retrieval: "literal", records: records.slice(0, limit),
    memories: memories.slice(0, limit), more: records.length > limit || memories.length > limit };
  apply_recall_coverage(page, ranking);
  return page;
}

export function record_personal_memory(db: DatabaseSync, personal: PersonalBinding | undefined, edit: z.infer<typeof memory_edit>,
  correction?: z.infer<typeof memory_correction_source>) {
  const reader = create_record_reader(db, personal);
  const prior = edit.action === "create" ? null : edit.record_ref;
  let revision = 1;
  let content = edit;
  if (edit.action !== "create") {
    const row = db.prepare(`${current_memory} AND r.id=?`).get(prior);
    if (!row || row.revision !== edit.expected_revision) return "conflict" as const;
    const previous = get_memory(row, reader);
    if (!previous) return "unavailable" as const;
    revision = previous.revision + 1;
    if (edit.action === "replace") content = { ...edit,
      expires_at_ms: edit.expires_at_ms === undefined ? previous.expires_at_ms : edit.expires_at_ms,
      source_refs: edit.source_refs ?? previous.sources.map(item => item.event_ref),
      counterexample_refs: edit.counterexample_refs ?? previous.counterexamples.map(item => item.event_ref) };
  }
  if (content.action !== "delete" && !reader.list_sources([...(content.source_refs ?? []), ...(content.counterexample_refs ?? [])])) {
    return "unavailable" as const;
  }
  const record_ref = randomUUID();
  db.prepare(`INSERT INTO context_records(id,kind,source,scope_json,supersedes_id,revision,content_json,schema_version,created_at)
    VALUES (?,'memory','personal_http','{"kind":"personal"}',?,?,?,1,?)`)
    .run(record_ref, prior, revision, JSON.stringify({ ...content, correction }), Date.now());
  return { record_ref, revision };
}

export const personal_memory_operations = {
  list_recall_candidates: define_operation("read", recall_request, (db, { q, personal }) =>
    list_recall_candidates(db, q, personal)),
  search_personal_recall: define_operation("read", search_request, search_personal_recall),
  get_personal_source: define_operation("read", z.strictObject({ personal, event_ref: z.uuid() }), (db, { personal, event_ref }) =>
    create_record_reader(db, personal).get_source(event_ref) ?? null),
  list_personal_memory: define_operation("read", memory_query.extend({ personal }), (db, { personal, q, limit }) =>
    list_memory(db, personal, q ? [q.toLowerCase()] : [], limit)),
  record_personal_memory: define_operation("write", z.strictObject({ personal, edit: memory_edit }),
    (db, { personal, edit }) => record_personal_memory(db, personal, edit)),
};

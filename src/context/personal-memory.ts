import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { restore_user_message } from "../adapters/http/protocol.js";
import { personal_binding, type PersonalBinding } from "../contracts/personal.js";
import { memory_edit, memory_query, memory_record, type PersonalMemory } from "../contracts/personal-memory.js";
import { define_operation } from "../store/db-operation.js";
import { get_entry_review, get_entry_window } from "./entry-review.js";
import { get_dialogue_access } from "./dialogue-access.js";
import { get_personal_access, get_saved_personal_memory, is_personal_input } from "./personal.js";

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
      AND NOT EXISTS (SELECT 1 FROM study_analyses sa WHERE sa.event_ref=e.id)
      AND ((${general.filter}) OR (c.kind='session' AND s.status='active' AND t.status<>'archived'
        AND (${session.input}) AND (e.source<>'http' OR json_type(e.payload_json,'$.target') IS NULL)))`;
  const by_id = db.prepare(`${records} AND e.id=:ref`);
  function get_record(row: ReturnType<typeof by_id.get>, terms: string[] = []) {
    if (!row || typeof row.text !== "string") return;
    const text = row.origin === "http" ? restore_user_message(row.text).text : row.text;
    if (!text) return;
    const index = terms.length ? terms.map(term => text.toLowerCase().indexOf(term)).find(i => i >= 0) : 0;
    if (index === undefined) return;
    const start = Math.max(0, index - 80);
    const excerpt = text.slice(start, start + 480).toWellFormed();
    return memory_record.parse({ ...row, text: excerpt, partial: excerpt !== text });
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
  function search_records(terms: string[], limit: number, active?: string) {
    const matches = [];
    const query = db.prepare(`${records} AND (:active IS NULL OR e.id<>:active)
      AND (:terms='[]' OR EXISTS (SELECT 1 FROM json_each(:terms) WHERE instr(lower(e.payload_json->>'$.text'),value)>0))
      ORDER BY e.received_at DESC,e.id DESC`);
    for (const row of query.iterate({ ...params, active: active ?? null, terms: JSON.stringify(terms) })) {
      const record = get_record(row, terms);
      if (record) matches.push(record);
      if (matches.length > limit) break;
    }
    return matches;
  }
  return { list_sources, search_records };
}

const current_memory = `SELECT r.id record_ref,r.revision,r.content_json,r.created_at created_at_ms
  FROM context_records r WHERE r.kind='memory' AND r.source='personal_http' AND r.session_id IS NULL
    AND r.account_id IS NULL AND r.content_json->>'$.action'<>'delete'
    AND NOT EXISTS (SELECT 1 FROM context_records n WHERE n.supersedes_id=r.id)`;
const row_schema = z.object({ record_ref: z.uuid(), revision: z.int(), created_at_ms: z.int(), content_json: z.string() });
function get_memory(row: unknown, reader: ReturnType<typeof create_record_reader>) {
  const { content_json, ...identity } = row_schema.parse(row);
  const edit = memory_edit.parse(JSON.parse(content_json));
  if (edit.action === "delete") return;
  const sources = reader.list_sources(edit.source_refs ?? []);
  const counterexamples = reader.list_sources(edit.counterexample_refs ?? []);
  if (!sources || !counterexamples) return;
  return { ...identity, kind: edit.kind, text: edit.text, sources, counterexamples };
}

function list_memory(db: DatabaseSync, binding: PersonalBinding | undefined, terms: string[], limit: number, active?: string): PersonalMemory {
  const reader = create_record_reader(db, binding);
  const memories: PersonalMemory["memories"] = [];
  const background: PersonalMemory["memories"] = [];
  for (const row of db.prepare(`${current_memory} ORDER BY r.created_at DESC,r.rowid DESC`).iterate()) {
    const item = get_memory(row, reader);
    if (!item) continue;
    const matches = !terms.length || [item, ...item.sources, ...item.counterexamples]
      .some(value => terms.some(term => value.text.toLowerCase().includes(term)));
    if (matches) memories.push(item);
    else if (active && background.length <= limit) background.push(item);
    if (memories.length > limit) break;
  }
  // An older matching judgment can outrank recent unrelated notes.
  memories.push(...background);
  const records = active && !terms.length ? [] : reader.search_records(terms, limit, active);
  return { memories: memories.slice(0, limit), records: records.slice(0, limit), more: memories.length > limit || records.length > limit };
}

export function get_personal_memory(db: DatabaseSync, active: string, binding?: PersonalBinding, previous?: unknown) {
  if (!is_personal_input(db, active)) return;
  // Earlier tool messages in this input may still quote the original snapshot.
  const saved = get_saved_personal_memory(previous);
  if (saved) return can_read_personal_memory(db, saved, binding) ? saved : null;
  const text = String(db.prepare("SELECT payload_json->>'$.text' text FROM inbox_events WHERE id=?").get(active)?.text);
  const terms = text.toLowerCase().match(/[a-z][a-z0-9._-]+|[\p{Script=Han}]{2,}/gu) ?? [];
  const snapshot = list_memory(db, binding, [...new Set(terms)].slice(0, 8), 6, active);
  const window = get_entry_window(text, Date.now());
  if (window) snapshot.entry_review = get_entry_review(db, window, true);
  if (snapshot.entry_review || snapshot.memories.length || snapshot.records.length) return snapshot;
}

export function can_read_personal_memory(db: DatabaseSync, saved: PersonalMemory, binding?: PersonalBinding) {
  const reader = create_record_reader(db, binding);
  const current = db.prepare(`${current_memory} AND r.id=? AND r.revision=?`);
  if (saved.entry_review && !isDeepStrictEqual(saved.entry_review, get_entry_review(db, saved.entry_review, true))) return false;
  return saved.memories.every(item => {
    const row = current.get(item.record_ref, item.revision);
    return !!row && isDeepStrictEqual(item, get_memory(row, reader));
  }) && !!reader.list_sources(saved.records.map(record => record.event_ref));
}

const personal = personal_binding.optional();
export const personal_memory_operations = {
  list_personal_memory: define_operation("read", memory_query.extend({ personal }), (db, { personal, q, limit }) =>
    list_memory(db, personal, q ? [q.toLowerCase()] : [], limit)),
  record_personal_memory: define_operation("write", z.strictObject({ personal, edit: memory_edit }), (db, { personal, edit }) => {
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
        source_refs: edit.source_refs ?? previous.sources.map(item => item.event_ref),
        counterexample_refs: edit.counterexample_refs ?? previous.counterexamples.map(item => item.event_ref) };
    }
    if (content.action !== "delete" && !reader.list_sources([...(content.source_refs ?? []), ...(content.counterexample_refs ?? [])])) {
      return "unavailable" as const;
    }
    const record_ref = randomUUID();
    db.prepare(`INSERT INTO context_records(id,kind,source,scope_json,supersedes_id,revision,content_json,schema_version,created_at)
      VALUES (?,'memory','personal_http','{"kind":"personal"}',?,?,?,1,?)`)
      .run(record_ref, prior, revision, JSON.stringify(content), Date.now());
    return { record_ref, revision };
  }),
};

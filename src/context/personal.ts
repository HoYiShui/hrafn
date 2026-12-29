import { personal_memory, type PersonalMemory } from "../contracts/personal-memory.js";
import { can_read_personal_memory, can_read_personal_memory_sources } from "./personal-memory.js";
import { get_dialogue_metadata, get_shared_questions } from "./paired-dialogue.js";
import { personal_study_source, personal_study_summary, type PersonalStudySummary, type StudySource } from "../contracts/study.js";
import { are_study_reads_current, can_read_studies, list_personal_studies } from "../research/tasks.js";
import { get_personal_watch_summary } from "./personal-watch.js";
import { personal_watch_summary } from "../contracts/personal-watch.js";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { api_principal } from "../adapters/http/protocol.js";
import { can_access_telegram, type TelegramAccess } from "../adapters/telegram/protocol.js";
import { get_active_envelope, personal_binding, personal_turns, type PersonalBinding, type PersonalTurns } from "../contracts/personal.js";
import { session_messages_request, type SessionMessage, type SessionMessagesPage } from "../contracts/session-dialogue.js";
import { max_api_response_bytes } from "../contracts/session-history.js";
import { client_result_columns, client_result_joins, project_client_result } from "../runtime/client-scopes.js";
import { define_operation } from "../store/db-operation.js";
import { can_accept_telegram } from "../store/telegram-config.js";

import { get_personal_main } from "../store/personal-conversations.js";
import { regular_conversation } from "../store/side-chat-access.js";

export const binding_epoch = randomUUID();
const name = "个人助手";
const principal = JSON.stringify(api_principal);
export function resolve_personal_binding(binding?: [string, string, string], telegram?: TelegramAccess): PersonalBinding | undefined {
  if (!binding || !telegram) return;
  const [bot, chat_id, user_id] = binding;
  if (chat_id.startsWith("-") && telegram.source === `telegram:${bot}` && can_access_telegram(telegram, chat_id, user_id)) {
    return { source: telegram.source, chat_id, user_id };
  }
}

function authorized(db: DatabaseSync, binding?: PersonalBinding) {
  if (binding && can_accept_telegram(db, binding.source, binding.chat_id, binding.user_id)) return binding;
}

const desktop = `(e.source='http' AND e.principal_json=:principal AND json_type(e.payload_json,'$.target') IS NULL)`;
const forum = `(e.source=:source AND e.principal_json=:sender AND e.payload_json->>'$.target.channel'='telegram'
  AND e.payload_json->>'$.target.chat_id'=:chat AND e.payload_json->>'$.target.topic.kind'='general')`;
const forum_reply = `o.status='sent' AND o.target_snapshot_json=e.payload_json->'target' AND o.view_id IS NULL
  AND o.delivery_result_json->>'kind'='sent' AND o.result_remote_message_id GLOB '[1-9]*'
  AND o.result_remote_message_id NOT GLOB '*[^0-9]*' AND e.processing_json->>'kind'='general'
  AND e.processing_json->>'$.outcome.kind'='reply' AND e.semantic_status='processed'`;
const text_input = `e.kind='user_message' AND json_type(e.payload_json,'$.text')='text'`;
const from_general = `FROM conversation_scopes c JOIN inbox_events e ON e.scope_id=c.id`;
export const http_personal_input_owner = `${from_general} WHERE c.kind='general' AND ${regular_conversation} AND ${text_input}
  AND e.source='http' AND e.principal_json=? AND json_type(e.payload_json,'$.target') IS NULL`;
export function get_personal_access(db: DatabaseSync, binding?: PersonalBinding) {
  const grant = authorized(db, binding);
  return { filter: `c.kind='general' AND ${regular_conversation} AND ${text_input} AND ${grant ? `(${desktop} OR ${forum})` : desktop}`,
    params: { principal, ...(grant && { source: grant.source, sender: JSON.stringify({ kind: "user", id: grant.user_id }), chat: grant.chat_id }) },
    grant };
}

export function personal_navigation(db: DatabaseSync, binding?: PersonalBinding, ref = get_personal_main(db)) {
  if (!ref) return;
  const scope = db.prepare(`SELECT c.id,c.created_at FROM conversation_scopes c WHERE c.kind='general' AND c.id=? AND ${regular_conversation}`).get(ref);
  if (!scope) return;
  const { filter, params } = get_personal_access(db, binding);
  const row = db.prepare(`SELECT max(e.received_at) latest, max(e.seq) latest_message_seq, max(e.semantic_status='pending' AND r.status='running' AND r.lease_expires_at>:now) busy
    ${from_general} LEFT JOIN agent_runs r ON r.id=e.run_id WHERE ${filter} AND c.id=:ref`).get({ ...params, ref, now: Date.now() });
  return { session_ref: z.uuid().parse(scope.id), name, activity: { latest_activity_ms: Number(row?.latest ?? scope.created_at),
    running: row?.busy === 1, awaiting_confirmation: false,
    ...(typeof row?.latest_message_seq === "number" && { latest_message_seq: row.latest_message_seq }) } };
}

export function list_archived_personal_conversations(db: DatabaseSync, active: string, binding?: PersonalBinding) {
  return db.prepare("SELECT id FROM conversation_scopes WHERE kind='general' AND id<>? ORDER BY rowid DESC").all(active)
    .flatMap(({ id }) => {
      const item = personal_navigation(db, binding, z.string().parse(id));
      return item ? [{ ...item, name: `${name} · ${item.session_ref.slice(0, 8)}` }] : [];
    });
}

const page_request = session_messages_request.pick({ before: true, limit: true })
  .extend({ personal: personal_binding.optional(), session_ref: z.uuid().optional() });
const message_row = z.object({ event_ref: z.uuid(), seq: z.int().positive(), request_id: z.string(), received_at_ms: z.int(), text: z.string() });
export const get_personal_messages = define_operation("read", page_request, (db, args): SessionMessagesPage | "item_too_large" | null => {
  const scope = db.prepare(`SELECT c.id FROM conversation_scopes c WHERE c.kind='general' AND c.id=? AND ${regular_conversation}`)
    .get(args.session_ref ?? get_personal_main(db) ?? null);
  if (!scope) return null;
  const session_ref = z.uuid().parse(scope.id);
  const { filter, params, grant } = get_personal_access(db, args.personal);
  const rows = db.prepare(`SELECT e.id event_ref,e.seq,e.source_event_id request_id,e.received_at received_at_ms,
    e.payload_json->'dialogue_parent' parent,e.payload_json->'forum_audience' IS NOT NULL shared,
    e.payload_json->>'text' question,e.source,(${forum_reply}) delivered,e.run_id,${client_result_columns}
    ${from_general} ${client_result_joins} WHERE ${filter} AND c.id=:session_ref AND e.seq<:before ORDER BY e.seq DESC LIMIT :count`)
    .all({ ...params, session_ref, before: args.before ?? Number.MAX_SAFE_INTEGER, count: args.limit + 1 });
  const page: SessionMessagesPage = { session_ref, name, ...(grant && { binding_epoch }), messages: [], next_before: null };
  let bytes = 512;
  for (const row of rows) {
    if (page.messages.length === args.limit) { page.next_before = page.messages.at(-1)!.seq; break; }
    const base = message_row.parse({ ...row, text: row.question });
    const tg = row.source !== "http";
    const result = tg && row.status && row.delivered !== 1
      ? { state: row.status === "queued" || row.status === "sending" ? "pending" as const : "unavailable" as const }
      : project_client_result(db, row, { event_ref: base.event_ref, personal: grant }, () => true);
    const message: SessionMessage = { ...base, session_ref, discussion: null, ...get_dialogue_metadata(row, ref => tg ||
      !!db.prepare(`SELECT 1 ${from_general} WHERE ${filter} AND c.id=:session_ref AND e.id=:ref AND e.source<>'http'`)
        .get({ ...params, session_ref, ref })),
      ...(tg && { origin: "telegram" as const, request_id: `tg-${base.event_ref}` }), result: result ?? { state: "unavailable" } };
    if (!tg && result?.state === "reply") {
      const links = get_study_links(db, base.event_ref, result.text);
      if (links.length) message.study_links = links;
    }
    bytes += Buffer.byteLength(JSON.stringify(message)) + 1;
    if (bytes > max_api_response_bytes) {
      if (!page.messages.length) return "item_too_large";
      page.next_before = page.messages.at(-1)!.seq;
      break;
    }
    page.messages.push(message);
  }
  page.messages.reverse();
  return page;
});

// Desktop may see completed turns from both channels. Forum requests receive only explicitly shared questions.
export function get_personal_turns(db: DatabaseSync, active: string, binding?: PersonalBinding, studies?: PersonalStudySummary, memory?: PersonalMemory): PersonalTurns | undefined {
  const { filter, params, grant } = get_personal_access(db, binding);
  if (!grant) return;
  const shared = get_shared_questions(db, active, grant);
  if (shared) return shared;
  const rows = db.prepare(`SELECT e.id event_ref,e.seq,e.source,e.payload_json->'dialogue_parent' parent,
    e.payload_json->>'text' question,o.content_json->>'text' reply
    ${from_general} JOIN inbox_events a ON a.id=:active AND a.scope_id=c.id AND a.seq>e.seq AND a.source='http'
      AND a.principal_json=:principal AND a.kind='user_message'
    ${client_result_joins} WHERE ${filter} AND e.processing_json->>'kind'='general' AND e.semantic_status='processed'
      AND ((e.source='http' AND o.status='sent' AND o.delivery_result_json->>'kind'='api_available'
        AND o.target_snapshot_json->>'input_ref'=e.id) OR (e.source<> 'http' AND ${forum_reply}))
    ORDER BY e.id IS (a.payload_json->>'$.dialogue_parent.event_ref') DESC,e.seq DESC LIMIT 6`).all({ ...params, active });
  if (!rows.some(row => row.source !== "http")) return;
  const forum_refs = new Set(rows.filter(row => row.source !== "http").map(row => String(row.event_ref)));
  return personal_turns.parse(rows.sort((a, b) => Number(a.seq) - Number(b.seq)).filter(row => row.source !== "http" || can_replay_personal_turn(db, String(row.event_ref), studies, memory, forum_refs))
    .map(({ source, parent, ...turn }) => ({ ...turn, ...get_dialogue_metadata({ parent }, ref => source !== "http" || forum_refs.has(ref)),
      origin: source === "http" ? "desktop" : "telegram", audience: source === "http" ? "private" : "forum" })));
}

export function is_personal_input(db: DatabaseSync, active: string) {
  return !!db.prepare(`SELECT 1 ${http_personal_input_owner} AND e.id=?`).get(principal, active);
}

function get_saved_studies(request_json: string) {
  const envelope = get_active_envelope(request_json);
  if (envelope && typeof envelope === "object" && "study_summary" in envelope) {
    return personal_study_summary.parse(envelope.study_summary);
  }
}

export function get_saved_personal_memory(previous: unknown) {
  const envelope = typeof previous === "string" ? get_active_envelope(previous) : undefined;
  if (envelope && typeof envelope === "object" && "personal_memory" in envelope) {
    return personal_memory.parse(envelope.personal_memory);
  }
}

export function get_personal_study_summary(db: DatabaseSync, active: string, previous: unknown) {
  if (!is_personal_input(db, active)) return;
  // Keep the same sources for prior assistant/tool messages within this input.
  const saved = typeof previous === "string" ? get_saved_studies(previous) : undefined;
  if (!saved) return list_personal_studies(db);
  return are_study_reads_current(db, saved.studies) ? saved : null;
}

function get_answer_request(db: DatabaseSync, event_ref: string) {
  const row = db.prepare(`SELECT m.request_json FROM inbox_events e
    JOIN tool_calls t ON t.id=e.processing_json->>'tool_call_ref' AND t.input_id=e.id
    JOIN model_calls m ON m.id=t.model_call_id WHERE e.id=? AND e.source='http'`).get(event_ref);
  if (typeof row?.request_json === "string") return row.request_json;
}

function get_answer_studies(db: DatabaseSync, event_ref: string) {
  const request = get_answer_request(db, event_ref);
  if (request) return get_saved_studies(request);
}

export function can_read_personal_reply(db: DatabaseSync, event_ref: string, binding?: PersonalBinding) {
  const request = get_answer_request(db, event_ref);
  if (!request) return true;
  const studies = get_saved_studies(request);
  if (studies && !can_read_studies(db, studies)) return false;
  const envelope = get_active_envelope(request);
  if (!envelope || typeof envelope !== "object") return true;
  if ("personal_memory" in envelope) {
    const memory = personal_memory.safeParse(envelope.personal_memory);
    // A historical answer can describe an older revision while its original sources remain readable.
    if (!memory.success || !can_read_personal_memory_sources(db, memory.data, binding)) return false;
  }
  if (!("personal_history" in envelope)) return true;
  const saved = personal_turns.safeParse(envelope.personal_history);
  if (!saved.success) return false;
  const sources = saved.data.filter(turn => turn.origin === "telegram");
  if (!sources.length) return true;
  const { grant } = get_personal_access(db, binding);
  if (!grant) return false;
  const source = db.prepare(`SELECT 1 ${from_general} ${client_result_joins}
    WHERE c.kind='general' AND ${forum} AND ${forum_reply} AND e.id=:event_ref AND c.id=(SELECT scope_id FROM inbox_events WHERE id=:answer)
      AND e.seq=:seq AND e.payload_json->>'text'=:question AND o.content_json->>'text'=:reply`);
  const params = { source: grant.source, sender: JSON.stringify({ kind: "user", id: grant.user_id }), chat: grant.chat_id, answer: event_ref };
  return sources.every(({ event_ref, seq, question, reply }) => !!source.get({ ...params, event_ref, seq, question, reply }));
}

export function can_delegate_study(db: DatabaseSync, key: Omit<StudySource, "revision"> & { revision?: number },
  { personal_ref, source_ref }: z.infer<typeof personal_study_source>) {
  const matches = (s: StudySource) => s.session_ref === key.session_ref && s.task_ref === key.task_ref
    && (key.revision === undefined || s.revision === key.revision);
  if (source_ref === "today") {
    return !!db.prepare("SELECT 1 FROM conversation_scopes WHERE kind='general' AND id=?").get(personal_ref)
      && list_personal_studies(db).studies.some(matches);
  }
  const row = db.prepare(`SELECT e.seq ${http_personal_input_owner} AND e.scope_id=? AND e.id=?`)
    .get(principal, personal_ref, source_ref);
  if (!row) return false;
  const page = get_personal_messages.run(db, { session_ref: personal_ref, limit: 1, before: Number(row.seq) + 1 });
  return !!page && page !== "item_too_large" && page.messages.some(message => message.event_ref === source_ref && message.study_links?.some(matches));
}

// A quoted identifier only selects among that answer's sources. It cannot grant access.
function get_study_links(db: DatabaseSync, event_ref: string, text: string) {
  const cited = new Set(text.toLowerCase().match(/\b[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}\b/g));
  if (!cited.size) return [];
  const saved = get_answer_studies(db, event_ref);
  return (saved?.studies ?? []).filter(item => cited.has(item.task_ref)
    && can_read_studies(db, { studies: [item], more: [] }))
    .map(({ session_ref, task_ref, revision, instruments, interval, start_ms, end_ms }) =>
      ({ session_ref, task_ref, revision, instruments, interval, start_ms, end_ms }));
}

// Replies may quote any of their inputs. Keep the source checks transitive across turns.
export function can_replay_personal_turn(db: DatabaseSync, event_ref: string, current?: PersonalStudySummary,
  memory?: PersonalMemory, forum_refs?: ReadonlySet<string>) {
  const request = get_answer_request(db, event_ref);
  if (!request) return true;
  const envelope = get_active_envelope(request);
  if (envelope && typeof envelope === "object" && "personal_history" in envelope) {
    const prior = personal_turns.safeParse(envelope.personal_history);
    if (!prior.success || prior.data.some(turn => turn.origin === "telegram" && !forum_refs?.has(turn.event_ref))) return false;
  }
  if (envelope && typeof envelope === "object" && "personal_memory" in envelope) {
    const prior = personal_memory.parse(envelope.personal_memory);
    if (prior.entry_review && !isDeepStrictEqual(prior.entry_review, memory?.entry_review)) return false;
    if (prior.entry_periods && !isDeepStrictEqual(prior.entry_periods, memory?.entry_periods)) return false;
    if (prior.memories.some(old => !memory?.memories.some(item => item.record_ref === old.record_ref && item.revision === old.revision))
      || prior.records.some(old => !memory?.records.some(item => item.event_ref === old.event_ref))) return false;
  }
  const saved = get_saved_studies(request);
  return !saved || saved.studies.every(old => current?.studies.some(item =>
    item.task_ref === old.task_ref && item.session_ref === old.session_ref && item.revision === old.revision));
}

export function personal_context_current(db: DatabaseSync, active: string, request_json: string, binding?: PersonalBinding) {
  const envelope = get_active_envelope(request_json);
  const message = z.object({ input_ref: z.literal(active), active: z.literal(true), personal_history: z.unknown().optional(),
    personal_memory: personal_memory.optional(), watch_summary: personal_watch_summary.optional(), study_summary: personal_study_summary.optional() }).safeParse(envelope);
  if (!message.success) return !envelope || typeof envelope !== "object" ||
    !("personal_memory" in envelope || "personal_history" in envelope || "watch_summary" in envelope || "study_summary" in envelope);
  const { personal_history, watch_summary, study_summary, personal_memory: memory } = message.data;
  if (memory && (!is_personal_input(db, active) || !can_read_personal_memory(db, memory, binding))) return false;
  if (study_summary && (!is_personal_input(db, active) || !are_study_reads_current(db, study_summary.studies))) return false;
  if (personal_history !== undefined && !isDeepStrictEqual(personal_history, get_personal_turns(db, active, binding, study_summary, memory))) return false;
  if (watch_summary?.observations.length) {
    const current = get_personal_watch_summary(db, active, watch_summary);
    if (!current || watch_summary.observations.some(old => !current.observations.some(row =>
      row.watch_ref === old.watch_ref && row.revision === old.revision && row.session === old.session
      && row.status === old.status && row.capability === old.capability && isDeepStrictEqual(row.trigger, old.trigger)
      && (old.trigger.kind !== "chart_retest" || isDeepStrictEqual(row, old))
      && (!old.last_check || isDeepStrictEqual(row.last_check, old.last_check))))) return false;
  }
  return true;
}

import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { watch_registration_receipt } from "../contracts/conversation.js";
import { episode_evidence_source } from "../contracts/session-history.js";
import type { SessionHistoryQuery } from "../contracts/session-search.js";
import { market_watch_source } from "../contracts/watch.js";
import { current_follow_up, current_watch_input } from "../watch/lifecycle.js";
import { get_delivered_topic_proposal } from "../trading/proposal-views.js";
import { are_model_facts_current, build_episode_context, get_episode_evidence_content, get_episode_history_grants, get_recap_content,
  has_readable_recap_body, is_episode_evidence, is_session_recap } from "./episode-history.js";
import { can_reference_position_review } from "./position-review.js";
import { are_session_clarification_targets_current, get_clarification_effect_refs, get_legacy_memory_clarification,
  legacy_memory_notice, memory_clarification_question } from "./session-clarifications.js";
import { get_input_attribution_summary } from "./session-results.js";
import { get_session_history_result, is_session_history_snapshot_current, list_input_watch_registrations, type WatchCancellationBatch } from "./session-search.js";

const readable = `r.session_id=? AND r.account_id IS NULL AND (r.kind IN ('memory','summary','evidence','correction','attribution')
  OR (r.kind='receipt' AND r.source='discussion') OR r.kind='observation' OR ${is_session_recap} OR ${is_episode_evidence})`;
export const prior_user_discussion = `e.scope_id=a.scope_id AND a.kind='user_message' AND e.kind='user_message' AND e.seq<a.seq
  AND e.source=a.source AND e.principal_json=a.principal_json
  AND json_extract(e.payload_json,'$.target') IS json_extract(a.payload_json,'$.target')`;
const same_record_author = `e.scope_id=a.scope_id AND e.source=a.source AND e.principal_json IS a.principal_json
  AND (e.source='http' OR e.payload_json->>'$.target' IS a.payload_json->>'$.target')`;
const explicit_evidence_receipt = `e.kind='user_message' AND e.principal_json->>'$.kind'='user'
  AND r.kind IN ('evidence','correction') AND r.source='user' AND e.semantic_status='processed'
  AND e.payload_json->>'$.operation.kind'='command' AND e.payload_json->>'$.operation.command.kind'='record_evidence'
  AND e.processing_json->>'$.kind'='session_command' AND e.processing_json->>'$.result.state'='recorded'
  AND e.processing_json->>'$.result.session_ref'=r.session_id AND e.processing_json->>'$.result.input_ref'=e.id
  AND e.processing_json->>'$.result.record_ref'=r.id AND e.processing_json->>'$.result.revision'=r.revision`;
const speaker_fields = `CASE WHEN e.source='http' THEN 'http' WHEN e.source LIKE 'telegram:%' THEN 'telegram' END channel,
  (SELECT 'speaker-'||first.seq FROM inbox_events first WHERE first.scope_id=e.scope_id
    AND first.source=e.source AND first.principal_json=e.principal_json ORDER BY first.seq LIMIT 1) actor`;
const record_fields = `r.id record_ref,r.kind,r.source,r.revision,r.created_at created_at_ms,r.observed_at observed_at_ms,
  (SELECT id FROM context_records p WHERE p.id=r.supersedes_id AND p.session_id=r.session_id AND p.account_id IS NULL) supersedes_id,
  (SELECT id FROM context_records s WHERE s.supersedes_id=r.id AND s.session_id=r.session_id AND s.account_id IS NULL) successor_ref,
  CASE WHEN r.kind='recap' THEN r.content_json
    WHEN r.kind='attribution' OR ${is_episode_evidence} THEN 'null'
    WHEN length(r.content_json)<=4096 THEN r.content_json ELSE json_object('excerpt',substr(r.content_json,1,2048),'partial',1) END content_json`;

type ContextStatus = "current" | "legacy_memory_failure" | "stale";
type ContextValidation = {
  checking_memories: Set<string>;
  memory_statuses: Map<string, ContextStatus>;
  order_recovery?: { missing_memory_failure: boolean } | undefined;
};
const max_memory_context_depth = 64;

function create_context_validation(): ContextValidation {
  return { checking_memories: new Set(), memory_statuses: new Map() };
}

function is_model_memory_current(db: DatabaseSync, session: string, input_ref: string, record_ref: string,
  batch: WatchCancellationBatch | undefined, validation: ContextValidation) {
  const { checking_memories, memory_statuses, order_recovery } = validation;
  let status = memory_statuses.get(record_ref);
  if (status === undefined) {
    // Quoted replies use a worklist. Only Memory dependencies nest another context check.
    if (checking_memories.has(record_ref) || checking_memories.size >= max_memory_context_depth) return false;
    const call = db.prepare(`SELECT m.request_json,
        (r.error_json->>'$.kind' IS 'access_denied' AND r.error_json->>'$.model_call_ref' IS m.id) revoked
      FROM tool_calls t JOIN model_calls m ON m.id=t.model_call_id
      JOIN agent_steps step ON step.id=t.step_id JOIN agent_runs r ON r.id=step.run_id
      WHERE t.input_id=? AND t.tool_name='record_memory' AND t.status='succeeded' AND t.canonical_call_id IS NULL
        AND t.result_json->>'$.record_ref'=?`).get(input_ref, record_ref);
    const nested = order_recovery && { missing_memory_failure: false };
    checking_memories.add(record_ref);
    try {
      const current = !call || (call.revoked === 0 && are_session_contexts_current(db, session, input_ref,
        get_model_contexts(z.string().parse(call.request_json)), batch, { ...validation, order_recovery: nested }));
      status = !current ? "stale" : nested?.missing_memory_failure ? "legacy_memory_failure" : "current";
      memory_statuses.set(record_ref, status);
    } finally {
      checking_memories.delete(record_ref);
    }
  }
  if (order_recovery && status === "legacy_memory_failure") order_recovery.missing_memory_failure = true;
  return status !== "stale";
}

function prepare_model_record_queries(db: DatabaseSync) {
  // Only the edge from an explicit correction to its own predecessor can cite a replaced revision.
  const sources = db.prepare(`WITH RECURSIVE sources(id, own_predecessor) AS (
    SELECT :ref,0 UNION
    SELECT p.id,r.supersedes_id IS p.id AND r.kind='correction' AND p.kind IN ('evidence','correction')
      AND p.source='user' AND p.session_id=r.session_id AND EXISTS (
        SELECT 1 FROM inbox_events e JOIN inbox_events a ON a.id=p.content_json->>'$.input_ref'
        JOIN conversation_scopes c ON c.id=e.scope_id AND c.kind='session' AND c.session_id=r.session_id
        WHERE e.id=r.content_json->>'$.input_ref' AND ${same_record_author} AND a.kind='user_message' AND a.seq<e.seq
          AND ${explicit_evidence_receipt} AND e.payload_json->>'$.operation.command.args.kind'='correction'
          AND e.payload_json->>'$.operation.command.args.correction.kind'='replace'
          AND e.payload_json->>'$.operation.command.args.correction.record_ref'=p.id
          AND e.payload_json->>'$.operation.command.args.correction.expected_revision'=p.revision)
    FROM context_links l JOIN sources src ON src.id=l.source_record_id
    JOIN context_records r ON r.id=src.id AND r.kind<>'recap'
    JOIN context_records p ON p.id=l.target_record_id WHERE l.relation='derived_from'
  ) SELECT r.id record_ref,r.kind,r.source,r.session_id,r.account_id,r.scope_json,sources.own_predecessor,
      CASE WHEN r.kind='recap' THEN r.content_json END recap_json,r.content_json->>'$.input_ref' input_ref,
      (r.scope_json->>'$.binding_ref' IS NOT NULL OR r.scope_json->>'$.generation' IS NOT NULL
        OR r.scope_json->>'$.binding_generation' IS NOT NULL OR r.scope_json->>'$.read_grant_revision' IS NOT NULL) binding_scoped,
      (r.scope_json->>'$.scope_ref' IS NULL OR EXISTS (SELECT 1 FROM conversation_scopes c
        WHERE c.id=r.scope_json->>'$.scope_ref' AND c.session_id=r.session_id)) matching_scope,
      (SELECT 1 FROM context_records n WHERE n.supersedes_id=r.id) successor,
      CASE WHEN :active IS NULL OR r.content_json->>'$.input_ref' IS NULL THEN 1 ELSE EXISTS (
        SELECT 1 FROM inbox_events e JOIN inbox_events a ON a.id=:active
        JOIN conversation_scopes c ON c.id=a.scope_id AND c.kind='session' AND c.session_id=r.session_id
        WHERE e.id=r.content_json->>'$.input_ref' AND ${same_record_author}
          AND (e.seq<=a.seq OR (
            -- An explicit evidence command can invalidate an in-flight draft. Regeneration needs that exact receipt.
            a.kind='user_message' AND ${explicit_evidence_receipt}))) END readable_origin
    FROM sources JOIN context_records r ON r.id=sources.id`);
  const matching_binding = db.prepare(`SELECT 1 FROM account_bindings b JOIN json_each(?1) g ON g.key=b.account_id
    WHERE b.session_id=?2 AND b.status='active' AND b.closed_at IS NULL
      AND (json_extract(?3,'$.binding_ref') IS NULL OR json_extract(?3,'$.binding_ref')=b.id)
      AND (json_extract(?3,'$.generation') IS NULL OR json_extract(?3,'$.generation')=b.binding_generation)
      AND (json_extract(?3,'$.binding_generation') IS NULL OR json_extract(?3,'$.binding_generation')=b.binding_generation)
      AND (json_extract(?3,'$.read_grant_revision') IS NULL OR json_extract(?3,'$.read_grant_revision') IS g.value)`);
  return { sources, matching_binding };
}

function is_model_record_readable(db: DatabaseSync, session: string, record_ref: string, active?: string,
  batch?: WatchCancellationBatch, { sources, matching_binding } = prepare_model_record_queries(db),
  validation = create_context_validation()) {
  let grants: string | undefined;
  for (const row of sources.iterate({ ref: record_ref, active: active ?? null })) {
    if (row.session_id !== session || row.account_id !== null || row.matching_scope !== 1 || row.readable_origin !== 1
      || (row.successor && (row.binding_scoped === 1 || (row.record_ref !== record_ref && row.own_predecessor !== 1)))) return false;
    const ref = z.uuid().parse(row.record_ref);
    if (row.source === "position_review" && !can_reference_position_review(db, session, ref)) return false;
    if (row.binding_scoped === 1 && !matching_binding.get(grants ??= get_episode_history_grants(db, session), session, row.scope_json ?? null)) return false;
    if (typeof row.recap_json === "string" && !has_readable_recap_body(db, session,
      grants ??= get_episode_history_grants(db, session), ref, row.recap_json)) return false;
    if (row.kind === "memory" && row.source === "agent" && typeof row.input_ref === "string"
      && !is_model_memory_current(db, session, row.input_ref, ref, batch, validation)) return false;
  }
  return true;
}

function project_model_record(db: DatabaseSync, session: string, row: Record<string, SQLOutputValue>,
  grants?: string, active?: string, batch?: WatchCancellationBatch, validation?: ContextValidation) {
  if (row.kind === "recap" && typeof row.content_json === "string") {
    const recap = get_recap_content(db, session, grants ?? get_episode_history_grants(db, session),
      z.uuid().parse(row.record_ref), row.content_json, true);
    return recap ? { ...row, content_json: JSON.stringify(recap) } : undefined;
  }
  const source = episode_evidence_source.safeParse(row.source);
  if (typeof row.record_ref !== "string") return;
  if (row.kind === "attribution" && source.success) {
    return { ...row, content_json: JSON.stringify(get_episode_evidence_content(db, session,
      grants ?? get_episode_history_grants(db, session), row.record_ref, source.data)) };
  }
  if (!is_model_record_readable(db, session, row.record_ref, active, batch, undefined, validation)) return;
  return row;
}

export function get_readable_record(db: DatabaseSync, session: string, source: { record_ref: string; revision: number }, active?: string,
  batch?: WatchCancellationBatch, validation?: ContextValidation) {
  const row = db.prepare(`SELECT ${record_fields} FROM context_records r WHERE ${readable} AND r.id=? AND r.revision=?`)
    .get(session, source.record_ref, source.revision);
  return row && project_model_record(db, session, row, undefined, active, batch, validation);
}

export function is_input_memory_current(db: DatabaseSync, input_ref: string, tool_call_ref: string, batch?: WatchCancellationBatch,
  validation?: ContextValidation) {
  const row = db.prepare(`SELECT r.session_id,r.id record_ref,r.revision
    FROM tool_calls t JOIN tool_calls saved ON saved.id=coalesce(t.canonical_call_id,t.id)
      AND saved.tool_name=t.tool_name AND saved.input_id=t.input_id AND saved.args_json=t.args_json
      AND saved.args_digest=t.args_digest AND saved.status='succeeded' AND saved.canonical_call_id IS NULL
    JOIN inbox_events e ON e.id=t.input_id JOIN conversation_scopes c ON c.id=e.scope_id AND c.kind='session'
    JOIN trading_sessions s ON s.id=c.session_id JOIN agent_runs run ON run.id=e.run_id
    JOIN context_records r ON r.id=saved.result_json->>'$.record_ref' AND r.revision=saved.result_json->>'$.revision'
    WHERE t.id=? AND t.input_id=? AND t.tool_name='record_memory' AND t.status='succeeded'
      AND r.kind='memory' AND r.session_id=s.id AND r.content_json->>'$.input_ref'=e.id
      AND r.scope_json->>'$.system_version_ref' IS s.default_version_id
      AND NOT (run.error_json->>'$.kind' IS 'access_denied'
        AND (run.error_json->>'$.model_call_ref' IS t.model_call_id OR run.error_json->>'$.model_call_ref' IS saved.model_call_id))`)
    .get(tool_call_ref, input_ref);
  if (!row) return false;
  const source = model_memory_ref.parse(row);
  return get_readable_record(db, z.uuid().parse(row.session_id), source, input_ref, batch, validation)?.successor_ref === null;
}

const model_memory_ref = z.object({ record_ref: z.uuid(), revision: z.int().positive() });

const memory_failure_state = z.object({ saved: z.int().nonnegative(), failed: z.int().nonnegative(), unavailable: z.int().nonnegative() });

export function get_input_memory_failure(db: DatabaseSync, input_ref: string, batch?: WatchCancellationBatch,
  validation = create_context_validation()) {
  const attempts = db.prepare(`SELECT t.id,t.status,t.args_json->>'$.content' content FROM tool_calls t
    WHERE t.input_id=? AND t.tool_name='record_memory' AND t.status IN ('succeeded','failed') ORDER BY t.rowid DESC`).all(input_ref);
  const seen = new Set<string>();
  let saved = 0;
  let failed = 0;
  let unavailable = 0;
  for (const attempt of attempts) {
    const content = z.string().parse(attempt.content);
    if (seen.has(content)) continue;
    seen.add(content);
    if (attempt.status === "failed") failed++;
    else if (is_input_memory_current(db, input_ref, z.uuid().parse(attempt.id), batch, validation)) saved++;
    else unavailable++;
  }
  if (failed || unavailable) return { saved, failed, unavailable };
}

export function build_memory_failure_notice({ saved, failed, unavailable }: z.infer<typeof memory_failure_state>) {
  return [saved ? `本条输入已核实保存 ${saved} 项记忆。` : "",
    failed ? `本条输入有 ${failed} 项记忆保存请求未成功。` : "",
    unavailable ? `本条输入有 ${unavailable} 项记忆曾写入，当前无法核实有效保存。` : "",
    "请使用当前可读、未被替换的上下文记录及其准确版本重试。若依据只有本条消息，请先将其记录为证据。"].join("");
}

export function read_session_history(db: DatabaseSync, session: string, active: string, query: SessionHistoryQuery) {
  return get_session_history_result(db, session, active, query, get_readable_record);
}

const protected_record_snapshot = z.object({ record_ref: z.uuid(), revision: z.int().positive(), content_json: z.string() });
const scoped_record_snapshot = z.discriminatedUnion("kind", [protected_record_snapshot.extend({ kind: z.literal("recap") }),
  protected_record_snapshot.extend({ kind: z.literal("attribution"), source: episode_evidence_source })]);
const model_record_snapshot = protected_record_snapshot.extend({ successor_ref: z.uuid().nullable().optional() });
const context_snapshot = z.object({ records: z.array(z.unknown()).optional(), orders: z.unknown().optional(), fills: z.unknown().optional(),
  fact_snapshot_digests: z.unknown().optional(), history: z.array(z.object({ input_ref: z.uuid(), reply: z.string().nullable() })).optional(),
  clarifications: z.array(z.object({ clarification_ref: z.uuid(), clarification_json: z.string() })).optional() });
const clarification_question = z.object({ question: z.object({ content: z.string() }) });

export function is_recap_context_current(db: DatabaseSync, session: string, snapshot: unknown) {
  const context = context_snapshot.safeParse(snapshot);
  return (context.success && context.data.records ? context.data.records : [snapshot]).every(entry => {
    const record = scoped_record_snapshot.safeParse(entry);
    if (!record.success || (record.data.kind === "attribution" && record.data.content_json === "null")) return true;
    return get_readable_record(db, session, record.data)?.content_json === record.data.content_json;
  });
}

const model_snapshot = z.object({ context: z.unknown() });
const tool_context = z.object({ context_json: z.string() });
const model_messages = z.object({ messages: z.array(z.object({ role: z.string().optional(),
  content: z.union([z.string(), z.array(z.unknown())]) })) });
const tool_result = z.object({ type: z.literal("tool_result"), content: z.string(), tool_use_id: z.string().optional(),
  is_error: z.boolean().optional() });
const register_watch_use = z.object({ type: z.literal("tool_use"), name: z.literal("register_watch"), id: z.string() });

function get_tool_context(result: unknown): unknown[] {
  const value = tool_context.safeParse(result);
  return value.success ? [JSON.parse(value.data.context_json)] : [];
}

function get_model_contexts(request_json: string): unknown[] {
  const request = model_messages.safeParse(JSON.parse(request_json));
  if (!request.success) return [];
  const first = request.data.messages[0]?.content;
  if (typeof first !== "string" || !first.startsWith("{")) return [];
  const input = model_snapshot.safeParse(JSON.parse(first));
  const contexts = input.success ? [input.data.context] : [];
  const registrations: unknown[] = [];
  for (const [index, message] of request.data.messages.entries()) {
    if (typeof message.content === "string") continue;
    const previous = request.data.messages[index - 1];
    const registration_ids = new Set<string>();
    if (message.role === "user" && previous?.role === "assistant" && Array.isArray(previous.content)) {
      for (const block of previous.content) {
        const use = register_watch_use.safeParse(block);
        if (use.success) registration_ids.add(use.data.id);
      }
    }
    for (const block of message.content) {
      const result = tool_result.safeParse(block);
      if (!result.success) continue;
      const { content, tool_use_id, is_error } = result.data;
      const saved: unknown = JSON.parse(content);
      contexts.push(...get_tool_context(saved));
      if (!is_error && tool_use_id !== undefined && registration_ids.has(tool_use_id)) registrations.push(saved);
    }
  }
  if (registrations.length) contexts.push({ watch_registrations: registrations });
  return contexts;
}

const input_attribution_summary = z.strictObject({ facts: z.int().positive(), new_episodes: z.int().nonnegative() });
const reply_request = z.object({ session_id: z.uuid(), request_json: z.string(), memory_failure: memory_failure_state.optional(),
  memory_failure_absent: z.literal([0, 1]), revoked: z.literal([0, 1]), closed_clarifications: z.int().positive().nullable(),
  attribution: input_attribution_summary.nullable() });

function get_reply_request(db: DatabaseSync, input_ref: string) {
  const row = db.prepare(`SELECT c.session_id,m.request_json,e.processing_json->>'$.memory_failure' memory_failure,
    json_type(e.processing_json,'$.memory_failure') IS NULL memory_failure_absent,
    e.processing_json->>'$.closed_clarifications' closed_clarifications,e.processing_json->>'$.attribution' attribution,
    (r.error_json->>'$.kind' IS 'access_denied' AND r.error_json->>'$.model_call_ref' IS m.id) revoked FROM inbox_events e
    JOIN conversation_scopes c ON c.id=e.scope_id AND c.kind='session'
    JOIN agent_runs r ON r.id=e.run_id AND r.scope_id=e.scope_id
    JOIN tool_calls t ON t.id=e.processing_json->>'tool_call_ref' AND t.input_id=e.id
    JOIN model_calls m ON m.id=t.model_call_id WHERE e.id=? AND e.processing_json->>'kind'='session'`).get(input_ref);
  return row && reply_request.parse({ ...row,
    memory_failure: typeof row.memory_failure === "string" ? JSON.parse(row.memory_failure) : undefined,
    attribution: typeof row.attribution === "string" ? JSON.parse(row.attribution) : null });
}

function are_session_contexts_current(db: DatabaseSync, session: string, active: string, contexts: unknown[], batch?: WatchCancellationBatch,
  validation = create_context_validation()) {
  const { order_recovery } = validation;
  const read_record = (db: DatabaseSync, session: string, source: Parameters<typeof get_readable_record>[2], active: string) =>
    get_readable_record(db, session, source, active, batch, validation);
  const readable_discussion = db.prepare(`SELECT 1 FROM inbox_events a
    JOIN conversation_scopes c ON c.id=a.scope_id AND c.kind='session' AND c.session_id=?
    JOIN inbox_events e ON ${prior_user_discussion}
    WHERE a.id=? AND e.id=? AND e.semantic_status IN (?,?)`);
  const pending = contexts.map(snapshot => ({ active, snapshot }));
  const checked_replies = new Set<string>();
  for (const { active, snapshot } of pending) {
    if (typeof snapshot === "object" && snapshot !== null && "history_query" in snapshot
      && (!("input_ref" in snapshot) || snapshot.input_ref !== active)) return false;
    if (!is_session_history_snapshot_current(db, session, snapshot, read_record, batch)) return false;
    if (typeof snapshot === "object" && snapshot !== null && "watch_registrations" in snapshot) {
      const saved = z.array(watch_registration_receipt).safeParse(snapshot.watch_registrations);
      if (!saved.success) return false;
      const current = new Map(list_input_watch_registrations(db, session, active, batch)
        .map(({ watch_ref, revision }) => [watch_ref, revision]));
      if (saved.data.some(({ watch_ref, revision }) => current.get(watch_ref) !== revision)) return false;
    }
    const context = context_snapshot.safeParse(snapshot);
    const records = context.success && context.data.records ? context.data.records : [snapshot];
    for (const entry of records) {
      const saved = model_record_snapshot.safeParse(entry);
      if (!saved.success) continue;
      const current = read_record(db, session, saved.data, active);
      if (current?.content_json !== saved.data.content_json || current.successor_ref !== (saved.data.successor_ref ?? null)) return false;
    }
    if (!context.success) continue;
    if (!are_model_facts_current(db, session, context.data)) return false;
    const quoted = [];
    for (const { input_ref, reply } of context.data.history ?? []) {
      if (reply === null) continue;
      if (!readable_discussion.get(session, active, input_ref, "processed", "resolved")) return false;
      quoted.push(input_ref);
    }
    for (const { clarification_ref, clarification_json } of context.data.clarifications ?? []) {
      if (!readable_discussion.get(session, active, clarification_ref, "needs_clarification", "resolved")) return false;
      if (clarification_question.safeParse(JSON.parse(clarification_json)).success) quoted.push(clarification_ref);
    }
    // Each quoted reply uses its own input. Cancellation receipts stay bound to the outer batch.
    for (const input_ref of quoted) {
      if (checked_replies.has(input_ref)) continue;
      checked_replies.add(input_ref);
      const previous = get_reply_request(db, input_ref);
      if (previous?.session_id !== session || previous.revoked === 1) return false;
      const memory_failure = get_input_memory_failure(db, input_ref, batch, validation);
      if (!isDeepStrictEqual(previous.memory_failure, memory_failure)) {
        // Legacy replies could omit failed writes. A previously saved Memory that became unreadable still invalidates the dependency.
        if (!order_recovery || previous.memory_failure_absent !== 1 || !memory_failure?.failed || memory_failure.unavailable) return false;
        order_recovery.missing_memory_failure = true;
      }
      if (previous.attribution !== null && !isDeepStrictEqual(previous.attribution, get_input_attribution_summary(db, session, input_ref))) return false;
      pending.push(...get_model_contexts(previous.request_json).map(snapshot => ({ active: input_ref, snapshot })));
    }
  }
  return true;
}

export function is_session_context_result_current(db: DatabaseSync, session: string, active: string, result: unknown) {
  return are_session_contexts_current(db, session, active, get_tool_context(result));
}

export function is_model_session_context_current(db: DatabaseSync, session: string, active: string, request_json: string, model_call_ref?: string) {
  return are_session_contexts_current(db, session, active, get_model_contexts(request_json),
    model_call_ref === undefined ? undefined : { input_ref: active, model_call_ref });
}

export function get_committed_order_context(db: DatabaseSync, session: string, active: string, request_json: string) {
  const order_recovery = { missing_memory_failure: false };
  const validation = { ...create_context_validation(), order_recovery };
  const memory = get_input_memory_failure(db, active, undefined, validation);
  const current = are_session_contexts_current(db, session, active, get_model_contexts(request_json), undefined, validation);
  const status: ContextStatus = !current ? "stale" : order_recovery.missing_memory_failure ? "legacy_memory_failure" : "current";
  return { status, memory };
}

export function count_input_clarification_closures(db: DatabaseSync, session: string, input_ref: string) {
  const calls = db.prepare(`SELECT t.id,t.host_call_id,t.args_json,t.result_json result,m.id model_call_ref,m.request_json
    FROM inbox_events e JOIN conversation_scopes c ON c.id=e.scope_id AND c.kind='session'
    JOIN agent_runs r ON r.id=e.run_id AND r.scope_id=e.scope_id
    JOIN agent_steps step ON step.run_id=r.id JOIN model_calls m ON m.step_id=step.id AND m.status='succeeded'
    JOIN tool_calls t ON t.step_id=step.id AND t.model_call_id=m.id AND t.input_id=e.id
    WHERE e.id=? AND e.kind='user_message' AND c.session_id=? AND t.claim_generation<=r.claim_generation
      AND t.tool_name='record_clarification_resolution' AND t.status='succeeded' AND t.canonical_call_id IS NULL
      AND NOT (r.error_json->>'$.kind' IS 'access_denied' AND r.error_json->>'$.model_call_ref' IS m.id)`).all(input_ref, session);
  const closed = new Set<string>();
  for (const call of calls) {
    const refs = get_clarification_effect_refs(db, input_ref, call);
    if (!refs?.length || !is_model_session_context_current(db, session, input_ref, z.string().parse(call.request_json),
      z.uuid().parse(call.model_call_ref))) continue;
    for (const ref of refs) closed.add(ref);
  }
  return closed.size;
}

export function get_legacy_memory_clarification_reply(db: DatabaseSync, message_ref: string, input_ref: string,
  { require_current = true }: { require_current?: boolean } = {}) {
  const legacy = get_legacy_memory_clarification(db, message_ref, input_ref);
  if (!legacy || !get_input_memory_failure(db, input_ref)) return;
  if (require_current && (!are_session_clarification_targets_current(db, legacy.session_ref, legacy.targets)
    || !is_model_session_context_current(db, legacy.session_ref, input_ref, legacy.request_json))) return;
  return `${legacy_memory_notice}\n${memory_clarification_question}`;
}

export function is_session_reply_current(db: DatabaseSync, input_ref: string) {
  const row = get_reply_request(db, input_ref);
  return !row || (row.revoked === 0 && isDeepStrictEqual(row.memory_failure, get_input_memory_failure(db, input_ref))
    && is_model_session_context_current(db, row.session_id, input_ref, row.request_json)
    && (row.attribution === null || isDeepStrictEqual(row.attribution, get_input_attribution_summary(db, row.session_id, input_ref)))
    && (row.closed_clarifications === null || row.closed_clarifications === count_input_clarification_closures(db, row.session_id, input_ref)));
}

export function get_session_basis(db: DatabaseSync, session: string, active: string,
  call?: { model_call_ref: string; include_watch_cancellations: boolean }) {
  const version = db.prepare("SELECT default_version_id version_ref FROM trading_sessions WHERE id=?").get(session);
  if (!version) return;
  const candidates = db.prepare(`SELECT r.id record_ref FROM context_records r
    WHERE r.session_id=? AND r.account_id IS NULL AND r.kind IN ('evidence','correction')
    AND NOT EXISTS (SELECT 1 FROM context_records n WHERE n.supersedes_id=r.id)
    AND NOT EXISTS (SELECT 1 FROM tool_calls t WHERE t.model_call_id=? AND t.tool_name='record_evidence'
      AND t.status='succeeded' AND json_extract(t.result_json,'$.record_ref')=r.id)
    ORDER BY r.rowid DESC`);
  const batch = call?.include_watch_cancellations ? { input_ref: active, model_call_ref: call.model_call_ref } : undefined;
  let queries: ReturnType<typeof prepare_model_record_queries> | undefined;
  for (const row of candidates.iterate(session, call?.model_call_ref ?? null)) {
    const ref = z.uuid().parse(row.record_ref);
    queries ??= prepare_model_record_queries(db);
    if (is_model_record_readable(db, session, ref, active, batch, queries)) return { ...version, evidence_ref: ref };
  }
  return { ...version, evidence_ref: null };
}

export function build_session_context(db: DatabaseSync, session: string, scope: string, active: string) {
  const system = db.prepare(`SELECT t.name,t.status,v.id version_ref,v.revision,v.definition_json,v.applicability_json,
    v.created_at created_at_ms FROM trading_sessions s JOIN trading_systems t ON t.id=s.system_id
    JOIN conversation_scopes c ON c.session_id=s.id AND c.kind='session'
    LEFT JOIN system_versions v ON v.id=s.default_version_id AND v.system_id=t.id
    WHERE s.id=? AND c.id=? AND s.status='active' AND t.status<>'archived'`).get(session, scope);
  if (!system) throw new Error("Inactive Session");
  const ongoing_episode_version = db.prepare(`SELECT e.id episode_ref,v.id version_ref,v.revision,v.definition_json,
    v.created_at created_at_ms FROM trading_episodes e
    JOIN system_versions v ON v.id=e.pinned_version_id AND v.system_id=e.system_id
    WHERE e.session_id=? AND e.status='ongoing'`).get(session) ?? null;
  const grants = get_episode_history_grants(db, session);
  const records = ["'evidence','correction'", "'memory','summary','receipt'", "'observation'"].flatMap(kinds => {
    const rows = db.prepare(`SELECT ${record_fields} FROM context_records r WHERE ${readable} AND r.kind IN (${kinds})
      AND NOT EXISTS (SELECT 1 FROM context_records n WHERE n.supersedes_id=r.id) ORDER BY r.rowid DESC`);
    const visible = [];
    for (const row of rows.iterate(session)) {
      const record = project_model_record(db, session, row, grants, active);
      if (!record) continue;
      visible.push(record);
      if (visible.length === 5) break;
    }
    return visible;
  });
  const recaps = db.prepare(`SELECT ${record_fields} FROM context_records r WHERE r.session_id=? AND r.account_id IS NULL
    AND ${is_session_recap} ORDER BY r.rowid DESC`);
  let visible_recaps = 0;
  for (const row of recaps.iterate(session)) {
    const recap = project_model_record(db, session, row, grants);
    if (!recap) continue;
    records.push(recap);
    if (++visible_recaps === 3) break;
  }
  const watches = db.prepare(`SELECT w.id watch_ref,w.kind,w.pinned_version_id version_ref,w.status,w.revision,w.next_due_at due_at_ms,
    w.capability_status,json_extract(w.intent_json,'$.purpose') purpose,json_extract(w.intent_json,'$.condition') condition
    FROM watches w LEFT JOIN inbox_events a ON a.id=? AND a.scope_id=?
    WHERE w.session_id=? AND (a.source IS NOT '${market_watch_source}' OR EXISTS (
      SELECT 1 FROM json_each(a.payload_json,'$.checks') c WHERE json_extract(c.value,'$.watch_ref')=w.id))
    ORDER BY w.rowid DESC LIMIT 12`).all(active, scope, session);
  const pending_items = db.prepare(`SELECT i.proposal_id proposal_ref,i.id item_ref,i.kind,i.status FROM proposal_items i
    WHERE i.session_id=? AND i.status IN ('proposed','deferred') ORDER BY i.rowid DESC LIMIT 16`).all(session);
  const clarifications = db.prepare(`SELECT e.id clarification_ref,e.seq,${speaker_fields},json_extract(e.payload_json,'$.text') original,
    e.clarification_json,json_remove(e.clarification_json,'$.question') current_targets,
    e.clarification_message_id question_message_ref FROM inbox_events a JOIN inbox_events e ON ${prior_user_discussion}
    WHERE a.id=? AND a.scope_id=? AND e.needs_clarification=1 ORDER BY e.seq`)
    .all(active, scope).map(({ current_targets, ...row }) => is_session_reply_current(db, z.uuid().parse(row.clarification_ref))
      ? row : { ...row, clarification_json: current_targets });
  const history = db.prepare(`SELECT e.id input_ref,e.seq,e.received_at received_at_ms,json_extract(e.payload_json,'$.text') text,
    json_extract(o.content_json,'$.text') reply FROM inbox_events a JOIN inbox_events e ON e.scope_id=a.scope_id
      AND e.source=a.source AND e.principal_json=a.principal_json AND e.seq<a.seq
      AND json_extract(e.payload_json,'$.target') IS json_extract(a.payload_json,'$.target')
    LEFT JOIN outbox_messages o ON o.scope_id=e.scope_id AND o.id=json_extract(e.processing_json,'$.message_ref')
    WHERE a.id=? AND a.scope_id=? AND e.semantic_status IN ('processed','resolved')
      AND json_extract(e.processing_json,'$.kind')='session' ORDER BY e.seq DESC LIMIT 6`).all(active, scope).reverse()
    .map(row => row.reply === null || is_session_reply_current(db, z.uuid().parse(row.input_ref)) ? row : { ...row, reply: null });
  const order_views = db.prepare(`SELECT v.id view_ref,v.proposal_id proposal_ref,v.revision,v.display_json,
    v.calculation_basis_json->>'$.input_ref' input_ref,
    (SELECT json_group_array(json_object('item_ref',i.id,'status',i.status) ORDER BY m.ordinal)
      FROM proposal_view_items m JOIN proposal_items i ON i.id=m.item_id WHERE m.view_id=v.id) items_json
    FROM proposal_views v WHERE v.session_id=? AND v.sealed_at IS NOT NULL
      AND json_extract(v.display_json,'$.approve.kind')='record_order_confirmation'
      AND NOT EXISTS (SELECT 1 FROM proposal_views n WHERE n.proposal_id=v.proposal_id AND n.revision>v.revision AND n.sealed_at IS NOT NULL)
    ORDER BY v.rowid DESC LIMIT 8`).all(session).map(({ input_ref, ...view }) =>
      typeof input_ref === "string" && !is_session_reply_current(db, input_ref) ? { ...view, display_json: null } : view);
  const order_binding = db.prepare(`SELECT id binding_ref,account_id account_ref,binding_generation generation
    FROM account_bindings WHERE session_id=? AND status='active'`).get(session);
  return { system, ongoing_episode_version, records, watches, pending_items, clarifications, history, order_views, order_binding,
    ...build_episode_context(db, session, grants) };
}

const input_row = z.object({ seq: z.int(), received_at_ms: z.int(), source: z.string(), payload_json: z.string() });
const session_input = z.discriminatedUnion("kind", [input_row.extend({ kind: z.literal("watch") }),
  input_row.extend({ kind: z.literal("user_message"), actor: z.string(), channel: z.enum(["http", "telegram"]) })]);

export function get_session_input(db: DatabaseSync, scope: string, input_ref: string) {
  const row = session_input.parse(db.prepare(`SELECT seq,kind,source,received_at received_at_ms,payload_json,${speaker_fields} FROM inbox_events e
    WHERE id=? AND scope_id=? AND semantic_status='pending' AND (kind<>'watch' OR ${current_watch_input})`)
    .get(input_ref, scope, Date.now()));
  const { seq, kind, received_at_ms } = row;
  const origin = { input_ref, seq, received_at_ms };
  if (kind === "watch") {
    const { target: _route, ...event } = JSON.parse(row.payload_json);
    return { ...origin, kind, event };
  }
  const { text, reply_to, target } = z.object({ text: z.string(), reply_to: z.string().optional(),
    target: z.object({ channel: z.literal("telegram"), chat_id: z.string(), topic: z.object({
      kind: z.literal("topic"), topic_id: z.string(),
    }) }).optional() }).parse(JSON.parse(row.payload_json));
  const delivered = reply_to && target && get_delivered_topic_proposal(db, { scope_ref: scope, source: row.source,
    target_json: JSON.stringify(target), remote_id: reply_to });
  const proposal_reply = delivered && delivered.kind === "original" ? { view_ref: delivered.view_ref, message_ref: delivered.message_ref,
    original: JSON.parse(delivered.display_json) } : undefined;
  const reminder = reply_to && db.prepare(`SELECT e.id input_ref,e.payload_json,m.id message_ref,
      json_extract(m.content_json,'$.text') text,(${current_follow_up}) applicable
    FROM inbox_events a JOIN inbox_events e ON e.scope_id=a.scope_id AND e.seq<a.seq AND e.source='core:follow'
    JOIN outbox_messages m ON m.scope_id=e.scope_id AND m.dedupe_key='follow:'||e.id
      AND m.status='sent' AND m.result_remote_message_id=? AND m.target_snapshot_json=json_extract(a.payload_json,'$.target')
    WHERE a.id=? AND a.scope_id=?`).get(Date.now(), reply_to, input_ref, scope);
  return { ...origin, kind, actor: row.actor, channel: row.channel, text, reminder, proposal_reply };
}

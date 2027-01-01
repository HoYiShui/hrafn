import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { is_discussion_input, restore_user_message } from "../adapters/http/protocol.js";
import { are_study_reads_current, get_market_study_request, study_operations } from "../research/tasks.js";
import { study_analysis_read_result } from "../contracts/study.js";
import { get_owned_study_input } from "./market-study.js";
import { market_studies_result, parse_session_reply, session_account_facts_result, session_assistant_content, session_context_args, watch_registration_receipt } from "../contracts/conversation.js";
import { episode_evidence_source } from "../contracts/session-history.js";
import type { SessionHistoryQuery } from "../contracts/session-search.js";
import { market_watch_source, watch_control_receipt } from "../contracts/watch.js";
import { build_watch_sampling_status_sql, current_watch_input, list_input_watch_controls } from "../watch/lifecycle.js";
import { get_delivered_topic_proposal } from "../trading/proposal-views.js";
import { list_attribution_facts } from "../trading/fact-attribution.js";
import { source_version } from "../contracts/facts.js";
import { is_session_account_read_current, is_simulated_order_proposal_basis_current } from "./facts.js";
import { read_episode_recap } from "./active-recap.js";
import { dialogue_parent, type PersonalBinding } from "../contracts/personal.js";
import { can_read_paired_session_history, create_session_automatic_source_reader } from "./paired-dialogue.js";
import { personal_memory } from "../contracts/personal-memory.js";
import { get_session_personal_memory, is_session_personal_memory_current } from "./personal-memory.js";
import { chart_context, is_same_chart_identity } from "../contracts/session-dialogue.js";
import { chart_context_result, chart_drawing, type ChartDrawing } from "../contracts/chart.js";
import { get_owned_chart_drawing, has_original_chart_reply, list_input_chart_drawings } from "./chart-drawings.js";
import { are_model_facts_current, build_episode_context, get_episode_evidence_content, get_episode_history_grants, get_recap_content,
  has_readable_recap_body, is_episode_evidence, is_session_recap } from "./episode-history.js";
import { has_recorded_memory_successor, list_model_memory_successors, same_record_author } from "./memory-revisions.js";
import { can_reference_position_review } from "./position-review.js";
import { are_session_clarification_targets_current, get_clarification_effect_refs, get_legacy_memory_clarification,
  memory_clarification_question } from "./session-clarifications.js";
import { get_input_attribution_summary, list_input_watch_cancellations } from "./session-results.js";
import { discussion_memory_copy, get_history_recall, get_recent_history, get_session_history_result,
  is_session_history_snapshot_current, list_input_watch_registrations, type HistoryReader, type WatchCancellationBatch } from "./session-search.js";
import { get_reported_watch_layer } from "./watch-layer.js";
import { are_topic_reminder_quotes_readable, get_delivered_topic_reminder, get_previous_watch_chart } from "./watch-charts.js";
import { reminders } from "../agent/turn.js";
import { create_delivered_watch_close_reader, get_verified_watch_read, get_watch_request_contexts, type LegacyWatchBatch,
  type MatchFeedback, type WatchReadReceipt, type WatchReplay } from "./watch-closes.js";
import { build_watch_feedback_context, is_watch_feedback_context_current, type WatchFeedbackReader } from "./watch-feedback.js";
import { list_watch_streak_closes } from "../watch/streak-receipts.js";
import { is_study_analysis_read_current } from "../research/analysis-recall.js";
import { get_fill_replay_input, is_fill_replay_context_current, read_fill_replay_request } from "./fill-replay.js";

const readable = `r.session_id=? AND r.account_id IS NULL AND (r.kind IN ('memory','summary','evidence','correction','attribution')
  OR (r.kind='receipt' AND r.source='discussion') OR r.kind='observation' OR ${is_session_recap} OR ${is_episode_evidence})`;
const prior_discussion = `e.scope_id=a.scope_id AND e.seq<a.seq AND e.source=a.source AND e.principal_json=a.principal_json
  AND json_extract(e.payload_json,'$.target') IS json_extract(a.payload_json,'$.target')`;
export const prior_user_discussion = `${prior_discussion} AND a.kind='user_message' AND e.kind='user_message'`;
const explicit_evidence_receipt = `e.kind='user_message' AND e.principal_json->>'$.kind'='user'
  AND r.kind IN ('evidence','correction') AND r.source='user' AND e.semantic_status='processed'
  AND e.payload_json->>'$.operation.kind'='command' AND e.payload_json->>'$.operation.command.kind'='record_evidence'
  AND e.processing_json->>'$.kind'='session_command' AND e.processing_json->>'$.result.state'='recorded'
  AND e.processing_json->>'$.result.session_ref'=r.session_id AND e.processing_json->>'$.result.input_ref'=e.id
  AND e.processing_json->>'$.result.record_ref'=r.id AND e.processing_json->>'$.result.revision'=r.revision`;
const speaker_fields = `CASE WHEN e.source='http' THEN 'http' WHEN e.source LIKE 'telegram:%' THEN 'telegram' END channel,
  (SELECT 'speaker-'||first.seq FROM inbox_events first WHERE first.scope_id=e.scope_id
    AND first.source=e.source AND first.principal_json=e.principal_json ORDER BY first.seq LIMIT 1) actor`;
function project_record_excerpt(record: "r" | "n") {
  const content = `${record}.content_json`;
  return `CASE WHEN length(${content})<=4096 THEN ${content}
    ELSE json_object('excerpt',substr(${content},1,2048),'partial',1) END`;
}
const record_fields = `r.id record_ref,r.kind,r.source,r.revision,r.created_at created_at_ms,r.observed_at observed_at_ms,
  (SELECT id FROM context_records p WHERE p.id=r.supersedes_id AND p.session_id=r.session_id AND p.account_id IS NULL) supersedes_id,
  (SELECT id FROM context_records s WHERE s.supersedes_id=r.id AND s.session_id=r.session_id AND s.account_id IS NULL) successor_ref,
  CASE WHEN r.kind='recap' OR (r.kind='evidence' AND r.source='user' AND r.content_json->>'$.kind'='user_quote') THEN r.content_json
    WHEN r.kind='attribution' OR ${is_episode_evidence} THEN 'null'
    ELSE ${project_record_excerpt("r")} END content_json`;

const record_version = z.object({ record_ref: z.uuid(), revision: z.int().positive() });
type RecordSource = z.output<typeof record_version>;
type ContextStatus = "current" | "legacy_memory_failure" | "stale";
type MemoryDependencies = { depth: number | undefined };
type ContextValidation = {
  memory_statuses: Map<string, { status: ContextStatus; depth: number }>;
  personal?: PersonalBinding | undefined;
  recovery?: "committed_order" | "legacy_memory_failure" | undefined;
  recall_only?: true;
  automatic_records?: true;
};
type SessionContextReader = {
  get_watch_closes: ReturnType<typeof create_delivered_watch_close_reader>;
  can_include_source: ReturnType<typeof create_session_automatic_source_reader>;
  checking_memories: Set<string>;
  memory_dependencies?: MemoryDependencies | undefined;
  validation: ContextValidation;
  has_memory_revisions?: boolean;
  record_queries?: ReturnType<typeof prepare_model_record_queries>;
  find_record?: ReturnType<DatabaseSync["prepare"]>;
  readable_discussion?: ReturnType<DatabaseSync["prepare"]>;
  memory_views: Map<string, ReadonlySet<string>>;
  reply_statuses: Map<string, boolean>;
  chart_reply_drawings: Map<string, ChartDrawing[] | undefined>;
};
const max_memory_context_depth = 64;

function get_context_status(current: boolean, validation: ContextValidation): ContextStatus {
  if (!current) return "stale";
  return validation.recovery === "legacy_memory_failure" ? validation.recovery : "current";
}

function include_memory_depth(dependencies: MemoryDependencies | undefined, depth: number | undefined) {
  if (dependencies?.depth !== undefined) {
    dependencies.depth = depth === undefined ? undefined : Math.max(dependencies.depth, depth);
  }
}

function memoize_watch_read<Args extends [string, ...unknown[]], Value>(get_reader: () => SessionContextReader, read: (...args: Args) => Value) {
  const reads = new Map<string, { value: Value; depth: number }>();
  const checking = new Set<string>();
  return (...args: Args) => {
    const reader = get_reader();
    const [key] = args;
    const parent = reader.memory_dependencies;
    if (checking.has(key)) {
      include_memory_depth(parent, undefined);
      return;
    }
    const saved = reads.get(key);
    if (saved && saved.depth <= max_memory_context_depth - reader.checking_memories.size) {
      include_memory_depth(parent, saved.depth);
      return saved.value;
    }
    const dependencies: MemoryDependencies = { depth: 0 };
    reader.memory_dependencies = dependencies;
    checking.add(key);
    try {
      const value = read(...args);
      // Depth exhaustion or re-entry can change the whole recall or just make it partial.
      if (dependencies.depth !== undefined) reads.set(key, { value, depth: dependencies.depth });
      return value;
    } finally {
      checking.delete(key);
      reader.memory_dependencies = parent;
      include_memory_depth(parent, dependencies.depth);
    }
  };
}

function is_model_memory_current(db: DatabaseSync, session: string, reader: SessionContextReader, input_ref: string, record_ref: string,
  batch: WatchCancellationBatch | undefined, validation: ContextValidation) {
  const { checking_memories, memory_dependencies } = reader;
  const { memory_statuses } = validation;
  const remaining_depth = max_memory_context_depth - checking_memories.size;
  if (checking_memories.has(record_ref) || remaining_depth <= 0) {
    include_memory_depth(memory_dependencies, undefined);
    return false;
  }
  // Cancellation receipts apply only to their own input and model call.
  const key = batch ? `${record_ref}:${batch.input_ref}:${batch.model_call_ref}` : record_ref;
  const cached = memory_statuses.get(key);
  let status: ContextStatus;
  let depth: number | undefined;
  if (cached && cached.depth <= remaining_depth) {
    ({ status, depth } = cached);
  } else {
    const call = db.prepare(`SELECT m.id model_call_ref,m.request_json,
        (r.error_json->>'$.kind' IS 'access_denied' AND r.error_json->>'$.model_call_ref' IS m.id) revoked
      FROM tool_calls t JOIN model_calls m ON m.id=t.model_call_id
      JOIN agent_steps step ON step.id=t.step_id JOIN agent_runs r ON r.id=step.run_id
      WHERE t.input_id=? AND t.tool_name='record_memory' AND t.status='succeeded' AND t.canonical_call_id IS NULL
        AND t.result_json->>'$.record_ref'=?`).get(input_ref, record_ref);
    const nested: ContextValidation = { ...validation, recovery: validation.recovery ? "committed_order" : undefined };
    const dependencies: MemoryDependencies = { depth: 0 };
    reader.memory_dependencies = dependencies;
    checking_memories.add(record_ref);
    try {
      const current = !call || (call.revoked === 0 && are_session_contexts_current(db, session, reader, input_ref,
        get_model_contexts(z.string().parse(call.request_json)), batch, nested,
        z.uuid().parse(call.model_call_ref), { historical: true }));
      status = get_context_status(current, nested);
      // A blocked dependency leaves the result specific to this traversal.
      depth = dependencies.depth === undefined ? undefined : dependencies.depth + 1;
      if (depth !== undefined) memory_statuses.set(key, { status, depth });
    } finally {
      checking_memories.delete(record_ref);
      reader.memory_dependencies = memory_dependencies;
    }
  }
  // Include the depth of cached dependencies in their caller's depth.
  include_memory_depth(memory_dependencies, depth);
  if (validation.recovery && status === "legacy_memory_failure") validation.recovery = status;
  return status !== "stale";
}

function has_memory_revisions(db: DatabaseSync, session: string, reader: SessionContextReader) {
  return reader.has_memory_revisions ??= !!db.prepare(`SELECT 1 FROM context_records
    WHERE session_id=? AND kind='memory' AND supersedes_id IS NOT NULL LIMIT 1`).get(session);
}

function prepare_model_record_queries(db: DatabaseSync, include_memory_predecessors: boolean) {
  // Assessment targets describe a historical judgment. Derivations still require current sources.
  const sources = db.prepare(`WITH RECURSIVE sources(id, historical_target) AS (
    SELECT :ref,0 UNION
    SELECT p.id,l.relation IN ('supports','contradicts') OR (r.supersedes_id IS p.id AND r.kind='correction' AND p.kind IN ('evidence','correction')
      AND p.source='user' AND p.session_id=r.session_id AND EXISTS (
        SELECT 1 FROM inbox_events e JOIN inbox_events a ON a.id=p.content_json->>'$.input_ref'
        JOIN conversation_scopes c ON c.id=e.scope_id AND c.kind='session' AND c.session_id=r.session_id
        WHERE e.id=r.content_json->>'$.input_ref' AND ${same_record_author} AND a.kind='user_message' AND a.seq<e.seq
          AND ${explicit_evidence_receipt} AND e.payload_json->>'$.operation.command.args.kind'='correction'
          AND e.payload_json->>'$.operation.command.args.correction.kind'='replace'
          AND e.payload_json->>'$.operation.command.args.correction.record_ref'=p.id
          AND e.payload_json->>'$.operation.command.args.correction.expected_revision'=p.revision))
    FROM context_links l JOIN sources src ON src.id=l.source_record_id
    JOIN context_records r ON r.id=src.id AND r.kind<>'recap'
    JOIN context_records p ON p.id=l.target_record_id WHERE l.relation='derived_from' OR (
      r.content_json->>'$.model_assessment'=1 AND l.relation IN ('supports','contradicts'))
    ${include_memory_predecessors ? `UNION
    SELECT p.id,1 FROM sources src JOIN context_records r ON r.id=src.id
    JOIN context_records p ON p.id=r.supersedes_id AND p.kind='memory' AND p.session_id=r.session_id
    WHERE r.kind='memory' AND r.source='agent' AND r.content_json->>'$.target.kind' IN ('replace','close')
      AND r.content_json->>'$.target.record_ref'=p.id AND r.content_json->>'$.target.expected_revision'=p.revision` : ''}
  ) SELECT r.id record_ref,r.kind,r.source,r.session_id,r.account_id,r.scope_json,sources.historical_target,
      CASE WHEN r.kind='recap' THEN r.content_json END recap_json,r.content_json->>'$.input_ref' input_ref,
      -- The agent writer persists exact versions in the body and a derived_from link per source record.
      CASE WHEN r.kind='memory' AND r.source='agent' AND json_type(r.content_json,'$.sources') IS NOT NULL THEN
        json_type(r.content_json,'$.sources')='array' AND json_array_length(r.content_json,'$.sources')>0
        AND NOT EXISTS (SELECT 1 FROM json_each(r.content_json,'$.sources') declared
          WHERE CASE WHEN declared.type<>'object' THEN 1 ELSE NOT EXISTS (
            SELECT 1 FROM context_links l JOIN context_records p ON p.id=l.target_record_id
            WHERE l.source_record_id=r.id AND l.relation='derived_from' AND l.target_record_id=declared.value->>'$.record_ref'
              AND p.revision=declared.value->>'$.revision' AND json_type(declared.value,'$.revision')='integer'
          ) END)
      ELSE 1 END verified_sources,
      (r.scope_json->>'$.binding_ref' IS NOT NULL OR r.scope_json->>'$.generation' IS NOT NULL
        OR r.scope_json->>'$.binding_generation' IS NOT NULL OR r.scope_json->>'$.read_grant_revision' IS NOT NULL) binding_scoped,
      (r.scope_json->>'$.scope_ref' IS NULL OR EXISTS (SELECT 1 FROM conversation_scopes c
        WHERE c.id=r.scope_json->>'$.scope_ref' AND c.session_id=r.session_id)) matching_scope,
      (SELECT n.id FROM context_records n WHERE n.supersedes_id=r.id AND (:history_at IS NULL OR n.created_at<=:history_at)) successor,
      (:history_at IS NULL OR (r.created_at<=:history_at AND coalesce(r.observed_at,r.created_at)<=:history_at
        AND NOT EXISTS (SELECT 1 FROM context_links l WHERE l.source_record_id=r.id AND l.relation='derived_from'
          AND l.target_record_id IS NOT NULL AND l.created_at>:history_at))) known,
      CASE WHEN :active IS NULL OR r.content_json->>'$.input_ref' IS NULL THEN 1 ELSE EXISTS (
        SELECT 1 FROM inbox_events e JOIN inbox_events a ON a.id=:active
        JOIN conversation_scopes c ON c.id=a.scope_id AND c.kind='session' AND c.session_id=r.session_id
        WHERE e.id=r.content_json->>'$.input_ref' AND ${same_record_author}
          AND CASE WHEN :history_at IS NOT NULL THEN e.seq<a.seq AND e.kind='user_message' AND e.received_at<=:history_at
            AND e.semantic_status IN ('processed','resolved','needs_clarification')
          ELSE (e.seq<=a.seq OR (
            -- An explicit evidence command can invalidate an in-flight draft. Regeneration needs that exact receipt.
            a.kind='user_message' AND ${explicit_evidence_receipt})) END) END readable_origin
    FROM sources JOIN context_records r ON r.id=sources.id`);
  const matching_binding = db.prepare(`SELECT 1 FROM account_bindings b JOIN json_each(?1) g ON g.key=b.account_id
    WHERE b.session_id=?2 AND b.status='active' AND b.closed_at IS NULL
      AND (json_extract(?3,'$.binding_ref') IS NULL OR json_extract(?3,'$.binding_ref')=b.id)
      AND (json_extract(?3,'$.generation') IS NULL OR json_extract(?3,'$.generation')=b.binding_generation)
      AND (json_extract(?3,'$.binding_generation') IS NULL OR json_extract(?3,'$.binding_generation')=b.binding_generation)
      AND (json_extract(?3,'$.read_grant_revision') IS NULL OR json_extract(?3,'$.read_grant_revision') IS g.value)`);
  return { sources, matching_binding };
}

function is_model_record_readable(db: DatabaseSync, session: string, reader: SessionContextReader, record_ref: string, active?: string,
  batch?: WatchCancellationBatch, validation = reader.validation, history_at?: number, memory_successors?: ReadonlySet<string>) {
  const { sources, matching_binding } = reader.record_queries ??= prepare_model_record_queries(db, has_memory_revisions(db, session, reader));
  let grants: string | undefined;
  // Finish the statement before descending into another memory on the same reader.
  for (const row of sources.all({ ref: record_ref, active: active ?? null, history_at: history_at ?? null })) {
    if (row.session_id !== session || row.account_id !== null || row.matching_scope !== 1 || row.readable_origin !== 1
      || row.verified_sources !== 1 || row.known !== 1
      || (typeof row.successor === "string" && !memory_successors?.has(row.successor)
        && (row.binding_scoped === 1 || (row.record_ref !== record_ref && row.historical_target !== 1)))) return false;
    if (validation.automatic_records && active && typeof row.input_ref === "string"
      && !reader.can_include_source(active, row.input_ref)) return false;
    const ref = z.uuid().parse(row.record_ref);
    if (validation.recall_only && (row.binding_scoped === 1 || row.source === "position_review" || row.kind === "recap")) return false;
    if (row.source === "position_review" && !can_reference_position_review(db, session, ref)) return false;
    if (row.binding_scoped === 1 && !matching_binding.get(grants ??= get_episode_history_grants(db, session), session, row.scope_json ?? null)) return false;
    if (typeof row.recap_json === "string" && !has_readable_recap_body(db, session,
      grants ??= get_episode_history_grants(db, session), ref, row.recap_json)) return false;
    if (row.kind === "memory" && row.source === "agent" && typeof row.input_ref === "string"
      && !is_model_memory_current(db, session, reader, row.input_ref, ref, batch, validation)) return false;
  }
  return true;
}

function project_model_record(db: DatabaseSync, session: string, reader: SessionContextReader, row: Record<string, SQLOutputValue>,
  grants?: string, active?: string, batch?: WatchCancellationBatch, validation?: ContextValidation, history_at?: number, memory_successors?: ReadonlySet<string>) {
  if (row.kind === "recap" && typeof row.content_json === "string") {
    if ((validation ?? reader.validation).recall_only) return;
    if (history_at !== undefined && !is_model_record_readable(db, session, reader, z.uuid().parse(row.record_ref),
      active, batch, validation, history_at)) return;
    const recap = get_recap_content(db, session, grants ?? get_episode_history_grants(db, session),
      z.uuid().parse(row.record_ref), row.content_json, true);
    return recap ? { ...row, content_json: JSON.stringify(recap) } : undefined;
  }
  const source = episode_evidence_source.safeParse(row.source);
  if (typeof row.record_ref !== "string") return;
  if (row.kind === "attribution" && source.success) {
    if ((validation ?? reader.validation).recall_only) return;
    return { ...row, content_json: JSON.stringify(get_episode_evidence_content(db, session,
      grants ?? get_episode_history_grants(db, session), row.record_ref, source.data)) };
  }
  if (!is_model_record_readable(db, session, reader, row.record_ref, active, batch, validation, history_at, memory_successors)) return;
  if (typeof row.successor_ref === "string" && memory_successors?.has(row.successor_ref)) return { ...row, successor_ref: null };
  return row;
}

function get_session_record(db: DatabaseSync, session: string, reader: SessionContextReader, source: RecordSource,
  active?: string, batch?: WatchCancellationBatch, validation?: ContextValidation, history_at?: number, memory_successors?: ReadonlySet<string>) {
  if (memory_successors?.has(source.record_ref)) return;
  const find = reader.find_record ??= db.prepare(
    `SELECT ${record_fields} FROM context_records r WHERE ${readable} AND r.id=? AND r.revision=?`);
  const row = find.get(session, source.record_ref, source.revision);
  return row && project_model_record(db, session, reader, row, undefined, active, batch, validation, history_at, memory_successors);
}

export function get_readable_record(db: DatabaseSync, session: string, source: RecordSource, active?: string,
  batch?: WatchCancellationBatch, personal?: PersonalBinding) {
  const reader = create_session_context_reader(db, session, { memory_statuses: new Map(), personal });
  return get_session_record(db, session, reader, source, active, batch);
}

export function create_historical_session_record_reader(db: DatabaseSync, session: string, active: string) {
  const reader = create_session_context_reader(db, session);
  return (source: RecordSource, through_ms: number) => !!get_session_record(db, session, reader, source, active, undefined, undefined, through_ms);
}

export function can_reference_current_record(db: DatabaseSync, session: string, source: RecordSource, active: string, personal?: PersonalBinding) {
  const record = get_readable_record(db, session, source, active, undefined, personal);
  return record?.successor_ref === null && (record.kind !== "memory" || !db.prepare(`SELECT 1 FROM context_records
    WHERE id=? AND content_json->>'$.target.kind'='close'`).get(source.record_ref));
}

type InputMemoryRead = {
  batch?: WatchCancellationBatch | undefined;
  reader?: SessionContextReader | undefined;
  validation?: ContextValidation | undefined;
  personal?: PersonalBinding | undefined;
};

export function is_input_memory_current(db: DatabaseSync, input_ref: string, tool_call_ref: string,
  { batch, reader, validation, personal, historical = false }: InputMemoryRead & { historical?: boolean } = {}) {
  const row = db.prepare(`SELECT r.session_id,r.id record_ref,r.revision,r.supersedes_id,saved.args_json->>'$.target.kind' action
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
  const source = record_version.parse(row);
  const session = z.uuid().parse(row.session_id);
  if ((row.action === "replace" || row.action === "close")
    && (typeof row.supersedes_id !== "string" || !has_recorded_memory_successor(db, row.supersedes_id, source.record_ref))) return false;
  reader ??= create_session_context_reader(db, session, { memory_statuses: new Map(), personal });
  const record = get_session_record(db, session, reader, source, input_ref, batch, validation);
  return record?.successor_ref === null || (historical && typeof record?.successor_ref === "string"
    && has_recorded_memory_successor(db, source.record_ref, record.successor_ref));
}

const memory_failure_state = z.object({ saved: z.int().nonnegative(), failed: z.int().nonnegative(), unavailable: z.int().nonnegative() });

export function get_input_memory_failure(db: DatabaseSync, input_ref: string,
  { batch, reader, validation, personal }: InputMemoryRead = {}) {
  // Expected revisions fence the write. Recovery groups attempts by the same intent and frozen system version.
  const attempts = db.prepare(`SELECT t.id,t.status,c.session_id,
    json_array((m.request_json->>'$.messages[0].content')->>'$.basis.version_ref',
      CASE WHEN t.args_json->>'$.quote' IS NULL THEN t.args_json->>'$.content' END,
      CASE WHEN t.args_json->>'$.quote' IS NOT NULL
        THEN json_remove(t.args_json,'$.target.expected_revision','$.watch_feedback.expected_revision') END) memory_key
    FROM tool_calls t LEFT JOIN model_calls m ON m.id=t.model_call_id
    JOIN inbox_events e ON e.id=t.input_id JOIN conversation_scopes c ON c.id=e.scope_id AND c.kind='session'
    WHERE t.input_id=? AND t.tool_name='record_memory' AND t.status IN ('succeeded','failed') ORDER BY t.rowid DESC`).all(input_ref);
  const seen = new Set<string>();
  let saved = 0;
  let failed = 0;
  let unavailable = 0;
  for (const attempt of attempts) {
    const key = z.string().parse(attempt.memory_key);
    if (seen.has(key)) continue;
    seen.add(key);
    if (attempt.status === "failed") {
      failed++;
      continue;
    }
    reader ??= create_session_context_reader(db, z.uuid().parse(attempt.session_id), { memory_statuses: new Map(), personal });
    if (is_input_memory_current(db, input_ref, z.uuid().parse(attempt.id), { batch, reader, validation, historical: true })) saved++;
    else unavailable++;
  }
  if (failed || unavailable) return { saved, failed, unavailable };
}

export function build_memory_failure_summary({ saved, failed, unavailable }: z.infer<typeof memory_failure_state>) {
  if (failed === 1 && !saved && !unavailable) return "这次保存记忆未成功。";
  return [saved ? `已保存 ${saved} 项记忆。` : "", failed ? `${failed} 项记忆本次保存未成功。` : "",
    unavailable ? `${unavailable} 项记忆暂无法核实。` : ""].filter(Boolean).join(" ");
}

export function build_memory_failure_notice(failure: z.infer<typeof memory_failure_state>) {
  return `${build_memory_failure_summary(failure)}请先核对已有记忆，只补充缺失的内容。`;
}

function create_history_reader(db: DatabaseSync, session: string, reader: SessionContextReader): HistoryReader {
  return {
    read_record: (db, session, source, active, history_at) => get_session_record(db, session, reader, source, active, undefined, undefined, history_at),
    is_reply_current: ref => is_readable_session_reply_current(db, ref, reader, { require_request: true }),
  };
}

export function read_session_history(db: DatabaseSync, session: string, active: string, query: SessionHistoryQuery, personal?: PersonalBinding) {
  const search = query.tool_name === "search_context";
  const reader = create_session_context_reader(db, session, { memory_statuses: new Map(), personal,
    ...(search && { automatic_records: true }) });
  const history_reader = create_history_reader(db, session, reader);
  if (search) history_reader.can_include_source = ref => reader.can_include_source(active, ref);
  return get_session_history_result(db, session, active, query, history_reader);
}

const protected_record_snapshot = record_version.extend({ content_json: z.string() });
const scoped_record_snapshot = z.discriminatedUnion("kind", [protected_record_snapshot.extend({ kind: z.literal("recap") }),
  protected_record_snapshot.extend({ kind: z.literal("attribution"), source: episode_evidence_source })]);
const model_record_snapshot = protected_record_snapshot.extend({ successor_ref: z.uuid().nullable().optional() });
const context_snapshot = z.object({ records: z.array(z.unknown()).optional(), orders: z.unknown().optional(), fills: z.unknown().optional(),
  fact_snapshot_digests: z.unknown().optional(),
  history: z.array(z.object({ input_ref: z.uuid(), reply: z.string().nullable(), discussion: z.unknown().optional(), attachment: z.unknown().optional(),
    chart_drawings: z.unknown().optional(), text: z.string().nullable().optional(), discussion_only: z.literal(true).optional() })).optional(),
  history_projection: z.literal(1).optional(), history_recall: z.unknown().optional(),
  clarifications: z.array(z.object({ clarification_ref: z.uuid(), clarification_json: z.string() })).optional() });
const session_context_snapshot = context_snapshot.extend({ records: z.array(model_record_snapshot),
  history: context_snapshot.shape.history.unwrap(), clarifications: context_snapshot.shape.clarifications.unwrap(),
  orders: z.array(z.unknown()), fills: z.array(z.unknown()),
  fact_snapshot_digests: z.object({ orders: z.array(z.string()), fills: z.array(z.string()) }) });
const clarification_question = z.object({ question: z.object({ content: z.string() }) });

function read_context_snapshot(snapshot: unknown) {
  const context = context_snapshot.safeParse(snapshot).data;
  return { context, records: context?.records ?? [snapshot] };
}

export function is_recap_context_current(db: DatabaseSync, session: string, snapshot: unknown) {
  const reader = create_session_context_reader(db, session);
  return read_context_snapshot(snapshot).records.every(entry => {
    const record = scoped_record_snapshot.safeParse(entry);
    if (!record.success || (record.data.kind === "attribution" && record.data.content_json === "null")) return true;
    return get_session_record(db, session, reader, record.data)?.content_json === record.data.content_json;
  });
}

const model_snapshot = z.object({ context: z.unknown(), inputs: z.array(z.unknown()).optional() });
const inactive_model_source = z.object({ active: z.literal(false), input_ref: z.uuid() });
const tool_context = z.object({ context_json: z.string() });
const model_messages = z.object({ messages: z.array(z.object({ role: z.string().optional(),
  content: z.union([z.string(), z.array(z.unknown())]) })) });
const tool_result = z.object({ type: z.literal("tool_result"), content: z.string(), tool_use_id: z.string().optional(),
  is_error: z.boolean().optional() });
const register_watch_use = z.object({ type: z.literal("tool_use"), name: z.literal("register_watch"), id: z.string() });

function is_account_facts_context(value: unknown) {
  return typeof value === "object" && value !== null && "kind" in value && value.kind === "account_facts";
}

function get_tool_context(result: unknown): unknown[] {
  if (is_account_facts_context(result)) return [result];
  const value = tool_context.safeParse(result);
  if (value.success) return [JSON.parse(value.data.context_json)];
  const watch_control = watch_control_receipt.safeParse(result);
  if (watch_control.success) return [{ watch_controls: [watch_control.data] }];
  if (typeof result !== "object" || result === null) return [];
  return ("kind" in result && (result.kind === "chart_context" || result.kind === "study_analysis"))
    || "chart_drawings" in result || "session_data" in result || "studies" in result ? [result] : [];
}

function get_account_read_purpose(tool_name: unknown) {
  if (tool_name === "record_order_confirmation") return "confirmation";
  if (tool_name === "create_proposal" || tool_name === "replace_proposal_items") return "proposal";
  return "read";
}

type AccountReadPurpose = ReturnType<typeof get_account_read_purpose>;

function get_model_account_read_purpose(db: DatabaseSync, model_call_ref: string) {
  const order_tool = db.prepare(`SELECT block.value->>'$.name' tool_name
    FROM model_calls m, json_each(m.response_json,'$.content') block WHERE m.id=? AND block.value->>'$.type'='tool_use'
    AND block.value->>'$.name' IN ('create_proposal','replace_proposal_items','record_order_confirmation')
    ORDER BY (tool_name='record_order_confirmation') DESC LIMIT 1`).get(model_call_ref);
  return get_account_read_purpose(order_tool?.tool_name);
}

function are_model_order_proposal_bases_current(db: DatabaseSync, session_ref: string, model_call_ref: string) {
  const sources = db.prepare(`WITH proposals(tool_name, args) AS (
      SELECT block.value->>'$.name', block.value->'$.input'
      FROM model_calls m, json_each(m.response_json,'$.content') block WHERE m.id=? AND block.value->>'$.type'='tool_use'
    ), intents(intent) AS (
      SELECT item.value->'$.intent' FROM proposals, json_each(args,'$.items') item WHERE tool_name='create_proposal'
      UNION ALL
      SELECT item.value->'$.intent' FROM proposals, json_each(args,'$.replacements') replacement,
        json_each(replacement.value,'$.new_items') item WHERE tool_name='replace_proposal_items'
    ), quantities(quantity) AS (
      SELECT intent->'$.quantity' FROM intents WHERE intent->>'$.action'='place'
      UNION ALL
      SELECT protection.value->'$.quantity' FROM intents, json_each(intent,'$.protections') protection WHERE intent->>'$.action'='place'
    ) SELECT DISTINCT quantity->'$.basis' basis FROM quantities WHERE quantity->>'$.kind'='proportion'`);
  for (const row of sources.iterate(model_call_ref)) {
    if (typeof row.basis !== "string") return false;
    const source = source_version.safeParse(JSON.parse(row.basis));
    if (!source.success || !is_simulated_order_proposal_basis_current(db, session_ref, source.data)) return false;
  }
  return true;
}

function is_session_data_current(db: DatabaseSync, session_ref: string, data: unknown, historical_at: number | undefined,
  purpose: AccountReadPurpose) {
  if (!data || typeof data !== "object") return false;
  if ("account" in data) return is_session_account_read_current(db, session_ref, data.account, { historical_at, purpose });
  if ("facts" in data && Array.isArray(data.facts) && data.facts.length) {
    const current = list_attribution_facts(db, { session_ref, now: Date.now() });
    if (!data.facts.every(saved => current.some(fact => isDeepStrictEqual(fact, saved)))) return false;
  }
  const recaps = "recaps" in data && Array.isArray(data.recaps) ? data.recaps : [data];
  for (const recap of recaps) {
    if (recap.state !== "recap_available") continue;
    const scope_ref = db.prepare("SELECT id FROM conversation_scopes WHERE session_id=?").get(session_ref)?.id;
    if (typeof scope_ref !== "string" || read_episode_recap(db, { session_ref, scope_ref }, recap.episode_ref,
      recap.record_ref).state !== "recap_available") return false;
  }
  return true;
}

function get_model_contexts(request_json: string): unknown[] {
  const request = model_messages.safeParse(JSON.parse(request_json));
  if (!request.success) return [];
  const first = request.data.messages[0]?.content;
  if (typeof first !== "string" || !first.startsWith("{")) return [];
  const input = model_snapshot.safeParse(JSON.parse(first));
  const contexts = input.success ? [input.data.context] : [];
  const inactive_sources = input.data?.inputs?.flatMap(value => {
    const source = inactive_model_source.safeParse(value);
    return source.success ? [source.data.input_ref] : [];
  });
  if (inactive_sources?.length) contexts.push({ inactive_sources });
  const topic_reminders = input.data?.inputs?.filter(value => value && typeof value === "object" && "reminder" in value);
  if (topic_reminders?.length) contexts.push({ topic_reminders });
  const registrations: unknown[] = [];
  for (const [index, message] of request.data.messages.entries()) {
    if (typeof message.content === "string") continue;
    const previous = request.data.messages[index - 1];
    const registration_ids = new Set<string>();
    if (message.role === "user" && previous?.role === "assistant" && Array.isArray(previous.content)) {
      for (const block of previous.content) {
        if (!block || typeof block !== "object" || !("type" in block) || block.type !== "tool_use"
          || !("name" in block) || block.name !== "register_watch") continue;
        const use = register_watch_use.safeParse(block);
        if (use.success) registration_ids.add(use.data.id);
      }
    }
    for (const block of message.content) {
      if (!block || typeof block !== "object" || !("type" in block) || block.type !== "tool_result") continue;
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
const reply_request = z.object({ session_id: z.uuid(), request_json: z.string(), model_call_ref: z.uuid(), market_watch: z.literal([0, 1]),
  memory_failure: memory_failure_state.optional(), memory_failure_absent: z.literal([0, 1]), revoked: z.literal([0, 1]),
  closed_clarifications: z.int().positive().nullable(), attribution: input_attribution_summary.nullable(),
  tool_name: z.string(), historical_account_at: z.int().nonnegative().nullable() });

export function get_reply_request(db: DatabaseSync, input_ref: string) {
  const row = db.prepare(`SELECT c.session_id,m.request_json,m.id model_call_ref,t.tool_name,
    (e.kind='watch' AND e.source='${market_watch_source}') market_watch,
    e.processing_json->>'$.memory_failure' memory_failure, json_type(e.processing_json,'$.memory_failure') IS NULL memory_failure_absent,
    e.processing_json->>'$.closed_clarifications' closed_clarifications,e.processing_json->>'$.attribution' attribution,
    CASE WHEN EXISTS (SELECT 1 FROM outbox_messages o WHERE o.id=e.processing_json->>'$.message_ref'
      AND o.scope_id=c.id AND o.status='sent') THEN m.created_at END historical_account_at,
    (r.error_json->>'$.kind' IS 'access_denied' AND r.error_json->>'$.model_call_ref' IS m.id) revoked FROM inbox_events e
    JOIN conversation_scopes c ON c.id=e.scope_id AND c.kind='session'
    JOIN agent_runs r ON r.id=e.run_id AND r.scope_id=e.scope_id
    JOIN tool_calls t ON t.id=e.processing_json->>'tool_call_ref' AND t.input_id=e.id
    JOIN model_calls m ON m.id=t.model_call_id WHERE e.id=? AND e.processing_json->>'kind'='session'`).get(input_ref);
  return row && reply_request.parse({ ...row,
    memory_failure: typeof row.memory_failure === "string" ? JSON.parse(row.memory_failure) : undefined,
    attribution: typeof row.attribution === "string" ? JSON.parse(row.attribution) : null });
}

function is_reply_memory_current(db: DatabaseSync, input_ref: string, row: z.output<typeof reply_request>, reader: SessionContextReader,
  batch?: WatchCancellationBatch, validation = reader.validation) {
  if (row.revoked === 1) return false;
  const memory = get_input_memory_failure(db, input_ref, { batch, reader, validation });
  if (isDeepStrictEqual(row.memory_failure, memory)) return true;
  // Recovery can report omitted failed writes if all saved Memories are still readable.
  if (!validation.recovery || row.memory_failure_absent !== 1 || !memory?.failed || memory.unavailable) return false;
  validation.recovery = "legacy_memory_failure";
  return true;
}

// Keep the original JSON objects for exact pair comparison without copying
// the block arrays of previously validated pairs on each replay.
function is_watch_message(value: unknown): value is { role?: string; content: string | unknown[] } {
  return !!value && typeof value === "object" && (!("role" in value) || typeof value.role === "string")
    && "content" in value && (typeof value.content === "string" || Array.isArray(value.content));
}

function get_watch_model_snapshot(request_json: string, allow_reminder = false) {
  const request: unknown = JSON.parse(request_json);
  if (!request || typeof request !== "object" || !("messages" in request) || !Array.isArray(request.messages)
    || !request.messages.every(is_watch_message)) return;
  const [first, ...messages] = request.messages;
  if (allow_reminder && isDeepStrictEqual(messages.at(-1), { role: "user", content: reminders.tool_calls })) messages.pop();
  if (first?.role !== "user" || typeof first.content !== "string" || messages.length % 2 !== 0) return;
  const { context } = model_snapshot.parse(JSON.parse(first.content));
  if (session_context_snapshot.safeParse(context).success) return { context, messages };
}

function get_watch_read_context(args_json: string, content: string) {
  const { source } = session_context_args.parse(JSON.parse(args_json));
  const [snapshot] = get_tool_context(JSON.parse(content));
  if (source) {
    const saved = model_record_snapshot.parse(snapshot);
    if (saved.record_ref !== source.record_ref || saved.revision !== source.revision) return;
  } else if (!session_context_snapshot.safeParse(snapshot).success) return;
  return snapshot;
}

function is_watch_tool_result_paired(read: WatchReadReceipt, result: z.infer<typeof tool_result>) {
  return read.tool_use_id === result.tool_use_id && read.content === result.content
    && (result.is_error ?? false) === (read.status === "failed");
}

function get_watch_batch_content(response_json: string, reads: readonly WatchReadReceipt[]) {
  try {
    const { content, tools } = parse_session_reply(response_json);
    if (tools.length !== reads.length || !tools.every((tool, index) => {
      const read = reads[index];
      return read?.tool_name === tool.tool_name && read.tool_use_id === tool.tool_use_id && read.args_json === tool.args_json;
    })) return;
    return content;
  } catch {
    // A replay batch needs the original response and its exact tool arguments.
  }
}

function get_watch_model_contexts(pairs: Map<WatchReadReceipt, unknown[]>, request_json: string, reads: readonly WatchReadReceipt[],
  feedback?: MatchFeedback) {
  const request = get_watch_model_snapshot(request_json, !!feedback);
  if (!request) return;
  const { context, messages } = request;
  const contexts = [context];
  let read_index = 0;
  let sequence = 0;
  for (let index = 0; index < messages.length; index += 2) {
    const assistant = messages[index];
    const user = messages[index + 1];
    if (assistant?.role !== "assistant" || user?.role !== "user") return;
    const pair = [assistant, user];
    const next = reads[read_index];
    if (typeof user.content === "string") {
      if (!Array.isArray(assistant.content) || assistant.content.some(block =>
        typeof block !== "object" || !block || !("type" in block) || block.type === "tool_use")) return;
      const matched = feedback?.(pair, sequence, next?.boundary_sequence ?? Infinity);
      if (!matched) return;
      sequence = matched;
      continue;
    }
    if (!next || next.boundary_sequence <= sequence) return;
    sequence = next.completed_sequence;
    const saved = pairs.get(next);
    if (saved) {
      if (!isDeepStrictEqual(saved, pair)) return;
      read_index += user.content.length;
      continue;
    }
    const content = session_assistant_content.parse(assistant.content);
    const results = z.array(tool_result).parse(user.content);
    const batch = reads.slice(read_index, read_index + results.length);
    const first_read = batch[0];
    if (!first_read || batch.length !== results.length || !content.some(block => block.type === "tool_use")
      || !isDeepStrictEqual(content, get_watch_batch_content(first_read.response_json, batch))) return;
    const model_call_ref = first_read.model_call_ref;
    for (const [position, read] of batch.entries()) {
      const result = results[position];
      if (!result || read.model_call_ref !== model_call_ref || !is_watch_tool_result_paired(read, result)) return;
      if (read.status === "failed" || read.tool_name !== "build_session_context") continue;
      const snapshot = get_watch_read_context(read.args_json, result.content);
      if (!snapshot) return;
      contexts.push(snapshot);
    }
    read_index += batch.length;
    if (reads[read_index]?.model_call_ref === model_call_ref) return;
    pairs.set(first_read, pair);
  }
  if (read_index === reads.length) return contexts;
}

const legacy_watch_record = model_record_snapshot.extend({ kind: z.enum(["observation", "correction"]), source: z.string(),
  created_at_ms: z.int(), supersedes_id: z.uuid().nullish() });
const rejected_watch_read = z.strictObject({ kind: z.literal("rejected"),
  reason: z.enum(["invalid_reference", "item_not_applicable", "input_not_eligible"]) });
const legacy_proposal_view = z.object({ view_ref: z.uuid(), current: z.boolean(), items: z.array(z.object({ status: z.string() })) });
type LegacyWatchRecord = { record: z.infer<typeof legacy_watch_record>; at: number; sequence: number };

function get_legacy_watch_records(snapshot: unknown, at: number, sequence: number): LegacyWatchRecord[] {
  return (context_snapshot.parse(snapshot).records ?? [snapshot]).flatMap(record => {
    const parsed = legacy_watch_record.safeParse(record);
    return parsed.success && parsed.data.created_at_ms <= at ? [{ record: parsed.data, at, sequence }] : [];
  });
}

function get_legacy_watch_batch(batch: LegacyWatchBatch, reads: WatchReadReceipt[]) {
  const original = get_watch_batch_content(batch.response_json, reads);
  const completed_sequence = reads[0]?.completed_sequence;
  if (!original || completed_sequence === undefined) return;
  const records: LegacyWatchRecord[] = [];
  let finished_at = batch.boundary_at;
  for (const read of reads) {
    finished_at = Math.max(finished_at, read.finished_at);
    if (read.status === "failed") {
      if (!rejected_watch_read.safeParse(JSON.parse(read.content)).success) return;
    } else if (read.tool_name === "record_input_processing") return;
    else if (read.tool_name === "build_session_context") {
      const snapshot = get_watch_read_context(read.args_json, read.content);
      if (!snapshot) return;
      records.push(...get_legacy_watch_records(snapshot, read.finished_at, completed_sequence));
    } else {
      const [snapshot] = get_tool_context(JSON.parse(read.content));
      const { view_ref } = z.strictObject({ view_ref: z.uuid() }).parse(JSON.parse(read.args_json));
      if (legacy_proposal_view.parse(snapshot).view_ref !== view_ref) return;
    }
  }
  // Core synthesizes a finishing tool for text-only drafts. The legacy writer skipped replaying those drafts.
  const content = original.some(block => block.type === "tool_use") ? original : undefined;
  return { content, reads, records, finished_at, completed_sequence };
}

function create_legacy_watch_correction_reader(db: DatabaseSync, session: string) {
  const witnesses = new Map<string, LegacyWatchRecord[]>();
  const corrections = new Map<LegacyWatchRecord, number>();
  const find_correction = db.prepare(`SELECT n.id record_ref,n.kind,n.created_at created_at_ms,
      ${project_record_excerpt("n")} content_json
    FROM context_records r JOIN context_records n ON n.supersedes_id=r.id
      AND n.session_id=r.session_id AND n.account_id IS r.account_id AND n.source=r.source AND n.scope_json=r.scope_json
      AND n.revision=r.revision+1 AND n.kind IN ('observation','correction')
    WHERE r.id=:record AND r.session_id=:session AND r.account_id IS NULL AND r.kind='observation'
      AND r.source=:source AND r.revision=:revision AND r.created_at=:created
      AND n.created_at>=:read_at
      AND :content=${project_record_excerpt("r")}`);
  function add_witnesses(records: LegacyWatchRecord[]) {
    for (const entry of records) {
      const predecessor = entry.record.supersedes_id;
      if (!predecessor) continue;
      const saved = witnesses.get(predecessor);
      if (saved) saved.push(entry);
      else witnesses.set(predecessor, [entry]);
    }
  }
  function has_correction(entry: LegacyWatchRecord, boundary_at: number) {
    const { record: old, at, sequence } = entry;
    if (old.kind !== "observation" || old.successor_ref !== null) return false;
    const witnessed_at = corrections.get(entry);
    if (witnessed_at !== undefined && witnessed_at <= boundary_at) return true;
    const candidates = witnesses.get(old.record_ref)?.filter(witness => witness.sequence > sequence && witness.at >= at
      && witness.at <= boundary_at && witness.record.source === old.source && witness.record.revision === old.revision + 1);
    if (!candidates?.length) return false;
    const successor = find_correction.get({ session, record: old.record_ref, source: old.source, revision: old.revision,
      created: old.created_at_ms, read_at: at, content: old.content_json });
    if (!successor) return false;
    const witness = candidates.find(({ record }) => record.record_ref === successor.record_ref
      && record.kind === successor.kind && record.created_at_ms === successor.created_at_ms && record.content_json === successor.content_json);
    if (!witness) return false;
    corrections.set(entry, witness.at);
    return true;
  }
  return { add_witnesses, has_correction };
}

function select_legacy_watch_reads(db: DatabaseSync, session: string, request_json: string, receipts: WatchReadReceipt[],
  batches: LegacyWatchBatch[], boundary_at: number, boundary_sequence: number) {
  const reads_by_call = Map.groupBy(receipts, read => read.model_call_ref);
  const earlier: (NonNullable<ReturnType<typeof get_legacy_watch_batch>> & { dependencies: LegacyWatchRecord[] })[] = [];
  const { add_witnesses, has_correction } = create_legacy_watch_correction_reader(db, session);
  const earlier_reads = new Map<string, WatchReadReceipt[]>();

  // Replay each saved request in boundary order. An omitted batch still needs a complete original request and result.
  for (const target of [...batches, { request_json, boundary_at, boundary_sequence }]) {
    const request = get_watch_model_snapshot(target.request_json);
    if (!request) return;
    const initial = get_legacy_watch_records(request.context, target.boundary_at, target.boundary_sequence);
    add_witnesses(initial);
    const dependencies = [...initial];
    const replayed: WatchReadReceipt[] = [];
    let message_index = 0;
    for (const batch of earlier) {
      if (batch.completed_sequence >= target.boundary_sequence || batch.finished_at > target.boundary_at) return;
      if (!batch.content) continue;
      // The legacy store needs a saved witness of the exact revision edge. A current revocation or backdated row alone proves no omission.
      if (batch.dependencies.some(record => has_correction(record, target.boundary_at))) continue;
      const assistant = request.messages[message_index];
      const user = request.messages[message_index + 1];
      if (assistant?.role !== "assistant" || user?.role !== "user" || !isDeepStrictEqual(assistant.content, batch.content)) return;
      const results = z.array(tool_result).parse(user.content);
      if (results.length !== batch.reads.length || !results.every((result, index) => {
        const read = batch.reads[index];
        return read && is_watch_tool_result_paired(read, result);
      })) return;
      replayed.push(...batch.reads);
      // The legacy writer checked the results that this request replayed, including their record snapshots.
      dependencies.push(...batch.records);
      message_index += 2;
    }
    if (message_index !== request.messages.length) return;
    if (!("model_call_ref" in target)) return { reads: replayed, earlier_reads };
    const batch = get_legacy_watch_batch(target, reads_by_call.get(target.model_call_ref) ?? []);
    if (!batch) return;
    earlier_reads.set(target.model_call_ref, replayed);
    dependencies.push(...batch.records);
    earlier.push({ ...batch, dependencies });
  }
}

function create_session_context_reader(db: DatabaseSync, session: string, validation: ContextValidation = { memory_statuses: new Map() }): SessionContextReader {
  const reader: SessionContextReader = {
    checking_memories: new Set(),
    validation,
    memory_views: new Map(),
    reply_statuses: new Map(),
    chart_reply_drawings: new Map(),
    can_include_source: create_session_automatic_source_reader(db),
    get_watch_closes: create_delivered_watch_close_reader(db, session, read => memoize_watch_read(() => reader, read),
      (input_ref, model_call_ref) => is_watch_request_current(db, session, reader, input_ref, model_call_ref),
      (active, source) => !!get_session_record(db, session, reader, source, active)),
  };
  return reader;
}

function get_original_chart_reply_drawings(db: DatabaseSync, reader: SessionContextReader, input_ref: string) {
  const saved = reader.chart_reply_drawings;
  if (!saved.has(input_ref)) {
    saved.set(input_ref, has_original_chart_reply(db, input_ref) ? list_input_chart_drawings(db, input_ref) : undefined);
  }
  return saved.get(input_ref);
}

function get_reply_contexts(db: DatabaseSync, reader: SessionContextReader, session: string, input_ref: string, request_json: string) {
  if (get_fill_replay_input(db, session, input_ref)) {
    return [read_fill_replay_request(request_json) ?? { kind: "fill_replay" }];
  }
  const contexts = get_model_contexts(request_json);
  const revisions = get_original_chart_reply_drawings(db, reader, input_ref)?.filter(drawing => drawing.revision > 1);
  if (revisions?.length) contexts.push({ chart_drawings: revisions });
  return contexts;
}

function create_watch_feedback_reader(db: DatabaseSync, session: string, reader: SessionContextReader,
  batch?: WatchCancellationBatch, validation = reader.validation, memory_successors?: ReadonlySet<string>): WatchFeedbackReader {
  const feedback: WatchFeedbackReader = {
    // Validate provenance at the original sender's input. Only the authorized excerpt reaches the Watch.
    is_memory_readable: ref => is_model_record_readable(db, session, reader, ref.record_ref, ref.input_ref,
      batch, validation, undefined, memory_successors),
    memory_successors,
    is_request_current: (input_ref, call_ref) => is_watch_request_current(db, session, reader, input_ref, call_ref, feedback),
    cancellations: batch ? list_input_watch_cancellations(db, session, batch.input_ref)
      .filter(row => row.model_call_id === batch.model_call_ref).map(row => z.uuid().parse(row.tool_call_ref)) : [],
  };
  return feedback;
}

const chart_revisions = z.array(chart_drawing);
function are_session_contexts_current(db: DatabaseSync, session: string, reader: SessionContextReader, active: string, contexts: unknown[],
  batch?: WatchCancellationBatch, validation = reader.validation, model_call_ref?: string,
  { historical = false, historical_account_at, account_purpose = "read", watch_reader }: { historical?: boolean;
    historical_account_at?: number | undefined; account_purpose?: AccountReadPurpose; watch_reader?: WatchFeedbackReader | undefined } = {}) {
  const reply_statuses = !batch && validation === reader.validation ? reader.reply_statuses : undefined;
  const { memory_views } = reader;
  const readable_discussion = reader.readable_discussion ??= db.prepare(`SELECT e.source,e.payload_json->>'$.text' text FROM inbox_events a
    JOIN conversation_scopes c ON c.id=a.scope_id AND c.kind='session' AND c.session_id=?
    JOIN inbox_events e ON ${prior_user_discussion}
    WHERE a.id=? AND e.id=? AND e.semantic_status IN (?,?)`);
  const pending = contexts.map(snapshot => ({ active, snapshot, model_call_ref, historical, historical_account_at, account_purpose } as const));
  const checked_replies = new Set<string>();
  for (const { active, snapshot, model_call_ref, historical, historical_account_at, account_purpose } of pending) {
    if (snapshot && typeof snapshot === "object" && "kind" in snapshot && snapshot.kind === "fill_replay") {
      if (!is_fill_replay_context_current(db, session, active, snapshot, ref => is_readable_session_reply_current(db, ref, reader))) return false;
      continue;
    }
    if (!can_read_paired_session_history(db, active, snapshot, validation.personal)) return false;
    let memory_successors: ReadonlySet<string> | undefined;
    if (model_call_ref && has_memory_revisions(db, session, reader)) {
      const view_key = `${model_call_ref}:${historical}`;
      memory_successors = memory_views.get(view_key);
      if (!memory_successors) {
        memory_successors = list_model_memory_successors(db, session, active, model_call_ref, { historical });
        memory_views.set(view_key, memory_successors);
      }
    }
    const can_include_source = (ref: string) => reader.can_include_source(active, ref);
    const automatic_records: ContextValidation = { ...validation, automatic_records: true };
    const read_record = (db: DatabaseSync, session: string, source: RecordSource, active: string, history_at?: number) =>
      get_session_record(db, session, reader, source, active, batch, validation, history_at, memory_successors);
    const read_automatic_record: typeof read_record = (db, session, source, active, history_at) =>
      get_session_record(db, session, reader, source, active, batch, automatic_records, history_at, memory_successors);
    const quoted = new Set<string>();
    function has_chart_source(ref: string) {
      if (ref === active) return true;
      if (!get_original_chart_reply_drawings(db, reader, ref)) return false;
      quoted.add(ref);
      return true;
    }
    if (typeof snapshot === "object" && snapshot !== null) {
      if ("inactive_sources" in snapshot && Array.isArray(snapshot.inactive_sources)
        && !snapshot.inactive_sources.every(can_include_source)) return false;
      if ("topic_reminders" in snapshot && !are_topic_reminder_quotes_readable(db, session, snapshot.topic_reminders,
        ref => is_watch_reply_readable(db, ref, reader))) return false;
      if ("personal_memory" in snapshot) {
        const saved = personal_memory.safeParse(snapshot.personal_memory);
        if (!saved.success || !is_session_personal_memory_current(db, session, active, saved.data)) return false;
      }
      if ("kind" in snapshot && snapshot.kind === "study_analysis") {
        const saved = study_analysis_read_result.safeParse(snapshot);
        const scope_ref = db.prepare("SELECT scope_id FROM inbox_events WHERE id=?").get(active)?.scope_id;
        if (!saved.success || typeof scope_ref !== "string" || !get_owned_study_input(db, { input_ref: active, scope_ref, session_ref: session })
          || !is_study_analysis_read_current(db, session, saved.data, historical)) return false;
        continue;
      }
      if ("studies" in snapshot) {
        const saved = market_studies_result.safeParse(snapshot);
        const scope = db.prepare("SELECT scope_id FROM inbox_events WHERE id=?").get(active);
        if (!saved.success || typeof scope?.scope_id !== "string" || !get_owned_study_input(db,
          { input_ref: active, scope_ref: scope.scope_id, session_ref: session })) return false;
        const studies = saved.data.studies;
        // Published replies preserve their timestamped read. An in-flight answer must use the current revision.
        if (historical ? !studies.every(({ task_ref, revision }) =>
          study_operations.read_market_study.run(db, { session_ref: session, task_ref, revision }))
          : !are_study_reads_current(db, studies.map(study => ({ ...study, session_ref: session })))) return false;
        if (studies.some(({ task_ref, original_request }) => original_request !== undefined
          && original_request !== get_market_study_request(db, task_ref))) return false;
        continue;
      }
      if ("session_data" in snapshot && !is_session_data_current(db, session, snapshot.session_data, historical_account_at,
        account_purpose)) return false;
      let drawings: ChartDrawing[] | undefined;
      const is_chart_context = "kind" in snapshot && snapshot.kind === "chart_context";
      if ("verified_adjustments" in snapshot) {
        const saved = z.array(z.object({ original: chart_drawing })).safeParse(snapshot.verified_adjustments);
        if (!saved.success) return false;
        for (const { original } of saved.data) {
          if (!isDeepStrictEqual(original, get_owned_chart_drawing(db, active, original.drawing_ref,
            ref => ref !== active && has_chart_source(ref)))) return false;
        }
      }
      if (is_chart_context) {
        const saved = chart_context_result.safeParse(snapshot);
        if (!saved.success) return false;
        drawings = saved.data.drawings;
      } else if ("chart_drawings" in snapshot) {
        const saved = chart_revisions.safeParse(snapshot.chart_drawings);
        if (!saved.success) return false;
        drawings = saved.data;
      }
      if (drawings?.some(drawing => !isDeepStrictEqual(drawing,
        get_owned_chart_drawing(db, active, drawing.drawing_ref,
          ref => (!is_chart_context || can_include_source(ref)) && has_chart_source(ref),
          drawing.revision)))) return false;
    }
    function is_history_current(value: unknown) {
      if (typeof value !== "object" || value === null || !("history_query" in value)) return value === snapshot;
      if (!("input_ref" in value) || value.input_ref !== active) return false;
      const origin = !model_call_ref ? undefined : historical ? { kind: "reply" as const } : { kind: "model" as const, model_call_ref };
      const query = value.history_query;
      const search = typeof query === "object" && query !== null && "tool_name" in query && query.tool_name === "search_context";
      return is_session_history_snapshot_current(db, session, value, {
        read_record: search ? read_automatic_record : read_record,
        can_include_source: search ? can_include_source : undefined,
        is_reply_current: ref => { quoted.add(ref); return true; },
      }, batch, memory_successors, origin);
    }
    if (!is_history_current(snapshot)) return false;
    if (typeof snapshot === "object" && snapshot !== null && "reported_watch_layer" in snapshot
      && !isDeepStrictEqual(snapshot.reported_watch_layer, get_reported_watch_layer(db, session, active,
        ref => is_readable_session_reply_current(db, ref, reader)))) return false;
    if (typeof snapshot === "object" && snapshot !== null && "previous_watch_chart" in snapshot
      && !isDeepStrictEqual(snapshot.previous_watch_chart, get_previous_watch_chart(db, session, active,
        ref => is_readable_session_reply_current(db, ref, reader)))) return false;
    if (typeof snapshot === "object" && snapshot !== null && "watch_streak_closes" in snapshot
      && !isDeepStrictEqual(snapshot.watch_streak_closes, list_watch_streak_closes(db, session, active))) return false;
    if (typeof snapshot === "object" && snapshot !== null && ("watch_feedback" in snapshot || "delivered_watch_closes" in snapshot)) {
      const feedback = watch_reader ?? create_watch_feedback_reader(db, session, reader, batch, validation, memory_successors);
      if ("watch_feedback" in snapshot && !is_watch_feedback_context_current(db, session, active, snapshot.watch_feedback, feedback)) return false;
      if ("delivered_watch_closes" in snapshot) {
        // A close can cite the same Watch request. Keep its pre-write view out of the ordinary recall cache.
        const get_closes = memory_successors?.size || feedback.cancellations.length
          ? create_delivered_watch_close_reader(db, session, read => memoize_watch_read(() => reader, read),
            feedback.is_request_current, (active, source) => !!get_session_record(db, session, reader, source, active))
          : reader.get_watch_closes;
        if (!isDeepStrictEqual(snapshot.delivered_watch_closes, get_closes(active))) return false;
      }
    }
    if (typeof snapshot === "object" && snapshot !== null && "watch_controls" in snapshot) {
      const saved = z.array(watch_control_receipt).safeParse(snapshot.watch_controls);
      const current = list_input_watch_controls(db, session, active);
      if (!saved.success || saved.data.some(control => !current.some(row => isDeepStrictEqual(row, control)))) return false;
    }
    const account_result = session_account_facts_result.safeParse(snapshot);
    if (account_result.success) {
      if (!is_session_account_read_current(db, session, account_result.data.account, { historical_at: historical_account_at, purpose: account_purpose })) return false;
      continue;
    }
    if (typeof snapshot === "object" && snapshot !== null && "watch_registrations" in snapshot) {
      const saved = z.array(watch_registration_receipt).safeParse(snapshot.watch_registrations);
      if (!saved.success) return false;
      const current = new Map(list_input_watch_registrations(db, session, active, batch)
        .map(({ watch_ref, revision }) => [watch_ref, revision]));
      if (saved.data.some(({ watch_ref, revision }) => current.get(watch_ref) !== revision)) return false;
    }
    const { context, records } = read_context_snapshot(snapshot);
    for (const entry of records) {
      const saved = model_record_snapshot.safeParse(entry);
      if (!saved.success) continue;
      const current = (context?.records ? read_automatic_record : read_record)(db, session, saved.data, active);
      if (current?.content_json !== saved.data.content_json || current.successor_ref !== (saved.data.successor_ref ?? null)) return false;
    }
    if (!context) continue;
    const { orders, fills } = context;
    if (validation.recall_only && ((Array.isArray(orders) && orders.length) || (Array.isArray(fills) && fills.length))) return false;
    if (!are_model_facts_current(db, session, context)) return false;
    if (context.history_recall !== undefined && !is_history_current(context.history_recall)) return false;
    const history = context.history ?? [];
    const recent = context.history_projection === 1 && history.length
      ? new Map(get_recent_history(db, session, active, () => true, history.map(turn => turn.input_ref)).turns.map(turn => [turn.input_ref, turn]))
      : undefined;
    for (const { input_ref, reply, discussion, chart_drawings, text, discussion_only, attachment } of history) {
      if (!can_include_source(input_ref) || !isDeepStrictEqual(attachment, recent?.get(input_ref)?.attachment)) return false;
      if (recent) {
        const current = recent.get(input_ref);
        if (!current || discussion_only !== current.discussion_only || (text !== current.text && !(discussion_only && text === null))
          || !isDeepStrictEqual(discussion ?? null, current.discussion) || (reply !== null && reply !== current.reply)) return false;
      } else {
        if (reply === null && discussion === undefined && chart_drawings === undefined) continue;
        const origin = readable_discussion.get(session, active, input_ref, "processed", "resolved");
        if (!origin) return false;
        if (discussion !== undefined && (origin.source !== "http" || typeof origin.text !== "string"
          || !is_discussion_input(origin.text) || !isDeepStrictEqual(discussion, restore_user_message(origin.text).discussion))) return false;
      }
      if (chart_drawings !== undefined && !isDeepStrictEqual(chart_drawings, get_original_chart_reply_drawings(db, reader, input_ref))) return false;
      if (reply !== null || chart_drawings !== undefined) quoted.add(input_ref);
    }
    for (const { clarification_ref, clarification_json } of context.clarifications ?? []) {
      if (!can_include_source(clarification_ref)
        || !readable_discussion.get(session, active, clarification_ref, "needs_clarification", "resolved")) return false;
      if (clarification_question.safeParse(JSON.parse(clarification_json)).success) quoted.add(clarification_ref);
    }
    // Text quotes and chart sources share one dependency traversal. Cancellation receipts stay bound to the outer batch.
    for (const input_ref of quoted) {
      const status = reply_statuses?.get(input_ref);
      if (status === false) return false;
      if (status || checked_replies.has(input_ref)) continue;
      checked_replies.add(input_ref);
      const previous = get_reply_request(db, input_ref);
      if (previous?.session_id !== session || !is_reply_memory_current(db, input_ref, previous, reader, batch, validation)) return false;
      if (!is_reply_disposition_current(db, session, input_ref, previous)) return false;
      pending.push(...get_reply_contexts(db, reader, session, input_ref, previous.request_json)
        .map(snapshot => ({ active: input_ref, snapshot, model_call_ref: previous.model_call_ref, historical: true,
          historical_account_at: previous.historical_account_at ?? undefined,
          account_purpose: get_account_read_purpose(previous.tool_name) } as const)));
    }
  }
  if (reply_statuses) for (const input_ref of checked_replies) reply_statuses.set(input_ref, true);
  return true;
}

export function is_session_context_result_current(db: DatabaseSync, session: string, active: string, result: unknown,
  model_call_ref?: string, personal?: PersonalBinding) {
  const reader = create_session_context_reader(db, session, { memory_statuses: new Map(), personal });
  return are_session_contexts_current(db, session, reader, active, get_tool_context(result), undefined, undefined, model_call_ref);
}

// Only share successful checks within one synchronous request build for this input, before any writes.
export function create_watch_request_validator(db: DatabaseSync, session: string, active: string, personal?: PersonalBinding) {
  const replay: WatchReplay = { receipts: new Map(), authorized: new Set() };
  const reader = create_session_context_reader(db, session, { memory_statuses: new Map(), personal });
  return (ref: string) => is_watch_request_current(db, session, reader, active, ref, undefined, replay);
}

function is_watch_request_current(db: DatabaseSync, session: string, reader: SessionContextReader, active: string, model_call_ref: string,
  watch_reader?: WatchFeedbackReader, replay: WatchReplay = { receipts: new Map(), authorized: new Set() }) {
  try {
    // Publish a pair only after its snapshots and all transitive dependencies pass.
    const pairs = new Map(replay.pairs);
    const result = get_watch_request_contexts(db, session, active, model_call_ref, replay, get_watch_model_contexts.bind(null, pairs),
      (request, reads, batches, boundary_at, boundary_sequence) =>
        select_legacy_watch_reads(db, session, request, reads, batches, boundary_at, boundary_sequence));
    if (!result) return false;
    const unique = new Map(result.contexts.map(snapshot => [JSON.stringify(snapshot), snapshot]));
    if (!are_session_contexts_current(db, session, reader, active, [...unique.values()], undefined, undefined, undefined, { watch_reader })) return false;
    replay.pairs = pairs;
    for (const ref of result.pending) replay.authorized.add(ref);
    return true;
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof z.ZodError) return false;
    throw error;
  }
}

export function is_model_session_context_current(db: DatabaseSync, session: string, active: string, request_json: string,
  call?: { model_call_ref: string; include_watch_cancellations?: boolean; personal?: PersonalBinding | undefined }) {
  if (get_fill_replay_input(db, session, active)) {
    const snapshot = read_fill_replay_request(request_json);
    return !!snapshot && is_fill_replay_context_current(db, session, active, snapshot, create_session_reply_reader(db, session, call?.personal));
  }
  const reader = create_session_context_reader(db, session, { memory_statuses: new Map(), personal: call?.personal });
  if (call && db.prepare("SELECT 1 FROM inbox_events WHERE id=? AND kind='watch' AND source=?").get(active, market_watch_source)) {
    return is_watch_request_current(db, session, reader, active, call.model_call_ref);
  }
  const account_purpose = call ? get_model_account_read_purpose(db, call.model_call_ref) : "read";
  if (call && account_purpose === "proposal" && !are_model_order_proposal_bases_current(db, session, call.model_call_ref)) return false;
  return are_session_contexts_current(db, session, reader, active, get_model_contexts(request_json),
    call?.include_watch_cancellations ? { input_ref: active, model_call_ref: call.model_call_ref } : undefined, undefined, call?.model_call_ref,
    { account_purpose });
}

function is_reply_disposition_current(db: DatabaseSync, session: string, input_ref: string,
  row: Pick<z.infer<typeof reply_request>, "attribution" | "closed_clarifications">) {
  return (row.attribution === null || isDeepStrictEqual(row.attribution, get_input_attribution_summary(db, session, input_ref)))
    && (row.closed_clarifications === null || row.closed_clarifications === count_input_clarification_closures(db, session, input_ref));
}

function is_readable_session_reply_current(db: DatabaseSync, input_ref: string, reader?: SessionContextReader,
  { require_request = false, personal }: { require_request?: boolean; personal?: PersonalBinding | undefined } = {}) {
  const saved = reader?.reply_statuses.get(input_ref);
  if (saved !== undefined) return saved;
  const row = get_reply_request(db, input_ref);
  if (!row) return !require_request;
  reader ??= create_session_context_reader(db, row.session_id, { memory_statuses: new Map(), personal });
  const current = is_reply_memory_current(db, input_ref, row, reader)
    && (row.market_watch ? is_watch_request_current(db, row.session_id, reader, input_ref, row.model_call_ref)
      : are_session_contexts_current(db, row.session_id, reader, input_ref, get_reply_contexts(db, reader, row.session_id, input_ref, row.request_json),
        undefined, undefined, row.model_call_ref, { historical: true, historical_account_at: row.historical_account_at ?? undefined,
          account_purpose: get_account_read_purpose(row.tool_name) }))
    && is_reply_disposition_current(db, row.session_id, input_ref, row);
  reader.reply_statuses.set(input_ref, current);
  return current;
}

export function get_committed_order_context(db: DatabaseSync, session: string, active: string, request_json: string, tool_name: string) {
  const reader = create_session_context_reader(db, session);
  const validation: ContextValidation = { memory_statuses: new Map(), recovery: "committed_order" };
  const memory = get_input_memory_failure(db, active, { reader, validation });
  const current = are_session_contexts_current(db, session, reader, active, get_model_contexts(request_json), undefined,
    validation, undefined, { account_purpose: get_account_read_purpose(tool_name) });
  const status = get_context_status(current, validation);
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
      { model_call_ref: z.uuid().parse(call.model_call_ref), include_watch_cancellations: true })) continue;
    for (const ref of refs) closed.add(ref);
  }
  return closed.size;
}

export function get_legacy_memory_clarification_reply(db: DatabaseSync, message_ref: string, input_ref: string,
  { require_current = true }: { require_current?: boolean } = {}) {
  const legacy = get_legacy_memory_clarification(db, message_ref, input_ref);
  if (!legacy) return;
  const memory = get_input_memory_failure(db, input_ref);
  if (!memory) return;
  if (require_current && (!are_session_clarification_targets_current(db, legacy.session_ref, legacy.targets)
    || !is_model_session_context_current(db, legacy.session_ref, input_ref, legacy.request_json))) return;
  return `${build_memory_failure_summary(memory)}\n${memory_clarification_question}`;
}

export function is_session_reply_current(db: DatabaseSync, input_ref: string, personal?: PersonalBinding) {
  return is_readable_session_reply_current(db, input_ref, undefined, { personal });
}

function is_watch_reply_readable(db: DatabaseSync, input_ref: string, reader?: SessionContextReader) {
  return get_verified_watch_read(() => is_readable_session_reply_current(db, input_ref, reader, { require_request: true })) === true;
}

export function get_readable_topic_reminder(db: DatabaseSync, args: Parameters<typeof get_delivered_topic_reminder>[1]) {
  return get_delivered_topic_reminder(db, args, ref => is_watch_reply_readable(db, ref));
}

export function create_session_reply_reader(db: DatabaseSync, session_ref: string, personal?: PersonalBinding) {
  let reader: SessionContextReader | undefined;
  return (input_ref: string) => is_readable_session_reply_current(db, input_ref,
    reader ??= create_session_context_reader(db, session_ref, { memory_statuses: new Map(), personal }));
}

export function get_session_basis(db: DatabaseSync, session: string, active: string,
  call?: { model_call_ref: string; include_watch_cancellations: boolean }) {
  const version = db.prepare("SELECT default_version_id version_ref FROM trading_sessions WHERE id=?").get(session);
  if (!version) return;
  const candidates = db.prepare(`SELECT r.id record_ref FROM context_records r
    WHERE r.session_id=? AND r.account_id IS NULL AND r.kind IN ('evidence','correction')
    AND r.content_json->>'$.kind' IS NOT 'user_quote'
    AND NOT EXISTS (SELECT 1 FROM context_records n WHERE n.supersedes_id=r.id)
    AND NOT EXISTS (SELECT 1 FROM tool_calls t WHERE t.model_call_id=? AND t.tool_name='record_evidence'
      AND t.status='succeeded' AND json_extract(t.result_json,'$.record_ref')=r.id)
    ORDER BY r.rowid DESC`);
  const batch = call?.include_watch_cancellations ? { input_ref: active, model_call_ref: call.model_call_ref } : undefined;
  const reader = create_session_context_reader(db, session, { memory_statuses: new Map(), automatic_records: true });
  for (const row of candidates.iterate(session, call?.model_call_ref ?? null)) {
    const ref = z.uuid().parse(row.record_ref);
    if (is_model_record_readable(db, session, reader, ref, active, batch)) return { ...version, evidence_ref: ref };
  }
  return { ...version, evidence_ref: null };
}

export function build_session_context(db: DatabaseSync, session: string, scope: string, active: string, personal?: PersonalBinding) {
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
  // Projection, Memory provenance, and quoted replies share the reads for this operation.
  const reader = create_session_context_reader(db, session, { memory_statuses: new Map(), personal });
  const can_include_source = (ref: string) => reader.can_include_source(active, ref);
  const automatic_records: ContextValidation = { ...reader.validation, automatic_records: true };
  const records = ["'evidence','correction'", "'memory','summary','receipt'", "'observation'"].flatMap(kinds => {
    const rows = db.prepare(`SELECT ${record_fields} FROM context_records r WHERE ${readable} AND r.kind IN (${kinds})
      AND NOT (${discussion_memory_copy})
      AND (r.kind<>'memory' OR r.content_json->>'$.target.kind' IS NOT 'close')
      AND NOT EXISTS (SELECT 1 FROM context_records n WHERE n.supersedes_id=r.id) ORDER BY r.rowid DESC`);
    const visible = [];
    for (const row of rows.iterate(session)) {
      const record = project_model_record(db, session, reader, row, grants, active, undefined, automatic_records);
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
    const recap = project_model_record(db, session, reader, row, grants);
    if (!recap) continue;
    records.push(recap);
    if (++visible_recaps === 3) break;
  }
  const watches = db.prepare(`SELECT w.id watch_ref,w.kind,w.pinned_version_id version_ref,w.status,w.revision,w.next_due_at due_at_ms,
    w.capability_status,${build_watch_sampling_status_sql("w.status")} sampling_status,
    w.intent_json->>'$.trigger.kind' trigger,w.intent_json->>'$.trigger.instrument' instrument,w.intent_json->>'$.trigger.interval' interval,
    json_extract(w.intent_json,'$.purpose') purpose,json_extract(w.intent_json,'$.condition') condition
    FROM watches w LEFT JOIN market_watch_state sampling ON sampling.watch_id=w.id
    LEFT JOIN inbox_events a ON a.id=? AND a.scope_id=?
    WHERE w.session_id=? AND (a.source IS NOT '${market_watch_source}' OR EXISTS (
      SELECT 1 FROM json_each(a.payload_json,'$.checks') c WHERE json_extract(c.value,'$.watch_ref')=w.id))
    ORDER BY w.rowid DESC LIMIT 12`).all(active, scope, session);
  const pending_items = db.prepare(`SELECT i.proposal_id proposal_ref,i.id item_ref,i.kind,i.status FROM proposal_items i
    WHERE i.session_id=? AND i.status IN ('proposed','deferred') ORDER BY i.rowid DESC LIMIT 16`).all(session);
  const clarifications = db.prepare(`SELECT e.id clarification_ref,e.seq,${speaker_fields},json_extract(e.payload_json,'$.text') original,
    e.clarification_json,json_remove(e.clarification_json,'$.question') current_targets,
    e.clarification_message_id question_message_ref FROM inbox_events a JOIN inbox_events e ON ${prior_user_discussion}
    WHERE a.id=? AND a.scope_id=? AND e.needs_clarification=1 ORDER BY e.seq`)
    .all(active, scope).filter(row => can_include_source(z.uuid().parse(row.clarification_ref)))
    .map(({ current_targets, ...row }) => is_readable_session_reply_current(db, z.uuid().parse(row.clarification_ref), reader)
      ? row : { ...row, clarification_json: current_targets });
  const recent = get_recent_history(db, session, active, ref => is_readable_session_reply_current(db, ref, reader, { require_request: true }),
    undefined, can_include_source);
  const history = recent.turns.map(({ input_ref, seq, received_at_ms, text, reply, discussion, discussion_only, attachment }) => {
    const drawings = reply !== null ? get_original_chart_reply_drawings(db, reader, input_ref) : undefined;
    return { input_ref, seq, received_at_ms, text: discussion_only ? null : text, reply, ...(discussion && { discussion }),
      ...(discussion_only && { discussion_only }), ...(attachment && { attachment }), ...(drawings?.length && { chart_drawings: drawings }) };
  });
  // Binding-scoped history stays available through the explicit read tool, where a revoked citation has its own receipt.
  const recall_reader = create_history_reader(db, session, create_session_context_reader(db, session, {
    memory_statuses: new Map(), recall_only: true, automatic_records: true,
  }));
  const history_recall = get_history_recall(db, session, active, { ...recall_reader, can_include_source }, new Set(history.map(turn => turn.input_ref)),
    new Set(records.map(record => z.uuid().parse(record.record_ref))));
  const order_views = db.prepare(`SELECT v.id view_ref,v.proposal_id proposal_ref,v.revision,v.display_json,
    v.calculation_basis_json->>'$.input_ref' input_ref,
    (SELECT json_group_array(json_object('item_ref',i.id,'status',i.status) ORDER BY m.ordinal)
      FROM proposal_view_items m JOIN proposal_items i ON i.id=m.item_id WHERE m.view_id=v.id) items_json
    FROM proposal_views v WHERE v.session_id=? AND v.sealed_at IS NOT NULL
      AND json_extract(v.display_json,'$.approve.kind')='record_order_confirmation'
      AND NOT EXISTS (SELECT 1 FROM proposal_views n WHERE n.proposal_id=v.proposal_id AND n.revision>v.revision AND n.sealed_at IS NOT NULL)
    ORDER BY v.rowid DESC LIMIT 8`).all(session).map(({ input_ref, ...view }) =>
      typeof input_ref === "string" && !is_readable_session_reply_current(db, input_ref, reader) ? { ...view, display_json: null } : view);
  const order_binding = db.prepare(`SELECT id binding_ref,account_id account_ref,binding_generation generation
    FROM account_bindings WHERE session_id=? AND status='active'`).get(session);
  // A direct reply already names its source. The latest brief cannot supply a close for that quote.
  const has_topic_reply = db.prepare(`SELECT 1 FROM inbox_events WHERE id=? AND source GLOB 'telegram:*'
    AND json_type(payload_json,'$.reply_to')='text'`).get(active);
  const delivered_watch_closes = has_topic_reply ? undefined : reader.get_watch_closes(active);
  const can_read_watch_reply = (ref: string) => is_readable_session_reply_current(db, ref, reader);
  const previous_watch_chart = get_previous_watch_chart(db, session, active, can_read_watch_reply);
  const reported_watch_layer = get_reported_watch_layer(db, session, active, can_read_watch_reply);
  const watch_feedback = build_watch_feedback_context(db, session, active, create_watch_feedback_reader(db, session, reader));
  const trader_memory = get_session_personal_memory(db, session, active);
  return { system, ongoing_episode_version, records, watches, pending_items, clarifications, history, order_views, order_binding,
    history_projection: 1, ...(recent.truncated && { recent_history_truncated: true }), ...(history_recall && { history_recall }),
    ...(trader_memory && { personal_memory: trader_memory }),
    ...(recent.turns.some(turn => turn.reply_unavailable) && { recent_reply_unavailable: true }),
    ...(reported_watch_layer && { reported_watch_layer }),
    ...(previous_watch_chart && { previous_watch_chart }), ...(delivered_watch_closes && { delivered_watch_closes }),
    ...(watch_feedback.length && { watch_feedback }),
    ...build_episode_context(db, session, grants) };
}

const input_row = z.object({ seq: z.int(), received_at_ms: z.int(), source: z.string(), payload_json: z.string() });
const session_input = z.discriminatedUnion("kind", [input_row.extend({ kind: z.literal("watch") }),
  input_row.extend({ kind: z.literal("user_message"), actor: z.string(), user_id: z.string().nullable(), channel: z.enum(["http", "telegram"]) })]);

export function get_session_input(db: DatabaseSync, scope: string, input_ref: string) {
  const row = session_input.parse(db.prepare(`SELECT seq,kind,source,received_at received_at_ms,payload_json,
    e.principal_json->>'$.id' user_id,${speaker_fields} FROM inbox_events e
    WHERE id=? AND scope_id=? AND semantic_status='pending' AND (kind<>'watch' OR ${current_watch_input})`)
    .get(input_ref, scope, Date.now()));
  const { seq, kind, received_at_ms } = row;
  const origin = { input_ref, seq, received_at_ms };
  if (kind === "watch") {
    const { target: _route, ...event } = JSON.parse(row.payload_json);
    return { ...origin, kind, event };
  }
  const { text, reply_to, target, chart_context: viewport, dialogue_parent: parent } = z.object({
    text: z.string(), reply_to: z.string().optional(), dialogue_parent: dialogue_parent.optional(),
    chart_context: z.unknown().optional(), target: z.object({ channel: z.literal("telegram"), chat_id: z.string(), topic: z.object({
      kind: z.literal("topic"), topic_id: z.string(),
    }) }).optional() }).parse(JSON.parse(row.payload_json));
  const reply = reply_to && target && { source: row.source, target_json: JSON.stringify(target), remote_id: reply_to };
  const delivered = reply && get_delivered_topic_proposal(db, { scope_ref: scope, ...reply });
  const proposal_reply = delivered && delivered.kind === "original" ? { view_ref: delivered.view_ref, message_ref: delivered.message_ref,
    original: JSON.parse(delivered.display_json) } : undefined;
  const reminder = reply && row.channel === "telegram" && row.user_id
    ? get_readable_topic_reminder(db, { scope_id: scope, user_id: row.user_id, ...reply, before_seq: seq, received_at: received_at_ms })
    : undefined;
  const hint = row.channel === "http" ? chart_context.safeParse(viewport).data : undefined;
  const discussion = hint && restore_user_message(text).discussion;
  return { ...origin, kind, actor: row.actor, channel: row.channel, text, reminder, proposal_reply,
    ...(parent && { reply_to: parent }),
    ...(hint && (!discussion || is_same_chart_identity(hint, discussion)) && { chart_context: hint }) };
}

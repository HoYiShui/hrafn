import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { z } from "zod";
import { candle_interval_ms } from "../contracts/market.js";
import { market_watch_query, market_watch_sample, market_watch_slot_ms, parse_watch_candle } from "../contracts/market-watch.js";
import { instant, market_watch_reply, market_watch_source, market_watch_trigger, positive_price } from "../contracts/watch.js";
import { get_candle_reclaim_check, reclaim_dispositions } from "../watch/candle-reclaim.js";
import { market_watch_recheck_key } from "../runtime/market-watch.js";
import { failed_session_input_match } from "../runtime/session-queue.js";
import {
  input_kinds, json_limit_bytes, limit_rows, project_model_request, project_tool_call, read_count, read_elapsed_ms, read_json,
  read_label, read_object, read_ref, record_kinds, select_json, type DiagnosticRow,
} from "./inspect-projection.js";

export type ScopeLookup = { kind: "event"; id: string } | { kind: "request"; id: string; source: string | undefined };
type ScopeTarget = { kind: "scope"; id: string; since_ms: number; until_ms: number; lookup: ScopeLookup | undefined };
export type InspectTarget = { kind: "run"; id: string } | { kind: "watch"; id: string } | ScopeTarget;

const run_columns = `r.id, r.scope_id, c.kind scope_kind, r.status, r.claim_generation, r.created_at, r.started_at,
  r.finished_at, r.error_json->>'$.kind' error_kind`;
const run_source = `FROM main.agent_runs r JOIN main.conversation_scopes c ON c.id=r.scope_id`;
const run_failure_reasons = ["step_limit", "model_failure", "model_unavailable", "access_denied"] as const;
const joined_run = `LEFT JOIN main.agent_runs r ON r.id=e.run_id AND r.scope_id=e.scope_id`;
const market_processing = `e.semantic_status='processed' AND e.run_id IS NOT NULL
  AND octet_length(e.processing_json)<=${json_limit_bytes} AND e.processing_json->>'$.kind'='session'
  AND e.processing_json->>'$.result.session_ref'=(SELECT c.session_id FROM main.conversation_scopes c
    WHERE c.id=e.scope_id AND c.kind='session')`;
const input_columns = `e.id, e.source, e.kind, e.seq, e.semantic_status, e.received_at, e.incorporated_at, e.processed_at,
  e.resolved_at, e.run_id, r.id linked_run_id,
  e.source<>'${market_watch_source}' OR (r.id IS NOT NULL AND ${market_processing}) outcome_recorded,
  e.processing_json->>'$.kind' processing_kind, e.processing_json->>'$.outcome.kind' outcome,
  e.processing_json->>'$.outcome.reason' no_reply_reason, e.processing_json->>'$.result.state' command_state,
  CASE WHEN e.semantic_status='pending' AND r.id IS NOT NULL THEN coalesce(
    (SELECT coalesce(f.state_json->>'$.reason', '') FROM main.checkpoints f
      WHERE ${failed_session_input_match} AND EXISTS (
        SELECT 1 FROM main.conversation_scopes c WHERE c.id=e.scope_id AND c.kind='session')
      ORDER BY f.sequence DESC LIMIT 1),
    CASE WHEN r.status='failed' AND e.kind='user_message' THEN coalesce(r.error_json->>'$.kind', '') END
  ) END input_failure_reason`;
const run_event_columns = `v.id, v.run_id, v.kind, v.sequence, v.created_at`;
const watch_follow_ups = `e.scope_id=w.scope_id AND e.source='core:follow' AND e.kind='watch'`;
const watch_events = `${watch_follow_ups}
  AND e.payload_json->>'$.watch_ref'=w.id AND json_type(e.payload_json,'$.trigger_generation')='integer'
  AND (e.payload_json->>'$.trigger_generation') BETWEEN 1 AND w.trigger_generation
  AND e.source_event_id=w.id||':'||(e.payload_json->>'$.trigger_generation')`;
const watch_evidence_events = `${watch_follow_ups} AND CASE WHEN octet_length(e.payload_json)<=${json_limit_bytes} THEN (
  e.payload_json->>'$.kind'='evidence' AND e.source_event_id='evidence:'||(e.payload_json->>'$.record_ref')||':'||w.session_id
  AND json_type(e.payload_json,'$.dependents')='array' AND EXISTS (
    SELECT 1 FROM json_each(e.payload_json,'$.dependents') d WHERE d.type='text' AND d.value=w.id)) END`;
const market_trigger_kinds = ["candle_close", "price_cross", "candle_reclaim"] as const;
const market_dispositions = ["baseline", "no_crossing", "unknown", ...reclaim_dispositions] as const;
const watch_scopes = `SELECT w.id, w.session_id, w.pinned_version_id, w.trigger_generation, c.id scope_id,
    w.intent_json->>'$.trigger.kind' trigger_kind, w.kind, w.intent_json->'$.trigger' trigger_json,
    w.registration_json->>'$.market_registered_at_ms' registered_at_ms
  FROM main.watches w JOIN main.conversation_scopes c ON c.session_id=w.session_id AND c.kind='session'`;
const watch_scope = `${watch_scopes} WHERE w.id=?`;

function project_run(row: DiagnosticRow) {
  return {
    run_ref: read_ref(row.id),
    scope_ref: read_ref(row.scope_id),
    scope_kind: read_label(row.scope_kind, ["general", "session"]),
    status: read_label(row.status, ["queued", "running", "succeeded", "failed", "cancelled"]),
    created_at_ms: read_count(row.created_at),
    started_at_ms: read_count(row.started_at),
    finished_at_ms: read_count(row.finished_at),
    elapsed_ms: read_elapsed_ms(row.started_at, row.finished_at),
    claim_generation: read_count(row.claim_generation),
    error_kind: read_label(row.error_kind, run_failure_reasons),
  };
}

function project_input(row: DiagnosticRow) {
  const recorded_outcome = row.outcome_recorded === 1 ? read_label(row.outcome, ["reply", "no_reply"]) : null;
  const outcome = row.processing_kind === "session_command" && row.command_state === "replayed" ? "replayed"
    : recorded_outcome ?? (row.input_failure_reason !== null ? "failed" : null);
  return {
    event_ref: read_ref(row.id),
    kind: read_label(row.kind, input_kinds),
    channel: row.source === "http" ? "http" : typeof row.source === "string" && /^telegram:[0-9]+$/.test(row.source)
      ? "telegram" : row.source === "core:follow" || row.source === market_watch_source ? "core" : null,
    seq: read_count(row.seq),
    received_at_ms: read_count(row.received_at),
    incorporated_at_ms: read_count(row.incorporated_at),
    processed_at_ms: read_count(row.processed_at),
    resolved_at_ms: read_count(row.resolved_at),
    semantic_status: read_label(row.semantic_status, ["pending", "processed", "needs_clarification", "resolved"]),
    run_ref: read_ref(row.linked_run_id),
    run_state: row.run_id === null ? "not_run" : row.linked_run_id === null ? "run_record_missing" : "linked",
    processing_kind: read_label(row.processing_kind, ["general", "session", "session_command", "telegram_command",
      "inapplicable", "finished_text", "withdrawn_text"]),
    outcome,
    failure_reason: outcome === "failed" ? read_label(row.input_failure_reason, run_failure_reasons) : null,
    no_reply_reason: outcome === "no_reply" ? read_label(row.no_reply_reason, ["no_action_required", "already_addressed"]) : null,
  };
}

function project_run_event(row: DiagnosticRow) {
  return {
    event_ref: read_ref(row.id),
    run_ref: read_ref(row.run_id),
    sequence: read_count(row.sequence),
    at_ms: read_count(row.created_at),
    kind: read_label(row.kind, ["run_started", "input_incorporated", "step_started", "step_finished", "tool_started",
      "tool_finished", "proposal_presented", "final_reply", "run_finished"]),
  };
}

const delivery_columns = `m.id, m.operation, m.status, m.attempts, m.created_at, m.finished_at,
  m.target_snapshot_json->>'$.channel' channel, m.delivery_result_json->>'$.kind' result_kind`;
const market_delivery = `m.dedupe_key='${market_watch_reply}'||e.id AND m.operation='send' AND m.view_id IS NULL
  AND m.id=e.processing_json->>'$.message_ref' AND ${market_processing} AND e.processing_json->>'$.outcome.kind'='reply'
  AND EXISTS (SELECT 1 FROM main.agent_runs r WHERE r.id=e.run_id AND r.scope_id=e.scope_id)
  AND json_type(e.payload_json,'$.target')='object' AND json(m.target_snapshot_json)=e.payload_json->'$.target'`;

function project_delivery(row: DiagnosticRow) {
  return {
    event_ref: read_ref(row.input_id),
    message_ref: read_ref(row.id),
    purpose: read_label(row.purpose, ["follow_up", "reply", "pending_notice", "failure_notice", "linked_message"]),
    channel: read_label(row.channel, ["http", "telegram"]),
    operation: read_label(row.operation, ["send", "pin", "unpin", "edit"]),
    status: read_label(row.status, ["queued", "sending", "sent", "response_lost", "dead_letter", "cancelled"]),
    result_kind: read_label(row.result_kind, ["api_available", "sent", "response_lost", "rejected", "cancelled", "deferred",
      "observed_pinned", "observed_unpinned", "pin_conflict", "pin_unverified"]),
    attempts: read_count(row.attempts),
    created_at_ms: read_count(row.created_at),
    finished_at_ms: read_count(row.finished_at),
  };
}

function read_deliveries(db: DatabaseSync, events: string, params: SQLInputValue[], limit: number, market_history?: string) {
  const rows = db.prepare(`WITH RECURSIVE ${market_history ? `${market_history}, ` : ""}inputs AS (${events})
    SELECT e.id input_id, ${delivery_columns},
      CASE m.dedupe_key WHEN 'follow:'||e.id THEN 'follow_up' WHEN 'telegram:pending:'||e.id THEN 'pending_notice'
        WHEN 'telegram:failed:'||e.id THEN 'failure_notice' WHEN 'http:reply:'||e.id THEN 'reply'
        WHEN 'telegram:reply:'||e.id THEN 'reply' WHEN '${market_watch_reply}'||e.id THEN 'reply' ELSE 'linked_message' END AS purpose
    FROM inputs e JOIN main.outbox_messages m ON m.scope_id=e.scope_id AND CASE WHEN e.source='${market_watch_source}' THEN (
      ${market_delivery}
    ) WHEN e.follow_up_only=1 THEN m.dedupe_key='follow:'||e.id ELSE (
      m.id IN (e.clarification_message_id, e.processing_json->>'$.message_ref') OR
      m.dedupe_key IN ('follow:'||e.id, 'http:reply:'||e.id, 'telegram:reply:'||e.id, 'telegram:pending:'||e.id, 'telegram:failed:'||e.id)
    ) END ORDER BY m.created_at DESC, m.id, e.id LIMIT ?`).all(...params, limit + 1);
  return { state: rows.length ? "recorded" : "not_recorded", ...limit_rows(rows, limit, project_delivery) };
}

function read_run(db: DatabaseSync, id: string, limit: number) {
  const run = db.prepare(`SELECT ${run_columns} ${run_source} WHERE r.id=?`).get(id);
  if (!run) return { kind: "run_not_found" } as const;
  const scope_id = run.scope_id;
  if (typeof scope_id !== "string") return { kind: "database_unavailable" } as const;
  const inputs = db.prepare(`SELECT ${input_columns} FROM main.inbox_events e ${joined_run}
    WHERE e.run_id=? AND e.scope_id=? ORDER BY e.seq LIMIT ?`).all(id, scope_id, limit + 1);
  const events = db.prepare(`SELECT ${run_event_columns} FROM main.run_events v
    WHERE v.run_id=? ORDER BY v.sequence LIMIT ?`).all(id, limit + 1);
  const models = db.prepare(`SELECT m.id, s.step_index, m.provider, m.status, m.input_checkpoint_id, c.id checkpoint_id,
    c.state_json->>'$.active_input_ref' active_input_ref, json_array_length(c.state_json, '$.visible_input_refs') visible_input_count,
    m.created_at, m.finished_at, m.latency_ms, m.input_tokens, m.output_tokens, m.cached_tokens,
    m.error_json->>'$.kind' error_kind, ${select_json("m.request_json", "request_json")}
    FROM main.agent_steps s JOIN main.model_calls m ON m.step_id=s.id
    LEFT JOIN main.checkpoints c ON c.id=m.input_checkpoint_id AND c.run_id=s.run_id
      AND c.state_json->>'$.kind'='run_input' AND c.state_json->>'$.version'=1
    WHERE s.run_id=? ORDER BY s.step_index, m.created_at, m.id LIMIT ?`).iterate(id, limit + 1);
  const tools = db.prepare(`SELECT t.id, t.model_call_id, t.input_id, s.step_index, t.tool_name, t.status,
    t.created_at, t.finished_at, t.canonical_call_id IS NOT NULL is_alias, canonical.id IS NOT NULL canonical_visible,
    ${select_json("t.args_json", "args_json")}, ${select_json("coalesce(t.result_json, canonical.result_json)", "result_json")},
    ${select_json("coalesce(t.error_json, canonical.error_json)", "error_json")}
    FROM main.agent_steps s JOIN main.tool_calls t ON t.step_id=s.id JOIN main.agent_runs r ON r.id=s.run_id
    LEFT JOIN main.tool_calls canonical ON canonical.id=t.canonical_call_id AND canonical.canonical_call_id IS NULL
      AND canonical.status='succeeded' AND canonical.tool_name=t.tool_name
      AND canonical.args_json=t.args_json AND canonical.args_digest=t.args_digest AND canonical.input_id IS t.input_id
      AND EXISTS (SELECT 1 FROM main.agent_steps cs JOIN main.agent_runs cr ON cr.id=cs.run_id
        WHERE cs.id=canonical.step_id AND cr.scope_id=r.scope_id)
    WHERE s.run_id=? ORDER BY s.step_index, t.created_at, t.id LIMIT ?`).iterate(id, limit + 1);
  const model_calls = limit_rows(models, limit, row => {
    const active_input_ref = read_ref(row.active_input_ref);
    return {
      model_call_ref: read_ref(row.id),
      step_index: read_count(row.step_index),
      provider: read_label(row.provider, ["anthropic"]),
      status: read_label(row.status, ["running", "succeeded", "failed", "response_lost"]),
      error_kind: read_label(row.error_kind, ["failed", "response_lost", "max_tokens", "not_dispatched", "unavailable"]),
      input_checkpoint_ref: read_ref(row.checkpoint_id),
      input_state: row.checkpoint_id !== null ? "bound" : row.input_checkpoint_id === null ? "not_recorded" : "missing",
      active_input_ref,
      visible_input_count: read_count(row.visible_input_count),
      created_at_ms: read_count(row.created_at),
      finished_at_ms: read_count(row.finished_at),
      latency_ms: read_count(row.latency_ms),
      tokens: { input: read_count(row.input_tokens), output: read_count(row.output_tokens), cached: read_count(row.cached_tokens) },
      request: project_model_request(row, run.scope_kind, active_input_ref, limit),
    };
  });
  return { kind: "ok", report: {
    schema_version: 1, kind: "run", limit,
    run: project_run(run),
    execution: model_calls.rows.length ? "model_call_recorded" : run.started_at === null ? "not_started" : "no_model_call_recorded",
    inputs: limit_rows(inputs, limit, project_input),
    run_events: limit_rows(events, limit, project_run_event),
    model_calls,
    tool_calls: limit_rows(tools, limit, project_tool_call),
    deliveries: read_deliveries(db, `SELECT e.*, 0 follow_up_only FROM run_inputs e WHERE e.source<>'${market_watch_source}'
      OR EXISTS (SELECT 1 FROM market_attempts a WHERE a.event_id=e.id AND a.disposition='triggered')`,
    [id, scope_id, scope_id], limit, run_market_history),
  } } as const;
}

function read_scope_lookup(db: DatabaseSync, { id, since_ms, until_ms, lookup }: ScopeTarget) {
  if (!lookup) return null;
  const input_match = lookup.kind === "event" ? "e.id=?" : "e.source_event_id=? AND (? IS NULL OR e.source=?)";
  const input_params = lookup.kind === "event" ? [lookup.id] : [lookup.id, lookup.source ?? null, lookup.source ?? null];
  const inputs = db.prepare(`SELECT ${input_columns} FROM main.inbox_events e ${joined_run}
    WHERE e.scope_id=? AND e.received_at BETWEEN ? AND ? AND ${input_match} LIMIT 2`).all(id, since_ms, until_ms, ...input_params);
  const event = lookup.kind === "event" ? db.prepare(`SELECT ${run_event_columns} FROM main.run_events v
    JOIN main.agent_runs r ON r.id=v.run_id WHERE r.scope_id=? AND v.id=? AND v.created_at BETWEEN ? AND ?`)
    .get(id, lookup.id, since_ms, until_ms) : undefined;
  if (inputs.length + Number(event !== undefined) > 1) return { state: "ambiguous" };
  const input = inputs[0];
  if (input) return { state: "matched", event_type: "inbox", event: project_input(input), run_id: input.linked_run_id };
  if (event) return { state: "matched", event_type: "run", event: project_run_event(event), run_id: event.run_id };
  return { state: "not_found" };
}

function read_scope(db: DatabaseSync, target: ScopeTarget, limit: number) {
  const { id, since_ms, until_ms } = target;
  const scope_kind = read_label(db.prepare("SELECT kind FROM main.conversation_scopes WHERE id=?").get(id)?.kind, ["general", "session"]);
  if (scope_kind === null) return { kind: "scope_not_found" } as const;
  const report = { schema_version: 1, kind: "scope", scope_ref: read_ref(id), scope_kind, limit, since_ms, until_ms };
  const lookup = read_scope_lookup(db, target);
  if (lookup) {
    const { run_id, ...match } = lookup;
    const run = typeof run_id === "string" ? db.prepare(`SELECT ${run_columns} ${run_source} WHERE r.id=? AND r.scope_id=?`)
      .get(run_id, id) : undefined;
    return { kind: "ok", report: { ...report, lookup: match, run: run ? project_run(run) : null } } as const;
  }
  const runs = db.prepare(`SELECT ${run_columns} ${run_source} WHERE r.scope_id=? AND r.created_at<=?
    AND (r.finished_at IS NULL OR r.finished_at>=?) ORDER BY r.created_at DESC, r.id LIMIT ?`).all(id, until_ms, since_ms, limit + 1);
  const inputs = db.prepare(`SELECT ${input_columns} FROM main.inbox_events e ${joined_run}
    WHERE e.scope_id=? AND e.received_at BETWEEN ? AND ? ORDER BY e.received_at DESC, e.seq DESC LIMIT ?`)
    .all(id, since_ms, until_ms, limit + 1);
  const events = db.prepare(`SELECT ${run_event_columns} FROM main.run_events v JOIN main.agent_runs r ON r.id=v.run_id
    WHERE r.scope_id=? AND v.created_at BETWEEN ? AND ? ORDER BY v.created_at DESC, r.id, v.sequence DESC LIMIT ?`)
    .all(id, since_ms, until_ms, limit + 1);
  return { kind: "ok", report: { ...report, runs: limit_rows(runs, limit, project_run), inputs: limit_rows(inputs, limit, project_input),
    run_events: limit_rows(events, limit, project_run_event) } } as const;
}

function project_watch_trigger(row: DiagnosticRow) {
  const payload = read_object(read_json(row.payload_json));
  const source = read_object(payload?.source);
  const source_time = payload?.source_time_us;
  return {
    ...project_input(row),
    trigger_generation: read_count(row.trigger_generation),
    evidence: {
      state: row.payload_json_oversize === 1 ? "size_limit" : row.record_id !== null ? "linked"
        : source ? "record_missing" : "no_source_record",
      record_ref: read_ref(row.record_id),
      revision: read_count(row.record_revision),
      kind: read_label(row.record_kind, record_kinds),
      source_time_us: typeof source_time === "string" && /^\d{1,19}$/.test(source_time) ? source_time : null,
      observed_at_ms: read_count(payload?.observed_at_ms),
      as_of_ms: read_count(payload?.as_of_ms),
      close_at_ms: read_count(payload?.close_at_ms),
      acquired_at_ms: read_count(payload?.acquired_at_ms),
      monitoring: payload?.monitoring === false ? false : null,
      due_at_ms: read_count(payload?.due_at_ms),
      checked_at_ms: read_count(payload?.checked_at_ms),
      due_count: read_count(payload?.due_count),
      last_due_at_ms: read_count(payload?.last_due_at_ms),
      next_due_at_ms: read_count(payload?.next_due_at_ms),
    },
  };
}

const market_receipt = z.object({
  trigger: market_watch_trigger, query: market_watch_query, sample: market_watch_sample,
  slot_ms: instant, checked_at_ms: instant, disposition: z.enum(market_dispositions), skipped_slots: z.int().nonnegative(),
  previous: z.object({ price: positive_price, source_time_ms: instant }).nullable().optional(),
  cooldown_until_ms: instant.nullable().optional(),
});

function read_market_receipt(value: unknown, observed_at: unknown, registered_at: unknown) {
  const parsed = market_receipt.safeParse(read_json(value));
  if (!parsed.success) return null;
  const receipt = parsed.data;
  const { sample, query, trigger, slot_ms, checked_at_ms, disposition } = receipt;
  const query_kind = trigger.kind === "candle_reclaim" ? "candle_close" : trigger.kind;
  if (query.kind !== query_kind || query.instrument !== trigger.instrument || query.as_of_ms > slot_ms) return null;
  if (trigger.kind === "candle_reclaim" ? !get_candle_reclaim_check(receipt) : disposition === "no_reclaim") return null;
  if (slot_ms > checked_at_ms) {
    // A backward clock step between selecting and committing a slot records a miss without an evaluation.
    if (sample.status !== "unknown" || sample.reason !== "missed_slot" || slot_ms % market_watch_slot_ms !== 0
      || receipt.previous !== undefined || receipt.cooldown_until_ms !== undefined) return null;
    if (query.kind === "candle_close" && (trigger.kind === "price_cross" || query.interval !== trigger.interval)) return null;
    const interval_ms = query.kind === "candle_close" ? candle_interval_ms[query.interval] : market_watch_slot_ms;
    const registration = instant.safeParse(registered_at);
    if (!registration.success || query.as_of_ms !== slot_ms - slot_ms % interval_ms) return null;
    const registered_slot = registration.data - registration.data % interval_ms;
    if (receipt.skipped_slots >= (query.as_of_ms - registered_slot) / interval_ms) return null;
  }
  if (sample.status === "unknown") return observed_at === null && disposition === "unknown" ? receipt : null;
  if (disposition === "unknown" || query.as_of_ms !== slot_ms || sample.observed_at_ms !== observed_at
    || sample.observed_at_ms > checked_at_ms || sample.source_time_ms > sample.observed_at_ms) return null;
  if (query.kind === "candle_close") {
    if (trigger.kind === "candle_reclaim") return receipt;
    return trigger.kind === "candle_close" && query.interval === trigger.interval && disposition === "triggered"
      && parse_watch_candle(query, sample).status === "current" ? receipt : null;
  }
  return sample.kind === "best_bid" && sample.instrument === query.instrument && sample.source_time_ms >= slot_ms
    && (disposition === "baseline" ? receipt.previous === null : receipt.previous != null) ? receipt : null;
}

// A recheck keeps the request timestamp. The Inbox sequence records when it was appended.
const next_market_batch = `n.source=e.source AND n.source_event_id='${market_watch_recheck_key}'||e.id
  AND n.scope_id=e.scope_id AND n.seq>e.seq AND n.kind=e.kind AND n.principal_json IS NULL AND n.schema_version=e.schema_version
  AND e.semantic_status='processed'
  AND ((e.processing_json='{"kind":"inapplicable"}' AND e.processed_at=max(e.received_at,n.received_at)) OR EXISTS (
    SELECT 1 FROM main.outbox_messages m WHERE m.scope_id=e.scope_id AND ${market_delivery} AND m.status='cancelled'
  )) AND CASE WHEN octet_length(n.payload_json)<=${json_limit_bytes} THEN (
    json_remove(n.payload_json,'$.checks')=json_remove(e.payload_json,'$.checks')
    AND json_type(n.payload_json,'$.checks')='array'
    AND json_array_length(n.payload_json,'$.checks')<json_array_length(e.payload_json,'$.checks')
  ) END`;

const market_batch_checks = `market_originals AS MATERIALIZED (
    SELECT e.id,e.scope_id,e.seq,e.source_event_id,e.received_at,e.payload_json,e.payload_json->>'$.slot_ms' slot_ms
    FROM original_events e WHERE e.kind='watch' AND e.principal_json IS NULL AND e.schema_version=1
    AND CASE WHEN octet_length(e.payload_json)<=${json_limit_bytes} THEN (
      e.payload_json->>'$.kind'='market_observation' AND json_type(e.payload_json,'$.slot_ms')='integer'
      AND json_type(e.payload_json,'$.target')='object' AND json_type(e.payload_json,'$.checks')='array'
      AND e.received_at>=e.payload_json->>'$.slot_ms'
    ) END
  ), market_batches(parent_event_id,event_id,seq,payload_json) AS MATERIALIZED (
    SELECT NULL,id,seq,payload_json FROM market_originals
    UNION ALL
    SELECT e.id,n.id,n.seq,n.payload_json FROM market_batches b JOIN main.inbox_events e ON e.id=b.event_id
    JOIN main.inbox_events n ON ${next_market_batch}
  ), market_batch_checks AS MATERIALIZED (
    SELECT b.event_id,j.key ordinal,j.value check_json,CAST(j.value->>'$.watch_ref' AS TEXT) watch_id,
      CAST(j.value->>'$.record_ref' AS TEXT) record_id,j.value->>'$.disposition' disposition,
      count(*) OVER (PARTITION BY b.event_id,CAST(j.value->>'$.watch_ref' AS TEXT)) watch_check_count
    FROM market_batches b CROSS JOIN json_each(b.payload_json,'$.checks') j WHERE j.type='object'
  )`;

const market_receipt_fields = `r.id, r.content_json, r.observed_at, r.created_at, w.id watch_id, w.session_id, w.scope_id,
  w.registered_at_ms, r.content_json->>'$.slot_ms' slot_ms, r.content_json->>'$.query.as_of_ms' as_of_ms`;
const market_receipt_matches_watch = `r.session_id=w.session_id AND r.kind='receipt'
  AND r.account_id IS NULL AND r.source='${market_watch_source}' AND r.revision=1 AND r.schema_version=1
  AND r.scope_json->>'$.watch_ref'=w.id AND r.content_json->>'$.watch_ref'=w.id
  AND r.scope_json->>'$.system_version_ref'=w.pinned_version_id AND r.content_json->>'$.system_version_ref'=w.pinned_version_id
  AND w.kind='observation' AND w.trigger_kind IN (${market_trigger_kinds.map(kind => `'${kind}'`).join(",")})
  AND r.content_json->'$.trigger'=w.trigger_json
  AND json_type(r.content_json,'$.slot_ms')='integer' AND json_type(r.content_json,'$.query.as_of_ms')='integer'
  AND r.source_revision=CAST(r.content_json->>'$.query.as_of_ms' AS TEXT)
  AND r.created_at=r.content_json->>'$.checked_at_ms'`;

// The Inbox check is the receipt minus its storage timestamps, plus the pinned record ref.
// Each edge must preserve exact checks in parent order before a receipt can follow it.
const market_attempts = `market_roots AS MATERIALIZED (
    SELECT q.id record_id,q.watch_id,e.id event_id,e.seq,
      market_receipt_disposition(q.content_json,q.observed_at,q.registered_at_ms) disposition
    FROM receipts q CROSS JOIN market_originals e ON e.scope_id=q.scope_id AND e.slot_ms=q.slot_ms
      AND e.source_event_id=q.session_id||':'||q.slot_ms AND e.received_at=q.created_at
    CROSS JOIN market_batch_checks j ON j.event_id=e.id AND j.watch_id=q.watch_id AND j.record_id=q.id AND j.watch_check_count=1
    WHERE EXISTS (SELECT 1 FROM market_batch_checks c WHERE c.event_id=e.id AND c.disposition='triggered')
    AND CASE WHEN octet_length(q.content_json)<=${json_limit_bytes} THEN
      json_remove(j.check_json,'$.record_ref')=json_remove(q.content_json,'$.slot_ms','$.checked_at_ms') END
  ), market_edges AS MATERIALIZED (
    SELECT b.parent_event_id,b.event_id,b.seq FROM market_batches b WHERE b.parent_event_id IS NOT NULL
      AND EXISTS (SELECT 1 FROM market_batch_checks c WHERE c.event_id=b.event_id AND c.disposition='triggered')
      AND b.payload_json->'$.checks'=(
        SELECT json_group_array(json(p.check_json) ORDER BY p.ordinal) FROM market_batch_checks p
        WHERE p.event_id=b.parent_event_id AND EXISTS (
          SELECT 1 FROM market_batch_checks c WHERE c.event_id=b.event_id AND c.check_json=p.check_json
        )
      )
  ), market_attempts(record_id,watch_id,event_id,seq,disposition) AS (
    SELECT record_id,watch_id,event_id,seq,disposition FROM market_roots WHERE disposition IS NOT NULL
    UNION ALL
    SELECT a.record_id,a.watch_id,b.event_id,b.seq,a.disposition FROM market_attempts a
    JOIN market_edges b ON b.parent_event_id=a.event_id
    CROSS JOIN market_batch_checks j ON j.event_id=b.event_id AND j.watch_id=a.watch_id AND j.record_id=a.record_id
  )`;

// For triggers and deliveries, start with the receipts referenced by actual Inbox entries.
const inbox_market_history = `${market_batch_checks}, receipts AS MATERIALIZED (
    SELECT DISTINCT ${market_receipt_fields} FROM market_originals e
    JOIN market_batch_checks j ON j.event_id=e.id AND j.watch_check_count=1
    CROSS JOIN main.context_records r ON r.id=j.record_id
    CROSS JOIN w ON w.scope_id=e.scope_id AND w.id=j.watch_id
    WHERE ${market_receipt_matches_watch}
  ), ${market_attempts}`;

const watch_market_history = `w AS (${watch_scope}), original_events AS (
    SELECT e.* FROM w JOIN main.inbox_events e ON e.scope_id=w.scope_id
    WHERE e.source='${market_watch_source}' AND e.source_event_id GLOB w.session_id||':*'
  ), ${inbox_market_history}`;

// Walk back only from this Run's inputs, then validate the chain forward from its original receipt.
const run_market_history = `run_inputs AS MATERIALIZED (SELECT * FROM main.inbox_events WHERE run_id=? AND scope_id=?),
  w AS (${watch_scopes} WHERE c.id=?), ancestors(id,scope_id,source_event_id,seq) AS (
    SELECT id,scope_id,source_event_id,seq FROM run_inputs WHERE source='${market_watch_source}'
    UNION
    SELECT e.id,e.scope_id,e.source_event_id,e.seq FROM ancestors n JOIN main.inbox_events e
      ON n.source_event_id='${market_watch_recheck_key}'||e.id AND e.id=substr(n.source_event_id,${market_watch_recheck_key.length + 1})
      AND e.source='${market_watch_source}' AND e.scope_id=n.scope_id AND e.seq<n.seq
  ), original_events AS (
    SELECT e.* FROM ancestors a JOIN main.conversation_scopes c ON c.id=a.scope_id
    JOIN main.inbox_events e ON e.id=a.id WHERE a.source_event_id GLOB c.session_id||':*'
  ), ${inbox_market_history}`;

const latest_market_input = `e.id=(SELECT a.event_id FROM market_attempts a WHERE a.record_id=q.id ORDER BY a.seq DESC LIMIT 1)`;
const market_input_columns = `${input_columns}, json_array_length(e.payload_json,'$.checks') check_count`;
const market_receipt_columns = `q.id record_id, q.observed_at, q.registered_at_ms, q.slot_ms, q.as_of_ms, q.created_at checked_at_ms,
  ${select_json("q.content_json", "receipt_json")}`;

function project_market_check(row: DiagnosticRow) {
  const receipt = read_market_receipt(row.receipt_json, row.observed_at, row.registered_at_ms);
  const sample = receipt?.sample;
  const current = sample?.status === "current" ? sample : null;
  const missing = sample?.status === "unknown" ? sample : null;
  return {
    state: row.receipt_json_oversize === 1 ? "size_limit" : receipt ? "recorded" : "unknown",
    record_ref: read_ref(row.record_id),
    slot_ms: read_count(row.slot_ms),
    as_of_ms: read_count(row.as_of_ms),
    checked_at_ms: read_count(row.checked_at_ms),
    sample: {
      state: current ? "fresh" : missing ? "missing" : "unknown",
      reason: missing?.reason ?? null,
      source_time_ms: current?.source_time_ms ?? null,
      observed_at_ms: current?.observed_at_ms ?? null,
    },
    disposition: receipt?.disposition ?? "unknown",
    direction: receipt?.trigger.kind === "price_cross" || receipt?.trigger.kind === "candle_reclaim" ? receipt.trigger.direction : null,
    ...(receipt?.trigger.kind === "candle_reclaim" && { trigger: receipt.trigger,
      ...(current?.kind === "candles" && { candle: current.candles[0] }) }),
    skipped_slots: receipt?.skipped_slots ?? null,
    previous_source_time_ms: receipt?.previous?.source_time_ms ?? null,
    cooldown_until_ms: receipt?.cooldown_until_ms ?? null,
  };
}

function project_market_input(row: DiagnosticRow) {
  const check_count = read_count(row.check_count);
  return { ...project_input(row), check_count, coalesced: check_count === null ? null : check_count > 1 };
}

function read_market_watch(db: DatabaseSync, id: string, limit: number, watch: DiagnosticRow) {
  const checks = limit_rows(db.prepare(`WITH RECURSIVE w AS (${watch_scope}), receipts AS MATERIALIZED (
      SELECT ${market_receipt_fields} FROM w JOIN main.context_records r ON ${market_receipt_matches_watch}
      ORDER BY as_of_ms DESC, r.created_at DESC, r.id LIMIT ?
    ), original_events AS (
      SELECT DISTINCT e.* FROM receipts q JOIN main.inbox_events e ON e.source='${market_watch_source}'
        AND e.source_event_id=q.session_id||':'||q.slot_ms AND e.scope_id=q.scope_id AND e.received_at=q.created_at
    ), ${market_batch_checks}, ${market_attempts}
    SELECT ${market_receipt_columns}, ${market_input_columns}
    FROM receipts q LEFT JOIN main.inbox_events e ON ${latest_market_input} ${joined_run}
    ORDER BY q.as_of_ms DESC, q.created_at DESC, q.id`).iterate(id, limit + 1), limit, row => ({
    ...project_market_check(row), input: row.id === null ? null : project_market_input(row),
  }));
  const triggers = limit_rows(db.prepare(`WITH RECURSIVE ${watch_market_history}
    SELECT ${market_input_columns}, ${market_receipt_columns}
    FROM receipts q JOIN main.inbox_events e ON ${latest_market_input} ${joined_run}
    WHERE q.content_json->>'$.disposition'='triggered' ORDER BY q.slot_ms DESC, e.seq DESC, q.id LIMIT ?`).iterate(id, limit + 1), limit,
  row => ({ ...project_market_input(row), evidence: project_market_check(row) }));
  // Keep the candidate IDs outermost in the Inbox lookup, even when the delivery join is flattened.
  const deliveries = read_deliveries(db, `SELECT e.*, 0 follow_up_only FROM (SELECT DISTINCT event_id FROM market_attempts) a
    CROSS JOIN main.inbox_events e ON e.id=a.event_id
    UNION ALL SELECT e.*, 1 follow_up_only FROM w JOIN main.inbox_events e ON ${watch_evidence_events}`, [id], limit, watch_market_history);
  const trigger_state = watch.trigger_generation === 0 ? "not_triggered"
    : triggers.rows[0]?.evidence.slot_ms === watch.last_trigger_at ? "recorded" : "trigger_record_missing";
  return { trigger_state, sample_history: checks.rows.some(row => row.state === "recorded") ? "recorded" : "unknown",
    market_checks: checks, triggers, deliveries };
}

function read_watch(db: DatabaseSync, id: string, limit: number) {
  const watch = db.prepare(`SELECT w.id, w.kind, w.status, w.capability_status, w.revision, w.trigger_generation, w.next_due_at,
    w.created_at, w.finished_at, w.pinned_version_id, c.id scope_id,
    w.intent_json->>'$.trigger.kind' trigger_kind, w.intent_json->>'$.trigger.due_at_ms' trigger_due_at,
    w.intent_json->>'$.due_at_ms' timer_due_at, w.intent_json->>'$.trigger.interval_ms' interval_ms,
    w.intent_json->>'$.trigger.exchange' exchange, w.intent_json->>'$.trigger.network' network,
    w.registration_json->>'$.registration' registration, w.registration_json->>'$.reason' registration_reason,
    w.registration_json->>'$.market_last_trigger_at_ms' last_trigger_at
    FROM main.watches w LEFT JOIN main.conversation_scopes c ON c.session_id=w.session_id AND c.kind='session' WHERE w.id=?`).get(id);
  if (!watch) return { kind: "watch_not_found" } as const;
  const market_kind = watch.kind === "observation" ? read_label(watch.trigger_kind, market_trigger_kinds) : null;
  const market = market_kind ? read_market_watch(db, id, limit, watch) : null;
  const events = market ? [] : db.prepare(`WITH w AS (${watch_scope})
    SELECT ${input_columns}, ${select_json("e.payload_json", "payload_json")}, e.payload_json->>'$.trigger_generation' trigger_generation,
      cr.id record_id, cr.revision record_revision, cr.kind record_kind
    FROM w JOIN main.inbox_events e ON ${watch_events} ${joined_run}
    LEFT JOIN main.context_records cr ON cr.id=e.payload_json->>'$.source.record_ref'
      AND cr.revision=e.payload_json->>'$.source.revision' AND cr.session_id=w.session_id AND cr.account_id IS NULL AND cr.kind='observation'
    ORDER BY trigger_generation DESC, e.seq DESC LIMIT ?`).iterate(id, limit + 1);
  const triggers = limit_rows(events, limit, project_watch_trigger);
  const diagnostics = market ?? {
    trigger_state: watch.trigger_generation === 0 ? "not_triggered"
      : triggers.rows[0]?.trigger_generation === watch.trigger_generation ? "recorded" : "trigger_record_missing",
    sample_history: "unknown",
    triggers,
    deliveries: read_deliveries(db, `WITH w AS (${watch_scope})
      SELECT e.*, 0 follow_up_only FROM w JOIN main.inbox_events e ON ${watch_events}
      UNION ALL
      SELECT e.*, 1 follow_up_only FROM w JOIN main.inbox_events e ON ${watch_evidence_events}`, [id], limit),
  };
  const basis = db.prepare(`SELECT r.id, r.kind, r.revision, r.observed_at, l.relation FROM main.watches w
    JOIN main.context_links l ON l.target_watch_id=w.id
    JOIN main.context_records r ON r.id=l.source_record_id AND r.session_id=w.session_id AND r.account_id IS NULL
    WHERE w.id=? ORDER BY l.created_at DESC, l.id LIMIT ?`).all(id, limit + 1);
  return { kind: "ok", report: {
    schema_version: 1, kind: "watch", limit,
    watch: {
      watch_ref: read_ref(watch.id),
      scope_ref: read_ref(watch.scope_id),
      version_ref: read_ref(watch.pinned_version_id),
      kind: read_label(watch.kind, ["observation", "discussion_timer"]),
      status: read_label(watch.status, ["pending", "active", "interrupted", "cancelled", "completed", "superseded"]),
      capability_status: read_label(watch.capability_status, ["unverified", "available", "degraded", "unavailable"]),
      registration: read_label(watch.registration, ["pending", "registered", "unsupported", "failed"]),
      registration_reason: read_label(watch.registration_reason, ["scope_exited", "version_obsolete"]),
      revision: read_count(watch.revision),
      trigger_generation: read_count(watch.trigger_generation),
      trigger_kind: watch.kind === "discussion_timer" ? "discussion_timer"
        : market_kind ?? read_label(watch.trigger_kind, ["review", "mark_replay", "btc_bid_below", "unsupported"]),
      exchange: read_label(watch.exchange, ["hyperliquid", "backpack"]),
      network: read_label(watch.network, ["MAINNET", "TESTNET", "replay"]),
      due_at_ms: read_count(watch.kind === "discussion_timer" ? watch.timer_due_at : watch.trigger_due_at),
      interval_ms: read_count(watch.interval_ms),
      next_due_at_ms: read_count(watch.next_due_at),
      created_at_ms: read_count(watch.created_at),
      finished_at_ms: read_count(watch.finished_at),
    },
    ...diagnostics,
    basis: limit_rows(basis, limit, row => ({ record_ref: read_ref(row.id), kind: read_label(row.kind, record_kinds),
      revision: read_count(row.revision), observed_at_ms: read_count(row.observed_at),
      relation: read_label(row.relation, ["supports", "contradicts", "derived_from", "shared_with", "depends_on"]) })),
  } } as const;
}

export function read_inspect_target(db: DatabaseSync, target: InspectTarget, limit: number) {
  db.function("market_receipt_disposition", { deterministic: true, directOnly: true },
    (json, observed_at, registered_at) => read_market_receipt(json, observed_at, registered_at)?.disposition ?? null);
  switch (target.kind) {
    case "run": return read_run(db, target.id, limit);
    case "scope": return read_scope(db, target, limit);
    case "watch": return read_watch(db, target.id, limit);
  }
}

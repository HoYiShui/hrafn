import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { failed_session_input_match } from "../runtime/session-queue.js";
import {
  input_kinds, json_limit_bytes, limit_rows, project_model_request, project_tool_call, read_count, read_elapsed_ms, read_json, read_label,
  read_object, read_ref, record_kinds, select_json, type DiagnosticRow,
} from "./inspect-projection.js";

export type ScopeLookup = { kind: "event"; id: string } | { kind: "request"; id: string; source: string | undefined };
type ScopeTarget = { kind: "scope"; id: string; since_ms: number; until_ms: number; lookup: ScopeLookup | undefined };
export type InspectTarget = { kind: "run"; id: string } | { kind: "watch"; id: string } | ScopeTarget;

const run_columns = `r.id, r.scope_id, c.kind scope_kind, r.status, r.claim_generation, r.created_at, r.started_at,
  r.finished_at, r.error_json->>'$.kind' error_kind`;
const run_source = `FROM main.agent_runs r JOIN main.conversation_scopes c ON c.id=r.scope_id`;
const joined_run = `LEFT JOIN main.agent_runs r ON r.id=e.run_id AND r.scope_id=e.scope_id`;
const input_columns = `e.id, e.source, e.kind, e.seq, e.semantic_status, e.received_at, e.incorporated_at, e.processed_at,
  e.resolved_at, e.run_id, r.id linked_run_id,
  e.processing_json->>'$.kind' processing_kind, e.processing_json->>'$.outcome.kind' outcome,
  e.processing_json->>'$.outcome.reason' no_reply_reason, e.processing_json->>'$.result.state' command_state,
  CASE WHEN e.semantic_status='pending' AND r.id IS NOT NULL AND EXISTS (
    SELECT 1 FROM main.conversation_scopes c WHERE c.id=e.scope_id AND c.kind='session') THEN (
    SELECT coalesce(f.state_json->>'$.reason', '') FROM main.checkpoints f
    WHERE ${failed_session_input_match} ORDER BY f.sequence DESC LIMIT 1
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
const watch_scope = `SELECT w.id, w.session_id, w.trigger_generation, c.id scope_id
  FROM main.watches w JOIN main.conversation_scopes c ON c.session_id=w.session_id AND c.kind='session' WHERE w.id=?`;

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
    error_kind: read_label(row.error_kind, ["step_limit", "model_failure", "model_unavailable", "access_denied"]),
  };
}

function project_input(row: DiagnosticRow) {
  const outcome = row.processing_kind === "session_command" && row.command_state === "replayed" ? "replayed"
    : read_label(row.outcome, ["reply", "no_reply"]) ?? (row.input_failure_reason !== null ? "failed" : null);
  return {
    event_ref: read_ref(row.id),
    kind: read_label(row.kind, input_kinds),
    channel: row.source === "http" ? "http" : typeof row.source === "string" && /^telegram:[0-9]+$/.test(row.source)
      ? "telegram" : row.source === "core:follow" ? "core" : null,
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
    failure_reason: outcome === "failed" ? read_label(row.input_failure_reason, ["step_limit", "model_failure", "model_unavailable"]) : null,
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

function read_deliveries(db: DatabaseSync, events: string, params: SQLInputValue[], limit: number) {
  const rows = db.prepare(`WITH inputs AS (${events})
    SELECT e.id input_id, m.id, m.operation, m.status, m.attempts, m.created_at, m.finished_at,
      m.target_snapshot_json->>'$.channel' channel, m.delivery_result_json->>'$.kind' result_kind,
      CASE m.dedupe_key WHEN 'follow:'||e.id THEN 'follow_up' WHEN 'telegram:pending:'||e.id THEN 'pending_notice'
        WHEN 'telegram:failed:'||e.id THEN 'failure_notice' WHEN 'http:reply:'||e.id THEN 'reply'
        WHEN 'telegram:reply:'||e.id THEN 'reply' ELSE 'linked_message' END AS purpose
    FROM inputs e JOIN main.outbox_messages m ON m.scope_id=e.scope_id AND (
      m.dedupe_key='follow:'||e.id OR (e.follow_up_only=0 AND (
        m.id IN (e.clarification_message_id, e.processing_json->>'$.message_ref') OR
        m.dedupe_key IN ('http:reply:'||e.id, 'telegram:reply:'||e.id, 'telegram:pending:'||e.id, 'telegram:failed:'||e.id))))
    ORDER BY m.created_at DESC, m.id, e.id LIMIT ?`).all(...params, limit + 1);
  return {
    state: rows.length ? "recorded" : "not_recorded",
    ...limit_rows(rows, limit, row => ({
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
    })),
  };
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
    deliveries: read_deliveries(db, `SELECT e.*, 0 follow_up_only FROM main.inbox_events e WHERE e.run_id=? AND e.scope_id=?`,
      [id, scope_id], limit),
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

function read_watch(db: DatabaseSync, id: string, limit: number) {
  const watch = db.prepare(`SELECT w.id, w.kind, w.status, w.capability_status, w.revision, w.trigger_generation, w.next_due_at,
    w.created_at, w.finished_at, w.pinned_version_id, c.id scope_id,
    w.intent_json->>'$.trigger.kind' trigger_kind, w.intent_json->>'$.trigger.due_at_ms' trigger_due_at,
    w.intent_json->>'$.due_at_ms' timer_due_at, w.intent_json->>'$.trigger.interval_ms' interval_ms,
    w.intent_json->>'$.trigger.exchange' exchange, w.intent_json->>'$.trigger.network' network,
    w.registration_json->>'$.registration' registration, w.registration_json->>'$.reason' registration_reason
    FROM main.watches w LEFT JOIN main.conversation_scopes c ON c.session_id=w.session_id AND c.kind='session' WHERE w.id=?`).get(id);
  if (!watch) return { kind: "watch_not_found" } as const;
  const events = db.prepare(`WITH w AS (${watch_scope})
    SELECT ${input_columns}, ${select_json("e.payload_json", "payload_json")}, e.payload_json->>'$.trigger_generation' trigger_generation,
      cr.id record_id, cr.revision record_revision, cr.kind record_kind
    FROM w JOIN main.inbox_events e ON ${watch_events} ${joined_run}
    LEFT JOIN main.context_records cr ON cr.id=e.payload_json->>'$.source.record_ref'
      AND cr.revision=e.payload_json->>'$.source.revision' AND cr.session_id=w.session_id AND cr.account_id IS NULL AND cr.kind='observation'
    ORDER BY trigger_generation DESC, e.seq DESC LIMIT ?`).iterate(id, limit + 1);
  const triggers = limit_rows(events, limit, project_watch_trigger);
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
        : read_label(watch.trigger_kind, ["review", "mark_replay", "btc_bid_below", "unsupported"]),
      exchange: read_label(watch.exchange, ["hyperliquid", "backpack"]),
      network: read_label(watch.network, ["MAINNET", "TESTNET", "replay"]),
      due_at_ms: read_count(watch.kind === "discussion_timer" ? watch.timer_due_at : watch.trigger_due_at),
      interval_ms: read_count(watch.interval_ms),
      next_due_at_ms: read_count(watch.next_due_at),
      created_at_ms: read_count(watch.created_at),
      finished_at_ms: read_count(watch.finished_at),
    },
    trigger_state: watch.trigger_generation === 0 ? "not_triggered"
      : triggers.rows[0]?.trigger_generation === watch.trigger_generation ? "recorded" : "trigger_record_missing",
    sample_history: "unknown",
    triggers,
    basis: limit_rows(basis, limit, row => ({ record_ref: read_ref(row.id), kind: read_label(row.kind, record_kinds),
      revision: read_count(row.revision), observed_at_ms: read_count(row.observed_at),
      relation: read_label(row.relation, ["supports", "contradicts", "derived_from", "shared_with", "depends_on"]) })),
    deliveries: read_deliveries(db, `WITH w AS (${watch_scope})
      SELECT e.*, 0 follow_up_only FROM w JOIN main.inbox_events e ON ${watch_events}
      UNION ALL
      SELECT e.*, 1 follow_up_only FROM w JOIN main.inbox_events e ON ${watch_evidence_events}`, [id], limit),
  } } as const;
}

export function read_inspect_target(db: DatabaseSync, target: InspectTarget, limit: number) {
  switch (target.kind) {
    case "run": return read_run(db, target.id, limit);
    case "scope": return read_scope(db, target, limit);
    case "watch": return read_watch(db, target.id, limit);
  }
}

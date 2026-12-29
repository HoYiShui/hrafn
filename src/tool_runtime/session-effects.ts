import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { restore_user_message } from "../adapters/http/protocol.js";
import { is_telegram_session_tool, is_watch_write_tool, requires_http_input, type SessionTool } from "../contracts/conversation.js";
import { read_session_recap } from "../context/active-recap.js";
import { get_stored_session_account_facts } from "../context/facts.js";
import { health_operations } from "../delivery/health.js";
import { can_bind_account, get_binding_account_label, get_topic_binding_status } from "../trading/bindings.js";
import { list_attribution_facts } from "../trading/fact-attribution.js";
import { list_telegram_drafts, present_telegram_card } from "./telegram-forms.js";
import { is_watch_feedback_allowed } from "../context/watch-feedback.js";
import { evidence } from "../contracts/evidence.js";
import { source_version } from "../contracts/facts.js";
import type { SessionInput } from "../contracts/session.js";
import type { TelegramTarget } from "../contracts/protocols.js";
import type { z } from "zod";
import type { dialogue_parent, PersonalBinding } from "../contracts/personal.js";
import { market_watch_reply } from "../contracts/watch.js";
import { build_memory_failure_notice, build_memory_failure_summary, build_session_context, can_reference_current_record,
  count_input_clarification_closures, get_input_memory_failure, get_readable_record, prior_user_discussion, read_session_history } from "../context/conversation.js";
import { record_evidence } from "../context/evidence.js";
import { is_owned_memory } from "../context/memory-revisions.js";
import { are_session_clarification_targets_current, memory_clarification_question } from "../context/session-clarifications.js";
import { build_input_memory_failure_reply, get_input_attribution_summary } from "../context/session-results.js";
import { are_ordinary_reminders_enabled } from "../delivery/ordinary-reminders.js";
import { insert_outbox_message } from "../delivery/outbox-message.js";
import { record_fact_attribution } from "../trading/fact-attribution.js";
import { build_market_watch_close_label } from "../watch/close-display.js";
import { apply_watch_command } from "../watch/lifecycle.js";
import { get_market_study_request, list_current_studies, study_operations } from "../research/tasks.js";
import { read_session_study_analysis } from "../research/analysis-recall.js";
import { get_owned_study_input, list_market_study_selections } from "../context/market-study.js";
import { apply_chart_tool, build_watch_chart_drawings } from "./chart.js";

export type SessionOrigin = { entry_answer?: string; workspace_epoch?: string | undefined; required_quote?: z.infer<typeof dialogue_parent>;
  input: SessionInput; target: TelegramTarget | { channel: "http" } }
  & ({ kind: "user" | "fixed_watch" } | { kind: "market_watch"; event: unknown });
type Processing = Extract<SessionTool, { tool_name: "record_input_processing" }>;
type Resolution = Extract<SessionTool, { tool_name: "record_clarification_resolution" }>;

function record_input_processing(db: DatabaseSync, origin: SessionOrigin, { args, host }: Processing, personal?: PersonalBinding) {
  const { input, target, kind } = origin;
  const { scope_ref, input_ref, now, session_ref } = input;
  const blocking = args.kind === "blocking_clarification";
  if (blocking && (kind !== "user" || !are_session_clarification_targets_current(db, session_ref, args.targets))) return null;
  const memory_failure = kind === "user" ? get_input_memory_failure(db, input_ref, { personal }) : undefined;
  const closed_clarifications = memory_failure ? count_input_clarification_closures(db, session_ref, input_ref) : 0;
  const attribution = memory_failure ? get_input_attribution_summary(db, session_ref, input_ref) : undefined;
  const question = blocking ? memory_failure ? { content: memory_clarification_question } : args.question : null;
  const outcome = memory_failure ? { kind: "reply" as const, reply: { content: [
    build_input_memory_failure_reply(db, session_ref, input_ref,
      blocking ? build_memory_failure_summary(memory_failure) : build_memory_failure_notice(memory_failure),
      host.model_call_ref, closed_clarifications, attribution),
    question?.content,
  ].filter(Boolean).join("\n") } }
    : kind === "fixed_watch" ? { kind: "no_reply" as const, reason: "already_addressed", explanation: "Fixed reminder recorded by core" }
    : args.kind === "blocking_clarification" ? { kind: "reply" as const, reply: args.question } : args.outcome;
  if (outcome.kind === "reply" && outcome.reply.content.length > 4096) return null;
  let message_ref: string | null = null;
  if (outcome.kind === "reply") {
    const http = target.channel === "http";
    const label = origin.kind === "market_watch" ? build_market_watch_close_label(origin.event) : null;
    const muted = origin.kind === "market_watch" && (!are_ordinary_reminders_enabled(db, scope_ref)
      || db.prepare(`SELECT payload_json->>'$.ordinary_reminders_muted' muted FROM inbox_events WHERE id=?`).get(input_ref)?.muted === 1);
    const analysis = http && !memory_failure && !blocking && origin.entry_answer ? origin.entry_answer : outcome.reply.content;
    const annotated = label ? `${label}\n\n模型分析\n${analysis}` : analysis;
    // Preserve the complete notification if Telegram cannot fit the annotation.
    const text = http || annotated.length <= 4096 ? annotated : analysis;
    message_ref = insert_outbox_message(db, { scope_id: scope_ref,
      key: `${kind === "market_watch" ? market_watch_reply : `${target.channel}:reply:`}${input_ref}`, target_json: JSON.stringify(target),
      content_json: JSON.stringify({ text }), delivery: muted ? "muted" : target.channel, now });
  }
  const workflow = kind === "user" && target.channel === "http" && origin.workspace_epoch === host.core_instance
    && !memory_failure && !origin.entry_answer && args.kind === "done" && args.outcome.kind === "reply" ? args.outcome.workflow : undefined;
  const processing = JSON.stringify({ kind: "session", result: { session_ref }, message_ref, tool_call_ref: host.tool_call_ref,
    ...(workflow && { workspace_epoch: origin.workspace_epoch, workspace_action: workflow.workspace_action }),
    basis: blocking ? "blocking_clarification" : memory_failure ? "memory_result" : args.basis,
    ...(memory_failure && { memory_failure }), ...(closed_clarifications && { closed_clarifications }), ...(attribution && { attribution }),
    outcome: outcome.kind === "reply" ? { kind: "reply" } : outcome });
  const changed = db.prepare(`UPDATE inbox_events SET semantic_status=?,needs_clarification=?,clarification_json=?,
      clarification_message_id=?,processed_at=CASE WHEN ?=0 THEN max(received_at,?) END,processing_json=?
    WHERE id=? AND scope_id=? AND run_id=? AND semantic_status='pending' AND processing_json IS NULL`)
    .run(blocking ? "needs_clarification" : "processed", Number(blocking), question ? JSON.stringify({ ...args, question }) : null,
      blocking ? message_ref : null, Number(blocking), now, processing, input_ref, scope_ref, host.run_ref);
  if (changed.changes !== 1) throw new Error("Input processing conflict");
  return blocking ? { kind: args.kind, clarification_ref: input_ref, question_message_ref: message_ref, targets: args.targets }
    : { kind: args.kind, input_ref, message_refs: message_ref ? [message_ref] : [] };
}

function record_clarification_resolution(db: DatabaseSync, input: SessionInput, { args, host }: Resolution) {
  const refs = new Set(args.clarification_refs);
  if (refs.size !== args.clarification_refs.length) return null;
  const get_clarification = db.prepare(`SELECT e.resolved_by_event_id FROM inbox_events a
    JOIN inbox_events e ON ${prior_user_discussion}
    WHERE a.id=? AND e.id=? AND a.semantic_status='pending'
      AND json_extract(e.clarification_json,'$.kind')='blocking_clarification'
      AND ((e.semantic_status='needs_clarification' AND e.needs_clarification=1)
        OR (e.semantic_status='resolved' AND e.needs_clarification=0
          AND json_extract(e.resolution_json,'$.kind')=? AND json_extract(e.resolution_json,'$.explanation')=?))`);
  // Validate the whole request before updating any open clarification.
  const open_refs = [];
  const closures = [];
  for (const ref of refs) {
    const row = get_clarification.get(input.input_ref, ref, args.resolution.kind, args.resolution.explanation);
    if (!row) return null;
    const original_input = row.resolved_by_event_id;
    if (original_input === null) open_refs.push(ref);
    else if (typeof original_input !== "string") return null;
    closures.push({ clarification_ref: ref, resolved_by_input_ref: original_input ?? input.input_ref });
  }
  for (const ref of open_refs) {
    const changed = db.prepare(`UPDATE inbox_events SET semantic_status='resolved',needs_clarification=0,
      resolved_by_event_id=?,resolution_json=?,resolved_at=?,processed_at=max(received_at,?)
      WHERE id=? AND scope_id=? AND semantic_status='needs_clarification'`)
      .run(input.input_ref, JSON.stringify({ ...args.resolution, tool_call_ref: host.tool_call_ref }),
        input.now, input.now, ref, input.scope_ref);
    if (changed.changes !== 1) throw new Error("Clarification changed");
  }
  return { closures };
}

function record_memory(db: DatabaseSync, input: SessionInput, { args, host }: Extract<SessionTool, { tool_name: "record_memory" }>,
  personal?: PersonalBinding) {
  const { session_ref, input_ref, version_ref, now } = input;
  const scope = JSON.stringify({ system_version_ref: version_ref });
  const { target } = args;
  let revision = 1;
  let supersedes_id: string | null = null;
  if (target.kind !== "create") {
    if (!is_owned_memory(db, session_ref, input_ref, target.record_ref, version_ref)) return null;
    const previous = get_readable_record(db, session_ref, { record_ref: target.record_ref, revision: target.expected_revision }, input_ref,
      undefined, personal);
    if (!previous || previous.successor_ref !== null || !Number.isSafeInteger(target.expected_revision + 1)) return null;
    revision = target.expected_revision + 1;
    supersedes_id = target.record_ref;
  }
  const sources = [];
  if ("quote" in args) {
    const row = db.prepare(`SELECT payload_json->>'$.text' text,received_at FROM inbox_events e
      JOIN conversation_scopes c ON c.id=e.scope_id AND c.kind='session' AND c.session_id=?
      WHERE e.id=? AND e.scope_id=? AND e.seq=? AND e.kind='user_message' AND e.semantic_status='pending'
        AND e.principal_json->>'$.kind'='user'`).get(session_ref, input_ref, input.scope_ref, input.seq);
    if (typeof row?.text !== "string") return null;
    const body = input.channel === "http" ? restore_user_message(row.text).text : row.text;
    if (!body?.includes(args.quote)) return null;
    const feedback = "watch_feedback" in args ? args.watch_feedback : undefined;
    if (feedback && (!args.quote.includes(feedback.quote) || !is_watch_feedback_allowed(db, session_ref, input_ref, feedback))) return null;

    const existing = db.prepare(`SELECT id FROM context_records r WHERE r.session_id=? AND r.account_id IS NULL
      AND r.kind='evidence' AND r.source='user' AND r.revision=1 AND r.scope_json=?
      AND r.content_json->>'$.kind'='user_quote' AND r.content_json->>'$.input_ref'=? AND r.content_json->>'$.original'=?
      AND NOT EXISTS (SELECT 1 FROM context_records s WHERE s.supersedes_id=r.id)`).get(session_ref, scope, input_ref, args.quote);
    const excerpt_ref = typeof existing?.id === "string" ? existing.id : randomUUID();
    if (!existing) db.prepare(`INSERT INTO context_records (id,kind,session_id,scope_json,source,revision,content_json,schema_version,created_at)
      VALUES (?,'evidence',?,?,'user',1,?,1,?)`).run(excerpt_ref, session_ref, scope,
        JSON.stringify({ kind: "user_quote", input_ref, original: args.quote, received_at_ms: row.received_at }), now);
    sources.push({ record_ref: excerpt_ref, revision: 1 });
  } else {
    for (const ref of args.sources) {
      if (!can_reference_current_record(db, session_ref, ref, input_ref, personal)) return null;
      sources.push(ref);
    }
  }
  const record_ref = randomUUID();
  const content = { ...args, sources, input_ref, ...(supersedes_id && { tool_call_ref: host.tool_call_ref }) };
  db.prepare(`INSERT INTO context_records (id,kind,session_id,supersedes_id,scope_json,source,revision,content_json,schema_version,created_at)
    VALUES (?,'memory',?,?,?,'agent',?,?,1,?)`).run(record_ref, session_ref, supersedes_id, scope, revision, JSON.stringify(content), now);
  for (const ref of new Set(sources.map(source => source.record_ref))) db.prepare(`INSERT INTO context_links
    (id,source_record_id,relation,target_record_id,created_at) VALUES (?,?,'derived_from',?,?)`).run(randomUUID(), record_ref, ref, now);
  return { record_ref, revision };
}

export function apply_session_tool(db: DatabaseSync, origin: SessionOrigin, request: SessionTool, market_result?: unknown,
  personal?: PersonalBinding) {
  const { input, kind } = origin;
  const { session_ref, version_ref, scope_ref, input_ref, now } = input;
  if (input.channel === "telegram" && requires_http_input(request.tool_name)) return null;
  if (is_telegram_session_tool(request.tool_name) && (kind !== "user" || input.channel !== "telegram")) return null;
  if (origin.required_quote && is_watch_write_tool(request.tool_name)) return null;
  switch (request.tool_name) {
    case "get_session_options": {
      const accounts = db.prepare(`SELECT id FROM accounts ORDER BY created_at,id`).all().flatMap(({ id }) =>
        typeof id === "string" && can_bind_account(db, id) ? [{ account_ref: id, label: get_binding_account_label(db, id) }] : []);
      const deferred = db.prepare(`SELECT DISTINCT i.proposal_id proposal_ref,v.display_json->>'text' summary FROM proposal_items i
        JOIN proposal_view_items m ON m.item_id=i.id JOIN proposal_views v ON v.id=m.view_id AND v.sealed_at IS NOT NULL
        WHERE i.session_id=? AND i.status='deferred' AND i.kind<>'discussion_timer'
          AND NOT EXISTS (SELECT 1 FROM proposal_views n WHERE n.proposal_id=v.proposal_id AND n.revision>v.revision)
        ORDER BY v.sealed_at DESC LIMIT 10`).all(session_ref);
      const { pin } = health_operations.get_delivery_status.run(db, undefined);
      const health = { core: "ready", current_message_received: true, health_pin: pin && { enabled: pin.enabled,
        revision: pin.revision, pending: pin.pending.length, failed: pin.failures.length } };
      return { session_data: { health, accounts, binding: get_topic_binding_status(db, session_ref), deferred,
        drafts: list_telegram_drafts(db, input), facts: list_attribution_facts(db, input) } };
    }
    case "get_account_facts": return kind === "user" ? { session_data: { account: get_stored_session_account_facts(db, session_ref) } } : null;
    case "read_recap": {
      const refs = request.args.episode_refs;
      return { session_data: read_session_recap(db, input, refs && refs.length > 1 ? { kind: "read_recap", episode_refs: refs }
        : { kind: "read_recap", episode_ref: refs?.[0] }) };
    }
    case "present_session_proposal": return origin.target.channel === "telegram" && !get_input_memory_failure(db, input_ref, { personal })
      ? present_telegram_card(db, input, origin.target, request) : null;
    case "read_market_studies": {
      if (kind !== "user" || input.channel !== "http" || get_owned_study_input(db, input)?.semantic_status !== "pending") return null;
      const { task_ref } = request.args;
      const task = task_ref ? study_operations.read_market_study.run(db, { session_ref, task_ref }) : undefined;
      const rows = task_ref ? (task ? [task] : []) : list_current_studies(db, session_ref, 3);
      return { studies: rows.map(({ study }) => ({ ...study, original_request: get_market_study_request(db, study.task_ref) })) };
    }
    case "read_study_analysis": return kind === "user" && input.channel === "http"
      && get_owned_study_input(db, input)?.semantic_status === "pending"
      ? read_session_study_analysis(db, session_ref, request.args) : null;
    case "start_market_study": {
      // Identical retries already resolve to the canonical call. Reject a second effect in the commit transaction.
      if (kind !== "user" || input.channel !== "http" || db.prepare(`SELECT 1 FROM tool_calls WHERE input_id=?
        AND tool_name='start_market_study' AND status='succeeded' AND canonical_call_id IS NULL`).get(input_ref)) return null;
      const selection = list_market_study_selections(db, input, input.now)
        .find(item => item.annotation_index === request.args.annotation_index);
      return selection ? { task_ref: input_ref, status: "accepted", selection } : null;
    }
    case "draw_chart":
      if (kind === "market_watch") return build_watch_chart_drawings(db, input, request.args);
      return kind === "user" ? apply_chart_tool(db, input, request, market_result, personal) : null;
    case "get_chart_context":
    case "update_drawing":
    case "remove_drawing": return kind === "user" ? apply_chart_tool(db, input, request, market_result, personal) : null;
    case "build_session_context": {
      const value = request.args.source ? get_readable_record(db, session_ref, request.args.source, input_ref, undefined, personal)
        : build_session_context(db, session_ref, scope_ref, input_ref, personal);
      return value ? { context_json: JSON.stringify(value) } : null;
    }
    case "search_context":
    case "read_attachment":
    case "list_episodes":
    case "get_episode":
    case "list_watches": {
      const value = read_session_history(db, session_ref, input_ref, request, personal);
      return value ? { context_json: JSON.stringify(value) } : null;
    }
    case "record_input_processing": return record_input_processing(db, origin, request, personal);
    case "record_clarification_resolution": return kind !== "user" ? null : record_clarification_resolution(db, input, request);
    case "record_fact_attribution": return kind !== "user" ? null : record_fact_attribution(db, input, request);
    case "record_evidence": {
      if (kind !== "user") return null;
      const saved = record_evidence(db, input, evidence.parse(request.args), {
        can_reference: source => can_reference_current_record(db, session_ref, source, input_ref),
        can_notify_watch_dependents: !origin.required_quote,
      });
      return saved.state === "recorded" ? { record_ref: saved.record_ref, revision: saved.revision, affected_sessions: saved.affected_sessions } : null;
    }
    case "record_memory": return kind === "user" ? record_memory(db, input, request, personal) : null;
    case "register_watch": {
      const { trigger } = request.args.draft;
      if (kind !== "user" || !version_ref || (trigger.kind === "review" && trigger.due_at_ms <= now)) return null;
      const saved = apply_watch_command(db, input, { kind: "register_watch", args: { kind: "create", draft: {
        ...request.args.draft, basis: request.args.draft.basis?.map(ref => source_version.parse(ref)),
        system_version_ref: version_ref, scope: { kind: "session", session_ref } } } });
      return saved.state === "registered" ? { registration: saved.registration, watch_ref: saved.watch_ref, revision: saved.revision } : null;
    }
    case "pause_watch":
    case "resume_watch": {
      if (kind !== "user") return null;
      const saved = apply_watch_command(db, input, { kind: request.tool_name, args: request.args });
      return saved.state === "paused" || saved.state === "resumed"
        ? { status: saved.state, watch_ref: saved.watch_ref, revision: saved.revision } : null;
    }
    case "cancel_watch": {
      if (kind !== "user") return null;
      const saved = apply_watch_command(db, input, { kind: "cancel_watch", args: request.args }, request.host.tool_call_ref);
      return saved.state === "cancelled" ? { status: saved.state, watch_ref: saved.watch_ref, revision: saved.revision } : null;
    }
  }
}

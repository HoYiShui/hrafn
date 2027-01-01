import { is_public_source_tool, is_research_tool, public_research_observation } from "../contracts/research.js";
import { build_first_web_fetch_page, get_visible_web_fetch_result, read_web_fetch_page } from "./public-research.js";
import { get_research_skill, list_research_skills } from "./research-skills.js";
import { testnet_grants } from "../contracts/hl-testnet.js";
import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { dialogue_parent, personal_binding } from "../contracts/personal.js";
import { get_paired_session_turns, get_required_discussion_quote, has_paired_session_quote, is_paired_history_current } from "../context/paired-dialogue.js";
import { get_delivered_web_fetch_page, get_workspace_target } from "../context/dialogue-web-sources.js";
import { build_entry_frequency_answer } from "../context/entry-answer.js";
import { api_principal, is_discussion_input, is_discussion_only_input, restore_user_message, session_user_message } from "../adapters/http/protocol.js";
import { telegram_message_id, telegram_target, telegram_user_id } from "../adapters/telegram/protocol.js";
import { get_latest_model, get_pending_tool_batch, type ToolBatch } from "../agent/loop.js";
import { can_reference_current_record, get_session_basis, is_input_memory_current, is_model_session_context_current,
  is_session_context_result_current } from "../context/conversation.js";
import { is_chart_tool } from "../contracts/chart.js";
import { get_fill_replay_input } from "../context/fill-replay.js";
import { is_discussion_only_tool, is_market_watch_tool, is_order_write_tool, is_telegram_session_tool, parse_session_reply, requires_http_input, requires_session_tool_offer, session_access, session_access_request, session_receipt,
  session_account_facts_result, session_request, session_work, type SessionTool } from "../contracts/conversation.js";
import { is_market_tool, market_tool, parse_market_result, public_market_result } from "../contracts/market.js";
import { search_research_tools } from "../contracts/tool-search.js";
import { is_session_read_tool } from "../contracts/session-search.js";
import { can_access_analysis_input, get_study_analysis_input } from "../research/tasks.js";
import { verify_run_claim } from "../runtime/run_lifecycle.js";
import { bind_steering_input_if_running, is_tool_skipped } from "../runtime/session-steering.js";
import { get_session_active, is_session_batch_revoked, list_session_candidates } from "../runtime/session-queue.js";
import { define_operation } from "../store/db-operation.js";
import { get_effective_model_config } from "../store/model-config.js";
import { is_fact_attribution_input } from "../trading/fact-attribution.js";
import { market_watch_source } from "../contracts/watch.js";
import { is_watch_chart_result_current } from "../watch/chart-evidence.js";
import { current_watch_input } from "../watch/lifecycle.js";
import { get_chart_market_query } from "./chart.js";
import { apply_session_tool, type SessionOrigin } from "./session-effects.js";
import { apply_order_tool } from "./order-proposals.js";
import { channels as tool_channels, get_tool_state, record_tool_result, register_tool_call, verify_tool_binding, verify_work, type ToolState } from "./calls.js";

export const session_telegram_access = tool_channels.shape.telegram;
const channels = tool_channels.extend({ core_instance: z.uuid(),
  personal: personal_binding.optional() });
type SessionChannels = Omit<z.infer<typeof channels>, "core_instance">;
const access_request = channels.extend({ work: session_access_request });
const invocation = channels.extend({ request: session_request });
const commit_request = invocation.extend({ simulate: z.boolean().optional(), market_result: public_market_result.optional(),
  research_result: public_research_observation.optional(),
  account_result: session_account_facts_result.optional(),
  testnet: testnet_grants.optional() });
type Work = z.infer<typeof session_work>;
type Receipt = z.infer<typeof session_receipt>;
type Invocation = z.infer<typeof invocation>;
const topic_message = z.strictObject({ target: telegram_target, text: z.string().min(1).max(8192),
  reply_to: z.string().optional(), dialogue_parent: dialogue_parent.optional(), message_id: telegram_message_id.optional() });
const principal = z.strictObject({ kind: z.literal("user"), id: z.string() });
const session_row = z.object({ system_ref: z.uuid(), version_ref: z.uuid().nullable(), route_json: z.string(),
  source: z.string(), kind: z.string(), seq: z.int(), principal_json: z.string().nullable(), payload_json: z.string(),
  eligible: z.int(), owner_source: z.string(), owner_id: z.string().nullable() });

function get_origin(db: DatabaseSync, { api_enabled, telegram }: SessionChannels, { scope }: Work,
  input_ref: string, run: string | null, now: number): SessionOrigin | null {
  const row = session_row.safeParse(db.prepare(`SELECT s.system_id system_ref,s.default_version_id version_ref,s.route_json,
    e.source,e.kind,e.seq,e.principal_json,e.payload_json,owner.source owner_source,json_extract(owner.principal_json,'$.id') owner_id,
    CASE WHEN e.kind='watch' THEN ${current_watch_input} ELSE 1 END eligible
    FROM inbox_events e JOIN conversation_scopes c ON c.id=e.scope_id AND c.kind='session'
    JOIN trading_sessions s ON s.id=c.session_id AND s.status='active' JOIN trading_systems t ON t.id=s.system_id AND t.status<>'archived'
    JOIN inbox_events owner ON owner.scope_id=c.id AND owner.seq=1
    WHERE e.id=? AND e.scope_id=? AND s.id=? AND e.run_id IS ? AND (e.run_id IS NULL OR e.incorporated_checkpoint_id IS NOT NULL)`)
    .get(now, input_ref, scope.scope_ref, scope.session_ref, run));
  if (!row.success) return null;
  const { source, kind, seq, principal_json, payload_json, route_json, system_ref, version_ref, owner_id, owner_source } = row.data;
  const common = { seq, system_ref, version_ref, now, input_ref, session_ref: scope.session_ref, scope_ref: scope.scope_ref };
  const watch = kind === "watch";
  const origin = !watch ? "user" : source === market_watch_source ? "market_watch" : "fixed_watch";
  const payload = JSON.parse(payload_json);
  const user = principal.safeParse(principal_json && JSON.parse(principal_json));
  if (watch) {
    if (principal_json !== null || row.data.eligible !== 1) return null;
    if (origin === "market_watch") {
      if (!isDeepStrictEqual(payload.target, JSON.parse(route_json))) return null;
    } else if (!db.prepare(`SELECT 1 FROM outbox_messages WHERE scope_id=? AND dedupe_key=? AND target_snapshot_json=?
      AND operation='send' AND status<>'cancelled'`).get(scope.scope_ref, `follow:${input_ref}`, route_json)) return null;
  } else if (kind !== "user_message" || !user.success) return null;
  const input_origin = (origin === "market_watch" ? { kind: origin, event: payload } : { kind: origin }) satisfies {
    kind: SessionOrigin["kind"]; event?: unknown;
  };
  if (watch ? owner_source === "http" : source === "http") {
    const message = !watch ? session_user_message.safeParse(payload).data : undefined;
    if (!api_enabled || (watch ? owner_id !== api_principal.id || JSON.parse(route_json).channel !== "http"
      : user.data?.id !== api_principal.id || !message || !can_access_analysis_input(db, input_ref, scope.session_ref, true))) return null;
    const required_quote = message && get_required_discussion_quote(message.text, message.dialogue_parent);
    return { ...input_origin, input: { ...common, channel: "http" }, target: { channel: "http" },
      ...(required_quote && { required_quote }),
      ...(message && "workspace_epoch" in message && { workspace_epoch: message.workspace_epoch }) };
  }
  const id = watch ? owner_id : user.data?.id;
  if (!telegram || (watch ? owner_source : source) !== telegram.source || !id || !telegram.users.includes(id)) return null;
  const target = telegram_target.safeParse(JSON.parse(route_json));
  if (!target.success || target.data.topic.kind !== "topic" || !telegram.chats.includes(target.data.chat_id)) return null;
  if (!watch && (!topic_message.safeParse(payload).success || !isDeepStrictEqual(payload.target, target.data))) return null;
  return { ...input_origin, input: { ...common, channel: "telegram" }, target: target.data };
}

export function is_session_model_input_authorized(db: DatabaseSync, access: SessionChannels, work: Work, now: number,
  model: { input_ref: string; visible_input_refs: readonly string[]; request_json: string; model_call_ref: string; include_watch_cancellations: boolean }) {
  const active = get_origin(db, access, work, model.input_ref, work.run_ref, now);
  return !!active && model.visible_input_refs.every(ref => ref === model.input_ref || get_origin(db, access, work, ref, work.run_ref, now))
    && is_paired_history_current(db, model.input_ref, model.request_json, access.personal, active.required_quote)
    && is_model_session_context_current(db, work.scope.session_ref, model.input_ref, model.request_json, { ...model, personal: access.personal });
}

function receipt(request: SessionTool, outcome: unknown): Receipt {
  const { tool_call_ref, input_ref } = request.host;
  const parsed = session_receipt.parse({ schema_version: 1, kind: "session_tool", tool_name: request.tool_name, tool_call_ref, input_ref, outcome });
  if (is_market_tool(request.tool_name) && parsed.outcome.kind !== "rejected") {
    const { value } = parsed.outcome.kind === "duplicate" ? parsed.outcome.result : parsed.outcome;
    parse_market_result(market_tool.parse(request), value);
  }
  if (request.tool_name === "record_fact_attribution" && parsed.outcome.kind !== "rejected") {
    const { value } = parsed.outcome.kind === "duplicate" ? parsed.outcome.result : parsed.outcome;
    const { fact, target, expected_revision } = request.args;
    if (!("attribution_record_ref" in value) || !isDeepStrictEqual(value.fact, fact) || value.revision !== expected_revision + 1
      || (target.kind === "unresolved" ? value.target.kind !== "unresolved"
        : value.target.kind !== "episode" || (target.kind === "episode"
          ? value.target.episode_ref !== target.episode_ref || value.target.disposition !== "existing"
          : value.target.disposition !== "created"))) throw new Error("Invalid saved fact attribution receipt");
  }
  return parsed;
}

function get_prior_web_fetch_page(db: DatabaseSync, { host, args }: Extract<SessionTool, { tool_name: "read_web_fetch" }>,
  request_json: string, personal?: SessionChannels["personal"]) {
  if (args.source_input_ref === undefined || args.url === undefined) return;
  return get_delivered_web_fetch_page(db, host.scope.session_ref, host.input_ref, request_json,
    args.source_input_ref, args.url, args.start, personal);
}

function restore_tool_receipt(db: DatabaseSync, request: SessionTool, state: ToolState, personal?: SessionChannels["personal"]) {
  if (state.kind === "pending") return null;
  if (state.kind === "failed") return receipt(request, state.error);
  const { host, tool_name } = request;
  const { canonical } = state;
  const saved = tool_name === "web_fetch" ? JSON.parse(get_visible_web_fetch_result(JSON.stringify(state.value))) as unknown : state.value;
  if (request.tool_name === "read_web_fetch" && request.args.source_input_ref !== undefined) {
    const row = db.prepare("SELECT request_json FROM model_calls WHERE id=?").get(host.model_call_ref);
    if (typeof row?.request_json !== "string" || !isDeepStrictEqual(saved, get_prior_web_fetch_page(db, request, row.request_json, personal))) {
      return receipt(request, { kind: "rejected", reason: "item_not_applicable" });
    }
  }
  const read_personal = tool_name === "get_chart_context" || tool_name === "build_session_context" ? personal : undefined;
  if (is_session_read_tool(tool_name)
    && !is_session_context_result_current(db, host.scope.session_ref, host.input_ref, saved, undefined, read_personal)
    && !is_session_context_result_current(db, host.scope.session_ref, host.input_ref, saved, host.model_call_ref, read_personal)) {
    return receipt(request, { kind: "rejected", reason: "item_not_applicable" });
  }
  const result = { kind: "accepted", value: saved };
  return receipt(request, canonical ? { kind: "duplicate", canonical_tool_call_ref: canonical, result } : result);
}

function get_current_session_receipt(db: DatabaseSync, request: SessionTool, saved: Receipt, market_watch: boolean,
  personal?: SessionChannels["personal"]) {
  const { host, tool_name } = request;
  if (saved.outcome.kind === "rejected") return saved;
  const { value } = saved.outcome.kind === "duplicate" ? saved.outcome.result : saved.outcome;
  const stale_memory = tool_name === "record_memory" && !is_input_memory_current(db, host.input_ref, host.tool_call_ref, { personal });
  const stale_evidence = tool_name === "record_evidence" && (!("record_ref" in value)
    || !can_reference_current_record(db, host.scope.session_ref, value, host.input_ref));
  const stale_drawing = is_chart_tool(tool_name) && "chart_drawings" in value
    && (market_watch ? !is_watch_chart_result_current(db, { ...host.scope, input_ref: host.input_ref }, request.args, value)
      : !is_session_context_result_current(db, host.scope.session_ref, host.input_ref, value, undefined, personal));
  const stale_control = (tool_name === "pause_watch" || tool_name === "resume_watch")
    && !is_session_context_result_current(db, host.scope.session_ref, host.input_ref, value);
  return stale_memory || stale_evidence || stale_drawing || stale_control
    ? receipt(request, { kind: "rejected", reason: "item_not_applicable" }) : saved;
}

function recover_receipts(db: DatabaseSync, work: Work, batch: ToolBatch, core_instance: string, market_watch: boolean,
  personal?: SessionChannels["personal"]) {
  const receipts: Receipt[] = [];
  for (const call of batch.tools) {
    if (call.status !== "succeeded" && call.status !== "failed") continue;
    const request = session_request.parse({ kind: "session_tool", tool_name: call.tool_name, args: JSON.parse(call.args_json),
      host: { ...work, core_instance, input_ref: batch.input.active_input_ref, tool_call_ref: call.tool_call_ref,
        model_call_ref: batch.model_call_ref } });
    const saved = restore_tool_receipt(db, request, get_tool_state(db, request, batch.step_ref), personal);
    if (!saved) throw new Error("Missing tool result");
    receipts.push(get_current_session_receipt(db, request, saved, market_watch, personal));
  }
  return receipts;
}

function dismiss_fixed_watch_input_if_stale(db: DatabaseSync, work: Work, input_ref: string, now: number) {
  // The fixed Watch scanner skips live Runs. Keep this Run's binding and delivery history.
  const retired = db.prepare(`UPDATE inbox_events AS e SET semantic_status='processed',processed_at=max(received_at,?),
      processing_json='{"kind":"inapplicable"}' WHERE e.id=? AND e.run_id=? AND e.scope_id=?
      AND e.source='core:follow' AND e.kind='watch' AND e.semantic_status='pending'
      AND NOT ${current_watch_input}`)
    .run(now, input_ref, work.run_ref, work.scope.scope_ref, now);
  if (retired.changes) db.prepare(`UPDATE outbox_messages SET status='cancelled',finished_at=max(created_at,?)
    WHERE scope_id=? AND dedupe_key=? AND status='queued'`).run(now, work.scope.scope_ref, `follow:${input_ref}`);
}

function get_session_access(db: DatabaseSync, args: z.infer<typeof access_request>) {
  const { bound_inputs_only, ...work } = args.work;
  const { claim, now } = verify_work(db, work);
  const prior = get_latest_model(db, work.run_ref, "session");
  const snapshot = prior && z.object({ active_input_ref: z.uuid().nullable(), visible_input_refs: session_access.shape.visible_input_refs })
    .parse(JSON.parse(prior.state_json));
  const active_origin = snapshot?.active_input_ref && db.prepare(`SELECT kind,source,processing_json->>'$.kind' disposition
    FROM inbox_events WHERE id=?`).get(snapshot.active_input_ref);
  if (active_origin && active_origin.disposition === "steered" && snapshot?.active_input_ref) {
    bind_steering_input_if_running(db, claim.run_ref, snapshot.active_input_ref, now);
  }
  if (active_origin && active_origin.kind === "watch" && snapshot?.active_input_ref) {
    dismiss_fixed_watch_input_if_stale(db, work, snapshot.active_input_ref, now);
  }
  const access = { ...work, kind: "session_access", schema_version: 1, ...(args.personal && { personal: args.personal }) };
  if (prior && prior.phase !== "completed" && prior.phase !== "stopped" && snapshot) {
    const { active_input_ref: input_ref, visible_input_refs } = snapshot;
    const revoked = prior.phase === "tools" && is_session_batch_revoked(db, work.run_ref, prior.model_call_ref);
    const batch = prior.phase === "tools" && !revoked ? get_pending_tool_batch(db, claim) : null;
    const allowed = !revoked && input_ref !== null && is_session_model_input_authorized(db, args, work, now, {
      input_ref, visible_input_refs, request_json: prior.request_json,
      model_call_ref: prior.model_call_ref, include_watch_cancellations: !!batch,
    });
    if (!allowed && batch && batch.tools.some(call => call.status === "running" || call.status === "unregistered")) {
      // Persist the refusal with the local registrations so losing the access response cannot revive the remaining calls.
      const error = JSON.stringify({ kind: "access_denied", model_call_ref: batch.model_call_ref });
      const run = db.prepare(`UPDATE agent_runs SET error_json=? WHERE id=? AND status='running' AND claim_generation=?`)
        .run(error, work.run_ref, work.claim_generation);
      if (run.changes !== 1) throw new Error("Lost Session claim");
      for (const call of batch.tools) {
        if (call.status !== "running") continue;
        const request = session_request.parse({ kind: "session_tool", tool_name: call.tool_name, args: JSON.parse(call.args_json),
          host: { ...work, core_instance: args.core_instance, input_ref, tool_call_ref: call.tool_call_ref,
            model_call_ref: batch.model_call_ref } });
        const saved = restore_tool_receipt(db, request, get_tool_state(db, request, batch.step_ref), args.personal);
        const rejected = { kind: "rejected", reason: "input_not_eligible" } as const;
        const changed = db.prepare(`UPDATE tool_calls SET status=?,error_json=?,claim_generation=?,finished_at=max(?,created_at)
          WHERE id=? AND status='running' AND result_json IS NULL AND error_json IS NULL`)
          .run(saved ? "succeeded" : "failed", saved ? null : JSON.stringify(rejected), work.claim_generation, now, call.tool_call_ref);
        if (changed.changes !== 1) throw new Error("Session registration changed");
      }
    }
    const market_watch = active_origin && active_origin.kind === "watch" && active_origin.source === market_watch_source;
    const receipts = allowed && batch ? recover_receipts(db, work, batch, args.core_instance, market_watch === true, args.personal) : [];
    return session_access.parse({ ...access, input_ref, allowed, candidate_input_refs: visible_input_refs,
      visible_input_refs: allowed ? visible_input_refs : [], receipts });
  }
  const previous = snapshot?.active_input_ref ?? null;
  const candidates = list_session_candidates(db, work.scope.scope_ref, work.run_ref, previous, bound_inputs_only);
  const readable = new Set<string>();
  const remaining = candidates.filter(row => {
    const origin = get_origin(db, args, work, row.id, row.run_id, now);
    if (!origin) return true;
    if (origin.required_quote && !has_paired_session_quote(get_paired_session_turns(db, row.id, args.personal), origin.required_quote)) {
      db.prepare(`UPDATE inbox_events SET semantic_status='processed',processed_at=max(received_at,?),
        processing_json='{"kind":"inapplicable","reason":"paired_quote_unavailable"}' WHERE id=? AND semantic_status='pending'`)
        .run(now, row.id);
      return false;
    }
    readable.add(row.id);
    return true;
  });
  const active = get_session_active(remaining, previous, readable);
  // Keep the original candidate IDs so the Agent reauthorizes after the queue changes.
  return session_access.parse({ ...access, input_ref: active?.id ?? null, allowed: !!active && readable.has(active.id),
    ...(args.personal && { paired: true }),
    ...(active && readable.has(active.id) && args.personal && !get_fill_replay_input(db, work.scope.session_ref, active.id)
      && { paired_history: get_paired_session_turns(db, active.id, args.personal) }),
    candidate_input_refs: candidates.map(row => row.id), visible_input_refs: [...readable], receipts: [] });
}

function verify_invocation(db: DatabaseSync, args: Invocation) {
  const { host, tool_name } = args.request;
  if (host.core_instance !== args.core_instance) throw new Error("Expired core instance");
  const { claim, now, step, model_call_ref, preceding, following, visible_input_refs } = verify_tool_binding(db, args.request);
  const failed = preceding.some(t => t.status === "failed");
  const completion_blocked = tool_name === "record_input_processing" && (failed || following.some(t => t.tool_name !== tool_name));
  const finish_order_input = !failed && !following.length;
  const origin = get_origin(db, args, host, host.input_ref, host.run_ref, now);
  const replay = get_fill_replay_input(db, host.scope.session_ref, host.input_ref);
  if (replay) {
    const response_json = db.prepare("SELECT response_json FROM model_calls WHERE id=?").get(model_call_ref)?.response_json;
    // The parser creates the sole disposition from terminal text. Even a model-supplied disposition is a tool call.
    if (origin?.input.channel !== "http" || tool_name !== "record_input_processing" || preceding.length || following.length
      || typeof response_json !== "string" || parse_session_reply(response_json).content.some(block => block.type === "tool_use")) {
      throw new Error("Fill replay only accepts a final text reply");
    }
  }
  if (origin?.kind === "user") {
    const call = db.prepare("SELECT request_json FROM model_calls WHERE id=?").get(host.model_call_ref);
    if (!is_paired_history_current(db, host.input_ref, z.string().parse(call?.request_json), args.personal, origin.required_quote)) {
      throw new Error("Paired dialogue access changed");
    }
  }
  if ((is_research_tool(tool_name) || tool_name === "get_account_facts" || tool_name === "read_study_analysis")
    && (origin?.kind !== "user" || !db.prepare(`SELECT 1 FROM model_calls m,
    json_each(m.request_json,'$.tools') tool WHERE m.id=? AND json_extract(tool.value,'$.name')=?`)
    .get(host.model_call_ref, tool_name))) {
    throw new Error(is_research_tool(tool_name) ? "Research tool unavailable for this input" : "Tool unavailable for this input");
  }
  const watch_draw_chart = origin?.kind === "market_watch" && origin.input.channel === "http" && tool_name === "draw_chart";
  if (!origin || (origin.kind === "market_watch" && !is_market_watch_tool(tool_name, watch_draw_chart))
    || (origin.kind !== "user" && ((is_chart_tool(tool_name) && !watch_draw_chart)
      || tool_name === "record_clarification_resolution" || tool_name === "record_fact_attribution"
      || (args.request.tool_name === "record_input_processing" && args.request.args.kind === "blocking_clarification")))) {
    throw new Error("Ineligible Session input");
  }
  return { claim, now, step, origin, replay, completion_blocked, finish_order_input, model_call_ref, visible_input_refs };
}

function register_session_tool(db: DatabaseSync, args: Invocation) {
  const { request } = args;
  const { tool_name } = request;
  const { step, now, origin } = verify_invocation(db, args);
  // An Agent may still hold the batch it received before the steering transaction.
  if (is_tool_skipped(db, step, request.host.tool_call_ref)) {
    return receipt(request, { kind: "rejected", reason: "input_not_eligible" });
  }
  function prepare_chart_read() {
    if (request.tool_name !== "get_chart_context") return null;
    const query = get_chart_market_query(db, origin.input, request.args);
    return query ? { kind: "chart_market_query" as const, market_request: query.market_request } : null;
  }
  if (register_tool_call(db, request, step, now, args.personal) === "registered") return prepare_chart_read();
  const saved = restore_tool_receipt(db, request, get_tool_state(db, request, step), args.personal);
  return tool_name === "get_account_facts" || is_market_tool(tool_name) || is_research_tool(tool_name)
    ? saved : saved ? null : prepare_chart_read();
}

function commit_session_tool(db: DatabaseSync, args: z.infer<typeof commit_request>) {
  const { request } = args;
  const { host, tool_name } = request;
  const { step, origin, now, claim, replay, completion_blocked, finish_order_input, model_call_ref, visible_input_refs } = verify_invocation(db, args);
  const state = get_tool_state(db, request, step);
  const saved = restore_tool_receipt(db, request, state, args.personal);
  const saved_context_write_ineligible = (tool_name === "record_memory" || tool_name === "record_evidence")
    && saved && saved.outcome.kind !== "rejected"
    && !is_session_model_input_authorized(db, args, host, now, { input_ref: host.input_ref, visible_input_refs, model_call_ref,
      request_json: z.string().parse(db.prepare("SELECT request_json FROM model_calls WHERE id=?").get(model_call_ref)?.request_json),
      include_watch_cancellations: true });
  if (saved && state.kind !== "alias") {
    return saved_context_write_ineligible ? receipt(request, { kind: "rejected", reason: "item_not_applicable" })
      : get_current_session_receipt(db, request, saved, origin.kind === "market_watch", args.personal);
  }

  const new_context_write = !saved && (tool_name === "record_memory" || tool_name === "record_evidence");
  if (new_context_write) db.exec("SAVEPOINT context_result");
  let result = saved;
  let retained_tail: string | undefined;
  if (!result) {
    const row = db.prepare(`SELECT m.request_json,m.response_json,json_extract(m.request_json,'$.messages[0].content') snapshot,e.semantic_status,
      e.payload_json->>'$.text' text,e.payload_json->>'$.steer_event_ref' steer_event_ref,
      (e.processing_json->>'$.kind'='steered' AND e.processing_json->>'$.model_call_ref'=m.id) steered
      FROM model_calls m JOIN inbox_events e ON e.id=? WHERE m.id=?`)
      .get(host.input_ref, host.model_call_ref);
    const snapshot = JSON.parse(z.string().parse(row?.snapshot));
    const include_watch_cancellations = tool_name === "cancel_watch";
    const study_analysis = replay ? undefined : get_study_analysis_input(db, host.input_ref, host.scope.session_ref);
    const basis_current = replay || (study_analysis && Object.hasOwn(snapshot, "study_analysis")
      ? isDeepStrictEqual(study_analysis, snapshot.study_analysis)
      : isDeepStrictEqual(get_session_basis(db, host.scope.session_ref, host.input_ref, { model_call_ref, include_watch_cancellations }), snapshot.basis));
    const stale = !basis_current
      || ((tool_name === "record_memory" || tool_name === "record_evidence" || tool_name === "read_web_fetch")
        && !visible_input_refs.every(ref => get_origin(db, args, host, ref, host.run_ref, now)))
      || !is_model_session_context_current(db, host.scope.session_ref, host.input_ref, z.string().parse(row?.request_json),
        { model_call_ref, include_watch_cancellations, personal: args.personal });
    const http_text = origin.input.channel === "http" && typeof row?.text === "string" ? row.text : "";
    // An internal study can finish through Core's synthetic text disposition only.
    const effect_blocked = (study_analysis && (tool_name !== "record_input_processing"
      || parse_session_reply(z.string().parse(row?.response_json)).content.some(block => block.type === "tool_use")))
      || (origin.input.channel === "telegram" && requires_http_input(tool_name))
      || (is_telegram_session_tool(tool_name) && (origin.input.channel !== "telegram" || origin.kind !== "user"))
      || (tool_name === "present_session_proposal" && !finish_order_input)
      || (request.tool_name === "record_order_confirmation" && (is_fact_attribution_input(row?.text)
        || (row?.steer_event_ref && ("choices" in request.args ? request.args.choices : [request.args])
          .some(choice => choice.decision === "approve"))))
      || (is_order_write_tool(tool_name) && is_discussion_input(http_text))
      || (requires_session_tool_offer(tool_name)
        && !db.prepare("SELECT 1 FROM json_each(?,'$.tools') WHERE value->>'$.name'=?")
          .get(z.string().parse(row?.request_json), tool_name))
      || (is_discussion_only_input(http_text) && (!is_discussion_only_tool(tool_name)
        || (request.tool_name === "record_input_processing" && request.args.kind === "blocking_clarification")));
    const account_stale = tool_name === "get_account_facts" && args.account_result !== undefined && "source" in args.account_result.account
      && !is_session_context_result_current(db, host.scope.session_ref, host.input_ref, { session_data: { account: args.account_result.account } });
    // get_tool_state already verified this registration against the original input and model.
    const finishing_read = row?.steered === 1 && is_session_read_tool(tool_name);
    const applicable = !completion_blocked && !stale && !account_stale && !effect_blocked
      && (row?.semantic_status === "pending" || finishing_read);
    const workspace_allowed = applicable && request.tool_name === "record_input_processing" && request.args.kind === "done"
      && request.args.outcome.kind === "reply" && request.args.outcome.workflow !== undefined
      && origin.workspace_epoch === host.core_instance && get_effective_model_config(db).kind !== "disabled"
      && visible_input_refs.every(ref => get_origin(db, args, host, ref, host.run_ref, now))
      && get_workspace_target(db, host.scope.session_ref, host.input_ref, z.string().parse(row?.request_json),
        request.args.outcome.workflow.workspace_action, args.personal) !== undefined
      && !!db.prepare(`SELECT 1 FROM json_each(?,'$.tools') tool, json_tree(tool.value,'$.input_schema') field
        WHERE tool.value->>'$.name'='record_input_processing' AND field.key='workspace_action'`).get(z.string().parse(row?.request_json));
    const observation = args.research_result;
    const first_page = applicable && request.tool_name === "web_fetch" && observation?.research_tool === "web_fetch" && "text" in observation
      && observation.item.url === request.args.url && observation.known_at_ms === (request.args.known_at_ms ?? null)
      ? build_first_web_fetch_page(observation, host.tool_call_ref) : null;
    retained_tail = first_page?.retained_tail;
    const value = applicable
      ? tool_name === "get_proposal_view" || tool_name === "create_proposal" || tool_name === "replace_proposal_items"
        || tool_name === "record_order_confirmation"
        ? apply_order_tool(db, { ...origin, input: { ...origin.input, simulate: args.simulate === true, testnet: args.testnet } }, request,
          { claim, model_call_ref, snapshot, finish: finish_order_input })
        : tool_name === "get_account_facts" && args.account_result ? { session_data: { account: args.account_result.account } }
        : request.tool_name === "load_skill" ? get_research_skill(db, request.args)
        : request.tool_name === "read_web_fetch" ? (request.args.page_ref
          ? read_web_fetch_page(db, request, z.string().parse(row?.request_json))
          : get_prior_web_fetch_page(db, request, z.string().parse(row?.request_json), args.personal))
        : request.tool_name === "web_fetch" && observation && "text" in observation ? first_page?.page
        : is_research_tool(request.tool_name) ? observation
        : request.tool_name === "tool_search" ? search_research_tools(z.string().parse(row.request_json), request.args,
          () => list_research_skills(db))
        : is_market_tool(tool_name) ? parse_market_result(market_tool.parse(request), args.market_result)
          : apply_session_tool(db, { ...origin, workspace_epoch: workspace_allowed ? origin.workspace_epoch : undefined,
            input: { ...origin.input, simulate: args.simulate === true },
            ...(http_text && tool_name === "record_input_processing" && snapshot.context?.personal_memory?.entry_timing && {
              entry_answer: build_entry_frequency_answer(restore_user_message(http_text).text ?? "", snapshot.context.personal_memory),
            }) }, request, args.market_result, args.personal)
      : null;
    result = receipt(request, value ? { kind: "accepted", value } : { kind: "rejected",
      reason: (stale || account_stale) && !effect_blocked ? "item_not_applicable" : "invalid_reference" });
  }

  verify_run_claim(db, claim);
  const outcome = result.outcome;
  // Save the retained text with its first page in the same ToolCall.
  record_tool_result(db, host, now, outcome.kind === "accepted" && retained_tail
    ? { ...outcome, value: { ...outcome.value, retained_tail } } : outcome);
  // Commit the first revision with the canonical receipt, including on recovery after a lost response.
  if (request.tool_name === "start_market_study" && result.outcome.kind === "accepted") {
    db.prepare(`INSERT INTO market_studies(task_ref,revision,session_id,tool_call_id,options_json,status,created_at,updated_at)
      VALUES (?,1,?,?,?,'queued',?,?)`).run(host.input_ref, host.scope.session_ref, host.tool_call_ref,
        JSON.stringify(request.args), now, now);
  }
  const current = saved_context_write_ineligible ? receipt(request, { kind: "rejected", reason: "item_not_applicable" })
    : get_current_session_receipt(db, request, result, origin.kind === "market_watch", args.personal);
  if (new_context_write) {
    // The reader needs the successful receipt to follow the new Memory's model provenance.
    if (result.outcome.kind === "accepted" && current.outcome.kind === "rejected") {
      db.exec("ROLLBACK TO context_result");
      record_tool_result(db, host, now, current.outcome);
    }
    db.exec("RELEASE context_result");
  }
  return current;
}

export const conversation_operations = {
  get_session_access: define_operation("write", access_request, get_session_access),
  register_session_tool: define_operation("write", invocation, register_session_tool),
  commit_session_tool: define_operation("write", commit_request, commit_session_tool),
};

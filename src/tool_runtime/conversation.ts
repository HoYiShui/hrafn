import { is_public_source_tool, is_research_tool, public_research_observation } from "../contracts/research.js";
import { build_first_web_fetch_page, get_visible_web_fetch_result, read_web_fetch_page } from "./public-research.js";
import { get_research_skill, list_research_skills } from "./research-skills.js";
import { testnet_grants } from "../contracts/hl-testnet.js";
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { dialogue_parent, personal_binding } from "../contracts/personal.js";
import { get_paired_session_turns, is_paired_history_current } from "../context/paired-dialogue.js";
import { api_principal, is_discussion_input, is_discussion_only_input, session_user_message } from "../adapters/http/protocol.js";
import { telegram_message_id, telegram_target, telegram_user_id } from "../adapters/telegram/protocol.js";
import { get_pending_tool_batch, type ToolBatch } from "../agent/loop.js";
import { can_reference_current_record, get_session_basis, is_input_memory_current, is_model_session_context_current,
  is_session_context_result_current } from "../context/conversation.js";
import { is_chart_tool } from "../contracts/chart.js";
import { is_discussion_only_tool, is_market_watch_tool, is_order_write_tool, is_telegram_session_tool, parse_session_reply, requires_http_input, session_access, session_access_request, session_receipt,
  session_request, session_work, type SessionTool } from "../contracts/conversation.js";
import { is_market_tool, market_tool, parse_market_result, public_market_result } from "../contracts/market.js";
import { search_research_tools } from "../contracts/tool-search.js";
import { is_session_read_tool } from "../contracts/session-search.js";
import { can_access_analysis_input, get_study_analysis_input } from "../research/tasks.js";
import { run_claim, verify_run_claim } from "../runtime/run_lifecycle.js";
import { get_session_active, is_session_batch_revoked, list_session_candidates } from "../runtime/session-queue.js";
import { define_operation } from "../store/db-operation.js";
import { is_fact_attribution_input } from "../trading/fact-attribution.js";
import { market_watch_source } from "../contracts/watch.js";
import { is_watch_chart_result_current } from "../watch/chart-evidence.js";
import { current_watch_input } from "../watch/lifecycle.js";
import { get_chart_market_query } from "./chart.js";
import { apply_session_tool, type SessionOrigin } from "./session-effects.js";
import { apply_order_tool } from "./order-proposals.js";

export const session_telegram_access = z.strictObject({ source: z.string(), users: z.array(telegram_user_id), chats: z.array(z.string()) }).nullable();
const channels = z.strictObject({ api_enabled: z.boolean(), core_instance: z.uuid(), telegram: session_telegram_access,
  personal: personal_binding.optional() });
type SessionChannels = Omit<z.infer<typeof channels>, "core_instance">;
const access_request = channels.extend({ work: session_access_request });
const invocation = channels.extend({ request: session_request });
const commit_request = invocation.extend({ simulate: z.boolean().optional(), market_result: public_market_result.optional(),
  research_result: public_research_observation.optional(),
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

function verify_work(db: DatabaseSync, { scope, run_ref, claim_generation }: Work) {
  const row = db.prepare("SELECT lease_owner,lease_expires_at AS lease_expires_at_ms FROM agent_runs WHERE id=?").get(run_ref);
  const claim = run_claim.parse({ ...row, scope, run_ref, claim_generation });
  return { claim, now: verify_run_claim(db, claim) };
}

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
    if (!api_enabled || (watch ? owner_id !== api_principal.id || JSON.parse(route_json).channel !== "http"
      : user.data?.id !== api_principal.id || !session_user_message.safeParse(payload).success
        || !can_access_analysis_input(db, input_ref, scope.session_ref, true))) return null;
    return { ...input_origin, input: { ...common, channel: "http" }, target: { channel: "http" } };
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
  return model.visible_input_refs.every(ref => get_origin(db, access, work, ref, work.run_ref, now))
    && is_paired_history_current(db, model.input_ref, model.request_json, access.personal)
    && is_model_session_context_current(db, work.scope.session_ref, model.input_ref, model.request_json, { ...model, personal: access.personal });
}

function get_identity(request: SessionTool) {
  const json = JSON.stringify(request.args);
  const digest = createHash("sha256").update(json).digest("hex");
  const { input_ref } = request.host;
  const key = is_session_read_tool(request.tool_name) ? null
    : request.tool_name === "record_input_processing" ? `session:${input_ref}`
    : request.tool_name === "record_order_confirmation" ? `session:${input_ref}:${"choices" in request.args ? "choices" : request.args.view_ref}`
    : request.tool_name === "replace_proposal_items" ? `session:${input_ref}:${request.args.expected_view_ref}`
    : `session:${input_ref}:${digest}`;
  return { json, digest, key };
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

function lookup_call(db: DatabaseSync, request: SessionTool, step: string) {
  const { host, tool_name } = request;
  const { key, json, digest } = get_identity(request);
  const row = db.prepare(`WITH RECURSIVE attempts(id,idempotency_key,status) AS (
    SELECT id,idempotency_key,status FROM tool_calls WHERE tool_name=:tool AND idempotency_key=:key AND input_id=:input
    UNION ALL
    SELECT t.id,t.idempotency_key,t.status FROM attempts a JOIN tool_calls t ON t.tool_name=:tool AND t.input_id=:input
      AND t.idempotency_key=CASE WHEN a.idempotency_key=:key THEN :key||':retry' ELSE :key||':retry:'||a.id END
    WHERE a.status='failed' OR (:tool='record_memory' AND a.status='succeeded')
  ) SELECT t.status,t.canonical_call_id,coalesce(c.result_json,t.result_json) result,t.error_json
    FROM tool_calls t LEFT JOIN tool_calls c ON c.id=t.canonical_call_id
    WHERE t.id=:call AND t.host_call_id=t.id AND t.step_id=:step AND t.model_call_id=:model AND t.input_id=:input AND t.tool_name=:tool
      AND t.args_json=:json AND t.args_digest=:digest AND t.claim_generation<=:generation
      AND (t.canonical_call_id IS NULL OR (c.idempotency_key IS NOT NULL AND c.status='succeeded' AND c.input_id=t.input_id
        AND c.args_json=t.args_json AND c.args_digest=t.args_digest AND c.tool_name=t.tool_name AND c.canonical_call_id IS NULL))
      AND (coalesce(c.idempotency_key,t.idempotency_key) IS :key
        OR (t.status='failed' AND t.idempotency_key=:key||':failed:'||t.id)
        OR EXISTS (SELECT 1 FROM attempts WHERE id=coalesce(t.canonical_call_id,t.id)))`)
    .get({ call: host.tool_call_ref, step, model: host.model_call_ref, input: host.input_ref, tool: tool_name,
      json, digest, generation: host.claim_generation, key });
  if (!row) throw new Error("Invalid saved Session call");
  if (row.status === "failed") return receipt(request, JSON.parse(z.string().parse(row.error_json)));
  if (row.status !== "succeeded" && !row.canonical_call_id) return null;
  const stored = z.string().parse(row.result);
  const saved: unknown = JSON.parse(tool_name === "web_fetch" ? get_visible_web_fetch_result(stored) : stored);
  if (is_session_read_tool(tool_name)
    && !is_session_context_result_current(db, host.scope.session_ref, host.input_ref, saved)
    && !is_session_context_result_current(db, host.scope.session_ref, host.input_ref, saved, host.model_call_ref)) {
    return receipt(request, { kind: "rejected", reason: "item_not_applicable" });
  }
  const value = saved;
  const result = { kind: "accepted", value };
  return receipt(request, row.canonical_call_id ? { kind: "duplicate", canonical_tool_call_ref: row.canonical_call_id, result } : result);
}

function get_current_session_receipt(db: DatabaseSync, request: SessionTool, saved: Receipt, market_watch: boolean) {
  const { host, tool_name } = request;
  if (saved.outcome.kind === "rejected") return saved;
  const { value } = saved.outcome.kind === "duplicate" ? saved.outcome.result : saved.outcome;
  const stale_memory = tool_name === "record_memory" && !is_input_memory_current(db, host.input_ref, host.tool_call_ref);
  const stale_evidence = tool_name === "record_evidence" && (!("record_ref" in value)
    || !can_reference_current_record(db, host.scope.session_ref, value, host.input_ref));
  const stale_drawing = is_chart_tool(tool_name) && "chart_drawings" in value
    && (market_watch ? !is_watch_chart_result_current(db, { ...host.scope, input_ref: host.input_ref }, request.args, value)
      : !is_session_context_result_current(db, host.scope.session_ref, host.input_ref, value));
  const stale_control = (tool_name === "pause_watch" || tool_name === "resume_watch")
    && !is_session_context_result_current(db, host.scope.session_ref, host.input_ref, value);
  return stale_memory || stale_evidence || stale_drawing || stale_control
    ? receipt(request, { kind: "rejected", reason: "item_not_applicable" }) : saved;
}

function recover_receipts(db: DatabaseSync, work: Work, batch: ToolBatch, core_instance: string, market_watch: boolean) {
  const receipts: Receipt[] = [];
  for (const call of batch.tools) {
    if (call.status !== "succeeded" && call.status !== "failed") continue;
    const request = session_request.parse({ kind: "session_tool", tool_name: call.tool_name, args: JSON.parse(call.args_json),
      host: { ...work, core_instance, input_ref: batch.input.active_input_ref, tool_call_ref: call.tool_call_ref,
        model_call_ref: batch.model_call_ref } });
    const saved = lookup_call(db, request, batch.step_ref);
    if (!saved) throw new Error("Missing tool result");
    receipts.push(get_current_session_receipt(db, request, saved, market_watch));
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
  const prior = db.prepare(`SELECT c.state_json,m.id,m.status,m.request_json,s.status step_status,e.kind input_kind,e.source input_source
    FROM agent_steps s JOIN model_calls m ON m.step_id=s.id JOIN checkpoints c ON c.id=m.input_checkpoint_id AND c.run_id=s.run_id
    LEFT JOIN inbox_events e ON e.id=json_extract(c.state_json,'$.active_input_ref')
    WHERE s.run_id=? AND m.provider='anthropic' ORDER BY c.sequence DESC LIMIT 1`).get(work.run_ref);
  const snapshot = prior && z.object({ active_input_ref: z.uuid().nullable(), visible_input_refs: session_access.shape.visible_input_refs })
    .parse(JSON.parse(z.string().parse(prior.state_json)));
  if (prior?.input_kind === "watch" && snapshot?.active_input_ref) dismiss_fixed_watch_input_if_stale(db, work, snapshot.active_input_ref, now);
  const access = { ...work, kind: "session_access", schema_version: 1, ...(args.personal && { personal: args.personal }) };
  if (prior?.step_status === "running" && snapshot) {
    const { active_input_ref: input_ref, visible_input_refs } = snapshot;
    const revoked = prior.status === "succeeded" && is_session_batch_revoked(db, work.run_ref, z.uuid().parse(prior.id));
    const batch = prior.status === "succeeded" && !revoked ? get_pending_tool_batch(db, claim) : null;
    const allowed = !revoked && input_ref !== null && is_session_model_input_authorized(db, args, work, now, {
      input_ref, visible_input_refs, request_json: z.string().parse(prior.request_json),
      model_call_ref: z.uuid().parse(prior.id), include_watch_cancellations: !!batch,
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
        const saved = lookup_call(db, request, batch.step_ref);
        const rejected = { kind: "rejected", reason: "input_not_eligible" } as const;
        const changed = db.prepare(`UPDATE tool_calls SET status=?,error_json=?,claim_generation=?,finished_at=max(?,created_at)
          WHERE id=? AND status='running' AND result_json IS NULL AND error_json IS NULL`)
          .run(saved ? "succeeded" : "failed", saved ? null : JSON.stringify(rejected), work.claim_generation, now, call.tool_call_ref);
        if (changed.changes !== 1) throw new Error("Session registration changed");
      }
    }
    const market_watch = prior.input_kind === "watch" && prior.input_source === market_watch_source;
    const receipts = allowed && batch ? recover_receipts(db, work, batch, args.core_instance, market_watch) : [];
    return session_access.parse({ ...access, input_ref, allowed, candidate_input_refs: visible_input_refs,
      visible_input_refs: allowed ? visible_input_refs : [], receipts });
  }
  const previous = snapshot?.active_input_ref ?? null;
  const candidates = list_session_candidates(db, work.scope.scope_ref, work.run_ref, previous, bound_inputs_only);
  const readable = new Set(candidates.filter(row => get_origin(db, args, work, row.id, row.run_id, now)).map(row => row.id));
  const active = get_session_active(candidates, previous, readable);
  return session_access.parse({ ...access, input_ref: active?.id ?? null, allowed: !!active && readable.has(active.id),
    ...(args.personal && { paired: true }),
    ...(active && readable.has(active.id) && args.personal && { paired_history: get_paired_session_turns(db, active.id, args.personal) }),
    candidate_input_refs: candidates.map(row => row.id), visible_input_refs: [...readable], receipts: [] });
}

function verify_invocation(db: DatabaseSync, args: Invocation) {
  const { host, tool_name } = args.request;
  if (host.core_instance !== args.core_instance) throw new Error("Expired core instance");
  const { claim, now } = verify_work(db, host);
  const batch = get_pending_tool_batch(db, claim);
  const index = batch.tools.findIndex(t => t.tool_call_ref === host.tool_call_ref);
  const call = batch.tools[index];
  const preceding = batch.tools.slice(0, index);
  // A public read may pass other reads in its group, but must wait for everything through the last serial call.
  const required_preceding = is_public_source_tool(tool_name)
    ? preceding.slice(0, preceding.findLastIndex(t => !is_public_source_tool(t.tool_name)) + 1)
    : preceding;
  if (!call || batch.model_call_ref !== host.model_call_ref || batch.input.active_input_ref !== host.input_ref
    || call.tool_name !== tool_name || call.args_json !== JSON.stringify(args.request.args)
    || required_preceding.some(t => t.status !== "succeeded" && t.status !== "failed")) throw new Error("Unbound Session tool");
  const completion_blocked = tool_name === "record_input_processing" && (preceding.some(t => t.status === "failed")
    || batch.tools.slice(index + 1).some(t => t.tool_name !== "record_input_processing"));
  const origin = get_origin(db, args, host, host.input_ref, host.run_ref, now);
  if (origin?.kind === "user") {
    const call = db.prepare("SELECT request_json FROM model_calls WHERE id=?").get(host.model_call_ref);
    if (!is_paired_history_current(db, host.input_ref, z.string().parse(call?.request_json), args.personal)) {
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
  const finish_order_input = index === batch.tools.length - 1 && preceding.every(t => t.status === "succeeded");
  return { claim, now, step: batch.step_ref, origin, completion_blocked, finish_order_input, model_call_ref: batch.model_call_ref,
    visible_input_refs: batch.input.visible_input_refs };
}

function register_session_tool(db: DatabaseSync, args: Invocation) {
  const { request } = args;
  const { host, tool_name } = request;
  const { step, now, origin } = verify_invocation(db, args);
  function prepare_chart_read() {
    if (request.tool_name !== "get_chart_context") return null;
    const query = get_chart_market_query(db, origin.input, request.args);
    return query ? { kind: "chart_market_query" as const, market_request: query.market_request } : null;
  }
  if (db.prepare("SELECT 1 FROM tool_calls WHERE id=?").get(host.tool_call_ref)) {
    const saved = lookup_call(db, request, step);
    return is_market_tool(tool_name) || is_research_tool(tool_name) ? saved : saved ? null : prepare_chart_read();
  }
  const { key, json, digest } = get_identity(request);
  const find_effect = db.prepare(`SELECT id,input_id,args_json,args_digest,status FROM tool_calls
    WHERE tool_name=? AND idempotency_key=?`);
  let effect_key = key;
  let original = find_effect.get(tool_name, effect_key);
  // Keep the legacy first retry key. A stale canonical memory may need a new write under the same arguments.
  while (key && original?.input_id === host.input_ref && (original.status === "failed"
    || (tool_name === "record_memory" && !("quote" in request.args) && original.status === "succeeded"
      && !is_input_memory_current(db, host.input_ref, z.uuid().parse(original.id))))) {
    effect_key = effect_key === key ? `${key}:retry` : `${key}:retry:${z.uuid().parse(original.id)}`;
    original = find_effect.get(tool_name, effect_key);
  }
  if (original && (original.status !== "succeeded" || original.input_id !== host.input_ref
    || original.args_json !== json || original.args_digest !== digest)) throw new Error("Conflicting Session effect");
  db.prepare(`INSERT INTO tool_calls (id,step_id,model_call_id,input_id,host_call_id,tool_name,args_digest,args_json,
    idempotency_key,canonical_call_id,status,claim_generation,schema_version,created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,'running',?,1,?)`).run(host.tool_call_ref, step, host.model_call_ref, host.input_ref,
      host.tool_call_ref, tool_name, digest, json, original ? null : effect_key, original?.id ?? null, host.claim_generation, now);
  return original ? null : prepare_chart_read();
}

function commit_session_tool(db: DatabaseSync, args: z.infer<typeof commit_request>) {
  const { request } = args;
  const { host, tool_name } = request;
  const { step, origin, now, claim, completion_blocked, finish_order_input, model_call_ref, visible_input_refs } = verify_invocation(db, args);
  const saved = lookup_call(db, request, step);
  const saved_context_write_ineligible = (tool_name === "record_memory" || tool_name === "record_evidence")
    && saved && saved.outcome.kind !== "rejected"
    && !is_session_model_input_authorized(db, args, host, now, { input_ref: host.input_ref, visible_input_refs, model_call_ref,
      request_json: z.string().parse(db.prepare("SELECT request_json FROM model_calls WHERE id=?").get(model_call_ref)?.request_json),
      include_watch_cancellations: true });
  if (saved && (saved.outcome.kind !== "duplicate"
    || db.prepare("SELECT status FROM tool_calls WHERE id=?").get(host.tool_call_ref)?.status === "succeeded")) {
    return saved_context_write_ineligible ? receipt(request, { kind: "rejected", reason: "item_not_applicable" })
      : get_current_session_receipt(db, request, saved, origin.kind === "market_watch");
  }

  const new_context_write = !saved && (tool_name === "record_memory" || tool_name === "record_evidence");
  if (new_context_write) db.exec("SAVEPOINT context_result");
  let result = saved;
  let retained_tail: string | undefined;
  if (!result) {
    const row = db.prepare(`SELECT m.request_json,m.response_json,json_extract(m.request_json,'$.messages[0].content') snapshot,e.semantic_status,
      json_extract(e.payload_json,'$.text') text FROM model_calls m JOIN inbox_events e ON e.id=? WHERE m.id=?`)
      .get(host.input_ref, host.model_call_ref);
    const snapshot = JSON.parse(z.string().parse(row?.snapshot));
    const include_watch_cancellations = tool_name === "cancel_watch";
    const study_analysis = get_study_analysis_input(db, host.input_ref, host.scope.session_ref);
    const basis_current = study_analysis && Object.hasOwn(snapshot, "study_analysis")
      ? isDeepStrictEqual(study_analysis, snapshot.study_analysis)
      : isDeepStrictEqual(get_session_basis(db, host.scope.session_ref, host.input_ref, { model_call_ref, include_watch_cancellations }), snapshot.basis);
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
      || (tool_name === "record_order_confirmation" && is_fact_attribution_input(row?.text))
      || (is_order_write_tool(tool_name) && is_discussion_input(http_text))
      || (is_discussion_only_input(http_text) && (!is_discussion_only_tool(tool_name)
        || (request.tool_name === "record_input_processing" && request.args.kind === "blocking_clarification")));
    const applicable = !completion_blocked && !stale && !effect_blocked && row?.semantic_status === "pending";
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
        : request.tool_name === "load_skill" ? get_research_skill(db, request.args)
        : request.tool_name === "read_web_fetch" ? read_web_fetch_page(db, request, z.string().parse(row?.request_json))
        : request.tool_name === "web_fetch" && observation && "text" in observation ? first_page?.page
        : is_research_tool(request.tool_name) ? observation
        : request.tool_name === "tool_search" ? search_research_tools(z.string().parse(row.request_json), request.args,
          () => list_research_skills(db))
        : is_market_tool(tool_name) ? parse_market_result(market_tool.parse(request), args.market_result)
          : apply_session_tool(db, { ...origin, input: { ...origin.input, simulate: args.simulate === true } }, request, args.market_result, args.personal)
      : null;
    result = receipt(request, value ? { kind: "accepted", value } : { kind: "rejected",
      reason: stale && !effect_blocked ? "item_not_applicable" : "invalid_reference" });
  }

  function record_tool_result({ outcome }: Receipt) {
    const status = outcome.kind === "rejected" ? "failed" : "succeeded";
    // Keep the tail in the same immutable ToolCall as its first page. Only the page is a receipt.
    const value_json = outcome.kind === "accepted"
      ? JSON.stringify(retained_tail ? { ...outcome.value, retained_tail } : outcome.value) : null;
    const error_json = outcome.kind === "rejected" ? JSON.stringify(outcome) : null;
    const changed = db.prepare(`UPDATE tool_calls SET status=?,result_json=?,error_json=?,claim_generation=?,finished_at=max(?,created_at)
      WHERE id=? AND status IN ('running','response_lost')`).run(status, value_json, error_json, host.claim_generation, now, host.tool_call_ref);
    if (changed.changes !== 1) throw new Error("Tool result conflict");
  }

  verify_run_claim(db, claim);
  record_tool_result(result);
  // Commit the first revision with the canonical receipt, including on recovery after a lost response.
  if (request.tool_name === "start_market_study" && result.outcome.kind === "accepted") {
    db.prepare(`INSERT INTO market_studies(task_ref,revision,session_id,tool_call_id,options_json,status,created_at,updated_at)
      VALUES (?,1,?,?,?,'queued',?,?)`).run(host.input_ref, host.scope.session_ref, host.tool_call_ref,
        JSON.stringify(request.args), now, now);
  }
  const current = saved_context_write_ineligible ? receipt(request, { kind: "rejected", reason: "item_not_applicable" })
    : get_current_session_receipt(db, request, result, origin.kind === "market_watch");
  if (new_context_write) {
    // The reader needs the successful receipt to follow the new Memory's model provenance.
    if (result.outcome.kind === "accepted" && current.outcome.kind === "rejected") {
      db.exec("ROLLBACK TO context_result");
      record_tool_result(current);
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

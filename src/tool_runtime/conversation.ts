import { testnet_grants } from "../contracts/hl-testnet.js";
import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { api_principal, is_discussion_input, session_user_message } from "../adapters/http/protocol.js";
import { telegram_message_id, telegram_target } from "../adapters/telegram/protocol.js";
import { get_latest_model, get_pending_tool_batch, is_tool_finished, type ToolBatch } from "../agent/loop.js";
import { get_session_basis, is_input_memory_current, is_model_session_context_current, is_session_context_result_current } from "../context/conversation.js";
import { is_market_watch_tool, is_order_write_tool, session_access, session_access_request, session_account_facts_result, session_receipt,
  session_request, session_work, type SessionTool } from "../contracts/conversation.js";
import { is_market_tool, market_tool, parse_market_result, public_market_result } from "../contracts/market.js";
import { is_session_read_tool } from "../contracts/session-search.js";
import { verify_run_claim } from "../runtime/run_lifecycle.js";
import { get_session_active, is_session_batch_revoked, list_session_candidates } from "../runtime/session-queue.js";
import { define_operation } from "../store/db-operation.js";
import { is_fact_attribution_input } from "../trading/fact-attribution.js";
import { market_watch_source } from "../contracts/watch.js";
import { current_watch_input } from "../watch/lifecycle.js";
import { apply_session_tool, type SessionOrigin } from "./session-effects.js";
import { apply_order_tool } from "./order-proposals.js";
import { channels as tool_channels, get_tool_state, record_tool_result, register_tool_call, verify_tool_binding, verify_work, type ToolState } from "./calls.js";

const channels = tool_channels.extend({ core_instance: z.uuid() });
const access_request = channels.extend({ work: session_access_request });
const invocation = channels.extend({ request: session_request });
const commit_request = invocation.extend({ simulate: z.boolean().optional(), market_result: public_market_result.optional(),
  account_result: session_account_facts_result.optional(), testnet: testnet_grants.optional() });
type Work = z.infer<typeof session_work>;
type Receipt = z.infer<typeof session_receipt>;
type Invocation = z.infer<typeof invocation>;
const topic_message = z.strictObject({ target: telegram_target, text: z.string().min(1).max(8192),
  reply_to: z.string().optional(), message_id: telegram_message_id.optional() });
const principal = z.strictObject({ kind: z.literal("user"), id: z.string() });
const session_row = z.object({ system_ref: z.uuid(), version_ref: z.uuid().nullable(), route_json: z.string(),
  source: z.string(), kind: z.string(), seq: z.int(), principal_json: z.string().nullable(), payload_json: z.string(),
  eligible: z.int(), owner_source: z.string(), owner_id: z.string().nullable() });

function get_origin(db: DatabaseSync, { api_enabled, telegram }: z.infer<typeof channels>, { scope }: Work,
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
      : user.data?.id !== api_principal.id || !session_user_message.safeParse(payload).success)) return null;
    return { ...input_origin, input: { ...common, channel: "http" }, target: { channel: "http" } };
  }
  const id = watch ? owner_id : user.data?.id;
  if (!telegram || (watch ? owner_source : source) !== telegram.source || !id || !telegram.users.includes(id)) return null;
  const target = telegram_target.safeParse(JSON.parse(route_json));
  if (!target.success || target.data.topic.kind !== "topic" || !telegram.chats.includes(target.data.chat_id)) return null;
  if (!watch && (!topic_message.safeParse(payload).success || !isDeepStrictEqual(payload.target, target.data))) return null;
  return { ...input_origin, input: { ...common, channel: "telegram" }, target: target.data };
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

function restore_tool_receipt(db: DatabaseSync, request: SessionTool, state: ToolState) {
  if (state.kind === "pending") return null;
  if (state.kind === "failed") return receipt(request, state.error);
  const { host, tool_name } = request;
  const { value: saved, canonical } = state;
  if (is_session_read_tool(tool_name) && !is_session_context_result_current(db, host.scope.session_ref, host.input_ref, saved)) {
    return receipt(request, { kind: "rejected", reason: "item_not_applicable" });
  }
  const result = { kind: "accepted", value: saved };
  return receipt(request, canonical ? { kind: "duplicate", canonical_tool_call_ref: canonical, result } : result);
}

function get_current_memory_receipt(db: DatabaseSync, request: SessionTool, saved: Receipt) {
  if (request.tool_name === "record_memory" && saved.outcome.kind !== "rejected"
    && !is_input_memory_current(db, request.host.input_ref, request.host.tool_call_ref)) {
    return receipt(request, { kind: "rejected", reason: "item_not_applicable" });
  }
  return saved;
}

function recover_receipts(db: DatabaseSync, work: Work, batch: ToolBatch, core_instance: string) {
  const receipts: Receipt[] = [];
  for (const call of batch.tools) {
    if (!is_tool_finished(call)) continue;
    const request = session_request.parse({ kind: "session_tool", tool_name: call.tool_name, args: JSON.parse(call.args_json),
      host: { ...work, core_instance, input_ref: batch.input.active_input_ref, tool_call_ref: call.tool_call_ref,
        model_call_ref: batch.model_call_ref } });
    const saved = restore_tool_receipt(db, request, get_tool_state(db, request, batch.step_ref));
    if (!saved) throw new Error("Missing tool result");
    receipts.push(get_current_memory_receipt(db, request, saved));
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
  if (snapshot?.active_input_ref) dismiss_fixed_watch_input_if_stale(db, work, snapshot.active_input_ref, now);
  const access = { ...work, kind: "session_access", schema_version: 1 };
  if (prior && prior.phase !== "completed" && prior.phase !== "stopped" && snapshot) {
    const { active_input_ref: input_ref, visible_input_refs } = snapshot;
    const revoked = prior.phase === "tools" && is_session_batch_revoked(db, work.run_ref, z.uuid().parse(prior.model_call_ref));
    const batch = prior.phase === "tools" && !revoked ? get_pending_tool_batch(db, claim) : null;
    const allowed = !revoked && input_ref !== null && visible_input_refs.every(ref => get_origin(db, args, work, ref, work.run_ref, now))
      && is_model_session_context_current(db, work.scope.session_ref, input_ref, prior.request_json,
        { model_call_ref: z.uuid().parse(prior.model_call_ref), include_watch_cancellations: !!batch });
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
        const saved = restore_tool_receipt(db, request, get_tool_state(db, request, batch.step_ref));
        const rejected = { kind: "rejected", reason: "input_not_eligible" } as const;
        const changed = db.prepare(`UPDATE tool_calls SET status=?,error_json=?,claim_generation=?,finished_at=max(?,created_at)
          WHERE id=? AND status='running' AND result_json IS NULL AND error_json IS NULL`)
          .run(saved ? "succeeded" : "failed", saved ? null : JSON.stringify(rejected), work.claim_generation, now, call.tool_call_ref);
        if (changed.changes !== 1) throw new Error("Session registration changed");
      }
    }
    const receipts = allowed && batch ? recover_receipts(db, work, batch, args.core_instance) : [];
    return session_access.parse({ ...access, input_ref, allowed, candidate_input_refs: visible_input_refs,
      visible_input_refs: allowed ? visible_input_refs : [], receipts });
  }
  const previous = snapshot?.active_input_ref ?? null;
  const candidates = list_session_candidates(db, work.scope.scope_ref, work.run_ref, previous, bound_inputs_only);
  const readable = new Set(candidates.filter(row => get_origin(db, args, work, row.id, row.run_id, now)).map(row => row.id));
  const active = get_session_active(candidates, previous, readable);
  return session_access.parse({ ...access, input_ref: active?.id ?? null, allowed: !!active && readable.has(active.id),
    candidate_input_refs: candidates.map(row => row.id), visible_input_refs: [...readable], receipts: [] });
}

function verify_invocation(db: DatabaseSync, args: Invocation) {
  const { host, tool_name } = args.request;
  if (host.core_instance !== args.core_instance) throw new Error("Expired core instance");
  const { claim, now, step, model_call_ref, preceding, following } = verify_tool_binding(db, args.request);
  const failed = preceding.some(t => t.status === "failed");
  const position: "blocked" | "last" | "intermediate" = tool_name === "record_input_processing" && (failed || following.some(t => t.tool_name !== tool_name))
    ? "blocked" : !failed && !following.length ? "last" : "intermediate";
  const origin = get_origin(db, args, host, host.input_ref, host.run_ref, now);
  if (!origin || (origin.kind === "market_watch" && !is_market_watch_tool(tool_name))
    || (origin.kind !== "user" && (tool_name === "get_account_facts" || tool_name === "record_clarification_resolution" || tool_name === "record_fact_attribution" ||
      (args.request.tool_name === "record_input_processing" && args.request.args.kind === "blocking_clarification")))) {
    throw new Error("Ineligible Session input");
  }
  return { claim, now, step, origin, position, model_call_ref };
}

function register_session_tool(db: DatabaseSync, args: Invocation) {
  const { request } = args;
  const { step, now } = verify_invocation(db, args);
  if (register_tool_call(db, request, step, now) === "registered") return null;
  const saved = restore_tool_receipt(db, request, get_tool_state(db, request, step));
  return request.tool_name === "get_account_facts" || is_market_tool(request.tool_name) ? saved : null;
}

function commit_session_tool(db: DatabaseSync, args: z.infer<typeof commit_request>) {
  const { request } = args;
  const { host, tool_name } = request;
  const { step, origin, now, claim, position, model_call_ref } = verify_invocation(db, args);
  const state = get_tool_state(db, request, step);
  const saved = restore_tool_receipt(db, request, state);
  if (saved && state.kind !== "alias") {
    return get_current_memory_receipt(db, request, saved);
  }

  const new_memory_call = !saved && tool_name === "record_memory";
  if (new_memory_call) db.exec("SAVEPOINT memory_result");
  let result = saved;
  if (!result) {
    const row = db.prepare(`SELECT m.request_json,json_extract(m.request_json,'$.messages[0].content') snapshot,e.semantic_status,
      json_extract(e.payload_json,'$.text') text FROM model_calls m JOIN inbox_events e ON e.id=? WHERE m.id=?`)
      .get(host.input_ref, host.model_call_ref);
    const snapshot = JSON.parse(z.string().parse(row?.snapshot));
    const include_watch_cancellations = tool_name === "cancel_watch";
    const current = get_session_basis(db, host.scope.session_ref, host.input_ref, { model_call_ref, include_watch_cancellations });
    const stale = !isDeepStrictEqual(current, snapshot.basis)
      || !is_model_session_context_current(db, host.scope.session_ref, host.input_ref, z.string().parse(row?.request_json),
        { model_call_ref, include_watch_cancellations });
    const order_write_blocked = (tool_name === "record_order_confirmation" && is_fact_attribution_input(row?.text))
      || (is_order_write_tool(tool_name) && origin.input.channel === "http" && typeof row?.text === "string" && is_discussion_input(row.text));
    const account_stale = tool_name === "get_account_facts" && args.account_result !== undefined
      && !is_session_context_result_current(db, host.scope.session_ref, host.input_ref, args.account_result);
    const value = position !== "blocked" && !stale && !account_stale && !order_write_blocked && row?.semantic_status === "pending"
      ? tool_name === "get_proposal_view" || tool_name === "create_proposal" || tool_name === "replace_proposal_items"
        || tool_name === "record_order_confirmation"
        ? apply_order_tool(db, { ...origin, input: { ...origin.input, simulate: args.simulate === true, testnet: args.testnet } }, request,
          { claim, model_call_ref, snapshot, finish: position === "last" })
        : tool_name === "get_account_facts" ? args.account_result
          : is_market_tool(tool_name) ? parse_market_result(market_tool.parse(request), args.market_result)
            : apply_session_tool(db, origin, request)
      : null;
    result = receipt(request, value ? { kind: "accepted", value } : { kind: "rejected",
      reason: (stale || account_stale) && !order_write_blocked ? "item_not_applicable" : "invalid_reference" });
  }

  verify_run_claim(db, claim);
  record_tool_result(db, host, now, result.outcome);
  const current = get_current_memory_receipt(db, request, result);
  if (new_memory_call) {
    // The reader needs the successful receipt to follow the new Memory's model provenance.
    if (result.outcome.kind === "accepted" && current.outcome.kind === "rejected") {
      db.exec("ROLLBACK TO memory_result");
      record_tool_result(db, host, now, current.outcome);
    }
    db.exec("RELEASE memory_result");
  }
  return current;
}

export const conversation_operations = {
  get_session_access: define_operation("write", access_request, get_session_access),
  register_session_tool: define_operation("write", invocation, register_session_tool),
  commit_session_tool: define_operation("write", commit_request, commit_session_tool),
};

import type { DatabaseSync } from "node:sqlite";
import type { MessageParam } from "@anthropic-ai/sdk/resources/messages";
import { z } from "zod";
import { is_discussion_input, is_discussion_only_input } from "../adapters/http/protocol.js";
import type { MessagesRequest } from "../adapters/llm/messages.js";
import { build_session_context, get_input_memory_failure, get_session_basis, get_session_input,
  is_input_memory_current, is_model_session_context_current, is_session_context_result_current } from "../context/conversation.js";
import { list_input_watch_cancellations } from "../context/session-results.js";
import { list_input_watch_registrations } from "../context/session-search.js";
import { is_watch_proposal_read_current } from "../context/watch-closes.js";
import { is_chart_tool } from "../contracts/chart.js";
import { is_discussion_only_tool, is_market_watch_tool, is_order_write_tool, parse_session_reply, session_tools,
  watch_registration_receipt } from "../contracts/conversation.js";
import { is_market_tool, market_tool, parse_market_result } from "../contracts/market.js";
import type { ModelPreferences } from "../contracts/preferences.js";
import type { RunClaim } from "../runtime/run_lifecycle.js";
import { is_session_batch_revoked } from "../runtime/session-queue.js";
import { is_fact_attribution_input } from "../trading/fact-attribution.js";
import { is_watch_chart_result_current, list_watch_chart_evidence } from "../watch/chart-evidence.js";
import { build_market_watch_display_for_model } from "../watch/close-display.js";
import { build_candle_display_for_model } from "./market-display.js";
import { build_session_prompt } from "./prompt/session.js";

const watch_chart_description = "Add up to eight horizontal lines from one verified check in the active HTTP Watch event. "
  + "Use its record_ref from chart_evidence as context_ref. Each drawing has annotation {kind: 'horizontal_line', start_ms, price} and a short label. "
  + "Choose exact price strings from the anchor at start_ms. Each call accepts one check. Use separate calls for other relevant checks.";

const stale_registration = z.strictObject({ kind: z.literal("rejected"), reason: z.literal("item_not_applicable") });

export function build_session_request(db: DatabaseSync, claim: RunClaim, model: string, active: string, visible: readonly string[],
  max_tokens?: number, preferences?: ModelPreferences) {
  if (claim.scope.kind !== "session") throw new Error("Expected Session scope");
  const { session_ref, scope_ref } = claim.scope;
  const inputs = visible.map(ref => {
    const input = get_session_input(db, scope_ref, ref);
    const active_input = ref === active;
    if (input.kind !== "watch") return { ...input, active: active_input };
    return { ...input, active: active_input, event: build_market_watch_display_for_model(input.event) ?? input.event };
  });
  const active_input = inputs.find(input => input.active);
  const discussion = active_input?.kind === "user_message" && active_input.channel === "http" && is_discussion_input(active_input.text);
  const discussion_only = discussion && is_discussion_only_input(active_input.text);
  const market_observation = active_input?.kind === "watch" && active_input.event.kind === "market_observation";
  const watch_input = { scope_ref, session_ref, input_ref: active };
  const http_market_watch = market_observation && !!db.prepare(`SELECT 1 FROM trading_sessions
    WHERE id=? AND route_json->>'$.channel'='http'`).get(session_ref);
  const chart_evidence = http_market_watch ? list_watch_chart_evidence(db, watch_input) : [];
  const registrations = list_input_watch_registrations(db, session_ref, active);
  const registered_watches = new Set(registrations.map(receipt => receipt.watch_ref));
  const context = { ...build_session_context(db, session_ref, scope_ref, active),
    ...(registrations.length && { watch_registrations: registrations.slice(0, 32) }),
    ...(get_input_memory_failure(db, active) && { memory_save_failed: true }) };
  const basis = get_session_basis(db, session_ref, active);
  const messages: MessageParam[] = [];
  const replayed_model_call_refs: string[] = [];
  const watch_registration_failures: { tool_use_id: string; reason: z.infer<typeof stale_registration>["reason"] }[] = [];
  const cancellations = new Map(list_input_watch_cancellations(db, session_ref, active).map(row => [row.tool_call_ref, row]));
  const previous = db.prepare(`SELECT m.id,m.request_json,m.response_json,s.tool_call_refs_json,
    (m.request_json->>'$.messages[0].content')->>'$.basis.version_ref' version_ref FROM model_calls m
    JOIN agent_steps s ON s.id=m.step_id JOIN checkpoints c ON c.id=m.input_checkpoint_id
    WHERE s.run_id=? AND s.status='succeeded' AND m.status='succeeded'
      AND json_extract(c.state_json,'$.active_input_ref')=? ORDER BY c.sequence`).all(claim.run_ref, active);
  for (const row of previous) {
    const model_call_ref = z.uuid().parse(row.id);
    if (is_session_batch_revoked(db, claim.run_ref, model_call_ref)) continue;
    const request_json = z.string().parse(row.request_json);
    const current = is_model_session_context_current(db, session_ref, active, request_json, { model_call_ref });
    if (market_observation && !current) continue;
    const { content, tools } = parse_session_reply(String(row.response_json));
    // The host completes text-only replies internally. If the input is still active,
    // regenerate from the current snapshot without replaying the rejected draft or receipt.
    if (!content.some(block => block.type === "tool_use")) continue;
    const has_memory = tools.some(tool => tool.tool_name === "record_memory");
    const watch_context_current = current || is_model_session_context_current(db, session_ref, active, request_json,
      { model_call_ref, include_watch_cancellations: true });
    if (!watch_context_current && !has_memory) continue;
    const refs = z.array(z.object({ tool_use_id: z.string(), tool_call_ref: z.uuid() })).parse(JSON.parse(String(row.tool_call_refs_json)));
    const results = tools.map((tool, index) => {
      const ref = refs[index];
      if (ref?.tool_use_id !== tool.tool_use_id) throw new Error("Lost Session tool binding");
      const saved = db.prepare(`SELECT t.status,coalesce(c.result_json,t.result_json,t.error_json) result FROM tool_calls t
        LEFT JOIN tool_calls c ON c.id=t.canonical_call_id AND c.status='succeeded' AND c.input_id=t.input_id
          AND c.tool_name=t.tool_name AND c.args_json=t.args_json AND c.args_digest=t.args_digest
          AND c.host_call_id=c.id AND c.idempotency_key IS NOT NULL AND c.canonical_call_id IS NULL
        WHERE t.id=? AND t.model_call_id=? AND t.tool_name=? AND t.args_json=? AND t.input_id=? AND t.status IN ('succeeded','failed')`)
        .get(ref.tool_call_ref, model_call_ref, tool.tool_name, tool.args_json, active);
      let content = z.string().parse(saved?.result);
      if (saved?.status === "succeeded" && is_market_tool(tool.tool_name)) {
        const result = parse_market_result(market_tool.parse({ tool_name: tool.tool_name, args: JSON.parse(tool.args_json) }), JSON.parse(content));
        if (result.kind === "candles") {
          const display = build_candle_display_for_model(result);
          if (display !== result) content = JSON.stringify(display);
        }
      }
      return { type: "tool_result" as const, tool_use_id: tool.tool_use_id, content,
        ...(saved?.status === "failed" && { is_error: true }) };
    });
    if (current && (!has_memory || row.version_ref === context.system.version_ref) && results.every((result, index) => {
      const saved: unknown = JSON.parse(result.content);
      const tool = tools[index];
      if (!result.is_error && tool?.tool_name === "register_watch"
        && !registered_watches.has(watch_registration_receipt.parse(saved).watch_ref)) return false;
      if (market_observation && !result.is_error && tool?.tool_name === "get_proposal_view"
        && !is_watch_proposal_read_current(db, session_ref, tool.args_json, result.content)) return false;
      if (!result.is_error && market_observation && tool?.tool_name === "draw_chart") {
        return is_watch_chart_result_current(db, watch_input, JSON.parse(tool.args_json), saved);
      }
      const ref = refs[index];
      if (!result.is_error && tool?.tool_name === "record_memory" && (!ref || !is_input_memory_current(db, active, ref.tool_call_ref))) return false;
      return is_session_context_result_current(db, session_ref, active, saved);
    })) {
      messages.push({ role: "assistant", content }, { role: "user", content: results });
      if (market_observation) replayed_model_call_refs.push(model_call_ref);
      continue;
    }
    if (market_observation) continue;
    // Use the batch's original Watch view to distinguish sibling cancellations from invalidated context.
    const cancellation_uses = [];
    const cancellation_results = [];
    for (const [index, result] of results.entries()) {
      const ref = refs[index];
      if (result.is_error || !ref) continue;
      const cancellation = cancellations.get(ref.tool_call_ref);
      if (!cancellation) continue;
      const use = content.find(block => block.type === "tool_use" && block.id === result.tool_use_id);
      if (watch_context_current && use?.type === "tool_use") cancellation_uses.push(use);
      else cancellation_uses.push({ type: "tool_use" as const, name: "cancel_watch", id: result.tool_use_id,
        input: { kind: "observation", watch_ref: z.uuid().parse(cancellation.watch_ref),
          expected_revision: z.int().positive().parse(cancellation.revision) - 1, reason: "取消已记录" } });
      cancellation_results.push(result);
    }
    if (!cancellation_results.length) continue;
    messages.push({ role: "assistant", content: cancellation_uses }, { role: "user", content: cancellation_results });
    // Keep the rejection fact in the fresh context without replaying the stale registration arguments.
    for (const [index, result] of results.entries()) {
      if (!result.is_error || tools[index]?.tool_name !== "register_watch") continue;
      const rejection = stale_registration.safeParse(JSON.parse(result.content));
      if (rejection.success) watch_registration_failures.push({ tool_use_id: result.tool_use_id, reason: rejection.data.reason });
    }
  }
  const model_inputs = chart_evidence.length ? inputs.map(input => input.active ? { ...input, chart_evidence } : input) : inputs;
  messages.unshift({ role: "user", content: JSON.stringify({ inputs: model_inputs, context: { ...context,
    ...(watch_registration_failures.length && { watch_registration_failures }) }, basis }) });
  const tools = market_observation
    ? session_tools.filter(({ name }) => is_market_watch_tool(name, !!chart_evidence.length))
      .map(tool => tool.name === "draw_chart" ? { ...tool, description: watch_chart_description } : tool)
    : session_tools.filter(({ name }) => (!discussion || !is_order_write_tool(name))
      && (!discussion_only || is_discussion_only_tool(name))
      && (active_input?.kind === "user_message" || !is_chart_tool(name)));
  const mode = market_observation ? http_market_watch ? "http_watch" : "telegram_watch"
    : active_input?.kind !== "user_message" ? "fixed_watch"
    : discussion_only ? "answer" : discussion ? "discussion"
    : is_fact_attribution_input(active_input.text) ? "attribute" : active_input.channel;
  const instructions = build_session_prompt({ mode, tools, preferences,
    has_discussion_history: context.history.some(input => !!input.discussion) });
  const request: MessagesRequest = { model, system: instructions, messages, tools, stream: false,
    ...(max_tokens === undefined ? {} : { max_tokens }) };
  return { request_json: JSON.stringify(request), watch_replay_refs: market_observation ? replayed_model_call_refs : undefined };
}

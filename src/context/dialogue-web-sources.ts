import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { bitcoin_result, bitcoin_source_labels, bitcoin_tool } from "../contracts/public-market.js";
import type { DialogueBitcoinCall } from "../contracts/session-dialogue.js";
import { get_session_tool_args_json } from "../contracts/conversation.js";
import { type DialogueWebCall, web_fetch_page, web_source_labels, web_source_result } from "../contracts/research.js";
import { get_visible_web_fetch_result } from "../tool_runtime/public-research.js";
import type { PersonalBinding } from "../contracts/personal.js";
import { get_reply_request, is_session_reply_current } from "./conversation.js";
import { can_read_client_session } from "./dialogue-access.js";
import { episode_history_query, get_episode_history_grants } from "./episode-history.js";
import { list_session_plans } from "./session-plans.js";
import { get_recent_history } from "./session-search.js";

const source_tool = z.enum(["web_search", "web_fetch", "read_web_fetch", ...bitcoin_tool.options]);
const call_row = z.object({ tool_call_ref: z.uuid(), tool_name: source_tool, args_json: z.string(),
  tool_use_id: z.string(), result_json: z.string(), started_at_ms: z.int(), finished_at_ms: z.int() });
const messages = z.object({ messages: z.array(z.object({ role: z.string(), content: z.unknown() })) });
const tool_use = z.object({ type: z.literal("tool_use"), name: source_tool, id: z.string(), input: z.unknown() });
const tool_result = z.object({ type: z.literal("tool_result"), tool_use_id: z.string(), content: z.string(),
  is_error: z.literal(false).optional() });

type WebPage = { start: number; end: number; total: number; unit: "utf16_code_units" };
type Ranges = [number, number][];

function get_replayed_web_receipts(request_json: string) {
  const request = messages.safeParse(JSON.parse(request_json));
  const receipts = new Set<string>();
  if (!request.success) return receipts;
  for (const [index, message] of request.data.messages.entries()) {
    const assistant = request.data.messages[index - 1];
    if (message.role !== "user" || !Array.isArray(message.content)
      || assistant?.role !== "assistant" || !Array.isArray(assistant.content)) continue;
    const uses = new Map(assistant.content.flatMap(block => {
      const call = tool_use.safeParse(block).data;
      return call ? [[call.id, call] as const] : [];
    }));
    for (const block of message.content) {
      const result = tool_result.safeParse(block).data;
      const call = result && uses.get(result.tool_use_id);
      if (!call) continue;
      try {
        receipts.add(JSON.stringify([call.id, call.name, get_session_tool_args_json(call.name, call.input), result.content]));
      } catch {
        // The historical request may contain a tool argument shape this version no longer reads.
      }
    }
  }
  return receipts;
}

function build_body_ranges(pages: WebPage[]): Ranges {
  const ranges: Ranges = [];
  for (const { start, end } of pages.sort((a, b) => a.start - b.start)) {
    const last = ranges.at(-1);
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else ranges.push([start, end]);
  }
  return ranges;
}

export function create_dialogue_web_source_reader(db: DatabaseSync) {
  const list_calls = db.prepare(`SELECT t.id tool_call_ref,t.tool_name,t.args_json,t.result_json,
    binding.value->>'$.tool_use_id' tool_use_id,t.created_at started_at_ms,t.finished_at finished_at_ms
    FROM inbox_events e JOIN agent_runs r ON r.id=e.run_id AND r.scope_id=e.scope_id
    JOIN tool_calls t ON t.input_id=e.id AND t.status='succeeded' AND t.canonical_call_id IS NULL
      AND t.host_call_id=t.id AND t.claim_generation<=r.claim_generation
    JOIN agent_steps s ON s.id=t.step_id AND s.run_id=r.id AND s.status='succeeded'
    JOIN model_calls m ON m.id=t.model_call_id AND m.step_id=s.id AND m.status='succeeded'
    JOIN json_each(s.tool_call_refs_json) binding ON binding.value->>'$.tool_call_ref'=t.id
    WHERE e.id=? AND t.tool_name IN ('web_search','web_fetch','read_web_fetch','get_bitcoin_blocks','get_bitcoin_mempool','get_bitcoin_fees')
      AND NOT (r.error_json->>'$.kind' IS 'access_denied' AND r.error_json->>'$.model_call_ref' IS m.id)
    ORDER BY s.step_index,binding.key`);
  return (input_ref: string) => {
    const bitcoin_sources: DialogueBitcoinCall[] = [];
    const reply = get_reply_request(db, input_ref);
    if (!reply || reply.revoked) return {};
    const replayed = get_replayed_web_receipts(reply.request_json);
    if (!replayed.size) return {};
    const calls: DialogueWebCall[] = [];
    const snapshots = new Map<string, { page: WebPage; call: Extract<DialogueWebCall["receipt"], { characters_read: number }> }[]>();
    for (const row of list_calls.all(input_ref)) {
      const saved = call_row.safeParse(row).data;
      if (!saved) continue;
      const { tool_use_id, result_json, args_json, ...tool } = saved;
      const { tool_name } = tool;
      const visible = tool_name === "web_fetch" ? get_visible_web_fetch_result(result_json) : result_json;
      if (!replayed.has(JSON.stringify([tool_use_id, tool_name, args_json, visible]))) continue;
      if (tool_name === "get_bitcoin_blocks" || tool_name === "get_bitcoin_fees" || tool_name === "get_bitcoin_mempool") {
        const receipt = bitcoin_result.safeParse(JSON.parse(visible)).data;
        if (receipt?.research_tool === tool_name) bitcoin_sources.push({ ...tool, tool_name, status: "succeeded",
          label: bitcoin_source_labels[tool_name], receipt });
        continue;
      }
      const value = web_source_result.safeParse(JSON.parse(visible)).data;
      if (!value || value.research_tool !== tool_name) continue;
      const activity = { ...tool, tool_name, status: "succeeded" as const, label: web_source_labels[tool_name] };
      if ("error" in value) {
        calls.push({ ...activity, receipt: value });
      } else if ("items" in value) {
        const { untrusted: _, ...receipt } = value;
        calls.push({ ...activity, receipt });
      } else {
        const { text, untrusted: _, ...source } = value;
        const { coverage, ...metadata } = { coverage: undefined, ...source };
        const receipt: Extract<DialogueWebCall["receipt"], { characters_read: number }> = {
          ...metadata, characters_read: text.length,
        };
        calls.push({ ...activity, receipt });
        if (coverage) {
          const { snapshot_ref, start, end, total, unit } = coverage;
          const key = JSON.stringify([snapshot_ref, total, value.item.url, value.retrieved_at_ms, value.known_at_ms]);
          const pages = snapshots.get(key) ?? [];
          pages.push({ page: { start, end, total, unit }, call: receipt });
          snapshots.set(key, pages);
        }
      }
    }
    for (const entries of snapshots.values()) {
      const ranges = build_body_ranges(entries.map(entry => entry.page));
      for (const { page, call } of entries) {
        call.coverage = { ...page, ranges, complete: ranges.length === 1 && ranges[0]![0] === 0 && ranges[0]![1] === page.total };
      }
    }
    return { ...(calls.length && { web_sources: calls }), ...(bitcoin_sources.length && { bitcoin_sources }) };
  };
}

const source_history = z.object({ context: z.object({ history: z.array(z.object({ input_ref: z.uuid(),
  reply: z.string().nullable(), web_source_urls: z.array(z.url()).optional() })) }) });

function get_delivered_web_sources(db: DatabaseSync, session_ref: string, input_ref: string, request_json: string,
  source_input_ref: string, url: string, personal?: PersonalBinding) {
  const content = messages.parse(JSON.parse(request_json)).messages[0]?.content;
  if (typeof content !== "string") return;
  const history = source_history.safeParse(JSON.parse(content)).data?.context.history;
  const turn = history?.find(item => item.input_ref === source_input_ref);
  if (!turn || turn.reply === null || !turn.web_source_urls?.includes(url)) return;
  const current = get_recent_history(db, session_ref, input_ref, ref => is_session_reply_current(db, ref, personal), [source_input_ref]);
  const original = current.turns[0];
  if (!original || original.reply !== turn.reply) return;
  const { web_sources } = create_dialogue_web_source_reader(db)(source_input_ref);
  return { seq: original.seq, web_sources };
}

export function get_workspace_target(db: DatabaseSync, session_ref: string, input_ref: string, request_json: string,
  action: import("../contracts/workspace-action.js").WorkspaceAction, personal?: PersonalBinding) {
  if (action.kind === "open_plan") {
    return list_session_plans.run(db, session_ref)?.plans.some(plan => plan.view_ref === action.view_ref) ? action : undefined;
  }
  if (action.kind === "open_watch" || action.kind === "open_decision_review") {
    if (!can_read_client_session(db, session_ref)) return;
    const input = db.prepare(`SELECT i.received_at FROM inbox_events i JOIN conversation_scopes c ON c.id=i.scope_id
      JOIN trading_sessions s ON s.id=c.session_id JOIN trading_systems t ON t.id=s.system_id
      WHERE i.id=? AND s.id=? AND s.status='active' AND t.status<>'archived'`).get(input_ref, session_ref);
    if (typeof input?.received_at !== "number") return;
    if (action.kind === "open_watch") {
      return db.prepare("SELECT 1 FROM watches WHERE session_id=? AND id=? AND revision=?")
        .get(session_ref, action.watch_ref, action.expected_revision) ? action : undefined;
    }
    const visible = db.prepare(`SELECT 1 ${episode_history_query.scope} AND e.id=?3
      AND max(e.started_at,a.created_at,coalesce(a.observed_at,0))<=?4`)
      .get(session_ref, get_episode_history_grants(db, session_ref), action.episode_ref, input.received_at);
    return visible ? { ...action, as_of_ms: input.received_at } : undefined;
  }
  if (!("source_input_ref" in action)) return action;
  const { kind, source_input_ref, url } = action;
  const source = get_delivered_web_sources(db, session_ref, input_ref, request_json, source_input_ref, url, personal);
  const call = source?.web_sources?.findLast(({ receipt }) => receipt.research_tool === "web_fetch"
    && "characters_read" in receipt && receipt.coverage && receipt.item.url === url);
  // Desktop resolves the address from the refreshed receipt, never from model text.
  if (source && call) return { kind, source_input_ref, seq: source.seq, tool_call_ref: call.tool_call_ref };
}

export function get_delivered_web_fetch_page(db: DatabaseSync, session_ref: string, input_ref: string, request_json: string,
  source_input_ref: string, url: string, start?: number, personal?: PersonalBinding) {
  const web_sources = get_delivered_web_sources(db, session_ref, input_ref, request_json, source_input_ref, url, personal)?.web_sources;
  const load = db.prepare("SELECT result_json FROM tool_calls WHERE id=?");
  let snapshot_ref: string | undefined;
  for (const { tool_call_ref, receipt } of web_sources?.slice().reverse() ?? []) {
    if (!("characters_read" in receipt) || !receipt.coverage || receipt.item.url !== url) continue;
    const raw = load.get(tool_call_ref)?.result_json;
    if (typeof raw !== "string") continue;
    const page = web_fetch_page.safeParse(JSON.parse(get_visible_web_fetch_result(raw))).data;
    if (!page || (page.research_tool === "read_web_fetch" && page.source_input_ref !== undefined)) continue;
    snapshot_ref ??= page.coverage.snapshot_ref;
    if (page.coverage.snapshot_ref !== snapshot_ref || (start !== undefined && page.coverage.start !== start)) continue;
    return web_fetch_page.parse({ ...page, research_tool: "read_web_fetch", source_input_ref,
      coverage: { ...page.coverage, next_page_ref: null } });
  }
}

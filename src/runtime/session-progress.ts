import { bitcoin_source_labels } from "../contracts/public-market.js";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { api_principal } from "../adapters/http/protocol.js";
import { get_stoppable_session_input, http_session_input_owner } from "./session-stop.js";
import { get_preview_model_call } from "../agent/loop.js";
import { http_personal_input_owner, personal_context_current } from "../context/personal.js";
import type { GeneralRequest } from "../contracts/general.js";
import type { SessionTool } from "../contracts/conversation.js";
import { is_public_source_tool, web_source_labels } from "../contracts/research.js";
import { define_operation } from "../store/db-operation.js";
import { get_effective_model_config } from "../store/model-config.js";
import { can_access_analysis_input } from "../research/tasks.js";
import { is_session_model_input_authorized, session_telegram_access } from "../tool_runtime/conversation.js";
import { client_scope_operations } from "./client-scopes.js";
import { session_preview_binding } from "./session-preview.js";
import { list_session_progress_events } from "./session-progress-events.js";

// Telegram-only forms and internal completion calls have no Desktop activity row.
type DesktopTool = Exclude<SessionTool["tool_name"] | GeneralRequest["tool_name"],
  "get_session_options" | "read_recap" | "present_session_proposal" | "record_input_processing" | "record_general_input_processing">;
const visible_tools = {
  compare_perpetuals: "比较公开永续合约行情",
  get_order_book: "查询 Bybit 永续盘口深度",
  get_spot_order_book: "查询 Binance 现货盘口深度",
  get_mark_candles: "查询 Backpack 永续历史 Mark K 线",
  get_spot_candles: "查询 Binance 现货历史成交 K 线",
  ...bitcoin_source_labels,
  ...web_source_labels,
  load_skill: "加载交易研究方法",
  tool_search: "查找研究方法与参数",
  get_health_status: "检查服务状态",
  get_candles: "查询 K 线",
  get_market_snapshot: "查询市场快照",
  read_market_studies: "查询历史研究进度与结果",
  read_study_analysis: "读取已保存的研究分析",
  get_account_facts: "核对账户快照",
  pause_watch: "暂停观察",
  resume_watch: "恢复观察",
  start_market_study: "提交历史研究请求",
  get_chart_context: "读取图表与行情",
  draw_chart: "绘制图表标注",
  update_drawing: "修改图表标注",
  remove_drawing: "移除图表标注",
  build_session_context: "读取会话上下文",
  search_context: "搜索会话记录",
  read_attachment: "读取附件原文",
  list_episodes: "列出交易阶段",
  get_episode: "读取交易阶段",
  list_watches: "列出观察",
  get_proposal_view: "读取提案展示",
  create_proposal: "创建提案",
  replace_proposal_items: "修改提案项",
  record_order_confirmation: "记录用户选择",
  record_evidence: "保存证据",
  record_fact_attribution: "记录事实归属",
  record_memory: "保存记忆",
  register_watch: "登记观察",
  cancel_watch: "取消观察",
  record_clarification_resolution: "记录澄清结论",
} satisfies Record<DesktopTool, string>;
const visible_tool_names = Object.keys(visible_tools);

const tool_progress = z.object({
  tool_call_ref: z.uuid(),
  tool_name: z.custom<keyof typeof visible_tools>(name => typeof name === "string" && Object.hasOwn(visible_tools, name)),
  status: z.enum(["running", "succeeded", "failed", "response_lost"]),
  started_at_ms: z.int().nonnegative(),
  finished_at_ms: z.int().nonnegative().nullable(),
});

type ProgressStage = "received" | "processing" | "failed" | "completed" | "withdrawn" | "stopped";

function list_session_tool_progress(db: DatabaseSync, event_ref: string) {
  return db.prepare(`SELECT t.id AS tool_call_ref, t.tool_name, t.status, t.created_at AS started_at_ms,
    t.finished_at AS finished_at_ms,
    CASE WHEN t.status='succeeded' AND t.result_json->>'$.research_tool'=t.tool_name
      AND t.result_json->>'$.error'='source_unavailable' THEN 1 END AS source_unavailable
    FROM tool_calls t JOIN agent_steps step ON step.id=t.step_id
    JOIN inbox_events e ON e.id=t.input_id AND e.run_id=step.run_id
    JOIN agent_runs r ON r.id=e.run_id AND r.scope_id=e.scope_id
    WHERE t.input_id=? AND t.tool_name IN (${visible_tool_names.map(() => "?").join(",")}) AND t.canonical_call_id IS NULL
      AND NOT (r.error_json->>'$.kind' IS 'access_denied' AND r.error_json->>'$.model_call_ref' IS t.model_call_id)
    ORDER BY t.created_at, t.id`).all(event_ref, ...visible_tool_names).map(row => {
    const tool = tool_progress.parse(row);
    return { ...tool, label: visible_tools[tool.tool_name],
      ...(row.source_unavailable === 1 && is_public_source_tool(tool.tool_name) && { result_code: "source_unavailable" as const }) };
  });
}

const get_client_result = client_scope_operations.get_client_result;
const progress_request = z.intersection(get_client_result.input, z.object({ preview_binding: session_preview_binding.optional(),
  telegram: session_telegram_access.optional(), general: z.boolean().optional() }));

function is_session_preview_authorized(db: DatabaseSync, args: z.infer<typeof progress_request>) {
  if (!args.preview_binding) return false;
  const { claim, model_call_ref } = args.preview_binding;
  const { scope } = claim;
  if ((scope.kind === "general") !== !!args.general || scope.scope_ref !== args.scope_ref) return false;
  try {
    const call = get_preview_model_call(db, claim, model_call_ref, args.preview_binding.continuation);
    if (!call || call.input.active_input_ref !== args.event_ref || get_effective_model_config(db).kind === "disabled") return false;
    const is_pending = db.prepare("SELECT 1 FROM inbox_events WHERE id=? AND run_id=? AND semantic_status='pending'");
    if (!call.input.visible_input_refs.every(ref => is_pending.get(ref, claim.run_ref))) return false;
    if (scope.kind === "general") return call.input.visible_input_refs.length === 1
      && call.input.visible_input_refs[0] === args.event_ref
      && personal_context_current(db, args.event_ref, call.request_json, args.personal);
    return is_session_model_input_authorized(db, { api_enabled: true, telegram: args.telegram ?? null, personal: args.personal },
      { ...claim, scope }, Date.now(), { input_ref: args.event_ref, visible_input_refs: call.input.visible_input_refs,
        request_json: call.request_json, model_call_ref: call.model_call_ref, include_watch_cancellations: false });
  } catch {
    // A stale claim or a context we can no longer validate must remove the live preview.
    return false;
  }
}

export const session_progress_operations = {
  get_session_progress: define_operation("read", progress_request, (db, args) => {
    const { event_ref, scope_ref } = args;
    const input = db.prepare(`SELECT c.session_id, e.run_id, e.semantic_status, e.processing_json->>'$.kind' AS disposition,
      CASE WHEN e.processing_json->>'$.kind'='steered' THEN EXISTS (
        SELECT 1 FROM model_calls m JOIN agent_steps s ON s.id=m.step_id AND s.run_id=e.run_id
        JOIN checkpoints cp ON cp.id=m.input_checkpoint_id AND cp.run_id=e.run_id
        WHERE m.id=e.processing_json->>'$.model_call_ref' AND s.status='running'
          AND cp.state_json->>'$.active_input_ref'=e.id) END AS events_pending
      ${args.general ? http_personal_input_owner : http_session_input_owner} AND e.id=? AND e.scope_id=?`)
      .get(JSON.stringify(api_principal), event_ref, scope_ref);
    if (!input || (typeof input.session_id === "string" && !can_access_analysis_input(db, event_ref, input.session_id))) return null;
    const received = input.run_id === null && input.semantic_status === "pending";
    const result = received ? { state: "pending" as const } : get_client_result.run(db, args);
    if (!result) return null;
    const stage: ProgressStage = input.disposition === "withdrawn_text" ? "withdrawn"
      : received ? "received" : result.state === "pending" ? "processing"
        : result.state === "failed" || result.state === "stopped" ? result.state : "completed";
    const can_stop = !args.general && stage === "processing" && input.semantic_status === "pending" && typeof input.run_id === "string"
      && get_stoppable_session_input(db, input.run_id)?.event_ref === event_ref;
    const tools = stage === "withdrawn" ? [] : list_session_tool_progress(db, event_ref);
    const turn = typeof input.run_id === "string" && {
      turn_ref: input.run_id, reply_ref: event_ref, ...(input.events_pending === 1 && { events_pending: true }),
      events: stage === "withdrawn" ? [] : list_session_progress_events(db, input.run_id, event_ref, tools, visible_tools),
    };
    return { result: { ...result, progress: { stage, tools, ...turn, ...(can_stop && { can_stop }) } },
      preview_allowed: stage === "processing" && is_session_preview_authorized(db, args) };
  }),
};

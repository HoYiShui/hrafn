import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { restore_user_message, session_user_message } from "../adapters/http/protocol.js";
import { create_chart_reply_reader, get_owned_chart_drawing, list_owned_chart_drawings } from "../context/chart-drawings.js";
import { create_session_reply_reader, is_session_context_result_current } from "../context/conversation.js";
import { create_session_automatic_source_reader } from "../context/paired-dialogue.js";
import { chart_context_result, type chart_catalog, type ChartDrawing } from "../contracts/chart.js";
import type { SessionTool } from "../contracts/conversation.js";
import { default_candle_count, get_candle_window, parse_market_result, type MarketTool } from "../contracts/market.js";
import type { PersonalBinding } from "../contracts/personal.js";
import { is_annotation_price_valid, is_same_chart_identity, is_same_chart_market, type ChartContext } from "../contracts/session-dialogue.js";
import type { SessionInput } from "../contracts/session.js";
import { get_watch_chart_market } from "../watch/chart-evidence.js";

type ChartTool = Extract<SessionTool, { tool_name: keyof typeof chart_catalog }>;
type ReadChart = Extract<ChartTool, { tool_name: "get_chart_context" }>;
type DrawChartArgs = Extract<ChartTool, { tool_name: "draw_chart" }>["args"];

function build_chart_drawings({ instrument, interval, as_of_ms }: Pick<ChartContext, "instrument" | "interval" | "as_of_ms">,
  drawings: DrawChartArgs["drawings"]) {
  return { chart_drawings: drawings.map(drawing => ({ drawing_ref: randomUUID(), revision: 1,
    instrument, interval, as_of_ms, ...drawing, removed: false })) };
}

export function build_watch_chart_drawings(db: DatabaseSync, input: SessionInput, args: DrawChartArgs) {
  if (input.channel !== "http") return null;
  const market = get_watch_chart_market(db, input, args);
  return market ? build_chart_drawings(market, args.drawings) : null;
}

function get_input_chart_hints(db: DatabaseSync, input: SessionInput) {
  const row = db.prepare(`SELECT received_at,payload_json FROM inbox_events WHERE id=? AND scope_id=?`)
    .get(input.input_ref, input.scope_ref);
  const received_at = Math.max(1, z.int().nonnegative().parse(row?.received_at));
  const http_message = input.channel === "http" ? session_user_message.parse(JSON.parse(z.string().parse(row?.payload_json))) : undefined;
  const viewport = http_message?.chart_context;
  const discussion = http_message && restore_user_message(http_message.text).discussion;
  // Older messages could attach a discussion from a different interval than the viewport.
  return { received_at, viewport: viewport && (!discussion || is_same_chart_market(viewport, discussion)) ? viewport : undefined, discussion };
}

export function get_chart_market_query(db: DatabaseSync, input: SessionInput, args: ReadChart["args"]) {
  const { received_at, viewport, discussion } = get_input_chart_hints(db, input);
  const hint = discussion ?? viewport;
  const instrument = args.instrument ?? hint?.instrument ?? "BTC";
  const interval = args.interval ?? hint?.interval ?? "1h";
  const market = { instrument, interval };
  const hinted_cutoff = hint && is_same_chart_market(hint, market) ? hint.as_of_ms : received_at;
  const as_of_ms = args.as_of_ms ?? Math.min(hinted_cutoff, received_at);
  if (as_of_ms > input.now) return null;
  const window = get_candle_window(as_of_ms, interval, args.limit ?? default_candle_count);
  const context: ChartContext = viewport && is_same_chart_identity(viewport, { ...market, as_of_ms }) ? viewport : {
    ...market, as_of_ms, visible_from_ms: Math.max(1, window.start), visible_to_ms: Math.max(2, as_of_ms),
  };
  const candle_cutoff = Math.min(as_of_ms, context.visible_to_ms);
  const { end, duration } = get_candle_window(candle_cutoff, interval, 1);
  const visible_bars = Math.ceil((end - context.visible_from_ms) / duration);
  const limit = args.limit ?? (context === viewport ? Math.max(1, Math.min(100, visible_bars)) : default_candle_count);
  const market_request = { tool_name: "get_candles", args: { ...market, as_of_ms: candle_cutoff, limit } } as const satisfies MarketTool;
  return { market_request, context };
}

function get_input_chart_viewport(db: DatabaseSync, input: SessionInput, context_ref: string, personal?: PersonalBinding) {
  const saved = db.prepare(`SELECT t.result_json FROM tool_calls t JOIN inbox_events e ON e.id=t.input_id
    JOIN agent_runs r ON r.id=e.run_id AND r.scope_id=e.scope_id WHERE t.id=? AND t.input_id=? AND e.scope_id=?
      AND t.tool_name='get_chart_context' AND t.host_call_id=t.id AND t.canonical_call_id IS NULL AND t.status='succeeded'
      AND NOT (r.error_json->>'$.kind' IS 'access_denied' AND r.error_json->>'$.model_call_ref' IS t.model_call_id)`)
    .get(context_ref, input.input_ref, input.scope_ref);
  if (!saved) return;
  const result = chart_context_result.safeParse(JSON.parse(z.string().parse(saved.result_json)));
  if (result.success && result.data.context_ref === context_ref
    && is_session_context_result_current(db, input.session_ref, input.input_ref, result.data, undefined, personal)) return result.data.chart_context;
}

function is_annotation_valid_for_viewport(context: ChartContext, annotation: ChartDrawing["annotation"]) {
  const end_ms = "end_ms" in annotation ? annotation.end_ms : annotation.start_ms;
  return Math.min(annotation.start_ms, end_ms) >= context.visible_from_ms
    && Math.max(annotation.start_ms, end_ms) <= context.visible_to_ms
    && is_annotation_price_valid(annotation, context.instrument);
}

export function apply_chart_tool(db: DatabaseSync, input: SessionInput, request: ChartTool, market_result: unknown, personal?: PersonalBinding) {
  const is_input_readable = create_chart_reply_reader(db, input.input_ref, create_session_reply_reader(db, input.session_ref, personal));
  if (request.tool_name === "update_drawing" || request.tool_name === "remove_drawing") {
    const { drawing_ref } = request.args;
    if (get_input_chart_hints(db, input).discussion?.adjustments?.some(item => item.drawing_ref === drawing_ref)) return null;
  }
  switch (request.tool_name) {
    case "get_chart_context": {
      const query = get_chart_market_query(db, input, request.args);
      if (!query || market_result === undefined) return null;
      const candles = parse_market_result(query.market_request, market_result);
      const can_include_source = create_session_automatic_source_reader(db);
      return chart_context_result.parse({ kind: "chart_context", context_ref: request.host.tool_call_ref, chart_context: query.context,
        candles, ...list_owned_chart_drawings(db, input.input_ref, query.context, request.args.drawing_offset ?? 0,
          ref => can_include_source(input.input_ref, ref) && is_input_readable(ref)) });
    }
    case "draw_chart": {
      const context = get_input_chart_viewport(db, input, request.args.context_ref, personal);
      if (!context || request.args.drawings.some(({ annotation }) => !is_annotation_valid_for_viewport(context, annotation))) return null;
      return build_chart_drawings(context, request.args.drawings);
    }
    case "update_drawing": {
      const { drawing_ref, expected_revision, context_ref, annotation, label } = request.args;
      const current = get_owned_chart_drawing(db, input.input_ref, drawing_ref, is_input_readable);
      const context = get_input_chart_viewport(db, input, context_ref, personal);
      if (!current || current.removed || current.revision !== expected_revision || !context || !is_same_chart_market(context, current)
        || (annotation && !is_annotation_valid_for_viewport(context, annotation))) return null;
      return { chart_drawings: [{ ...current, revision: current.revision + 1,
        ...(annotation && { annotation, as_of_ms: context.as_of_ms }), ...(label !== undefined && { label }) }] };
    }
    case "remove_drawing": {
      const { drawing_ref, expected_revision, context_ref } = request.args;
      const current = get_owned_chart_drawing(db, input.input_ref, drawing_ref, is_input_readable);
      if (!current || current.removed || current.revision !== expected_revision) return null;
      if (context_ref) {
        const context = get_input_chart_viewport(db, input, context_ref, personal);
        if (!context || !is_same_chart_market(context, current)) return null;
      } else {
        // Older calls used only the drawing reference and revision on BTC charts without a viewport.
        const { viewport, discussion } = get_input_chart_hints(db, input);
        const hint = viewport ?? discussion;
        if (hint ? !is_same_chart_market(hint, current) : current.instrument !== "BTC") return null;
      }
      return { chart_drawings: [{ ...current, revision: current.revision + 1, removed: true }] };
    }
  }
}

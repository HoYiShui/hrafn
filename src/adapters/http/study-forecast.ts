import { z } from "zod";
import { open_provider_registry } from "../../config/providers.js";
import { candle_interval, candle_interval_ms, market_instrument, market_timestamp } from "../../contracts/market.js";
import type { Database } from "../../store/db.js";
import { send_messages } from "../llm/messages.js";
import { reject_http, type ApiRequest } from "./server.js";

const input = z.strictObject({ request_id: z.uuid(), revision: z.int().positive(), instrument: market_instrument,
  rank: z.int().min(1).max(20), end_ms: market_timestamp });
const decimal = z.string().regex(/^\d+(?:\.\d+)?$/);
const bar = z.object({ open_time_ms: market_timestamp, close_time_ms: market_timestamp,
  open: decimal, high: decimal, low: decimal, close: decimal, volume: decimal });
const artifact = z.object({ schema_version: z.literal(1), task_ref: z.uuid(), revision: z.int(), results: z.array(z.object({
  report: z.object({ instrument: market_instrument, interval: candle_interval,
    matches: z.array(z.object({ start_ms: market_timestamp, end_ms: market_timestamp })) }),
  data: z.object({ pages: z.array(z.object({ candles: z.array(bar) })) }),
})) });

export function build_forecast_input(source: unknown, task_ref: string, sample: z.infer<typeof input>) {
  const data = artifact.parse(source);
  const result = data.results.find(r => r.report.instrument === sample.instrument);
  const match = result?.report.matches[sample.rank - 1];
  if (data.task_ref !== task_ref || data.revision !== sample.revision || !result || match?.end_ms !== sample.end_ms) {
    reject_http(409, "STUDY_CHANGED");
  }
  const interval = result.report.interval;
  const step = candle_interval_ms[interval];
  const bars = result.data.pages.reverse().flatMap(p => p.candles)
    .filter(b => b.open_time_ms >= match.start_ms && b.close_time_ms <= match.end_ms);
  if (!bars.length || bars.length * step !== match.end_ms - match.start_ms || bars.some((b, i) =>
    b.open_time_ms !== match.start_ms + step * i || b.close_time_ms !== b.open_time_ms + step)) reject_http(409, "STUDY_CHANGED");
  // Only anonymous closed candles. No dates, study report, conversation, tools or owner decision.
  return JSON.stringify({ interval, bars: bars.map(({ open, high, low, close, volume }) => [open, high, low, close, volume]) });
}

export async function route_study_forecast(db: Database, directory: string, request: ApiRequest) {
  const path = /^\/v1\/sessions\/([^/]+)\/studies\/([^/]+)\/forecast$/.exec(request.pathname);
  const session_ref = z.uuid().safeParse(path?.[1]).data;
  const task_ref = z.uuid().safeParse(path?.[2]).data;
  if (!session_ref || !task_ref || request.method !== "POST" || request.has_query) reject_http(404, "NOT_FOUND");
  const sample = input.safeParse(await request.read_json()).data;
  if (!sample) reject_http(400, "INVALID_SAMPLE");
  const { signal } = request;
  const source = { session_ref, task_ref, revision: sample.revision };
  const result = await db.execute("read_market_study", { ...source, include_artifact: true }, signal);
  if (!result?.artifact_json || result.study.status !== "completed") reject_http(404, "NOT_FOUND");
  const content = build_forecast_input(JSON.parse(result.artifact_json), task_ref, sample);
  const config = await db.execute("get_session_model_config", { kind: "session", session_ref }, signal);
  if (config.kind !== "session_model_status" || config.disabled || !config.effective.value || !config.parameters) {
    reject_http(503, "MODEL_UNAVAILABLE");
  }
  const selection = { ...config.effective.value, timeout_ms: config.parameters.timeout_ms.value, max_tokens: config.parameters.max_tokens.value };
  const target = open_provider_registry(directory).get_invocation_target(selection);
  if (!target) reject_http(503, "MODEL_UNAVAILABLE");
  const { model, max_tokens } = selection;
  const body = JSON.stringify({ model, ...(max_tokens !== null && { max_tokens }), stream: false, tools: [],
    system: "历史样本盲测。bars 为按时间升序的开、高、低、收、量。仅据这些已收盘数据，独立预判24小时和7天后收盘相对末收的方向。只按顺序输出两个以空格分隔的英文单词，每个取 up、flat 或 down。",
    messages: [{ role: "user", content }] });
  const response = await send_messages(target, selection, body, "session", signal);
  if (response.kind !== "reply") reject_http(503, "MODEL_UNAVAILABLE");
  const reply = z.object({ stop_reason: z.literal("end_turn"), content: z.tuple([z.object({ type: z.literal("text"), text: z.string() })]) })
    .safeParse(JSON.parse(response.reply.response_json)).data;
  const directions = reply?.content[0].text.trim().toLowerCase().match(/^(up|flat|down)\s+(up|flat|down)$/)?.slice(1);
  if (!directions) reject_http(502, "INVALID_FORECAST");
  const predicted_at_ms = Date.now();
  if (!(await db.execute("read_market_study", source, signal))) reject_http(404, "NOT_FOUND");
  return { status: 200, body: { request_id: sample.request_id, model, predicted_at_ms, directions } };
}

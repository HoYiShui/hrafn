import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { chart_catalog, chart_drawing_result } from "../contracts/chart.js";
import { book_stale_after_ms, candle_interval_ms } from "../contracts/market.js";
import { bid_sample, market_watch_query, market_watch_sample, market_watch_slot_ms, parse_watch_candle } from "../contracts/market-watch.js";
import { is_contiguous_bid, is_price_crossing } from "./live-price-cross.js";
import { is_annotation_price_valid } from "../contracts/session-dialogue.js";
import type { SessionInput } from "../contracts/session.js";
import { candle_close_streak_trigger, chart_retest_trigger, instant, market_watch_source, market_watch_trigger } from "../contracts/watch.js";
import { get_candle_reclaim_check } from "./candle-reclaim.js";
import { get_close_streak_check } from "./close-display.js";
import { current_market_watch } from "./lifecycle.js";
import { get_market_watch_slot } from "./market.js";
import { api_principal } from "../adapters/http/protocol.js";
import { get_watch_chart_line } from "./submitted-line.js";
import { get_submitted_trend_line } from "./trend-line.js";
import { get_triggered_trend_retest } from "./chart-retest.js";

const draw_chart_args = chart_catalog.draw_chart[0];
type DrawChartArgs = z.infer<typeof draw_chart_args>;
type WatchChartInput = Pick<SessionInput, "scope_ref" | "session_ref" | "input_ref">;
const triggered_check = z.looseObject({ record_ref: z.uuid(), watch_ref: z.uuid(), system_version_ref: z.uuid(),
  disposition: z.literal("triggered"), query: market_watch_query, trigger: z.union([market_watch_trigger, chart_retest_trigger, candle_close_streak_trigger]), sample: market_watch_sample });
const evidence_row = z.object({ check_json: z.string(), receipt_json: z.string(), trigger_json: z.string(), slot_ms: instant,
  observed_at: instant, checked_at_ms: instant, received_at: instant });

function get_watch_chart_evidence(row: z.infer<typeof evidence_row>) {
  const raw: unknown = JSON.parse(row.check_json);
  const parsed = triggered_check.safeParse(raw);
  if (!parsed.success) return;
  const { record_ref, ...original_check } = raw as typeof parsed.data;
  const { trigger, query, sample } = parsed.data;
  const { slot_ms, checked_at_ms } = row;
  const live = parsed.data.observation_mode === "live_bbo";
  if (!isDeepStrictEqual(JSON.parse(row.receipt_json), { ...original_check, slot_ms, checked_at_ms })
    || !isDeepStrictEqual(trigger, JSON.parse(row.trigger_json)) || trigger.instrument !== query.instrument
    || (trigger.kind === "chart_retest" ? query.kind !== "price_cross" || parsed.data.stage !== "retested"
      : trigger.kind === "candle_reclaim" ? !get_candle_reclaim_check(raw)
      : trigger.kind === "candle_close_streak" ? !get_close_streak_check(raw) : trigger.kind !== query.kind)
    || sample.status !== "current" || sample.instrument !== query.instrument || sample.observed_at_ms !== row.observed_at
    || sample.observed_at_ms > checked_at_ms || sample.source_time_ms > sample.observed_at_ms || checked_at_ms > row.received_at
    || query.as_of_ms !== slot_ms || (live ? trigger.kind !== "price_cross" || slot_ms % market_watch_slot_ms !== 0
      : slot_ms !== get_market_watch_slot(checked_at_ms))) return;

  if (query.kind === "candle_close") {
    if ((trigger.kind !== "candle_close" && trigger.kind !== "candle_reclaim" && trigger.kind !== "candle_close_streak") || trigger.interval !== query.interval) return;
    const closed = parse_watch_candle(query, sample);
    if (closed.status !== "current" || closed.kind !== "candles") return;
    return { record_ref, instrument: query.instrument, interval: query.interval, as_of_ms: query.as_of_ms,
      anchors: [...(closed.previous_candles ?? []), ...closed.candles].map(({ open_time_ms, open, high, low, close }) =>
        ({ start_ms: open_time_ms, prices: [open, high, low, close] })) };
  }
  if (sample.kind !== "best_bid" || sample.source_time_ms < slot_ms || sample.source_time_ms >= slot_ms + market_watch_slot_ms
    || (live ? sample.observed_at_ms : checked_at_ms) - sample.source_time_ms > book_stale_after_ms) return;
  if (live) {
    const previous = bid_sample.safeParse(parsed.data.previous);
    if (trigger.kind !== "price_cross" || !previous.success || previous.data.source_time_ms > previous.data.observed_at_ms
      || !is_contiguous_bid(previous.data, sample) || !is_price_crossing(trigger, previous.data.price, sample.price)) return;
  }
  return { record_ref, instrument: query.instrument, interval: "15m" as const, as_of_ms: sample.source_time_ms,
    anchors: [{ start_ms: sample.source_time_ms - sample.source_time_ms % candle_interval_ms["15m"], prices: [sample.price] }] };
}

export function list_watch_chart_evidence(db: DatabaseSync, input: WatchChartInput, context_ref?: string) {
  const rows = db.prepare(`SELECT entry.value check_json,r.content_json receipt_json,w.intent_json->'$.trigger' trigger_json,
      e.payload_json->>'$.slot_ms' slot_ms,r.observed_at,r.created_at checked_at_ms,e.received_at,
      origin.payload_json->>'$.text' input_text
    FROM inbox_events e JOIN conversation_scopes c ON c.id=e.scope_id AND c.kind='session' AND c.session_id=?
    JOIN trading_sessions s ON s.id=c.session_id AND s.route_json='{"channel":"http"}'
    JOIN json_each(e.payload_json,'$.checks') entry
    JOIN context_records r ON r.id=entry.value->>'$.record_ref' AND r.session_id=s.id AND r.kind='receipt'
      AND r.source=e.source AND r.account_id IS NULL AND r.revision=1
      AND r.source_revision=CAST(entry.value->>'$.query.as_of_ms' AS TEXT)
    JOIN watches w ON w.id=entry.value->>'$.watch_ref' AND w.session_id=s.id AND w.kind='observation'
      AND (w.status='active' OR (w.status='completed' AND w.registration_json->>'terminal_record_ref'=r.id AND (
        (w.intent_json->>'$.trigger.kind'='chart_retest' AND w.registration_json->>'outcome'='retested')
        OR (w.intent_json->>'$.trigger.kind'='price_cross' AND w.intent_json->>'$.trigger.once'=1
          AND w.registration_json->>'outcome'='triggered'))))
      AND w.id=r.scope_json->>'$.watch_ref' AND w.pinned_version_id=r.scope_json->>'$.system_version_ref'
      AND w.pinned_version_id=entry.value->>'$.system_version_ref'
      AND w.intent_json->'$.scope'=w.scope_json AND w.intent_json->>'$.system_version_ref'=w.pinned_version_id
    LEFT JOIN inbox_events origin ON origin.scope_id=e.scope_id AND origin.seq<e.seq AND origin.kind='user_message'
      AND origin.source='http' AND origin.principal_json=? AND json_type(origin.payload_json,'$.text')='text'
      AND origin.id=CASE w.intent_json->>'$.trigger.kind'
        WHEN 'price_cross' THEN coalesce(w.intent_json->>'$.trigger.line.event_ref',w.registration_json->>'$.input_ref')
        WHEN 'chart_retest' THEN w.intent_json->>'$.trigger.line.event_ref' END
    WHERE e.id=? AND e.scope_id=? AND e.kind='watch' AND e.source=? AND e.principal_json IS NULL
      AND e.payload_json->>'$.kind'='market_observation' AND e.payload_json->'$.target'=s.route_json
      AND entry.value->>'$.disposition'='triggered' AND (? IS NULL OR r.id=?) AND ${current_market_watch}
      AND NOT EXISTS (SELECT 1 FROM context_records newer WHERE newer.supersedes_id=r.id)`)
    .all(input.session_ref, JSON.stringify(api_principal), input.input_ref, input.scope_ref, market_watch_source,
      context_ref ?? null, context_ref ?? null);
  const evidence = rows.flatMap(row => {
    const saved = evidence_row.safeParse(row);
    const value = saved.success ? get_watch_chart_evidence(saved.data) : undefined;
    if (!value) return [];
    const anchors = value.anchors.flatMap(({ start_ms, prices }) => {
      const eligible = prices.flatMap(price => {
        const annotation = draw_chart_args.shape.drawings.element.shape.annotation.safeParse({ kind: "horizontal_line", start_ms, price });
        return annotation.success && "kind" in annotation.data && annotation.data.kind === "horizontal_line"
          && is_annotation_price_valid(annotation.data, value.instrument) ? [annotation.data.price] : [];
      });
      return eligible.length ? [{ start_ms, prices: [...new Set(eligible)] }] : [];
    });
    const line = typeof row.input_text === "string" && get_watch_chart_line(row.input_text, row.trigger_json);
    const submitted_line = line && line.as_of_ms <= value.as_of_ms && line.start_ms <= line.as_of_ms ? line : undefined;
    const retest = saved.success && get_triggered_trend_retest(JSON.parse(saved.data.check_json));
    const trend = retest && typeof row.input_text === "string" && get_submitted_trend_line(row.input_text, retest.trigger);
    const submitted_trend_line = trend && retest && trend.as_of_ms <= value.as_of_ms && isDeepStrictEqual(trend, retest.trend_line)
      && draw_chart_args.shape.drawings.element.shape.annotation.safeParse(trend.annotation).success ? trend : undefined;
    return anchors.length || submitted_trend_line
      ? [{ ...value, anchors, ...(submitted_line && { submitted_line }), ...(submitted_trend_line && { submitted_trend_line }) }] : [];
  });
  const by_ref = Map.groupBy(evidence, ({ record_ref }) => record_ref);
  return evidence.filter(({ record_ref }) => by_ref.get(record_ref)?.length === 1);
}

export function get_watch_chart_market(db: DatabaseSync, input: WatchChartInput, { context_ref, drawings }: DrawChartArgs) {
  const [evidence] = list_watch_chart_evidence(db, input, context_ref);
  if (!evidence) return;
  const { instrument, interval, as_of_ms, submitted_line, submitted_trend_line } = evidence;
  // A submitted threshold and a later bid are distinct facts, potentially on different charts.
  if (drawings.every(({ annotation }) => "kind" in annotation && annotation.kind === "horizontal_line"
    && evidence.anchors.some(({ start_ms, prices }) => annotation.start_ms === start_ms && prices.includes(annotation.price)))) {
    return { instrument, interval, as_of_ms };
  }
  const mark = drawings.length === 1 && drawings[0]?.annotation;
  if (submitted_trend_line && isDeepStrictEqual(mark, submitted_trend_line.annotation)) {
    return { instrument, interval: submitted_trend_line.interval, as_of_ms };
  }
  if (submitted_line && mark && "kind" in mark && mark.kind === "horizontal_line"
    && mark.start_ms === submitted_line.start_ms && mark.price === submitted_line.price) {
    return { instrument, interval: submitted_line.interval, as_of_ms };
  }
}

export function is_watch_chart_result_current(db: DatabaseSync, input: WatchChartInput, args: unknown, result: unknown) {
  const request = draw_chart_args.safeParse(args);
  const saved = chart_drawing_result.safeParse(result);
  if (!request.success || !saved.success) return false;
  const market = get_watch_chart_market(db, input, request.data);
  const { chart_drawings } = saved.data;
  return !!market && chart_drawings.length === request.data.drawings.length
    && new Set(chart_drawings.map(({ drawing_ref }) => drawing_ref)).size === chart_drawings.length
    && chart_drawings.every(({ drawing_ref: _ref, ...drawing }, index) => isDeepStrictEqual(drawing,
      { ...request.data.drawings[index], ...market, revision: 1, removed: false }));
}

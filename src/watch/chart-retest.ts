import type { DatabaseSync } from "node:sqlite";
import { Decimal } from "decimal.js";
import { z } from "zod";
import { api_principal, restore_user_message } from "../adapters/http/protocol.js";
import { candle_interval_ms } from "../contracts/market.js";
import { bid_sample, type MarketWatchSample } from "../contracts/market-watch.js";
import type { SessionInput } from "../contracts/session.js";
import { chart_retest_trigger, instant, positive_price, type ChartRetest } from "../contracts/watch.js";
import { get_trend_line_projection, is_trend_line_valid, submitted_trend_line, type SubmittedTrendLine } from "./trend-line.js";

export function is_retest_line_valid(db: DatabaseSync, input: SessionInput, trigger: ChartRetest) {
  if (trigger.price === undefined) return is_trend_line_valid(db, input, trigger);
  if (!trigger.line) return true;
  const origin = db.prepare(`SELECT e.payload_json->>'$.text' input_text FROM inbox_events e
    JOIN conversation_scopes c ON c.id=e.scope_id AND c.kind='session' WHERE c.session_id=? AND e.id=?
      AND e.kind='user_message' AND e.source='http' AND e.principal_json=?`)
    .get(input.session_ref, trigger.line.event_ref, JSON.stringify(api_principal));
  if (typeof origin?.input_text !== "string") return false;
  const chart = restore_user_message(origin.input_text).discussion;
  const mark = chart?.annotations[trigger.line.annotation_index];
  return chart?.instrument === trigger.instrument && !!mark && "kind" in mark && mark.kind === "horizontal_line"
    && new Decimal(mark.price).eq(trigger.price);
}

const evidence = z.object({ record_ref: z.uuid(), price: positive_price, source_time_ms: instant, projected_price: z.string().optional() });
const progress = z.discriminatedUnion("stage", [
  z.object({ stage: z.literal("waiting"), previous: evidence.optional() }),
  z.object({ stage: z.literal("touched"), touch: evidence }),
  z.object({ stage: z.literal("confirmed"), touch: evidence, close: evidence.extend({ volume: z.string() }) }),
  z.object({ stage: z.literal("interrupted"), interruption_ref: z.uuid(), previous: evidence.optional() }),
]);
type Progress = z.infer<typeof progress>;

export function get_retest_progress(baseline: string | null): Progress {
  return baseline === null ? { stage: "waiting" } : progress.parse(JSON.parse(baseline));
}

export function get_retest_query(trigger: ChartRetest, state: Progress, as_of_ms: number) {
  const { instrument, interval } = trigger;
  if (state.stage === "touched" && as_of_ms % candle_interval_ms[interval] === 0) {
    return { kind: "candle_close" as const, instrument, interval, as_of_ms };
  }
  return { kind: "price_cross" as const, instrument, as_of_ms };
}

const details = {
  waiting: "等待买一价触碰", touched: "已触碰，等待收盘", confirmed: "收盘已确认，等待回踩",
  interrupted: "采样中断，条件未知，恢复后重新等待触碰", invalidated: "条件已失效", retested: "已确认后回踩",
};

export function format_retest_condition(trigger: ChartRetest) {
  const level = trigger.price ?? `趋势线 #${(trigger.line?.annotation_index ?? 0) + 1}`;
  return `${trigger.instrument} ${trigger.direction === "up" ? "向上" : "向下"} ${level} · ${trigger.interval}`;
}

export function evaluate_retest(trigger: ChartRetest, state: Progress, observed: MarketWatchSample, skipped_slots: number,
  record_ref: string, resumed: boolean, trend_line?: SubmittedTrendLine) {
  const projection = trend_line && observed.status === "current" ? get_trend_line_projection(trend_line, observed.source_time_ms) : undefined;
  const sample: MarketWatchSample = trend_line && !projection && observed.status === "current"
    ? { status: "unknown", reason: "invalid_sample" } : observed;
  const projected_price = projection?.projected_price;
  const result = (next: Progress | { stage: "invalidated" | "retested" }) => ({
    sample, stage: next.stage, prior: state, next, ...(trend_line && { trend_line, projected_price }),
    detail: `${format_retest_condition(trigger)} · ${details[next.stage]}${projected_price ? ` · 采样线价 ${projected_price}` : ""}`,
    disposition: next.stage === "retested" ? "triggered" : next.stage === "invalidated" ? "invalidated"
      : next.stage === "interrupted" ? "unknown" : "baseline",
    interruption: next.stage === "interrupted" && state.stage !== "interrupted",
  });
  const interruption_ref = state.stage === "interrupted" ? state.interruption_ref : record_ref;
  if (sample.status === "unknown") return result({ stage: "interrupted", interruption_ref });
  const price = sample.kind === "candles" ? sample.candles[0].close : sample.price;
  const point = { record_ref, price, source_time_ms: sample.source_time_ms, ...(projected_price && { projected_price }) };
  if (skipped_slots > 0) {
    // Keep the outage visible, but use a fresh post-gap bid as the new baseline.
    const previous = sample.kind === "best_bid" ? point : undefined;
    return result({ stage: "interrupted", interruption_ref, previous });
  }
  const direction = trigger.direction === "up" ? 1 : -1;
  const compare_level = (value: string, line_projection: typeof projection) => line_projection?.compare_price(value)
    ?? (trigger.price === undefined ? undefined : new Decimal(value).cmp(trigger.price));
  const comparison = compare_level(price, projection);
  if (comparison === undefined) return result({ stage: "interrupted", interruption_ref });
  const side = direction * comparison;
  if (sample.kind === "candles") {
    const { open, low, high } = sample.candles[0];
    if (state.stage !== "touched" || state.touch.source_time_ms >= point.source_time_ms
      || new Decimal(low).gt(open) || new Decimal(low).gt(price) || new Decimal(high).lt(open) || new Decimal(high).lt(price)) {
      return result({ stage: "interrupted", interruption_ref: record_ref });
    }
    const { volume } = sample.candles[0];
    const volume_met = trigger.min_close_volume === undefined || new Decimal(volume).gte(trigger.min_close_volume);
    return side > 0 && volume_met ? result({ ...state, stage: "confirmed", close: { ...point, volume } })
      : result({ stage: "invalidated" });
  }
  if (state.stage === "waiting" || state.stage === "interrupted") {
    const previous = state.previous;
    if (resumed || (state.stage === "interrupted" && !previous)) return result({ stage: "waiting", previous: point });
    const previous_projection = trend_line && previous ? get_trend_line_projection(trend_line, previous.source_time_ms) : undefined;
    const previous_comparison = previous ? compare_level(previous.price, previous_projection) : undefined;
    return side === 0 || (previous_comparison !== undefined && previous_comparison * direction < 0 && side > 0)
      ? result({ stage: "touched", touch: point }) : result({ stage: "waiting", previous: point });
  }
  if (trigger.invalidation_price && new Decimal(price).cmp(trigger.invalidation_price) * direction <= 0) return result({ stage: "invalidated" });
  return state.stage === "confirmed" && point.source_time_ms > state.close.source_time_ms && side <= 0
    ? result({ stage: "retested" }) : result(state);
}

const trend_retest = z.object({ record_ref: z.uuid(), trigger: chart_retest_trigger, stage: z.literal("retested"),
  disposition: z.literal("triggered"), trend_line: submitted_trend_line, projected_price: z.string(), sample: bid_sample,
  prior: z.object({ stage: z.literal("confirmed"), touch: evidence.required({ projected_price: true }),
    close: evidence.required({ projected_price: true }).extend({ volume: z.string() }) }) });

export function get_triggered_trend_retest(check: unknown) {
  const value = trend_retest.safeParse(check).data;
  if (!value) return;
  const { trigger, trend_line, sample, projected_price, prior: { touch, close } } = value;
  const direction = trigger.direction === "up" ? 1 : -1;
  const projection = get_trend_line_projection(trend_line, sample.source_time_ms);
  const confirmation = get_trend_line_projection(trend_line, close.source_time_ms);
  if (trigger.price !== undefined || trigger.instrument !== trend_line.instrument || sample.instrument !== trend_line.instrument
    || trigger.line?.event_ref !== trend_line.event_ref || trigger.line.annotation_index !== trend_line.annotation_index
    || close.source_time_ms % candle_interval_ms[trigger.interval] !== 0 || touch.source_time_ms >= close.source_time_ms
    || close.source_time_ms >= sample.source_time_ms || projection?.projected_price !== projected_price
    || confirmation?.projected_price !== close.projected_price || direction * confirmation.compare_price(close.price) <= 0
    || direction * projection.compare_price(sample.price) > 0
    || get_trend_line_projection(trend_line, touch.source_time_ms)?.projected_price !== touch.projected_price) return;
  return value;
}

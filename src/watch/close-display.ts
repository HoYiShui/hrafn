import { Decimal } from "decimal.js";
import { z } from "zod";
import { candle_query, combined_close_sample, parse_watch_candle, type MarketWatchSample } from "../contracts/market-watch.js";
import { candle_close_all_trigger, candle_close_streak_trigger, channel_close_trigger } from "../contracts/watch.js";
import { candle_interval_ms } from "../contracts/market.js";
import { close_streak_evidence, format_streak_condition } from "./close-streak.js";
import { parallel_channel } from "../contracts/session-dialogue.js";
import { evaluate_channel_close, format_channel_condition } from "./channel-close.js";
import { format_close_conditions } from "./combined-close.js";
import { format_cross_interval_condition, get_cross_interval_close_check } from "./cross-interval-close.js";
import { format_reclaim_condition, get_candle_reclaim_check } from "./candle-reclaim.js";
import { format_retest_condition, get_triggered_trend_retest } from "./chart-retest.js";

export const market_observation = z.looseObject({ kind: z.literal("market_observation"), checks: z.array(z.unknown()) });
const candle_check = z.looseObject({ query: candle_query, sample: z.unknown(), trigger: z.unknown().optional(),
  channel: z.unknown().optional(), disposition: z.unknown().optional(), projected_price: z.unknown().optional(), streak: z.unknown().optional() });
const combined_check = z.looseObject({ disposition: z.literal("triggered"), trigger: candle_close_all_trigger,
  query: candle_query.omit({ instrument: true }).extend({ kind: z.literal("candle_close_all") }), sample: combined_close_sample });

export function get_combined_close_check(check: unknown) {
  const result = combined_check.safeParse(check);
  if (!result.success) return null;
  const { query, trigger, sample } = result.data;
  const [btc, eth] = sample.legs;
  if (sample.status !== "current" || query.interval !== trigger.interval
    || btc.query.instrument !== "BTC" || eth.query.instrument !== "ETH" || btc.sample.status !== "current" || eth.sample.status !== "current"
    || !sample.legs.every(leg => leg.query.as_of_ms === query.as_of_ms && leg.query.interval === query.interval
      && parse_watch_candle(leg.query, leg.sample).status === "current")) return null;
  return { ...result.data, closes: [btc.sample, eth.sample] as const };
}
type ClosedCandle = Extract<MarketWatchSample, { kind: "candles" }>["candles"][number];

export function get_closed_candle_check(check: unknown) {
  const parsed = candle_check.safeParse(check);
  if (!parsed.success) return null;
  const sample = parse_watch_candle(parsed.data.query, parsed.data.sample);
  return sample.status === "current" && sample.kind === "candles" ? { ...parsed.data, sample } : null;
}

const streak_check = candle_check.extend({ disposition: z.literal("triggered"), trigger: candle_close_streak_trigger,
  streak: close_streak_evidence });

export function get_close_streak_check(check: unknown) {
  const parsed = streak_check.safeParse(check);
  if (!parsed.success) return null;
  const { query, trigger, streak } = parsed.data;
  if (query.instrument !== trigger.instrument || query.interval !== trigger.interval || streak.count !== trigger.count
    || (query.as_of_ms - streak.first_close_time_ms) / candle_interval_ms[query.interval] !== streak.count - 1) return null;
  const sample = parse_watch_candle(query, parsed.data.sample);
  return sample.status === "current" && sample.kind === "candles" ? { ...parsed.data, sample } : null;
}

export function format_close_time_utc(close_time_ms: ClosedCandle["close_time_ms"]) {
  return new Date(close_time_ms).toISOString();
}

function build_candle_display(bar: ClosedCandle) {
  return { ...bar, close_time_utc: format_close_time_utc(bar.close_time_ms) };
}

export function build_market_watch_display_for_model(event: unknown) {
  const parsed = market_observation.safeParse(event);
  if (!parsed.success) return null;
  const checks = parsed.data.checks.map(check => {
    const combined = get_combined_close_check(check);
    if (combined) {
      const { closes, sample, ...fields } = combined;
      return { ...fields, sample: { ...sample, legs: sample.legs.map(({ query }, index) => {
        const close = closes[index]!;
        return { query, sample: { ...close, candles: close.candles.map(build_candle_display) } };
      }) } };
    }
    const cross_interval = get_cross_interval_close_check(check);
    if (cross_interval?.disposition === "triggered") {
      const { sample, ...fields } = cross_interval;
      return { ...fields, sample: { ...sample, legs: sample.legs.map(leg => leg.sample.status === "current"
        ? { ...leg, sample: { ...leg.sample, candles: leg.sample.candles.map(build_candle_display) } } : leg) } };
    }
    const streak = get_close_streak_check(check);
    const closed = streak ?? get_closed_candle_check(check);
    if (!closed) return check;
    const { sample: { previous_candles, ...sample }, ...fields } = closed;
    const display = { ...sample, candles: sample.candles.map(build_candle_display) };
    if (candle_close_streak_trigger.safeParse(closed.trigger).success) {
      const { streak: _links, ...check_fields } = fields;
      return { ...check_fields, sample: display, ...(streak && { streak: { count: streak.streak.count,
        first_close_time_ms: streak.streak.first_close_time_ms, first_close_time_utc: format_close_time_utc(streak.streak.first_close_time_ms) } }) };
    }
    return { ...fields, sample: { ...display, ...(previous_candles && { previous_candles: previous_candles.map(build_candle_display) }) } };
  });
  return { ...parsed.data, checks };
}

// The verified receipt keeps the exact fraction used for comparison.
export function format_trend_line_price(price: string) {
  const slash = price.indexOf("/");
  if (slash === -1) return price;
  const projection = new Decimal(price.slice(0, slash)).div(price.slice(slash + 1));
  return `≈${projection.toSignificantDigits(8).toFixed()}`;
}

export function build_market_watch_close_label(event: unknown) {
  const parsed = market_observation.safeParse(event);
  if (!parsed.success) return null;
  const closes = new Map<string, Set<string>>();
  const conditions = new Set<string>();
  for (const check of parsed.data.checks) {
    const retest = get_triggered_trend_retest(check);
    if (retest) {
      const { prior: { touch, close }, sample, projected_price } = retest;
      conditions.add(`Core 已验趋势线回踩（UTC） · ${format_retest_condition(retest.trigger)}\n`
        + `触碰 ${format_close_time_utc(touch.source_time_ms)} 买一 ${touch.price} / 线价 ${format_trend_line_price(touch.projected_price)}\n`
        + `确认 ${format_close_time_utc(close.source_time_ms)} 收 ${close.price} / 线价 ${format_trend_line_price(close.projected_price)}\n`
        + `回踩 ${format_close_time_utc(sample.source_time_ms)} 买一 ${sample.price} / 线价 ${format_trend_line_price(projected_price)}`);
      continue;
    }
    const combined = get_combined_close_check(check);
    if (combined) {
      const time = format_close_time_utc(combined.query.as_of_ms);
      const [btc, eth] = combined.closes;
      conditions.add(`Core 已验同一收盘（UTC）${time} · ${combined.query.interval} · BTC ${btc.candles[0].close}、ETH ${eth.candles[0].close} · ${format_close_conditions(combined.trigger)}`);
      continue;
    }
    const cross_interval = get_cross_interval_close_check(check);
    if (cross_interval?.disposition === "triggered") {
      const time = format_close_time_utc(cross_interval.query.as_of_ms);
      const prices = cross_interval.sample.legs.flatMap(({ sample }) => sample.status === "current"
        ? [`${sample.interval} 收 ${sample.candles[0].close}`] : []);
      conditions.add(`Core 已验跨周期收盘（UTC）${time} · ${format_cross_interval_condition(cross_interval.trigger)} · ${prices.join("、")}`);
      continue;
    }
    const reclaim = get_candle_reclaim_check(check);
    if (reclaim?.disposition === "triggered" && reclaim.sample.status === "current") {
      const { open, high, low, close, close_time_ms } = reclaim.sample.candles[0];
      conditions.add(`Core 已验收盘扫回（UTC）${format_close_time_utc(close_time_ms)} · ${format_reclaim_condition(reclaim.trigger)} · 开 ${open}、高 ${high}、低 ${low}、收 ${close}`);
      continue;
    }
    const streak = get_close_streak_check(check);
    if (streak) {
      const { close, close_time_ms } = streak.sample.candles[0];
      conditions.add(`Core 已验连续收盘（UTC）${format_close_time_utc(streak.streak.first_close_time_ms)} 至 ${format_close_time_utc(close_time_ms)} · ${format_streak_condition(streak.trigger)} · 最后一根收 ${close}`);
      continue;
    }
    const closed = get_closed_candle_check(check);
    if (!closed) continue;
    const { instrument, interval, candles: [bar] } = closed.sample;
    const trigger = channel_close_trigger.safeParse(closed.trigger).data;
    if (trigger) {
      const channel = parallel_channel.safeParse(closed.channel).data;
      const result = channel && evaluate_channel_close(trigger, channel, bar.close_time_ms, bar.close);
      if (trigger.instrument === instrument && trigger.interval === interval && closed.disposition === "triggered"
        && result?.disposition === "triggered" && closed.projected_price === result.projected_price) {
        conditions.add(`Core 已验通道收盘（UTC）${format_close_time_utc(bar.close_time_ms)} · ${format_channel_condition(trigger)} · 收 ${bar.close} · 沿价 ${result.projected_price}`);
      }
      continue;
    }
    const time = format_close_time_utc(bar.close_time_ms);
    const labels = closes.get(time) ?? new Set<string>();
    labels.add(`${instrument} ${interval}`);
    closes.set(time, labels);
  }
  const labels = Array.from(closes, ([time, instruments]) => `Core 已验收盘（UTC）${time} · ${[...instruments].sort().join("、")}`);
  labels.push(...conditions);
  return labels.length ? labels.join("\n") : null;
}

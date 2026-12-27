import { z } from "zod";
import { candle_query, combined_close_sample, parse_watch_candle, type MarketWatchSample } from "../contracts/market-watch.js";
import { candle_close_all_trigger } from "../contracts/watch.js";
import { format_close_conditions } from "./combined-close.js";
import { format_reclaim_condition, get_candle_reclaim_check } from "./candle-reclaim.js";

export const market_observation = z.looseObject({ kind: z.literal("market_observation"), checks: z.array(z.unknown()) });
const candle_check = z.looseObject({ query: candle_query, sample: z.unknown() });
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
    const closed = get_closed_candle_check(check);
    if (!closed) return check;
    const { sample } = closed;
    return { ...closed, sample: { ...sample, candles: sample.candles.map(build_candle_display),
      ...(sample.previous_candles && { previous_candles: sample.previous_candles.map(build_candle_display) }) } };
  });
  return { ...parsed.data, checks };
}

export function build_market_watch_close_label(event: unknown) {
  const parsed = market_observation.safeParse(event);
  if (!parsed.success) return null;
  const closes = new Map<string, Set<string>>();
  const conditions = new Set<string>();
  for (const check of parsed.data.checks) {
    const combined = get_combined_close_check(check);
    if (combined) {
      const time = format_close_time_utc(combined.query.as_of_ms);
      const [btc, eth] = combined.closes;
      conditions.add(`Core 已验同一收盘（UTC）${time} · ${combined.query.interval} · BTC ${btc.candles[0].close}、ETH ${eth.candles[0].close} · ${format_close_conditions(combined.trigger)}`);
      continue;
    }
    const reclaim = get_candle_reclaim_check(check);
    if (reclaim?.disposition === "triggered" && reclaim.sample.status === "current") {
      const { open, high, low, close, close_time_ms } = reclaim.sample.candles[0];
      conditions.add(`Core 已验收盘扫回（UTC）${format_close_time_utc(close_time_ms)} · ${format_reclaim_condition(reclaim.trigger)} · 开 ${open}、高 ${high}、低 ${low}、收 ${close}`);
      continue;
    }
    const closed = get_closed_candle_check(check);
    if (!closed) continue;
    const { instrument, interval, candles: [bar] } = closed.sample;
    const time = format_close_time_utc(bar.close_time_ms);
    const labels = closes.get(time) ?? new Set<string>();
    labels.add(`${instrument} ${interval}`);
    closes.set(time, labels);
  }
  const labels = Array.from(closes, ([time, instruments]) => `Core 已验收盘（UTC）${time} · ${[...instruments].sort().join("、")}`);
  labels.push(...conditions);
  return labels.length ? labels.join("\n") : null;
}

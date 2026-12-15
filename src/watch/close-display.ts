import { z } from "zod";
import { candle_query, parse_watch_candle, type MarketWatchSample } from "../contracts/market-watch.js";

export const market_observation = z.looseObject({ kind: z.literal("market_observation"), checks: z.array(z.unknown()) });
const candle_check = z.looseObject({ query: candle_query, sample: z.unknown() });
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
  for (const check of parsed.data.checks) {
    const closed = get_closed_candle_check(check);
    if (!closed) continue;
    const { instrument, interval, candles: [bar] } = closed.sample;
    const time = format_close_time_utc(bar.close_time_ms);
    const labels = closes.get(time) ?? new Set<string>();
    labels.add(`${instrument} ${interval}`);
    closes.set(time, labels);
  }
  return closes.size ? Array.from(closes, ([time, labels]) =>
    `Core 已验收盘（UTC）${time} · ${[...labels].sort().join("、")}`).join("\n") : null;
}

import { z } from "zod";
import { candle_interval_ms } from "../contracts/market.js";
import { cross_interval_close_sample, parse_watch_candle, type CrossIntervalCloseSample } from "../contracts/market-watch.js";
import { cross_interval_close_trigger, instant, type CrossIntervalClose } from "../contracts/watch.js";
import { close_condition_symbols, matches_close_price } from "./combined-close.js";

export function get_cross_interval_close_duration({ conditions: [first, second] }: CrossIntervalClose) {
  // The supported UTC intervals are aligned and nested, so the longer interval sets their common cutoff.
  return Math.max(candle_interval_ms[first.interval], candle_interval_ms[second.interval]);
}

export function format_cross_interval_condition({ instrument, conditions }: CrossIntervalClose) {
  const rules = conditions.map(({ interval, operator, price }) => `${interval} 收盘 ${close_condition_symbols[operator]} ${price}`);
  return `Hyperliquid 主网 ${instrument} · 同一 UTC 截止 · ${rules.join(" 且 ")}`;
}

export function evaluate_cross_interval_close(trigger: CrossIntervalClose, as_of_ms: number,
  readings: CrossIntervalCloseSample["legs"]) {
  const validate_leg = (index: 0 | 1): CrossIntervalCloseSample["legs"][number] => {
    const { interval } = trigger.conditions[index];
    const query = { kind: "candle_close", instrument: trigger.instrument, interval, as_of_ms } as const;
    const reading = readings[index];
    if (reading.query.instrument !== query.instrument || reading.query.interval !== interval || reading.query.as_of_ms !== as_of_ms) {
      return { query, sample: { status: "unknown", reason: "invalid_sample" } };
    }
    const sample = reading.sample.status === "unknown" ? reading.sample : parse_watch_candle(query, reading.sample);
    if (sample.status === "unknown") return { query, sample };
    if (sample.kind !== "candles") return { query, sample: { status: "unknown", reason: "invalid_sample" } };
    const { previous_candles: _history, ...closed } = sample;
    return { query, sample: closed };
  };
  const legs = [validate_leg(0), validate_leg(1)] satisfies CrossIntervalCloseSample["legs"];
  const [{ sample: first }, { sample: second }] = legs;
  const query = { kind: "cross_interval_close", instrument: trigger.instrument, as_of_ms } as const;
  const sample: CrossIntervalCloseSample = { kind: "cross_interval_close", status: "unknown", observed_at_ms: null, legs };
  if (first.status === "unknown" || second.status === "unknown") return { query, sample, disposition: "unknown" as const };
  const matched = matches_close_price(first.candles[0].close, trigger.conditions[0])
    && matches_close_price(second.candles[0].close, trigger.conditions[1]);
  return { query, sample: { ...sample, status: "current" as const, observed_at_ms: Math.max(first.observed_at_ms, second.observed_at_ms) },
    disposition: matched ? "triggered" as const : "not_matched" as const };
}

const cross_interval_check = z.looseObject({ trigger: cross_interval_close_trigger, sample: cross_interval_close_sample,
  query: z.strictObject({ kind: z.literal("cross_interval_close"), instrument: cross_interval_close_trigger.shape.instrument, as_of_ms: instant }),
  disposition: z.enum(["triggered", "not_matched", "unknown"]) });

export function get_cross_interval_close_check(value: unknown) {
  const check = cross_interval_check.safeParse(value).data;
  if (!check) return;
  const { trigger, query, sample, disposition } = check;
  if (query.instrument !== trigger.instrument || query.as_of_ms % get_cross_interval_close_duration(trigger) !== 0) return;
  if (sample.legs.some(({ query: leg }, index) => leg.instrument !== query.instrument || leg.as_of_ms !== query.as_of_ms
    || leg.interval !== trigger.conditions[index]?.interval)) return;
  const verified = evaluate_cross_interval_close(trigger, query.as_of_ms, sample.legs);
  if (disposition !== verified.disposition || sample.status !== verified.sample.status || sample.observed_at_ms !== verified.sample.observed_at_ms) return;
  return { ...check, ...verified };
}

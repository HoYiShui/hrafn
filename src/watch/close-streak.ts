import { Decimal } from "decimal.js";
import { z } from "zod";
import type { MarketWatchSample } from "../contracts/market-watch.js";
import { instant, type CandleCloseStreak } from "../contracts/watch.js";

export const close_streak_evidence = z.strictObject({ count: z.int().positive(),
  first_close_time_ms: instant, first_record_ref: z.uuid(), previous_record_ref: z.uuid().nullable() });
const progress = close_streak_evidence.omit({ previous_record_ref: true }).extend({ last_record_ref: z.uuid() });

export function is_close_streak_match(trigger: CandleCloseStreak, price: string) {
  const close = new Decimal(price);
  return trigger.direction === "up" ? close.gt(trigger.price) : close.lt(trigger.price);
}

export function evaluate_close_streak(trigger: CandleCloseStreak, sample: MarketWatchSample, baseline_json: string | null,
  record_ref: string) {
  if (sample.status !== "current" || sample.kind !== "candles") {
    return { disposition: "unknown", streak: null, next: null } as const;
  }
  const [bar] = sample.candles;
  if (!is_close_streak_match(trigger, bar.close)) return { disposition: "not_met", streak: null, next: null } as const;
  const previous = baseline_json === null ? null : progress.parse(JSON.parse(baseline_json));
  const count = (previous?.count ?? 0) + 1;
  const disposition = count > trigger.count ? "already_triggered" : count === trigger.count ? "triggered" : "counting";
  const first_close_time_ms = previous?.first_close_time_ms ?? bar.close_time_ms;
  const first_record_ref = previous?.first_record_ref ?? record_ref;
  return { disposition, streak: { count, first_close_time_ms, first_record_ref, previous_record_ref: previous?.last_record_ref ?? null },
    next: { count, first_close_time_ms, first_record_ref, last_record_ref: record_ref } };
}

export function format_streak_condition(trigger: CandleCloseStreak) {
  return `${trigger.instrument} ${trigger.interval} 连续 ${trigger.count} 根收盘 ${trigger.direction === "up" ? ">" : "<"} ${trigger.price}`;
}

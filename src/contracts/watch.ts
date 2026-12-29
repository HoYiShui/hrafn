import { z } from "zod";

import { decimal, source_version } from "./facts.js";
import { candle_interval } from "./market.js";
import type { SessionRef, WatchInvalidationCommand, WatchRef } from "./protocols.js";

export const watch_invalidation = z.strictObject({
  session_ref: z.custom<SessionRef>(value => z.uuid().safeParse(value).success),
  watch_ref: z.custom<WatchRef>(value => z.uuid().safeParse(value).success),
  expected_revision: source_version.shape.revision,
  reason: z.enum(["scope_exited", "version_obsolete"]),
}) satisfies z.ZodType<WatchInvalidationCommand>;

export const note = z.string().min(1).max(300).refine(value => value.isWellFormed() && !!value.trim()
  && !/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(value));
export const instant = z.int().nonnegative().max(8_640_000_000_000_000);
export const timer_intent = z.strictObject({ proposal_ref: z.uuid(), due_at_ms: instant, purpose: note,
  time_zone: note.refine(zone => {
    try { new Intl.DateTimeFormat("en", { timeZone: zone }); return true; } catch { return false; }
  }) });
export const mark_signal = "btc_hour_reclaim_previous_utc_day_low";
export const market_watch_source = "core:market-watch";
export const market_watch_reply = "watch-reply:";
export const watch_instrument = z.enum(["BTC", "ETH", "SOL"]);
export const positive_price = decimal.refine(price => !price.startsWith("-") && /[1-9]/.test(price));
export const candle_close_trigger = z.strictObject({ kind: z.literal("candle_close"), instrument: watch_instrument, interval: candle_interval });
const price_cross_fields = z.strictObject({ kind: z.literal("price_cross"), instrument: watch_instrument,
  price: z.string().regex(/^\d{1,64}(?:\.\d{1,64})?$/).pipe(positive_price),
  direction: z.enum(["up", "down"]), cooldown_ms: z.int().nonnegative().max(604_800_000) });
const submitted_line = z.strictObject({ event_ref: z.uuid(), annotation_index: z.int().nonnegative() });
export const price_cross_trigger = price_cross_fields.extend({ line: submitted_line.optional(), once: z.literal(true).optional() });
export type PriceCross = z.infer<typeof price_cross_trigger>;
export const candle_reclaim_trigger = price_cross_fields.extend({ kind: z.literal("candle_reclaim"),
  instrument: z.enum(["BTC", "ETH"]), interval: candle_interval });
export type CandleReclaim = z.infer<typeof candle_reclaim_trigger>;
export const market_watch_trigger = z.discriminatedUnion("kind", [candle_close_trigger, price_cross_trigger, candle_reclaim_trigger]);
const close_price_condition = z.strictObject({ operator: z.enum(["gt", "gte", "lt", "lte", "eq"]), price: price_cross_trigger.shape.price });
export const candle_close_all_trigger = z.strictObject({ kind: z.literal("candle_close_all"), interval: candle_interval,
  conditions: z.strictObject({ BTC: close_price_condition, ETH: close_price_condition }) });
export type CandleCloseAll = z.infer<typeof candle_close_all_trigger>;
const interval_close_condition = close_price_condition.extend({ interval: candle_interval });
export const cross_interval_close_trigger = z.strictObject({ kind: z.literal("cross_interval_close"), instrument: watch_instrument,
  conditions: z.tuple([interval_close_condition, interval_close_condition]) })
  .refine(({ conditions: [first, second] }) => first.interval !== second.interval, "Use two distinct candle intervals");
export type CrossIntervalClose = z.infer<typeof cross_interval_close_trigger>;
export const chart_retest_trigger = z.strictObject({ kind: z.literal("chart_retest"), instrument: watch_instrument,
  interval: candle_interval, price: price_cross_trigger.shape.price.optional(), direction: price_cross_trigger.shape.direction,
  line: submitted_line.optional(),
  expires_at_ms: instant.optional(), invalidation_price: price_cross_trigger.shape.price.optional(),
  min_close_volume: z.string().regex(/^\d{1,64}(?:\.\d{1,64})?$/).pipe(decimal).optional() })
  .refine(({ price, line }) => price !== undefined || line !== undefined, "Supply a level or reference a submitted trend line");
export type ChartRetest = z.infer<typeof chart_retest_trigger>;
export const channel_close_trigger = candle_close_trigger.extend({ kind: z.literal("channel_close"),
  event_ref: z.uuid(), annotation_index: z.int().min(0).max(7), as_of_ms: instant,
  rail: z.enum(["upper", "lower"]), direction: price_cross_trigger.shape.direction });
export type ChannelClose = z.infer<typeof channel_close_trigger>;
export const candle_close_streak_trigger = candle_close_trigger.extend({ kind: z.literal("candle_close_streak"),
  direction: price_cross_trigger.shape.direction, price: price_cross_trigger.shape.price, count: z.int().positive() });
export type CandleCloseStreak = z.infer<typeof candle_close_streak_trigger>;
export const sampled_watch_triggers = [channel_close_trigger, ...market_watch_trigger.options, chart_retest_trigger,
  candle_close_all_trigger, candle_close_streak_trigger, cross_interval_close_trigger] as const;
export const observation = z.strictObject({ kind: z.literal("observation"), system_version_ref: z.uuid(),
  scope: z.discriminatedUnion("kind", [z.strictObject({ kind: z.literal("session"), session_ref: z.uuid() }),
    z.strictObject({ kind: z.literal("episodes"), episode_refs: z.tuple([z.uuid()]) })]),
  condition: note.optional(), purpose: note, basis: z.array(source_version).min(1).max(16).optional(),
  trigger: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("review"), due_at_ms: instant, interval_ms: z.int().min(60_000).max(31_536_000_000).optional() }),
    z.strictObject({ kind: z.literal("mark_replay"), signal: z.literal(mark_signal) }),
    z.strictObject({ kind: z.literal("btc_bid_below"), price: positive_price,
      exchange: z.enum(["hyperliquid", "backpack"]), network: z.enum(["MAINNET", "TESTNET", "replay"]) }),
    z.strictObject({ kind: z.literal("unsupported"), source: note }),
    ...sampled_watch_triggers,
  ]),
}).refine(({ trigger, condition }) => {
  if (trigger.kind === "review") return condition !== undefined;
  return trigger.kind !== "mark_replay" && trigger.kind !== "btc_bid_below" || condition === undefined;
});
export const mark_scope = "仅合成回放，Backpack BTC Mark 小时线下破并收回前一 UTC 日低点，无实时监测";
export const watch_control_args = z.strictObject({ kind: z.literal("observation"), watch_ref: z.uuid(),
  expected_revision: z.int().positive(), reason: note });
export const watch_control_receipt = z.strictObject({ watch_ref: z.uuid(), revision: z.int().positive(),
  status: z.enum(["paused", "resumed"]) });
export const watch_command = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("register_watch"), args: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("create"), draft: observation }),
    z.strictObject({ kind: z.literal("existing"), watch_ref: z.uuid() }),
  ]) }),
  z.strictObject({ kind: z.literal("pause_watch"), args: watch_control_args }),
  z.strictObject({ kind: z.literal("resume_watch"), args: watch_control_args }),
  z.strictObject({ kind: z.literal("cancel_watch"), args: watch_control_args }),
  z.strictObject({ kind: z.literal("replace_watch"), args: watch_control_args.extend({ draft: observation }) }),
  z.strictObject({ kind: z.literal("cancel_discussion_timer"), args: watch_control_args.extend({ kind: z.literal("discussion_timer") }) }),
  z.strictObject({ kind: z.literal("list_watches") }),
]);
export type WatchCommand = z.infer<typeof watch_command>;
export type ObservationDraft = z.infer<typeof observation>;
export type TimerIntent = z.infer<typeof timer_intent>;
export type WatchResult =
  | { state: "paused" | "resumed"; watch_ref: string; revision: number; text: string }
  | { state: "scheduled"; decision_ref: string; watch_ref: string; revision: number; text: string }
  | { state: "cancelled"; watch_ref: string; revision: number; text: string }
  | { state: "registered"; watch_ref: string; revision: number; registration: "registered"; text: string }
  | { state: "registered"; watch_ref: string; revision: number; registration: "pending"; requested_at_ms: number; text: string;
      previous_watch_ref?: string; previous_revision?: number }
  | { state: "watches"; text: string };

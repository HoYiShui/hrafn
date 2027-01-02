import { z } from "zod";
import { chart_retest_trigger, instant, market_watch_trigger, positive_price } from "./watch.js";
import { unknown_market_sample } from "./market-watch.js";

export const observation_trigger = z.union([market_watch_trigger, chart_retest_trigger]);
export const retest_stage = z.enum(["unsampled", "waiting", "touched", "confirmed", "interrupted", "paused", "expired", "invalidated", "retested"]);
export const retest_fields = {
  stage: retest_stage.optional(), record_ref: z.uuid().optional(), touch_ref: z.uuid().optional(),
  close_ref: z.uuid().optional(), interruption_ref: z.uuid().optional(),
};
const times = { as_of_ms: instant, checked_at_ms: instant, skipped_slots: z.int().nonnegative() };
const sampled = { ...times, source_time_ms: instant, price: positive_price, http_available_at_ms: instant.optional() };
export const last_watch_check = z.discriminatedUnion("kind", [
  z.strictObject({ ...times, kind: z.literal("unknown"), reason: unknown_market_sample.shape.reason }),
  z.strictObject({ ...sampled, kind: z.literal("close"), disposition: z.enum(["triggered", "baseline", "invalidated"]) }),
  z.strictObject({ ...sampled, kind: z.literal("best_bid"), disposition: z.enum(["baseline", "no_crossing", "cooldown", "triggered", "invalidated"]) }),
]);

// A private summary intentionally excludes questions, notes, order state and account information.
export const personal_watch_limit = 12;
export const personal_watch_summary = z.strictObject({
  more: z.boolean(),
  observations: z.array(z.strictObject({
    session: z.string().min(1), watch_ref: z.uuid(), revision: z.int().positive(),
    trigger: observation_trigger, last_check: last_watch_check.optional(), ...retest_fields,
    status: z.enum(["pending", "active", "interrupted", "completed"]),
    capability: z.enum(["unverified", "available", "degraded", "unavailable"]),
  })).max(personal_watch_limit),
});
export type PersonalWatchSummary = z.infer<typeof personal_watch_summary>;

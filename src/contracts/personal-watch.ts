import { z } from "zod";
import { instant, market_watch_trigger, positive_price } from "./watch.js";
import { unknown_market_sample } from "./market-watch.js";

const times = { as_of_ms: instant, checked_at_ms: instant, skipped_slots: z.int().nonnegative() };
const sampled = { ...times, source_time_ms: instant, price: positive_price, http_available_at_ms: instant.optional() };
export const last_watch_check = z.discriminatedUnion("kind", [
  z.strictObject({ ...times, kind: z.literal("unknown"), reason: unknown_market_sample.shape.reason }),
  z.strictObject({ ...sampled, kind: z.literal("close"), disposition: z.literal("triggered") }),
  z.strictObject({ ...sampled, kind: z.literal("best_bid"), disposition: z.enum(["baseline", "no_crossing", "cooldown", "triggered"]) }),
]);

// A private summary intentionally excludes questions, notes, order state and account information.
export const personal_watch_limit = 12;
export const personal_watch_summary = z.strictObject({
  more: z.boolean(),
  observations: z.array(z.strictObject({
    session: z.string().min(1), watch_ref: z.uuid(), revision: z.int().positive(),
    trigger: market_watch_trigger, last_check: last_watch_check.optional(),
    status: z.enum(["pending", "active", "interrupted"]),
    capability: z.enum(["unverified", "available", "degraded", "unavailable"]),
  })).max(personal_watch_limit),
});
export type PersonalWatchSummary = z.infer<typeof personal_watch_summary>;

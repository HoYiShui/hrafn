import { z } from "zod";
import { review_order_plan } from "./order-proposals.js";

const time = z.int().nonnegative().max(8_640_000_000_000_000);
export const entry_time_zone = z.string().refine(zone => {
  try { new Intl.DateTimeFormat("en", { timeZone: zone }); return true; }
  catch { return false; }
});
export const entry_window = z.strictObject({ from_ms: time.optional(), through_ms: time.optional(), time_zone: entry_time_zone.optional() })
  .refine(({ from_ms, through_ms }) => from_ms === undefined || through_ms === undefined || from_ms <= through_ms);
const evidence = z.strictObject({ kind: z.string(), at_ms: time, known_at_ms: time, text: z.string(),
  refs: z.record(z.string(), z.string()), revision: z.int().optional() });
const period_outcome = z.enum(["early", "fulfilled", "no_commitment", "insufficient", "conflict"]);
const period_exclusion = z.enum(["simulated", "unknown_source", "unverified_entry", "missing_entry_fill", "unlinked_commitment"]);
const period_example = z.strictObject({
  outcome: z.union([period_outcome, period_exclusion]), reason: z.string(), review_url: z.string(),
  episode_ref: z.uuid().nullable(), close_at_ms: time.nullable(), fill_source: z.string().nullable(),
  fill: evidence.omit({ text: true }).nullable(), commitments: z.array(evidence.omit({ text: true })),
});
export const entry_periods = z.strictObject({
  from_ms: time, through_ms: time, time_zone: entry_time_zone, review_url: z.string(), actual: z.int().nonnegative(),
  periods: z.array(z.strictObject({
    from_local: z.string(), until_local: z.string(), actual: z.int().nonnegative(),
    early: z.int().nonnegative(), fulfilled: z.int().nonnegative(), evaluated: z.int().nonnegative(),
    exclusions: z.strictObject({ no_commitment: z.int().nonnegative(), insufficient: z.int().nonnegative(), conflict: z.int().nonnegative() }),
    examples: z.array(period_example),
  })),
  unbucketed: z.strictObject({ simulated: z.int().nonnegative(), unknown_source: z.int().nonnegative(),
    unverified_entry: z.int().nonnegative(), missing_entry_fill: z.int().nonnegative(), unlinked_commitment: z.int().nonnegative() }),
  unbucketed_examples: z.array(period_example), more: z.boolean(),
});
export type EntryPeriods = z.infer<typeof entry_periods>;
const comparison = z.strictObject({
  session_ref: z.uuid(), episode_ref: z.uuid(), review_url: z.string(), pinned_version_ref: z.uuid(),
  mode: z.enum(["simulated", "mainnet", "unknown"]), decision_at_ms: time.nullable(),
  decision_minus_close_ms: z.int().nullable(), fill_minus_close_ms: z.int().nullable(),
  decision_to_fill_ms: time.nullable(), close_at_ms: time.nullable(),
  timeline: z.array(evidence.extend({ original: z.string().nullable(), relation: z.string().nullable(), verification: z.string().nullable() })),
  executions: z.array(evidence.extend({ price: z.string(), quantity: z.string(),
    limit_price: z.string().nullable(), adverse_limit_delta: z.string().nullable(),
    planned_quantity: z.string().nullable(), visible_quantity: z.string().nullable(), quantity_delta: z.string().nullable() })),
  unknown: z.array(z.string()),
});
const review_mode = z.enum(["simulated", "mainnet", "unknown"]);
export const approval_evidence = evidence.extend({ original: z.string().nullable(), relation: z.string().nullable(), verification: z.string().nullable() });
export const order_position_basis = z.strictObject({ record_ref: z.uuid(), revision: z.int().positive(),
  observed_at_ms: time, known_at_ms: time,
  positions: z.array(z.strictObject({ side: z.enum(["long", "short"]), quantity: z.string() })) });
const order_review = z.strictObject({
  session_ref: z.uuid(), episode_ref: z.uuid().nullable(), review_url: z.string(),
  refs: z.record(z.string(), z.string()), view_revision: z.int().positive(),
  approved_at_ms: time, approval_expires_at_ms: time.nullable(),
  plan: review_order_plan, known_at_approval: z.array(approval_evidence),
  position_basis: order_position_basis.nullable(),
  mode: review_mode,
  target_base_quantity: z.string().nullable(), visible_base_quantity: z.string().nullable(),
  quantity_delta: z.string().nullable(), visible_signed_base_change: z.string().nullable(),
  execution_comparison: z.strictObject({
    planned_limit: z.string().nullable(), visible_average: z.string().nullable(), adverse_delta: z.string().nullable(),
    unfilled_base_quantity: z.string().nullable(),
  }).optional(),
  protection_comparison: z.strictObject({
    status: z.enum(["different_market", "no_approved_leg", "different_price_basis", "same_level", "different_level"]),
    approved_minus_plan_trigger: z.string().nullable(),
  }).nullable(),
  executions: z.array(evidence.extend({ mode: review_mode, episode_ref: z.uuid().nullable(), source: z.string().optional(),
    price: z.string(), quantity: z.string(),
    limit_price: z.string().nullable(), adverse_limit_delta: z.string().nullable(),
    visible_base_quantity: z.string().optional(), quantity_delta: z.string().nullable().optional() })),
  // Saved Personal requests can contain reviews created before these fields existed.
  cancellation: z.strictObject({
    refs: z.object({ record_ref: z.uuid(), order_ref: z.uuid(), attempt_ref: z.uuid() }),
    observed_at_ms: time, known_at_ms: time, submitted_base_quantity: z.string(), reported_filled_base_quantity: z.string(),
    cancelled_base_quantity: z.string(), fills_match_report: z.boolean(),
  }).nullable().optional(),
  unknown: z.array(z.string()),
});
export type OrderReview = z.infer<typeof order_review>;

export const order_item_review = z.strictObject({
  refs: z.record(z.string(), z.string()), view_revision: z.int().positive(), episode_ref: z.uuid().nullable(),
  mode: review_mode, plan: review_order_plan, position_basis: order_position_basis.nullable(),
  account_access: z.enum(["authorized", "not_authorized", "revoked"]).optional(),
  decision_state: z.enum(["proposed", "approved", "withdrawn", "rejected", "deferred", "superseded"]),
  decisions: z.array(evidence.extend({ action: z.enum(["approve", "reject", "defer"]) })),
  submission: z.strictObject({
    state: z.enum(["not_sent", "stopped_before_send", "send_started", "accepted", "rejected", "unavailable"]),
    refs: z.record(z.string(), z.string()), sent_at_ms: time.nullable(), submitted_base_quantity: z.string().nullable(),
  }),
  execution_state: z.enum(["not_sent", "unknown", "observed", "confirmed", "unavailable"]),
  target_base_quantity: z.string().nullable(), visible_base_quantity: z.string().nullable(),
  quantity_delta: z.string().nullable(), actual_base_quantity: z.string().nullable(), actual_quantity_delta: z.string().nullable(),
  executions: order_review.shape.executions,
  terminal_order: z.strictObject({
    status: z.enum(["filled", "cancelled"]), refs: z.record(z.string(), z.string()),
    observed_at_ms: time, known_at_ms: time, reported_filled_base_quantity: z.string(), fills_match_report: z.boolean(),
  }).nullable(),
});
export type OrderItemReview = z.infer<typeof order_item_review>;

export const entry_review = z.strictObject({
  comparisons: z.array(comparison),
  order_reviews: z.array(order_review).optional(),
  entry_periods: entry_periods.optional(),
  from_ms: time, through_ms: time,
  counts: z.strictObject({ early: z.int(), fulfilled: z.int(), insufficient: z.int(), simulated: z.int(), conflict: z.int() }),
  evaluated: z.int(), more: z.boolean(),
  cases: z.array(z.strictObject({ session_ref: z.uuid(), episode_ref: z.uuid().nullable(), review_url: z.string(),
    status: z.enum(["early", "fulfilled", "insufficient", "simulated", "conflict"]), reason: z.string(),
    close_at_ms: time.nullable(), commitments: z.array(evidence), fill: evidence.nullable() })),
});
export type EntryReview = z.infer<typeof entry_review>;

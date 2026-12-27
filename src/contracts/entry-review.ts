import { z } from "zod";

const time = z.int().nonnegative().max(8_640_000_000_000_000);
export const entry_window = z.strictObject({ from_ms: time.optional(), through_ms: time.optional() })
  .refine(({ from_ms, through_ms }) => from_ms === undefined || through_ms === undefined || from_ms <= through_ms);
const evidence = z.strictObject({ kind: z.string(), at_ms: time, known_at_ms: time, text: z.string(),
  refs: z.record(z.string(), z.string()), revision: z.int().optional() });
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
export const entry_review = z.strictObject({
  comparisons: z.array(comparison),
  from_ms: time, through_ms: time,
  counts: z.strictObject({ early: z.int(), fulfilled: z.int(), insufficient: z.int(), simulated: z.int(), conflict: z.int() }),
  evaluated: z.int(), more: z.boolean(),
  cases: z.array(z.strictObject({ session_ref: z.uuid(), episode_ref: z.uuid().nullable(), review_url: z.string(),
    status: z.enum(["early", "fulfilled", "insufficient", "simulated", "conflict"]), reason: z.string(),
    close_at_ms: time.nullable(), commitments: z.array(evidence), fill: evidence.nullable() })),
});
export type EntryReview = z.infer<typeof entry_review>;

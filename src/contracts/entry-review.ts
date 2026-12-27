import { z } from "zod";

const time = z.int().nonnegative().max(8_640_000_000_000_000);
export const entry_window = z.strictObject({ from_ms: time.optional(), through_ms: time.optional() })
  .refine(({ from_ms, through_ms }) => from_ms === undefined || through_ms === undefined || from_ms <= through_ms);
const evidence = z.strictObject({ kind: z.string(), at_ms: time, known_at_ms: time, text: z.string(),
  refs: z.record(z.string(), z.string()), revision: z.int().optional() });
export const entry_review = z.strictObject({
  from_ms: time, through_ms: time,
  counts: z.strictObject({ early: z.int(), fulfilled: z.int(), insufficient: z.int(), simulated: z.int(), conflict: z.int() }),
  evaluated: z.int(), more: z.boolean(),
  cases: z.array(z.strictObject({ session_ref: z.uuid(), episode_ref: z.uuid().nullable(), review_url: z.string(),
    status: z.enum(["early", "fulfilled", "insufficient", "simulated", "conflict"]), reason: z.string(),
    close_at_ms: time.nullable(), commitments: z.array(evidence), fill: evidence.nullable() })),
});
export type EntryReview = z.infer<typeof entry_review>;

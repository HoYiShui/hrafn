import { z } from "zod";

import { source_version } from "./facts.js";

export const note = z.string().min(1).max(300).refine(value => value.isWellFormed() && !!value.trim()
  && !/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(value));
export const instant = z.int().nonnegative().max(8_640_000_000_000_000);
export const timer_intent = z.strictObject({ proposal_ref: z.uuid(), due_at_ms: instant, purpose: note,
  time_zone: note.refine(zone => {
    try { new Intl.DateTimeFormat("en", { timeZone: zone }); return true; } catch { return false; }
  }) });
export const observation = z.strictObject({ kind: z.literal("observation"), system_version_ref: z.uuid(),
  scope: z.discriminatedUnion("kind", [z.strictObject({ kind: z.literal("session"), session_ref: z.uuid() }),
    z.strictObject({ kind: z.literal("episodes"), episode_refs: z.tuple([z.uuid()]) })]),
  condition: note, purpose: note, basis: z.array(source_version).min(1).max(16).optional(),
  trigger: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("review"), due_at_ms: instant, interval_ms: z.int().min(60_000).max(31_536_000_000).optional() }),
    z.strictObject({ kind: z.literal("mark_replay") }),
    z.strictObject({ kind: z.literal("unsupported"), source: note }),
  ]),
});
const cancellation = z.strictObject({ kind: z.literal("observation"), watch_ref: z.uuid(),
  expected_revision: z.int().positive(), reason: note });
export const watch_command = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("register_watch"), args: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("create"), draft: observation }),
    z.strictObject({ kind: z.literal("existing"), watch_ref: z.uuid() }),
  ]) }),
  z.strictObject({ kind: z.literal("cancel_watch"), args: cancellation }),
  z.strictObject({ kind: z.literal("replace_watch"), args: cancellation.extend({ draft: observation }) }),
  z.strictObject({ kind: z.literal("cancel_discussion_timer"), args: cancellation.extend({ kind: z.literal("discussion_timer") }) }),
  z.strictObject({ kind: z.literal("list_watches") }),
]);
export type WatchCommand = z.infer<typeof watch_command>;
export type ObservationDraft = z.infer<typeof observation>;
export type TimerIntent = z.infer<typeof timer_intent>;
export type WatchResult =
  | { state: "scheduled"; decision_ref: string; watch_ref: string; revision: number; text: string }
  | { state: "cancelled"; watch_ref: string; revision: number; text: string }
  | { state: "registered"; watch_ref: string; revision: number; registration: "pending" | "registered"; text: string;
      previous_watch_ref?: string; previous_revision?: number }
  | { state: "watches"; text: string };

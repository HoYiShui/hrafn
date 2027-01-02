import { z } from "zod";
import { source_version } from "./facts.js";
import { instant, note } from "./watch.js";

const record = z.strictObject({ kind: z.literal("record"), source: source_version });
const target = z.discriminatedUnion("kind", [record,
  z.strictObject({ kind: z.literal("system_version"), system_version_ref: z.uuid() }),
  z.strictObject({ kind: z.literal("episode"), episode_ref: z.uuid() }),
  z.strictObject({ kind: z.literal("item"), item_ref: z.uuid() }),
  z.strictObject({ kind: z.literal("watch"), watch_ref: z.uuid() }),
]);
const time = z.discriminatedUnion("kind", [z.strictObject({ kind: z.literal("known"), at_ms: instant }),
  z.strictObject({ kind: z.literal("unknown"), reason: note })]);
const source = z.discriminatedUnion("kind", [record, z.strictObject({ kind: z.literal("current_input") }),
  z.strictObject({ kind: z.literal("publication"), uri: note, publisher: note })]);
const content = z.strictObject({ claim: note, sources: z.tuple([source], source).refine(list => list.length <= 16),
  event_time: time, published_time: time, acquired_time: time,
  market: z.discriminatedUnion("kind", [z.strictObject({ kind: z.literal("market"), venue: note, instrument: note,
    basis: z.enum(["mark", "last", "index", "other"]), description: note }),
    z.strictObject({ kind: z.literal("not_applicable"), reason: note })]),
  verification: z.discriminatedUnion("kind", [z.strictObject({ kind: z.literal("unverified"), limitations: note }),
    z.strictObject({ kind: z.literal("checked"), method: note, checked_claim: note, limitations: note })]),
  assessments: z.array(z.strictObject({ relation: z.enum(["supports", "contradicts"]), target, reason: note.optional() })).max(16),
  dependents: z.array(target).max(16),
});
export const evidence = z.discriminatedUnion("kind", [z.strictObject({ kind: z.literal("evidence"), content }),
  z.strictObject({ kind: z.literal("correction"), content, reason: note,
    correction: z.discriminatedUnion("kind", [
      z.strictObject({ kind: z.literal("replace"), record_ref: z.uuid(), expected_revision: z.int().positive() }),
      z.strictObject({ kind: z.literal("counterevidence"), against: source_version }),
    ]) }),
]);
export const context_command = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("record_evidence"), args: evidence }),
  z.strictObject({ kind: z.literal("discuss"), follow_up_ref: z.uuid().optional(), text: note,
    sources: z.array(source_version).max(16).optional(), branches: z.array(note).min(1).max(8).optional() }),
]);
export type Evidence = z.infer<typeof evidence>;
export type EvidenceTarget = z.infer<typeof target>;
export type Discussion = Extract<z.infer<typeof context_command>, { kind: "discuss" }>;
export type ContextResult = { state: "recorded"; text: string; record_ref: string; revision: number;
  affected_sessions: { session_ref: string; input_ref: string; notification: { kind: "queued"; message_ref: string } }[] }
  | { state: "discussed"; text: string; record_ref: string; work_ref: string };

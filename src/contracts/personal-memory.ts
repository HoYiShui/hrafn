import { entry_periods, entry_review } from "./entry-review.js";
import { z } from "zod";

const text = z.string().trim().min(1).max(1000).refine(value => value.isWellFormed() && !value.includes("\0"));
const kind = z.enum(["preference", "judgment", "inference"]);
const refs = z.array(z.uuid()).max(4);
const expires_at_ms = z.int().nonnegative().nullable().optional();
const fields = { kind, text, expires_at_ms, source_refs: refs.optional(), counterexample_refs: refs.optional() };
const target = { record_ref: z.uuid(), expected_revision: z.int().positive() };
const replace = z.strictObject({ action: z.literal("replace"), ...target, ...fields });
const remove = z.strictObject({ action: z.literal("delete"), ...target });
export const memory_edit = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("create"), ...fields }), replace, remove,
]);
// Conversation edits preserve the prior supporting sources, counterexamples and expiry.
export const memory_correction = z.discriminatedUnion("action", [
  replace.pick({ action: true, record_ref: true, expected_revision: true, kind: true, text: true }), remove,
]);
export type MemoryCorrection = z.infer<typeof memory_correction>;
export const memory_quote = z.string().min(1).max(4096).refine(value => !!value.trim() && value.isWellFormed() && !value.includes("\0"));
export const memory_correction_source = z.strictObject({ event_ref: z.uuid(), quote: memory_quote });
export const memory_query = z.strictObject({ q: text.optional(), limit: z.int().min(1).max(50).default(20) });
export const recall_query = memory_query.extend({ q: text });
export const personal_recall_path = "/v1/personal/recall";
export const personal_source_path = "/v1/personal/memory/source";
export const memory_record = z.strictObject({ event_ref: z.uuid(), session_ref: z.uuid().nullable(),
  origin: z.enum(["http", "telegram"]), text: z.string(), received_at_ms: z.int(), partial: z.boolean() });
const coverage = z.strictObject({
  scoring: z.enum(["complete", "partial", "unavailable"]),
  candidate_limit: z.boolean(), more_matches: z.boolean(),
});
export const personal_memory = z.strictObject({
  coverage: coverage.optional(),
  retrieval: z.enum(["literal", "literal_and_sentence_embedding"]).optional(),
  memories: z.array(z.strictObject({ record_ref: z.uuid(), revision: z.int().positive(), kind, text, expires_at_ms,
    sources: z.array(memory_record), counterexamples: z.array(memory_record), correction: memory_record.optional(), created_at_ms: z.int() })),
  records: z.array(memory_record), more: z.boolean(), entry_review: entry_review.optional(),
  entry_timing: entry_review.omit({ comparisons: true, order_reviews: true, entry_periods: true }).optional(),
  entry_periods: entry_periods.optional(),
});
export type PersonalMemory = z.infer<typeof personal_memory>;

const recall_source = memory_record.extend({ source_path: z.string() });
export const personal_recall = z.strictObject({
  coverage: coverage.optional(),
  retrieval: personal_memory.shape.retrieval.unwrap(),
  records: z.array(recall_source.extend({ matches: z.array(z.enum(["literal", "semantic"])) })),
  memories: z.array(personal_memory.shape.memories.element.extend({
    matches: z.array(z.enum(["literal", "semantic", "source", "counterexample"])),
    sources: z.array(recall_source),
    counterexamples: z.array(recall_source),
    correction: recall_source.optional(),
  })),
  more: z.boolean(),
});
export type PersonalRecall = z.infer<typeof personal_recall>;

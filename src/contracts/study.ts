import { z } from "zod";
import { candle_interval, market_instrument } from "./market.js";
import { annotation } from "./session-dialogue.js";

export const market_study_args = z.strictObject({
  annotation_index: z.int().nonnegative(),
  instruments: z.array(market_instrument).min(1).max(3).refine(items => new Set(items).size === items.length),
  lookback_days: z.int().min(7).max(365), include_volume: z.boolean(),
});
export const market_study_receipt = z.strictObject({ task_ref: z.uuid(), status: z.literal("accepted"),
  selection: z.strictObject({ ...annotation.options[2].shape, kind: z.literal("rectangle"), annotation_index: z.int().nonnegative(),
    instrument: market_instrument, interval: candle_interval, as_of_ms: z.int().positive() }),
});
export const personal_study_source = z.strictObject({ personal_ref: z.uuid(), source_ref: z.union([z.uuid(), z.literal("today")]) });
export const study_source = z.strictObject({ session_ref: z.uuid(), task_ref: z.uuid(), revision: z.int().positive(), run_ref: z.uuid().optional() });
export type StudySource = z.infer<typeof study_source>;
export const study_limit = 3;
export const market_studies_result = z.strictObject({ studies: z.array(z.strictObject({
  ...market_study_args.omit({ annotation_index: true }).shape, task_ref: z.uuid(), revision: z.int().positive(),
  status: z.enum(["queued", "running", "completed", "failed", "cancelled"]), summary: z.string(),
  completed_pages: z.int().nonnegative(), total_pages: z.int().nonnegative(), created_at_ms: z.int(), updated_at_ms: z.int(),
  interval: candle_interval, start_ms: z.int(), end_ms: z.int(),
  original_request: z.string().optional(),
})).max(study_limit) });

const personal_study = market_studies_result.shape.studies.element.extend({
  session_ref: z.uuid(), chart_instrument: market_instrument, as_of_ms: z.int().positive(),
});
export const personal_study_summary = z.strictObject({
  studies: z.array(personal_study),
  more: z.array(z.enum(["pending", "completed", "other"])),
});
export type PersonalStudySummary = z.infer<typeof personal_study_summary>;

import { z } from "zod";
import { candle_interval, market_instrument } from "./market.js";
import { annotation } from "./session-dialogue.js";
import { text_page_size } from "./text-page.js";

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

export const study_analysis_status = z.enum(["queued", "generating", "running", "completed", "failed", "cancelled"]);
export const read_study_analysis_args = study_source.omit({ session_ref: true }).partial().extend({
  offset: z.int().positive().optional(),
  query: z.string().max(120).regex(/\S/).optional()
    .describe("Find saved runs by short space-separated keywords in their original analysis questions. All terms must match. Omit task_ref, revision, run_ref and offset when searching."),
}).refine(args => (!args.revision || !!args.task_ref) && (!args.run_ref || !!args.revision) && (!args.offset || !!args.run_ref)
  && (!args.query || !args.task_ref));
export type ReadStudyAnalysisArgs = z.infer<typeof read_study_analysis_args>;

const analysis_study = market_studies_result.shape.studies.element.pick({ task_ref: true, revision: true,
  status: true, instruments: true, interval: true, lookback_days: true, start_ms: true, end_ms: true,
}).extend({ study_receipt_ref: z.uuid(), chart_as_of_ms: z.int().positive() });
const analysis_run = z.strictObject({ run_ref: z.uuid(), previous_run_ref: z.uuid().nullable(), analysis_input_ref: z.uuid().nullable(),
  question: z.string().max(4096), status: study_analysis_status, started_at_ms: z.int().nullable() });
const candle_coverage = z.strictObject({ instrument: market_instrument, bars: z.int().positive(), pages: z.int().positive(),
  first_open_ms: z.int(), last_close_ms: z.int(), first_observed_at_ms: z.int(), last_observed_at_ms: z.int() });
export const analysis_report_receipt = z.object({ source: z.object({ task_ref: z.uuid(), revision: z.int().positive(),
  evidence_sha256: z.hash("sha256") }), script_sha256: z.hash("sha256"), input_sha256: z.hash("sha256"),
  worker_sha256: z.hash("sha256"), sha256: z.hash("sha256"), python: z.string().min(1),
  backend: z.enum(["local/bwrap+seccomp", "omarchy/bwrap+seccomp"]), timeout_seconds: z.literal(10),
  result: z.record(z.string(), z.unknown()) });
const analysis_report = analysis_report_receipt.omit({ source: true, result: true }).strict().extend({
  evidence_sha256: z.hash("sha256"), venue: z.literal("hyperliquid"), network: z.literal("MAINNET"),
  basis: z.literal("perpetual_trade_ohlcv"), retrospective: z.literal(true),
  candle_coverage: z.array(candle_coverage).min(1).max(3).nullable(),
  result_page: z.strictObject({ text: z.string().min(1).max(text_page_size), unit: z.literal("utf16_code_units"),
    start: z.int().nonnegative(), end: z.int().positive(), total: z.int().positive(), next_offset: z.int().positive().nullable() })
    .refine(page => page.text.isWellFormed() && page.end - page.start === page.text.length && page.end <= page.total
      && page.next_offset === (page.end === page.total ? null : page.end)),
});
const analysis_lookup = z.strictObject({ kind: z.literal("study_analysis"), lookup: read_study_analysis_args });
export const study_analysis_read_result = z.discriminatedUnion("view", [
  analysis_lookup.extend({ view: z.literal("recent"), more: z.boolean(),
    runs: z.array(z.strictObject({ study: analysis_study, analysis: analysis_run })).max(study_limit) }),
  analysis_lookup.extend({ view: z.literal("study"), study: analysis_study,
    analysis: analysis_run.extend({ error: z.string().nullable(), report: analysis_report.nullable() }).nullable() }),
]);

import { z } from "zod";
import { candle_interval_ms, candles_result } from "../contracts/market.js";
import type { study_operations } from "./tasks.js";

type Study = NonNullable<ReturnType<typeof study_operations.read_market_study.run>>;

export function get_study_export_artifact({ study, selection, artifact_json }: Study) {
  if (study.status !== "completed" || !artifact_json) return;
  const spec = z.strictObject({ instrument: z.string(), interval: z.literal(study.interval),
    start_ms: z.literal(study.start_ms), end_ms: z.literal(study.end_ms), as_of_ms: z.literal(selection.as_of_ms),
    lookback_days: z.literal(study.lookback_days), include_volume: z.literal(study.include_volume) });
  const artifact_schema = z.strictObject({ schema_version: z.literal(1), task_ref: z.literal(study.task_ref),
    revision: z.literal(study.revision), selection: z.record(z.string(), z.unknown()),
    results: z.array(z.strictObject({ summary: z.string(), report: z.record(z.string(), z.unknown()),
      data: z.strictObject({ spec, pages: z.array(candles_result).max(50) }) })).length(study.instruments.length) });
  let artifact: unknown;
  try { artifact = JSON.parse(artifact_json); } catch { return; }
  const parsed = artifact_schema.safeParse(artifact);
  if (!parsed.success) return;
  const saved = parsed.data;
  if (Object.keys(saved.selection).length !== Object.keys(selection).length
    || Object.entries(selection).some(([key, value]) => saved.selection[key] !== value)) return;
  const step = candle_interval_ms[study.interval];
  const count = study.lookback_days * candle_interval_ms["1d"] / step;
  const cutoff = study.end_ms + step;
  const page_count = Math.ceil(count / 100);
  const steps = (page_count + 1) * study.instruments.length;
  if (count > 5000 || cutoff > selection.as_of_ms || study.completed_pages !== steps || study.total_pages !== steps) return;
  if (!saved.results.every(({ data }, i) => {
    const instrument = study.instruments[i];
    return data.spec.instrument === instrument && data.pages.length === page_count && data.pages.every((page, j) =>
      page.status === "current" && page.instrument === instrument && page.interval === study.interval
      && page.as_of_ms === cutoff - j * 100 * step && page.requested_count === Math.min(100, count - j * 100)
      && page.observed_at_ms >= selection.as_of_ms && !page.missing_count && !page.forming_excluded);
  })) return;
  return saved;
}

export function get_study_export_artifact_json(source: Study) {
  // Keep the original candle field order for the analysis input digest.
  return get_study_export_artifact(source) ? source.artifact_json : undefined;
}

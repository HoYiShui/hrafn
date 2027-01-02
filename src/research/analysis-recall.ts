import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { study_analysis_read_result, study_limit, type ReadStudyAnalysisArgs } from "../contracts/study.js";
import { build_text_page } from "../contracts/text-page.js";
import { get_saved_analysis_report, get_previous_study_analysis_ref, get_study_analysis_run, is_study_analysis_readable,
  list_study_analysis_refs } from "./analysis-read.js";
import { get_study_export_artifact } from "./export.js";
import { study_operations } from "./tasks.js";

type Source = NonNullable<ReturnType<typeof study_operations.read_market_study.run>>;
type Run = NonNullable<ReturnType<typeof get_study_analysis_run>>;
type Recall = z.infer<typeof study_analysis_read_result>;

function build_study_source({ study, selection, tool_call_id }: Source) {
  const { task_ref, revision, status, instruments, interval, lookback_days, start_ms, end_ms } = study;
  return { task_ref, revision, status, instruments, interval, lookback_days, start_ms, end_ms,
    study_receipt_ref: tool_call_id, chart_as_of_ms: selection.as_of_ms };
}

function build_analysis_summary(db: DatabaseSync, run: Run) {
  const { run_ref, question, status, event_ref, started_at } = run;
  const previous = get_previous_study_analysis_ref(db, run);
  const earlier = previous && get_study_analysis_run(db, { ...run, run_ref: previous });
  return { run_ref, question, status, analysis_input_ref: event_ref, started_at_ms: started_at,
    previous_run_ref: earlier && is_study_analysis_readable(db, earlier) ? previous : null };
}

function list_study_analyses(db: DatabaseSync, session_ref: string, query?: string) {
  const runs = [];
  for (const ref of list_study_analysis_refs(db, session_ref, query)) {
    const key = { session_ref, ...z.object({ task_ref: z.uuid(), revision: z.int().positive(), run_ref: z.uuid() }).parse(ref) };
    const source = study_operations.read_market_study.run(db, { session_ref, task_ref: key.task_ref, revision: key.revision });
    if (!source) continue;
    const run = get_study_analysis_run(db, key);
    if (!run || !is_study_analysis_readable(db, run)) continue;
    if (runs.length === study_limit) return { runs, more: true };
    runs.push({ study: build_study_source(source), analysis: build_analysis_summary(db, run) });
  }
  return { runs, more: false };
}

function get_analysis_candle_coverage(source: Source) {
  const artifact = get_study_export_artifact(source);
  if (!artifact) return null;
  const coverage = artifact.results.map(({ data }) => {
    const pages = data.pages.filter(page => page.status !== "unavailable");
    const first = pages.at(-1)?.candles[0];
    const last = pages[0]?.candles.at(-1);
    if (!first || !last || pages.length !== data.pages.length) return null;
    const observed = pages.map(page => page.observed_at_ms);
    return { instrument: pages[0]!.instrument, bars: pages.reduce((sum, page) => sum + page.candles.length, 0),
      pages: pages.length, first_open_ms: first.open_time_ms, last_close_ms: last.close_time_ms,
      first_observed_at_ms: Math.min(...observed), last_observed_at_ms: Math.max(...observed) };
  });
  return coverage.every(entry => entry !== null) ? coverage : null;
}

function build_analysis_report_page(source: Source, run: Run, offset: number) {
  const saved = get_saved_analysis_report(run);
  if (!saved) return null;
  const { result, source: provenance, ...receipt } = saved;
  const json = JSON.stringify(result);
  const page = build_text_page(json, offset);
  if (!page.text || !page.text.isWellFormed()) return null;
  return { ...receipt, evidence_sha256: provenance.evidence_sha256, venue: "hyperliquid" as const, network: "MAINNET" as const,
    basis: "perpetual_trade_ohlcv" as const, retrospective: true as const, candle_coverage: get_analysis_candle_coverage(source),
    result_page: { ...page, next_offset: page.end < page.total ? page.end : null } };
}

export function read_session_study_analysis(db: DatabaseSync, session_ref: string, lookup: ReadStudyAnalysisArgs): Recall | undefined {
  const { task_ref, revision, run_ref, offset } = lookup;
  const base = { kind: "study_analysis" as const, lookup };
  if (!task_ref) return { ...base, view: "recent", ...list_study_analyses(db, session_ref, lookup.query) };
  const source = study_operations.read_market_study.run(db, { session_ref, task_ref, revision });
  if (!source) return;
  const study = build_study_source(source);
  const key = { session_ref, task_ref, revision: study.revision, run_ref };
  const run = get_study_analysis_run(db, key);
  if (!run) return run_ref ? undefined : { ...base, view: "study", study, analysis: null };
  if (!is_study_analysis_readable(db, run)) return;
  const report = run.status === "completed" ? build_analysis_report_page(study_operations.read_market_study.run(db,
    { session_ref, task_ref, revision: study.revision, include_artifact: true }) ?? source, run, offset ?? 0) : null;
  if (offset && !report) return;
  return { ...base, view: "study", study, analysis: { ...build_analysis_summary(db, run), error: run.error, report } };
}

export function is_study_analysis_read_current(db: DatabaseSync, session_ref: string, saved: Recall, historical: boolean) {
  if (!historical) return isDeepStrictEqual(saved, read_session_study_analysis(db, session_ref, saved.lookup));
  // Published replies retain their original observations. Access to every cited study and script is still required.
  const reads = saved.view === "recent" ? saved.runs : [saved];
  return reads.every(({ study, analysis }) => {
    const key = { session_ref, task_ref: study.task_ref, revision: study.revision };
    const source = study_operations.read_market_study.run(db, key);
    if (!source || source.tool_call_id !== study.study_receipt_ref) return false;
    if (!analysis) return true;
    const run = get_study_analysis_run(db, { ...key, run_ref: analysis.run_ref });
    return !!run && is_study_analysis_readable(db, run);
  });
}

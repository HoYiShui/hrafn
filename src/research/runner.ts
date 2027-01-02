import { ignore_shutdown_cancellation, retry_database_while_busy, type Database } from "../store/db.js";
import type { StudyTask } from "./tasks.js";
import { run_study, StudyError } from "./study.js";

// One consumer under the Core lock, independent of chat runs. Signals are hints only.
// The durable row is authoritative even after an HTTP disconnect or process crash.
export class StudyRunner {
  private ready = Promise.withResolvers<void>();
  private active: { task_ref: string; revision: number; cancel: AbortController } | undefined;

  constructor(private readonly db: Database, private readonly market_enabled: boolean,
    private readonly compute = run_study) {}

  wake = (task_ref?: string, revision?: number) => {
    const active = this.active;
    if (active && active.task_ref === task_ref && active.revision === revision) active.cancel.abort();
    this.ready.resolve();
  };

  async run(signal: AbortSignal) {
    const stop = () => this.wake();
    signal.addEventListener("abort", stop);
    try {
      await ignore_shutdown_cancellation(async () => {
        while (!signal.aborted) {
          const task = await retry_database_while_busy(() => this.db.execute("next_market_study", undefined, signal), signal);
          if (signal.aborted) return;
          if (task) await this.perform(task, signal);
          else {
            await this.ready.promise;
            this.ready = Promise.withResolvers<void>();
          }
        }
      }, signal);
    } finally {
      signal.removeEventListener("abort", stop);
    }
  }

  private async perform({ study, selection, saved }: StudyTask, shutdown: AbortSignal) {
    const { task_ref, revision, instruments, interval, start_ms, end_ms, lookback_days, include_volume } = study;
    const cancel = new AbortController();
    const signal = AbortSignal.any([shutdown, cancel.signal]);
    this.active = { task_ref, revision, cancel };
    const progress = instruments.map(instrument => ({ done: saved[instrument]?.length ?? 0, total: 0 }));
    const update = (status: "running" | "completed" | "failed", summary: string, artifact_json?: string) => {
      const completed_pages = progress.reduce((n, p) => n + p.done, 0);
      const total_pages = Math.max(study.total_pages, progress.reduce((n, p) => n + Math.max(p.done, p.total), 0));
      const pages_json = JSON.stringify(saved);
      return retry_database_while_busy(() => this.db.execute("advance_market_study", {
        task_ref, revision, status, completed_pages, total_pages, pages_json, summary, ...(artifact_json && { artifact_json }),
      }, shutdown), shutdown);
    };
    let pending = Promise.resolve();
    let storage_error: unknown;
    try {
      if (!this.market_enabled) {
        await update("failed", "公开行情未启用，启用后可重试。");
        return;
      }
      // Publish progress in call order. Never leave a rejected write floating or
      // allow old progress to overwrite an extension or a terminal receipt.
      const outputs = await Promise.allSettled(instruments.map(async (instrument, index) => {
        const spec = { instrument, interval, start_ms, end_ms, lookback_days, include_volume, as_of_ms: selection.as_of_ms };
        return this.compute(spec, signal, (done, total, page) => {
          pending = pending.then(async () => {
            if (signal.aborted) return;
            if (page) (saved[instrument] ??= []).push(page);
            progress[index] = { done, total };
            const message = progress.every(p => p.total > 0 && p.done >= p.total - 1) ? "正在复算历史窗口" : "正在读取历史行情";
            if (!await update("running", message)) cancel.abort();
          }).catch(error => { storage_error = error; cancel.abort(); });
          return pending;
        }, saved[instrument]);
      }));
      await pending;
      if (storage_error) throw storage_error;
      if (signal.aborted) return;
      const results = outputs.flatMap(value => value.status === "fulfilled" ? [value.value] : []);
      const errors = outputs.flatMap((item, i) => item.status === "rejected"
        ? [`${instruments[i]} · ${item.reason instanceof StudyError ? item.reason.message : "研究计算失败，可重试。"}`] : []);
      if (errors.length) await update("failed", errors.join("\n"));
      else await update("completed", results.map(result => result.summary).join("\n\n"),
        JSON.stringify({ schema_version: 1, task_ref, revision, selection, results }));
    } finally {
      this.active = undefined;
    }
  }
}

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type { SessionGenerations } from "../runtime/session-stop.js";
import { ignore_shutdown_cancellation, retry_database_while_busy, type Database } from "../store/db.js";
import type { analysis_operations } from "./analysis-store.js";

type Backend = "omarchy" | "local-linux";
type Work = Extract<ReturnType<typeof analysis_operations.next_study_analysis.run>, { current: unknown }>;

const bridge = fileURLToPath(new URL("../../ops/study_core.py", import.meta.url));
const worker = new URL("../../ops/study_python_worker.py", import.meta.url);
const sha256 = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");

// No shell, inherited Core environment, credentials in argv, or unsandboxed fallback.
async function invoke_python(input: object, signal: AbortSignal): Promise<unknown> {
  signal.throwIfAborted();
  const child = spawn("/usr/bin/python3", ["-ISB", bridge], { detached: true, stdio: ["pipe", "pipe", "ignore"],
    env: { PATH: "/usr/bin:/bin" } });
  const limit = AbortSignal.any([signal, AbortSignal.timeout(60_000)]);
  const kill = () => {
    if (child.pid) {
      try { process.kill(-child.pid, "SIGKILL"); } catch { /* already exited */ }
    }
  };
  limit.addEventListener("abort", kill, { once: true });
  try {
    const raw = await new Promise<string>((resolve, reject) => {
      let output = "";
      child.once("error", reject);
      child.stdin.once("error", kill);
      child.stdout.setEncoding("utf8").on("data", chunk => {
        output += chunk;
        // The worker caps stdout at 1 MiB, including non-ASCII JSON before escaping.
        if (output.length > 8 * 1024 * 1024) kill();
      });
      child.once("close", code => code === 0 ? resolve(output) : reject(new Error("Study Python failed")));
      child.stdin.end(JSON.stringify(input));
    });
    limit.throwIfAborted();
    return JSON.parse(raw);
  } finally {
    limit.removeEventListener("abort", kill);
  }
}

export class AnalysisRunner {
  private ready = Promise.withResolvers<void>();
  private active?: { run_ref: string; cancel: AbortController } | undefined;

  constructor(private readonly db: Database, private readonly generations: SessionGenerations,
    readonly backend: Backend | undefined) {}

  wake = (cancelled?: { run_ref: string; event_ref: string | null }) => {
    if (cancelled?.event_ref) this.generations.abort(cancelled.event_ref);
    if (this.active && this.active.run_ref === cancelled?.run_ref) this.active.cancel.abort();
    this.ready.resolve();
  };

  async run(signal: AbortSignal) {
    const stop = () => this.wake();
    signal.addEventListener("abort", stop);
    try {
      await ignore_shutdown_cancellation(async () => {
        while (!signal.aborted) {
          const work = await retry_database_while_busy(() => this.db.execute("next_study_analysis", undefined, signal), signal);
          if (signal.aborted) break;
          if (work === undefined) {
            await this.ready.promise;
            this.ready = Promise.withResolvers<void>();
          } else if (work.current) await this.run_analysis(work, signal);
          else if (work.cancelled?.event_ref) this.generations.abort(work.cancelled.event_ref);
        }
      }, signal);
    } finally {
      signal.removeEventListener("abort", stop);
    }
  }

  private async run_analysis({ current, response }: Work, shutdown: AbortSignal) {
    const { session_ref, task_ref, revision, run_ref, status, question, event_ref, started_at, evidence_sha256 } = current;
    const key = { session_ref, task_ref, revision, run_ref };
    const cancel = new AbortController();
    this.active = { run_ref, cancel };
    const signal = AbortSignal.any([shutdown, cancel.signal]);
    const advance = (update: z.input<typeof analysis_operations.advance_study_analysis.input>["update"]) =>
      retry_database_while_busy(() => this.db.execute("advance_study_analysis", { ...key, update }, signal), signal);
    const read = () => retry_database_while_busy(() => this.db.execute("read_analysis_reply", key, signal), signal);
    let error = "研究 Python 执行环境未启用。";
    try {
      const backend = this.backend;
      if (!backend) throw new Error();
      if (status === "queued") {
        error = "研究证据复算或问题校验失败，请检查研究版本、问题长度及 Python 环境。";
        const prompt = z.strictObject({ discussion_only: z.literal(true), text: z.string(), evidence_sha256: z.hash("sha256") })
          .parse(await invoke_python({ action: "prepare", ...key, question, response }, signal));
        error = "无法向原会话提交分析问题。";
        await retry_database_while_busy(() => this.db.execute("start_analysis_generation", {
          ...key, text: prompt.text, evidence_sha256: prompt.evidence_sha256,
        }, signal), signal);
        return;
      }
      error = "无法核对原会话的最终回复。请检查会话状态后重跑。";
      let reply = await read();
      while (reply === "pending" && started_at && Date.now() - started_at < 300_000) {
        await setTimeout(750, undefined, { signal });
        reply = await read();
      }
      if (reply === "pending") {
        error = "等待原会话生成代码超过 5 分钟。请稍后重跑。";
        throw new Error();
      }
      if (reply === "failed") error = "原会话未能生成分析代码。请重试此研究分析。";
      if (reply === "stopped") error = "原会话已停止生成分析代码。请重试此研究分析。";
      if (reply === "no_reply") error = "原会话未返回分析代码。请重试此研究分析。";
      if (!reply || typeof reply === "string") throw new Error();
      const { text } = reply;
      error = "未能提取分析代码。请调整问题，要求只返回一个完整的 Python 代码块。";
      const { code } = z.strictObject({ code: z.string().min(1) })
        .parse(await invoke_python({ action: "parse", reply, event_ref }, signal));
      error = "分析代码或来源与原会话记录不符，已停止执行。";
      if (status === "generating") {
        if (!await advance({ status: "running", code, text })) throw new Error();
      } else if (current.code !== code) throw new Error();
      const check = await read();
      if (!check || typeof check === "string" || check.text !== text || !evidence_sha256) throw new Error();
      error = "未取得隔离执行报告。请检查研究证据和 Linux 环境，确认代码在 10 秒内只输出一个 JSON 对象。";
      const worker_sha256 = sha256(readFileSync(worker));
      const envelope = z.strictObject({ body: z.string(), sha256: z.hash("sha256") })
        .parse(await invoke_python({ action: "execute", ...key, backend, code, response, evidence_sha256 }, signal));
      error = "报告格式、数值或来源校验失败。请核对研究版本和代码后重跑。";
      if (sha256(envelope.body) !== envelope.sha256) throw new Error();
      const report = JSON.parse(envelope.body, (_key, value) => {
        if (typeof value === "number" && (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value)))) {
          throw new Error("Unsafe JSON number");
        }
        return value;
      });
      z.strictObject({ source: z.object({ task_ref: z.literal(task_ref), revision: z.literal(revision),
        evidence_sha256: z.literal(evidence_sha256) }), script_sha256: z.literal(sha256(code)),
        input_sha256: z.hash("sha256"), worker_sha256: z.literal(worker_sha256),
        python: z.string().min(1), backend: z.literal(`${backend === "omarchy" ? "omarchy" : "local"}/bwrap+seccomp`),
        timeout_seconds: z.literal(10), result: z.object({}),
      }).parse(report);
      const result_json = JSON.stringify({ ...report, sha256: envelope.sha256 });
      if (!await advance({ status: "completed", text, result_json })) throw new Error();
    } catch {
      if (!signal.aborted && await advance({ status: "failed", error }) && event_ref) this.generations.abort(event_ref);
    } finally {
      this.active = undefined;
    }
  }
}

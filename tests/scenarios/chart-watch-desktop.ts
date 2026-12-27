import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { createInterface } from "node:readline";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { z } from "zod";
import { annotation as chart_annotation, discussion_attachment } from "../../src/contracts/session-dialogue.js";
import type { create_core_fixture_for_tests } from "./core-fixture.js";

const range = z.tuple([z.number(), z.number()]);
const state = z.object({ index: z.int(), ready: z.boolean(), messages: z.int(), pending_results: z.int(), history: z.boolean(),
  history_chart_error: z.string().nullable(), watch_open: z.boolean(), dialogue_target: z.uuid().nullable(),
  watch_controls: z.array(z.string()), chart: z.object({ axes: z.object({ time: range, price: range, x: range, y: range }),
    bars: z.int(), interval_ms: z.int(), as_of_ms: z.int(), last_ms: z.int().nullable(), visible: range,
    discussion: discussion_attachment.nullable(), agent_annotations: z.array(chart_annotation),
    agent_marks: z.array(z.tuple([z.uuid(), z.int(), z.boolean()])), history_mark: chart_annotation.nullable(),
    history_original: chart_annotation.nullable(), forming: z.unknown() }).nullable() });
export type NativeChartWatchState = z.infer<typeof state>;
export type NativeChartAxes = NonNullable<NativeChartWatchState["chart"]>["axes"];

export async function start_chart_watch_window_for_tests(t: TestContext,
  core: Awaited<ReturnType<typeof create_core_fixture_for_tests>>, sessions: string[], output: string, phase: string) {
  const child = spawn(resolve(process.env.HRAFN_NATIVE_WINDOW ?? "desktop/target/debug/examples/window"),
    ["--watch", "--gpu", resolve(output, phase), "--stdin"], {
      env: { API_AUTH_TOKEN: core.token, API_PORT: String(core.port), HRAFN_DESKTOP_SESSIONS: sessions.join(","),
        HRAFN_DESKTOP_BACKGROUND: "1", HRAFN_DESKTOP_STATE_DIR: resolve(output, "state"), HOME: dirname(core.db), PATH: process.env.PATH },
      stdio: ["pipe", "pipe", "inherit"],
    });
  const exit = once(child, "exit");
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const transitions: { commands: string[]; state?: unknown }[] = [];
  child.stdin.on("error", () => {});
  t.after(async () => {
    child.kill();
    await writeFile(resolve(output, `${phase}-transitions.json`), JSON.stringify(transitions, null, 2));
  });
  if (phase === "desktop" && child.pid && process.env.HRAFN_NATIVE_COMPUTER_USE === "1") {
    await delay(1000);
    const result = await promisify(execFile)("alma", ["cu", "get_app_state", String(child.pid)], { timeout: 15_000 })
      .then(({ stdout }) => stdout, (error: Error) => error.message);
    await writeFile(resolve(output, "hrafn-computer-use.txt"), result);
    t.diagnostic(result.trim());
  }
  async function inspect(...commands: string[]) {
    const step: (typeof transitions)[number] = { commands };
    if (commands.length) transitions.push(step);
    child.stdin.write([...commands, "inspect-chart", ""].join("\n"));
    for (;;) {
      const { done, value } = await lines.next();
      assert.ok(!done, `Native window exited during ${commands.join(" ")}`);
      if (!value.startsWith("CHART ")) continue;
      step.state = JSON.parse(value.slice(6)) as unknown;
      return state.parse(step.state);
    }
  }
  async function until(accept: (value: NativeChartWatchState) => boolean, label: string) {
    const deadline = performance.now() + 12_000;
    for (;;) {
      const value = await inspect();
      if (accept(value)) return value;
      assert.ok(performance.now() < deadline, `${label}: ${JSON.stringify(value)}`);
      await delay(120);
    }
  }
  return { inspect, until, async finish() { child.stdin.end(); assert.deepEqual(await exit, [0, null]); } };
}

export function get_chart_pixel_for_tests(axes: NativeChartAxes, time: number, price: string) {
  const project = (value: number, [lo, hi]: [number, number], [start, end]: [number, number]) =>
    (start + (end - start) * (value - lo) / (hi - lo)).toFixed(3);
  return `${project(time, axes.time, axes.x)},${project(Number(price), axes.price, axes.y)}`;
}

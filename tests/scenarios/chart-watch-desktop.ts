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
import { candle_interval_ms, candles_result } from "../../src/contracts/market.js";
import { annotation as chart_annotation, discussion_attachment } from "../../src/contracts/session-dialogue.js";
import type { ChartWatchArchive } from "./chart-watch-archive.js";
import type { create_core_fixture_for_tests } from "./core-fixture.js";

const range = z.tuple([z.number(), z.number()]);
const state = z.object({ index: z.int(), ready: z.boolean(), messages: z.int(), pending_results: z.int(), history: z.boolean(),
  history_chart_error: z.string().nullable(), watch_open: z.boolean(), dialogue_target: z.uuid().nullable(),
  watch_controls: z.array(z.string()), chart: z.object({ axes: z.object({ time: range, price: range, x: range, y: range }),
    bars: z.int(), interval_ms: z.int(), as_of_ms: z.int(), last_ms: z.int().nullable(), visible: range, can_redo: z.boolean(),
    readings: z.record(z.string(), z.union([z.number(), range]).nullable()).nullable(),
    ema_group: z.array(z.number().nullable()).nullable(), volume: z.boolean(), ema: z.boolean(),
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

export async function verify_chart_watch_gap_for_tests(t: TestContext,
  core: Awaited<ReturnType<typeof create_core_fixture_for_tests>>, sessions: string[], output: string,
  archive: ChartWatchArchive, restart_core: (now: number, options: { wait_for_today: boolean }) => Promise<void>) {
  const cutoff = archive.data.gap_cutoff_ms;
  const quarter = candle_interval_ms["15m"];
  const readings = ["ema", "atr", "vwap", "volume_ma", "sma", "bands", "rsi", "macd", "signal", "histogram"];
  const expected_candle = { open_time_ms: archive.omitted.t, open: archive.omitted.o, low: archive.omitted.l,
    high: archive.omitted.h, close: archive.omitted.c, volume: archive.omitted.v };
  async function read_page() {
    const response = await core.api(`/v1/market/candles?instrument=BTC&interval=15m&as_of_ms=${cutoff}&limit=16`);
    assert.equal(response.status, 200);
    const page = candles_result.parse(await response.json());
    assert.equal(page.status, "current");
    return page;
  }
  async function open_chart(phase: string) {
    const desktop = await start_chart_watch_window_for_tests(t, core, sessions, output, phase);
    await desktop.until(s => s.ready && !!s.chart?.bars, `${phase} connected`);
    await desktop.inspect("resize,1350,860", "button,chart-interval-trigger", "button,chart-interval-15m");
    const state = await desktop.until(s => s.chart?.interval_ms === quarter && s.chart.last_ms === cutoff - quarter,
      `${phase} shows the same last closed candle`);
    assert.equal(state.chart?.as_of_ms, cutoff);
    return { desktop, state };
  }
  await restart_core(cutoff, { wait_for_today: false });
  const continuous_page = await read_page();
  assert.equal(continuous_page.missing_count, 0);
  assert.partialDeepStrictEqual(continuous_page.candles.find(bar => bar.open_time_ms === archive.omitted.t), expected_candle);
  const continuous = await open_chart("continuous");
  const controls = ["ema-single", "sma", "boll", "rsi", "macd", "vwap", "atr"];
  if (!continuous.state.chart?.ema) controls.push("ema");
  if (!continuous.state.chart?.volume) controls.push("vol");
  const calculated = await continuous.desktop.inspect("button,focus-chart", "button,indicator-trigger",
    ...controls.map(key => `button,study-${key}`), "button,indicator-edit",
    "button,indicator-field-0", "key,cmd-a", "commit,5/9/14/20",
    "button,indicator-field-2", "key,cmd-a", "commit,5", "button,indicator-apply", "click,580,120", "shot,11-continuous-studies");
  assert.ok(calculated.chart?.readings);
  assert.ok(readings.every(key => calculated.chart!.readings![key] != null), JSON.stringify(calculated.chart.readings));
  assert.equal(calculated.chart.ema_group?.filter(value => value !== null).length, 4);
  await continuous.desktop.finish();

  archive.omit_candle_for_tests();
  await restart_core(cutoff, { wait_for_today: false });
  const gap_page = await read_page();
  assert.equal(gap_page.missing_count, 1);
  assert.deepEqual(gap_page.candles, continuous_page.candles.filter(bar => bar.open_time_ms !== archive.omitted.t));
  const gap = await open_chart("gap");
  const blank = await gap.desktop.inspect("shot,12-gap-studies");
  assert.equal(blank.chart?.bars, continuous.state.chart!.bars - 1);
  assert.ok(blank.chart?.readings);
  assert.ok(readings.every(key => blank.chart!.readings![key] === null), JSON.stringify(blank.chart.readings));
  assert.deepEqual(blank.chart.ema_group, [null, null, null, null]);
  await gap.desktop.finish();
  return { omitted: expected_candle, continuous_page, gap_page, continuous: calculated, gap: blank };
}

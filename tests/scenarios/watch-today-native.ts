import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { create_core_fixture_for_tests } from "./core-fixture.js";

type Core = Awaited<ReturnType<typeof create_core_fixture_for_tests>>;
type WatchSource = {
  watch_ref: string;
  revision: number;
  purpose: string;
  condition: string;
  detail: string;
  checked_slot_ms: number;
  sample: { as_of_ms: number; price: string } | null;
};
export type NativeTodayState = {
  active_scope: string;
  ready: boolean;
  personal: number | null;
  watch_open: boolean;
  watch_today_source: WatchSource | null;
  today: {
    open: boolean;
    loading: boolean;
    message: string | null;
    notices: [id: number, feedback: string | null, sources: number[]][] | null;
    controls: string[];
  };
};

export function start_watch_today_native_for_tests(t: TestContext, core: Core, frames: string) {
  const output = resolve(frames);
  mkdirSync(output, { recursive: true });
  const state_dir = join(dirname(core.db), "desktop-state");
  const cwd = resolve("desktop");
  const launch = (folder: string) => {
    const child = spawn(join(cwd, "target/debug/examples/window"), ["--watch", "--gpu", join(output, folder), "--stdin"], {
      cwd, signal: t.signal, stdio: ["pipe", "pipe", "inherit"],
      env: { PATH: process.env.PATH, API_PORT: String(core.port), API_AUTH_TOKEN: core.token,
        HRAFN_DESKTOP_BACKGROUND: "1", HRAFN_DESKTOP_STATE_DIR: state_dir, HOME: dirname(core.db) },
    });
    const closed = new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code, signal) => resolve([code, signal]));
    });
    void closed.catch(() => {});
    child.stdin.on("error", error => t.diagnostic(`Native replay stdin: ${error.message}`));
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    return { child, closed, lines };
  };
  let window = launch("before-restart");
  t.after(() => { window.child.kill(); });
  async function inspect(...commands: string[]): Promise<NativeTodayState> {
    window.child.stdin.write([...commands, "inspect-chart", ""].join("\n"));
    for (;;) {
      const { done, value } = await window.lines.next();
      if (done) assert.fail(`Native window closed before ${commands.join(" / ")} (${JSON.stringify(await window.closed)})`);
      if (value.startsWith("CHART ")) return JSON.parse(value.slice(6)) as NativeTodayState;
    }
  }
  async function until(predicate: (state: NativeTodayState) => boolean, label: string): Promise<NativeTodayState> {
    const deadline = performance.now() + 12_000;
    let state: NativeTodayState;
    do {
      state = await inspect();
      if (predicate(state)) return state;
      await delay(100, undefined, { signal: t.signal });
    } while (performance.now() < deadline);
    assert.fail(`${label}: ${JSON.stringify(state)}`);
  }
  async function open_today() {
    let state = await until(s => s.ready && s.personal !== null, "Core session discovery");
    if (state.active_scope !== "general") {
      await inspect("button,personal-session");
      state = await until(s => s.active_scope === "general" && s.ready, "Personal session");
    }
    if (state.today.open) await inspect("button,today-close");
    await inspect("button,personal-today");
    return until(s => s.today.open && !s.today.loading && s.today.notices !== null, "Today read from Core");
  }
  async function show_controls(...ids: string[]) {
    let state = await inspect();
    for (let attempt = 0; attempt < 12 && !ids.every(id => state.today.controls.includes(id)); attempt++) {
      state = await inspect("scroll,520,280,-44");
    }
    assert.ok(ids.every(id => state.today.controls.includes(id)), `${ids.join(", ")} in ${JSON.stringify(state.today)}`);
  }
  async function stop() {
    window.child.stdin.end();
    assert.deepEqual(await window.closed, [0, null]);
  }
  async function restart(folder = "after-restart") {
    await stop();
    window = launch(folder);
  }
  return { inspect, until, open_today, show_controls, restart, stop, get pid() { return window.child.pid; } };
}

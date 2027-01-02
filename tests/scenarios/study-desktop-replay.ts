import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import type { TestContext } from "node:test";
import { wait_for_for_tests } from "./core-fixture.js";

type Frame = {
  active_scope: string;
  ready: boolean;
  history: boolean;
  dialogue_target?: string;
  chart?: { history_mark?: object; as_of_ms: number; bars: number };
  study_controls: string[];
  personal_study?: { study?: { revision: number; status: string }; writing: boolean };
  study_link_notice?: string;
};

type Receipt = { method: string; path: string; status: number; body?: object; study?: object;
  candles?: { status: string; reason?: string; count?: number } };

export async function start_study_desktop_replay(t: TestContext, output: string, core: { port: number; token: string },
  session: string, other: string, task: string, binding: { personal_ref: string; source_ref: string }) {
  const path = `/v1/sessions/${session}/studies/${task}`;
  const query = new URLSearchParams(binding);
  const receipts: Receipt[] = [];
  const errors: unknown[] = [];
  let restarting = false;
  async function during_restart(restart: () => Promise<unknown>) {
    restarting = true;
    try { await restart(); } finally { restarting = false; }
  }
  let hold_next = false;
  let release_read: (() => void) | undefined;
  const proxy = createServer(async (req, res) => {
    try {
      const url = req.url!;
      const options = { method: req.method!, headers: req.headers as Record<string, string> };
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const body = chunks.length ? Buffer.concat(chunks).toString() : undefined;
      const response = await fetch(`http://127.0.0.1:${core.port}${url}`, {
        ...options, ...(body !== undefined && { body }), signal: AbortSignal.timeout(8000),
      });
      const data = await response.text();
      if (url === path || url.startsWith(path + "?")) {
        assert.equal(url, req.method === "GET" ? `${path}?${query}` : path);
        const parsed = body ? JSON.parse(body) : undefined;
        if (parsed) assert.deepEqual(parsed.personal, binding);
        const study = JSON.parse(data).study;
        receipts.push({ method: req.method!, path: url, status: response.status, body: parsed,
          study: study && { revision: study.revision, status: study.status, start_ms: study.start_ms, end_ms: study.end_ms } });
        if (req.method === "GET" && response.ok && hold_next) {
          hold_next = false;
          await new Promise<void>(resolve => { release_read = resolve; });
        }
      } else if (url.startsWith("/v1/market/candles?")) {
        const { status, reason, candles } = JSON.parse(data);
        receipts.push({ method: req.method!, path: url, status: response.status, candles: { status, reason, count: candles?.length } });
      }
      res.writeHead(response.status, { "Content-Type": "application/json" }).end(data);
    } catch (error) {
      const cause = error instanceof TypeError && error.cause;
      const code = cause && typeof cause === "object" && "code" in cause ? cause.code : undefined;
      if (restarting && req.method === "GET" && (code === "ECONNREFUSED" || code === "ECONNRESET" || code === "UND_ERR_SOCKET")) {
        receipts.push({ method: "GET", path: req.url!, status: 502 });
      } else errors.push(error);
      res.writeHead(502).end();
    }
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  const address = proxy.address();
  assert.ok(address && typeof address !== "string");
  const desktop = resolve(import.meta.dirname, "../../desktop");
  await mkdir(dirname(output), { recursive: true });
  const root = await mkdtemp(output);
  const state = join(root, "state");
  let child: ReturnType<typeof spawn> | undefined;
  t.after(async () => {
    release_read?.();
    child?.kill();
    proxy.closeAllConnections();
    await new Promise<void>(resolve => proxy.close(() => resolve()));
    await writeFile(join(root, "requests.json"), JSON.stringify(receipts, null, 2));
    await rm(state, { recursive: true, force: true });
    assert.deepEqual(errors, []);
  });
  const window = spawn(join(desktop, "target/debug/examples/window"), ["--watch", "--gpu", join(root, "frames"), "--stdin"], {
    cwd: desktop, stdio: ["pipe", "pipe", "inherit"], env: { ...process.env, API_AUTH_TOKEN: core.token,
      API_PORT: String(address.port), HRAFN_DESKTOP_SESSIONS: `${session},${other}`,
      HRAFN_DESKTOP_BACKGROUND: "1", HRAFN_DESKTOP_STATE_DIR: state },
  });
  child = window;
  const exited = once(window, "exit");
  const lines = createInterface({ input: window.stdout })[Symbol.asyncIterator]();
  t.diagnostic(`Metal client ${window.pid} snapshots and Core HTTP trace at ${root}`);
  const frames: object[] = [];
  async function inspect(...commands: string[]): Promise<Frame> {
    window.stdin.write([...commands, "inspect-chart", ""].join("\n"));
    for (;;) {
      const { done, value } = await lines.next();
      assert.ok(!done, `Metal window closed during ${commands.join(" ")}`);
      if (value.startsWith("CHART ")) return JSON.parse(value.slice(6)) as Frame;
    }
  }
  async function until(predicate: (frame: Frame) => boolean, ...commands: string[]) {
    const deadline = Date.now() + 15000;
    let frame = await inspect(...commands);
    while (!predicate(frame)) {
      assert.ok(Date.now() < deadline, `${predicate} ${JSON.stringify(frame)}`);
      frame = await inspect("wait,120");
    }
    if (commands.length) frames.push({ commands, scope: frame.active_scope, controls: frame.study_controls,
      study: frame.personal_study, history_mark: frame.chart?.history_mark, notice: frame.study_link_notice });
    return frame;
  }
  async function hold_read() {
    assert.ok(!release_read && !hold_next);
    hold_next = true;
    await wait_for_for_tests(() => !!release_read);
    return () => {
      release_read!();
      release_read = undefined;
    };
  }
  async function finish() {
    window.stdin.end();
    const result = await Promise.race([exited, delay(5000, "timeout", { ref: false })]);
    assert.deepEqual(result, [0, null]);
    await writeFile(join(root, "frames.json"), JSON.stringify(frames, null, 2));
  }
  const writes = () => receipts.filter(request => request.method === "POST");
  return { inspect, until, hold_read, finish, writes, during_restart };
}

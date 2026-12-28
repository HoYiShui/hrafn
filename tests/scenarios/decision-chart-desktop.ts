import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { z } from "zod";
import { candles_result } from "../../src/contracts/market.js";
import type { create_core_fixture_for_tests } from "./core-fixture.js";

const window_state = z.object({
  active_scope: z.string(), ready: z.boolean(), personal: z.int().nullable(),
  decision_controls: z.array(z.string()),
  decision_chart: z.object({ masked: z.boolean(), source: z.string(), decision: z.string(), version: z.string(), execution: z.string().nullable() }).nullable(),
  chart: z.object({ instrument: z.string(), interval_ms: z.int(), as_of_ms: z.int(), last_ms: z.int(), first_ms: z.int(),
    forming: z.null(), visible: z.tuple([z.int(), z.int()]), annotations: z.array(z.unknown()), fills: z.array(z.unknown()), bars: z.int() }).nullable(),
});

export async function replay_decision_chart_for_tests(app: Awaited<ReturnType<typeof create_core_fixture_for_tests>>, directory: string, expected: {
  session: string; chart_at: number; approval_ms: number; link: string; original: string; annotations: unknown[];
  chart_viewport: { visible_from_ms: number; visible_to_ms: number }; fill: string; last_before: number | undefined;
}) {
  const desktop = resolve(import.meta.dirname, "../../desktop");
  const target = resolve(process.env.CARGO_TARGET_DIR ?? join(desktop, "target"));
  const out = resolve(directory);
  await mkdir(out, { recursive: true });
  const home = await mkdtemp(join(target, "decision-chart-home-"));
  const frames = join(out, "frames");
  const token = randomUUID();
  let phase = "personal";
  type Read = {
    phase: string; path: string; status: number | "pending";
    market_status?: string; reason?: string; bars?: { count: number; first: number; last: number };
  };
  const reads: Read[] = [];
  const writes: string[] = [];
  const server = createServer(async (req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) return res.writeHead(401).end();
    if (req.method !== "GET") {
      writes.push(req.method ?? "unknown");
      return res.writeHead(405).end();
    }
    const path = req.url!;
    const candles = path.startsWith("/v1/market/candles");
    const read: Read = { phase, path, status: "pending" };
    if (candles || path.includes("/review?")) reads.push(read);
    try {
      const response = await app.api(path, { order_cards: req.headers["hrafn-order-cards"] === "1" });
      const body: unknown = await response.json();
      read.status = response.status;
      if (candles) {
        const market = candles_result.safeParse(body).data;
        read.market_status = market?.status ?? "invalid";
        if (market?.status === "unavailable") read.reason = market.reason;
        else if (market?.candles.length) {
          read.bars = { count: market.candles.length, first: market.candles[0]!.open_time_ms, last: market.candles.at(-1)!.close_time_ms };
        }
      }
      return res.writeHead(response.status, { "content-type": "application/json" }).end(JSON.stringify(body));
    } catch {
      read.status = 502;
      return res.writeHead(502).end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const child = spawn(join(target, "debug/examples/window"), ["--watch", "--gpu", frames, "--stdin"], {
    cwd: desktop, stdio: ["pipe", "pipe", "inherit"],
    env: { HOME: home, PATH: process.env.PATH, API_PORT: String(address.port), API_AUTH_TOKEN: token,
      HRAFN_DESKTOP_BACKGROUND: "1", HRAFN_DESKTOP_STATE_DIR: home },
  });
  const ended = once(child, "close");
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  child.stdin.on("error", () => {});
  const timeout = setTimeout(() => child.kill(), 35_000);
  async function inspect(...commands: string[]) {
    child.stdin.write([...commands, "inspect-chart", ""].join("\n"));
    for (;;) {
      const { done, value } = await lines.next();
      assert.ok(!done, "native decision chart window exited");
      if (value.startsWith("CHART ")) {
        const state = JSON.parse(value.slice(6));
        if (!state.decision_chart) state.chart = null;
        const result = window_state.safeParse(state);
        assert.ok(result.success, JSON.stringify(result.error?.issues));
        return result.data;
      }
    }
  }
  async function until(predicate: (state: z.infer<typeof window_state>) => boolean) {
    for (let i = 0; i < 36; i++) {
      const state = await inspect("wait,250");
      if (predicate(state)) return state;
    }
    const state = await inspect(`shot,timeout-${phase}`);
    const evidence = { phase, reads, writes, state };
    await writeFile(join(out, `timeout-${phase}.json`), JSON.stringify(evidence, null, 2));
    assert.fail(`expected decision chart did not paint during ${phase}, statuses ${reads.map(r => r.status).join(",")}`);
  }
  try {
    await until(state => state.ready && state.personal !== null);
    const { stdout } = await promisify(execFile)("alma", ["cu", "get_app_state", String(child.pid)], { timeout: 7000 });
    const computer_use = stdout.match(/^(?:window:|screenshot:|snapshot:).*$/gm) ?? [];
    await writeFile(join(out, "computer-use.txt"), computer_use.join("\n") + "\n");
    await inspect("button,personal-session");
    await until(state => state.active_scope === "general" && state.decision_controls.includes("personal-review-link"));
    await inspect("shot,01-personal");
    phase = "blind";
    await inspect("button,personal-review-link");
    await until(state => state.decision_chart?.masked === true && state.chart !== null);
    const before = await inspect("no-button,review-back", "shot,02-blind");
    assert.equal(before.decision_chart?.source, expected.original);
    assert.match(before.decision_chart?.version ?? "", /系统 v1.*synthetic shorts/s);
    assert.match(before.decision_chart?.decision ?? "", /BTC sell 0\.02/);
    assert.equal(before.decision_chart?.execution, null);
    assert.deepEqual(before.chart?.annotations, expected.annotations);
    assert.equal(before.chart?.instrument, "BTC");
    assert.equal(before.chart?.interval_ms, 900_000);
    assert.equal(before.chart?.as_of_ms, expected.chart_at);
    assert.equal((before.chart?.last_ms ?? 0) + 900_000, expected.last_before);
    const padding = Math.max(0, expected.chart_viewport.visible_to_ms - expected.chart_at);
    assert.deepEqual(before.chart?.visible, [expected.chart_viewport.visible_from_ms - padding, expected.chart_viewport.visible_to_ms - padding]);
    assert.deepEqual(before.chart?.fills, []);
    const approval_url = `/v1/sessions/${expected.session}/review?as_of_ms=${expected.approval_ms}`;
    assert.ok(reads.some(r => r.phase === "blind" && r.path === expected.link && r.status === 200));
    assert.ok(reads.some(r => r.phase === "blind" && r.path === approval_url && r.status === 200));
    const blind_market = reads.filter(r => r.phase === "blind" && r.path.includes("interval=15m"));
    assert.equal(blind_market.length, 1);
    assert.equal(blind_market[0]?.bars?.last, expected.chart_at);
    phase = "reveal";
    await inspect("button,review-reveal");
    await until(state => state.decision_chart?.masked === false && state.chart !== null);
    const after = await inspect("no-button,review-reveal", "shot,03-revealed");
    assert.ok(after.decision_chart?.execution?.includes(expected.fill));
    assert.deepEqual(after.chart?.annotations, before.chart?.annotations);
    assert.ok(after.chart!.last_ms > before.chart!.last_ms);
    assert.ok(after.chart!.bars > before.chart!.bars);
    assert.ok(reads.some(r => r.phase === "reveal" && r.path.includes("interval=15m") && r.bars?.first === expected.chart_at));
    await inspect("button,review-exit");
    await until(state => state.decision_controls.includes("personal-review-link"));
    const returned = await inspect("shot,04-returned");
    assert.equal(returned.decision_chart, null);
    phase = "reopen";
    await inspect("button,personal-review-link");
    await until(state => state.decision_chart?.masked === true && state.chart !== null);
    const reopened = await inspect("no-button,review-back", "shot,05-reopened");
    assert.deepEqual(reopened.decision_chart, before.decision_chart);
    assert.deepEqual(reopened.chart?.annotations, before.chart?.annotations);
    assert.deepEqual(reopened.chart?.visible, before.chart?.visible);
    assert.equal(reopened.chart?.as_of_ms, expected.chart_at);
    assert.equal(reopened.chart?.last_ms, before.chart?.last_ms);
    assert.equal(reopened.chart?.bars, before.chart?.bars);
    assert.deepEqual(reopened.chart?.fills, []);
    const second_market = reads.filter(r => r.phase === phase && r.path.includes("interval=15m"));
    assert.equal(second_market.length, 1);
    assert.equal(second_market[0]?.bars?.last, expected.chart_at);
    assert.ok(reads.some(r => r.phase === phase && r.path === approval_url && r.status === 200));
    await inspect("button,review-exit");
    await until(state => state.decision_controls.includes("personal-review-link"));
    assert.deepEqual(writes, []);
    assert.notDeepEqual(await readFile(join(frames, "02-blind.png")), await readFile(join(frames, "03-revealed.png")));
    await writeFile(join(out, "review-evidence.json"), JSON.stringify({ computer_use, reads, before, after, reopened, writes }, null, 2));
    child.stdin.end();
    assert.deepEqual(await ended, [0, null]);
  } finally {
    clearTimeout(timeout);
    if (child.exitCode === null && child.signalCode === null) {
      child.kill();
      await ended;
    }
    server.closeAllConnections();
    server.close();
    await rm(home, { recursive: true, force: true });
  }
}

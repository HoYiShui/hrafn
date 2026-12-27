import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, resolve } from "node:path";
import { createInterface } from "node:readline";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { inflateSync } from "node:zlib";
import { z } from "zod";
import { candles_result, market_candle } from "../../src/contracts/market.js";
import type { create_core_fixture_for_tests } from "./core-fixture.js";

const range = z.tuple([z.number(), z.number()]);
const close_chart = z.object({ instrument: z.string(), interval_ms: z.number(), as_of_ms: z.number(), last_closed_ms: z.number(),
  editable: z.boolean(), forming: z.boolean(), located_ms: z.number(), linked_notice: z.string().nullable(),
  axes: z.object({ time: range, x: range, y: range }),
  cursor: z.object({ time_ms: z.number(), candle_ms: z.number().nullable(),
    ohlc: z.tuple([z.number(), z.number(), z.number(), z.number()]).nullable() }).nullable() });
const frame = z.object({ index: z.number(), ready: z.boolean(), watch_open: z.boolean(), watch_controls: z.array(z.string()),
  watch_control_notice: z.tuple([z.string(), z.boolean()]).nullable(), history: z.boolean(), window_scale: z.number(),
  watch_close_charts: z.object({ active: close_chart, companion: close_chart }).optional(),
  chart: z.object({ instrument: z.string(), interval_ms: z.number(), history_mark: z.unknown() }).nullable(), dialogue_target: z.string().nullable() });
const command = z.object({ kind: z.enum(["pause_watch", "resume_watch"]), args: z.object({
  kind: z.literal("observation"), watch_ref: z.uuid(), expected_revision: z.int(), reason: z.string(),
}) });

export async function assert_watch_close_frame_for_tests(directory: string, name: string, state: z.infer<typeof frame>) {
  const png = await readFile(resolve(directory, "frames", `${name}.png`));
  assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  const width = png.readUInt32BE(16), height = png.readUInt32BE(20);
  assert.deepEqual([...png.subarray(24, 29)], [8, 6, 0, 0, 0], "Metal RGBA8 frame");
  const chunks: Buffer[] = [];
  for (let offset = 8; offset < png.length;) {
    const size = png.readUInt32BE(offset);
    if (png.toString("ascii", offset + 4, offset + 8) === "IDAT") chunks.push(png.subarray(offset + 8, offset + 8 + size));
    offset += size + 12;
  }
  const rgba = inflateSync(Buffer.concat(chunks));
  const stride = width * 4 + 1;
  assert.equal(rgba.length, height * stride);
  // The native screenshot encoder uses PNG Sub filtering.
  for (let y = 0; y < height; y++) {
    const start = y * stride;
    assert.equal(rgba[start], 1);
    for (let i = 5; i < stride; i++) rgba[start + i] = rgba[start + i]! + rgba[start + i - 4]!;
  }
  assert.ok(state.watch_close_charts);
  const scale = state.window_scale;
  const intensity = (x: number, y: number) => {
    const index = y * stride + 1 + x * 4;
    return (rgba[index]! + rgba[index + 1]! + rgba[index + 2]!) / 3;
  };
  for (const { axes, located_ms, interval_ms } of Object.values(state.watch_close_charts)) {
    const [x0, x1] = axes.x;
    const [t0, t1] = axes.time;
    const x = Math.round(scale * (x0 + (x1 - x0) * (located_ms - t0) / (t1 - t0)));
    const top = Math.ceil(Math.min(...axes.y) * scale) + 4;
    const bottom = Math.floor(Math.max(...axes.y) * scale) - 4;
    assert.ok(x > 6 && x < width - 6 && top >= 0 && bottom < height && bottom - top > 80);
    const dashed = [-2, -1, 0, 1, 2].some(dx => {
      let contrasting = 0;
      for (let y = top; y < bottom; y++) {
        const center = intensity(x + dx, y);
        if (Math.abs(center - intensity(x - 4, y)) > 24 && Math.abs(center - intensity(x + 4, y)) > 24) contrasting++;
      }
      const fraction = contrasting / (bottom - top);
      return fraction > 0.32 && fraction < 0.68;
    });
    assert.ok(dashed, `Metal frame must contain the dashed close marker for ${interval_ms} ms at (${x}, ${top}–${bottom})`);
  }
}

export async function start_watch_control_replay_for_tests(t: TestContext,
  core: Awaited<ReturnType<typeof create_core_fixture_for_tests>>, sessions: string[], directory: string, close_cutoff?: number) {
  const output = resolve(directory);
  await mkdir(dirname(output), { recursive: true });
  await mkdir(output);
  const target = `/v1/sessions/${sessions[0]}`;
  const requests: { path: string; request_id: string; body: z.infer<typeof command>; receipt: unknown }[] = [];
  const candle_reads: { path: string; status: string; last?: z.infer<typeof market_candle> }[] = [];
  let candle_failure: "missing" | "failed" | undefined;
  let held_response: ReturnType<typeof Promise.withResolvers<void>> | undefined;
  let revoked = false;
  let server_error: unknown;
  const server = createServer(async (req, res) => {
    try {
      assert.equal(req.headers.authorization, `Bearer ${core.token}`);
      const path = req.url!;
      if (revoked && path.startsWith(target)) { res.writeHead(403).end(); return; }
      if (req.method === "POST") {
        assert.equal(path, target);
        let text = "";
        for await (const chunk of req) text += String(chunk);
        const body = command.parse(JSON.parse(text));
        const request_id = z.uuid().parse(req.headers["idempotency-key"]);
        const response = await core.api(path, { method: "POST", body, id: request_id });
        const receipt: unknown = await response.json();
        requests.push({ path, request_id, body, receipt });
        await held_response?.promise;
        res.writeHead(response.status, { "Content-Type": "application/json" }).end(JSON.stringify(receipt));
        return;
      }
      assert.equal(req.method, "GET");
      const url = new URL(path, "http://127.0.0.1");
      const is_close_read = close_cutoff !== undefined && url.pathname === "/v1/market/candles"
        && url.searchParams.get("as_of_ms") === String(close_cutoff);
      const failure = url.searchParams.get("interval") === "15m" ? candle_failure : undefined;
      if (is_close_read && failure === "failed") {
        candle_reads.push({ path, status: "failed" });
        res.writeHead(503).end();
        return;
      }
      const response = await core.api(path);
      if (is_close_read) {
        assert.equal(response.status, 200);
        let page = candles_result.parse(await response.json());
        assert.equal(page.status, "current");
        if (failure === "missing") {
          const candles = page.candles.slice(0, -1);
          const source_time_ms = candles.at(-1)?.close_time_ms ?? null;
          page = candles_result.parse({ ...page, status: source_time_ms === null ? "missing" : "stale",
            candles, source_time_ms, missing_count: page.missing_count + 1 });
        }
        assert.ok(page.status !== "unavailable");
        const last = page.candles.at(-1);
        candle_reads.push({ path, status: page.status, ...(last && { last }) });
        res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(page));
        return;
      }
      res.writeHead(response.status, { "Content-Type": "application/json" }).end(await response.text());
    } catch (error) {
      server_error = error;
      res.writeHead(500).end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const child = spawn(resolve("desktop/target/debug/examples/window"), ["--watch", "--gpu", resolve(output, "frames"), "--stdin"], {
    env: { API_AUTH_TOKEN: core.token, API_PORT: String(address.port), HRAFN_DESKTOP_SESSIONS: sessions.join(","),
      HRAFN_DESKTOP_BACKGROUND: "1", HRAFN_DESKTOP_STATE_DIR: resolve(output, "state"), HOME: dirname(core.db), PATH: process.env.PATH },
    stdio: ["pipe", "pipe", "inherit"],
  });
  console.log(`Native Watch replay PID ${child.pid}`);
  const exit = once(child, "exit");
  const rows = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const transitions: { commands: string[]; state: z.infer<typeof frame> }[] = [];
  t.after(async () => {
    held_response?.resolve();
    child.kill();
    server.close();
    server.closeAllConnections();
    await writeFile(resolve(output, "requests.json"), JSON.stringify(requests, null, 2));
    await writeFile(resolve(output, "transitions.json"), JSON.stringify(transitions, null, 2));
    if (close_cutoff !== undefined) await writeFile(resolve(output, "candle-reads.json"), JSON.stringify(candle_reads, null, 2));
  });
  child.stdin.on("error", () => {});
  async function inspect(...commands: string[]) {
    child.stdin.write([...commands, "inspect-chart", ""].join("\n"));
    for (;;) {
      const { done, value } = await rows.next();
      assert.ifError(server_error);
      assert.ok(!done, `Window closed during ${commands.join(" ")}`);
      if (value.startsWith("CHART ")) {
        const state = frame.parse(JSON.parse(value.slice(6)));
        if (commands.length) transitions.push({ commands, state });
        return state;
      }
    }
  }
  async function until(accept: (state: z.infer<typeof frame>) => boolean, label: string) {
    const deadline = performance.now() + 12_000;
    for (;;) {
      const state = await inspect();
      if (accept(state)) return state;
      assert.ok(performance.now() < deadline, `${label}: ${JSON.stringify(state)}`);
      await delay(120);
    }
  }
  return { requests, candle_reads, inspect, until, set_candle_failure(failure?: typeof candle_failure) { candle_failure = failure; },
    async probe_computer_use() {
      assert.ok(child.pid);
      const run = promisify(execFile);
      const { stdout } = await run("alma", ["cu", "get_app_state", String(child.pid)], { timeout: 8000 });
      const result = stdout.split("\n").slice(0, 5).join("\n");
      await writeFile(resolve(output, "computer-use.txt"), `${result}\n`);
      return result;
    }, hold_response() {
    const gate = Promise.withResolvers<void>();
    held_response = gate;
    return () => { held_response = undefined; gate.resolve(); };
  }, revoke() { revoked = true; }, async finish() { child.stdin.end(); assert.deepEqual(await exit, [0, null]); } };
}

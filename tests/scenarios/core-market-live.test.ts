import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout } from "node:timers/promises";
import { WebSocketServer, type WebSocket as ExchangeSocket } from "ws";
import type { LiveCandle } from "../../src/adapters/exchanges/hyperliquid/public-live.js";
import { parse_role_config } from "../../src/bootstrap/config.js";
import { start_core } from "../../src/bootstrap/core.js";
import { candle_interval_ms, candles_result } from "../../src/contracts/market.js";
import { reserve_port_for_tests } from "./core-fixture.js";

const cutoff = Date.UTC(2025, 5, 1);
const price = "9007199254740993.12345678901234567890";
const volume = "0.12345678901234567890";
const path = (interval: string) => `/v1/market/live?instrument=BTC&interval=${interval}`;
type Interval = keyof typeof candle_interval_ms;

function native_bar(interval: Interval, time: number) {
  const duration = candle_interval_ms[interval];
  const open = time - time % duration;
  return { s: "BTC", i: interval, t: open, T: open + duration - 1, o: price, h: price, l: price, c: price, v: volume };
}

const real_now = performance.now.bind(performance);
async function wait_for_market_for_tests<T>(check: () => Promise<T | undefined> | T | undefined): Promise<T> {
  const deadline = real_now() + 5000;
  do {
    const value = await check();
    if (value !== undefined) return value;
    await setTimeout(15);
  } while (real_now() < deadline);
  throw new Error("Timed out waiting for the market fixture");
}

async function start_core_for_tests(t: TestContext, enabled: boolean) {
  const port = await reserve_port_for_tests();
  const dir = mkdtempSync(join(tmpdir(), "hrafn-live-http-"));
  const token = randomUUID();
  const config_token = randomUUID();
  const config = parse_role_config("core", { HRAFN_DB_PATH: join(dir, "isolated.sqlite"), HRAFN_CONFIG_DIR: join(dir, "config"),
    API_AUTH_TOKEN: token, CONFIG_AUTH_TOKEN: config_token, API_PORT: String(port), ...(enabled && { HRAFN_MARKET: "hyperliquid" }) });
  assert.ok(config.kind === "ok" && config.value.kind === "core");
  const umask = process.umask();
  const core = start_core(config.value, { accounts: [] });
  void core.catch(() => {});
  t.after(async () => {
    process.emit("disconnect");
    try { await core; }
    finally {
      process.umask(umask);
      rmSync(dir, { recursive: true, force: true });
    }
  });
  const local_fetch = globalThis.fetch;
  const request = (target: string, auth: string | null = token, method = "GET") =>
    local_fetch(`http://127.0.0.1:${port}${target}`, { method, headers: auth ? { Authorization: `Bearer ${auth}` } : {},
      signal: AbortSignal.timeout(3500) });
  await wait_for_market_for_tests(async () => {
    const ready = await request("/v1/health").catch(() => undefined);
    if (!ready) return;
    assert.equal(ready.status, 200);
    await ready.text();
    return ready;
  });
  return { request, config_token };
}

async function start_exchange_for_tests(t: TestContext) {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const { port } = address;
  const sockets: { ws: ExchangeSocket; requests: unknown[] }[] = [];
  server.on("connection", ws => {
    const requests: unknown[] = [];
    sockets.push({ ws, requests });
    ws.on("message", raw => { requests.push(JSON.parse(raw.toString())); });
  });
  const NativeWebSocket = globalThis.WebSocket;
  const clients: WebSocket[] = [];
  globalThis.WebSocket = class extends NativeWebSocket {
    constructor(url: string | URL) {
      assert.equal(url, "wss://api.hyperliquid.xyz/ws");
      super(`ws://127.0.0.1:${port}`);
      clients.push(this);
    }
  };
  t.after(async () => {
    globalThis.WebSocket = NativeWebSocket;
    for (const ws of server.clients) ws.terminate();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  return { sockets, clients };
}

function subscription(method: "subscribe" | "unsubscribe", interval: Interval) {
  return { method, subscription: { type: "candle", coin: "BTC", interval } };
}

function send_candle(ws: ExchangeSocket, bar: ReturnType<typeof native_bar>) {
  ws.send(JSON.stringify({ channel: "candle", data: bar }));
}

test("Core authorizes live BTC reads before connecting and disables the public feed with HRAFN_MARKET off", { timeout: 10_000 }, async t => {
  const exchange = await start_exchange_for_tests(t);
  const { request, config_token } = await start_core_for_tests(t, false);
  for (const auth of [null, "invalid", config_token]) {
    const response = await request(path("1h"), auth);
    assert.equal(response.status, 401);
    await response.text();
  }
  const post = await request(path("1h"), undefined, "POST");
  assert.equal(post.status, 404);
  await post.text();
  for (const invalid of ["instrument=ETH&interval=1h", "instrument=BTC&interval=5m", "instrument=BTC&instrument=BTC",
    "instrument=BTC&interval=1h&extra=1", "instrument=BTC&interval=1h&interval=4h", "instrument=BTC"]) {
    const response = await request(`/v1/market/live?${invalid}`);
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { schema_version: 1, error: { code: "INVALID_QUERY" } });
  }
  t.mock.method(Date, "now", () => cutoff);
  const response = await request(path("1h"));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { kind: "live_candle", instrument: "BTC", interval: "1h", status: "disabled",
    observed_at_ms: cutoff, candle: null });
  assert.equal(exchange.clients.length, 0);
});

test("Core multiplexes live candles, expires observations, and resubscribes after a public transport loss", { timeout: 15_000 }, async t => {
  const exchange = await start_exchange_for_tests(t);
  const { request } = await start_core_for_tests(t, true);
  let now = cutoff + 1;
  let elapsed = real_now();
  t.mock.method(Date, "now", () => now);
  t.mock.method(performance, "now", () => elapsed);
  const read = async (interval: Interval) => {
    const response = await request(path(interval));
    assert.equal(response.status, 200);
    return await response.json() as LiveCandle;
  };
  const intervals = ["15m", "1h", "4h", "1d"] as const;
  const unauthorized = await request(path("1h"), null);
  assert.equal(unauthorized.status, 401);
  await unauthorized.text();
  assert.equal(exchange.clients.length, 0);
  for (const interval of intervals) assert.equal((await read(interval)).status, "connecting");
  assert.equal((await read("1h")).status, "connecting");
  const first = await wait_for_market_for_tests(() => exchange.sockets[0]?.requests.length === intervals.length ? exchange.sockets[0] : undefined);
  assert.deepEqual(first.requests, intervals.map(interval => subscription("subscribe", interval)));
  assert.equal(exchange.clients.length, 1);
  elapsed += 16_000;
  for (const interval of intervals) assert.equal((await read(interval)).status, "unavailable");
  for (const interval of intervals) send_candle(first.ws, native_bar(interval, now));

  const bar = native_bar("1h", now);
  const first_value = await wait_for_market_for_tests(async () => {
    const value = await read("1h");
    return value.status === "live" ? value : undefined;
  });
  assert.deepEqual(first_value, { kind: "live_candle", instrument: "BTC", interval: "1h", status: "live", observed_at_ms: now,
    candle: { open_time_ms: bar.t, close_time_ms: bar.T + 1, open: price, high: price, low: price, close: price, volume } });
  for (const interval of intervals) assert.equal((await read(interval)).status, "live");

  first.ws.send(JSON.stringify({ channel: "candle", data: { ...bar, o: 13, v: "19" } }));
  send_candle(first.ws, { ...bar, T: bar.T + 1, v: "21" });
  send_candle(first.ws, native_bar("1h", now - candle_interval_ms["1h"]));
  send_candle(first.ws, { ...native_bar("4h", now), v: "3" });
  await wait_for_market_for_tests(async () => (await read("4h")).candle?.volume === "3" ? true : undefined);
  elapsed += 16_000;
  const age_stale = await read("1h");
  assert.deepEqual(age_stale, { ...first_value, status: "stale" });
  now++;
  send_candle(first.ws, { ...bar, v: "2.5" });
  await wait_for_market_for_tests(async () => {
    const value = await read("1h");
    return value.status === "live" && value.candle?.volume === "2.5" ? value : undefined;
  });

  now = bar.T + 1;
  assert.equal((await read("1h")).status, "stale");
  send_candle(first.ws, native_bar("1h", now));
  await wait_for_market_for_tests(async () => {
    const value = await read("1h");
    return value.status === "live" && value.candle?.open_time_ms === now ? value : undefined;
  });
  const first_client = exchange.clients[0];
  assert.ok(first_client);
  const first_closed = once(first_client, "close", { signal: AbortSignal.timeout(3000) });
  first.ws.terminate();
  await first_closed;
  assert.equal((await read("1h")).status, "stale");
  elapsed += 3_000;
  const second = await wait_for_market_for_tests(() => exchange.sockets[1]?.requests.length === intervals.length ? exchange.sockets[1] : undefined);
  assert.deepEqual(second.requests, intervals.map(interval => subscription("subscribe", interval)));
  assert.equal((await read("1h")).status, "stale");
  send_candle(second.ws, native_bar("1h", now));
  await wait_for_market_for_tests(async () => (await read("1h")).status === "live" ? true : undefined);
  for (const interval of intervals) await read(interval);

  elapsed += 22_000;
  await read("1h");
  await wait_for_market_for_tests(() => second.requests.some(value => JSON.stringify(value) === '{"method":"ping"}') ? true : undefined);
  second.ws.send('{"channel":"pong"}');
  elapsed += 9_000;
  await read("1h");
  await wait_for_market_for_tests(() => second.requests.length === 8 ? true : undefined);
  assert.deepEqual(second.requests.slice(5), (["15m", "4h", "1d"] as const).map(interval => subscription("unsubscribe", interval)));
  assert.equal(exchange.clients.length, 2);
  elapsed += 31_000;
  await wait_for_market_for_tests(() => exchange.sockets[1]?.ws.readyState === 3 ? true : undefined);
  assert.equal(exchange.clients.length, 2);
});

test("Core reuses complete fixed history pages and bypasses cache for current and incomplete reads", { timeout: 10_000 }, async t => {
  const { request } = await start_core_for_tests(t, true);
  t.mock.method(Date, "now", () => cutoff + 3 * candle_interval_ms["1h"] + 1);
  let complete = true;
  const fetch = t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(url, "https://api.hyperliquid.xyz/info");
    const { req } = JSON.parse(String(init.body));
    return Response.json(complete ? [native_bar("1h", req.endTime)] : []);
  });
  const history = "/v1/market/candles?instrument=BTC&interval=1h&limit=1";
  const read = async (query: string) => candles_result.parse(await (await request(query)).json());
  const fixed = `${history}&as_of_ms=${cutoff}`;
  const [first, second] = await Promise.all([read(fixed), read(fixed)]);
  assert.equal(first.status, "current");
  assert.deepEqual(first, second);
  assert.deepEqual(first, await read(fixed));
  assert.equal(fetch.mock.callCount(), 1);

  const partial = `${history}&as_of_ms=${cutoff - candle_interval_ms["1h"]}`;
  complete = false;
  assert.equal((await read(partial)).status, "missing");
  complete = true;
  assert.equal((await read(partial)).status, "current");
  await read(history);
  await read(history);
  assert.equal(fetch.mock.callCount(), 5);
});

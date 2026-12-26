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
import { candle_interval, candle_interval_ms, candles_result, market_instrument } from "../../src/contracts/market.js";
import { reserve_port_for_tests } from "./core-fixture.js";

const cutoff = Date.UTC(2025, 5, 1);
const prices = { BTC: "9007199254740993.12345678901234567890", ETH: "3884.825100", SOL: "0.00000012345678901234567890" };
const volume = "0.12345678901234567890";
type CandleSeries = Pick<LiveCandle, "instrument" | "interval">;
const btc_hour = { instrument: "BTC", interval: "1h" } as const;
const eth_hour = { instrument: "ETH", interval: "1h" } as const;
const sol_hour = { instrument: "SOL", interval: "1h" } as const;
const series = candle_interval.options.flatMap(interval => market_instrument.options.map(instrument => ({ instrument, interval })));

function live_path({ instrument, interval }: CandleSeries) {
  return `/v1/market/live?instrument=${instrument}&interval=${interval}`;
}

function native_bar({ instrument, interval }: CandleSeries, time: number) {
  const duration = candle_interval_ms[interval];
  const open = time - time % duration;
  const price = prices[instrument];
  return { s: instrument, i: interval, t: open, T: open + duration - 1, o: price, h: price, l: price, c: price, v: volume };
}

function expected_candle(bar: ReturnType<typeof native_bar>) {
  return { open_time_ms: bar.t, close_time_ms: bar.T + 1, open: bar.o, high: bar.h, low: bar.l, close: bar.c, volume: bar.v };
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

function subscription(method: "subscribe" | "unsubscribe", { instrument, interval }: CandleSeries) {
  return { method, subscription: { type: "candle", coin: instrument, interval } };
}

function send_candle(ws: ExchangeSocket, bar: ReturnType<typeof native_bar>) {
  ws.send(JSON.stringify({ channel: "candle", data: bar }));
}

test("Core authorizes live candle reads before connecting and disables the public feed with HRAFN_MARKET off", { timeout: 10_000 }, async t => {
  const exchange = await start_exchange_for_tests(t);
  const { request, config_token } = await start_core_for_tests(t, false);
  for (const auth of [null, "invalid", config_token]) {
    const response = await request(live_path(btc_hour), auth);
    assert.equal(response.status, 401);
    await response.text();
  }
  const post = await request(live_path(btc_hour), undefined, "POST");
  assert.equal(post.status, 404);
  await post.text();
  for (const invalid of ["instrument=DOGE&interval=1h", "instrument=BTC&interval=5m", "instrument=BTC&instrument=BTC",
    "instrument=BTC&interval=1h&extra=1", "instrument=BTC&interval=1h&interval=4h", "instrument=BTC"]) {
    const response = await request(`/v1/market/live?${invalid}`);
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { schema_version: 1, error: { code: "INVALID_QUERY" } });
  }
  t.mock.method(Date, "now", () => cutoff);
  for (const scope of [btc_hour, eth_hour, sol_hour]) {
    const response = await request(live_path(scope));
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { kind: "live_candle", ...scope, status: "disabled",
      observed_at_ms: cutoff, candle: null });
  }
  assert.equal(exchange.clients.length, 0);
});

test("Core isolates all 12 live candle subscriptions through refresh, reconnect and idle expiry", { timeout: 15_000 }, async t => {
  const exchange = await start_exchange_for_tests(t);
  const { request } = await start_core_for_tests(t, true);
  let now = cutoff + 1;
  let elapsed = real_now();
  t.mock.method(Date, "now", () => now);
  t.mock.method(performance, "now", () => elapsed);
  const read = async (scope: CandleSeries) => {
    const response = await request(live_path(scope));
    assert.equal(response.status, 200);
    return await response.json() as LiveCandle;
  };
  const keep_sol = { instrument: "SOL", interval: "4h" } as const;
  const unauthorized = await request(live_path(eth_hour), null);
  assert.equal(unauthorized.status, 401);
  await unauthorized.text();
  assert.equal(exchange.clients.length, 0);
  for (const scope of series) assert.equal((await read(scope)).status, "connecting");
  assert.equal((await read(btc_hour)).status, "connecting");
  const subscriptions = series.map(scope => subscription("subscribe", scope));
  const first = await wait_for_market_for_tests(() => exchange.sockets[0]?.requests.length === subscriptions.length ? exchange.sockets[0] : undefined);
  assert.deepEqual(first.requests, subscriptions);
  assert.equal(exchange.clients.length, 1);
  elapsed += 16_000;
  for (const scope of series) assert.equal((await read(scope)).status, "unavailable");
  for (const scope of series) send_candle(first.ws, native_bar(scope, now));

  const bar = native_bar(btc_hour, now);
  const first_value = { kind: "live_candle", ...btc_hour, status: "live", observed_at_ms: now, candle: expected_candle(bar) };
  const last = { instrument: "SOL", interval: "1d" } as const;
  await wait_for_market_for_tests(async () => (await read(last)).status === "live" ? true : undefined);
  for (const scope of series) {
    assert.deepEqual(await read(scope), { ...first_value, ...scope, candle: expected_candle(native_bar(scope, now)) });
  }

  first.ws.send(JSON.stringify({ channel: "candle", data: { ...bar, o: 13, v: "19" } }));
  send_candle(first.ws, { ...bar, T: bar.T + 1, v: "21" });
  send_candle(first.ws, native_bar(btc_hour, now - candle_interval_ms["1h"]));
  send_candle(first.ws, { ...native_bar(eth_hour, now), v: "3" });
  await wait_for_market_for_tests(async () => (await read(eth_hour)).candle?.volume === "3" ? true : undefined);
  assert.deepEqual(await read(btc_hour), first_value);
  assert.equal((await read(sol_hour)).candle?.volume, volume);
  assert.equal((await read({ instrument: "ETH", interval: "4h" })).candle?.volume, volume);
  elapsed += 16_000;
  assert.deepEqual(await read(btc_hour), { ...first_value, status: "stale" });
  now++;
  send_candle(first.ws, { ...bar, v: "2.5" });
  await wait_for_market_for_tests(async () => {
    const value = await read(btc_hour);
    return value.status === "live" && value.candle?.volume === "2.5" ? value : undefined;
  });
  assert.equal((await read(eth_hour)).status, "stale");

  now = bar.T + 1;
  assert.equal((await read(btc_hour)).status, "stale");
  for (const scope of series) send_candle(first.ws, native_bar(scope, now));
  await wait_for_market_for_tests(async () => (await read(last)).observed_at_ms === now ? true : undefined);
  assert.equal((await read(btc_hour)).candle?.open_time_ms, now);
  const first_client = exchange.clients[0];
  assert.ok(first_client);
  const first_closed = once(first_client, "close", { signal: AbortSignal.timeout(3000) });
  first.ws.terminate();
  await first_closed;
  assert.equal((await read(btc_hour)).status, "stale");
  elapsed += 3_000;
  const second = await wait_for_market_for_tests(() => exchange.sockets[1]?.requests.length === subscriptions.length ? exchange.sockets[1] : undefined);
  assert.deepEqual(second.requests, subscriptions);
  for (const scope of [btc_hour, eth_hour, sol_hour]) assert.equal((await read(scope)).status, "stale");
  send_candle(second.ws, { ...native_bar(eth_hour, now), v: "4" });
  await wait_for_market_for_tests(async () => (await read(eth_hour)).status === "live" ? true : undefined);
  for (const scope of [btc_hour, sol_hour]) assert.equal((await read(scope)).status, "stale");
  for (const scope of series) send_candle(second.ws, native_bar(scope, now));
  await wait_for_market_for_tests(async () => (await read(last)).status === "live" ? true : undefined);
  for (const scope of series) {
    assert.deepEqual(await read(scope), { ...first_value, ...scope, observed_at_ms: now,
      candle: expected_candle(native_bar(scope, now)) });
  }

  elapsed += 22_000;
  await read(btc_hour);
  await read(keep_sol);
  await wait_for_market_for_tests(() => second.requests.length === subscriptions.length + 1 ? true : undefined);
  assert.deepEqual(second.requests.at(-1), { method: "ping" });
  second.ws.send('{"channel":"pong"}');
  elapsed += 9_000;
  await read(btc_hour);
  await read(keep_sol);
  const idle = series.filter(scope => !(scope.instrument === "BTC" && scope.interval === "1h")
    && !(scope.instrument === "SOL" && scope.interval === "4h"));
  const unsubscriptions = idle.map(scope => subscription("unsubscribe", scope));
  const after_expiry = [...subscriptions, { method: "ping" }, ...unsubscriptions];
  await wait_for_market_for_tests(() => second.requests.length === after_expiry.length ? true : undefined);
  assert.deepEqual(second.requests, after_expiry);
  assert.equal(exchange.clients.length, 2);

  send_candle(second.ws, native_bar(eth_hour, now));
  send_candle(second.ws, { ...native_bar(btc_hour, now), v: "5" });
  await wait_for_market_for_tests(async () => (await read(btc_hour)).candle?.volume === "5" ? true : undefined);
  assert.deepEqual(await read(eth_hour), { ...first_value, ...eth_hour, status: "connecting", observed_at_ms: now, candle: null });
  await wait_for_market_for_tests(() => second.requests.length === after_expiry.length + 1 ? true : undefined);
  assert.deepEqual(second.requests.at(-1), subscription("subscribe", eth_hour));
  send_candle(second.ws, native_bar(eth_hour, now));
  await wait_for_market_for_tests(async () => (await read(eth_hour)).status === "live" ? true : undefined);
  assert.equal((await read(btc_hour)).candle?.volume, "5");

  elapsed += 31_000;
  await wait_for_market_for_tests(() => second.ws.readyState === 3 ? true : undefined);
  assert.equal(exchange.clients.length, 2);
});

test("Core caches complete fixed history pages by series and window while re-reading current and incomplete pages", { timeout: 10_000 }, async t => {
  const { request } = await start_core_for_tests(t, true);
  t.mock.method(Date, "now", () => cutoff + 3 * candle_interval_ms["1d"] + 1);
  let complete = true;
  const fetch = t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(url, "https://api.hyperliquid.xyz/info");
    const { type, req } = JSON.parse(String(init.body));
    assert.equal(type, "candleSnapshot");
    const interval = candle_interval.parse(req.interval);
    const instrument = market_instrument.parse(req.coin);
    const duration = candle_interval_ms[interval];
    const rows = [];
    if (complete) {
      for (let open = req.startTime; open <= req.endTime; open += duration) rows.push(native_bar({ instrument, interval }, open));
    }
    return Response.json(rows);
  });
  const read = async ({ instrument, interval }: CandleSeries, as_of_ms?: number, limit = 2) => {
    const window = as_of_ms === undefined ? "" : `&as_of_ms=${as_of_ms}`;
    const response = await request(`/v1/market/candles?instrument=${instrument}&interval=${interval}&limit=${limit}${window}`);
    assert.equal(response.status, 200);
    return candles_result.parse(await response.json());
  };
  for (const scope of series) {
    const duration = candle_interval_ms[scope.interval];
    const [recent, same] = await Promise.all([read(scope, cutoff), read(scope, cutoff)]);
    assert.deepEqual(recent, same);
    assert.equal(recent.instrument, scope.instrument);
    assert.equal(recent.interval, scope.interval);
    assert.equal(recent.status, "current");
    assert.equal(recent.missing_count, 0);
    assert.deepEqual(recent.candles, [cutoff - 2 * duration, cutoff - duration].map(open => expected_candle(native_bar(scope, open))));
    const older = await read(scope, cutoff - 2 * duration);
    assert.equal(older.status, "current");
    assert.equal(older.missing_count, 0);
    assert.deepEqual(older.candles, [cutoff - 4 * duration, cutoff - 3 * duration].map(open => expected_candle(native_bar(scope, open))));
    assert.equal(older.source_time_ms, recent.candles[0]?.open_time_ms);
  }
  const fixed_reads = 2 * series.length;
  assert.equal(fetch.mock.callCount(), fixed_reads);
  for (const scope of series) {
    const result = await read(scope, cutoff);
    assert.equal(result.status, "current");
    assert.equal(result.candles.at(-1)?.close, prices[scope.instrument]);
  }
  assert.equal(fetch.mock.callCount(), fixed_reads);
  const shorter_page = await read(btc_hour, cutoff, 1);
  assert.equal(shorter_page.status, "current");
  assert.equal(shorter_page.candles.length, 1);

  const partial_cutoff = cutoff - candle_interval_ms["1h"];
  complete = false;
  assert.equal((await read(btc_hour, partial_cutoff)).status, "missing");
  complete = true;
  assert.equal((await read(btc_hour, partial_cutoff)).status, "current");
  await read(btc_hour);
  await read(btc_hour);
  assert.equal(fetch.mock.callCount(), fixed_reads + 5);
});

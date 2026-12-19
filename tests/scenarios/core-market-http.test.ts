import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout } from "node:timers/promises";
import { parse_role_config } from "../../src/bootstrap/config.js";
import { start_core } from "../../src/bootstrap/core.js";
import { candle_interval_ms, candles_result, public_market_identity } from "../../src/contracts/market.js";
import { reserve_port_for_tests } from "./core-fixture.js";

const path = "/v1/market/candles";
const query = "instrument=BTC&interval=1h&limit=100";
const cutoff = Date.UTC(2025, 5, 1);
const observed = cutoff + 1;
const hour = candle_interval_ms["1h"];
const price = "100.0000000000000000001";
const common = { ...public_market_identity, kind: "candles", basis: "perpetual_trade_ohlcv",
  instrument: "BTC", interval: "1h", requested_count: 100, observed_at_ms: observed };

async function start_market_core_for_tests(t: TestContext, enabled: boolean) {
  const port = await reserve_port_for_tests();
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "hrafn-market-http-"));
  const api_token = randomUUID();
  const config_token = randomUUID();
  const umask = process.umask();
  const config = parse_role_config("core", { HRAFN_DB_PATH: join(dir, "isolated.sqlite"), HRAFN_CONFIG_DIR: join(dir, "config"),
    API_AUTH_TOKEN: api_token, CONFIG_AUTH_TOKEN: config_token, API_PORT: String(port), ...(enabled && { HRAFN_MARKET: "hyperliquid" }) });
  assert.ok(config.kind === "ok" && config.value.kind === "core");

  const requests: unknown[] = [];
  const fetch_local = globalThis.fetch;
  t.mock.method(Date, "now", () => observed);
  t.mock.method(globalThis, "fetch", async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
    requests.push(JSON.parse(String(init?.body)));
    assert.equal(url, "https://api.hyperliquid.xyz/info");
    assert.deepEqual(init?.headers, { "content-type": "application/json" });
    return Response.json([{ s: "BTC", i: "1h", t: cutoff - hour, T: cutoff - 1,
      o: price, h: price, l: price, c: price, v: "2.3" }]);
  });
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

  const request = (target: string, token: string | null = api_token, method = "GET") =>
    fetch_local(`http://127.0.0.1:${port}${target}`, { method, headers: token ? { Authorization: `Bearer ${token}` } : {},
      signal: AbortSignal.timeout(4000) });
  const deadline = performance.now() + 4000;
  for (;;) {
    const ready = await request("/v1/health").catch(error => {
      if (performance.now() >= deadline) throw error;
    });
    if (ready) {
      assert.equal(ready.status, 200);
      await ready.text();
      break;
    }
    await setTimeout(20);
  }
  return { request, requests, config_token };
}

test("authorized candles GET returns an unwrapped disabled result with no source query", { timeout: 10_000 }, async t => {
  const { request, requests } = await start_market_core_for_tests(t, false);
  const response = await request(`${path}?${query}`);
  assert.equal(response.status, 200);
  assert.deepEqual(candles_result.parse(await response.json()), {
    ...common, as_of_ms: observed, status: "unavailable", reason: "disabled", source_time_ms: null,
  });
  assert.deepEqual(requests, []);
});

test("candles GET authorizes and validates before reading the public market", { timeout: 10_000 }, async t => {
  const { request, requests, config_token } = await start_market_core_for_tests(t, true);
  for (const [target, token] of [[`${path}?${query}`, null], [`${path}?bad`, "invalid"], [`${path}?${query}`, config_token]] as const) {
    const response = await request(target, token);
    assert.equal(response.status, 401);
    assert.equal(response.headers.get("www-authenticate"), "Bearer");
  }
  const post = await request(`${path}?${query}`, undefined, "POST");
  assert.equal(post.status, 404);
  for (const invalid of ["", "instrument=BTC&interval=1h", "instrument=btc&interval=1h&limit=100",
    "instrument=BTC&interval=5m&limit=100", "instrument=BTC&interval=1h&limit=1e2",
    "instrument=BTC&interval=1h&limit=101", `${query}&other=1`, `${query}&%6cimit=1`,
    `${query}&as_of_ms=`, `${query}&as_of_ms=-1`, `${query}&as_of_ms=${Number.MAX_SAFE_INTEGER + 1}`,
    `${query}&as_of_ms=${cutoff}&as_of_ms=${cutoff}`]) {
    const response = await request(`${path}?${invalid}`);
    assert.equal(response.status, 400, invalid);
    assert.deepEqual(await response.json(), { schema_version: 1, error: { code: "INVALID_QUERY" } }, invalid);
  }
  assert.deepEqual(requests, []);

  const response = await request(`${path}?as_of_ms=${cutoff}&${query}`);
  assert.equal(response.status, 200);
  assert.deepEqual(candles_result.parse(await response.json()), {
    ...common, as_of_ms: cutoff, status: "current", source_time_ms: cutoff, forming_excluded: false, missing_count: 99,
    candles: [{ open_time_ms: cutoff - hour, close_time_ms: cutoff, open: price, high: price, low: price, close: price, volume: "2.3" }],
  });
  assert.deepEqual(requests, [{ type: "candleSnapshot", req: { coin: "BTC", interval: "1h",
    startTime: cutoff - 100 * hour, endTime: cutoff - 1 } }]);
});

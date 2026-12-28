import assert from "node:assert/strict";
import { test } from "node:test";
import { read_public_research } from "../../src/adapters/public-research.js";
import { build_session_model_tools } from "../../src/agent/prompt/session-tools.js";
import { get_session_tool_args_json } from "../../src/contracts/conversation.js";
import { public_market_catalog } from "../../src/contracts/public-market.js";
import { search_research_tools } from "../../src/contracts/tool-search.js";

const spot_tickers_url = "https://data-api.binance.vision/api/v3/ticker/price";
const spot_depth_url = "https://data-api.binance.vision/api/v3/depth";
const spot_tool = "get_spot_order_book";
const spot_book = { lastUpdateId: 106131825752, bids: [["1.000000000000000000001", "2.000000000000000000031"], ["0.999", "3.50"]],
  asks: [["1.000000000000000000002", "0.40"], ["1.001", "8.200"]] };

const signal = new AbortController().signal;
const known_at_ms = Date.UTC(2100, 0, 1);
const btc = { symbol: "BTCUSDT", deliveryTime: "0", price24hPcnt: "0.010000000000000000000001", fundingRate: "0",
  openInterest: "9007199254740993.00000000000001", fundingIntervalHour: "8", nextFundingTime: "1798358400000" };
const envelope = { retCode: 0, time: known_at_ms + 1 };
function build_feed_for_tests(...list: object[]) {
  return JSON.stringify({ ...envelope, result: { category: "linear", list } });
}
const request = { tool_name: "compare_perpetuals" as const, args: { symbols: ["BTCUSDT", "ETHUSDT", "GAPUSDT", "SOLUSDT"], known_at_ms } };

test("discovery exposes market schemas only on offered turns and rejects free-form transport inputs", () => {
  const tools = build_session_model_tools("discussion", false);
  for (const [query, name] of [["funding rate", "compare_perpetuals"], ["open interest 跨币", "compare_perpetuals"],
    ["盘口深度", "get_order_book"], ["链上统计", "get_bitcoin_blocks"]] as const) {
    assert.ok(search_research_tools(JSON.stringify({ tools }), { query })?.matches.includes(name));
    assert.ok(!build_session_model_tools("http_watch", true).some(tool => tool.name === name));
  }
  for (const mode of ["discussion", "answer", "http", "telegram"] as const) {
    const request = JSON.stringify({ tools: build_session_model_tools(mode, false) });
    assert.deepEqual(search_research_tools(request, { query: "Binance 现货 买一" }), { matches: [spot_tool] });
    assert.deepEqual(search_research_tools(request, { query: "Bybit 永续 盘口深度" }), { matches: ["get_order_book"] });
  }
  for (const mode of ["attribute", "http_watch", "telegram_watch", "fixed_watch"] as const) {
    assert.ok(!build_session_model_tools(mode, true).some(tool => tool.name === spot_tool));
  }
  const candle_tool = "get_spot_candles";
  const query = "Binance 现货 历史 K线";
  assert.deepEqual(search_research_tools(JSON.stringify({ tools }), { query }), { matches: [candle_tool] });
  assert.deepEqual(search_research_tools(JSON.stringify({ tools: tools.filter(tool => tool.name !== candle_tool) }),
    { query }), { matches: [] });
  assert.ok(!build_session_model_tools("http_watch", true).some(tool => tool.name === candle_tool));
  const candle_args = { symbol: "BTCUSDT", start_time_ms: 0, known_at_ms, interval: "5m" };
  assert.doesNotThrow(() => get_session_tool_args_json(candle_tool, candle_args));
  for (const override of [{ known_at_ms: undefined }, { start_time_ms: 0.5 }, { interval: "other" },
    { symbol: "BTCUSDT&private=true" }, { url: "https://localhost/" }]) {
    assert.throws(() => get_session_tool_args_json(candle_tool, { ...candle_args, ...override }));
  }
  assert.throws(() => get_session_tool_args_json("get_order_book", { symbol: "BTCUSDT&private=true" }));
  for (const args of [{ symbol: "BTCUSDT&private=true" }, { symbol: "BTCUSDT", url: "https://localhost/" },
    { symbol: "BTCUSDT", source: "bybit_linear" }, { symbol: "BTCUSDT", known_at_ms: 0.5 }]) {
    assert.throws(() => get_session_tool_args_json(spot_tool, args));
  }
  assert.throws(() => get_session_tool_args_json("get_bitcoin_blocks", { url: "https://localhost/" }));
  assert.throws(() => get_session_tool_args_json("compare_perpetuals", { symbols: [] }));
});

test("one public response preserves fractions, ranks beyond float precision and separates gaps from zero and clock skew", async () => {
  const urls: string[] = [];
  const result = await read_public_research(request, signal, async url => {
    urls.push(url);
    return build_feed_for_tests(btc, { ...btc, symbol: "ETHUSDT", price24hPcnt: "0.010000000000000000000002", fundingRate: "-0.000001" },
      { symbol: "SOLUSDT", deliveryTime: "0", fundingRate: "", nextFundingTime: "0" });
  });
  assert.deepEqual(urls, ["https://api.bybit.com/v5/market/tickers?category=linear"]);
  assert.ok("ranked_by_24h_change_desc" in result && result.source_after_cutoff && !result.observed_after_cutoff);
  assert.deepEqual(result.missing_symbols, ["GAPUSDT"]);
  const rows = result.ranked_by_24h_change_desc;
  assert.deepEqual(rows.map(row => row.symbol), ["ETHUSDT", "BTCUSDT", "SOLUSDT"]);
  assert.deepEqual(rows.map(row => row.funding_rate), ["-0.000001", "0", null]);
  assert.equal(rows[1]?.open_interest_base, btc.openInterest);
  assert.equal(rows[1]?.next_funding_at_ms, 1798358400000);
  assert.equal(rows[2]?.next_funding_at_ms, null);
  assert.equal(rows[2]?.open_interest_base, null);
});

test("only listed symbols reach depth, mismatches and invalid quantities fail without raw diagnostics", async () => {
  const tool_name = "get_order_book";
  const urls: string[] = [];
  const gap = await read_public_research({ tool_name, args: { symbol: "GAPUSDT" } }, signal, async url => {
    urls.push(url);
    return build_feed_for_tests(btc);
  });
  assert.ok("error" in gap && gap.error === "symbol_unavailable");
  assert.equal(urls.length, 1);
  assert.ok(!urls[0]!.includes("GAPUSDT"));
  const book = { s: "BTCUSDT", ts: 1798354883120, b: [["1.000000000000000000001", "2.00"]], a: [["1.01", "0.0001"]] };
  for (const result of [book, { ...book, s: "ETHUSDT" }, { ...book, b: [] }, { ...book, a: [[1.01, "1"]] }]) {
    const value = await read_public_research({ tool_name, args: { symbol: btc.symbol } }, signal,
      async url => url.includes("tickers") ? build_feed_for_tests(btc) : JSON.stringify({ ...envelope, result }));
    if (result === book) {
      assert.ok(value.research_tool === tool_name && "bids" in value && value.matching_engine_at_ms === null);
      assert.deepEqual(value.bids, book.b);
    } else assert.ok("error" in value && value.error === "invalid_response");
  }
  const failure = await read_public_research(request, signal, async () => { throw new Error("private diagnostic"); });
  assert.ok("error" in failure && failure.error === "source_unavailable" && !JSON.stringify(failure).includes("private"));
  await assert.rejects(read_public_research(request, AbortSignal.abort()), { name: "AbortError" });
});

test("Binance spot retains exact levels and spread with an unknown source time on either side of a cutoff", async t => {
  const symbol = "ETHBTC";
  const retrieved_at_ms = Date.UTC(2026, 1, 6, 9);
  t.mock.method(Date, "now", () => retrieved_at_ms);
  for (const known_at_ms of [retrieved_at_ms - 1, retrieved_at_ms, undefined]) {
    const urls: string[] = [];
    const result = await read_public_research({ tool_name: spot_tool, args: { symbol, known_at_ms } }, signal, async url => {
      urls.push(url);
      return JSON.stringify(url === spot_tickers_url ? [{ symbol }] : { ...spot_book, time: retrieved_at_ms - 1000 });
    });
    assert.deepEqual(urls, [spot_tickers_url, `${spot_depth_url}?symbol=ETHBTC&limit=5`]);
    assert.deepEqual(result, { research_tool: spot_tool, source: "binance_spot", symbol, url: urls[1], retrieved_at_ms,
      known_at_ms: known_at_ms ?? null, observed_after_cutoff: known_at_ms === retrieved_at_ms - 1, source_after_cutoff: null,
      generated_at_ms: null, last_update_id: spot_book.lastUpdateId, bids: spot_book.bids, asks: spot_book.asks,
      spread_quote: "0.000000000000000000001", untrusted: true });
  }
});

test("Binance spot encodes a listed Unicode pair and preserves an empty side as a gap", async () => {
  const symbol = "币安人生USDT";
  const urls: string[] = [];
  const result = await read_public_research({ tool_name: spot_tool, args: { symbol } }, signal, async url => {
    urls.push(url);
    return JSON.stringify(url === spot_tickers_url ? [{ symbol }] : { ...spot_book, asks: [] });
  });
  assert.deepEqual(urls, [spot_tickers_url, `${spot_depth_url}?symbol=${encodeURIComponent(symbol)}&limit=5`]);
  assert.ok(result.research_tool === spot_tool && "bids" in result);
  assert.deepEqual(result.bids, spot_book.bids);
  assert.deepEqual(result.asks, []);
  assert.equal(result.spread_quote, null);
});

test("Binance spot failures are typed and no unknown symbol or fallback venue reaches the network", async t => {
  const symbol = "BTCUSDT";
  const request = { tool_name: spot_tool, args: { symbol } } as const;
  const listing = JSON.stringify([{ symbol }]);
  async function read_depth_for_tests(body: object) {
    return read_public_research(request, signal, async url => url === spot_tickers_url ? listing : JSON.stringify(body));
  }
  const urls: string[] = [];
  const gap = await read_public_research({ ...request, args: { symbol: "UNLISTEDTESTUSDT" } }, signal, async url => {
    urls.push(url);
    return listing;
  });
  assert.deepEqual(urls, [spot_tickers_url]);
  assert.ok("error" in gap && gap.error === "symbol_unavailable" && gap.url === spot_tickers_url);
  for (const payload of [{ ...spot_book, lastUpdateId: null }, { ...spot_book, bids: [...spot_book.bids].reverse() },
    { ...spot_book, asks: [...spot_book.asks].reverse() }, { ...spot_book, asks: [["0.99", "1"]] },
    { ...spot_book, asks: [["2", "0"]] }, { ...spot_book, asks: [[1.01, "1"]] }]) {
    const invalid = await read_depth_for_tests(payload);
    assert.ok("error" in invalid && invalid.error === "invalid_response" && invalid.url.startsWith(spot_depth_url));
  }
  const failure = await read_public_research(request, signal, async url => {
    if (url === spot_tickers_url) return listing;
    assert.equal(url, `${spot_depth_url}?symbol=BTCUSDT&limit=5`);
    throw new Error("private diagnostic");
  });
  assert.ok(failure.research_tool === spot_tool && "error" in failure && failure.error === "source_unavailable" && failure.url.startsWith(spot_depth_url));
  assert.doesNotMatch(JSON.stringify(failure), /private diagnostic/);
  await assert.rejects(read_public_research(request, AbortSignal.abort()), { name: "AbortError" });
  t.mock.method(AbortSignal, "timeout", () => AbortSignal.abort(new DOMException("Timed out", "TimeoutError")));
  const timeout = await read_public_research(request, signal, async () => assert.fail("expired before source read"));
  assert.ok("error" in timeout && timeout.error === "timeout");
});

const kline_url = "https://data-api.binance.vision/api/v3/klines";
const spot_cutoff_ms = Date.UTC(2026, 1, 6, 1);
const bar_ms = 300_000;
const spot_args = { interval: "5m", symbol: "BTCUSDT", start_time_ms: spot_cutoff_ms - 4 * bar_ms + 1,
  known_at_ms: spot_cutoff_ms } as const;

function build_spot_bar_for_tests(open_time_ms: number) {
  return [open_time_ms, "60111.00000000000001", "60997.00000000", "60000.00000000", "60081.74000000", "596.65816000",
    open_time_ms + bar_ms - 1, "0", 0, "0", "0", "0"];
}

async function read_spot_candles_for_tests(args: object, read_candles: (url: string) => unknown) {
  const tool_name = "get_spot_candles";
  const request = { tool_name, args: public_market_catalog[tool_name][0].parse(args) } as const;
  return read_public_research(request, signal, async url => url === spot_tickers_url ? JSON.stringify([{ symbol: "BTCUSDT" }])
    : JSON.stringify(read_candles(url)));
}

test("Binance closed spot candles clamp both window edges, preserve decimals and expose gaps and continuation", async () => {
  const aligned_start = spot_cutoff_ms - 3 * bar_ms;
  const partial = await read_spot_candles_for_tests({ ...spot_args, end_time_ms: spot_cutoff_ms + bar_ms }, url => {
    assert.equal(url, `${kline_url}?symbol=BTCUSDT&interval=5m&startTime=${aligned_start}&endTime=${spot_cutoff_ms - 1}&limit=3`);
    return [build_spot_bar_for_tests(aligned_start), build_spot_bar_for_tests(spot_cutoff_ms - bar_ms)];
  });
  assert.ok("candles" in partial);
  assert.partialDeepStrictEqual(partial, { known_at_ms: spot_cutoff_ms, source_after_cutoff: false, observed_after_cutoff: true,
    coverage: { start_time_ms: aligned_start, end_time_ms: spot_cutoff_ms, next_start_time_ms: null,
      missing_open_times_ms: [aligned_start + bar_ms] } });
  assert.deepEqual(partial.candles.at(-1), { open_time_ms: spot_cutoff_ms - bar_ms, close_time_ms: spot_cutoff_ms,
    open: "60111.00000000000001", high: "60997.00000000", low: "60000.00000000", close: "60081.74000000", volume: "596.65816000" });

  const start_time_ms = spot_cutoff_ms - 101 * bar_ms;
  const page = await read_spot_candles_for_tests({ ...spot_args, start_time_ms, known_at_ms: spot_cutoff_ms + 1 }, url => {
    assert.equal(url, `${kline_url}?symbol=BTCUSDT&interval=5m&startTime=${start_time_ms}&endTime=${spot_cutoff_ms - bar_ms - 1}&limit=100`);
    return [];
  });
  assert.ok("candles" in page && page.coverage.next_start_time_ms === spot_cutoff_ms - bar_ms);
  assert.deepEqual(page.candles, []);
  assert.equal(page.coverage.missing_open_times_ms.length, 100);
  const next = await read_spot_candles_for_tests({ ...spot_args, start_time_ms: page.coverage.next_start_time_ms,
    known_at_ms: spot_cutoff_ms + 1 }, url => {
    assert.equal(url, `${kline_url}?symbol=BTCUSDT&interval=5m&startTime=${spot_cutoff_ms - bar_ms}&endTime=${spot_cutoff_ms - 1}&limit=1`);
    return [build_spot_bar_for_tests(spot_cutoff_ms - bar_ms)];
  });
  assert.ok("candles" in next && next.coverage.next_start_time_ms === null && next.candles.length === 1);
  assert.deepEqual(next.coverage.missing_open_times_ms, []);
});

test("Binance closed spot candles reject future, malformed and unavailable evidence without a fallback", async t => {
  const bar = build_spot_bar_for_tests(spot_cutoff_ms - bar_ms);
  for (const rows of [[build_spot_bar_for_tests(spot_cutoff_ms)], [bar, bar], [[...bar.slice(0, 6), spot_cutoff_ms, ...bar.slice(7)]],
    [[bar[0], "59000.0", ...bar.slice(2)]]]) {
    const invalid = await read_spot_candles_for_tests(spot_args, () => rows);
    assert.ok("error" in invalid && invalid.error === "invalid_response" && invalid.url.startsWith(kline_url));
    assert.ok(!("candles" in invalid));
  }
  const failure = await read_spot_candles_for_tests(spot_args, () => { throw new Error("private diagnostic"); });
  assert.partialDeepStrictEqual(failure, { source: "binance_spot", basis: "spot_trade_ohlcv", symbol: "BTCUSDT", error: "source_unavailable" });
  assert.doesNotMatch(JSON.stringify(failure), /private diagnostic/);
  t.mock.method(Date, "now", () => spot_cutoff_ms);
  const tool_name = "get_spot_candles";
  for (const [override, error] of [[{ known_at_ms: spot_cutoff_ms + 1 }, "future_cutoff"],
    [{ start_time_ms: spot_cutoff_ms - 1 }, "no_closed_bars"]] as const) {
    const args = public_market_catalog[tool_name][0].parse({ ...spot_args, ...override });
    let reads = 0;
    const unavailable = await read_public_research({ tool_name, args }, signal, async () => {
      reads++;
      return "[]";
    });
    assert.equal(reads, 0);
    assert.partialDeepStrictEqual(unavailable, { error, url: kline_url });
  }
});

const mark_tool = "get_mark_candles";
const mark_markets_url = "https://api.backpack.exchange/api/v1/markets";
const mark_klines_url = "https://api.backpack.exchange/api/v1/klines";
const mark_market = { symbol: "ETH_USDC_PERP", marketType: "PERP", quoteSymbol: "USDC", baseSymbol: "ETH" };
const mark_args = { ...spot_args, symbol: mark_market.symbol };

function build_mark_bar_for_tests(open_ms: number, end_ms = open_ms + bar_ms) {
  const time = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace("T", " ");
  return { start: time(open_ms), end: time(end_ms), open: "2345.00000000000001", high: "2445.1", low: "2300.2", close: "2390.3",
    volume: "12.420", quoteVolume: "28500.9", trades: "51" };
}

async function read_mark_candles_for_tests(args: object, read_candles: (url: string) => unknown, markets = [mark_market]) {
  const input = public_market_catalog[mark_tool][0].parse(args);
  return read_public_research({ tool_name: mark_tool, args: input }, signal, async url => url === mark_markets_url ? JSON.stringify(markets)
    : JSON.stringify(read_candles(url)));
}

test("Backpack Mark discovery and transport keep a fixed public request and preserve gaps across pages", async () => {
  const tools = build_session_model_tools("discussion", false);
  const query = "Backpack 永续 Mark 历史 K线";
  assert.deepEqual(search_research_tools(JSON.stringify({ tools }), { query }), { matches: [mark_tool] });
  assert.deepEqual(search_research_tools(JSON.stringify({ tools: tools.filter(tool => tool.name !== mark_tool) }), { query }), { matches: [] });
  assert.ok(!build_session_model_tools("http_watch", true).some(tool => tool.name === mark_tool));
  for (const override of [{ symbol: "ETH_USDC" }, { symbol: "ETH_USDC_PERP&priceType=Last" }, { priceType: "Last" }, { known_at_ms: undefined }]) {
    assert.throws(() => get_session_tool_args_json(mark_tool, { ...mark_args, ...override }));
  }

  assert.doesNotThrow(() => get_session_tool_args_json(mark_tool, { ...mark_args, symbol: "AAPL.US_USDC_PERP" }));
  const start = spot_cutoff_ms - 101 * bar_ms;
  const cutoff = spot_cutoff_ms + 1;
  const args = { ...mark_args, start_time_ms: start - 1, end_time_ms: cutoff + bar_ms, known_at_ms: cutoff };
  const page = await read_mark_candles_for_tests(args, url => {
    assert.equal(url, `${mark_klines_url}?symbol=ETH_USDC_PERP&interval=5m&startTime=${start / 1000}&endTime=${(spot_cutoff_ms - bar_ms) / 1000}&priceType=Mark`);
    return [build_mark_bar_for_tests(start)];
  });
  assert.ok("candles" in page);
  assert.partialDeepStrictEqual(page, { source: "backpack_perpetual", basis: "perpetual_mark_ohlc", quote_asset: "USDC", base_asset: "ETH",
    volume_basis: "perpetual_trades", known_at_ms: cutoff, end_time_ms: args.end_time_ms, source_after_cutoff: false, observed_after_cutoff: true });
  assert.deepEqual(page.coverage, { start_time_ms: start, end_time_ms: spot_cutoff_ms - bar_ms, next_start_time_ms: spot_cutoff_ms - bar_ms,
    missing_open_times_ms: Array.from({ length: 99 }, (_, index) => start + (index + 1) * bar_ms) });
  assert.deepEqual(page.candles, [{ open_time_ms: start, close_time_ms: start + bar_ms, open: "2345.00000000000001", high: "2445.1",
    low: "2300.2", close: "2390.3", volume: "12.420" }]);
  const next = await read_mark_candles_for_tests({ ...args, start_time_ms: page.coverage.next_start_time_ms }, url => {
    assert.equal(new URL(url).searchParams.get("startTime"), String((spot_cutoff_ms - bar_ms) / 1000));
    assert.equal(new URL(url).searchParams.get("endTime"), String(spot_cutoff_ms / 1000));
    return [];
  });
  assert.partialDeepStrictEqual(next, { candles: [], coverage: { next_start_time_ms: null, missing_open_times_ms: [spot_cutoff_ms - bar_ms] } });
});

test("Backpack Mark rejects out-of-window and malformed evidence and reports transport errors", async t => {
  const start = spot_cutoff_ms - bar_ms;
  const args = { ...mark_args, start_time_ms: start, known_at_ms: spot_cutoff_ms + 1000 };
  const bar = build_mark_bar_for_tests(start);
  for (const rows of [[bar, build_mark_bar_for_tests(spot_cutoff_ms)], [build_mark_bar_for_tests(start - bar_ms)], [bar, bar],
    [{ ...bar, end: "2026-02-06 01:00:01" }], [{ ...bar, end: "2026-02-06 01:00:00Z" }], [{ ...bar, high: "2200" }]]) {
    const invalid = await read_mark_candles_for_tests(args, () => rows);
    assert.ok("error" in invalid && invalid.error === "invalid_response" && invalid.url.startsWith(mark_klines_url));
    assert.ok(!("candles" in invalid));
  }
  const unavailable = await read_mark_candles_for_tests(args, () => { throw new Error("private diagnostic"); });
  assert.partialDeepStrictEqual(unavailable, { error: "source_unavailable", source: "backpack_perpetual", known_at_ms: args.known_at_ms });
  assert.doesNotMatch(JSON.stringify(unavailable), /private diagnostic/);
  const not_perpetual = await read_mark_candles_for_tests(args, () => assert.fail("unexpected request"), [{ ...mark_market, marketType: "SPOT" }]);
  assert.partialDeepStrictEqual(not_perpetual, { error: "symbol_unavailable", url: mark_markets_url });

  t.mock.method(Date, "now", () => spot_cutoff_ms);
  for (const [override, error] of [[{ known_at_ms: spot_cutoff_ms + 1 }, "future_cutoff"],
    [{ start_time_ms: spot_cutoff_ms - 1, known_at_ms: spot_cutoff_ms }, "no_closed_bars"]] as const) {
    const input = public_market_catalog[mark_tool][0].parse({ ...args, ...override });
    let reads = 0;
    const rejected = await read_public_research({ tool_name: mark_tool, args: input }, signal, async () => { reads++; return "[]"; });
    assert.equal(reads, 0);
    assert.partialDeepStrictEqual(rejected, { error, url: mark_klines_url });
  }
});

test("Backpack Mark pages use its three-day, Monday week and calendar-month boundaries", async () => {
  for (const [interval, start, end] of [["3d", Date.UTC(2026, 0, 23), Date.UTC(2026, 0, 26)],
    ["1w", Date.UTC(2025, 11, 8), Date.UTC(2025, 11, 15)], ["1month", Date.UTC(2026, 1, 1), Date.UTC(2026, 2, 1)]] as const) {
    const result = await read_mark_candles_for_tests({ ...mark_args, interval, start_time_ms: start - 1000, known_at_ms: end + 1000 }, url => {
      const query = new URL(url).searchParams;
      assert.equal(query.get("startTime"), String(start / 1000));
      assert.equal(query.get("endTime"), String(end / 1000));
      return [build_mark_bar_for_tests(start, end)];
    });
    assert.partialDeepStrictEqual(result, { candles: [{ open_time_ms: start, close_time_ms: end }],
      coverage: { start_time_ms: start, end_time_ms: end, next_start_time_ms: null, missing_open_times_ms: [] } });
  }
});

test("BTC congestion discovery respects the bound tools and never accepts transport or trading options", () => {
  const tools = build_session_model_tools("discussion", false);
  const query = "BTC 现在拥堵吗";
  const names = ["get_bitcoin_mempool", "get_bitcoin_fees"] as const;
  for (const keyword of [query, "链上手续费", "BTC 链上手续费", "比特币链上手续费"]) {
    assert.deepEqual(search_research_tools(JSON.stringify({ tools }), { query: keyword }), { matches: names }, keyword);
    for (const name of names) {
      const restricted = tools.filter(tool => tool.name !== name);
      assert.deepEqual(search_research_tools(JSON.stringify({ tools: restricted }), { query: keyword }),
        { matches: names.filter(other => other !== name) });
    }
  }
  for (const name of names) {
    for (const mode of ["attribute", "http_watch", "telegram_watch", "fixed_watch"] as const) {
      assert.ok(!build_session_model_tools(mode, true).some(tool => tool.name === name));
    }
    for (const args of [{ url: "https://localhost/" }, { authorize: true }, { known_at_ms: -1 }]) {
      assert.throws(() => get_session_tool_args_json(name, args));
    }
  }
});

test("Blockstream snapshots retain exact estimates and distinguish empty backlog from malformed data", async () => {
  const fees = { tool_name: "get_bitcoin_fees", args: {} } as const;
  const pool = { tool_name: "get_bitcoin_mempool", args: {} } as const;
  const estimate = await read_public_research(fees, signal, async () => '{"1":2.00000000000000001,"3":1,"6":0.175,"24":0.1}');
  assert.partialDeepStrictEqual(estimate, { generated_at_ms: null, known_at_ms: null, observed_after_cutoff: false,
    estimated_sat_per_vbyte_by_target_blocks: { "1": "2.00000000000000001", "3": "1", "6": "0.175" } });
  const empty = await read_public_research(pool, signal, async () => '{"count":0,"vsize":0,"total_fee":0}');
  assert.partialDeepStrictEqual(empty, { generated_at_ms: null, unconfirmed_transactions: 0, virtual_size_vbytes: 0, total_fee_sat: 0 });
  for (const [request, body] of [[fees, { 1: 1 }], [fees, { 1: -1, 3: 1, 6: 1 }], [fees, { 1: "1", 3: 1, 6: 1 }],
    [pool, { count: 1, vsize: -10, total_fee: 0 }], [pool, { count: 1, vsize: 100 }]] as const) {
    const result = await read_public_research(request, signal, async () => JSON.stringify(body));
    assert.partialDeepStrictEqual(result, { research_tool: request.tool_name, error: "invalid_response" });
  }
});

test("Bitcoin header seconds do not imply the snapshot was available at cutoff", async () => {
  const result = await read_public_research({ tool_name: "get_bitcoin_blocks", args: { known_at_ms: 1700000000000 } }, signal,
    async () => JSON.stringify([{ id: "a".repeat(64), timestamp: 1600000000, height: 1, tx_count: 7, size: 1000, weight: 3000 }]));
  assert.ok("blocks" in result && result.observed_after_cutoff && result.source_after_cutoff === null);
  assert.equal(result.blocks[0]?.header_time_ms, 1600000000000);
  assert.equal(result.blocks[0]?.transaction_count, 7);
});

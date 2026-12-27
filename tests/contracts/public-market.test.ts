import assert from "node:assert/strict";
import { test } from "node:test";
import { read_public_research } from "../../src/adapters/public-research.js";
import { build_session_model_tools } from "../../src/agent/prompt/session-tools.js";
import { get_session_tool_args_json } from "../../src/contracts/conversation.js";
import { search_research_tools } from "../../src/contracts/tool-search.js";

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
  assert.throws(() => get_session_tool_args_json("get_order_book", { symbol: "BTCUSDT&private=true" }));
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
      assert.ok("bids" in value && value.matching_engine_at_ms === null);
      assert.deepEqual(value.bids, book.b);
    } else assert.ok("error" in value && value.error === "invalid_response");
  }
  const failure = await read_public_research(request, signal, async () => { throw new Error("private diagnostic"); });
  assert.ok("error" in failure && failure.error === "source_unavailable" && !JSON.stringify(failure).includes("private"));
  await assert.rejects(read_public_research(request, AbortSignal.abort()), { name: "AbortError" });
});

test("Bitcoin header seconds do not imply the snapshot was available at cutoff", async () => {
  const result = await read_public_research({ tool_name: "get_bitcoin_blocks", args: { known_at_ms: 1700000000000 } }, signal,
    async () => JSON.stringify([{ id: "a".repeat(64), timestamp: 1600000000, height: 1, tx_count: 7, size: 1000, weight: 3000 }]));
  assert.ok("blocks" in result && result.observed_after_cutoff && result.source_after_cutoff === null);
  assert.equal(result.blocks[0]?.header_time_ms, 1600000000000);
  assert.equal(result.blocks[0]?.transaction_count, 7);
});

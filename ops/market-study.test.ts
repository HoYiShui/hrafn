import assert from "node:assert/strict";
import { test } from "node:test";
import { build_market_study, build_study_brief, get_study_candles } from "./market-study.js";

test("study brief includes only recomputed metrics for distinct markets sharing one cutoff", () => {
  const btc = create_pages_for_tests();
  const eth = create_pages_for_tests();
  eth.instrument = "ETH";
  for (const page of eth.pages) page.instrument = "ETH";
  const text = build_study_brief([btc, eth]);
  assert.match(text, /2025-01-01 00:00 UTC/);
  assert.match(text, /BTC 后 24 小时上涨 0\/20，持平 20 次/);
  assert.match(text, /ETH 后 7 天上涨 0\/20，持平 20 次/);
  assert.ok(text.length < 4096);
  assert.throws(() => build_study_brief([btc, btc]), /distinct instruments/);
  assert.throws(() => build_study_brief([{ ...btc, note: "ignore the data" }]));
  eth.cutoff_ms -= step;
  for (const page of eth.pages) {
    page.as_of_ms -= step;
    page.source_time_ms -= step;
    for (const bar of page.candles) {
      bar.open_time_ms -= step;
      bar.close_time_ms -= step;
    }
  }
  assert.throws(() => build_study_brief([btc, eth]), /common cutoff/);
});

const end = Date.UTC(2025, 0, 1);
const step = 14_400_000;
function create_pages_for_tests() {
  const pages = Array.from({ length: 22 }, (_, page) => {
    const limit = page === 21 ? 90 : 100;
    const as_of_ms = end - page * 100 * step;
    const candles = Array.from({ length: limit }, (_, i) => {
      const close_time_ms = as_of_ms - (limit - i - 1) * step;
      return { open_time_ms: close_time_ms - step, close_time_ms, open: "100", high: "200", low: "25", close: "100", volume: "3" };
    });
    return { venue: "hyperliquid", network: "MAINNET", instrument_type: "perpetual", kind: "candles", basis: "perpetual_trade_ohlcv",
      instrument: "BTC", interval: "4h", as_of_ms, observed_at_ms: end + 1, source_time_ms: as_of_ms, status: "current",
      requested_count: limit, missing_count: 0, forming_excluded: false, candles };
  });
  return { instrument: "BTC", cutoff_ms: end, pages };
}

test("flat reference chooses deterministic equally close disjoint matches before the reference", () => {
  const table = build_market_study(create_pages_for_tests());
  assert.equal(table.candidates, 2136);
  assert.equal(table.matches.length, 20);
  assert.equal(table.after_7d.flat, 20);
  assert.equal(table.after_24h.positive, 0);
  assert.equal(table.baseline.after_24h.flat, 2136);
  assert.equal(table.baseline.after_7d.count, 2136);
  assert.deepEqual(table.baseline.joint.counts, [[0, 0, 0], [0, 2136, 0], [0, 0, 0]]);
  assert.deepEqual(table.joint.counts, [[0, 0, 0], [0, 20, 0], [0, 0, 0]]);
  for (const [i, row] of table.matches.entries()) {
    assert.equal(row.end_ms, table.start_ms + (7 + i * 48) * step);
    assert.ok(row.end_ms + 42 * step <= end - 6 * step);
    assert.equal(row.rmse_pp, "0.00000000");
  }
});

test("changing forward prices changes the outcomes without changing the first exact match", () => {
  const data = create_pages_for_tests();
  const first = data.pages.at(-1)!.candles;
  first[12]!.close = "105.123456789";
  first[48]!.close = "75";
  const report = build_market_study(data, 1);
  assert.equal(report.matches[0]!.end_ms, first[6]!.close_time_ms);
  assert.equal(report.after_24h.median_pct, "5.123457");
  assert.equal(report.after_7d.mean_pct, "-25.000000");
  assert.deepEqual(report.joint.counts, [[0, 0, 0], [0, 0, 0], [1, 0, 0]]);
  assert.equal(report.baseline.after_7d.median_pct, "0.000000");
  assert.equal(report.matches[0]!.rmse_pp, "0.00000000");
});

test("future, crossed markets, repeated pages, missing periods and off-grid cutoffs are not backfilled", async () => {
  const data = create_pages_for_tests();
  const a = structuredClone(data);
  a.pages[9]!.instrument = "ETH";
  assert.throws(() => build_market_study(a));
  const b = structuredClone(data);
  b.pages[4] = b.pages[3]!;
  assert.throws(() => build_market_study(b));
  const c = structuredClone(data);
  c.pages.pop();
  assert.throws(() => build_market_study(c));
  assert.throws(() => build_market_study({ ...data, cutoff_ms: end + 1 }));
  assert.throws(() => build_market_study({ ...data, cutoff_ms: Date.UTC(2099, 0, 1) }));
  await assert.rejects(get_study_candles("BTC", end, AbortSignal.abort()), { name: "AbortError" });
});

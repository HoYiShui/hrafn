import assert from "node:assert/strict";
import { test } from "node:test";
import { candle_interval_ms } from "../../src/contracts/market.js";
import { replay_study, run_study, type StudySpec } from "../../src/research/study.js";

const day = 86_400_000;
const end = Date.UTC(2025, 5, 1);
const spec: StudySpec = { instrument: "SOL", interval: "1d", start_ms: end - 2 * day, end_ms: end - day,
  as_of_ms: end + day, lookback_days: 30, include_volume: true };

function create_data_for_tests() {
  const candles = Array.from({ length: 30 }, (_, i) => {
    const open_time_ms = end - (30 - i) * day;
    return { open_time_ms, close_time_ms: open_time_ms + day, open: "100", high: "200", low: "50", close: "100", volume: "1" };
  });
  const page = { instrument: spec.instrument, venue: "hyperliquid", network: "MAINNET", interval: spec.interval,
    kind: "candles", basis: "perpetual_trade_ohlcv", instrument_type: "perpetual", observed_at_ms: end + day,
    status: "current", missing_count: 0, requested_count: 30, as_of_ms: end, source_time_ms: end, forming_excluded: false, candles };
  return { spec: { ...spec }, pages: [page] };
}

test("inclusive selection changes the path at a fixed cutoff and excludes outcomes after its open", () => {
  const data = create_data_for_tests();
  const bars = data.pages[0]!.candles;
  bars[1]!.close = bars[28]!.close = "125";
  bars[3]!.close = "101.123456789123456789";
  bars[9]!.close = "75";
  const report = replay_study(data);
  assert.deepEqual(report.reference_returns_pct, ["25.00000000", "-20.00000000"]);
  assert.equal(report.candidates, 19);
  assert.equal(report.baseline.after_7d.count, 19);
  assert.equal(report.matches[0]!.end_ms, bars[2]!.close_time_ms);
  assert.equal(report.matches[0]!.return_24h_pct, "1.123457");
  assert.equal(report.matches[0]!.return_7d_pct, "-25.000000");
  assert.equal(report.joint.counts[2]![0], 1);
  for (const match of report.matches) {
    assert.ok(match.end_ms + 7 * day <= spec.start_ms);
    for (const other of report.matches) {
      if (match !== other) assert.ok(Math.abs(match.end_ms - other.end_ms) >= 9 * day);
    }
  }
  data.spec.start_ms = spec.end_ms;
  const shorter = replay_study(data);
  assert.deepEqual(shorter.reference_returns_pct, ["-20.00000000"]);
  assert.notDeepEqual(shorter.matches, report.matches);
});

test("volume changes ranking with unchanged prices and preserves exact source units", () => {
  const data = create_data_for_tests();
  const bars = data.pages[0]!.candles;
  bars[0]!.volume = bars[1]!.volume = "0";
  bars[5]!.volume = bars[28]!.volume = "3.000000000000000001";
  const report = replay_study(data);
  assert.equal(report.reference_volume, "4.000000000000000001");
  assert.deepEqual(report.reference_volume_changes, ["0.50000000", "-0.50000000"]);
  assert.equal(report.matches[0]!.end_ms, bars[6]!.close_time_ms);
  assert.equal(report.matches[0]!.distance, "0.00000000");
  data.spec.include_volume = false;
  const prices = replay_study(data);
  assert.equal(prices.matches[0]!.end_ms, bars[2]!.close_time_ms);
  assert.deepEqual(prices.baseline, report.baseline);
});

test("offline replay rejects changed market, displaced cutoff, gaps and invalid OHLC", () => {
  const data = create_data_for_tests();
  const page = data.pages[0]!;
  for (const change of [{ instrument: "ETH" }, { interval: "4h" }, { observed_at_ms: end - 1 },
    { candles: page.candles.slice(1) }, { as_of_ms: end + day }]) {
    assert.throws(() => replay_study({ spec, pages: [{ ...page, ...change }] }), { code: "invalid_data" });
  }
  page.candles[0]!.low = "110";
  assert.throws(() => replay_study(data), { code: "invalid_data" });
});

test("rejects unclosed or unsupported ranges before fetching without changing the interval", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json([]));
  const run = (change: Partial<StudySpec>) => run_study({ ...spec, ...change }, new AbortController().signal, () => {});
  await assert.rejects(run({ as_of_ms: end - 1 }), { code: "unclosed" });
  await assert.rejects(run({ as_of_ms: Date.now() + day }), { code: "invalid_spec" });
  await assert.rejects(run({ start_ms: spec.start_ms + 1 }), { code: "invalid_spec" });
  await assert.rejects(run({ interval: "15m", lookback_days: 365 }), { code: "insufficient_history", message: /15m.*365.*4h/ });
  await assert.rejects(run({ lookback_days: 11 }), { code: "insufficient_history" });
  await assert.rejects(run_study(spec, AbortSignal.abort(), () => {}), { name: "AbortError" });
  assert.equal(fetch.mock.callCount(), 0);
  await assert.rejects(run({}), { code: "insufficient_history" });
  assert.equal(fetch.mock.callCount(), 1);
});

for (const interval of ["15m", "1h", "4h", "1d"] as const) {
  test(`${interval} public requests stop at the selection, replay from JSON and respect cancellation`, async t => {
    const step = candle_interval_ms[interval];
    const input = { ...spec, interval, end_ms: end - step, start_ms: end - 3 * step, lookback_days: 20 };
    const ends: number[] = [];
    t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
      assert.equal(url, "https://api.hyperliquid.xyz/info");
      assert.equal(init.credentials, "omit");
      const { type, req } = JSON.parse(String(init.body));
      assert.equal(type, "candleSnapshot");
      assert.equal(req.interval, interval);
      assert.equal(req.coin, "SOL");
      ends.push(req.endTime + 1);
      const rows = [];
      for (let time = req.startTime; time < req.endTime; time += step) {
        rows.push({ s: "SOL", i: interval, t: time, T: time + step - 1, o: "100", h: "101", l: "99", c: "100", v: "0" });
      }
      return Response.json(rows);
    });
    const progress: number[][] = [];
    const result = await run_study(input, new AbortController().signal, (done, total) => progress.push([done, total]));
    const count = 20 * day / step;
    const pages = Math.ceil(count / 100);
    assert.deepEqual(ends, Array.from({ length: pages }, (_, i) => end - 100 * step * i));
    assert.deepEqual(progress, Array.from({ length: pages + 2 }, (_, i) => [i, pages + 1]));
    assert.ok(result.summary.length <= 1150);
    assert.match(result.summary, /相似样本[^\n]+\n24小时　中位数 .*\n7天　中位数 .*基准.*样本有限/s);
    const replay = replay_study(JSON.parse(JSON.stringify(result.data)));
    assert.deepEqual(replay, result.report);
    assert.equal(replay.bars, count);
    assert.equal(replay.reference_returns_pct.length, 3);
    assert.equal(replay.candidates, count - 6 - 7 * day / step);
    const controller = new AbortController();
    await assert.rejects(run_study(input, controller.signal, done => {
      if (done === 1) controller.abort();
    }), { name: "AbortError" });
    assert.equal(ends.length, pages + 1);
  });
}

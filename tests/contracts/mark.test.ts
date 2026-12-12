import assert from "node:assert/strict";
import test from "node:test";
import { get_mark_facts_at } from "../../src/context/mark.js";

const hour = 3600000, step = 300000;
const cutoff = Date.parse("2026-02-06T01:00:00Z");
function bar(open_at_ms: number, interval = "5m", price = "63000.0000") {
  return { symbol: "BTC_USDC_PERP", open_at_ms, interval, open: price, high: price, low: price, close: price,
    observed_at_ms: open_at_ms + (interval === "5m" ? step : hour) };
}
function replay(bars: object[], as_of_ms = cutoff) {
  return get_mark_facts_at(JSON.stringify({ exchange: "backpack", price_type: "Mark", source: "synthetic", bars }), as_of_ms);
}

test("Use only completed, visible Backpack Mark periods at both scenario cutoffs", () => {
  const end = Date.parse("2026-01-29T01:00:00Z");
  const btc = { ...bar(end - hour, "1h"), open: "89166.3", high: "89202.6", low: "88775.8", close: "89003.7" };
  const sol = { ...bar(end - hour, "1h"), symbol: "SOL_USDC_PERP", open: "125.19", high: "125.3", low: "124.44", close: "124.96" };
  const facts = replay([btc, sol, bar(end, "1h", "1")], end + 25 * 60000);
  assert.equal(facts.BTC.hour.kind, "known");
  assert.equal(facts.BTC.hour.value.close, "89003.7");
  assert.equal(facts.BTC.hour.value.visible_at_ms, end);
  assert.equal(facts.SOL.hour.kind, "known");
  assert.equal(facts.SOL.hour.value.close, "124.96");
  assert.equal(facts.ETH.hour.kind, "unknown");
  assert.equal(replay([{ ...btc, observed_at_ms: end + 1 }], end).BTC.hour.kind, "unknown");
  assert.throws(() => replay([{ ...btc, symbol: "BTC_USDC" }]));
  assert.throws(() => replay([{ ...btc, close: 123 }]));
  assert.throws(() => get_mark_facts_at('{"exchange":"backpack","price_type":"Last","source":"synthetic","bars":[]}', end));
});

test("a low and its recovery need 12 continuous bars and a separate complete previous UTC day", () => {
  const bars = Array.from({ length: 12 }, (_, i) => bar(cutoff - hour + step * i));
  bars[0] = { ...bars[0]!, open: "62783.6", low: "62783.6" };
  bars[4] = { ...bars[4]!, low: "59917.3", close: "60870.5" };
  bars[11] = { ...bars[11]!, high: "63655.4", close: "63358.3" };
  const day = Array.from({ length: 24 }, (_, i) => bar(cutoff - (25 - i) * hour, "1h", "62321.4"));
  const result = replay([...day, ...bars, bars[0]!, bar(cutoff, "5m", "1")].reverse());
  assert.equal(result.BTC.hour.kind, "known");
  assert.equal(result.BTC.hour.value.low, "59917.3");
  assert.equal(result.BTC.hour.value.open, "62783.6");
  assert.equal(result.BTC.hour.value.high, "63655.4");
  assert.equal(result.BTC.hour.value.close, "63358.3");
  assert.equal(result.BTC.hour.value.rebound_percent, "5.74");
  assert.equal(result.BTC.hour.value.close_at_ms, cutoff);
  assert.equal(result.BTC.previous_utc_day_low.kind, "known");
  assert.equal(result.BTC.previous_utc_day_low.value.low, "62321.4");
  assert.equal(result.BTC.reclaimed_previous_low.kind, "known");
  assert.equal(result.BTC.reclaimed_previous_low.value, true);
  assert.equal(replay(bars.slice(1)).BTC.hour.kind, "unknown");
  assert.equal(replay([...bars, bar(cutoff - step, "5m", "9")]).BTC.hour.kind, "unknown");
  assert.equal(replay([...day.slice(1), ...bars]).BTC.previous_utc_day_low.kind, "unknown");
  assert.equal(replay(bars, cutoff - 1).BTC.hour.kind, "unknown");
});

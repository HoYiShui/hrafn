import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { MarketWatchSource } from "../../src/contracts/market-watch.js";
import { sample_with_late_closes } from "../../src/watch/market-sampling.js";

const slot = 1_800_000_000_000;
const interval = 900_000;
const candle = { kind: "candle_close", instrument: "BTC", interval: "15m", as_of_ms: slot } as const;
const ticket = (query: Parameters<typeof sample_with_late_closes>[1][number]["query"]) =>
  ({ watch_ref: randomUUID(), revision: 1, previous_slot: null, query });
const identity = { venue: "hyperliquid", network: "MAINNET", instrument_type: "perpetual" };
function source_for_tests(outcome: "late" | "unavailable" | "invalid" | "throw", bid_time = slot + 10_000) {
  const calls: string[] = [];
  const source: MarketWatchSource = {
    async get_candles({ instrument, interval: duration, as_of_ms, limit }) {
      assert.equal(as_of_ms, slot);
      assert.equal(duration, "15m");
      assert.equal(limit, 3);
      calls.push(instrument);
      if (outcome === "throw") throw Error("unavailable");
      const base = { ...identity, kind: "candles", basis: "perpetual_trade_ohlcv", instrument, interval: duration,
        requested_count: limit, as_of_ms, observed_at_ms: Date.now(), forming_excluded: false };
      if (outcome === "invalid") return { ...base, status: "invalid" };
      if (instrument === "BTC" && (outcome === "unavailable" || calls.filter(name => name === instrument).length === 1)) {
        return { ...base, status: "missing", candles: [], missing_count: 3, source_time_ms: null };
      }
      return { ...base, status: "current", source_time_ms: slot, missing_count: 0,
        candles: [3, 2, 1].map(index => ({ open_time_ms: slot - index * interval, close_time_ms: slot - (index - 1) * interval,
          open: "90", low: "80", high: "105", close: "101", volume: "20" })) };
    },
    async get_market_snapshot({ instrument }) {
      calls.push("book");
      return { ...identity, instrument, kind: "market_snapshot", basis: "perpetual_asset_context_and_l2", status: "observed",
        observed_at_ms: Date.now(), book: { status: "current", source_time_ms: bid_time, observed_at_ms: Date.now(), best_bid: { price: "33" } } };
    },
  };
  return { source, calls };
}

test("one delayed close read is shared across sessions and never resamples the book or another market", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: slot + 11_000 });
  const { source, calls } = source_for_tests("late");
  const tickets = [ticket(candle), ticket({ ...candle }), ticket({ ...candle, instrument: "ETH" }),
    ticket({ kind: "price_cross", instrument: "BTC", as_of_ms: slot })];
  const rows = await sample_with_late_closes(source, tickets, slot, new AbortController().signal);
  assert.deepEqual(calls, ["BTC", "ETH", "book", "BTC"]);
  assert.equal(rows.length, 3);
  assert.ok(rows.every(({ sample }) => sample.status === "current"));
  assert.partialDeepStrictEqual(rows[0]?.sample, { source_time_ms: slot, candles: [{ close: "101", close_time_ms: slot }] });
});

for (const mode of ["unavailable", "throw", "invalid", "late", "stale book", "cancelled", "rolled over"] as const) {
  test(`late close preserves unknown or stops on ${mode}`, async t => {
    t.mock.timers.enable({ apis: ["Date"], now: slot + (mode === "late" ? 55_000 : mode === "stale book" ? 25_000 : 11_000) });
    const { source, calls } = source_for_tests(mode === "stale book" || mode === "cancelled" || mode === "rolled over" ? "late" : mode, slot);
    const controller = new AbortController();
    const tickets = [ticket(candle)];
    if (mode === "stale book") tickets.push(ticket({ kind: "price_cross", instrument: "BTC", as_of_ms: slot }));
    const pending = sample_with_late_closes(source, tickets, slot, controller.signal);
    await setImmediate();
    if (mode === "cancelled") {
      controller.abort();
      await assert.rejects(pending, { name: "AbortError" });
    } else {
      if (mode === "rolled over") t.mock.timers.setTime(slot + 71_000);
      const rows = await pending;
      assert.equal(rows[0]?.sample.status, "unknown");
    }
    assert.equal(calls.filter(name => name === "BTC").length, mode === "unavailable" || mode === "throw" ? 2 : 1);
  });
}

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { Decimal } from "decimal.js";
import { z } from "zod";
import { candle_interval_ms } from "../../src/contracts/market.js";

const timestamp = z.int().nonnegative();
const price = z.string().regex(/^\d+(?:\.\d+)?$/);
const candle = z.object({ s: z.literal("BTC"), i: z.enum(["15m", "1h", "4h", "1d"]), t: timestamp, T: timestamp,
  o: price, h: price, l: price, c: price, v: price });
const quote = z.object({ source_us: timestamp, received_us: timestamp,
  ask_amount: price, ask_price: price, bid_price: price, bid_amount: price });
const observation = z.object({ slot_ms: timestamp, quote });
const archive = z.object({ archives: z.record(z.string(), z.object({ url: z.url(), sha256: z.string().regex(/^[0-9a-f]{64}$/) })),
  anchor_ms: timestamp, cutoff_ms: timestamp, gap_ms: timestamp, gap_cutoff_ms: timestamp,
  bars: z.object({ "15m": z.array(candle), "1h": z.array(candle), "4h": z.array(candle), "1d": z.array(candle) }),
  initial_quote: quote, observations: z.array(observation).length(15), minimum_bid: quote });

type Query = { coin: "BTC" | "ETH"; interval: keyof typeof candle_interval_ms; startTime: number; endTime: number };

export async function load_chart_watch_archive_for_tests(path: string) {
  const data = archive.parse(JSON.parse(await readFile(path, "utf8")));
  const quarter = candle_interval_ms["15m"];
  const selected = data.bars["15m"].find(bar => bar.t === data.anchor_ms);
  const hit_bar = data.bars["15m"].find(bar => bar.t === data.cutoff_ms);
  const omitted = data.bars["15m"].find(bar => bar.t === data.gap_ms);
  assert.ok(selected && hit_bar && omitted);
  assert.equal(selected.T + 1, data.cutoff_ms);
  const wick = selected.l;
  const body = Decimal.min(selected.o, selected.c).toFixed();
  assert(new Decimal(wick).lt(body));
  assert(new Decimal(data.minimum_bid.bid_price).gt(wick));
  assert(new Decimal(hit_bar.l).gt(wick) && new Decimal(hit_bar.l).lte(body));
  const first_hit = data.observations.findIndex(({ quote }) => new Decimal(quote.bid_price).lte(body));
  assert(first_hit > 0);
  const hit = data.observations[first_hit]!;
  assert(Math.floor(hit.quote.source_us / 1000 / quarter) * quarter === hit_bar.t);
  for (const [i, { slot_ms, quote }] of data.observations.entries()) {
    assert.equal(slot_ms, data.cutoff_ms + (i + 1) * 60_000);
    assert(quote.source_us <= quote.received_us && quote.received_us <= (slot_ms + 11_000) * 1000);
    assert((slot_ms + 11_000) * 1000 - quote.source_us <= 30_000_000);
    assert(new Decimal(quote.bid_price).gt(wick));
  }
  let has_gap = false;
  return {
    data, wick, body, selected, hit_bar, first_hit, omitted,
    omit_candle_for_tests() { has_gap = true; },
    get_candles_for_tests(req: Query) {
      assert.equal(req.coin, "BTC");
      return data.bars[req.interval].filter(bar => bar.t >= req.startTime && bar.T <= req.endTime &&
        !(has_gap && req.interval === "15m" && bar.t === omitted.t));
    },
    get_book_for_tests(now: number) {
      const latest = data.observations.findLast(({ quote }) => quote.received_us <= now * 1000)?.quote ?? data.initial_quote;
      return { time: Math.floor(latest.source_us / 1000), price: latest.bid_price,
        size: latest.bid_amount, ask: latest.ask_price, ask_size: latest.ask_amount };
    },
  };
}

export type ChartWatchArchive = Awaited<ReturnType<typeof load_chart_watch_archive_for_tests>>;

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { Decimal } from "decimal.js";

const [directory, output] = process.argv.slice(2);
assert(directory && output, "Usage: node chart-watch-history.mjs <archive directory> <new JSON path>");
const sources = {
  trades: "cde1e12d6ba09fe027a8e5ea3ae67dce6d094521a9b56e65366ea59d741322b0",
  quotes: "1faed468534ce6e6f60ce4f8ccdca8eed7b1d17556e8844ef4b59991955c39dc",
};
const archive_day = "2025/11/01";
const day_start_ms = Date.UTC(2025, 10, 1);
const minute_ms = 60_000;
const quarter_ms = 15 * minute_ms;
const anchor_ms = Date.UTC(2025, 10, 1, 19, 30);
const cutoff_ms = anchor_ms + quarter_ms;
const gap_ms = cutoff_ms + quarter_ms;
const gap_cutoff_ms = gap_ms + 3 * quarter_ms;
const intervals = { "15m": quarter_ms, "1h": 4 * quarter_ms, "4h": 16 * quarter_ms, "1d": 96 * quarter_ms };
const candles = Object.fromEntries(Object.keys(intervals).map(interval => [interval, new Map()]));
const sample_slots = Array.from({ length: 15 }, (_, i) => cutoff_ms + (i + 1) * minute_ms);
const observations = new Array(sample_slots.length).fill(null);
let initial_quote;
const market_end_ms = sample_slots.at(-1) + 11_000;
let minimum_bid;

for (const [type, sha256] of Object.entries(sources)) {
  const path = join(directory, `${type}.csv.gz`);
  assert.equal(createHash("sha256").update(await readFile(path)).digest("hex"), sha256, path);
  const stream = createGunzip();
  const decompress = pipeline(createReadStream(path), stream);
  let header;
  for await (const line of createInterface({ input: stream, crlfDelay: Infinity })) {
    const row = line.split(",");
    if (!header) {
      header = row;
      assert.deepEqual(header, ["exchange", "symbol", "timestamp", "local_timestamp", ...(
        type === "trades" ? ["id", "side", "price", "amount"] : ["ask_amount", "ask_price", "bid_price", "bid_amount"]
      )]);
      continue;
    }
    const [venue, symbol, source, received, a, b, c, d] = row;
    assert.equal(venue, "hyperliquid");
    assert.equal(symbol, "BTC");
    const source_us = Number(source);
    const received_us = Number(received);
    assert(Number.isSafeInteger(source_us) && Number.isSafeInteger(received_us));
    const source_ms = Math.floor(source_us / 1000);
    if (source_ms < day_start_ms || source_ms >= day_start_ms + intervals["1d"]) continue;
    if (type === "trades") {
      const price = new Decimal(c);
      const quantity = new Decimal(d);
      for (const [interval, duration] of Object.entries(intervals)) {
        const open_ms = Math.floor(source_ms / duration) * duration;
        const bars = candles[interval];
        const bar = bars.get(open_ms);
        if (!bar) {
          bars.set(open_ms, { open_us: source_us, close_us: source_us, open: price, high: price, low: price, close: price, volume: quantity });
          continue;
        }
        if (source_us < bar.open_us) {
          bar.open_us = source_us;
          bar.open = price;
        }
        if (source_us >= bar.close_us) {
          bar.close_us = source_us;
          bar.close = price;
        }
        if (price.gt(bar.high)) bar.high = price;
        if (price.lt(bar.low)) bar.low = price;
        bar.volume = bar.volume.plus(quantity);
      }
    } else {
      const quote = { source_us, received_us, ask_amount: a, ask_price: b, bid_price: c, bid_amount: d };
      if (source_ms >= cutoff_ms && source_ms <= market_end_ms &&
          (!minimum_bid || new Decimal(c).lt(minimum_bid.bid_price))) minimum_bid = quote;
      if (received_us <= cutoff_ms * 1000 && source_us <= received_us &&
          (!initial_quote || received_us >= initial_quote.received_us)) initial_quote = quote;
      for (const [i, slot_ms] of sample_slots.entries()) {
        const observation = observations[i];
        if (received_us <= (slot_ms + 11_000) * 1000 && source_us <= received_us &&
            (!observation || received_us >= observation.quote.received_us)) {
          observations[i] = { slot_ms, quote };
        }
      }
    }
  }
  await decompress;
}

const bars = Object.fromEntries(Object.entries(candles).map(([interval, rows]) => [interval,
  [...rows.entries()].sort(([a], [b]) => a - b).map(([t, bar]) => ({
    s: "BTC", i: interval, t, T: t + intervals[interval] - 1,
    o: bar.open.toFixed(), h: bar.high.toFixed(), l: bar.low.toFixed(), c: bar.close.toFixed(), v: bar.volume.toFixed(),
  })),
]));
const anchor = bars["15m"].find(bar => bar.t === anchor_ms);
const trigger = bars["15m"].find(bar => bar.t === cutoff_ms);
assert(anchor && trigger && minimum_bid && initial_quote);
assert.deepEqual([anchor.o, anchor.h, anchor.l, anchor.c], ["110296", "110310", "110244", "110309"]);
assert.deepEqual([trigger.o, trigger.h, trigger.l, trigger.c], ["110310", "110343", "110293", "110322"]);
assert(observations.every(({ slot_ms, quote }) => (slot_ms + 11_000) * 1000 - quote.source_us <= 30_000_000));
assert.deepEqual(observations.slice(0, 2).map(({ quote }) => quote.bid_price), ["110301", "110294"]);
assert(new Decimal(minimum_bid.bid_price).gt(anchor.l));
assert(bars["15m"].some(bar => bar.t === gap_ms));
await writeFile(output, JSON.stringify({
  archives: Object.fromEntries(Object.entries(sources).map(([type, sha256]) => [type, {
    url: `https://datasets.tardis.dev/v1/hyperliquid/${type}/${archive_day}/BTC.csv.gz`, sha256,
  }])),
  anchor_ms, cutoff_ms, gap_ms, gap_cutoff_ms, bars, initial_quote, observations, minimum_bid,
}, null, 2) + "\n", { flag: "wx" });

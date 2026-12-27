import { z } from "zod";
import { candle_interval_ms, market_candle, market_timestamp } from "./market.js";

const spot_interval_ms = {
  "1s": 1000, "1m": 60_000, "3m": 180_000, "5m": 300_000, "15m": candle_interval_ms["15m"],
  "30m": 1_800_000, "1h": candle_interval_ms["1h"], "2h": 7_200_000, "4h": candle_interval_ms["4h"],
  "6h": 21_600_000, "8h": 28_800_000, "12h": 43_200_000, "1d": candle_interval_ms["1d"],
};
const spot_interval = z.enum(Object.keys(spot_interval_ms) as (keyof typeof spot_interval_ms)[]);
const spot_candle_page_size = 100;
const unix_ms = z.int().nonnegative();
const spot_candle_window = z.strictObject({
  interval: spot_interval.describe("Fixed Binance spot interval on UTC boundaries."),
  start_time_ms: unix_ms.describe("Requested window start in UTC Unix ms. A candle must open at or after it."),
  end_time_ms: unix_ms.optional().describe("Requested window end in UTC Unix ms. Defaults to known_at_ms. A candle must end by both."),
  known_at_ms: unix_ms.describe("Decision cutoff in UTC Unix ms. Required and cannot be in the future."),
});

export function get_spot_candle_page({ interval, start_time_ms, end_time_ms, known_at_ms }: z.infer<typeof spot_candle_window>) {
  const duration = spot_interval_ms[interval];
  const cutoff = Math.min(end_time_ms ?? known_at_ms, known_at_ms);
  const start = Math.ceil(start_time_ms / duration) * duration;
  const end = cutoff - cutoff % duration;
  const page_end = Math.min(end, start + spot_candle_page_size * duration);
  return { start, page_end, duration, next_start_time_ms: page_end < end ? page_end : null };
}

export function get_missing_spot_candle_opens(page: ReturnType<typeof get_spot_candle_page>, candles: z.infer<typeof market_candle>[]) {
  const present = new Set<number>(candles.map(bar => bar.open_time_ms));
  const missing = [];
  for (let open = page.start; open < page.page_end; open += page.duration) {
    if (!present.has(open)) missing.push(open);
  }
  return missing;
}

const symbol = z.string().regex(/^[A-Z0-9]+USDT$/).describe("Public Bybit linear perpetual symbol, e.g. BTCUSDT.");
const spot_symbol = z.string().regex(/^[\p{L}\p{N}]+$/u).describe("Exact Binance spot pair symbol, e.g. BTCUSDT or ETHBTC.");
const time = z.int().positive();
const known_at_ms = z.int().nonnegative().optional().describe("Decision cutoff in Unix ms. Reads latest data only. Later retrieval is hindsight.");
export const public_market_catalog = {
  compare_perpetuals: [z.strictObject({ symbols: z.array(symbol).min(1), known_at_ms }),
    "Compare Bybit USDT perpetuals in one ticker response. Current funding rate as a fraction per stated interval (not settled), open interest in base units and USDT value as reported, ranked by 24h fractional price change. Check missing symbols, null fields and server time."],
  get_order_book: [z.strictObject({ symbol, known_at_ms }),
    "Read Bybit USDT perpetual order book depth. Up to five bid and ask levels [USDT price, base quantity]. Snapshot only, not executable liquidity."],
  get_spot_order_book: [z.strictObject({ symbol: spot_symbol, known_at_ms }),
    "Read the latest Binance spot order book from the official market-data-only API. Up to five resting levels per side [quote price, base quantity], best first. Spread is ask minus bid in quote units and is null if a side is empty. Levels are displayed orders, not fills or candle closes. The source supplies an update ID, not a snapshot time. Pass the user's decision cutoff and report later retrieval as hindsight."],
  get_spot_candles: [spot_candle_window.extend({ symbol: spot_symbol }),
    "Read past closed Binance spot trade candles (OHLC and base-asset volume) from the official public API. Specify the pair, UTC range start, interval and decision cutoff. Only whole candles ending by both the requested end and cutoff are included. Page forward with coverage.next_start_time_ms, keeping end and cutoff. Check missing opens. For historical books or resting orders this data provides no evidence."],
  get_bitcoin_blocks: [z.strictObject({ known_at_ms }),
    "Read recent Bitcoin mainnet block transaction counts, sizes and weights from Blockstream. Header times are miner timestamps, not observation times."],
} as const;

type Catalog = typeof public_market_catalog;
export type PublicMarketRequest = { [K in keyof Catalog]: { tool_name: K, args: z.infer<Catalog[K][0]> } }[keyof Catalog];
const decimal = z.string().regex(/^-?\d+(?:\.\d+)?$/);
const unsigned = z.string().regex(/^\d+(?:\.\d+)?$/);
const positive = unsigned.refine(value => /[1-9]/.test(value));
export const ticker = z.strictObject({ symbol, funding_rate: decimal.nullable(), funding_interval_hours: positive.nullable(),
  next_funding_at_ms: time.nullable(), open_interest_base: unsigned.nullable(), open_interest_value_usdt: unsigned.nullable(),
  price_change_24h_fraction: decimal.nullable() });
export const order_book_levels = z.array(z.tuple([positive, positive])).max(5);
const levels = order_book_levels.min(1);
const observation = z.strictObject({ url: z.url(), retrieved_at_ms: time, known_at_ms: known_at_ms.unwrap().nullable(),
  observed_after_cutoff: z.boolean(), source_after_cutoff: z.boolean().nullable(), untrusted: z.literal(true) });
const spot_candle_identity = spot_candle_window.required().extend({
  research_tool: z.literal("get_spot_candles"), source: z.literal("binance_spot"),
  basis: z.literal("spot_trade_ohlcv"), symbol: spot_symbol, url: z.url(),
});
const spot_candle_observation = spot_candle_identity.extend({
  ...observation.omit({ known_at_ms: true, url: true }).shape,
  source_after_cutoff: z.literal(false),
  candles: z.array(market_candle).max(spot_candle_page_size),
  coverage: z.strictObject({ start_time_ms: market_timestamp, end_time_ms: market_timestamp,
    next_start_time_ms: market_timestamp.nullable(), missing_open_times_ms: z.array(market_timestamp).max(spot_candle_page_size) }),
}).refine(({ candles, coverage, retrieved_at_ms, observed_after_cutoff, ...window }) => {
  const page = get_spot_candle_page(window);
  if (window.known_at_ms > retrieved_at_ms || observed_after_cutoff !== (retrieved_at_ms > window.known_at_ms)
    || page.page_end <= page.start || coverage.start_time_ms !== page.start || coverage.end_time_ms !== page.page_end
    || coverage.next_start_time_ms !== page.next_start_time_ms) return false;
  if (!candles.every((bar, index) => bar.open_time_ms >= (candles[index - 1]?.close_time_ms ?? page.start)
    && bar.open_time_ms % page.duration === 0 && bar.close_time_ms === bar.open_time_ms + page.duration
    && bar.close_time_ms <= page.page_end)) return false;
  const missing = get_missing_spot_candle_opens(page, candles);
  return missing.length === coverage.missing_open_times_ms.length && missing.every((open, i) => open === coverage.missing_open_times_ms[i]);
}, "Inconsistent spot candle coverage");
const public_market_error = z.enum(["source_unavailable", "invalid_response", "symbol_unavailable", "timeout"]);
export const spot_candle_failure = spot_candle_identity.extend({ attempted_at_ms: time,
  error: z.enum([...public_market_error.options, "future_cutoff", "no_closed_bars"]) });
export const public_market_result = z.union([
  spot_candle_observation,
  spot_candle_failure,
  observation.extend({ research_tool: z.literal("compare_perpetuals"), source: z.literal("bybit_linear"), server_time_ms: time,
    ranked_by_24h_change_desc: z.array(ticker), missing_symbols: z.array(symbol) }),
  observation.extend({ research_tool: z.literal("get_order_book"), source: z.literal("bybit_linear"), symbol,
    generated_at_ms: time, matching_engine_at_ms: time.nullable(), bids: levels, asks: levels }),
  observation.extend({ research_tool: z.literal("get_spot_order_book"), source: z.literal("binance_spot"), symbol: spot_symbol,
    generated_at_ms: z.null(), source_after_cutoff: z.null(), last_update_id: z.int().nonnegative(),
    bids: order_book_levels, asks: order_book_levels, spread_quote: unsigned.nullable() }),
  observation.extend({ research_tool: z.literal("get_bitcoin_blocks"), source: z.literal("blockstream_bitcoin_mainnet"),
    blocks: z.array(z.strictObject({ hash: z.string().regex(/^[a-f0-9]{64}$/), height: z.int().nonnegative(),
      header_time_ms: time, transaction_count: z.int().positive(), size_bytes: z.int().positive(), weight_units: z.int().positive() })).min(1) }),
  z.strictObject({ research_tool: z.enum(Object.keys(public_market_catalog) as (keyof Catalog)[]).exclude(["get_spot_candles"]),
    url: z.url(), attempted_at_ms: time, error: public_market_error }),
]);

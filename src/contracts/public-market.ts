import { z } from "zod";
import { candle_interval_ms, market_candle, market_timestamp } from "./market.js";

const spot_interval_ms = {
  "1s": 1000, "1m": 60_000, "3m": 180_000, "5m": 300_000, "15m": candle_interval_ms["15m"],
  "30m": 1_800_000, "1h": candle_interval_ms["1h"], "2h": 7_200_000, "4h": candle_interval_ms["4h"],
  "6h": 21_600_000, "8h": 28_800_000, "12h": 43_200_000, "1d": candle_interval_ms["1d"],
};
const spot_interval = z.enum(Object.keys(spot_interval_ms) as (keyof typeof spot_interval_ms)[]);
const day = candle_interval_ms["1d"];
const fixed_interval_ms = { ...spot_interval_ms, "3d": 3 * day, "1w": 7 * day };
const mark_interval = z.enum([...spot_interval.options, "3d", "1w", "1month"]);
const candle_page_size = 100;
const unix_ms = z.int().nonnegative();
const candle_window = z.strictObject({
  start_time_ms: unix_ms.describe("Requested window start in UTC Unix ms. A candle must open at or after it."),
  end_time_ms: unix_ms.optional().describe("Requested window end in UTC Unix ms. Defaults to known_at_ms. A candle must end by both."),
  known_at_ms: unix_ms.describe("Decision cutoff in UTC Unix ms. Required and cannot be in the future."),
});

function get_candle_boundary(time_ms: number, interval: z.infer<typeof mark_interval>, next = false) {
  if (interval === "1month") {
    const date = new Date(time_ms);
    date.setUTCDate(1);
    date.setUTCHours(0, 0, 0, 0);
    return next ? date.setUTCMonth(date.getUTCMonth() + 1) : date.getTime();
  }
  const duration = fixed_interval_ms[interval];
  // Backpack's weekly bars open Monday. Its historical 3d grid has a one-day epoch offset.
  const offset = interval === "1w" ? 4 * day : interval === "3d" ? day : 0;
  return (Math.floor((time_ms - offset) / duration) + Number(next)) * duration + offset;
}

export function get_candle_page({ interval, start_time_ms, end_time_ms, known_at_ms }:
  z.infer<typeof candle_window> & { interval: z.infer<typeof mark_interval> }) {
  const cutoff = Math.min(end_time_ms ?? known_at_ms, known_at_ms);
  const boundaries = new Map<number, number>();
  if (start_time_ms >= cutoff) return { start: start_time_ms, page_end: start_time_ms, next_start_time_ms: null, boundaries };
  const floor = get_candle_boundary(start_time_ms, interval);
  const start = floor === start_time_ms ? floor : get_candle_boundary(start_time_ms, interval, true);
  let page_end = start;
  let next_end = get_candle_boundary(page_end, interval, true);
  while (next_end <= cutoff && boundaries.size < candle_page_size) {
    boundaries.set(page_end, next_end);
    page_end = next_end;
    next_end = get_candle_boundary(page_end, interval, true);
  }
  return { start, page_end, next_start_time_ms: next_end <= cutoff ? page_end : null, boundaries };
}

export function get_missing_candle_opens(page: ReturnType<typeof get_candle_page>, candles: readonly { open_time_ms: number }[]) {
  const present = new Set<number>(candles.map(bar => bar.open_time_ms));
  return [...page.boundaries.keys()].filter(open => !present.has(open));
}

const symbol = z.string().regex(/^[A-Z0-9]+USDT$/).describe("Public Bybit linear perpetual symbol, e.g. BTCUSDT.");
const spot_symbol = z.string().regex(/^[\p{L}\p{N}]+$/u).describe("Exact Binance spot pair symbol, e.g. BTCUSDT or ETHBTC.");
const mark_symbol = z.string().regex(/^[\p{L}\p{N}][\p{L}\p{N}._-]*_PERP$/u).describe("Exact Backpack perpetual symbol, e.g. BTC_USDC_PERP.");
const spot_candle_window = z.strictObject({ interval: spot_interval.describe("Fixed Binance spot interval on UTC boundaries."), ...candle_window.shape });
const mark_candle_window = z.strictObject({ interval: mark_interval.describe("Backpack candle interval on its UTC boundaries."), ...candle_window.shape });
const time = z.int().positive();
const known_at_ms = z.int().nonnegative().optional().describe("Decision cutoff in Unix ms. Reads latest data only. Later retrieval is hindsight.");
export const bitcoin_source_labels = {
  get_bitcoin_blocks: "查询比特币区块统计",
  get_bitcoin_mempool: "查询比特币待确认交易",
  get_bitcoin_fees: "查询比特币确认费率估计",
};
export const public_market_catalog = {
  compare_perpetuals: [z.strictObject({ symbols: z.array(symbol).min(1), known_at_ms }),
    "Compare Bybit USDT perpetuals in one ticker response. Current funding rate as a fraction per stated interval (not settled), open interest in base units and USDT value as reported, ranked by 24h fractional price change. Check missing symbols, null fields and server time."],
  get_order_book: [z.strictObject({ symbol, known_at_ms }),
    "Read Bybit USDT perpetual order book depth. Up to five bid and ask levels [USDT price, base quantity]. Snapshot only, not executable liquidity."],
  get_spot_order_book: [z.strictObject({ symbol: spot_symbol, known_at_ms }),
    "Read the latest Binance spot order book from the official market-data-only API. Up to five resting levels per side [quote price, base quantity], best first. Spread is ask minus bid in quote units and is null if a side is empty. Levels are displayed orders, not fills or candle closes. The source supplies an update ID, not a snapshot time. Pass the user's decision cutoff and report later retrieval as hindsight."],
  get_spot_candles: [spot_candle_window.extend({ symbol: spot_symbol }),
    "Read past closed Binance spot trade candles (OHLC and base-asset volume) from the official public API. Specify the pair, UTC range start, interval and decision cutoff. Only whole candles ending by both the requested end and cutoff are included. Page forward with coverage.next_start_time_ms, keeping end and cutoff. Check missing opens. For historical books or resting orders this data provides no evidence."],
  get_mark_candles: [mark_candle_window.extend({ symbol: mark_symbol }),
    "Read past closed Backpack perpetual Mark price candles from the official public API. Prices use the market's quote asset; volume is from venue trades. Specify the exact perpetual symbol, interval, UTC range start and decision cutoff. Check missing opens and coverage.next_start_time_ms. For cross-venue comparison keep the same end and cutoff, align UTC closes and retain distinct price bases and quote assets."],
  get_bitcoin_mempool: [z.strictObject({ known_at_ms }),
    "Read current Bitcoin mainnet congestion from Blockstream's mempool. Unconfirmed transaction count, virtual size in vB and total pending fees in satoshis. Node-local snapshot only."],
  get_bitcoin_fees: [z.strictObject({ known_at_ms }),
    "Read Blockstream Bitcoin mainnet fee rate estimates in sat/vB for confirmation targets of 1, 3 and 6 blocks. Current estimates only, with no confirmation guarantee."],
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
const mark_candle_identity = mark_candle_window.required().extend({
  research_tool: z.literal("get_mark_candles"), source: z.literal("backpack_perpetual"),
  basis: z.literal("perpetual_mark_ohlc"), symbol: mark_symbol, url: z.url(),
});
const candle_observation = z.strictObject({
  ...observation.omit({ known_at_ms: true, url: true }).shape,
  ...candle_window.required().shape, interval: mark_interval,
  source_after_cutoff: z.literal(false),
  candles: z.array(market_candle).max(candle_page_size),
  coverage: z.strictObject({ start_time_ms: market_timestamp, end_time_ms: market_timestamp,
    next_start_time_ms: market_timestamp.nullable(), missing_open_times_ms: z.array(market_timestamp).max(candle_page_size) }),
});
function has_candle_coverage({ candles, coverage, retrieved_at_ms, observed_after_cutoff, ...window }: z.infer<typeof candle_observation>) {
  const page = get_candle_page(window);
  if (window.known_at_ms > retrieved_at_ms || observed_after_cutoff !== (retrieved_at_ms > window.known_at_ms)
    || !page.boundaries.size || coverage.start_time_ms !== page.start || coverage.end_time_ms !== page.page_end
    || coverage.next_start_time_ms !== page.next_start_time_ms) return false;
  if (!candles.every((bar, index) => bar.open_time_ms >= (candles[index - 1]?.close_time_ms ?? page.start)
    && bar.close_time_ms === page.boundaries.get(bar.open_time_ms))) return false;
  const missing = get_missing_candle_opens(page, candles);
  return missing.length === coverage.missing_open_times_ms.length && missing.every((open, i) => open === coverage.missing_open_times_ms[i]);
}
const spot_candle_observation = candle_observation.extend(spot_candle_identity.shape).refine(has_candle_coverage, "Inconsistent candle coverage");
const mark_candle_observation = candle_observation.extend({ ...mark_candle_identity.shape,
  quote_asset: z.string().min(1), base_asset: z.string().min(1), volume_basis: z.literal("perpetual_trades"),
}).refine(has_candle_coverage, "Inconsistent candle coverage");
const public_market_error = z.enum(["source_unavailable", "invalid_response", "symbol_unavailable", "timeout"]);
const candle_failure = { attempted_at_ms: time, error: z.enum([...public_market_error.options, "future_cutoff", "no_closed_bars"]) };
export type CandleReadError = z.infer<typeof candle_failure.error>;
export const bitcoin_tool = z.enum(Object.keys(bitcoin_source_labels) as (keyof typeof bitcoin_source_labels)[]);
export const bitcoin_result = z.union([
  observation.extend({ research_tool: z.literal("get_bitcoin_mempool"), source: z.literal("blockstream_bitcoin_mainnet"),
    source_after_cutoff: z.null(), generated_at_ms: z.null(), unconfirmed_transactions: z.int().nonnegative(),
    virtual_size_vbytes: z.int().nonnegative(), total_fee_sat: z.int().nonnegative() }),
  observation.extend({ research_tool: z.literal("get_bitcoin_fees"), source: z.literal("blockstream_bitcoin_mainnet"),
    source_after_cutoff: z.null(), generated_at_ms: z.null(),
    estimated_sat_per_vbyte_by_target_blocks: z.strictObject({ "1": positive, "3": positive, "6": positive }) }),
  observation.extend({ research_tool: z.literal("get_bitcoin_blocks"), source: z.literal("blockstream_bitcoin_mainnet"),
    blocks: z.array(z.strictObject({ hash: z.string().regex(/^[a-f0-9]{64}$/), height: z.int().nonnegative(),
      header_time_ms: time, transaction_count: z.int().positive(), size_bytes: z.int().positive(), weight_units: z.int().positive() })).min(1) }),
  z.strictObject({ research_tool: bitcoin_tool, url: z.url(), attempted_at_ms: time, error: public_market_error }),
]);
export const public_market_result = z.union([
  bitcoin_result,
  spot_candle_observation,
  spot_candle_identity.extend(candle_failure),
  mark_candle_observation,
  mark_candle_identity.extend(candle_failure),
  observation.extend({ research_tool: z.literal("compare_perpetuals"), source: z.literal("bybit_linear"), server_time_ms: time,
    ranked_by_24h_change_desc: z.array(ticker), missing_symbols: z.array(symbol) }),
  observation.extend({ research_tool: z.literal("get_order_book"), source: z.literal("bybit_linear"), symbol,
    generated_at_ms: time, matching_engine_at_ms: time.nullable(), bids: levels, asks: levels }),
  observation.extend({ research_tool: z.literal("get_spot_order_book"), source: z.literal("binance_spot"), symbol: spot_symbol,
    generated_at_ms: z.null(), source_after_cutoff: z.null(), last_update_id: z.int().nonnegative(),
    bids: order_book_levels, asks: order_book_levels, spread_quote: unsigned.nullable() }),
  z.strictObject({ research_tool: z.enum(Object.keys(public_market_catalog) as (keyof Catalog)[]).exclude(["get_spot_candles", "get_mark_candles", ...bitcoin_tool.options]),
    url: z.url(), attempted_at_ms: time, error: public_market_error }),
]);

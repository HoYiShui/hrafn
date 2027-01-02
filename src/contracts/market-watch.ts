import { Decimal } from "decimal.js";
import { z } from "zod";
import { decimal } from "./facts.js";
import { candle_interval_ms, candles_result } from "./market.js";
import { candle_close_trigger, instant, positive_price, watch_instrument } from "./watch.js";

export const market_watch_slot_ms = 60_000;
export const market_watch_candle_count = 3;
export const candle_query = candle_close_trigger.extend({ as_of_ms: instant });
export type CandleQuery = z.infer<typeof candle_query>;
const book_query = z.strictObject({ kind: z.literal("price_cross"), instrument: watch_instrument, as_of_ms: instant });
type BookQuery = z.infer<typeof book_query>;
export const market_watch_query = z.discriminatedUnion("kind", [candle_query, book_query]);

export interface MarketWatchSource {
  get_candles(args: Pick<CandleQuery, "instrument" | "interval" | "as_of_ms"> & { limit: typeof market_watch_candle_count }, signal: AbortSignal): Promise<unknown>;
  get_market_snapshot(args: Pick<BookQuery, "instrument">, signal: AbortSignal): Promise<unknown>;
}

const identity = z.object({ venue: z.literal("hyperliquid"), network: z.literal("MAINNET"),
  instrument_type: z.literal("perpetual"), instrument: watch_instrument, observed_at_ms: instant });
const candle = z.strictObject({ open_time_ms: instant, close_time_ms: instant, open: positive_price, high: positive_price,
  low: positive_price, close: positive_price, volume: decimal.refine(value => !value.startsWith("-")) });
const historical_candle = candle.refine(({ low, high, open, close }) => {
  const floor = new Decimal(low);
  const ceiling = new Decimal(high);
  return floor.lte(open) && floor.lte(close) && ceiling.gte(open) && ceiling.gte(close);
});
const closed_candle = identity.extend({ kind: z.literal("candles"), basis: z.literal("perpetual_trade_ohlcv"),
  status: z.literal("current"), interval: candle_query.shape.interval, as_of_ms: instant,
  requested_count: z.literal(1), source_time_ms: instant, candles: z.tuple([candle]),
  missing_count: z.literal(0), forming_excluded: z.literal(false),
  previous_candles: z.array(historical_candle).min(1).max(market_watch_candle_count - 1).optional() });
const partial_candle_read = z.looseObject({ status: z.literal("missing"), source_time_ms: instant });
export const unknown_market_sample = z.strictObject({ status: z.literal("unknown"),
  reason: z.enum(["missed_slot", "source_unavailable", "request_failed", "no_fresh_data", "invalid_sample"]) });
const current_book = z.object({ status: z.literal("current"), observed_at_ms: instant, source_time_ms: instant,
  best_bid: z.object({ price: positive_price }) });
const book_snapshot = identity.extend({ kind: z.literal("market_snapshot"), basis: z.literal("perpetual_asset_context_and_l2"),
  status: z.literal("observed"), book: current_book });
export const bid_sample = identity.extend({ kind: z.literal("best_bid"), status: z.literal("current"),
  source_time_ms: instant, price: positive_price });
export type BestBidSample = z.infer<typeof bid_sample>;
export const market_watch_sample = z.union([closed_candle, bid_sample, unknown_market_sample]);
export type MarketWatchSample = z.infer<typeof market_watch_sample>;
const close_leg = z.strictObject({ query: candle_query, sample: z.union([closed_candle, unknown_market_sample]) });
export const combined_close_sample = z.strictObject({ kind: z.literal("candle_close_all"), status: z.enum(["current", "unknown"]),
  observed_at_ms: instant.nullable(), legs: z.tuple([close_leg, close_leg]) });
export type CombinedCloseSample = z.infer<typeof combined_close_sample>;
export const cross_interval_close_sample = combined_close_sample.extend({ kind: z.literal("cross_interval_close") });
export type CrossIntervalCloseSample = z.infer<typeof cross_interval_close_sample>;

export function parse_watch_candle_read(query: CandleQuery, result: unknown): MarketWatchSample {
  // A partial read can still establish the slot close. Validate its window before taking the contiguous suffix.
  const partial = partial_candle_read.safeParse(result);
  const response = candles_result.safeParse(partial.success && partial.data.source_time_ms === query.as_of_ms
    ? { ...partial.data, status: "current" } : result);
  if (!response.success) return { status: "unknown", reason: "invalid_sample" };
  const value = response.data;
  if (value.instrument !== query.instrument || value.interval !== query.interval || value.as_of_ms !== query.as_of_ms
    || value.requested_count !== market_watch_candle_count) return { status: "unknown", reason: "invalid_sample" };
  if (value.status !== "current") return { status: "unknown", reason: "no_fresh_data" };
  const bar = value.candles.at(-1);
  if (!bar || value.forming_excluded || bar.close_time_ms !== query.as_of_ms) return { status: "unknown", reason: "invalid_sample" };
  const previous_candles: typeof value.candles = [];
  let next_open = bar.open_time_ms;
  for (const previous of value.candles.slice(0, -1).reverse()) {
    if (previous.close_time_ms !== next_open) break;
    previous_candles.unshift(previous);
    next_open = previous.open_time_ms;
  }
  return parse_watch_candle(query, { ...value, requested_count: 1, missing_count: 0, candles: [bar],
    ...(previous_candles.length > 0 && { previous_candles }) });
}

export function parse_watch_candle(query: CandleQuery, result: unknown): MarketWatchSample {
  const response = closed_candle.safeParse(result);
  if (!response.success) {
    const unavailable = z.object({ status: z.enum(["missing", "stale", "unavailable"]) }).safeParse(result);
    return { status: "unknown", reason: unavailable.success ? "no_fresh_data" : "invalid_sample" };
  }
  const value = response.data;
  const [bar] = value.candles;
  const duration = candle_interval_ms[query.interval];
  if (value.instrument !== query.instrument || value.interval !== query.interval || value.as_of_ms !== query.as_of_ms
    || value.source_time_ms !== query.as_of_ms || bar.close_time_ms !== query.as_of_ms
    || bar.open_time_ms !== bar.close_time_ms - duration || query.as_of_ms % duration !== 0
    || value.observed_at_ms < query.as_of_ms) return { status: "unknown", reason: "invalid_sample" };
  const history = value.previous_candles ?? [];
  if (!history.every((previous, index) => {
    const close = bar.open_time_ms - (history.length - 1 - index) * duration;
    return previous.close_time_ms === close && previous.open_time_ms === close - duration;
  })) return { status: "unknown", reason: "invalid_sample" };
  return value;
}

export function parse_watch_bid(query: BookQuery, result: unknown): MarketWatchSample {
  const response = book_snapshot.safeParse(result);
  if (!response.success) return { status: "unknown", reason: "no_fresh_data" };
  const { venue, network, instrument, instrument_type, observed_at_ms, book } = response.data;
  if (instrument !== query.instrument || book.source_time_ms > book.observed_at_ms || book.observed_at_ms > observed_at_ms) {
    return { status: "unknown", reason: "invalid_sample" };
  }
  return { kind: "best_bid", status: "current", venue, network, instrument, instrument_type,
    observed_at_ms: book.observed_at_ms, source_time_ms: book.source_time_ms, price: book.best_bid.price };
}

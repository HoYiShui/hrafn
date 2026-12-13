import { z } from "zod";
import { decimal } from "./facts.js";
import { candle_close_trigger, instant, positive_price, watch_instrument } from "./watch.js";

export const market_watch_slot_ms = 60_000;
export const candle_interval_ms = { "1h": 3_600_000, "4h": 14_400_000, "1d": 86_400_000 };
export const candle_query = candle_close_trigger.extend({ as_of_ms: instant });
type CandleQuery = z.infer<typeof candle_query>;
const book_query = z.strictObject({ kind: z.literal("price_cross"), instrument: watch_instrument, as_of_ms: instant });
type BookQuery = z.infer<typeof book_query>;
export const market_watch_query = z.discriminatedUnion("kind", [candle_query, book_query]);

export interface MarketWatchSource {
  get_candles(args: Pick<CandleQuery, "instrument" | "interval" | "as_of_ms"> & { limit: 1 }, signal: AbortSignal): Promise<unknown>;
  get_market_snapshot(args: Pick<BookQuery, "instrument">, signal: AbortSignal): Promise<unknown>;
}

const identity = z.object({ venue: z.literal("hyperliquid"), network: z.literal("MAINNET"),
  instrument_type: z.literal("perpetual"), instrument: watch_instrument, observed_at_ms: instant });
const candle = z.strictObject({ open_time_ms: instant, close_time_ms: instant, open: positive_price, high: positive_price,
  low: positive_price, close: positive_price, volume: decimal.refine(value => !value.startsWith("-")) });
const closed_candle = identity.extend({ kind: z.literal("candles"), basis: z.literal("perpetual_trade_ohlcv"),
  status: z.literal("current"), interval: candle_query.shape.interval, as_of_ms: instant,
  requested_count: z.literal(1), source_time_ms: instant, candles: z.tuple([candle]),
  missing_count: z.literal(0), forming_excluded: z.literal(false) });
export const unknown_market_sample = z.strictObject({ status: z.literal("unknown"),
  reason: z.enum(["missed_slot", "source_unavailable", "request_failed", "no_fresh_data", "invalid_sample"]) });
const current_book = z.object({ status: z.literal("current"), observed_at_ms: instant, source_time_ms: instant,
  best_bid: z.object({ price: positive_price }) });
const book_snapshot = identity.extend({ kind: z.literal("market_snapshot"), basis: z.literal("perpetual_asset_context_and_l2"),
  status: z.literal("observed"), book: current_book });
const bid_sample = identity.extend({ kind: z.literal("best_bid"), status: z.literal("current"),
  source_time_ms: instant, price: positive_price });
export const market_watch_sample = z.union([closed_candle, bid_sample, unknown_market_sample]);
export type MarketWatchSample = z.infer<typeof market_watch_sample>;

export function parse_watch_candle(query: CandleQuery, result: unknown): MarketWatchSample {
  const response = closed_candle.safeParse(result);
  if (!response.success) {
    const unavailable = z.object({ status: z.enum(["missing", "stale", "unavailable"]) }).safeParse(result);
    return { status: "unknown", reason: unavailable.success ? "no_fresh_data" : "invalid_sample" };
  }
  const value = response.data;
  const [bar] = value.candles;
  if (value.instrument !== query.instrument || value.interval !== query.interval || value.as_of_ms !== query.as_of_ms
    || value.source_time_ms !== query.as_of_ms || bar.close_time_ms !== query.as_of_ms
    || bar.open_time_ms !== bar.close_time_ms - candle_interval_ms[query.interval]
    || value.observed_at_ms < query.as_of_ms) return { status: "unknown", reason: "invalid_sample" };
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

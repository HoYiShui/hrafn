import { z } from "zod";
import { decimal } from "./facts.js";
import { parse_timestamp_ms } from "./parsers.js";
import type { TimestampMs } from "./protocols.js";

export const market_instrument = z.enum(["BTC", "ETH", "SOL"]);
export const candle_interval = z.enum(["15m", "1h", "4h", "1d"]);
export const candle_interval_ms = { "15m": 900_000, "1h": 3_600_000, "4h": 14_400_000, "1d": 86_400_000 };
const max_candles = 100;
export const default_candle_count = 20;
export const book_stale_after_ms = 30_000;
const count = z.int().positive().max(max_candles);
const unix_ms = z.int().nonnegative();
export const market_timestamp = unix_ms.pipe(z.custom<TimestampMs>(value => parse_timestamp_ms(value).kind === "ok"));

export const candles_args = z.strictObject({ instrument: market_instrument, interval: candle_interval,
  limit: count.optional(), as_of_ms: unix_ms.optional() });
export const market_snapshot_args = z.strictObject({ instrument: market_instrument });
export type MarketArgsByName = {
  get_candles: z.infer<typeof candles_args>;
  get_market_snapshot: z.infer<typeof market_snapshot_args>;
};

export const market_catalog = {
  get_candles: [candles_args, "Read closed Hyperliquid MAINNET perpetual trade-price candles for BTC, ETH or SOL. "
    + "Use UTC epoch milliseconds for as_of_ms when the user asks for a cutoff. Defaults to now and 20 bars. Maximum 100 bars."],
  get_market_snapshot: [market_snapshot_args, "Read the current Hyperliquid MAINNET perpetual mark, oracle, funding rate, "
    + "open interest and available top of book for BTC, ETH or SOL. Use only for current observations. Report missing or stale data."],
} as const;

export function is_market_tool(name: string): name is keyof MarketArgsByName {
  return name === "get_candles" || name === "get_market_snapshot";
}

export function get_candle_window(as_of_ms: number, interval: z.infer<typeof candle_interval>, limit: number) {
  const duration = candle_interval_ms[interval];
  const end = as_of_ms - as_of_ms % duration;
  return { duration, start: Math.max(0, end - duration * limit), end };
}

const failure = z.enum(["request_failed", "invalid_response"]);
const identity = z.strictObject({ venue: z.literal("hyperliquid"), network: z.literal("MAINNET"),
  instrument: market_instrument, instrument_type: z.literal("perpetual"), observed_at_ms: market_timestamp });
export const public_market_identity = { venue: "hyperliquid", network: "MAINNET", instrument_type: "perpetual" } as const;

export const positive_market_decimal = decimal.refine(value => !value.startsWith("-") && /[1-9]/.test(value));
export const nonnegative_market_decimal = decimal.refine(value => !value.startsWith("-"));
export const market_candle = z.strictObject({ open_time_ms: market_timestamp, close_time_ms: market_timestamp,
  open: positive_market_decimal, high: positive_market_decimal, low: positive_market_decimal, close: positive_market_decimal,
  volume: nonnegative_market_decimal });
const candle_response = identity.extend({ kind: z.literal("candles"), basis: z.literal("perpetual_trade_ohlcv"),
  interval: candle_interval, as_of_ms: market_timestamp, requested_count: count });
export const candles_result = z.discriminatedUnion("status", [
  candle_response.extend({ status: z.literal("unavailable"),
    reason: z.enum(["disabled", "future_cutoff", ...failure.options]), source_time_ms: z.null() }),
  candle_response.extend({ status: z.enum(["current", "stale", "missing"]),
    candles: z.array(market_candle).max(max_candles), forming_excluded: z.boolean(),
    missing_count: z.int().nonnegative().max(max_candles), source_time_ms: market_timestamp.nullable() }),
]).refine(value => {
  if (value.status === "unavailable") {
    return value.reason === "disabled" || (value.reason === "future_cutoff") === (value.as_of_ms > value.observed_at_ms);
  }
  const { as_of_ms, interval, requested_count, observed_at_ms, candles, source_time_ms } = value;
  const { start, end, duration } = get_candle_window(as_of_ms, interval, requested_count);
  const latest = candles.at(-1)?.close_time_ms ?? null;
  return as_of_ms <= observed_at_ms && source_time_ms === latest && value.forming_excluded === (as_of_ms !== end)
    && value.missing_count === requested_count - candles.length
    && value.status === (latest === null ? "missing" : latest === end ? "current" : "stale")
    && candles.every((bar, index) => bar.open_time_ms >= (candles[index - 1]?.close_time_ms ?? start)
      && bar.open_time_ms % duration === 0 && bar.close_time_ms === bar.open_time_ms + duration && bar.close_time_ms <= end);
}, "Inconsistent candle window");

const component = z.strictObject({ observed_at_ms: market_timestamp, source_time_ms: z.null() });
const missing_component = component.extend({ status: z.literal("missing"), reason: z.enum(["no_data", ...failure.options]) });
export const market_context_fields = z.strictObject({ mark_price: positive_market_decimal.nullable(),
  oracle_price: positive_market_decimal.nullable(), funding_rate: decimal.nullable(), open_interest: nonnegative_market_decimal.nullable() });
const market_context = z.discriminatedUnion("status", [missing_component,
  component.extend({ status: z.literal("source_time_unknown"), ...market_context_fields.shape }),
]);
const level = z.strictObject({ price: positive_market_decimal, quantity: positive_market_decimal });
const order_book = z.discriminatedUnion("status", [missing_component,
  component.extend({ status: z.enum(["current", "stale"]), source_time_ms: market_timestamp,
    best_bid: level.nullable(), best_ask: level.nullable() }),
]);
const snapshot_response = identity.extend({ kind: z.literal("market_snapshot"), basis: z.literal("perpetual_asset_context_and_l2") });
export const market_snapshot_result = z.discriminatedUnion("status", [
  snapshot_response.extend({ status: z.literal("unavailable"), reason: z.literal("disabled") }),
  snapshot_response.extend({ status: z.literal("observed"), asset_context: market_context, book: order_book }),
]).refine(value => {
  if (value.status === "unavailable") return true;
  const { asset_context, book, observed_at_ms } = value;
  if (asset_context.observed_at_ms > observed_at_ms || book.observed_at_ms > observed_at_ms) return false;
  if (asset_context.status !== "missing" && asset_context.mark_price === null && asset_context.oracle_price === null
    && asset_context.funding_rate === null && asset_context.open_interest === null) return false;
  return book.status === "missing" || ((book.best_bid !== null || book.best_ask !== null)
    && book.source_time_ms <= book.observed_at_ms
    && book.status === (observed_at_ms - book.source_time_ms > book_stale_after_ms ? "stale" : "current"));
}, "Inconsistent market snapshot times or availability");

export const public_market_result = z.union([candles_result, market_snapshot_result]);
export type MarketResultByName = {
  get_candles: z.infer<typeof candles_result>;
  get_market_snapshot: z.infer<typeof market_snapshot_result>;
};
export const market_tool = z.discriminatedUnion("tool_name", [
  z.object({ tool_name: z.literal("get_candles"), args: candles_args }),
  z.object({ tool_name: z.literal("get_market_snapshot"), args: market_snapshot_args }),
]);
export type MarketTool = z.infer<typeof market_tool>;

export function parse_market_result(request: MarketTool, value: unknown) {
  const result = request.tool_name === "get_candles" ? candles_result.parse(value) : market_snapshot_result.parse(value);
  if (result.instrument !== request.args.instrument || (request.tool_name === "get_candles" && (result.kind !== "candles"
    || result.interval !== request.args.interval || result.requested_count !== (request.args.limit ?? default_candle_count)
    || (request.args.as_of_ms !== undefined && result.as_of_ms !== request.args.as_of_ms)))) {
    throw new Error("Mismatched market result");
  }
  return result;
}

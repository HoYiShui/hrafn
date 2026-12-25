import { isLosslessNumber, type LosslessNumber } from "lossless-json";
import { z } from "zod";
import { market_candle, market_instrument, market_timestamp, nonnegative_market_decimal,
  positive_market_decimal } from "../../../contracts/market.js";
import { Finance } from "../wire.js";

export const native_number = z.custom<LosslessNumber>(isLosslessNumber);
export const native_time = native_number.transform(value => value.value)
  .pipe(z.string().regex(/^\d{1,16}$/)).transform(Number).pipe(market_timestamp);
export const native_bar = z.object({ s: market_instrument, i: z.string(), t: native_time, T: native_time,
  o: positive_market_decimal, h: positive_market_decimal, l: positive_market_decimal, c: positive_market_decimal,
  v: nonnegative_market_decimal });

type NativeBar = z.infer<typeof native_bar>;
export type MarketCandle = z.infer<typeof market_candle>;

export function has_valid_candle_prices(bar: NativeBar): boolean {
  const low = new Finance(bar.l);
  const high = new Finance(bar.h);
  return low.lte(high) && low.lte(bar.o) && low.lte(bar.c) && high.gte(bar.o) && high.gte(bar.c);
}

export function build_candle(bar: NativeBar): MarketCandle {
  return { open_time_ms: bar.t, close_time_ms: market_timestamp.parse(bar.T + 1),
    open: bar.o, high: bar.h, low: bar.l, close: bar.c, volume: bar.v };
}

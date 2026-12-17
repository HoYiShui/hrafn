import { Decimal } from "decimal.js";
import type { MarketResultByName } from "../contracts/market.js";

// Market decimals allow up to 64 digits on either side of the decimal point.
const CandleDecimal = Decimal.clone({ precision: 160 });
const ema20_seed_count = 20;
const ema20_candle_count = ema20_seed_count + 1;

export const ema20_instructions = " For EMA20, request get_candles with limit 21 for the requested instrument, interval and cutoff. "
  + "Quote the matching tool result's ema20.value and report its window_end_ms as the UTC close. "
  + "If ema20 is absent, report that the value could not be verified. Never calculate it yourself or present a historical cutoff as current.";

export function build_candle_display_for_model(result: MarketResultByName["get_candles"]) {
  // The validated result has sorted, aligned, non-overlapping bars within the requested window.
  if (result.status !== "current" || result.missing_count !== 0 || result.requested_count !== ema20_candle_count) return result;
  const { candles } = result;
  const first = candles[0]!;
  const last = candles[ema20_seed_count]!;
  const seed = candles.slice(0, ema20_seed_count).reduce((sum, bar) => sum.plus(bar.close), new CandleDecimal(0))
    .dividedBy(ema20_seed_count);
  const value = seed.plus(new CandleDecimal(last.close).minus(seed).times(2).dividedBy(ema20_candle_count));
  return { ...result, ema20: { method: "sma20_then_ema_2_over_21", seed_sma20: seed.toFixed(),
    value: value.toFixed(2, Decimal.ROUND_HALF_UP), window_start_ms: first.open_time_ms, window_end_ms: last.close_time_ms } };
}

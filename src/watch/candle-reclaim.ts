import { Decimal } from "decimal.js";
import { z } from "zod";
import { candle_query, market_watch_sample, parse_watch_candle, type MarketWatchSample } from "../contracts/market-watch.js";
import { candle_reclaim_trigger, instant, type CandleReclaim } from "../contracts/watch.js";

export const reclaim_dispositions = ["triggered", "no_reclaim", "cooldown"] as const;
type Candle = Extract<MarketWatchSample, { kind: "candles" }>["candles"][number];

export function evaluate_candle_reclaim(trigger: CandleReclaim, bar: Candle, cooldown_until_ms: number | null) {
  const low = new Decimal(bar.low);
  const high = new Decimal(bar.high);
  if (low.gt(bar.open) || low.gt(bar.close) || high.lt(bar.open) || high.lt(bar.close)) return "unknown";
  const open = new Decimal(bar.open).cmp(trigger.price);
  const close = new Decimal(bar.close).cmp(trigger.price);
  const matched = trigger.direction === "up" ? open >= 0 && low.lt(trigger.price) && close >= 0
    : open <= 0 && high.gt(trigger.price) && close <= 0;
  if (!matched) return "no_reclaim";
  return cooldown_until_ms !== null && bar.close_time_ms < cooldown_until_ms ? "cooldown" : "triggered";
}

export function format_reclaim_condition(trigger: CandleReclaim) {
  const { instrument, interval, price, direction, cooldown_ms } = trigger;
  const rule = direction === "up" ? `开盘 ≥ ${price}，最低 < ${price}，收盘 ≥ ${price}`
    : `开盘 ≤ ${price}，最高 > ${price}，收盘 ≤ ${price}`;
  const cooldown = cooldown_ms % 60_000 === 0 ? `${cooldown_ms / 60_000} 分钟` : `${cooldown_ms / 1000} 秒`;
  return `Hyperliquid 主网永续 ${instrument} ${interval} 同根${direction === "up" ? "跌破收回" : "冲高跌回"} · ${rule} · 冷却 ${cooldown}`;
}

const reclaim_check = z.looseObject({ trigger: candle_reclaim_trigger, query: candle_query, sample: market_watch_sample,
  disposition: z.enum([...reclaim_dispositions, "unknown"]), cooldown_until_ms: instant.nullable().optional() });

export function get_candle_reclaim_check(value: unknown) {
  const checked = reclaim_check.safeParse(value);
  if (!checked.success) return;
  const { trigger, query, sample, disposition, cooldown_until_ms } = checked.data;
  if (query.interval !== trigger.interval || query.instrument !== trigger.instrument) return;
  if (sample.status === "unknown") return disposition === "unknown" && cooldown_until_ms === undefined ? { ...checked.data, sample } : undefined;
  if (sample.kind !== "candles" || cooldown_until_ms === undefined || disposition === "unknown"
    || parse_watch_candle(query, sample).status !== "current"
    || evaluate_candle_reclaim(trigger, sample.candles[0], cooldown_until_ms) !== disposition) return;
  return { ...checked.data, sample };
}

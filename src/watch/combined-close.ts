import { Decimal } from "decimal.js";
import type { CombinedCloseSample, MarketWatchSample } from "../contracts/market-watch.js";
import type { CandleCloseAll } from "../contracts/watch.js";

export const close_condition_symbols = { gt: ">", gte: "≥", lt: "<", lte: "≤", eq: "=" } as const;

export function format_close_conditions({ conditions }: CandleCloseAll) {
  const { BTC, ETH } = conditions;
  return `BTC ${close_condition_symbols[BTC.operator]} ${BTC.price} 且 ETH ${close_condition_symbols[ETH.operator]} ${ETH.price}`;
}

export function get_close_leg(query: CombinedCloseSample["legs"][number]["query"], sample: MarketWatchSample): CombinedCloseSample["legs"][number] {
  return { query, sample: sample.status === "current" && sample.kind === "best_bid"
    ? { status: "unknown", reason: "invalid_sample" } : sample };
}

export function matches_close_price(close: string, { operator, price }: CandleCloseAll["conditions"]["BTC"]) {
  const comparison = new Decimal(close).cmp(price);
  switch (operator) {
    case "gt": return comparison > 0;
    case "gte": return comparison >= 0;
    case "lt": return comparison < 0;
    case "lte": return comparison <= 0;
    case "eq": return comparison === 0;
  }
}

export function evaluate_combined_close(trigger: CandleCloseAll, legs: CombinedCloseSample["legs"]) {
  const [{ query: { as_of_ms }, sample: btc }, { sample: eth }] = legs;
  const query = { kind: "candle_close_all", interval: trigger.interval, as_of_ms } as const;
  const sample: CombinedCloseSample = { kind: "candle_close_all", status: "unknown", observed_at_ms: null, legs };
  if (btc.status === "unknown" || eth.status === "unknown") return { query, sample, disposition: "unknown" };
  const matched = matches_close_price(btc.candles[0].close, trigger.conditions.BTC)
    && matches_close_price(eth.candles[0].close, trigger.conditions.ETH);
  return { query, sample: { ...sample, status: "current" as const, observed_at_ms: Math.max(btc.observed_at_ms, eth.observed_at_ms) },
    disposition: matched ? "triggered" : "not_matched" };
}

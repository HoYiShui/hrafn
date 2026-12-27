import type { DatabaseSync } from "node:sqlite";
import { Decimal } from "decimal.js";
import { z } from "zod";
import { api_principal, restore_user_message } from "../adapters/http/protocol.js";
import { candle_interval_ms } from "../contracts/market.js";
import type { MarketWatchSample } from "../contracts/market-watch.js";
import { instant, positive_price, type ChartRetest } from "../contracts/watch.js";

export function is_retest_line_valid(db: DatabaseSync, session_ref: string, trigger: ChartRetest) {
  if (!trigger.line) return true;
  const origin = db.prepare(`SELECT e.payload_json->>'$.text' input_text FROM inbox_events e
    JOIN conversation_scopes c ON c.id=e.scope_id AND c.kind='session' WHERE c.session_id=? AND e.id=?
      AND e.kind='user_message' AND e.source='http' AND e.principal_json=?`)
    .get(session_ref, trigger.line.event_ref, JSON.stringify(api_principal));
  if (typeof origin?.input_text !== "string") return false;
  const chart = restore_user_message(origin.input_text).discussion;
  const mark = chart?.annotations[trigger.line.annotation_index];
  return chart?.instrument === trigger.instrument && !!mark && "kind" in mark && mark.kind === "horizontal_line"
    && new Decimal(mark.price).eq(trigger.price);
}

const evidence = z.object({ record_ref: z.uuid(), price: positive_price, source_time_ms: instant });
const progress = z.discriminatedUnion("stage", [
  z.object({ stage: z.literal("waiting"), previous: evidence.optional() }),
  z.object({ stage: z.literal("touched"), touch: evidence }),
  z.object({ stage: z.literal("confirmed"), touch: evidence, close: evidence.extend({ volume: z.string() }) }),
  z.object({ stage: z.literal("interrupted"), interruption_ref: z.uuid(), previous: evidence.optional() }),
]);
type Progress = z.infer<typeof progress>;

export function get_retest_progress(baseline: string | null): Progress {
  return baseline === null ? { stage: "waiting" } : progress.parse(JSON.parse(baseline));
}

export function get_retest_query(trigger: ChartRetest, state: Progress, as_of_ms: number) {
  const { instrument, interval } = trigger;
  if (state.stage === "touched" && as_of_ms % candle_interval_ms[interval] === 0) {
    return { kind: "candle_close" as const, instrument, interval, as_of_ms };
  }
  return { kind: "price_cross" as const, instrument, as_of_ms };
}

const details = {
  waiting: "等待买一价触碰", touched: "已触碰，等待收盘", confirmed: "收盘已确认，等待回踩",
  interrupted: "采样中断，条件未知，恢复后重新等待触碰", invalidated: "条件已失效", retested: "已确认后回踩",
};

export function evaluate_retest(trigger: ChartRetest, state: Progress, sample: MarketWatchSample, skipped_slots: number,
  record_ref: string, resumed: boolean) {
  const result = (next: Progress | { stage: "invalidated" | "retested" }) => ({
    stage: next.stage, prior: state, next, detail: `${trigger.instrument} ${trigger.direction === "up" ? "向上" : "向下"} ${trigger.price} · ${trigger.interval} · ${details[next.stage]}`,
    disposition: next.stage === "retested" ? "triggered" : next.stage === "invalidated" ? "invalidated"
      : next.stage === "interrupted" ? "unknown" : "baseline",
    interruption: next.stage === "interrupted" && state.stage !== "interrupted",
  });
  const interruption_ref = state.stage === "interrupted" ? state.interruption_ref : record_ref;
  if (sample.status === "unknown") return result({ stage: "interrupted", interruption_ref });
  if (skipped_slots > 0) {
    // Keep the outage visible, but use a fresh post-gap bid as the new baseline.
    const previous = sample.kind === "best_bid" ? { record_ref, price: sample.price, source_time_ms: sample.source_time_ms } : undefined;
    return result({ stage: "interrupted", interruption_ref, previous });
  }
  const price = sample.kind === "candles" ? sample.candles[0].close : sample.price;
  const point = { record_ref, price, source_time_ms: sample.source_time_ms };
  const side = (value: string, line = trigger.price) => new Decimal(value).cmp(line) * (trigger.direction === "up" ? 1 : -1);
  if (sample.kind === "candles") {
    const { open, low, high } = sample.candles[0];
    if (state.stage !== "touched" || state.touch.source_time_ms >= point.source_time_ms
      || new Decimal(low).gt(open) || new Decimal(low).gt(price) || new Decimal(high).lt(open) || new Decimal(high).lt(price)) {
      return result({ stage: "interrupted", interruption_ref: record_ref });
    }
    const { volume } = sample.candles[0];
    const volume_met = trigger.min_close_volume === undefined || new Decimal(volume).gte(trigger.min_close_volume);
    return side(price) > 0 && volume_met ? result({ ...state, stage: "confirmed", close: { ...point, volume } })
      : result({ stage: "invalidated" });
  }
  if (state.stage === "waiting" || state.stage === "interrupted") {
    const previous = state.previous;
    if (resumed || (state.stage === "interrupted" && !previous)) return result({ stage: "waiting", previous: point });
    return side(price) === 0 || (previous && side(previous.price) < 0 && side(price) > 0)
      ? result({ stage: "touched", touch: point }) : result({ stage: "waiting", previous: point });
  }
  if (trigger.invalidation_price && side(price, trigger.invalidation_price) <= 0) return result({ stage: "invalidated" });
  return state.stage === "confirmed" && side(price) <= 0 ? result({ stage: "retested" }) : result(state);
}

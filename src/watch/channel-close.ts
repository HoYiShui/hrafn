import type { DatabaseSync } from "node:sqlite";
import { Decimal } from "decimal.js";
import type { z } from "zod";
import { api_principal, restore_user_message } from "../adapters/http/protocol.js";
import { candle_interval_ms } from "../contracts/market.js";
import type { SessionInput } from "../contracts/session.js";
import { parallel_channel } from "../contracts/session-dialogue.js";
import type { ChannelClose } from "../contracts/watch.js";

type Channel = z.infer<typeof parallel_channel>;

export function get_channel_source(db: DatabaseSync, input: SessionInput, trigger: ChannelClose) {
  const row = db.prepare(`SELECT e.payload_json->>'$.text' text FROM inbox_events e
    JOIN conversation_scopes c ON c.id=e.scope_id AND c.kind='session' AND c.session_id=?
    JOIN inbox_events a ON a.scope_id=e.scope_id AND a.id=? AND e.seq<=a.seq
    JOIN trading_sessions s ON s.id=c.session_id AND s.default_version_id=?
    JOIN system_versions v ON v.id=s.default_version_id AND v.created_at<=e.received_at
    WHERE e.id=? AND e.source='http' AND e.kind='user_message' AND e.principal_json=?
      AND s.route_json='{"channel":"http"}' AND (a.id=e.id OR e.semantic_status='processed')`)
    .get(input.session_ref, input.input_ref, input.version_ref, trigger.event_ref, JSON.stringify(api_principal));
  if (typeof row?.text !== "string") return;
  const chart = restore_user_message(row.text).discussion;
  if (!chart || chart.instrument !== trigger.instrument || chart.interval !== trigger.interval
    || chart.as_of_ms !== trigger.as_of_ms || chart.as_of_ms > input.now
    || chart.adjustments?.some(item => item.annotation_index === trigger.annotation_index)) return;
  const channel = parallel_channel.safeParse(chart.annotations[trigger.annotation_index]).data;
  if (!channel) return;
  const duration = candle_interval_ms[trigger.interval];
  const last = channel.end_ms - channel.end_ms % duration;
  if (last >= channel.start_ms && last > input.now) return channel;
}

// A 128-digit market decimal times a 16-digit millisecond span fits exactly.
const Price = Decimal.clone({ precision: 160 });
export function evaluate_channel_close(trigger: ChannelClose, channel: Channel, time: number, close: string) {
  const { start_ms, end_ms } = channel;
  if (time < start_ms || time > end_ms) return;
  const span = end_ms - start_ms;
  const start = new Price(channel[`${trigger.rail}_start_price`]);
  const end = new Price(channel[`${trigger.rail}_end_price`]);
  const numerator = start.mul(end_ms - time).plus(end.mul(time - start_ms));
  const comparison = new Price(close).mul(span).cmp(numerator);
  const hit = trigger.direction === "up" ? comparison > 0 : comparison < 0;
  const display = numerator.div(span).toDecimalPlaces(12);
  const projected_price = display.mul(span).eq(numerator) ? display.toFixed() : `${numerator.toFixed()}/${span}`;
  return { disposition: hit ? "triggered" : "no_crossing", projected_price, close, close_time_ms: time };
}

export function format_channel_condition(trigger: ChannelClose) {
  return `${trigger.instrument} ${trigger.interval} · 通道 #${trigger.annotation_index + 1} · 首次收盘${trigger.direction === "up" ? "高于" : "低于"}${trigger.rail === "upper" ? "上沿" : "下沿"}（仅线段内）`;
}

import type { DatabaseSync } from "node:sqlite";
import { Decimal } from "decimal.js";
import { z } from "zod";
import { api_principal, restore_user_message } from "../adapters/http/protocol.js";
import { candle_interval } from "../contracts/market.js";
import type { SessionInput } from "../contracts/session.js";
import { instant, positive_price, watch_instrument, type ChartRetest } from "../contracts/watch.js";

const trend_line = z.strictObject({ kind: z.literal("trend_line"), start_ms: instant, end_ms: instant,
  start_price: positive_price, end_price: positive_price }).refine(line => line.start_ms < line.end_ms);
export const submitted_trend_line = z.strictObject({ event_ref: z.uuid(), annotation_index: z.int().nonnegative(),
  instrument: watch_instrument, interval: candle_interval, as_of_ms: instant, annotation: trend_line });
export type SubmittedTrendLine = z.infer<typeof submitted_trend_line>;

const readable_origin = `origin.kind='user_message' AND origin.source='http'
  AND origin.principal_json='${JSON.stringify(api_principal)}' AND json_type(origin.payload_json,'$.text')='text'
  AND origin.processing_json->>'$.kind' IS NOT 'withdrawn_text'
  AND origin.processing_json->>'$.resolution.kind' IS NOT 'withdrawn_text'`;

// The same predicate fences the Core commit and any later HTTP publication.
export const trend_line_origin = `FROM inbox_events origin JOIN conversation_scopes c ON c.id=origin.scope_id AND c.kind='session'
  JOIN trading_sessions session ON session.id=c.session_id AND session.route_json='{"channel":"http"}'
  WHERE c.session_id=w.session_id AND origin.id=w.intent_json->>'$.trigger.line.event_ref' AND ${readable_origin}`;
// Discussion timers have no trigger. SQLite IS keeps NOT is_trend_line_watch true for them.
export const is_trend_line_watch = `(w.intent_json->>'$.trigger.kind' IS 'chart_retest' AND json_type(w.intent_json,'$.trigger.price') IS NULL)`;

export function get_submitted_trend_line(input_text: string, trigger: ChartRetest): SubmittedTrendLine | undefined {
  const { line, price, instrument } = trigger;
  if (price !== undefined || !line) return;
  const discussion = restore_user_message(input_text).discussion;
  if (!discussion || discussion.instrument !== instrument) return;
  const annotation = trend_line.safeParse(discussion.annotations[line.annotation_index]).data;
  if (!annotation || annotation.end_ms > discussion.as_of_ms) return;
  return { ...line, instrument, interval: discussion.interval, as_of_ms: discussion.as_of_ms, annotation };
}

export function is_trend_line_valid(db: DatabaseSync, input: SessionInput, trigger: ChartRetest) {
  if (input.channel !== "http" || !trigger.line) return false;
  const row = db.prepare(`SELECT origin.payload_json->>'$.text' input_text FROM inbox_events origin
    JOIN conversation_scopes c ON c.id=origin.scope_id AND c.kind='session'
    JOIN trading_sessions s ON s.id=c.session_id AND s.route_json='{"channel":"http"}'
    WHERE c.session_id=? AND origin.id=? AND origin.seq<=? AND ${readable_origin}`)
    .get(input.session_ref, trigger.line.event_ref, input.seq);
  const line = typeof row?.input_text === "string" && get_submitted_trend_line(row.input_text, trigger);
  return !!line && line.as_of_ms <= input.now;
}

// Multiply by the anchor span before comparing. Both the price and the time
// multiplier fit exactly at this precision, including when the quotient repeats.
const Price = Decimal.clone({ precision: 160 });
export function get_trend_line_projection(line: SubmittedTrendLine, time_ms: number) {
  const { start_ms, start_price, end_ms, end_price } = line.annotation;
  if (time_ms < end_ms) return;
  const span = end_ms - start_ms;
  const numerator = new Price(start_price).mul(end_ms - time_ms).plus(new Price(end_price).mul(time_ms - start_ms));
  if (numerator.lte(0)) return;
  const display = numerator.div(span).toDecimalPlaces(12);
  const projected_price = display.mul(span).eq(numerator) ? display.toFixed() : `${numerator.toFixed()}/${span}`;
  return { projected_price, compare_price: (price: string) => new Price(price).mul(span).cmp(numerator) };
}

import { Decimal } from "decimal.js";
import { z } from "zod";
import { candle_interval, candles_args, candles_result, market_instrument } from "./market.js";
import { drawable_annotation, chart_context, chart_price_instructions, get_annotation_prices, is_annotation_price_valid,
  is_same_chart_market } from "./session-dialogue.js";

const label = z.string().min(1).max(256).refine(value => !!value.trim() && value.isWellFormed() && !value.includes("\0"));
const drawing_annotation = drawable_annotation.refine(value => {
  const max = "direction" in value ? "1000000000" : "9223372036854775807";
  return get_annotation_prices(value).every(price => new Decimal(price).lte(max));
}, "Price exceeds the chart's supported range");
const drawing = z.strictObject({ annotation: drawing_annotation, label });
export const chart_drawing = drawing.extend({
  drawing_ref: z.uuid(), revision: z.int().positive(), instrument: chart_context.shape.instrument,
  interval: candle_interval, as_of_ms: chart_context.shape.as_of_ms, removed: z.boolean(),
}).refine(({ instrument, annotation }) => is_annotation_price_valid(annotation, instrument),
  { path: ["annotation"], message: "Invalid price precision for the drawing instrument" });
export type ChartDrawing = z.infer<typeof chart_drawing>;

const revision_target = z.strictObject({ drawing_ref: z.uuid(), expected_revision: z.int().positive() });
const context_ref = z.uuid();
export const chart_catalog = {
  get_chart_context: [z.strictObject({ instrument: market_instrument.optional(), interval: candle_interval.optional(),
    as_of_ms: chart_context.shape.as_of_ms.optional(), limit: candles_args.shape.limit, drawing_offset: z.int().nonnegative().optional() }),
  "Read the chart viewport, public Hyperliquid MAINNET closed candles and your current drawings for the same instrument and interval in this Session. "
    + "For BTC, ETH or SOL, specify the instrument and interval when they differ from the active chart or discussion. "
    + "Without hints, use a default BTC 1h window. Client coordinates are hints. "
    + "Use context_ref for this input's drawing calls. Use next_drawing_offset to read additional drawings."],
  draw_chart: [z.strictObject({ context_ref, drawings: z.array(drawing).min(1).max(8) }),
    "Add up to eight labelled annotations using a get_chart_context receipt from this input. " + chart_price_instructions
    + " Use UTC milliseconds within the returned viewport. A hypothetical position has direction, entry, take_profit and stop_loss. "
    + "A horizontal_line uses start_ms and price. For trend_line or rectangle also use end_ms, with start_price and end_price instead of price. "
    + "A rectangle needs two different prices. fibonacci_retracement uses the same four anchor fields. Keep selection order (the second anchor is 0%) and use distinct times and prices."],
  update_drawing: [revision_target.extend({ context_ref, annotation: drawing_annotation.optional(), label: label.optional() })
    .refine(value => value.annotation !== undefined || value.label !== undefined, "Supply an annotation or label"),
    "Update your own drawing at its latest revision in this Session. Read a chart context for the drawing's instrument and interval first. "
    + "Supply a complete annotation to change coordinates, and/or a new explanatory label. " + chart_price_instructions],
  remove_drawing: [revision_target.extend({ context_ref: context_ref.optional() }),
    "Remove your own drawing at its latest revision in this Session. Use a context_ref for the drawing's instrument and interval. User annotations cannot be edited."],
} as const;

export function is_chart_tool(name: string): name is keyof typeof chart_catalog {
  return Object.hasOwn(chart_catalog, name);
}

export const chart_context_result = z.strictObject({ kind: z.literal("chart_context"), context_ref, chart_context,
  candles: candles_result, drawings: z.array(chart_drawing).max(32), next_drawing_offset: z.int().positive().nullable() })
  .refine(result => is_same_chart_market(result.chart_context, result.candles)
    && result.candles.as_of_ms === Math.min(result.chart_context.as_of_ms, result.chart_context.visible_to_ms)
    && result.drawings.every(drawing => is_same_chart_market(result.chart_context, drawing)), "Mismatched chart context");
export const chart_drawing_result = z.strictObject({ chart_drawings: z.array(chart_drawing).min(1).max(8) });

import { z } from "zod";
import { candle_interval, candles_args, candles_result } from "./market.js";
import { annotation, chart_context } from "./session-dialogue.js";

const label = z.string().min(1).max(256).refine(value => !!value.trim() && value.isWellFormed() && !value.includes("\0"));
function is_price_representable(value: string, max: string) {
  return value.length < max.length || (value.length === max.length && value <= max);
}

const drawing_annotation = annotation.refine(value => {
  if ("direction" in value) return [value.entry, value.take_profit, value.stop_loss]
    .every(price => is_price_representable(price, "1000000000"));
  const prices = value.kind === "horizontal_line" ? [value.price] : [value.start_price, value.end_price];
  return prices.every(price => is_price_representable(price, "9223372036854775807"));
}, "Price exceeds the chart's supported integer range");
const drawing = z.strictObject({ annotation: drawing_annotation, label });
export const chart_drawing = drawing.extend({
  drawing_ref: z.uuid(), revision: z.int().positive(), instrument: chart_context.shape.instrument,
  interval: candle_interval, as_of_ms: chart_context.shape.as_of_ms, removed: z.boolean(),
});
export type ChartDrawing = z.infer<typeof chart_drawing>;

const revision_target = z.strictObject({ drawing_ref: z.uuid(), expected_revision: z.int().positive() });
const context_ref = z.uuid();
export const chart_catalog = {
  get_chart_context: [z.strictObject({ interval: candle_interval.optional(), as_of_ms: chart_context.shape.as_of_ms.optional(),
    limit: candles_args.shape.limit, drawing_offset: z.int().nonnegative().optional() }),
  "Read the BTC chart viewport, public Hyperliquid MAINNET closed candles and your current drawings for that interval in this Session. "
    + "Without arguments use the active chart or discussion hints, or a default window. Client coordinates are hints. "
    + "Use context_ref for this input's drawing calls. Use next_drawing_offset to read additional drawings."],
  draw_chart: [z.strictObject({ context_ref, drawings: z.array(drawing).min(1).max(8) }),
    "Add up to eight labelled annotations using a get_chart_context receipt from this input. Prices are positive integer strings. "
    + "Use UTC milliseconds within the returned viewport. A hypothetical position has direction, entry, take_profit and stop_loss. "
    + "A horizontal_line uses start_ms and price. For trend_line or rectangle also use end_ms, with start_price and end_price instead of price."],
  update_drawing: [revision_target.extend({ context_ref, annotation: drawing_annotation.optional(), label: label.optional() })
    .refine(value => value.annotation !== undefined || value.label !== undefined, "Supply an annotation or label"),
    "Update your own drawing at its latest revision in this Session. Read a chart context for the drawing's interval first. "
    + "Supply a complete annotation to change coordinates, and/or a new explanatory label."],
  remove_drawing: [revision_target, "Remove your own drawing at its latest revision in this Session. User annotations cannot be edited."],
} as const;

export function is_chart_tool(name: string): name is keyof typeof chart_catalog {
  return Object.hasOwn(chart_catalog, name);
}

export const chart_context_result = z.strictObject({ kind: z.literal("chart_context"), context_ref, chart_context,
  candles: candles_result, drawings: z.array(chart_drawing).max(32), next_drawing_offset: z.int().positive().nullable() });
export const chart_drawing_result = z.strictObject({ chart_drawings: z.array(chart_drawing).min(1).max(8) });

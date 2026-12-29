import { Decimal } from "decimal.js";
import { z } from "zod";
import type { ClientResult } from "../runtime/client-scopes.js";
import type { bitcoin_source_labels, bitcoin_result } from "./public-market.js";
import type { DialogueWebCall } from "./research.js";
import { testnet_grants } from "./hl-testnet.js";
import { candle_interval, market_instrument, public_market_identity } from "./market.js";

const timestamp_ms = z.int().positive();
const chart_price_decimals = { BTC: 1, ETH: 2, SOL: 4 } as const;
export const chart_price_instructions = "Use positive plain decimal price strings. Strip trailing fractional zeros. "
  + "Fractional prices have at most five significant digits and at most one decimal place for BTC, two for ETH, or four for SOL. "
  + "Integers are exempt from the significant-digit limit.";

function has_chart_price_precision(price: string, max_decimals: number) {
  const [whole, fraction] = price.split(".");
  return fraction === undefined || (fraction.length <= max_decimals && `${whole}${fraction}`.replace(/^0+/u, "").length <= 5);
}

const annotation_price = z.string().regex(/^(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/u, { abort: true })
  .overwrite(price => new Decimal(price).toFixed())
  .refine(price => price !== "0" && has_chart_price_precision(price, 4), "Invalid chart price");

function is_price_below(a: string, b: string) {
  return new Decimal(a).lt(b);
}

const position = z.strictObject({
  direction: z.enum(["long", "short"]), start_ms: timestamp_ms, end_ms: timestamp_ms,
  entry: annotation_price, take_profit: annotation_price, stop_loss: annotation_price,
}).refine(({ direction, start_ms, end_ms, entry, take_profit, stop_loss }) => {
  const [lower, upper] = direction === "long" ? [stop_loss, take_profit] : [take_profit, stop_loss];
  return start_ms < end_ms && is_price_below(lower, entry) && is_price_below(entry, upper);
});
const horizontal_line = z.strictObject({ kind: z.literal("horizontal_line"), start_ms: timestamp_ms, price: annotation_price });
const two_points = z.strictObject({
  kind: z.enum(["trend_line", "rectangle"]), start_ms: timestamp_ms, end_ms: timestamp_ms,
  start_price: annotation_price, end_price: annotation_price,
}).refine(({ kind, start_ms, end_ms, start_price, end_price }) =>
  start_ms < end_ms && (kind !== "rectangle" || start_price !== end_price));

const fibonacci_retracement = z.strictObject({
  ...two_points.shape, kind: z.literal("fibonacci_retracement"),
}).refine(({ start_ms, end_ms, start_price, end_price }) => start_ms !== end_ms && start_price !== end_price);

const channel_price = annotation_price.refine(price => new Decimal(price).lte("17014118346046923173168730371588410.5727"));
export const parallel_channel = z.strictObject({
  kind: z.literal("parallel_channel"), start_ms: timestamp_ms, end_ms: timestamp_ms,
  lower_start_price: channel_price, lower_end_price: channel_price,
  upper_start_price: channel_price, upper_end_price: channel_price,
}).refine(({ start_ms, end_ms, lower_start_price, lower_end_price, upper_start_price, upper_end_price }) => {
  // Match the native fixed-point range, including four fractional digits.
  const Price = Decimal.clone({ precision: 39 });
  const start_width = new Price(upper_start_price).minus(lower_start_price);
  const end_width = new Price(upper_end_price).minus(lower_end_price);
  return start_ms < end_ms && start_width.gt(0) && start_width.eq(end_width);
}, "A channel needs ordered times and the same positive price width at both ends");

export const drawable_annotation = z.union([position, horizontal_line, two_points, fibonacci_retracement]);
export const annotation = z.union([...drawable_annotation.options, parallel_channel]);
export type ChartAnnotation = z.infer<typeof annotation>;
export function get_annotation_prices(value: ChartAnnotation) {
  if ("direction" in value) return [value.entry, value.take_profit, value.stop_loss];
  if (value.kind === "parallel_channel") {
    return [value.lower_start_price, value.lower_end_price, value.upper_start_price, value.upper_end_price];
  }
  return value.kind === "horizontal_line" ? [value.price] : [value.start_price, value.end_price];
}

const chart_market = z.strictObject({ instrument: market_instrument, interval: candle_interval });
export type ChartMarket = z.infer<typeof chart_market>;
export function is_same_chart_market(a: ChartMarket, b: ChartMarket) {
  return a.instrument === b.instrument && a.interval === b.interval;
}

export function is_annotation_price_valid(value: ChartAnnotation, instrument: ChartMarket["instrument"]) {
  return get_annotation_prices(value).every(price => has_chart_price_precision(price, chart_price_decimals[instrument]));
}

export const watch_layer = z.strictObject({ message_ref: z.uuid(), drawing_refs: z.array(z.uuid()).min(1).max(8)
  .refine(refs => new Set(refs).size === refs.length, "Duplicate Watch drawing") });

const chart_identity = chart_market.extend({ as_of_ms: timestamp_ms });
type ChartIdentity = z.infer<typeof chart_identity>;
export function is_same_chart_identity(a: ChartIdentity, b: ChartIdentity) {
  return is_same_chart_market(a, b) && a.as_of_ms === b.as_of_ms;
}

export const chart_context = chart_identity.extend({ visible_from_ms: timestamp_ms, visible_to_ms: timestamp_ms })
  .refine(({ visible_from_ms, visible_to_ms }) => visible_from_ms < visible_to_ms, "Invalid chart viewport");
export type ChartContext = z.infer<typeof chart_context>;

export const discussion_attachment = z.strictObject({
  venue: z.literal(public_market_identity.venue), network: z.literal(public_market_identity.network), instrument: market_instrument,
  instrument_type: z.literal(public_market_identity.instrument_type), interval: candle_interval, as_of_ms: timestamp_ms,
  annotations: z.array(annotation).min(1).max(8),
  adjustments: z.array(z.strictObject({
    annotation_index: z.int().nonnegative(), drawing_ref: z.uuid(), revision: z.int().positive(),
  })).max(8).refine(items => new Set(items.map(item => item.annotation_index)).size === items.length,
    "Each adjusted annotation must have a single origin").optional(),
}).refine(({ annotations, adjustments }) => !adjustments || adjustments.every(item => item.annotation_index < annotations.length),
  { path: ["adjustments"], message: "Adjustment must reference an attached annotation" })
  .refine(({ instrument, annotations }) => annotations.every(value => is_annotation_price_valid(value, instrument)),
  { path: ["annotations"], message: "Invalid price precision for the attachment instrument" });
export type DiscussionAttachment = z.infer<typeof discussion_attachment>;

const message_limit = z.int().min(1).max(100);
const seq = z.int().positive();
const query_integer = z.string().regex(/^[1-9][0-9]*$/).transform(Number);
export const session_messages_query = z.strictObject({
  limit: query_integer.pipe(message_limit), before: query_integer.pipe(seq).optional(),
});
export const session_messages_request = z.strictObject({
  session_ref: z.uuid(), limit: message_limit, before: seq.optional(), include_order_cards: z.boolean().optional(),
  simulate: z.boolean().optional(), testnet: testnet_grants.optional(),
});

export const session_listing = z.object({ session_ref: z.uuid(), name: z.string() });
export type SessionListing = z.infer<typeof session_listing>;
export const session_navigation_request = z.strictObject({
  simulate: z.boolean().optional(), testnet: testnet_grants.optional(),
});
export const session_navigation_listing = session_listing.extend({
  activity: z.object({ latest_activity_ms: z.int(), running: z.boolean(), awaiting_confirmation: z.boolean(),
    dialogue_only: z.literal(true).optional() }),
});
export type DialogueSource = { event_ref: string; seq: number };
export type DialogueMemory = {
  record_ref: string;
  revision: number;
  state: "saved" | "revised" | "closed";
  content: string;
  quote?: string;
  sources: DialogueSource[];
  previous?: DialogueSource;
  successor?: DialogueSource;
};
export type DialogueBitcoinCall = Omit<DialogueWebCall, "tool_name" | "receipt"> & {
  tool_name: keyof typeof bitcoin_source_labels;
  receipt: z.infer<typeof bitcoin_result>;
};
export type DialogueEvidence = {
  bitcoin_sources?: DialogueBitcoinCall[];
  reply_ref?: string;
  memories?: DialogueMemory[];
  web_sources?: DialogueWebCall[];
};

export type SessionMessage = {
  origin?: "telegram";
  audience?: "forum";
  reply_to?: { event_ref: string; part: "question" | "reply" };
  study_links?: Array<{
    session_ref: string; task_ref: string; revision: number; instruments: string[];
    interval: string; start_ms: number; end_ms: number;
  }>;
  session_ref: string;
  event_ref: string;
  seq: number;
  request_id: string;
  received_at_ms: number;
  text: string | null;
  discussion: DiscussionAttachment | null;
  chart_context?: ChartContext;
  discussion_only?: true;
  attachment?: { name: string; line_count: number };
  evidence?: DialogueEvidence;
  result: ClientResult | { state: "received" } | { state: "unavailable" };
};
export type SessionMessagesPage = SessionListing & { messages: SessionMessage[]; next_before: number | null; binding_epoch?: string };

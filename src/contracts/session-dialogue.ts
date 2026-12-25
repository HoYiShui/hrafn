import { z } from "zod";
import type { ClientResult } from "../runtime/client-scopes.js";
import { testnet_grants } from "./hl-testnet.js";
import { candle_interval, public_market_identity } from "./market.js";

const timestamp_ms = z.int().positive();
const annotation_price = z.string().regex(/^[1-9][0-9]*$/u);

function is_price_below(a: string, b: string) {
  return a.length === b.length ? a < b : a.length < b.length;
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

export const annotation = z.union([position, horizontal_line, two_points]);
const chart_identity = { instrument: z.literal("BTC"), interval: candle_interval, as_of_ms: timestamp_ms };
export const chart_context = z.strictObject({ ...chart_identity, visible_from_ms: timestamp_ms, visible_to_ms: timestamp_ms })
  .refine(({ visible_from_ms, visible_to_ms }) => visible_from_ms < visible_to_ms, "Invalid chart viewport");
export type ChartContext = z.infer<typeof chart_context>;

export const discussion_attachment = z.strictObject({
  venue: z.literal(public_market_identity.venue), network: z.literal(public_market_identity.network), instrument: chart_identity.instrument,
  instrument_type: z.literal(public_market_identity.instrument_type), interval: chart_identity.interval, as_of_ms: chart_identity.as_of_ms,
  annotations: z.array(annotation).min(1).max(8),
});
export type DiscussionAttachment = z.infer<typeof discussion_attachment>;

const message_limit = z.int().min(1).max(100);
const seq = z.int().positive();
const query_integer = z.string().regex(/^[1-9][0-9]*$/).transform(Number);
export const session_messages_query = z.strictObject({
  limit: query_integer.pipe(message_limit), before: query_integer.pipe(seq).optional(),
});
export const session_messages_request = z.strictObject({
  session_ref: z.uuid(), limit: message_limit, before: seq.optional(),
  simulate: z.boolean().optional(), testnet: testnet_grants.optional(),
});

export const session_listing = z.object({ session_ref: z.uuid(), name: z.string() });
export type SessionListing = z.infer<typeof session_listing>;
export type SessionMessage = {
  session_ref: string;
  event_ref: string;
  seq: number;
  request_id: string;
  received_at_ms: number;
  text: string | null;
  discussion: DiscussionAttachment | null;
  result: ClientResult | { state: "received" } | { state: "unavailable" };
};
export type SessionMessagesPage = SessionListing & { messages: SessionMessage[]; next_before: number | null };

import { z } from "zod";
import type { ClientResult } from "../runtime/client-scopes.js";
import { testnet_grants } from "./hl-testnet.js";

const timestamp_ms = z.int().positive();
const annotation_price = z.string().regex(/^[1-9][0-9]*$/u);

function is_price_below(a: string, b: string) {
  return a.length === b.length ? a < b : a.length < b.length;
}

const annotation = z.strictObject({
  direction: z.enum(["long", "short"]), start_ms: timestamp_ms, end_ms: timestamp_ms,
  entry: annotation_price, take_profit: annotation_price, stop_loss: annotation_price,
}).refine(({ direction, start_ms, end_ms, entry, take_profit, stop_loss }) => {
  const [lower, upper] = direction === "long" ? [stop_loss, take_profit] : [take_profit, stop_loss];
  return start_ms < end_ms && is_price_below(lower, entry) && is_price_below(entry, upper);
});

export const discussion_attachment = z.strictObject({
  venue: z.literal("hyperliquid"), network: z.literal("MAINNET"), instrument: z.literal("BTC"),
  instrument_type: z.literal("perpetual"), interval: z.literal("1h"), as_of_ms: timestamp_ms,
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

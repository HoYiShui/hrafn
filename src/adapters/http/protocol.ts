import { z } from "zod";

export const loopback = "127.0.0.1";
export const api_port = z.string().regex(/^[0-9]+$/).transform(Number).pipe(z.int().min(1).max(65535));
export const api_token = z.string().max(4096).regex(/^[!-~]+$/);
export const request_id = z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/)
  .refine((id) => id !== "." && id !== "..");
const session_prefix = "session:";
export const scope_selector = z.string().refine((scope) => scope === "general"
  || (scope.startsWith(session_prefix) && scope.length > session_prefix.length && scope.isWellFormed() && !scope.includes("\0")));
const message_text = z.string().min(1).max(4096)
  .refine(value => value.isWellFormed() && !value.includes("\0"));
export const user_message = z.strictObject({ text: message_text });
export const max_body_bytes = 32 * 1024;
export const api_principal = { kind: "user", id: "api-operator" } as const;

export const discussion_input_prefix = "HRAFN_DESKTOP_DISCUSSION_V1\n";

export function is_discussion_input(text: string) {
  return text.startsWith(discussion_input_prefix);
}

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

const discussion_message = z.strictObject({ text: message_text, discussion: z.strictObject({
  venue: z.literal("hyperliquid"), network: z.literal("MAINNET"), instrument: z.literal("BTC"),
  instrument_type: z.literal("perpetual"), interval: z.literal("1h"), as_of_ms: timestamp_ms,
  annotations: z.array(annotation).min(1).max(8),
}) });

const discussion_input = z.strictObject({ text: z.string().refine(text => is_discussion_input(text)
  && Buffer.byteLength(text) <= max_body_bytes) });
export const session_user_message = z.union([user_message, discussion_input]);
export const post_user_message = z.union([
  user_message.refine(({ text }) => !is_discussion_input(text)),
  discussion_message.transform(message => ({ text: discussion_input_prefix + JSON.stringify(message) })).pipe(discussion_input),
]);

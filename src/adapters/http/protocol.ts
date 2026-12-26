import { z } from "zod";
import { chart_context, discussion_attachment, is_same_chart_market, type DiscussionAttachment } from "../../contracts/session-dialogue.js";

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

const discussion_message = user_message.extend({ discussion: discussion_attachment });
const stored_discussion_text = z.object({ text: message_text });

export function restore_user_message(text: string): { text: string | null; discussion: DiscussionAttachment | null } {
  if (!is_discussion_input(text)) return { text, discussion: null };
  let payload: unknown;
  try { payload = JSON.parse(text.slice(discussion_input_prefix.length)); }
  catch { return { text: null, discussion: null }; }
  const full = discussion_message.safeParse(payload);
  if (full.success) return full.data;
  return { text: stored_discussion_text.safeParse(payload).data?.text ?? null, discussion: null };
}

const discussion_input = z.strictObject({ text: z.string().refine(text => is_discussion_input(text)
  && Buffer.byteLength(text) <= max_body_bytes) });
const chart_metadata = { chart_context: chart_context.optional() };
const stored_discussion_input = discussion_input.extend(chart_metadata);
export const session_user_message = z.union([user_message.extend(chart_metadata), stored_discussion_input]);
export const post_user_message = z.union([
  user_message.extend(chart_metadata).refine(({ text }) => !is_discussion_input(text)),
  discussion_message.extend(chart_metadata)
    .refine(({ chart_context, discussion }) => !chart_context || is_same_chart_market(chart_context, discussion),
      { path: ["chart_context"], message: "Viewport and discussion must use the same instrument and interval" })
    .transform(({ chart_context, ...message }): z.input<typeof stored_discussion_input> => ({
      text: discussion_input_prefix + JSON.stringify(message), ...(chart_context && { chart_context }),
    })).pipe(stored_discussion_input),
]);

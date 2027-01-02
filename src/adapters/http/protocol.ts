import { dialogue_parent, forum_audience } from "../../contracts/personal.js";
import { z } from "zod";
import { workspace_epoch } from "../../contracts/workspace-action.js";
import { chart_context, discussion_attachment, is_same_chart_market, watch_layer, type DiscussionAttachment } from "../../contracts/session-dialogue.js";

export const loopback = "127.0.0.1";
export const api_port = z.string().regex(/^[0-9]+$/).transform(Number).pipe(z.int().min(1).max(65535));
export const api_token = z.string().max(4096).regex(/^[!-~]+$/);
export const request_id = z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/)
  .refine((id) => id !== "." && id !== "..");
const session_prefix = "session:";
export const scope_selector = z.string().refine((scope) => scope === "general"
  || (scope.startsWith("personal:") && z.uuid().safeParse(scope.slice("personal:".length)).success)
  || (scope.startsWith(session_prefix) && scope.length > session_prefix.length && scope.isWellFormed() && !scope.includes("\0")));
const message_text = z.string().min(1).max(4096)
  .refine(value => value.isWellFormed() && !value.includes("\0"));
export const user_message = z.strictObject({ text: message_text });
export const stored_user_message = user_message.extend({ dialogue_parent: dialogue_parent.optional(), forum_audience: forum_audience.optional() });
export const max_body_bytes = 32 * 1024;
export const api_principal = { kind: "user", id: "api-operator" } as const;

export const discussion_input_prefix = "HRAFN_DESKTOP_DISCUSSION_V1\n";

export function is_discussion_input(text: string) {
  return text.startsWith(discussion_input_prefix);
}

const discussion_message = user_message.extend({ discussion: discussion_attachment });
const discussion_only_message = user_message.extend({ discussion_only: z.literal(true), discussion: discussion_attachment.optional() });
const stored_discussion_text = z.object({ text: message_text });
const discussion_only_marker = z.object({ discussion_only: z.literal(true) });

function get_discussion_payload(text: string): unknown {
  if (!is_discussion_input(text)) return undefined;
  try { return JSON.parse(text.slice(discussion_input_prefix.length)); }
  catch { return undefined; }
}

export function is_discussion_only_input(text: string) {
  return discussion_only_marker.safeParse(get_discussion_payload(text)).success;
}

const attachment_info = z.strictObject({ name: z.string().trim().min(1).max(128).regex(/^[^/\\\p{Cc}]+$/u)
  .refine(value => value.isWellFormed()), line_count: z.int().positive() });
export function get_attachment_lines(body: string) {
  return body.replace(/(?:\r\n|[\r\n])$/u, "").split(/\r\n|[\r\n]/u);
}
const attachment_body = z.string().max(max_body_bytes).refine(body => body.isWellFormed() && !body.includes("\0")
  && !!body.trim() && get_attachment_lines(body).every(line => line.length <= 2048));
const stored_discussion_message = z.union([discussion_message, discussion_only_message.extend({ attachment: attachment_info.exactOptional() })]);

export function restore_user_message(text: string): { text: string | null; discussion: DiscussionAttachment | null; discussion_only?: true; attachment?: z.infer<typeof attachment_info> } {
  if (!is_discussion_input(text)) return { text, discussion: null };
  const payload = get_discussion_payload(text);
  const full = stored_discussion_message.safeParse(payload);
  if (full.success) return { ...full.data, discussion: full.data.discussion ?? null };
  return { text: stored_discussion_text.safeParse(payload).data?.text ?? null, discussion: null,
    ...discussion_only_marker.safeParse(payload).data };
}

const discussion_input = z.strictObject({ text: z.string().refine(text => is_discussion_input(text)
  && Buffer.byteLength(text) <= max_body_bytes) });
const chart_metadata = { chart_context: chart_context.optional(), watch_layer: watch_layer.optional() };
const stored_discussion_input = discussion_input.extend({ ...chart_metadata, dialogue_parent: dialogue_parent.optional(), attachment_body: attachment_body.optional() });
export const steering_message = user_message.extend({ steer_event_ref: z.uuid() })
  .refine(({ text }) => !is_discussion_input(text));
export const session_user_message = z.union([
  stored_user_message.extend({ ...chart_metadata, workspace_epoch: workspace_epoch.optional(), steer_event_ref: z.uuid().optional() }),
  stored_discussion_input,
]);
export const post_user_message = z.union([
  user_message.extend({ reply_to: dialogue_parent.optional(), attachment: z.strictObject({ name: attachment_info.shape.name, body: attachment_body }) })
    .transform(({ text, reply_to, attachment: { name, body } }): z.input<typeof stored_discussion_input> => ({ attachment_body: body,
      ...(reply_to && { dialogue_parent: reply_to }),
      text: discussion_input_prefix + JSON.stringify({ text, discussion_only: true,
        attachment: { name, line_count: get_attachment_lines(body).length } }) })).pipe(stored_discussion_input),
  user_message.extend({ audience: z.literal("telegram") }).refine(({ text }) => !is_discussion_input(text)),
  user_message.extend({ ...chart_metadata, reply_to: dialogue_parent.optional() }).refine(({ text }) => !is_discussion_input(text))
    .transform(({ reply_to, ...message }) => ({ ...message, ...(reply_to && { dialogue_parent: reply_to }) })),
  z.union([
    discussion_message.extend({ ...chart_metadata, reply_to: dialogue_parent.optional() }),
    discussion_only_message.extend({ ...chart_metadata, reply_to: z.never().exactOptional() }),
  ]).refine(({ chart_context, discussion }) => !chart_context || !discussion || is_same_chart_market(chart_context, discussion),
    { path: ["chart_context"], message: "Viewport and discussion must use the same instrument and interval" })
    .transform(({ chart_context, watch_layer, reply_to, ...message }): z.input<typeof stored_discussion_input> => ({
      text: discussion_input_prefix + JSON.stringify(message), ...(chart_context && { chart_context }), ...(watch_layer && { watch_layer }),
      ...(reply_to && { dialogue_parent: reply_to }),
    })).pipe(stored_discussion_input),
]).refine(value => "audience" in value || !value.watch_layer || !!value.chart_context, "Watch layer requires a chart viewport");

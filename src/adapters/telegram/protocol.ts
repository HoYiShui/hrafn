import { z } from "zod";
import { has_self_reported_authority } from "../../contracts/ingress-authority.js";
import type { TelegramTarget } from "../../contracts/protocols.js";
import { api_port } from "../http/protocol.js";

export const telegram_replay_url = z.string().regex(/^http:\/\/127\.0\.0\.1:[0-9]+$/u)
  .refine(url => api_port.safeParse(url.slice(url.lastIndexOf(":") + 1)).success);
export const telegram_user_id = z.string().regex(/^[1-9][0-9]*$/);
export const telegram_chat_id = z.string().regex(/^-?[1-9][0-9]*$/);
export const telegram_topic_id = telegram_user_id.refine((value) => value !== "1");
export const telegram_message_id = telegram_user_id;
export const telegram_text = z.string().min(1).max(8192).refine((value) => value.isWellFormed() && !value.includes("\0"));
export const telegram_bot_token = z.string().regex(/^[1-9][0-9]*:[A-Za-z0-9_-]+$/);
export const telegram_target = z.strictObject({
  channel: z.literal("telegram"), chat_id: telegram_chat_id,
  topic: z.discriminatedUnion("kind", [z.strictObject({ kind: z.literal("general") }),
    z.strictObject({ kind: z.literal("topic"), topic_id: telegram_topic_id })]),
});

export type TelegramAccess = Readonly<{ source: string; users: ReadonlySet<string>; chats: ReadonlySet<string> }>;

export function can_access_telegram(access: TelegramAccess, chat_id: string, user_id: string): boolean {
  return access.chats.has(chat_id) && access.users.has(user_id);
}

const native_id = z.int();
const native_user = z.looseObject({ id: native_id.positive(), is_bot: z.literal(false) })
  .refine((user) => !has_self_reported_authority(user));
const native_message = z.looseObject({
  chat: z.looseObject({ id: native_id.refine((value) => value !== 0), is_forum: z.boolean().optional() })
    .refine((chat) => !has_self_reported_authority(chat)),
  message_thread_id: native_id.positive().optional(),
  is_topic_message: z.boolean().optional(),
  date: native_id.positive(),
});
const native_update = z.object({ update_id: native_id.nonnegative().max(Number.MAX_SAFE_INTEGER - 1) });
const native_text = native_message.extend({
  from: native_user, sender_chat: z.never().optional(),
  text: telegram_text,
}).refine((message) => !has_self_reported_authority(message));
const native_message_identity = z.object({ message_id: native_id.positive() });
const native_reply_parent = native_message.extend({
  ...native_message_identity.shape,
  from: z.looseObject({ id: native_id.positive(), is_bot: z.boolean() })
    .refine((user) => !has_self_reported_authority(user)).optional(),
}).refine((message) => !has_self_reported_authority(message));

export function parse_telegram_message_id(message: unknown): string | undefined {
  const parsed = native_message_identity.safeParse(message);
  if (parsed.success) return String(parsed.data.message_id);
}

const topic_root = z.object({ reply_to_message: z.object({ message_id: native_id,
  forum_topic_created: z.object({ name: z.string() }) }) });

export function parse_telegram_topic_name(message: unknown, thread: string): string | undefined {
  const parent = topic_root.safeParse(message);
  if (parent.success && String(parent.data.reply_to_message.message_id) === thread) {
    return parent.data.reply_to_message.forum_topic_created.name;
  }
}

const native_callback = z.looseObject({
  message: native_message.extend({ from: native_reply_parent.shape.from, sender_chat: z.never().optional() })
    .refine((message) => !has_self_reported_authority(message)), from: native_user,
  data: z.string().min(1).max(64).refine((value) => value.isWellFormed() && !value.includes("\0")),
}).refine((callback) => !has_self_reported_authority(callback));

export const telegram_updates = z.array(z.looseObject(native_update.shape)).max(100);
type TelegramUpdate = z.infer<typeof telegram_updates>[number];

export const topic_reply = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("self_message"), message_id: telegram_message_id }),
  z.strictObject({ kind: z.literal("bot_message"), bot_source: z.string(), message_id: telegram_message_id }),
]);
type TopicReply = { kind: "invalid" } | z.infer<typeof topic_reply>;

function parse_topic_reply(message: z.infer<typeof native_text>, thread: string): TopicReply | undefined {
  if (message.external_reply !== undefined) return { kind: "invalid" };
  if (message.reply_to_message === undefined) return;
  const parent = native_reply_parent.safeParse(message.reply_to_message);
  if (!parent.success || parent.data.chat.id !== message.chat.id ||
      (parent.data.message_thread_id !== undefined && String(parent.data.message_thread_id) !== thread)) return { kind: "invalid" };
  const { message_id, from, message_thread_id, is_topic_message } = parent.data;
  // Telegram can report the Topic's root as the parent of ordinary messages.
  if (String(message_id) === thread) return;
  if (!from || !is_topic_message || message_thread_id === undefined) return { kind: "invalid" };
  if (from.is_bot) return { kind: "bot_message", bot_source: `telegram:${from.id}`, message_id: String(message_id) };
  if (from.id !== message.from.id || parent.data.sender_chat !== undefined) return { kind: "invalid" };
  return { kind: "self_message", message_id: String(message_id) };
}

// General can have a non-topic thread id. A missing or unrelated parent leaves the new text independent.
export function parse_general_reply(raw: unknown): z.infer<typeof topic_reply> | undefined {
  const message = native_text.safeParse(raw).data;
  if (!message || message.external_reply !== undefined) return;
  const parent = native_reply_parent.safeParse(message.reply_to_message).data;
  if (!parent?.from || parent.chat.id !== message.chat.id || parent.sender_chat !== undefined
    || (parent.is_topic_message && parent.message_thread_id !== 1)) return;
  const message_id = String(parent.message_id);
  if (parent.from.is_bot) return { kind: "bot_message", bot_source: `telegram:${parent.from.id}`, message_id };
  if (parent.from.id === message.from.id) return { kind: "self_message", message_id };
}

export function parse_telegram_input(update: TelegramUpdate, source?: string) {
  if (has_self_reported_authority(update) || (Object.hasOwn(update, "message") && Object.hasOwn(update, "callback_query"))) return;
  const message = native_text.safeParse(update.message);
  const callback = native_callback.safeParse(update.callback_query);
  const origin = message.success ? message.data : callback.data?.message;
  const user = message.success ? message.data.from : callback.data?.from;
  if (!origin || !user) return;
  const thread = origin.message_thread_id;
  if (origin.is_topic_message && thread === undefined) return;
  if (thread !== undefined && thread > 1 && !origin.is_topic_message && !origin.chat.is_forum) return;
  const target: TelegramTarget = { channel: "telegram", chat_id: String(origin.chat.id),
    topic: origin.is_topic_message && thread !== undefined && thread > 1
      ? { kind: "topic", topic_id: String(thread) } : { kind: "general" } };
  const common = { target, user_id: String(user.id) };
  if (message.success) {
    const reply = target.topic.kind === "topic" ? parse_topic_reply(message.data, target.topic.topic_id) : undefined;
    return { ...common, kind: "user_message" as const, text: message.data.text, ...(reply && { reply }) };
  }
  if (callback.success) {
    const author = callback.data.message.from;
    if (source && author && (!author.is_bot || `telegram:${author.id}` !== source)) return;
    return { ...common, kind: "user_callback" as const, data: callback.data.data };
  }
}

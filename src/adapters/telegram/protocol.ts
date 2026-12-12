import { z } from "zod";
import { has_self_reported_authority } from "../../contracts/ingress-authority.js";
import type { TelegramTarget } from "../../contracts/protocols.js";

export const telegram_user_id = z.string().regex(/^[1-9][0-9]*$/);
export const telegram_chat_id = z.string().regex(/^-?[1-9][0-9]*$/);
export const telegram_topic_id = telegram_user_id.refine((value) => value !== "1");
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
  text: z.string().min(1).max(8192).refine((value) => value.isWellFormed() && !value.includes("\0")),
}).refine((message) => !has_self_reported_authority(message));
const native_callback = z.looseObject({
  message: native_message.refine((message) => !has_self_reported_authority(message)), from: native_user,
  data: z.string().min(1).max(64).refine((value) => value.isWellFormed() && !value.includes("\0")),
}).refine((callback) => !has_self_reported_authority(callback));

export const telegram_updates = z.array(z.looseObject(native_update.shape)).max(100);
type TelegramUpdate = z.infer<typeof telegram_updates>[number];

export function parse_telegram_input(update: TelegramUpdate) {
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
  if (message.success) return { ...common, kind: "user_message" as const, text: message.data.text };
  if (callback.success) return { ...common, kind: "user_callback" as const, data: callback.data.data };
}

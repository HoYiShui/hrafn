import { z } from "zod";
import { decision } from "../../contracts/session.js";
import type { TelegramClient } from "./client.js";

const origin = z.object({ message: z.object({ message_id: z.int().positive() }) });
const query = z.object({ id: z.string().min(1) });

export function parse_proposal_button(data: string, session_ref: string, callback: unknown) {
  const [prefix, value, view, item, extra] = data.split(":");
  const action = decision.safeParse(value);
  const ref = z.uuid().safeParse(view);
  const message = origin.safeParse(callback);
  if (prefix !== "session" || extra !== undefined || !action.success || !ref.success || !message.success
    || (item !== undefined && !/^[1-8]$/u.test(item))) return;
  return { kind: "button" as const, session_ref, view_ref: ref.data, decision: action.data,
    message_id: message.data.message.message_id, ...(item !== undefined && { ordinal: Number(item) }) };
}

// Acknowledge receipt only. Core publishes the decision after validating the delivered view.
export async function answer_telegram_callback(client: Pick<TelegramClient, "request">, callback: unknown, signal: AbortSignal) {
  const parsed = query.safeParse(callback);
  if (!parsed.success || signal.aborted) return;
  await client.request("answerCallbackQuery", { callback_query_id: parsed.data.id }, signal).catch(() => undefined);
}

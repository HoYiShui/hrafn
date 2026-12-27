import { z } from "zod";
import type { SessionRuntime } from "../../bootstrap/session-runtime.js";
import type { PersonalBinding } from "../../contracts/personal.js";
import { parse_topic_command } from "./session.js";
import { answer_telegram_callback } from "./proposal-callback.js";
import { setTimeout } from "node:timers/promises";
import { record_inbound_event } from "../../runtime/ingress.js";
import { retry_database_while_busy, type Database } from "../../store/db.js";
import type { TelegramClient } from "./client.js";
import type { TelegramProposalSends } from "./proposal-send.js";
import { can_access_telegram, parse_general_reply, parse_telegram_input, parse_telegram_message_id, parse_telegram_topic_name, type TelegramAccess } from "./protocol.js";

export type TelegramPollStatus = { last_poll_at: number | null; connected: boolean };
export type TelegramPollCursor = { offset?: number; updated_at: number };

export async function poll_telegram(
  db: Database, client: TelegramClient, access: TelegramAccess, status: TelegramPollStatus, sessions: SessionRuntime, signal: AbortSignal,
  proposal_sends?: TelegramProposalSends, handoff?: { cursor: TelegramPollCursor; connection_signal: AbortSignal; personal?: PersonalBinding | undefined },
): Promise<void> {
  const cursor: TelegramPollCursor = handoff?.cursor ?? { updated_at: 0 };
  try {
    while (!signal.aborted) {
      if (Date.now() - cursor.updated_at > 86_400_000) delete cursor.offset;
      // On handoff, drain the old HTTP poll before issuing another one for this Bot.
      const updates = await client.get_updates(cursor.offset, handoff?.connection_signal ?? signal);
      signal.throwIfAborted();
      if (!updates) {
        status.connected = false;
        continue;
      }
      status.connected = true;
      status.last_poll_at = Date.now();
      for (const update of updates.sort((a, b) => a.update_id - b.update_id)) {
        signal.throwIfAborted();
        if (cursor.offset !== undefined && update.update_id < cursor.offset) continue;
        const input = parse_telegram_input(update, access.source);
        if (input && can_access_telegram(access, input.target.chat_id, input.user_id)) {
          if (input.kind === "user_callback") void answer_telegram_callback(client, update.callback_query, signal);
          let proposal_send_wait: Promise<void> | undefined;
          await retry_database_while_busy(async () => {
            const reply = input.kind === "user_message" ? input.reply : undefined;
            if (reply?.kind === "invalid" || (reply?.kind === "bot_message" && reply.bot_source !== access.source)) return;
            if (input.kind === "user_message" && input.target.topic.kind === "topic") {
              const accepted = await db.execute("record_telegram_topic_text", { source: access.source, user_id: input.user_id,
                source_event_id: String(update.update_id), received_at: Date.now(), target: input.target, text: input.text,
                message_id: parse_telegram_message_id(update.message), reply,
                topic_name: parse_telegram_topic_name(update.message, input.target.topic.topic_id) }, signal);
              if (accepted) void client.request("sendChatAction", { chat_id: input.target.chat_id,
                message_thread_id: Number(input.target.topic.topic_id), action: "typing" }, signal).catch(() => undefined);
              return;
            }
            if (input.kind === "user_message") {
              const personal = handoff?.personal;
              const paired = personal?.chat_id === input.target.chat_id && personal.user_id === input.user_id;
              const command = /^\/switch ([0-9a-f-]+)$/iu.exec(input.text);
              const restore = z.uuid().safeParse(command?.[1]?.toLowerCase()).data;
              if (paired && (input.text === "/new" || restore)) {
                await db.execute("change_telegram_personal_main", { binding: personal, target: input.target,
                  update_id: String(update.update_id), restore, now: Date.now() }, signal);
              } else {
                await db.execute("record_general_text", { source: access.source, user_id: input.user_id, paired,
                  source_event_id: String(update.update_id), received_at: Date.now(), text: input.text, target: input.target,
                  message_id: parse_telegram_message_id(update.message), reply: parse_general_reply(update.message) }, signal);
              }
              return;
            }
            const scope = input.target.topic.kind === "general"
              ? await db.execute("get_client_scope", "general", signal)
              : await db.execute("get_telegram_topic_scope", input.target, signal);
            const operation = parse_topic_command(input, scope && "session_ref" in scope ? scope.session_ref : null,
              update.callback_query);
            if (operation) {
              if (operation.kind === "button" && input.kind === "user_callback" && scope && proposal_sends) {
                await (proposal_send_wait ??= proposal_sends.wait_for_proposal_send_bounded({ scope_ref: scope.id,
                  source: access.source, target_json: JSON.stringify(input.target), data: input.data }, signal));
              }
              await sessions.record({ operation, now: Date.now(), request_id: String(update.update_id), origin: {
                channel: "telegram", source: access.source, user_id: input.user_id, target: input.target,
                raw: input.data,
              } }, signal);
              return;
            }
            if (!scope || (input.kind === "user_callback" && input.target.topic.kind === "topic")) return;
            const authorization = { scope_ref: scope.id, source: access.source, principal: { kind: "user", id: input.user_id } } as const;
            const event = { source_event_id: String(update.update_id), kind: input.kind, payload_json: JSON.stringify({ data: input.data, target: input.target }) };
            await record_inbound_event(db, authorization, event, { signal });
          }, signal);
        }
        // Telegram acknowledges this offset on the next poll. Before that, a restart can redeliver.
        cursor.offset = update.update_id + 1;
        cursor.updated_at = Date.now();
      }
      if (updates.length === 0) await setTimeout(100, undefined, { signal });
    }
  } catch (error) {
    if (!signal.aborted) throw error;
  }
}

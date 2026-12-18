import type { SessionRuntime } from "../../bootstrap/session-runtime.js";
import { parse_topic_command } from "./session.js";
import { setTimeout } from "node:timers/promises";
import { record_inbound_event } from "../../runtime/ingress.js";
import { retry_database_while_busy, type Database } from "../../store/db.js";
import type { TelegramClient } from "./client.js";
import type { TelegramProposalSends } from "./proposal-send.js";
import { can_access_telegram, parse_telegram_input, parse_telegram_message_id, type TelegramAccess } from "./protocol.js";

export type TelegramPollStatus = { last_poll_at: number | null; connected: boolean };
export type TelegramPollCursor = { offset?: number; updated_at: number };

export async function poll_telegram(
  db: Database, client: TelegramClient, access: TelegramAccess, status: TelegramPollStatus, sessions: SessionRuntime, signal: AbortSignal,
  proposal_sends?: TelegramProposalSends, handoff?: { cursor: TelegramPollCursor; connection_signal: AbortSignal },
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
          let proposal_send_wait: Promise<void> | undefined;
          await retry_database_while_busy(async () => {
            const reply = input.kind === "user_message" ? input.reply : undefined;
            if (reply?.kind === "invalid" || (reply?.kind === "bot_message" && reply.bot_source !== access.source)) return;
            const scope = input.target.topic.kind === "general"
              ? await db.execute("get_client_scope", "general", signal)
              : await db.execute("get_telegram_topic_scope", input.target, signal);
            const operation = reply?.kind === "self_message" ? undefined
              : parse_topic_command(input, scope && "session_ref" in scope ? scope.session_ref : null,
                update.callback_query, access.source);
            if (operation) {
              if (operation.kind === "button" && input.kind === "user_callback" && scope && proposal_sends) {
                await (proposal_send_wait ??= proposal_sends.wait_for_proposal_send_bounded({ scope_ref: scope.id,
                  source: access.source, target_json: JSON.stringify(input.target), data: input.data }, signal));
              }
              await sessions.record({ operation, now: Date.now(), request_id: String(update.update_id), origin: {
                channel: "telegram", source: access.source, user_id: input.user_id, target: input.target,
                raw: input.kind === "user_message" ? input.text : input.data,
              } }, signal);
              return;
            }
            if (!scope) return;
            const payload = input.kind === "user_message" ? { text: input.text } : { data: input.data };
            const authorization = { scope_ref: scope.id, source: access.source, principal: { kind: "user", id: input.user_id } } as const;
            const event = { source_event_id: String(update.update_id), kind: input.kind, payload_json: JSON.stringify({ ...payload, target: input.target }) };
            const command = input.kind === "user_message" && reply?.kind !== "self_message"
              && (input.text === "/hrafn_receipt" ? "receipt" : input.text === "/health" && scope.kind === "general" ? "health" : null);
            if (command) {
              await db.execute("record_telegram_command", { request: { authorization, event, received_at: Date.now() },
                command, target: input.target }, signal);
            } else if (scope.kind === "session" && input.kind === "user_message") {
              await db.execute("record_topic_text", { authorization, source_event_id: event.source_event_id, received_at: Date.now(),
                target: input.target, text: input.text, message_id: parse_telegram_message_id(update.message), reply }, signal);
            } else {
              await record_inbound_event(db, authorization, event, { signal });
            }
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

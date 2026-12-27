import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { record_topic_intent_for_tests } from "./telegram-intent-fixture.js";
import { wait_for_for_tests } from "./core-fixture.js";
import { chat_id, type create_telegram_fixture_for_tests, telegram_callback_for_tests, topic_id, user_id } from "./telegram-fixture.js";

export function seed_topic_session_for_tests(path: string, name: string, thread = topic_id, user = user_id, update = 1) {
  // Delivery checks the bot, route and principal of the very first event in the scope.
  const receipt = record_topic_intent_for_tests(path, update, name, { kind: "create", args: { name } }, thread, user);
  return z.uuid().parse(JSON.parse(receipt).result.session_ref);
}

export const markup = z.object({ inline_keyboard: z.array(z.array(z.object({ text: z.string().min(1), callback_data: z.string().max(64) }))) });

export function build_topic_callback_for_tests(tg: Awaited<ReturnType<typeof create_telegram_fixture_for_tests>>,
  update: number, remote: number, data: string, user = user_id) {
  const message = tg.messages.get(remote);
  assert.equal(String(message?.chat_id), String(chat_id));
  assert.equal(message?.message_thread_id, topic_id);
  const buttons = markup.parse(message?.reply_markup).inline_keyboard.flat().filter(button => button.callback_data === data);
  assert.equal(buttons.length, 1, `expected one delivered button for ${data}`);
  const callback = telegram_callback_for_tests(update, user);
  callback.callback_query.data = z.string().parse(buttons[0]?.callback_data);
  callback.callback_query.message.message_id = remote;
  return callback;
}

export async function get_pending_callback_for_tests(db: DatabaseSync, tg: Awaited<ReturnType<typeof create_telegram_fixture_for_tests>>,
  update: number, input_ref: string) {
  const sent = db.prepare(`SELECT result_remote_message_id remote FROM outbox_messages
    WHERE dedupe_key='telegram:pending:'||? AND status='sent'`);
  await wait_for_for_tests(() => !!sent.get(input_ref)?.remote);
  const remote = Number(sent.get(input_ref)?.remote);
  return build_topic_callback_for_tests(tg, update, remote, `recover:withdraw_text:${input_ref}`);
}

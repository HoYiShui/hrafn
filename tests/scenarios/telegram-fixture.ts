import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import type { TestContext } from "node:test";
import { open_private_json } from "../../src/config/private-json.js";

export const chat_id = -111;
export const user_id = 42;
export const topic_id = 25;

export function telegram_message_for_tests(update_id: number, text: string, options: {
  chat?: number; user?: number; thread?: number;
} = {}) {
  return { update_id, message: { message_id: update_id, date: 1, chat: { id: options.chat ?? chat_id },
    from: { id: options.user ?? user_id, is_bot: false }, text,
    ...(options.thread !== undefined && { is_topic_message: true, message_thread_id: options.thread }) } };
}

export function telegram_callback_for_tests(update_id: number, user: number) {
  return { update_id, callback_query: { id: `synthetic-${update_id}`, from: { id: user, is_bot: false }, data: "synthetic-callback",
    message: { message_id: 1, date: 1, chat: { id: chat_id }, is_topic_message: true, message_thread_id: topic_id } } };
}

type Call = { method: string; args: Record<string, unknown> };
type Hook = (call: Call, response: ServerResponse, request_token: string) => Promise<boolean> | boolean;

export function seed_telegram_credential_for_tests(database: string, token: string, api_base: string, ref = randomUUID()) {
  const directory = `${database}.config`;
  open_private_json(directory, "telegram").create(ref, { token, api_base });
  return { HRAFN_CONFIG_DIR: directory, HRAFN_TELEGRAM_CREDENTIAL_REF: ref };
}

export async function create_telegram_fixture_for_tests(t: TestContext, bot_id = 781) {
  const token = `${bot_id}:${randomUUID()}`;
  const tokens = new Set([token]);
  const calls: Call[] = [];
  const hooks = new Map<string, Hook>();
  const pins = new Map<string, number>();
  const updates: { update_id: number }[] = [];
  const messages = new Map<number, Record<string, unknown>>();
  let next_message_id = 700;
  const errors: unknown[] = [];
  const server = createServer(async (req, response) => {
    try {
      const parts: Buffer[] = [];
      for await (const part of req) parts.push(part);
      const url = req.url ?? "";
      const request_token = url.split("/")[1]?.slice(3) ?? "";
      const prefix = `/bot${request_token}/`;
      assert.ok(tokens.has(request_token) && url.startsWith(prefix), "Telegram stub received an unexpected credential or path");
      assert.equal(req.method, "POST");
      const method = url.slice(prefix.length);
      const args: Record<string, unknown> = JSON.parse(Buffer.concat(parts).toString());
      const call = { method, args };
      calls.push(call);
      if (await hooks.get(method)?.(call, response, request_token)) return;
      const chat = String(args.chat_id);
      const message = Number(args.message_id);
      let result: unknown;
      switch (method) {
        case "sendChatAction":
          assert.equal(args.action, "typing");
          result = true;
          break;
        case "answerCallbackQuery":
          assert.ok(typeof args.callback_query_id === "string" && args.callback_query_id.length);
          result = true;
          break;
        case "getUpdates":
          result = updates.filter((update) => update.update_id >= Number(args.offset ?? 0));
          break;
        case "sendMessage": {
          const message_id = ++next_message_id;
          messages.set(message_id, args);
          result = { message_id, chat: { id: Number(chat) }, message_thread_id: args.message_thread_id };
          break;
        }
        case "getChat": {
          const pin = pins.get(chat);
          result = { id: Number(chat), ...(pin !== undefined && { pinned_message: { message_id: pin,
            from: { id: Number(token.split(":")[0]), is_bot: true } } }) };
          break;
        }
        case "pinChatMessage":
          assert.ok(messages.has(message), "pin must reference a message sent by the core");
          pins.set(chat, message);
          result = true;
          break;
        case "unpinChatMessage":
          assert.ok(messages.has(message), "unpin must reference a message sent by the core");
          if (pins.get(chat) === message) pins.delete(chat);
          result = true;
          break;
        default:
          throw new Error("Unexpected method");
      }
      if (!response.destroyed) response.end(JSON.stringify({ ok: true, result }));
    } catch (error) {
      errors.push(error);
      response.destroy();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  t.after(async () => {
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeAllConnections();
    await closed;
    assert.deepEqual(errors, []);
  });
  const api_base = `http://127.0.0.1:${address.port}`;
  const configured = new Map<string, ReturnType<typeof seed_telegram_credential_for_tests>>();
  return { calls, hooks, pins, updates, messages, token, tokens, api_base,
    env_for_database(database: string) {
      const selection = configured.get(database) ?? seed_telegram_credential_for_tests(database, token, api_base);
      configured.set(database, selection);
      return { ...selection, TELEGRAM_ALLOWED_CHAT_IDS: `${chat_id},-222`, TELEGRAM_ALLOWED_USER_IDS: `${user_id},43` };
    },
  };
}

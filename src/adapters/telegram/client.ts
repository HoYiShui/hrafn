import { setTimeout } from "node:timers/promises";
import { z } from "zod";
import { parse_json_with_unique_keys } from "../../contracts/strict-json.js";
import { create_telegram_https_transport } from "./https-transport.js";
import { telegram_updates } from "./protocol.js";

const telegram_envelope = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), result: z.unknown() }),
  z.object({ ok: z.literal(false), error_code: z.int(), parameters: z.object({ retry_after: z.int().positive() }).optional() }),
]);

const get_updates_timeout_s = 20;
const telegram_response_max_bytes = 2 * 1024 * 1024;
const telegram_integer_fields = new Set(["id", "update_id", "message_id", "message_thread_id", "date"]);

type TelegramMethod = "answerCallbackQuery" | "sendChatAction" | "sendMessage" | "getChat" | "pinChatMessage" | "unpinChatMessage" | "editMessageText" | "getMe";
export type TelegramResult = { kind: "ok"; value: unknown }
  | { kind: "rejected"; retry_after_ms: number | null } | { kind: "unknown" } | { kind: "credential_unavailable" };

async function read_telegram_json(body: AsyncIterable<Uint8Array> | null): Promise<unknown> {
  if (!body) return;
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of body) {
    size += chunk.length;
    if (size > telegram_response_max_bytes) return;
    chunks.push(chunk);
  }
  const text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, size));
  return parse_json_with_unique_keys(text, (key, value, context) => {
    if (typeof value === "number" && telegram_integer_fields.has(key)
        && (!context || !/^-?[0-9]+$/.test(context.source))) return NaN;
    return value;
  });
}

export function create_telegram_client(
  credential: string | (() => string | undefined), base_url = "https://api.telegram.org", tls?: { ca: Parameters<typeof create_telegram_https_transport>[0] },
) {
  const post_https = create_telegram_https_transport(tls?.ca);
  async function post(url: URL, body: string, signal: AbortSignal, timeout_ms: number) {
    if (url.protocol === "https:") {
      const response = await post_https(url, body, signal, timeout_ms);
      if (response?.statusCode === undefined || (response.statusCode >= 300 && response.statusCode < 400)) {
        response?.destroy();
        return;
      }
      return { status: response.statusCode, body: response };
    }
    return fetch(url, {
      method: "POST", headers: { "Content-Type": "application/json" }, body,
      signal: AbortSignal.any([signal, AbortSignal.timeout(timeout_ms)]), redirect: "error",
    });
  }

  async function call(
    method: TelegramMethod | "getUpdates", args: object, signal: AbortSignal, timeout_ms: number,
  ): Promise<TelegramResult> {
    try {
      const token = typeof credential === "string" ? credential : credential();
      if (!token) return { kind: "credential_unavailable" };
      const response = await post(new URL(`${base_url}/bot${token}/${method}`), JSON.stringify(args), signal, timeout_ms);
      if (!response) return { kind: "unknown" };
      const { status, body } = response;
      const parsed = telegram_envelope.safeParse(await read_telegram_json(body));
      if (!parsed.success) return { kind: "unknown" };
      if (status >= 200 && status < 300 && parsed.data.ok) {
        const result = parsed.data.result;
        if (method === "getUpdates" && Array.isArray(result)) {
          const updates = telegram_updates.safeParse(result);
          if (!updates.success) return { kind: "unknown" };
          return { kind: "ok", value: updates.data.map(update => JSON.stringify(update).includes(token)
            ? { update_id: update.update_id } : update) };
        }
        if (JSON.stringify(result)?.includes(token)) return { kind: "unknown" };
        return { kind: "ok", value: result };
      }
      if (!parsed.data.ok && status === parsed.data.error_code && status >= 400 && status < 500) {
        const retry_after_ms = status === 429 ? Math.max(1000, (parsed.data.parameters?.retry_after ?? 1) * 1000) : null;
        return { kind: "rejected", retry_after_ms };
      }
    } catch {
      return { kind: "unknown" };
    }
    return { kind: "unknown" };
  }
  return {
    async get_updates(offset: number | undefined, signal: AbortSignal) {
      const outcome = await call("getUpdates", { offset, timeout: get_updates_timeout_s, limit: 20,
        allowed_updates: ["message", "callback_query"] }, signal, 26_000);
      const updates = telegram_updates.safeParse(outcome.kind === "ok" ? outcome.value : undefined);
      if (!updates.success) {
        const delay = outcome.kind === "rejected" ? outcome.retry_after_ms ?? 1000 : 1000;
        await setTimeout(Math.min(delay, 86_400_000), undefined, { signal });
        return;
      }
      return updates.data;
    },
    request(method: TelegramMethod, args: object, signal: AbortSignal) {
      return call(method, args, signal, 4500);
    },
  };
}

export type TelegramClient = ReturnType<typeof create_telegram_client>;

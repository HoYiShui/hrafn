import { addAbortListener } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocket } from "ws";
import { z } from "zod";
import { parse_exchange_json } from "../wire.js";
import { address } from "./scope.js";

const channels = ["userFills", "orderUpdates"] as const;
type AccountChannel = typeof channels[number];
export type AccountStreamOptions = {
  url: string;
  user: string;
  signal: AbortSignal;
  on_event: (channel: AccountChannel, raw: string) => void;
  on_ready: () => void;
};

// Hyperliquid echoes the subscription in data and sends order updates without a user field.
const subscription = z.discriminatedUnion("type", [
  z.object({ type: z.literal("userFills"), user: address, aggregateByTime: z.literal(false).optional() }),
  z.object({ type: z.literal("orderUpdates"), user: address }),
]);
const frame = z.discriminatedUnion("channel", [
  z.object({ channel: z.literal("subscriptionResponse"), data: z.object({ method: z.literal("subscribe"), subscription }) }),
  z.object({ channel: z.literal("userFills"), data: z.object({ user: address, isSnapshot: z.boolean().optional(), fills: z.array(z.unknown()) }) }),
  z.object({ channel: z.literal("orderUpdates"), data: z.array(z.unknown()) }),
  z.object({ channel: z.literal("pong") }),
  z.object({ channel: z.literal("error") }),
]);

const handshake_timeout_ms = 10_000;
const subscription_timeout_ms = 10_000;
const ping_interval_ms = 30_000;
const pong_timeout_ms = 10_000;
const initial_retry_ms = 250;
const max_retry_ms = 30_000;
const max_payload_bytes = 8 * 1024 * 1024;
const max_pending_frames = 1024;

function run_account_connection(url: URL, user: string, { signal, on_event, on_ready }: AccountStreamOptions): Promise<boolean> {
  const closed = Promise.withResolvers<boolean>();
  const ws = new WebSocket(url, {
    followRedirects: false, perMessageDeflate: false, maxPayload: max_payload_bytes, handshakeTimeout: handshake_timeout_ms,
  });
  const awaiting_ack = new Set<AccountChannel>(channels);
  const pending: { channel: AccountChannel; raw: string }[] = [];
  let pending_bytes = 0;
  let ack_timer: ReturnType<typeof setTimeout> | undefined;
  let ping_timer: ReturnType<typeof setInterval> | undefined;
  let pong_timer: ReturnType<typeof setTimeout> | undefined;
  let healthy = false;
  let callback_failure: { error: unknown } | undefined;
  const disconnect = () => ws.terminate();
  const abort_listener = addAbortListener(signal, disconnect);

  ws.on("error", disconnect);
  ws.once("close", () => {
    abort_listener[Symbol.dispose]();
    clearTimeout(ack_timer);
    clearInterval(ping_timer);
    clearTimeout(pong_timer);
    if (callback_failure) closed.reject(callback_failure.error);
    else closed.resolve(healthy);
  });

  ws.once("open", () => {
    ack_timer = setTimeout(disconnect, subscription_timeout_ms);
    for (const type of channels) {
      ws.send(JSON.stringify({ method: "subscribe", subscription: {
        type, user, ...(type === "userFills" && { aggregateByTime: false }),
      } }), error => { if (error) disconnect(); });
    }
    ping_timer = setInterval(() => {
      if (ws.readyState !== WebSocket.OPEN || pong_timer !== undefined) return;
      pong_timer = setTimeout(disconnect, pong_timeout_ms);
      ws.send('{"method":"ping"}', error => { if (error) disconnect(); });
    }, ping_interval_ms);
  });

  ws.on("message", (data, binary) => {
    if (signal.aborted || ws.readyState !== WebSocket.OPEN) return;
    if (binary) return disconnect();
    const raw = data.toString();
    let incoming: unknown;
    try { incoming = parse_exchange_json(raw); }
    catch { return disconnect(); }
    const message = frame.safeParse(incoming).data;
    if (!message) return;
    try {
      switch (message.channel) {
        case "error":
          return disconnect();
        case "pong":
          if (pong_timer !== undefined) {
            clearTimeout(pong_timer);
            pong_timer = undefined;
            healthy = awaiting_ack.size === 0;
          }
          return;
        case "subscriptionResponse": {
          const { type, user: echoed_user } = message.data.subscription;
          if (echoed_user !== user || !awaiting_ack.delete(type) || awaiting_ack.size !== 0) return;
          clearTimeout(ack_timer);
          // Keep snapshots that arrive during subscription setup, including addressless order updates.
          for (const event of pending) {
            if (signal.aborted) return;
            on_event(event.channel, event.raw);
          }
          pending.length = 0;
          if (!signal.aborted) on_ready();
          return;
        }
        case "userFills":
        case "orderUpdates":
          if (message.channel === "userFills" && message.data.user !== user) return;
          if (awaiting_ack.size === 0) {
            on_event(message.channel, raw);
          } else {
            pending_bytes += Buffer.byteLength(raw);
            if (pending.length === max_pending_frames || pending_bytes > max_payload_bytes) return disconnect();
            pending.push({ channel: message.channel, raw });
          }
          return;
      }
    } catch (error) {
      callback_failure = { error };
      disconnect();
    }
  });
  return closed.promise;
}

/** Streams raw snapshots and updates until aborted. A callback failure closes the socket and rejects the promise. */
export async function start_account_stream(options: AccountStreamOptions): Promise<void> {
  const { signal } = options;
  if (signal.aborted) return;
  const user = address.safeParse(options.user).data;
  if (!user) throw new TypeError("Invalid Hyperliquid account address");
  const url = URL.parse(options.url);
  if (!url || (url.protocol !== "ws:" && url.protocol !== "wss:") || url.username || url.password || url.hash) {
    throw new TypeError("Invalid Hyperliquid WebSocket URL");
  }

  let retry_ms = initial_retry_ms;
  while (!signal.aborted) {
    if (await run_account_connection(url, user, options)) retry_ms = initial_retry_ms;
    if (signal.aborted) return;
    try { await delay(retry_ms, undefined, { signal }); }
    catch (error) { if (signal.aborted) return; throw error; }
    retry_ms = Math.min(2 * retry_ms, max_retry_ms);
  }
}

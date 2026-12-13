import { WebSocket } from "ws";
import { depth_stream, MarketBook, parse_market, type Exchange } from "./market.js";
import { get_stream_url, read_exchange, type Target } from "./transport.js";
import { parse_exchange_json } from "./wire.js";

const close_timeout_ms = 500;

export class MarketFeed {
  private readonly book: MarketBook;
  private close: (() => void) | undefined;

  constructor(readonly exchange: Exchange, private readonly target: Target, private readonly on_frame?: () => void) {
    this.book = new MarketBook(exchange);
  }

  get() { return this.book.get(Date.now()); }

  stop() { this.close?.(); }

  async connect(signal: AbortSignal) {
    if (signal.aborted) return;
    this.stop();
    const generation = this.book.start();
    const controller = new AbortController();
    const initial = AbortSignal.any([controller.signal, signal, AbortSignal.timeout(2000)]);
    const ready = Promise.withResolvers<void>();
    const ws = new WebSocket(get_stream_url(this.target, this.exchange), {
      followRedirects: false, perMessageDeflate: false, maxPayload: 256 * 1024, handshakeTimeout: 1500,
    });
    let pending: { text: string; at: number }[] | undefined = [];
    const disconnect = () => {
      if (controller.signal.aborted) return;
      this.book.disconnect(generation);
      initial.removeEventListener("abort", terminate);
      this.close = undefined;
      controller.abort();
      ready.resolve();
    };
    const terminate = () => {
      disconnect();
      ws.terminate();
    };
    this.close = () => {
      if (this.exchange !== "hyperliquid" || ws.readyState !== WebSocket.OPEN) return terminate();
      disconnect();
      const timeout = setTimeout(() => ws.terminate(), close_timeout_ms).unref();
      ws.once("close", () => clearTimeout(timeout));
      ws.close(1000);
    };
    ws.on("error", terminate).once("close", disconnect);
    initial.addEventListener("abort", terminate, { once: true });

    const record = (text: string, at: number) => {
      this.book.record(generation, parse_market(this.exchange, "ws", text), at);
      this.on_frame?.();
    };
    ws.on("message", (data, binary) => {
      if (controller.signal.aborted) return;
      const at = Date.now();
      try {
        if (binary) return terminate();
        const text = data.toString();
        const message = parse_exchange_json(text);
        if (message && typeof message === "object" && "channel" in message && message.channel === "subscriptionResponse"
            && this.exchange === "hyperliquid") return;
        if (pending && this.exchange === "backpack") {
          if (pending.length === 16) return terminate();
          pending.push({ text, at });
        } else record(text, at);
      } catch { if (!controller.signal.aborted) terminate(); }
    });
    ws.once("open", async () => {
      if (initial.aborted) return;
      try {
        ws.send(JSON.stringify(this.exchange === "hyperliquid"
          ? { method: "subscribe", subscription: { type: "l2Book", coin: "BTC" } }
          : { method: "SUBSCRIBE", params: [depth_stream] }));
        const text = await read_exchange(this.target, { kind: "market", exchange: this.exchange }, initial);
        initial.throwIfAborted();
        const observed = Date.now();
        this.book.record(generation, parse_market(this.exchange, "rest", text), observed);
        for (const frame of pending ?? []) record(frame.text, frame.at);
        pending = undefined;
        initial.removeEventListener("abort", terminate);
        ready.resolve();
      } catch {
        // stop() cancels the REST read while the close handshake is in progress.
        if (!controller.signal.aborted) terminate();
      }
    });
    await ready.promise;
  }
}

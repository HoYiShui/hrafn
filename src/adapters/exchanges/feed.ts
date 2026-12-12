import { WebSocket } from "ws";
import { depth_stream, MarketBook, parse_market, type Exchange } from "./market.js";
import { get_stream_url, read_exchange, type Target } from "./transport.js";
import { parse_exchange_json } from "./wire.js";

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
    const close = () => {
      if (controller.signal.aborted) return;
      this.book.disconnect(generation);
      initial.removeEventListener("abort", close);
      this.close = undefined;
      controller.abort();
      ws.terminate();
      ready.resolve();
    };
    this.close = close;
    ws.on("error", close).on("close", close);
    initial.addEventListener("abort", close, { once: true });

    const record = (text: string, at: number) => {
      this.book.record(generation, parse_market(this.exchange, "ws", text), at);
      this.on_frame?.();
    };
    ws.on("message", (data, binary) => {
      if (controller.signal.aborted) return;
      const at = Date.now();
      try {
        if (binary) return close();
        const text = data.toString();
        const message = parse_exchange_json(text);
        if (message && typeof message === "object" && "channel" in message && message.channel === "subscriptionResponse"
            && this.exchange === "hyperliquid") return;
        if (pending && this.exchange === "backpack") {
          if (pending.length === 16) return close();
          pending.push({ text, at });
        } else record(text, at);
      } catch { close(); }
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
        initial.removeEventListener("abort", close);
        ready.resolve();
      } catch { close(); }
    });
    await ready.promise;
  }
}

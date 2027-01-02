import { parse } from "lossless-json";
import { z } from "zod";
import { Decimal } from "decimal.js";
import { book_stale_after_ms, candle_interval, candle_interval_ms, market_instrument, positive_market_decimal,
  public_market_identity } from "../../../contracts/market.js";
import type { BestBidSample } from "../../../contracts/market-watch.js";
import { check_json_keys } from "../../../contracts/strict-json.js";
import { build_candle, has_valid_candle_prices, native_bar, native_time, type MarketCandle } from "./candle.js";

const ws_url = "wss://api.hyperliquid.xyz/ws";
const maintenance_ms = 1_000;
const idle_after_ms = 30_000;
const stale_after_ms = 15_000;
const handshake_timeout_ms = 5_000;
const ping_interval_ms = 20_000;
const pong_timeout_ms = 10_000;
const max_retry_ms = 30_000;
const max_frame_chars = 64 * 1024;

export const live_candle_args = z.strictObject({ instrument: market_instrument, interval: candle_interval });
type LiveCandleArgs = z.infer<typeof live_candle_args>;
export type LiveCandle = LiveCandleArgs & {
  kind: "live_candle";
  status: "connecting" | "live" | "stale" | "unavailable" | "disabled";
  observed_at_ms: number;
  candle: MarketCandle | null;
};

const native_frame = z.discriminatedUnion("channel", [
  z.object({ channel: z.literal("candle"), data: native_bar.extend({ i: candle_interval }) }),
  z.object({ channel: z.literal("pong") }),
]);

const bbo_header = z.object({ channel: z.literal("bbo"), data: z.object({ coin: market_instrument }) });
const bbo_level = z.object({ px: positive_market_decimal, sz: positive_market_decimal });
const native_bbo = bbo_header.extend({ data: bbo_header.shape.data.extend({ time: native_time,
  bbo: z.tuple([bbo_level.nullable(), bbo_level.nullable()]) }) });

type Instrument = BestBidSample["instrument"];
export type PublishBestBid = (instrument: Instrument, bid: BestBidSample | null) => void;
type BidSubscription = { publish: PublishBestBid; source_floor_ms: number };
type Observation = { candle: MarketCandle; observed_at_ms: number; received_at: number; generation: number };
type Subscription = LiveCandleArgs & { started_at: number; last_read_at: number; observation?: Observation };
type Connection = { ws: WebSocket; started_at: number; next_ping_at: number; pong_due_at: number };
type SubscriptionKey = `${LiveCandleArgs["instrument"]}:${LiveCandleArgs["interval"]}`;

function get_subscription_key(instrument: LiveCandleArgs["instrument"], interval: LiveCandleArgs["interval"]): SubscriptionKey {
  return `${instrument}:${interval}`;
}

export class HyperliquidLiveMarket {
  private readonly subscriptions = new Map<SubscriptionKey, Subscription>();
  private readonly bid_subscriptions = new Map<Instrument, BidSubscription>();
  private timer: NodeJS.Timeout | undefined;
  private connection: Connection | undefined;
  private generation = 0;
  private retry_at = 0;
  private retry_ms = maintenance_ms;
  private failed = false;
  private closed = false;

  constructor(private readonly enabled: boolean) {}

  read_live_candle(args: LiveCandleArgs): LiveCandle {
    const observed_at_ms = Date.now();
    const base = { kind: "live_candle", ...args, observed_at_ms } as const;
    if (!this.enabled) return { ...base, status: "disabled", candle: null };
    if (this.closed) return { ...base, status: "unavailable", candle: null };

    const now = performance.now();
    const key = get_subscription_key(args.instrument, args.interval);
    let subscription = this.subscriptions.get(key);
    if (subscription) subscription.last_read_at = now;
    else {
      subscription = { ...args, started_at: now, last_read_at: now };
      this.subscriptions.set(key, subscription);
      this.send_subscription("subscribe", subscription);
    }
    this.timer ??= setInterval(() => this.maintain_stream(), maintenance_ms).unref();
    this.start_connection_if_due(now);

    const observation = subscription.observation;
    if (!observation) return { ...base, candle: null,
      status: this.failed || now - subscription.started_at >= stale_after_ms ? "unavailable" : "connecting" };
    const { candle } = observation;
    const live = this.connection?.ws.readyState === WebSocket.OPEN && this.generation === observation.generation
      && now - observation.received_at < stale_after_ms
      && candle.open_time_ms <= observed_at_ms && observed_at_ms < candle.close_time_ms;
    return { ...base, status: live ? "live" : "stale", observed_at_ms: observation.observed_at_ms, candle };
  }

  update_best_bid_subscriptions(instruments: ReadonlySet<Instrument>, publish: PublishBestBid): void {
    if (!this.enabled || this.closed) return;
    for (const [instrument, previous] of this.bid_subscriptions) {
      if (instruments.has(instrument)) continue;
      this.bid_subscriptions.delete(instrument);
      this.send_bid_subscription("unsubscribe", instrument);
      previous.publish(instrument, null);
    }
    for (const instrument of instruments) {
      if (this.bid_subscriptions.has(instrument)) continue;
      this.bid_subscriptions.set(instrument, { publish, source_floor_ms: Date.now() });
      this.send_bid_subscription("subscribe", instrument);
    }
    if (this.subscriptions.size + this.bid_subscriptions.size === 0) this.stop_stream();
    else {
      this.timer ??= setInterval(() => this.maintain_stream(), maintenance_ms).unref();
      this.start_connection_if_due(performance.now());
    }
  }

  [Symbol.dispose](): void {
    this.closed = true;
    this.subscriptions.clear();
    this.bid_subscriptions.clear();
    this.stop_stream();
  }

  private stop_stream(): void {
    clearInterval(this.timer);
    this.timer = undefined;
    const connection = this.connection;
    this.connection = undefined;
    connection?.ws.close();
    this.failed = false;
    this.retry_at = 0;
    this.retry_ms = maintenance_ms;
  }

  private send_subscription(method: "subscribe" | "unsubscribe", { instrument, interval }: LiveCandleArgs): void {
    const ws = this.connection?.ws;
    if (ws?.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ method, subscription: { type: "candle", coin: instrument, interval } }));
    }
  }

  private send_bid_subscription(method: "subscribe" | "unsubscribe", coin: Instrument): void {
    const ws = this.connection?.ws;
    if (ws?.readyState !== WebSocket.OPEN) return;
    const bid = this.bid_subscriptions.get(coin);
    // Ignore a retained snapshot dated before this subscription, even if it is still fresh.
    if (method === "subscribe" && bid) bid.source_floor_ms = Math.max(bid.source_floor_ms, Date.now());
    ws.send(JSON.stringify({ method, subscription: { type: "bbo", coin } }));
  }

  private maintain_stream(): void {
    const now = performance.now();
    for (const [key, subscription] of this.subscriptions) {
      if (now - subscription.last_read_at < idle_after_ms) continue;
      this.subscriptions.delete(key);
      if (this.subscriptions.size + this.bid_subscriptions.size > 0) this.send_subscription("unsubscribe", subscription);
    }
    if (this.subscriptions.size + this.bid_subscriptions.size === 0) return this.stop_stream();

    const connection = this.connection;
    if (!connection) return this.start_connection_if_due(now);
    if (connection.ws.readyState === WebSocket.CONNECTING) {
      if (now - connection.started_at >= handshake_timeout_ms) this.mark_connection_failed(connection);
    } else if (connection.ws.readyState !== WebSocket.OPEN || now >= connection.pong_due_at) {
      this.mark_connection_failed(connection);
    } else if (now >= connection.next_ping_at) {
      connection.next_ping_at = Infinity;
      connection.pong_due_at = now + pong_timeout_ms;
      connection.ws.send('{"method":"ping"}');
    }
  }

  private start_connection_if_due(now: number): void {
    if (this.connection || now < this.retry_at) return;
    const ws = new WebSocket(ws_url);
    const connection = { ws, started_at: now, next_ping_at: Infinity, pong_due_at: Infinity };
    this.connection = connection;
    this.generation++;
    ws.addEventListener("open", () => {
      if (this.connection !== connection) return;
      connection.next_ping_at = performance.now() + ping_interval_ms;
      for (const subscription of this.subscriptions.values()) this.send_subscription("subscribe", subscription);
      for (const instrument of this.bid_subscriptions.keys()) this.send_bid_subscription("subscribe", instrument);
    });
    ws.addEventListener("message", event => this.record_frame(connection, event.data));
    ws.addEventListener("error", () => this.mark_connection_failed(connection));
    ws.addEventListener("close", () => this.mark_connection_failed(connection));
  }

  private mark_connection_failed(connection: Connection): void {
    if (this.connection !== connection) return;
    this.connection = undefined;
    this.failed = true;
    this.retry_at = performance.now() + this.retry_ms;
    this.retry_ms = Math.min(this.retry_ms * 2, max_retry_ms);
    this.publish_bid_gap();
    connection.ws.close();
  }

  private publish_bid_gap(): void {
    for (const [instrument, { publish }] of this.bid_subscriptions) publish(instrument, null);
  }

  private record_best_bid(raw: unknown, instrument: Instrument, observed_at_ms: number): void {
    const subscription = this.bid_subscriptions.get(instrument);
    if (!subscription) return;
    const { publish, source_floor_ms } = subscription;
    const frame = native_bbo.safeParse(raw);
    if (!frame.success) return publish(instrument, null);
    const { time: source_time_ms, bbo: [bid, ask] } = frame.data.data;
    if (!bid || source_time_ms < source_floor_ms || source_time_ms > observed_at_ms || observed_at_ms - source_time_ms > book_stale_after_ms
      || (ask && new Decimal(bid.px).gt(ask.px))) return publish(instrument, null);
    subscription.source_floor_ms = source_time_ms;
    this.retry_ms = maintenance_ms;
    this.failed = false;
    publish(instrument, { ...public_market_identity, instrument, kind: "best_bid", status: "current",
      source_time_ms, observed_at_ms, price: bid.px });
  }

  private record_frame(connection: Connection, text: unknown): void {
    if (this.connection !== connection) return;
    if (typeof text !== "string" || text.length > max_frame_chars) return this.publish_bid_gap();
    const observed_at_ms = Date.now();
    const received_at = performance.now();
    try {
      const raw = parse(text);
      check_json_keys(text, "__proto__");
      if (raw && typeof raw === "object" && "channel" in raw && raw.channel === "bbo") {
        const header = bbo_header.safeParse(raw);
        if (!header.success) return this.publish_bid_gap();
        return this.record_best_bid(raw, header.data.data.coin, observed_at_ms);
      }
      const frame = native_frame.safeParse(raw);
      if (!frame.success) return;
      if (frame.data.channel === "pong") {
        connection.pong_due_at = Infinity;
        connection.next_ping_at = received_at + ping_interval_ms;
        return;
      }
      const bar = frame.data.data;
      const subscription = this.subscriptions.get(get_subscription_key(bar.s, bar.i));
      const duration = candle_interval_ms[bar.i];
      if (!subscription || bar.t % duration !== 0 || bar.T - bar.t !== duration - 1
          || observed_at_ms < bar.t || observed_at_ms > bar.T || !has_valid_candle_prices(bar)) return;
      subscription.observation = { candle: build_candle(bar), observed_at_ms, received_at, generation: this.generation };
      this.retry_ms = maintenance_ms;
      this.failed = false;
    } catch {
      // An unreadable frame may have been a bid update. Keep no crossing baseline across it.
      this.publish_bid_gap();
    }
  }
}

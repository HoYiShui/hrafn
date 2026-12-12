import { z } from "zod";
import type { DecimalString } from "../../contracts/protocols.js";
import { decimal, get_freshness } from "../../contracts/facts.js";
import { Finance, microseconds, milliseconds, parse_exchange_json, positive } from "./wire.js";

export type Exchange = "hyperliquid" | "backpack";
type Level = { price: DecimalString; quantity: DecimalString };
type Depth = { bids: Level[]; asks: Level[] };
type Frame = Depth & { exchange: Exchange; source_time_us: string | null } & (
  | { kind: "snapshot"; transport: "rest" | "ws"; update_id: string | null }
  | { kind: "delta"; transport: "ws"; first_id: string; update_id: string });

const level = z.object({ px: positive, sz: positive }).transform(({ px, sz }) => ({ price: px, quantity: sz }));
const levels = z.array(level).min(1).max(100);
const l2 = z.object({ coin: z.literal("BTC"), time: milliseconds.nullish(), levels: z.tuple([levels, levels]) });
const sequence = z.string().regex(/^(0|[1-9]\d{0,29})$/);
const side = z.array(z.tuple([positive, positive]).transform(([price, quantity]) => ({ price, quantity }))).min(1).max(100);
const depth = z.object({ timestamp: microseconds.nullish(), lastUpdateId: sequence, bids: side, asks: side });
const changes = z.array(z.tuple([positive, decimal.refine(v => new Finance(v).gte(0))])
  .transform(([price, quantity]) => ({ price, quantity }))).max(2048);
export const depth_stream = "depth.1000ms.BTC_USDC";
const update = z.object({ stream: z.literal(depth_stream), data: z.object({ s: z.literal("BTC_USDC"),
  e: z.literal("depth"), T: microseconds.nullish(), U: sequence, u: sequence, b: changes, a: changes }) });

function is_ordered({ bids, asks }: Depth) {
  const bid = bids[0], ask = asks[0];
  return !!bid && !!ask && new Finance(bid.price).lt(ask.price)
    && bids.every((v, i) => !i || new Finance(v.price).lt(bids[i - 1]!.price))
    && asks.every((v, i) => !i || new Finance(v.price).gt(asks[i - 1]!.price));
}

export function parse_market(exchange: Exchange, transport: "rest" | "ws", text: string): Frame {
  const raw = parse_exchange_json(text);
  if (exchange === "hyperliquid") {
    const data = transport === "rest" ? l2.parse(raw) : z.object({ channel: z.literal("l2Book"), data: l2 }).parse(raw).data;
    const [bids, asks] = data.levels;
    if (!is_ordered({ bids, asks })) throw new Error("Invalid L2 snapshot");
    return { kind: "snapshot", exchange, transport, source_time_us: data.time ?? null, update_id: null, bids, asks };
  }
  if (transport === "rest") {
    const data = depth.parse(raw);
    const first_bid = data.bids[0], last_bid = data.bids.at(-1);
    if (first_bid && last_bid && new Finance(first_bid.price).lt(last_bid.price)) data.bids.reverse();
    if (!is_ordered(data)) throw new Error("Invalid depth snapshot");
    return { kind: "snapshot", exchange, transport, source_time_us: data.timestamp ?? null,
      update_id: data.lastUpdateId, bids: data.bids, asks: data.asks };
  }
  const { T, U, u, b, a } = update.parse(raw).data;
  if (BigInt(U) > BigInt(u) || !(b.length || a.length)) throw new Error("Invalid update range");
  return { kind: "delta", exchange, transport, first_id: U, update_id: u, source_time_us: T ?? null, bids: b, asks: a };
}

function apply_changes(previous: Level[], changes: Level[], side: "bid" | "ask") {
  // A limited REST book says nothing about prices beyond the last known level.
  const boundary = previous.at(-1);
  if (!boundary) return [];
  const direction = side === "bid" ? -1 : 1;
  const levels = new Map(previous.map(level => [new Finance(level.price).toFixed(), level]));
  const seen = new Set<string>();
  for (const level of changes) {
    const price = new Finance(level.price);
    const key = price.toFixed();
    if (seen.has(key)) return [];
    seen.add(key);
    if (price.cmp(boundary.price) * direction > 0) continue;
    if (new Finance(level.quantity).isZero()) levels.delete(key);
    else levels.set(key, level);
  }
  return [...levels.values()].sort((a, b) => new Finance(a.price).cmp(b.price) * direction).slice(0, 100);
}

type Sample = { frame: Frame; depth: Depth; observed_at_ms: number };

function has_same_depth(left: Depth, right: Depth) {
  return JSON.stringify([left.bids, left.asks]) === JSON.stringify([right.bids, right.asks]);
}

export class MarketBook {
  private generation = 0;
  private sample?: Sample;
  private backpack_watermark?: { id: bigint; conflict: boolean };
  private state: "disconnected" | "awaiting_snapshot" | "ready" | "conflict" | "gap" | "invalid_time" | "expired" = "disconnected";

  constructor(readonly exchange: Exchange) {}

  start() {
    this.state = "awaiting_snapshot";
    return ++this.generation;
  }

  disconnect(generation: number) {
    if (generation === this.generation) this.state = "disconnected";
  }

  record(generation: number, frame: Frame, observed_at_ms: number) {
    if (generation !== this.generation || this.state === "disconnected" || frame.exchange !== this.exchange) return;
    this.mark_expired_if_stale(observed_at_ms);
    if (frame.update_id !== null) {
      this.record_backpack(frame, BigInt(frame.update_id), observed_at_ms);
      return;
    }
    const source = frame.source_time_us;
    const previous = this.sample?.frame;
    if (!source || get_freshness(source, observed_at_ms, observed_at_ms) === "unknown") {
      this.state = "invalid_time";
      return;
    }
    if (previous?.source_time_us) {
      if (source < previous.source_time_us) return;
      if (source === previous.source_time_us) {
        if (!has_same_depth(frame, previous)) this.state = "conflict";
        return;
      }
    }
    this.record_sample({ frame, depth: frame, observed_at_ms });
  }

  private record_backpack(frame: Frame, id: bigint, observed_at_ms: number) {
    const sample = this.sample;
    const previous = sample?.frame;
    const watermark = this.backpack_watermark;
    if (watermark && id < watermark.id) return;
    if (frame.kind === "delta" && !watermark) return;
    if (watermark?.id === id && watermark.conflict) {
      this.state = "conflict";
      return;
    }
    this.backpack_watermark = { id, conflict: false };

    if (sample && frame.update_id === previous?.update_id) {
      // A REST snapshot already includes a delta ending at the same sequence.
      const conflict = frame.kind === "delta"
        ? previous.kind === "delta" && (frame.first_id !== previous.first_id || !has_same_depth(frame, previous))
        : !has_same_depth(frame, sample.depth);
      if (conflict) {
        this.backpack_watermark.conflict = true;
        this.state = "conflict";
        return;
      }
      if (frame.kind === "delta" || this.state === "ready" || frame.source_time_us === previous.source_time_us) return;
    }

    const source = frame.source_time_us;
    if (!source || (previous?.source_time_us && source < previous.source_time_us)
        || get_freshness(source, observed_at_ms, observed_at_ms) === "unknown") {
      this.state = "invalid_time";
      return;
    }
    if (frame.kind === "snapshot") {
      this.record_sample({ frame, depth: frame, observed_at_ms });
      return;
    }
    if (this.state !== "ready" || !sample || previous?.update_id == null) return;
    if (BigInt(frame.first_id) > BigInt(previous.update_id) + 1n) {
      this.state = "gap";
      return;
    }
    const depth = { bids: apply_changes(sample.depth.bids, frame.bids, "bid"),
      asks: apply_changes(sample.depth.asks, frame.asks, "ask") };
    if (!is_ordered(depth)) {
      this.state = "gap";
      return;
    }
    this.record_sample({ frame, depth, observed_at_ms });
  }

  private record_sample(sample: Sample) {
    this.sample = sample;
    this.state = "ready";
    this.mark_expired_if_stale(sample.observed_at_ms);
  }

  private mark_expired_if_stale(now: number) {
    const sample = this.sample;
    if (this.state === "ready" && sample && get_freshness(sample.frame.source_time_us, sample.observed_at_ms, now) === "stale") {
      this.state = "expired";
    }
  }

  get(now: number) {
    this.mark_expired_if_stale(now);
    const sample = this.sample;
    const bid = sample?.depth.bids[0], ask = sample?.depth.asks[0];
    const status = !sample || this.state === "conflict" || this.state === "invalid_time" ? "unknown"
      : this.state !== "ready" ? "stale" : get_freshness(sample.frame.source_time_us, sample.observed_at_ms, now);
    return { exchange: this.exchange, market: this.exchange === "hyperliquid" ? "BTC" : "BTC_USDC",
      status, reason: this.state === "ready" ? status : this.state, transport: sample?.frame.transport ?? null,
      observed_at_ms: sample?.observed_at_ms ?? null, source_time_us: sample?.frame.source_time_us ?? null,
      update_id: sample?.frame.update_id ?? null, quote: status === "current" && bid && ask ? { bid, ask } : null };
  }
}

import { Decimal } from "decimal.js";
import { z } from "zod";
import { book_stale_after_ms } from "../contracts/market.js";
import { bid_sample, type BestBidSample } from "../contracts/market-watch.js";
import { instant, price_cross_trigger } from "../contracts/watch.js";

export const live_bid_available = "正在观察 Hyperliquid 主网实时买一";
export const live_bid_unknown = "缺少连续的 Hyperliquid 主网实时买一，条件未知";
const watch_fence = z.object({ watch_ref: z.uuid(), registered_at_ms: instant, control_revision: z.int().nullable() });
export const live_price_watch = watch_fence.extend({ trigger: price_cross_trigger, last_trigger_source_time_ms: instant.nullable(),
  capability_status: z.string(), detail: z.string().nullable() });
export const live_price_crossing = watch_fence.extend({ previous: bid_sample, sample: bid_sample });
export const live_price_health = watch_fence.extend({ available: z.boolean() });
type LivePriceWatch = z.infer<typeof live_price_watch>;
type Crossing = z.infer<typeof live_price_crossing>;
type Instrument = BestBidSample["instrument"];
type Tracked = { watch: LivePriceWatch; previous?: BestBidSample | undefined; queued_at_ms?: number };

export function is_price_crossing(trigger: Pick<LivePriceWatch["trigger"], "price" | "direction">, before: string, after: string) {
  const direction = trigger.direction === "up" ? 1 : -1;
  return new Decimal(before).cmp(trigger.price) * direction < 0 && new Decimal(after).cmp(trigger.price) * direction >= 0;
}

export function is_contiguous_bid(previous: BestBidSample, sample: BestBidSample) {
  return previous.instrument === sample.instrument && previous.source_time_ms <= sample.source_time_ms
    && previous.observed_at_ms <= sample.observed_at_ms
    && sample.observed_at_ms - previous.source_time_ms <= book_stale_after_ms;
}

export class LivePriceCrosses {
  private watches = new Map<string, Tracked>();
  private instruments = new Map<Instrument, Tracked[]>();
  private bids = new Map<Instrument, BestBidSample>();

  update_watches(watches: LivePriceWatch[]) {
    const next = new Map<string, Tracked>();
    for (const watch of watches) {
      const tracked = this.watches.get(watch.watch_ref);
      next.set(watch.watch_ref, tracked?.watch.control_revision === watch.control_revision
        && tracked.watch.registered_at_ms === watch.registered_at_ms ? { ...tracked, watch } : { watch });
    }
    this.watches = next;
    this.instruments = Map.groupBy(next.values(), ({ watch }) => watch.trigger.instrument);
    return new Set(this.instruments.keys());
  }

  list_changed_health(now: number) {
    return Array.from(this.watches.values()).flatMap(({ watch, previous }) => {
      const available = !!previous && now >= previous.observed_at_ms && now - previous.source_time_ms <= book_stale_after_ms;
      return watch.detail === (available ? live_bid_available : live_bid_unknown)
        && watch.capability_status === (available ? "available" : "degraded") ? [] : [{ ...watch, available }];
    });
  }

  list_best_bids() {
    return Array.from(this.bids.values());
  }

  record_best_bid(instrument: Instrument, sample: BestBidSample | null): Crossing[] {
    const latest = this.bids.get(instrument);
    if (latest && sample && (sample.source_time_ms < latest.source_time_ms || sample.observed_at_ms < latest.observed_at_ms)) sample = null;
    if (sample) this.bids.set(instrument, sample);
    else this.bids.delete(instrument);
    const crossings: Crossing[] = [];
    for (const tracked of this.instruments.get(instrument) ?? []) {
      const { watch, previous, queued_at_ms } = tracked;
      const bid = sample && sample.source_time_ms >= watch.registered_at_ms ? sample : undefined;
      tracked.previous = bid;
      if (!bid || !previous || !is_contiguous_bid(previous, bid) || (watch.trigger.once && queued_at_ms !== undefined)) continue;
      const last = queued_at_ms ?? watch.last_trigger_source_time_ms;
      if (last !== null && (bid.source_time_ms <= last || bid.source_time_ms - last < watch.trigger.cooldown_ms)) continue;
      if (!is_price_crossing(watch.trigger, previous.price, bid.price)) continue;
      tracked.queued_at_ms = bid.source_time_ms;
      crossings.push({ watch_ref: watch.watch_ref, registered_at_ms: watch.registered_at_ms,
        control_revision: watch.control_revision, previous, sample: bid });
    }
    return crossings;
  }
}

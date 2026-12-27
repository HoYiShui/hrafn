import type { DatabaseSync } from "node:sqlite";
import { Decimal } from "decimal.js";
import { z } from "zod";
import { book_stale_after_ms } from "../contracts/market.js";
import { market_watch_sample, market_watch_slot_ms as minute } from "../contracts/market-watch.js";
import { instant, market_watch_source, positive_price, price_cross_trigger } from "../contracts/watch.js";
import { get_closed_candle_check } from "../watch/close-display.js";

const bid_check = z.object({ record_ref: z.uuid(), watch_ref: z.uuid(), trigger: price_cross_trigger,
  slot_ms: instant, checked_at_ms: instant, sample: market_watch_sample, disposition: z.string(),
  skipped_slots: z.int().nonnegative(), previous: z.object({ price: positive_price, source_time_ms: instant }).nullable(),
  cooldown_until_ms: instant.nullable(), observation_mode: z.literal("live_bbo").optional() });

// Only use sibling Watches still present in the authorized input. A cancellation recheck can remove one
// without invalidating a surviving close. Match the original checks, not generated replies or chart marks.
export function list_close_crossings(db: DatabaseSync, session: string, payload: string, close_ref: string) {
  const close = db.prepare(`SELECT entry.value AS check_json,w.pinned_version_id,r.created_at FROM json_each(?1,'$.checks') entry
    JOIN context_records r ON r.id=?2 AND r.session_id=?3 AND r.kind='receipt' AND r.source='${market_watch_source}'
    JOIN watches w ON w.id=r.scope_json->>'watch_ref' AND w.session_id=r.session_id
      AND w.pinned_version_id=r.scope_json->>'system_version_ref' AND w.intent_json->'trigger'=entry.value->'trigger'
    WHERE entry.value->>'record_ref'=r.id AND entry.value->>'watch_ref'=w.id AND entry.value->>'system_version_ref'=w.pinned_version_id
      AND entry.value->>'disposition'='triggered' AND json_remove(entry.value->'query','$.as_of_ms')=entry.value->'trigger'
      AND entry.value->>'$.query.as_of_ms'=?1->>'slot_ms' AND r.source_revision=CAST(?1->>'slot_ms' AS TEXT)
      AND r.content_json->>'slot_ms'=?1->>'slot_ms' AND r.account_id IS NULL AND r.observed_at=entry.value->>'$.sample.observed_at_ms'
      AND json_remove(r.content_json,'$.slot_ms','$.checked_at_ms')=json_remove(entry.value,'$.record_ref')
      AND NOT EXISTS (SELECT 1 FROM context_records n WHERE n.supersedes_id=r.id)`).get(payload, close_ref, session);
  const check = typeof close?.check_json === "string" && get_closed_candle_check(JSON.parse(close.check_json));
  if (!check || !close) return [];
  const { instrument, interval, candles: [bar] } = check.sample;
  const rows = db.prepare(`SELECT r.id,r.content_json FROM context_records r
    JOIN watches w ON w.id=r.scope_json->>'watch_ref' AND w.session_id=r.session_id
      AND w.pinned_version_id=:version AND w.intent_json->'trigger'=r.content_json->'trigger'
    WHERE r.session_id=:session AND r.kind='receipt' AND r.source='${market_watch_source}' AND r.account_id IS NULL
      AND r.created_at>=:start AND r.created_at<:end AND r.created_at=r.content_json->>'checked_at_ms'
      AND r.scope_json->>'system_version_ref'=:version AND r.content_json->>'system_version_ref'=:version
      AND r.content_json->>'watch_ref'=w.id AND w.id IN (SELECT value->>'watch_ref' FROM json_each(:payload,'$.checks')
        WHERE value->>'system_version_ref'=:version AND value->>'$.query.kind'='price_cross' AND value->>'$.query.instrument'=:instrument)
      AND r.content_json->>'$.query.kind'='price_cross' AND r.content_json->>'$.query.instrument'=:instrument
      AND r.content_json->>'$.query.as_of_ms'=r.content_json->>'slot_ms' AND r.source_revision=CAST(r.content_json->>'slot_ms' AS TEXT)
      AND r.observed_at=r.content_json->>'$.sample.observed_at_ms'
      AND NOT EXISTS (SELECT 1 FROM context_records n WHERE n.supersedes_id=r.id)
    ORDER BY r.created_at DESC, r.rowid DESC`).iterate({ session, payload, version: z.uuid().parse(close.pinned_version_id), instrument,
    start: bar.open_time_ms, end: instant.parse(close.created_at) });
  const subsequent = new Map<string, Set<number>>();
  const matched = new Set<string>();
  const results = [];
  for (const row of rows) {
    const parsed = bid_check.safeParse({ ...JSON.parse(String(row.content_json)), record_ref: row.id });
    if (!parsed.success) continue;
    const { watch_ref, record_ref, trigger, slot_ms, checked_at_ms, previous, sample, disposition, skipped_slots, cooldown_until_ms } = parsed.data;
    const live = parsed.data.observation_mode === "live_bbo";
    if (matched.has(watch_ref) || trigger.instrument !== instrument || sample.status !== "current" || sample.kind !== "best_bid"
      || sample.instrument !== instrument || slot_ms % minute || slot_ms < bar.open_time_ms || slot_ms >= bar.close_time_ms
      || sample.source_time_ms < slot_ms
      || sample.source_time_ms >= slot_ms + minute || sample.source_time_ms > sample.observed_at_ms || sample.observed_at_ms > checked_at_ms
      || (live ? sample.observed_at_ms : checked_at_ms) - sample.source_time_ms > book_stale_after_ms) continue;
    const slots = subsequent.get(watch_ref) ?? new Set<number>();
    subsequent.set(watch_ref, slots);
    slots.add(slot_ms);
    if (disposition !== "triggered" || skipped_slots || !previous || (live
      ? previous.source_time_ms > sample.source_time_ms || sample.observed_at_ms - previous.source_time_ms > book_stale_after_ms
      : previous.source_time_ms < slot_ms - minute || previous.source_time_ms >= slot_ms)
      || (cooldown_until_ms !== null && sample.source_time_ms < cooldown_until_ms)) continue;
    const direction = trigger.direction === "up" ? 1 : -1;
    if (new Decimal(previous.price).cmp(trigger.price) * direction >= 0 || new Decimal(sample.price).cmp(trigger.price) * direction < 0) continue;
    const side = new Decimal(bar.close).cmp(trigger.price);
    results.push({ watch_ref, record_ref, instrument, interval, direction: trigger.direction, threshold: trigger.price,
      previous_best_bid: previous, triggered_best_bid: { price: sample.price, source_time_ms: sample.source_time_ms },
      trade_close: bar.close, close_time_ms: bar.close_time_ms, close_side: side === 0 ? "at" : side > 0 ? "above" : "below",
      result: side === 0 ? "at_threshold" : side * direction > 0 ? "crossed_side_at_close" : "false_breakout_candidate",
      missing_bid_slots_after_trigger: (bar.close_time_ms - slot_ms) / minute - slots.size,
      evidence_limit: live ? "The crossing comes from two consecutive public best bids. Quotes cannot establish trades or the price path between updates."
        : "Minute best bids are quotes, not trades. Compare endpoints only. Intrabar path and touches are unknown." });
    matched.add(watch_ref);
  }
  return results;
}

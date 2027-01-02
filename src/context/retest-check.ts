import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { market_watch_sample, market_watch_query } from "../contracts/market-watch.js";
import { last_watch_check, retest_stage } from "../contracts/personal-watch.js";
import { instant, market_watch_source } from "../contracts/watch.js";

const point = z.object({ record_ref: z.uuid() });
const progress = z.object({ touch: point.optional(), close: point.optional(), interruption_ref: z.uuid().optional() });
const receipt = z.object({ stage: retest_stage, prior: progress, next: progress, sample: market_watch_sample,
  query: market_watch_query, checked_at_ms: instant, skipped_slots: z.int().nonnegative(), disposition: z.string() });

// Resume clears the baseline but retains the sampling cursor. Only a receipt matching
// the current baseline or the exact terminal record can describe this registration.
export function get_retest_check(db: DatabaseSync, watch_ref: string) {
  const rows = db.prepare(`SELECT r.id,r.content_json FROM watches w JOIN market_watch_state s ON s.watch_id=w.id
    JOIN context_records r ON r.session_id=w.session_id AND r.kind='receipt' AND r.account_id IS NULL
      AND r.source=? AND r.source_revision=CAST(s.checked_slot_ms AS TEXT)
      AND r.scope_json->>'watch_ref'=w.id AND r.scope_json->>'system_version_ref'=w.pinned_version_id
      AND r.content_json->>'watch_ref'=w.id AND r.content_json->>'system_version_ref'=w.pinned_version_id
      AND r.content_json->'trigger'=w.intent_json->'trigger' AND r.content_json->'next'=s.baseline_json
      AND r.content_json->>'slot_ms'=s.checked_slot_ms AND r.content_json->>'$.query.as_of_ms'=s.checked_slot_ms
      AND r.created_at=r.content_json->>'checked_at_ms' AND r.observed_at IS r.content_json->>'$.sample.observed_at_ms'
      AND r.content_json->>'stage'=s.baseline_json->>'stage'
      AND r.content_json->>'$.query.instrument'=w.intent_json->>'$.trigger.instrument'
      AND (r.content_json->>'$.query.kind'='price_cross' OR r.content_json->>'$.query.interval'=w.intent_json->>'$.trigger.interval')
    WHERE w.id=? AND ((w.status='active' AND r.content_json->>'stage' IN ('waiting','touched','confirmed','interrupted'))
      OR (w.status='completed' AND w.registration_json->>'terminal_record_ref'=r.id
        AND w.registration_json->>'outcome'=r.content_json->>'stage'))
      AND NOT EXISTS (SELECT 1 FROM context_records n WHERE n.supersedes_id=r.id) LIMIT 2`).all(market_watch_source, watch_ref);
  const row = rows[0];
  if (rows.length !== 1 || typeof row?.content_json !== "string" || typeof row.id !== "string") return;
  const value = receipt.safeParse(JSON.parse(row.content_json)).data;
  if (!value) return;
  const { stage, prior, next, sample, query, checked_at_ms, skipped_slots, disposition } = value;
  const times = { as_of_ms: query.as_of_ms, checked_at_ms, skipped_slots };
  const last_check = last_watch_check.safeParse(sample.status === "unknown" || stage === "interrupted"
    ? { ...times, kind: "unknown", reason: sample.status === "unknown" ? sample.reason : skipped_slots ? "missed_slot" : "invalid_sample" }
    : { ...times, disposition, source_time_ms: sample.source_time_ms, ...(sample.kind === "candles"
      ? { kind: "close", price: sample.candles[0].close } : { kind: "best_bid", price: sample.price }) }).data;
  if (!last_check) return;
  const evidence = stage === "retested" || stage === "invalidated" ? prior : next;
  return { stage, record_ref: row.id, last_check,
    ...(evidence.touch && { touch_ref: evidence.touch.record_ref }), ...(evidence.close && { close_ref: evidence.close.record_ref }),
    ...(next.interruption_ref && { interruption_ref: next.interruption_ref }) };
}

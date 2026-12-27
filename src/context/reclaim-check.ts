import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { instant, market_watch_source } from "../contracts/watch.js";
import { get_candle_reclaim_check } from "../watch/candle-reclaim.js";
import { applicable } from "../watch/lifecycle.js";

const timing = z.object({ slot_ms: instant, checked_at_ms: instant, skipped_slots: z.int().nonnegative() });

export function get_latest_candle_reclaim_check(db: DatabaseSync, watch_ref: string) {
  const rows = db.prepare(`SELECT r.id,r.content_json,r.observed_at FROM watches w
    JOIN market_watch_state s ON s.watch_id=w.id
    JOIN context_records r ON r.session_id=w.session_id AND r.kind='receipt' AND r.account_id IS NULL
      AND r.source=? AND r.source_revision=CAST(s.checked_slot_ms AS TEXT)
      AND r.scope_json->>'watch_ref'=w.id AND r.content_json->>'watch_ref'=w.id
      AND r.scope_json->>'system_version_ref'=w.pinned_version_id AND r.content_json->>'system_version_ref'=w.pinned_version_id
      AND r.content_json->'trigger'=w.intent_json->'trigger' AND r.content_json->>'$.query.as_of_ms'=s.checked_slot_ms
      AND r.created_at=r.content_json->>'checked_at_ms'
    WHERE w.id=? AND w.status='active' AND ${applicable}
      AND (w.registration_json->>'$.resumed_at_ms' IS NULL OR s.checked_slot_ms>w.registration_json->>'$.resumed_at_ms')
      AND NOT EXISTS (SELECT 1 FROM context_records n WHERE n.supersedes_id=r.id) LIMIT 2`).all(market_watch_source, watch_ref);
  const row = rows[0];
  if (rows.length !== 1 || typeof row?.content_json !== "string" || typeof row.id !== "string") return;
  const value: unknown = JSON.parse(row.content_json);
  const check = get_candle_reclaim_check(value);
  const times = timing.safeParse(value);
  if (!check || !times.success) return;
  const { sample, query, disposition, cooldown_until_ms } = check;
  const { slot_ms, checked_at_ms, skipped_slots } = times.data;
  if (query.as_of_ms > slot_ms) return;
  if (sample.status === "current" ? query.as_of_ms !== slot_ms || sample.observed_at_ms !== row.observed_at
    || sample.observed_at_ms > checked_at_ms : row.observed_at !== null) return;
  return { record_ref: row.id, as_of_ms: query.as_of_ms, checked_at_ms, skipped_slots, sample, disposition,
    ...(cooldown_until_ms !== undefined && { cooldown_until_ms }) };
}

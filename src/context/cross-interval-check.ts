import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { instant, market_watch_source } from "../contracts/watch.js";
import { get_cross_interval_close_check } from "../watch/cross-interval-close.js";
import { applicable } from "../watch/lifecycle.js";

const timing = z.object({ slot_ms: instant, checked_at_ms: instant, skipped_slots: z.int().nonnegative(),
  watch_revision: z.int().positive() });

export function list_cross_interval_close_checks(db: DatabaseSync, session: string, watch_ref: string, known_at_ms: number) {
  const rows = db.prepare(`SELECT r.id,r.content_json,r.observed_at FROM watches w
    JOIN context_records r ON r.session_id=w.session_id AND r.kind='receipt' AND r.account_id IS NULL AND r.source=?
      AND r.scope_json->>'watch_ref'=w.id AND r.content_json->>'watch_ref'=w.id
      AND r.scope_json->>'system_version_ref'=w.pinned_version_id AND r.content_json->>'system_version_ref'=w.pinned_version_id
      AND r.content_json->'trigger'=w.intent_json->'trigger'
      AND r.source_revision=CAST(r.content_json->>'$.query.as_of_ms' AS TEXT) AND r.created_at=r.content_json->>'checked_at_ms'
    WHERE w.session_id=? AND w.id=? AND ${applicable} AND r.created_at<=?
      AND NOT EXISTS (SELECT 1 FROM context_records n WHERE n.supersedes_id=r.id)
    ORDER BY r.created_at DESC,r.rowid DESC LIMIT 3`).all(market_watch_source, session, watch_ref, known_at_ms);
  return rows.flatMap(row => {
    if (typeof row.content_json !== "string") return [];
    const value: unknown = JSON.parse(row.content_json);
    const check = get_cross_interval_close_check(value);
    const times = timing.safeParse(value).data;
    if (!check || !times || check.query.as_of_ms > times.slot_ms || times.slot_ms > times.checked_at_ms
      || check.sample.observed_at_ms !== row.observed_at || (check.sample.observed_at_ms !== null
        && (check.sample.observed_at_ms > times.checked_at_ms || check.query.as_of_ms !== times.slot_ms))) return [];
    return [{ record_ref: row.id, as_of_ms: check.query.as_of_ms, ...times, sample: check.sample, disposition: check.disposition }];
  });
}

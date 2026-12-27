import type { DatabaseSync, StatementSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { candle_interval_ms } from "../contracts/market.js";
import { candle_close_streak_trigger, instant, market_watch_source } from "../contracts/watch.js";
import { format_close_time_utc, get_closed_candle_check } from "./close-display.js";
import { close_streak_evidence, is_close_streak_match } from "./close-streak.js";
import { current_market_watch } from "./lifecycle.js";
import { get_market_watch_slot } from "./market.js";

const check_fields = z.looseObject({ watch_ref: z.uuid(), system_version_ref: z.uuid(), watch_revision: z.int().positive(),
  trigger: candle_close_streak_trigger, disposition: z.enum(["counting", "triggered"]), streak: close_streak_evidence,
  skipped_slots: z.int().nonnegative() });
const event_check = check_fields.extend({ record_ref: z.uuid(), disposition: z.literal("triggered") });
const receipt_check = check_fields.extend({ checked_at_ms: instant, slot_ms: instant });
const receipt_row = z.object({ content_json: z.string(), source_revision: z.string(), observed_at: instant, created_at: instant });
const trigger_row = z.object({ check_json: z.string(), trigger_json: z.string(), slot_ms: instant, received_at: instant,
  registered_at: instant, control_revision: z.int().positive().nullable() });

function get_streak_receipts(read_receipt: StatementSync, session_ref: string, row: z.infer<typeof trigger_row>) {
  const raw = JSON.parse(row.check_json);
  const check = event_check.safeParse(raw);
  if (!check.success) return;
  const { watch_ref, system_version_ref, trigger, streak } = check.data;
  const { first_close_time_ms, first_record_ref, count } = streak;
  const { slot_ms } = row;
  const duration = candle_interval_ms[trigger.interval];
  if (!isDeepStrictEqual(trigger, JSON.parse(row.trigger_json)) || count !== trigger.count
    || first_close_time_ms <= row.registered_at || (slot_ms - first_close_time_ms) / duration !== count - 1) return;

  let record_ref = check.data.record_ref;
  let latest_check_at = row.received_at;
  let latest_revision = check.data.watch_revision;
  // The prior link pins each checked close. A broken link leaves the sequence unverified.
  const closes = [];
  for (let index = count; index > 0; index--) {
    const saved = receipt_row.safeParse(read_receipt.get(record_ref, session_ref, watch_ref, system_version_ref));
    if (!saved.success) return;
    const receipt = JSON.parse(saved.data.content_json);
    const parsed = receipt_check.safeParse(receipt);
    const closed = get_closed_candle_check(receipt);
    if (!parsed.success || !closed) return;
    const { checked_at_ms, watch_revision } = parsed.data;
    const cutoff = first_close_time_ms + (index - 1) * duration;
    const [bar] = closed.sample.candles;
    const { previous_record_ref } = parsed.data.streak;
    if (parsed.data.watch_ref !== watch_ref || parsed.data.system_version_ref !== system_version_ref
      || !isDeepStrictEqual(parsed.data.trigger, trigger) || watch_revision > latest_revision
      || watch_revision < (row.control_revision ?? 1) || parsed.data.disposition !== (index === count ? "triggered" : "counting")
      || parsed.data.streak.count !== index || parsed.data.streak.first_record_ref !== first_record_ref
      || parsed.data.streak.first_close_time_ms !== first_close_time_ms || (index > 1 && parsed.data.skipped_slots !== 0)
      || (index === 1 ? record_ref !== first_record_ref || previous_record_ref !== null : !previous_record_ref)
      || saved.data.source_revision !== String(cutoff) || parsed.data.slot_ms !== cutoff || get_market_watch_slot(checked_at_ms) !== cutoff
      || checked_at_ms !== saved.data.created_at || checked_at_ms > latest_check_at
      || closed.sample.observed_at_ms !== saved.data.observed_at || saved.data.observed_at > checked_at_ms
      || closed.query.instrument !== trigger.instrument || closed.query.interval !== trigger.interval
      || bar.close_time_ms !== cutoff || !is_close_streak_match(trigger, bar.close)) return;
    if (index === count) {
      const { slot_ms: _slot, checked_at_ms: _checked_at, ...fields } = receipt;
      if (!isDeepStrictEqual({ ...fields, record_ref }, raw)) return;
    }
    closes.push({ record_ref, revision: 1, close_time_utc: format_close_time_utc(bar.close_time_ms), close: bar.close });
    if (previous_record_ref === null) break;
    record_ref = previous_record_ref;
    latest_check_at = checked_at_ms;
    latest_revision = watch_revision;
  }
  return { check_ref: check.data.record_ref, closes: closes.reverse() };
}

export function list_watch_streak_closes(db: DatabaseSync, session_ref: string, input_ref: string) {
  const triggers = db.prepare(`SELECT entry.value check_json,w.intent_json->'$.trigger' trigger_json,
      e.payload_json->>'$.slot_ms' slot_ms,e.received_at,w.registration_json->>'$.market_registered_at_ms' registered_at,
      w.registration_json->>'$.control_revision' control_revision
    FROM inbox_events e JOIN conversation_scopes c ON c.id=e.scope_id AND c.kind='session' AND c.session_id=?
    JOIN trading_sessions s ON s.id=c.session_id AND e.payload_json->'$.target'=s.route_json
    JOIN json_each(e.payload_json,'$.checks') entry
    JOIN watches w ON w.id=entry.value->>'$.watch_ref' AND w.session_id=s.id AND w.status='active'
      AND w.pinned_version_id=entry.value->>'$.system_version_ref'
      AND w.intent_json->'$.scope'=w.scope_json AND w.intent_json->>'$.system_version_ref'=w.pinned_version_id
    WHERE e.id=? AND entry.value->>'$.trigger.kind'='candle_close_streak'
      AND entry.value->>'$.disposition'='triggered' AND ${current_market_watch}`).all(session_ref, input_ref);
  if (!triggers.length) return [];
  const read_receipt = db.prepare(`SELECT r.content_json,r.source_revision,r.observed_at,r.created_at
    FROM context_records r WHERE r.id=? AND r.session_id=? AND r.scope_json->>'$.watch_ref'=?
      AND r.scope_json->>'$.system_version_ref'=? AND r.account_id IS NULL AND r.kind='receipt'
      AND r.source='${market_watch_source}' AND r.schema_version=1 AND r.revision=1 AND r.supersedes_id IS NULL
      AND NOT EXISTS (SELECT 1 FROM context_records newer WHERE newer.supersedes_id=r.id)`);
  return triggers.flatMap(row => {
    const parsed = trigger_row.safeParse(row);
    if (!parsed.success) return [];
    const receipt = get_streak_receipts(read_receipt, session_ref, parsed.data);
    return receipt ? [receipt] : [];
  });
}

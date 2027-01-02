import { createHash } from "node:crypto";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import type { TodayItem } from "./today.js";
import { last_watch_check, observation_trigger, personal_watch_limit, personal_watch_summary, retest_fields, type PersonalWatchSummary } from "../contracts/personal-watch.js";
import { market_watch_reply, market_watch_source } from "../contracts/watch.js";
import { readable_http_market_reply } from "./watch-charts.js";
import { is_session_reply_current } from "./conversation.js";
import { market_watch_query, market_watch_sample, market_watch_slot_ms, parse_watch_candle } from "../contracts/market-watch.js";
import { book_stale_after_ms } from "../contracts/market.js";
import { z } from "zod";
import { client_principal } from "./dialogue-evidence.js";
import { project_desktop_watch } from "./desktop-history.js";

const receipt = z.object({ query: market_watch_query, sample: market_watch_sample, disposition: z.string(),
  checked_at_ms: z.int().nonnegative(), slot_ms: z.int().nonnegative(), skipped_slots: z.int().nonnegative() });

export const watch_sample_source = z.strictObject({ watch_ref: z.uuid(), record_ref: z.uuid(), as_of_ms: z.int().nonnegative(),
  registration: z.hash("sha256") });
export type WatchSampleSource = z.infer<typeof watch_sample_source>;

export function get_watch_sample_key({ watch_ref, record_ref, as_of_ms, registration }: WatchSampleSource) {
  return JSON.stringify([watch_ref, record_ref, as_of_ms, registration]);
}

const operator_observations = `SELECT w.id watch_ref,w.session_id,w.revision,w.status,w.capability_status capability,
    w.intent_json->'trigger' trigger_json,w.intent_json,w.intent_json->>'purpose' purpose,w.pinned_version_id,t.name session,
    w.registration_json->>'input_ref' input_ref,w.registration_json->>'resumed_at_ms' resumed_at_ms,
    w.registration_json->>'control_revision' control_revision
  FROM watches w JOIN trading_sessions s ON s.id=w.session_id JOIN trading_systems t ON t.id=s.system_id
  JOIN conversation_scopes c ON c.kind='session' AND c.session_id=s.id
  JOIN inbox_events e ON e.scope_id=c.id AND e.id=w.registration_json->>'input_ref'
  WHERE w.kind='observation' AND (w.status IN ('active','pending','interrupted')
    OR (w.status='completed' AND w.intent_json->>'$.trigger.kind'='chart_retest'))
    AND w.intent_json->>'$.trigger.kind' IN ('price_cross','candle_close','chart_retest')
    AND s.status='active' AND t.status<>'archived' AND e.source='http' AND e.principal_json=?`;

function get_registration_key(row: Record<string, SQLOutputValue>) {
  return createHash("sha256").update(JSON.stringify([row.input_ref, row.pinned_version_id, row.intent_json,
    row.resumed_at_ms, row.control_revision])).digest("hex");
}

// Only a published, still-readable reply that includes this exact triggered receipt proves availability.
function publication(db: DatabaseSync, record: string) {
  const rows = db.prepare(`SELECT e.id,m.finished_at FROM context_records r
    JOIN trading_sessions s ON s.id=r.session_id JOIN conversation_scopes c ON c.session_id=s.id AND c.kind='session'
    JOIN inbox_events e ON e.scope_id=c.id AND e.received_at>=r.created_at
    JOIN outbox_messages m ON m.scope_id=e.scope_id AND m.dedupe_key='${market_watch_reply}'||e.id
    JOIN json_each(e.payload_json,'$.checks') entry ON entry.value->>'record_ref'=r.id
    WHERE r.id=? AND e.payload_json->>'slot_ms'=r.content_json->>'slot_ms'
      AND json_remove(r.content_json,'$.slot_ms','$.checked_at_ms')=json_remove(entry.value,'$.record_ref')
      AND m.finished_at>=r.created_at AND ${readable_http_market_reply} LIMIT 2`).all(record);
  if (rows.length === 1 && typeof rows[0]?.id === "string" && is_session_reply_current(db, rows[0].id)) {
    return { http_available_at_ms: rows[0].finished_at };
  }
}

// Recheck the precise historical sample during a long reply, even when a new bid arrived in the meantime.
function read_check(db: DatabaseSync, watch: string, at: number, include_delivery: boolean, record_ref?: string) {
  const matches = db.prepare(`SELECT r.id,r.content_json,r.observed_at FROM watches w
    JOIN market_watch_state s ON s.watch_id=w.id
    JOIN context_records r ON r.session_id=w.session_id AND r.kind='receipt' AND r.account_id IS NULL
      AND r.source=? AND r.source_revision=? AND r.created_at>=?
      AND r.scope_json->>'watch_ref'=w.id AND r.scope_json->>'system_version_ref'=w.pinned_version_id
      AND r.content_json->>'watch_ref'=w.id AND r.content_json->>'system_version_ref'=w.pinned_version_id
      AND r.content_json->'trigger'=w.intent_json->'trigger' AND r.content_json->>'$.query.as_of_ms'=? AND s.checked_slot_ms>=r.content_json->>'$.query.as_of_ms'
      AND r.content_json->>'$.query.kind'=w.intent_json->>'$.trigger.kind'
      AND r.content_json->>'$.query.instrument'=w.intent_json->>'$.trigger.instrument'
      AND r.content_json->>'$.query.interval' IS w.intent_json->>'$.trigger.interval'
      AND r.created_at=r.content_json->>'checked_at_ms'
    WHERE w.id=? AND (w.registration_json->>'$.resumed_at_ms' IS NULL OR r.content_json->>'$.query.as_of_ms'>w.registration_json->>'$.resumed_at_ms')
      ${record_ref ? "AND r.id=?" : ""}
      AND NOT EXISTS (SELECT 1 FROM context_records n WHERE n.supersedes_id=r.id) LIMIT 2`)
    .all(market_watch_source, String(at), at, at, watch, ...(record_ref ? [record_ref] : []));
  const saved = matches[0];
  if (matches.length !== 1 || typeof saved?.id !== "string" || typeof saved.content_json !== "string") return;
  const value = receipt.safeParse(JSON.parse(saved.content_json));
  if (!value.success) return;
  const { query, disposition, sample, slot_ms, checked_at_ms, skipped_slots } = value.data;
  const { as_of_ms } = query;
  const times = { as_of_ms, checked_at_ms, skipped_slots };
  if (as_of_ms > slot_ms || slot_ms > checked_at_ms) return;
  if (sample.status === "unknown") return disposition === "unknown" && saved.observed_at === null
    ? { check: last_watch_check.parse({ ...times, kind: "unknown", reason: sample.reason }), record_ref: saved.id } : undefined;
  const { source_time_ms } = sample;
  if (as_of_ms !== slot_ms || sample.instrument !== query.instrument || saved.observed_at !== sample.observed_at_ms
    || sample.observed_at_ms > checked_at_ms || source_time_ms > sample.observed_at_ms) return;
  const available = include_delivery && disposition === "triggered" ? publication(db, saved.id) : undefined;
  const fields = { ...times, ...available, source_time_ms, disposition };
  const check = query.kind === "candle_close" && sample.kind === "candles" && parse_watch_candle(query, sample).status === "current"
    ? last_watch_check.safeParse({ ...fields, kind: "close", price: sample.candles[0].close }).data
    : query.kind === "price_cross" && sample.kind === "best_bid" && source_time_ms >= as_of_ms
      && source_time_ms < as_of_ms + market_watch_slot_ms && checked_at_ms - source_time_ms <= book_stale_after_ms
      ? last_watch_check.safeParse({ ...fields, kind: "best_bid", price: sample.price }).data : undefined;
  if (check) return { check, record_ref: saved.id };
}

// General is shared by multiple input channels. Only an operator's local text can see
// a private overview. Reuse the Desktop source/basis checks for each registration.
export function get_personal_watch_summary(db: DatabaseSync, active: string, pinned?: PersonalWatchSummary): PersonalWatchSummary | undefined {
  const input = db.prepare(`SELECT 1 FROM inbox_events e JOIN conversation_scopes c ON c.id=e.scope_id
    WHERE e.id=? AND c.kind='general' AND e.source='http' AND e.kind='user_message' AND e.principal_json=?
    AND json_type(e.payload_json,'$.text')='text' AND json_type(e.payload_json,'$.target') IS NULL`).get(active, client_principal);
  if (!input) return;
  return list_operator_observations(db, pinned);
}

// The authenticated private Today view has no active message. Both callers still
// need the original HTTP registration and a currently readable Desktop source.
export function list_operator_observations(db: DatabaseSync, pinned?: PersonalWatchSummary,
  sample_sources?: Map<string, WatchSampleSource>): PersonalWatchSummary {
  // Revalidate the dispatched observations even if newer registrations pushed them off the first page.
  const refs = pinned?.observations.map(row => row.watch_ref);
  const observations: PersonalWatchSummary["observations"] = [];
  const rows = db.prepare(`${operator_observations}
    ${refs ? "AND w.id IN (SELECT value FROM json_each(?))" : ""}
    ORDER BY w.created_at DESC,w.id`).iterate(client_principal, ...(refs ? [JSON.stringify(refs)] : []));
  for (const row of rows) {
    if (typeof row.session_id !== "string" || typeof row.trigger_json !== "string") continue;
    const source = project_desktop_watch(db, row.session_id, row);
    if (!source) continue;
    const trigger = observation_trigger.safeParse(JSON.parse(row.trigger_json));
    if (!trigger.success || (row.status === "completed" && !source.stage)) continue;
    if (observations.length === personal_watch_limit) return { observations, more: true };
    const entry = personal_watch_summary.shape.observations.element.parse({ session: row.session,
      revision: row.revision, watch_ref: row.watch_ref, trigger: trigger.data,
      status: source.status ?? row.status, capability: row.capability, ...z.object(retest_fields).parse(source) });
    const prior = pinned?.observations.find(o => o.watch_ref === entry.watch_ref)?.last_check;
    const at = pinned ? prior?.as_of_ms : source.checked_slot_ms;
    const include_delivery = !pinned || !!(prior && "http_available_at_ms" in prior);
    if (entry.trigger.kind === "chart_retest") {
      const check = source.last_check;
      const delivery = include_delivery && check && check.kind !== "unknown" && check.disposition === "triggered" && source.record_ref
        ? publication(db, source.record_ref) : undefined;
      observations.push(check ? { ...entry, last_check: last_watch_check.parse({ ...check, ...delivery }) } : entry);
      continue;
    }
    const saved = entry.status === "active" && typeof at === "number"
      ? read_check(db, entry.watch_ref, at, include_delivery) : undefined;
    const check = saved?.check;
    if (sample_sources && saved && check && check.kind !== "unknown" && check.disposition === "triggered") {
      sample_sources.set(entry.watch_ref, { watch_ref: entry.watch_ref, record_ref: saved.record_ref,
        as_of_ms: check.as_of_ms, registration: get_registration_key(row) });
    }
    observations.push(check ? { ...entry, last_check: check } : entry);
  }
  return { observations, more: false };
}

export function list_historical_watch_items(db: DatabaseSync, sources: WatchSampleSource[]) {
  const registrations = new Map<string, ReturnType<typeof get_registration>>();
  const query = db.prepare(`${operator_observations} AND w.id=? AND w.status='active' AND s.route_json='{"channel":"http"}'`);
  function get_registration(watch_ref: string) {
    const row = query.get(client_principal, watch_ref);
    if (typeof row?.session_id !== "string" || typeof row.trigger_json !== "string") return;
    const trigger = observation_trigger.safeParse(JSON.parse(row.trigger_json)).data;
    if (!trigger || trigger.kind === "chart_retest") return;
    const source = project_desktop_watch(db, row.session_id, row);
    if (source?.status === "active") return { row, session_ref: row.session_id, trigger, key: get_registration_key(row) };
  }
  return sources.flatMap(source => {
    const { watch_ref, record_ref, as_of_ms, registration } = source;
    if (!registrations.has(watch_ref)) registrations.set(watch_ref, get_registration(watch_ref));
    const current = registrations.get(watch_ref);
    if (current?.key !== registration) return [];
    const check = read_check(db, watch_ref, as_of_ms, false, record_ref)?.check;
    if (!check || check.kind === "unknown" || check.disposition !== "triggered") return [];
    const { row, session_ref, trigger } = current;
    const item: TodayItem = { kind: "watch", session_ref, watch_ref, record_ref,
      ...(typeof row.purpose === "string" && { watch_purpose: row.purpose }),
      watch_sample: { as_of_ms, price: check.price }, title: `${trigger.instrument} · 历史观察`,
      detail: `${new Date(as_of_ms).toISOString()} · ${check.kind === "close" ? "触发收盘价" : "触发买一价"} ${check.price}` };
    return [{ source, item }];
  });
}

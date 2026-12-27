import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { Decimal } from "decimal.js";
import { parallel_channel } from "../contracts/session-dialogue.js";
import { evaluate_channel_close, format_channel_condition } from "./channel-close.js";
import { book_stale_after_ms, candle_interval_ms } from "../contracts/market.js";
import { candle_query, market_watch_candle_count, market_watch_query, market_watch_sample, market_watch_slot_ms as slot_ms,
  parse_watch_bid, parse_watch_candle, parse_watch_candle_read, type CandleQuery, type MarketWatchSample, type MarketWatchSource } from "../contracts/market-watch.js";
import { instant, market_watch_source, observation, positive_price, type price_cross_trigger } from "../contracts/watch.js";
import { enqueue_market_watch_input } from "../runtime/market-watch.js";
import { define_operation } from "../store/db-operation.js";
import { evaluate_candle_reclaim, format_reclaim_condition } from "./candle-reclaim.js";
import { evaluate_retest, get_retest_progress, get_retest_query } from "./chart-retest.js";
import { applicable, sampled_observation } from "./lifecycle.js";
import { evaluate_combined_close, format_close_conditions, get_close_leg } from "./combined-close.js";
import { evaluate_close_streak, format_streak_condition } from "./close-streak.js";
import { evaluate_cross_interval_close, format_cross_interval_condition, get_cross_interval_close_duration } from "./cross-interval-close.js";

// Allow the exchange to publish the bar while keeping the query cutoff at the close.
const publication_delay_ms = 10_000;
export const market_request_timeout_ms = 5_000;
const scan = z.strictObject({ slot: instant.refine(value => value % slot_ms === 0) });
const ticket = z.strictObject({ watch_ref: z.uuid(), revision: z.int().positive(), previous_slot: instant.nullable(),
  query: market_watch_query, companion_query: candle_query.optional() });
type Ticket = z.infer<typeof ticket>;
const reading = z.strictObject({ query: market_watch_query, sample: market_watch_sample });
const commit = scan.extend({ checked_at_ms: instant, tickets: z.array(ticket), readings: z.array(reading) });
const bid_baseline = z.strictObject({ price: positive_price, source_time_ms: instant });
const row = z.object({ watch_ref: z.uuid(), session_id: z.uuid(), pinned_version_id: z.uuid(), revision: z.int().positive(),
  capability_status: z.string(), detail: z.string().nullable(), registered_at_ms: instant, resumed_at_ms: instant.nullable(), previous_slot: instant.nullable(),
  channel_json: z.string().nullable(), legacy_trigger_slot: instant.nullable(),
  last_trigger_source_time_ms: instant.nullable(), baseline_json: z.string().nullable(), intent_json: z.string() });
type Watch = z.infer<typeof row>;
const active_market_watches = `SELECT w.id watch_ref,w.session_id,w.pinned_version_id,w.revision,w.intent_json,w.capability_status,
    w.registration_json->'$.channel' channel_json,
    json_extract(w.registration_json,'$.market_registered_at_ms') registered_at_ms,
    json_extract(w.registration_json,'$.resumed_at_ms') resumed_at_ms,
    json_extract(w.registration_json,'$.detail') detail,
    coalesce(s.checked_slot_ms,json_extract(w.registration_json,'$.market_checked_slot_ms')) previous_slot,
    CASE WHEN s.watch_id IS NULL THEN json_extract(w.registration_json,'$.market_last_trigger_at_ms') END legacy_trigger_slot,
    s.last_trigger_source_time_ms,
    CASE WHEN s.watch_id IS NULL THEN json_extract(w.registration_json,'$.market_bid_baseline') ELSE s.baseline_json END baseline_json
  FROM watches w LEFT JOIN market_watch_state s ON s.watch_id=w.id
  WHERE w.status='active' AND ${sampled_observation} AND ${applicable}`;

function get_due_check(watch: Watch, slot: number) {
  const { trigger, purpose, condition } = observation.parse(JSON.parse(watch.intent_json));
  if (trigger.kind !== "channel_close" && trigger.kind !== "candle_close" && trigger.kind !== "candle_close_all" && trigger.kind !== "candle_reclaim"
    && trigger.kind !== "price_cross" && trigger.kind !== "chart_retest" && trigger.kind !== "candle_close_streak"
    && trigger.kind !== "cross_interval_close") return null;
  if (trigger.kind === "chart_retest" && trigger.expires_at_ms !== undefined && slot >= trigger.expires_at_ms) return null;
  const duration = trigger.kind === "price_cross" || trigger.kind === "chart_retest" ? slot_ms
    : trigger.kind === "cross_interval_close" ? get_cross_interval_close_duration(trigger) : candle_interval_ms[trigger.interval];
  const channel = trigger.kind === "channel_close" ? parallel_channel.parse(JSON.parse(watch.channel_json!)) : undefined;
  const cutoff = Math.min(slot, channel?.end_ms ?? slot);
  const as_of_ms = cutoff - cutoff % duration;
  const registered = Math.max(watch.registered_at_ms,
    channel || trigger.kind === "cross_interval_close" ? (watch.resumed_at_ms ?? 0) : 0);
  const since = Math.max(watch.previous_slot ?? 0, registered - registered % duration,
    channel ? (Math.ceil(channel.start_ms / duration) - 1) * duration : 0);
  if (as_of_ms <= since) return null;
  const skipped_slots = (as_of_ms - since) / duration - 1;
  const check = { purpose, condition, skipped_slots, channel };
  if (trigger.kind === "candle_close_all") {
    const query: CandleQuery = { kind: "candle_close", instrument: "BTC", interval: trigger.interval, as_of_ms };
    return { query, companion_query: { ...query, instrument: "ETH" } satisfies CandleQuery, trigger, ...check };
  }
  if (trigger.kind === "cross_interval_close") {
    const [first, second] = trigger.conditions;
    const query: CandleQuery = { kind: "candle_close", instrument: trigger.instrument, interval: first.interval, as_of_ms };
    return { query, companion_query: { ...query, interval: second.interval } satisfies CandleQuery, trigger, ...check };
  }
  const query: Ticket["query"] = trigger.kind === "channel_close" || trigger.kind === "candle_close" || trigger.kind === "candle_reclaim"
    || trigger.kind === "candle_close_streak"
    ? { kind: "candle_close", instrument: trigger.instrument, interval: trigger.interval, as_of_ms }
    : trigger.kind === "chart_retest" ? get_retest_query(trigger, get_retest_progress(skipped_slots ? null : watch.baseline_json), as_of_ms)
    : { kind: trigger.kind, instrument: trigger.instrument, as_of_ms };
  return { query, trigger, ...check };
}

export function get_query_key(query: Ticket["query"]) {
  return `${query.instrument}:${query.kind === "candle_close" ? query.interval : query.kind}:${query.as_of_ms}`;
}

export function get_market_watch_slot(now: number) {
  const end = Math.max(0, now - publication_delay_ms);
  return end - end % slot_ms;
}

export async function read_market_watch_samples(source: MarketWatchSource | undefined,
  tickets: readonly Pick<Ticket, "query" | "companion_query">[], slot: number, signal: AbortSignal): Promise<z.infer<typeof reading>[]> {
  const queries = new Map<string, Ticket["query"]>();
  for (const { query, companion_query } of tickets) {
    queries.set(get_query_key(query), query);
    if (companion_query) queries.set(get_query_key(companion_query), companion_query);
  }
  return Promise.all(Array.from(queries.values(), async query => {
    let sample: MarketWatchSample;
    if (query.as_of_ms < slot) sample = { status: "unknown", reason: "missed_slot" };
    else if (!source) sample = { status: "unknown", reason: "source_unavailable" };
    else {
      const { instrument, as_of_ms } = query;
      const request_signal = AbortSignal.any([signal, AbortSignal.timeout(market_request_timeout_ms)]);
      try {
        sample = query.kind === "candle_close"
          ? parse_watch_candle_read(query, await source.get_candles({ instrument, interval: query.interval,
            as_of_ms, limit: market_watch_candle_count }, request_signal))
          : parse_watch_bid(query, await source.get_market_snapshot({ instrument }, request_signal));
        request_signal.throwIfAborted();
      } catch {
        signal.throwIfAborted();
        sample = { status: "unknown", reason: "request_failed" };
      }
    }
    return { query, sample };
  }));
}

function get_current_sample(query: Ticket["query"], observed: MarketWatchSample | undefined, slot: number,
  checked_at_ms: number): MarketWatchSample {
  if (query.as_of_ms !== slot || slot !== get_market_watch_slot(checked_at_ms)) return { status: "unknown", reason: "missed_slot" };
  if (!observed) return { status: "unknown", reason: "invalid_sample" };
  if (observed.status === "unknown") return observed;
  if (observed.instrument !== query.instrument || observed.observed_at_ms > checked_at_ms || observed.source_time_ms > observed.observed_at_ms) {
    return { status: "unknown", reason: "invalid_sample" };
  }
  if (query.kind === "candle_close") return parse_watch_candle(query, observed);
  if (observed.kind !== "best_bid") return { status: "unknown", reason: "invalid_sample" };
  if (observed.source_time_ms < slot || observed.source_time_ms >= slot + slot_ms
    || checked_at_ms - observed.source_time_ms > book_stale_after_ms) return { status: "unknown", reason: "no_fresh_data" };
  return observed;
}

function get_last_trigger_source_time(db: DatabaseSync, watch: Watch) {
  if (watch.legacy_trigger_slot === null) return watch.last_trigger_source_time_ms;
  // Earlier databases stored the trigger slot on the Watch and the source time in its receipt.
  const receipt = db.prepare(`SELECT json_extract(content_json,'$.sample.source_time_ms') source_time_ms
    FROM context_records WHERE session_id=? AND kind='receipt' AND source=? AND source_revision=?
      AND json_extract(scope_json,'$.watch_ref')=? AND json_extract(content_json,'$.disposition')='triggered'
      AND json_extract(content_json,'$.sample.kind')='best_bid'`).get(watch.session_id, market_watch_source,
    String(watch.legacy_trigger_slot), watch.watch_ref);
  return instant.nullable().parse(receipt?.source_time_ms ?? null);
}

function evaluate_crossing(watch: Watch, trigger: z.infer<typeof price_cross_trigger>, slot: number,
  bid: Extract<MarketWatchSample, { kind: "best_bid" }>, last_trigger_source_time_ms: number | null) {
  const previous = watch.previous_slot === slot - slot_ms && watch.baseline_json !== null
    ? bid_baseline.parse(JSON.parse(watch.baseline_json)) : null;
  const cooldown_until_ms = last_trigger_source_time_ms === null ? null : last_trigger_source_time_ms + trigger.cooldown_ms;
  if (!previous) return { disposition: "baseline", previous, cooldown_until_ms };
  const before = new Decimal(previous.price).cmp(trigger.price);
  const after = new Decimal(bid.price).cmp(trigger.price);
  const crossed = trigger.direction === "up" ? before < 0 && after >= 0 : before > 0 && after <= 0;
  const cooling_down = cooldown_until_ms !== null && bid.source_time_ms < cooldown_until_ms;
  const disposition = !crossed ? "no_crossing" : cooling_down ? "cooldown" : "triggered";
  return { disposition, previous, cooldown_until_ms };
}

function record_market_watch_samples(db: DatabaseSync, { slot, checked_at_ms, tickets, readings }: z.infer<typeof commit>) {
  const by_query = new Map(readings.map(({ query, sample }) => [get_query_key(query), sample]));
  const sessions = new Map<string, { triggers: number; checks: object[] }>();
  const get_watch = db.prepare(`${active_market_watches} AND w.id=? AND w.revision=?`);
  for (const { watch_ref, revision, previous_slot } of tickets) {
    const saved = get_watch.get(watch_ref, revision);
    if (!saved) continue;
    const watch = row.parse(saved);
    // The write transaction serializes commits. The previous slot also fences in-flight reads after an internal sample.
    if (watch.previous_slot !== previous_slot) continue;
    const due = get_due_check(watch, slot);
    if (!due) continue;
    if (due.trigger.kind === "chart_retest" && due.trigger.expires_at_ms !== undefined && checked_at_ms >= due.trigger.expires_at_ms) continue;
    const read_sample = (query: Ticket["query"]) => get_current_sample(query, by_query.get(get_query_key(query)), slot, checked_at_ms);
    const { query, trigger, purpose, condition, skipped_slots } = due;
    let sample = read_sample(query);
    let combined;
    if ("companion_query" in due) {
      const legs: Parameters<typeof evaluate_combined_close>[1] = [get_close_leg(due.query, sample),
        get_close_leg(due.companion_query, read_sample(due.companion_query))];
      combined = due.trigger.kind === "cross_interval_close"
        ? evaluate_cross_interval_close(due.trigger, query.as_of_ms, legs) : evaluate_combined_close(due.trigger, legs);
    }
    const last_trigger_source_time_ms = trigger.kind === "price_cross" ? get_last_trigger_source_time(db, watch)
      : trigger.kind === "candle_reclaim" ? watch.last_trigger_source_time_ms : null;
    const channel = due.channel;
    let projection;
    if (channel && trigger.kind === "channel_close" && sample.status === "current" && sample.kind === "candles") {
      const { open, low, high, close, close_time_ms } = sample.candles[0];
      if ([open, close].every(price => new Decimal(low).lte(price) && new Decimal(high).gte(price))) {
        projection = evaluate_channel_close(trigger, channel, close_time_ms, close);
      }
      if (!projection) sample = { status: "unknown", reason: "invalid_sample" };
      else {
        const { previous_candles: _history, ...closed } = sample;
        sample = closed;
      }
    }
    let reclaim;
    if (trigger.kind === "candle_reclaim" && sample.status === "current" && sample.kind === "candles") {
      const cooldown_until_ms = last_trigger_source_time_ms === null ? null : last_trigger_source_time_ms + trigger.cooldown_ms;
      const disposition = evaluate_candle_reclaim(trigger, sample.candles[0], cooldown_until_ms);
      if (disposition === "unknown") sample = { status: "unknown", reason: "invalid_sample" };
      else {
        // The shared candle read may carry earlier bars for other Watches. This receipt uses one bar.
        const { previous_candles: _history, ...closed } = sample;
        sample = closed;
        reclaim = { disposition, cooldown_until_ms };
      }
    }
    const record_ref = randomUUID();
    const streak = trigger.kind === "candle_close_streak"
      ? evaluate_close_streak(trigger, sample, skipped_slots ? null : watch.baseline_json, record_ref) : null;
    if (streak && sample.status === "current" && sample.kind === "candles") {
      // Only the scheduled close counts. Earlier bars in the shared read do not repair gaps.
      const { previous_candles: _history, ...closed } = sample;
      sample = closed;
    }
    const resumed = watch.resumed_at_ms !== null && (watch.previous_slot ?? -1) <= watch.resumed_at_ms;
    const retest = due.trigger.kind === "chart_retest"
      ? evaluate_retest(due.trigger, get_retest_progress(watch.baseline_json), sample, due.skipped_slots, record_ref, resumed) : null;
    const baseline = sample.status === "current" && sample.kind === "best_bid" ? { price: sample.price, source_time_ms: sample.source_time_ms } : null;
    const check = { trigger, purpose, condition, skipped_slots, watch_ref, watch_revision: revision, system_version_ref: watch.pinned_version_id,
      ...(combined ?? { query, sample, ...(channel && { channel }), ...(projection ?? retest ?? reclaim ?? (streak && { disposition: streak.disposition, streak: streak.streak }) ?? (trigger.kind === "price_cross" && sample.status === "current" && sample.kind === "best_bid"
        ? evaluate_crossing(watch, trigger, slot, sample, last_trigger_source_time_ms)
        : { disposition: sample.status === "current" ? "triggered" : "unknown" })) }) };
    const triggered = check.disposition === "triggered";
    const terminal = channel && trigger.kind === "channel_close"
      ? triggered || query.as_of_ms + candle_interval_ms[trigger.interval] > channel.end_ms
      : trigger.kind === "price_cross" ? trigger.once === true && triggered
      : !!retest && (triggered || retest.stage === "invalidated");
    const current = check.sample.status === "current";
    db.prepare(`INSERT INTO context_records (id,kind,session_id,scope_json,source,source_revision,revision,content_json,
      schema_version,observed_at,created_at) VALUES (?,'receipt',?,?,?,?,1,?,1,?,?)`)
      .run(record_ref, watch.session_id, JSON.stringify({ watch_ref, system_version_ref: watch.pinned_version_id }), market_watch_source,
        String(due.query.as_of_ms), JSON.stringify({ ...check, slot_ms: slot, checked_at_ms }),
        check.sample.status === "current" ? check.sample.observed_at_ms : null, checked_at_ms);
    db.prepare(`INSERT INTO market_watch_state (watch_id,checked_slot_ms,baseline_json,last_trigger_source_time_ms)
      VALUES (?,?,?,?) ON CONFLICT(watch_id) DO UPDATE SET checked_slot_ms=excluded.checked_slot_ms,
        baseline_json=excluded.baseline_json,last_trigger_source_time_ms=excluded.last_trigger_source_time_ms`)
      .run(watch_ref, due.query.as_of_ms, retest ? JSON.stringify(retest.next)
        : streak?.next ? JSON.stringify(streak.next) : baseline === null ? null : JSON.stringify(baseline),
        triggered && sample.status === "current" && (baseline || reclaim) ? sample.source_time_ms : last_trigger_source_time_ms);
    const capability_status = current && retest?.stage !== "interrupted" ? "available" : "degraded";
    const detail = trigger.kind === "channel_close"
      ? [format_channel_condition(trigger), new Date(query.as_of_ms).toISOString(),
        projection ? `收 ${projection.close} · 沿价 ${projection.projected_price} · ${triggered ? "已触发" : "未满足"}` : "缺少收盘，条件未知",
        skipped_slots && `漏检 ${skipped_slots} 根`, terminal && !triggered && "线段已结束"].filter(Boolean).join(" · ")
      : trigger.kind === "candle_close_all"
      ? `Hyperliquid 主网 ${trigger.interval} 同一收盘 · ${format_close_conditions(trigger)} · ${
        triggered ? "同时满足" : current ? "未同时满足" : "缺少行情，条件未知"}`
      : trigger.kind === "cross_interval_close" ? `${format_cross_interval_condition(trigger)} · ${
        triggered ? "同时满足" : current ? "未同时满足" : "缺少有效收盘，条件未知"}${skipped_slots ? ` · 漏检 ${skipped_slots} 个共同收盘` : ""}`
      : trigger.kind === "candle_close_streak" ? `${format_streak_condition(trigger)} · ${
        !current ? "缺少有效收盘，已重置" : `${streak?.streak?.count ?? 0}/${trigger.count}${
          triggered ? " · 已触发" : streak?.disposition === "already_triggered" ? " · 本轮已触发" : ""}`}`
      : trigger.kind === "candle_reclaim" ? `${format_reclaim_condition(trigger)} · ${
        !current ? "缺少有效收盘，条件未知" : triggered ? "已触发" : check.disposition === "cooldown" ? "冷却中" : "未满足"}`
      : retest?.detail ?? (current ? "已取得 Hyperliquid 主网新鲜行情" : "缺少新鲜行情，条件未知");
    if (terminal) {
      const changed = db.prepare(`UPDATE watches SET revision=revision+1,trigger_generation=trigger_generation+?,
        status='completed',finished_at=?,capability_status=?,registration_json=json_set(registration_json,
          '$.detail',?,'$.terminal_record_ref',?,'$.outcome',?,'$.market_last_trigger_at_ms',?) WHERE id=? AND revision=?`)
        .run(Number(triggered), checked_at_ms, capability_status, detail, record_ref, retest?.stage ?? (triggered ? "triggered" : "expired"), triggered ? slot : null, watch_ref, revision);
      if (changed.changes !== 1) throw new Error("Chart Watch revision changed");
    } else if (triggered || capability_status !== watch.capability_status || detail !== watch.detail) {
      const changed = db.prepare(`UPDATE watches SET revision=revision+1,trigger_generation=trigger_generation+?,
        capability_status=?,registration_json=CASE WHEN ? THEN json_set(registration_json,'$.detail',?,'$.market_last_trigger_at_ms',?)
          ELSE json_set(registration_json,'$.detail',?) END WHERE id=? AND revision=?`)
        .run(Number(triggered), capability_status, Number(triggered), detail, slot, detail, watch_ref, revision);
      if (changed.changes !== 1) throw new Error("Market Watch revision changed");
    }
    if ((channel || combined || streak || trigger.kind === "candle_reclaim") && !triggered) continue;
    const session = sessions.get(watch.session_id) ?? { triggers: 0, checks: [] };
    session.triggers += Number(triggered || terminal || retest?.interruption === true);
    session.checks.push({ ...check, record_ref });
    sessions.set(watch.session_id, session);
  }
  for (const [session_ref, { triggers, checks }] of sessions) {
    if (triggers > 0) enqueue_market_watch_input(db, session_ref, slot, checks, checked_at_ms);
  }
  return null;
}

export const market_watch_operations = {
  list_due_market_watches: define_operation("read", scan, (db, { slot }) => db.prepare(`${active_market_watches} ORDER BY w.id`)
    .all().flatMap(value => {
      const watch = row.parse(value);
      const due = get_due_check(watch, slot);
      return due ? [{ watch_ref: watch.watch_ref, revision: watch.revision, previous_slot: watch.previous_slot,
        query: due.query, ...("companion_query" in due && { companion_query: due.companion_query }) }] : [];
    })),
  record_market_watch_samples: define_operation("write", commit, record_market_watch_samples),
};

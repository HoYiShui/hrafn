import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { z } from "zod";
import { candle_close_streak_trigger, candle_reclaim_trigger, channel_close_trigger, chart_retest_trigger, price_cross_trigger } from "../contracts/watch.js";
import { close_streak_evidence, format_streak_condition } from "../watch/close-streak.js";
import { format_reclaim_condition, get_candle_reclaim_check } from "../watch/candle-reclaim.js";
import { get_latest_candle_reclaim_check } from "./reclaim-check.js";
import { get_watch_chart_line } from "../watch/submitted-line.js";
import { get_submitted_trend_line } from "../watch/trend-line.js";
import { get_triggered_trend_retest } from "../watch/chart-retest.js";
import { format_trend_line_price, get_closed_candle_check, get_close_streak_check, get_combined_close_check } from "../watch/close-display.js";
import { get_cross_interval_close_check } from "../watch/cross-interval-close.js";
import { source_version } from "../contracts/facts.js";
import { market_watch_sample } from "../contracts/market-watch.js";
import { history_episode } from "../contracts/session-history.js";
import { applicable, sampled_observation } from "../watch/lifecycle.js";
import { get_retest_check } from "./retest-check.js";
import { read_episode_recap } from "./active-recap.js";
import { get_readable_record } from "./conversation.js";
import { client_principal, get_client_dialogue_source } from "./dialogue-evidence.js";
import { get_episode_evidence_content, has_readable_recap_body } from "./episode-history.js";

export const desktop_history_collections = new Set(["watches", "follow_up", "execution_notifications", "episodes"]);
type Row = Record<string, SQLOutputValue>;

function get_watch_source(db: DatabaseSync, session_ref: string, watch_ref: string) {
  const watch = db.prepare(`SELECT w.registration_json->>'$.input_ref' origin_ref,w.intent_json->'basis' basis,
      w.intent_json->'$.trigger' trigger_json,w.status,w.registration_json->>'paused' paused,
      w.registration_json->>'last_close_ms' last_close_ms,w.registration_json->>'reason' reason,w.registration_json->>'terminal_record_ref' terminal,
      w.episode_id episode_ref,${applicable} applicable,
      (${sampled_observation} AND w.finished_at IS NULL AND EXISTS (
        SELECT 1 FROM trading_sessions s WHERE s.id=w.session_id AND s.route_json='{"channel":"http"}'
      )) controllable,
      CASE WHEN w.registration_json->>'$.paused' IS NOT 1
        AND (w.registration_json->>'$.resumed_at_ms' IS NULL OR s.checked_slot_ms>w.registration_json->>'$.resumed_at_ms')
        THEN s.checked_slot_ms END checked_slot_ms
    FROM watches w LEFT JOIN market_watch_state s ON s.watch_id=w.id WHERE w.id=? AND w.session_id=?`).get(watch_ref, session_ref);
  if (typeof watch?.origin_ref !== "string") return;
  const input_ref = watch.origin_ref;
  const origin = get_client_dialogue_source(db, session_ref, input_ref);
  if (!origin && !db.prepare(`SELECT 1 FROM inbox_events e JOIN conversation_scopes c ON c.id=e.scope_id
    WHERE c.session_id=? AND c.kind='session' AND e.id=? AND e.source='http' AND e.principal_json=?
      AND e.payload_json->'$.target'='{"channel":"http"}' AND e.processing_json->>'$.kind'='session_command'
      AND e.processing_json->>'$.result.input_ref'=e.id AND e.processing_json->>'$.result.watch_ref'=?`)
    .get(session_ref, input_ref, client_principal, watch_ref)) return;
  if (typeof watch.basis === "string") {
    const sources = z.array(source_version).safeParse(JSON.parse(watch.basis));
    if (!sources.success || !sources.data.every(ref => get_readable_record(db, session_ref, ref, input_ref))) return;
  }
  const saved_trigger: unknown = typeof watch.trigger_json === "string" ? JSON.parse(watch.trigger_json) : undefined;
  const trigger = chart_retest_trigger.safeParse(saved_trigger).data;
  const crossing = price_cross_trigger.safeParse(saved_trigger).data;
  const rail = channel_close_trigger.safeParse(saved_trigger).data;
  const submitted_line = trigger?.line ?? crossing?.line;
  const source_ref = rail?.event_ref ?? submitted_line?.event_ref;
  const line_origin = source_ref ? get_client_dialogue_source(db, session_ref, source_ref) : origin;
  if (rail && !line_origin) return;
  const chart_line = line_origin && (!trigger || submitted_line) ? get_watch_chart_line(line_origin.input_text, watch.trigger_json) : undefined;
  const trend_line = line_origin && trigger && get_submitted_trend_line(line_origin.input_text, trigger);
  if (submitted_line && !chart_line && (!trend_line || watch.applicable !== 1)) return;
  const expired = rail ? !watch.terminal && (watch.reason === "expired" || (watch.status === "interrupted"
    && typeof watch.last_close_ms === "number" && watch.last_close_ms <= Date.now()))
    : trigger && !watch.terminal && (watch.status === "completed" && watch.reason === "expired"
    || (watch.status === "active" || watch.status === "pending" || watch.status === "interrupted")
      && trigger.expires_at_ms !== undefined && trigger.expires_at_ms <= Date.now());
  const check = trigger && watch.applicable === 1 && !expired ? get_retest_check(db, watch_ref) : undefined;
  const user_paused = watch.status === "interrupted" && watch.paused === 1;
  const stage = watch.applicable !== 1 ? undefined : expired ? "expired" : user_paused
    ? "paused" : check?.stage ?? (trigger && (watch.status === "active" || watch.status === "pending") ? "unsampled" : undefined);
  const control = watch.applicable === 1 && watch.controllable === 1 && !expired
    ? watch.status === "active" && watch.paused !== 1 ? "pause" : user_paused ? "resume" : undefined
    : undefined;
  const streak = typeof watch.trigger_json === "string" && candle_close_streak_trigger.safeParse(JSON.parse(watch.trigger_json)).data;
  return { ...(rail && { trigger_details: rail }), ...(line_origin && { origin: { event_ref: line_origin.event_ref, seq: line_origin.seq } }),
    ...(chart_line && { chart_line }), ...(trend_line && { trend_line, trigger_details: trigger }),
    episode_ref: watch.episode_ref, ...check, ...(stage && { stage }), ...(control && { control }),
    ...(stage === "expired" && { status: "completed", detail: "观察已到期" }),
    ...(stage === "unsampled" && watch.status === "active" && { detail: "等待有效采样" }),
    checked_slot_ms: trigger && !check ? null : watch.checked_slot_ms, applicable: watch.applicable === 1, user_paused, streak,
    reclaim: typeof watch.trigger_json === "string" ? candle_reclaim_trigger.safeParse(JSON.parse(watch.trigger_json)).data : undefined };
}

export function project_desktop_watch(db: DatabaseSync, session_ref: string, row: Row) {
  if (typeof row.watch_ref !== "string") return null;
  const watch = get_watch_source(db, session_ref, row.watch_ref);
  if (!watch) return null;
  const { applicable, user_paused, reclaim, streak, ...references } = watch;
  const reclaim_check = applicable && reclaim ? get_latest_candle_reclaim_check(db, row.watch_ref) : undefined;
  const detail = reclaim ? format_reclaim_condition(reclaim) : streak ? format_streak_condition(streak) : undefined;
  // Keep the stored sampling detail exact, including for older registrations.
  const trend_detail = references.trend_line && typeof row.detail === "string"
    ? row.detail.replace(/(?<=采样线价 )\d+(?:\.\d+)?\/[1-9]\d*$/, format_trend_line_price) : undefined;
  return { ...row, ...(trend_detail && { detail: trend_detail }), ...references, ...((reclaim || streak) && { trigger_details: reclaim || streak }),
    ...(reclaim_check && { reclaim_check }),
    ...(detail && (typeof row.detail !== "string" || !row.detail.startsWith(detail))
      && { detail: [detail, row.detail].filter(Boolean).join(" · ") }), ...(!applicable && (user_paused || row.status === "active" || row.status === "pending") && {
    status: "interrupted", detail: "观察的系统版本或监测范围已失效。", due_at_ms: null,
  }) };
}

const follow_up_event = z.object({ kind: z.string(), watch_ref: z.uuid().optional(),
  dependents: z.array(z.uuid()).optional(), slot_ms: z.int().optional(), due_at_ms: z.int().optional(),
  observed_at_ms: z.int().optional(), acquired_at_ms: z.int().optional(),
  checks: z.array(z.object({ watch_ref: z.uuid(), record_ref: z.uuid().optional(), disposition: z.enum(["triggered", "baseline", "no_crossing", "cooldown", "unknown", "invalidated"]).optional(),
    stage: z.enum(["waiting", "touched", "confirmed", "interrupted", "invalidated", "retested"]).optional(),
    channel: z.unknown().optional(), trend_line: z.unknown().optional(), prior: z.unknown().optional(), projected_price: z.string().optional(),
    sample: z.unknown(), query: z.unknown().optional(), trigger: z.unknown().optional(), streak: close_streak_evidence.optional(),
    cooldown_until_ms: z.int().nonnegative().nullable().optional() })).optional() });

export function project_topic_price_alert(db: DatabaseSync, session_ref: string, payload_json: string) {
  const event = follow_up_event.safeParse(JSON.parse(payload_json)).data;
  if (event?.kind !== "market_observation") return;
  const { checks, ...identity } = event;
  // The caller selects only delivered samples. Never project a Topic reply, its
  // drawings, other participants' watches, or the rest of a batched event.
  const matches = (checks ?? []).flatMap(check => {
    if (check.disposition !== "triggered") return [];
    const sample = market_watch_sample.safeParse(check.sample).data;
    if (sample?.status !== "current" || sample.kind !== "best_bid") return [];
    const source = get_watch_source(db, session_ref, check.watch_ref);
    if (!source?.origin || source.chart_line?.instrument !== sample.instrument) return [];
    const { kind, status, price, instrument, observed_at_ms, source_time_ms } = sample;
    return [{ origin: source.origin, check: { watch_ref: check.watch_ref, disposition: check.disposition,
      sample: { kind, status, price, instrument, observed_at_ms, source_time_ms } } }];
  });
  if (!matches.length) return;
  return { kind: identity.kind, slot_ms: identity.slot_ms, observed_at_ms: identity.observed_at_ms,
    acquired_at_ms: identity.acquired_at_ms, checks: matches.map(m => m.check), sources: matches.map(m => m.origin) };
}

export function project_desktop_follow_up(db: DatabaseSync, session_ref: string, row: Row, payload_json: string) {
  // Use the original published HTTP send. Queued, muted, and Telegram bodies are private to their delivery paths.
  if (!db.prepare(`SELECT 1 FROM outbox_messages m JOIN conversation_scopes c ON c.id=m.scope_id
    JOIN trading_sessions s ON s.id=c.session_id
    WHERE m.id=? AND s.id=? AND s.route_json=m.target_snapshot_json AND m.target_snapshot_json='{"channel":"http"}'
      AND m.status='sent' AND m.delivery_result_json->>'$.kind'='api_available' AND m.operation='send'
      AND m.view_id IS NULL AND m.health_revision IS NULL`).get(row.message_ref ?? null, session_ref)) return;
  const event = follow_up_event.safeParse(JSON.parse(payload_json)).data;
  if (!event) return;
  const { dependents, checks, ...identity } = event;
  const refs = new Set([...(identity.watch_ref ? [identity.watch_ref] : []), ...(dependents ?? []),
    ...(checks ?? []).map(check => check.watch_ref)]);
  if (!refs.size) return;
  const sources = [...refs].map(ref => get_watch_source(db, session_ref, ref));
  if (sources.some(source => !source || source.stage === "expired")) return;
  const checks_public = checks?.map(({ sample, channel, trend_line, prior, projected_price, record_ref, query, trigger, cooldown_until_ms, streak, ...fields }) => {
    const trend = get_triggered_trend_retest({ ...fields, trigger, sample, trend_line, prior, projected_price, record_ref });
    if (trend) return { ...fields, ...trend, query };
    const combined = get_combined_close_check({ sample, query, trigger, disposition: fields.disposition });
    if (combined) return { ...fields, record_ref, sample: { kind: "candle_close_all", status: "current",
      interval: combined.query.interval, source_time_ms: combined.query.as_of_ms, observed_at_ms: combined.sample.observed_at_ms,
      legs: combined.closes.map(({ instrument, venue, network, basis, observed_at_ms, candles: [bar] }) => ({
        instrument, venue, network, basis, observed_at_ms, close: bar.close, close_time_ms: bar.close_time_ms,
        condition: combined.trigger.conditions[instrument === "BTC" ? "BTC" : "ETH"],
      })) } };
    const cross_interval = get_cross_interval_close_check({ sample, query, trigger, disposition: fields.disposition });
    if (cross_interval?.disposition === "triggered") {
      const legs = cross_interval.sample.legs.flatMap(({ sample }, index) => sample.status === "current"
        ? [{ instrument: sample.instrument, interval: sample.interval, venue: sample.venue, network: sample.network, basis: sample.basis,
          close: sample.candles[0].close, close_time_ms: sample.source_time_ms, condition: cross_interval.trigger.conditions[index] }] : []);
      const first = legs[0];
      // Existing Desktop versions summarize one candle. The verified reply and legs carry both closes.
      return { ...fields, record_ref, trigger: cross_interval.trigger, query: cross_interval.query,
        sample: { kind: "cross_interval_close", status: "current", instrument: cross_interval.query.instrument,
          source_time_ms: cross_interval.query.as_of_ms, observed_at_ms: cross_interval.sample.observed_at_ms,
          interval: first?.interval, close: first?.close, legs } };
    }
    const reclaim = get_candle_reclaim_check({ sample, query, trigger, cooldown_until_ms, disposition: fields.disposition });
    if (reclaim?.disposition === "triggered" && reclaim.sample.status === "current") {
      const { instrument, interval, venue, network, basis, observed_at_ms, source_time_ms, candles: [bar] } = reclaim.sample;
      return { ...fields, record_ref, trigger: reclaim.trigger, query: reclaim.query,
        sample: { kind: "candle_reclaim", status: "current", instrument, interval, venue, network, basis,
          observed_at_ms, source_time_ms, ...bar } };
    }
    const streak_check = get_close_streak_check({ query, sample, trigger, streak, disposition: fields.disposition });
    if (streak_check) {
      const { instrument, interval, venue, network, basis, observed_at_ms, source_time_ms, candles: [bar] } = streak_check.sample;
      return { ...fields, record_ref, trigger: streak_check.trigger, streak: streak_check.streak,
        sample: { kind: "candle_close_streak", status: "current", instrument, interval, venue, network, basis, observed_at_ms,
          source_time_ms, close: bar.close, count: streak_check.streak.count } };
    }
    const rail = channel_close_trigger.safeParse(trigger).data;
    if (rail && fields.disposition === "triggered") {
      const closed = get_closed_candle_check({ query, sample });
      if (closed) return { ...fields, record_ref, trigger: rail, query: closed.query, channel, projected_price,
        sample: { kind: "candles", status: "current", instrument: rail.instrument, interval: rail.interval,
          observed_at_ms: closed.sample.observed_at_ms, source_time_ms: closed.sample.source_time_ms, close: closed.sample.candles[0].close } };
    }
    const check = fields.stage ? { ...fields, record_ref } : fields;
    const value = market_watch_sample.safeParse(sample).data;
    if (!value || value.status === "unknown") return { ...check, sample: { status: "unknown", reason: value?.reason ?? "invalid_sample" } };
    const { status, kind, instrument, observed_at_ms, source_time_ms } = value;
    return { ...check, sample: { status, kind, instrument, observed_at_ms, source_time_ms,
      ...(kind === "candles" ? { interval: value.interval, close: value.candles[0].close } : { price: value.price }) } };
  });
  return { ...identity, checks: checks_public, sources: sources.flatMap(source => source?.origin ?? []) };
}

export function project_desktop_episode(db: DatabaseSync, session_ref: string, grants: string, row: Row) {
  if (typeof row.episode_ref !== "string") return null;
  const context = db.prepare(`SELECT c.id scope_ref, CASE WHEN m.id IS NOT NULL THEN
      m.target_snapshot_json='{"channel":"http"}' AND m.status='sent' AND m.delivery_result_json->>'kind' IS 'api_available'
    END http_recap
    FROM conversation_scopes c JOIN trading_sessions s ON s.id=c.session_id
    LEFT JOIN outbox_messages m ON m.scope_id=c.id AND m.dedupe_key='recap:'||?
      AND m.operation='send' AND m.view_id IS NULL AND m.health_revision IS NULL
    WHERE c.kind='session' AND s.id=? AND s.route_json->>'$.channel'='http'`).get(row.episode_ref, session_ref);
  if (typeof context?.scope_ref !== "string") return null;
  const episode = history_episode.parse({ ...row, attribution_record_ref: null, closure_record_ref: null });
  // The original automatic delivery fixes the audience even if the Session route changes.
  if (context.http_recap === 0) return { ...episode, recap: undefined };
  const recap = read_episode_recap(db, { session_ref, scope_ref: context.scope_ref }, episode.episode_ref);
  if (recap.state === "recap_available") {
    if (context.http_recap !== 1) return { ...episode, recap: undefined };
    const record = db.prepare(`SELECT content_json FROM context_records WHERE id=? AND session_id=? AND source='recap'`)
      .get(recap.record_ref, session_ref);
    if (typeof record?.content_json === "string" && has_readable_recap_body(db, session_ref, grants, recap.record_ref, record.content_json)) {
      const participation = typeof row.attribution_record_ref === "string"
        ? get_episode_evidence_content(db, session_ref, grants, row.attribution_record_ref, "episode:participation") : null;
      const replay = participation?.kind === "participation" && participation.episode_ref === episode.episode_ref
        ? { fill_ref: participation.fill_ref, executed_at_ms: participation.executed_at_ms } : undefined;
      return { ...episode, recap, ...(replay && { replay }) };
    }
    return { ...episode, recap: { state: "recap_unavailable" as const,
      text: "本轮复盘待核实。依据可能已更正或读取权限已变化，当前无可读取的复盘正文。请重新核对原始记录。" } };
  }
  return { ...episode, recap };
}

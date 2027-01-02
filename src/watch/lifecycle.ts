import { candle_interval_ms } from "../contracts/market.js";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { refuse_session_command, type SessionInput, type SessionResult } from "../contracts/session.js";
import { instant, mark_scope, mark_signal, market_watch_reply, market_watch_source, observation, watch_control_receipt,
  sampled_watch_triggers, type ObservationDraft, type WatchCommand } from "../contracts/watch.js";
import { finish_idle_session_driver } from "../runtime/ingress.js";
import { enqueue_market_watch_recheck, market_watch_recheck_key } from "../runtime/market-watch.js";
import { define_operation } from "../store/db-operation.js";
import { format_reclaim_condition } from "./candle-reclaim.js";
import { get_channel_source, format_channel_condition } from "./channel-close.js";
import { format_retest_condition, is_retest_line_valid } from "./chart-retest.js";
import { is_trend_line_watch, trend_line_origin } from "./trend-line.js";
import { format_close_conditions } from "./combined-close.js";
import { format_cross_interval_condition } from "./cross-interval-close.js";
import { format_streak_condition } from "./close-streak.js";
import { is_price_cross_line_valid } from "./submitted-line.js";
import { timer_target_is_deferred } from "./timer.js";

const current_version = `EXISTS (SELECT 1 FROM trading_sessions s
  JOIN system_versions v ON v.system_id=s.system_id AND v.id=w.pinned_version_id
  JOIN proposal_items a ON a.id=v.approval_item_id AND a.kind='system_version' AND a.status='completed'
  WHERE s.id=w.session_id AND ((w.episode_id IS NULL AND s.default_version_id=v.id)
    OR EXISTS (SELECT 1 FROM trading_episodes e WHERE e.id=w.episode_id AND e.session_id=s.id AND e.pinned_version_id=v.id)))`;

const current_scope = `EXISTS (SELECT 1 FROM trading_sessions s
  JOIN trading_systems t ON t.id=s.system_id AND t.status='active'
  LEFT JOIN trading_episodes e ON e.id=w.episode_id AND e.session_id=s.id AND e.status='ongoing'
  WHERE s.id=w.session_id AND s.status='active' AND s.system_id=w.system_id
    AND (NOT ${is_trend_line_watch} OR EXISTS (SELECT 1 ${trend_line_origin}))
    AND (json_extract(w.intent_json,'$.trigger.kind') IS NOT 'mark_replay' OR
      (json_extract(w.intent_json,'$.trigger.signal') IS '${mark_signal}'
        AND json_type(w.intent_json,'$.condition') IS NULL)) AND
    ((w.episode_id IS NULL AND json_extract(w.scope_json,'$.kind')='session' AND json_extract(w.scope_json,'$.session_ref')=s.id)
      OR (json_extract(w.scope_json,'$.kind')='episodes' AND json_extract(w.scope_json,'$.episode_refs[0]')=e.id))
    AND (w.kind='observation' OR EXISTS (SELECT 1 FROM proposal_items i
      JOIN proposal_decisions d ON d.id=i.approval_decision_id AND d.action='approve' AND d.outcome='accepted'
      JOIN proposals p ON p.id=json_extract(w.intent_json,'$.proposal_ref') AND p.session_id=s.id
      WHERE i.id=w.approval_item_id AND i.kind='discussion_timer' AND i.status='completed'
        AND i.intent_json=w.intent_json AND ${timer_target_is_deferred}
        AND (w.status='completed' OR w.next_due_at=json_extract(i.intent_json,'$.due_at_ms')))))`;

export const invalidation_reason = `CASE WHEN NOT ${current_scope} THEN 'scope_exited'
  WHEN NOT ${current_version} THEN 'version_obsolete' END`;
export const applicable = `(${invalidation_reason} IS NULL)`;
const sampled_watch_kinds = sampled_watch_triggers.map(schema => schema.shape.kind.value);
export const sampled_observation = `w.kind='observation'
  AND w.intent_json->>'$.trigger.kind' IN (${sampled_watch_kinds.map(kind => `'${kind}'`).join(",")})`;
// An active channel still needs its final sample after the venue publication delay.
export const is_watch_expired_at = (time: string) => `w.finished_at IS NULL AND CASE
  WHEN w.intent_json->>'$.trigger.kind'='chart_retest' THEN w.intent_json->>'$.trigger.expires_at_ms'
  WHEN w.intent_json->>'$.trigger.kind'='channel_close' AND w.status='interrupted' THEN w.registration_json->>'$.last_close_ms'
  END<=${time}`;
export const watch_list_stage = `CASE
  WHEN (w.status='completed' AND w.registration_json->>'$.reason'='expired') OR (${is_watch_expired_at(":now")}) THEN 'expired'
  WHEN w.status='interrupted' AND w.registration_json->>'$.paused'=1 THEN 'paused' END`;

const market_watch_checked_slot = `coalesce(w.registration_json->>'$.market_bid_checked_at_ms',
  sampling.checked_slot_ms,w.registration_json->>'$.market_checked_slot_ms')`;

export function build_watch_sampling_status_sql(status: string) {
  const resumed_at = "w.registration_json->>'$.resumed_at_ms'";
  return `CASE
    WHEN NOT (${sampled_observation}) THEN NULL
    WHEN ${status}='interrupted' AND w.registration_json->>'$.paused'=1 THEN 'paused'
    WHEN ${status}<>'active' OR NOT (${applicable}) THEN NULL
    WHEN ${resumed_at} IS NOT NULL AND (${market_watch_checked_slot} IS NULL OR ${market_watch_checked_slot}<=${resumed_at})
      THEN 'awaiting_rebuild'
    WHEN ${market_watch_checked_slot} IS NULL AND w.capability_status='degraded'
      AND w.registration_json->>'$.registration'='registered' AND w.registration_json->>'$.market_registered_at_ms' IS NOT NULL
      THEN 'awaiting_first_sample'
    WHEN ${market_watch_checked_slot} IS NOT NULL AND w.capability_status='degraded' THEN 'sample_gap'
    WHEN ${market_watch_checked_slot} IS NOT NULL AND w.capability_status='available' THEN 'sampled'
  END`;
}

export const current_follow_up = `EXISTS (SELECT 1 FROM watches w JOIN conversation_scopes c ON c.session_id=w.session_id
  WHERE c.id=e.scope_id AND w.id=json_extract(e.payload_json,'$.watch_ref') AND w.status IN ('active','completed')
    AND w.trigger_generation=json_extract(e.payload_json,'$.trigger_generation')
    AND (w.next_due_at IS NULL OR w.next_due_at>?)
    AND w.pinned_version_id=json_extract(e.payload_json,'$.system_version_ref') AND ${applicable})
  OR (json_extract(e.payload_json,'$.kind')='evidence' AND EXISTS (
    SELECT 1 FROM json_each(e.payload_json,'$.dependents') d JOIN watches w ON w.id=d.value
    JOIN conversation_scopes c ON c.session_id=w.session_id WHERE c.id=e.scope_id AND w.status IN ('active','pending') AND ${applicable}))`;

export const market_watch_event = `(e.source='${market_watch_source}' AND e.kind='watch' AND e.principal_json IS NULL
  AND json_extract(e.payload_json,'$.kind')='market_observation')`;
const market_watch_checks = `json_each(e.payload_json,'$.checks') check_entry`;
const applicable_market_watch_check = `EXISTS (
  SELECT 1 FROM watches w JOIN conversation_scopes c ON c.session_id=w.session_id AND c.kind='session'
  WHERE c.id=e.scope_id AND w.id=json_extract(check_entry.value,'$.watch_ref')
    AND w.pinned_version_id=json_extract(check_entry.value,'$.system_version_ref')
    AND w.kind='observation' AND (w.status='active' OR (w.status='completed'
      AND (w.intent_json->>'$.trigger.kind' IN ('chart_retest','channel_close')
        OR (w.intent_json->>'$.trigger.kind'='price_cross' AND w.intent_json->>'$.trigger.once'=1))
      AND w.registration_json->>'$.terminal_record_ref'=check_entry.value->>'$.record_ref'))
    AND CASE WHEN w.registration_json->>'$.control_revision' IS NOT NULL AND check_entry.value->>'$.watch_revision' IS NOT NULL
      THEN check_entry.value->>'$.watch_revision'>=w.registration_json->>'$.control_revision'
      ELSE w.registration_json->>'$.resumed_at_ms' IS NULL OR e.payload_json->>'$.slot_ms'>w.registration_json->>'$.resumed_at_ms' END
    AND (check_entry.value->>'$.interruption' IS NOT 1 OR EXISTS (
      SELECT 1 FROM market_watch_state m WHERE m.watch_id=w.id
        AND m.baseline_json->>'$.interruption_ref'=check_entry.value->>'$.record_ref'))
    AND ${applicable})`;
const triggered_market_watch_check = `(json_extract(check_entry.value,'$.disposition') IN ('triggered','invalidated')
  OR coalesce(check_entry.value->>'$.interruption',0)=1)`;
const has_applicable_market_trigger = `EXISTS (SELECT 1 FROM ${market_watch_checks}
  WHERE ${triggered_market_watch_check} AND ${applicable_market_watch_check})`;

// A model or Outbox reply bound to an immutable input needs every check it saw to remain valid.
export const current_market_watch = `(${market_watch_event} AND ${has_applicable_market_trigger} AND NOT EXISTS (
  SELECT 1 FROM ${market_watch_checks} WHERE NOT ${applicable_market_watch_check}))`;

export const current_watch_input = `((e.source='core:follow' AND (${current_follow_up})) OR ${current_market_watch})`;

const invalid = () => refuse_session_command("invalid_watch", "请核对本会话、观察用途、有效范围、版本和当前修订号。可以先问我当前有哪些观察。");

function is_valid_draft(db: DatabaseSync, input: SessionInput, draft: ObservationDraft) {
  if (draft.trigger.kind === "channel_close" && (draft.scope.kind !== "session"
    || !get_channel_source(db, input, draft.trigger))) return false;
  if (draft.trigger.kind === "price_cross" && !is_price_cross_line_valid(db, input, draft.trigger)) return false;
  if (draft.trigger.kind === "chart_retest" && (!is_retest_line_valid(db, input, draft.trigger)
    || (draft.trigger.expires_at_ms !== undefined && draft.trigger.expires_at_ms <= input.now))) return false;
  if (draft.basis?.some(source => !db.prepare(`SELECT 1 FROM context_records r WHERE r.session_id=? AND r.id=?
    AND r.revision=? AND r.kind IN ('evidence','correction') AND NOT EXISTS (SELECT 1 FROM context_records WHERE supersedes_id=r.id)`)
    .get(input.session_ref, source.record_ref, source.revision))) return false;
  if (draft.scope.kind === "session") {
    return draft.scope.session_ref === input.session_ref && draft.system_version_ref === input.version_ref;
  }
  return !!db.prepare(`SELECT 1 FROM trading_episodes WHERE id=? AND session_id=? AND status='ongoing'
    AND pinned_version_id=?`).get(draft.scope.episode_refs[0], input.session_ref, draft.system_version_ref);
}

export function create_observation(db: DatabaseSync, input: SessionInput, draft: ObservationDraft) {
  const ref = randomUUID();
  const channel = draft.trigger.kind === "channel_close" ? get_channel_source(db, input, draft.trigger) : undefined;
  const last_close_ms = channel && draft.trigger.kind === "channel_close"
    ? channel.end_ms - channel.end_ms % candle_interval_ms[draft.trigger.interval] : undefined;
  db.prepare(`INSERT INTO watches (id,session_id,system_id,pinned_version_id,episode_id,kind,intent_json,scope_json,
    registration_json,capability_status,status,schema_version,created_at)
    VALUES (?,?,?,?,?,'observation',?,?,?,'unverified','pending',1,?)`).run(ref, input.session_ref, input.system_ref,
      draft.system_version_ref, draft.scope.kind === "session" ? null : draft.scope.episode_refs[0], JSON.stringify(draft),
      JSON.stringify(draft.scope), JSON.stringify({ input_ref: input.input_ref, registration: "pending",
        channel, last_close_ms,
        detail: draft.trigger.kind === "mark_replay" ? mark_scope
          : draft.trigger.kind === "channel_close" ? format_channel_condition(draft.trigger)
          : draft.trigger.kind === "chart_retest" ? `${format_retest_condition(draft.trigger)} · 等待注册`
          : draft.trigger.kind === "candle_reclaim" ? `${format_reclaim_condition(draft.trigger)} · 等待注册`
          : draft.trigger.kind === "candle_close_streak" ? `${format_streak_condition(draft.trigger)} · 等待注册`
          : draft.trigger.kind === "cross_interval_close" ? `${format_cross_interval_condition(draft.trigger)} · 等待注册` : undefined }), input.now);
  if (!db.prepare(`SELECT 1 FROM watches w WHERE id=? AND ${applicable}`).get(ref)) throw new Error("Inapplicable watch");
  for (const source of new Set(draft.basis?.map(entry => entry.record_ref))) {
    db.prepare(`INSERT INTO context_links (id,source_record_id,relation,target_watch_id,created_at) VALUES (?,?,'depends_on',?,?)`)
      .run(randomUUID(), source, ref, input.now);
  }
  return ref;
}

export const session_watch_columns = `id watch_ref,kind,status,revision,trigger_generation,next_due_at due_at_ms,
    pinned_version_id system_version_ref,capability_status,json_extract(intent_json,'$.purpose') purpose,
    json_extract(intent_json,'$.trigger.kind') trigger,json_extract(intent_json,'$.trigger.signal') signal,
    json_extract(intent_json,'$.condition') condition,json_extract(intent_json,'$.trigger.source') missing_source,
    json_extract(intent_json,'$.trigger.price') price,json_extract(intent_json,'$.trigger.exchange') exchange,
    json_extract(intent_json,'$.trigger.network') network,timezone time_zone,json_extract(registration_json,'$.detail') detail,
    json_extract(registration_json,'$.registration') registration`;

export function build_watch_list(db: DatabaseSync, session_ref: string, version_ref: string | null, now = Date.now()) {
  const lines = db.prepare(`SELECT ${session_watch_columns},${watch_list_stage} stage FROM watches w
    WHERE session_id=:session ORDER BY rowid DESC LIMIT 8`).all({ session: session_ref, now }).map(w =>
    `${w.kind} ${w.watch_ref} v${w.revision} ${w.stage ?? w.status} ${w.stage === "expired" ? "观察已到期" : w.detail ?? ""} ${String(w.purpose).slice(0, 100)}`);
  return [`系统版本 ${version_ref ?? "尚未确认"}，最近 8 项`, ...lines].join("\n");
}

export function apply_watch_command(db: DatabaseSync, input: SessionInput, command: WatchCommand, tool_call_ref?: string): SessionResult {
  if (command.kind === "list_watches") {
    return { state: "watches", text: build_watch_list(db, input.session_ref, input.version_ref, input.now) };
  }
  if (command.kind === "register_watch" && command.args.kind === "existing") {
    const { watch_ref } = command.args;
    const watch = db.prepare(`SELECT status,revision,kind,json_extract(registration_json,'$.detail') detail
      FROM watches w WHERE id=? AND session_id=? AND registration_json->>'$.paused' IS NOT 1
      AND (intent_json->>'$.trigger.expires_at_ms' IS NULL OR intent_json->>'$.trigger.expires_at_ms'>?)
      AND (registration_json->>'$.last_close_ms' IS NULL OR registration_json->>'$.last_close_ms'>?)
      AND finished_at IS NULL AND ${applicable}`).get(watch_ref, input.session_ref, input.now, input.now);
    if (!watch) return invalid();
    const revision = z.int().parse(watch.revision);
    if (watch.status === "active") return { state: "registered", watch_ref, revision, registration: "registered",
      text: `原安排 ${watch_ref} 仍有效，未改变条件或时刻。${watch.detail ?? ""}` };
    if (watch.kind !== "observation" || watch.status !== "interrupted") return invalid();
    const retry = db.prepare(`UPDATE watches SET revision=revision+1,status='pending',capability_status='unverified',
      registration_json=json_patch(?,json_object('channel',registration_json->'$.channel',
        'last_close_ms',registration_json->>'$.last_close_ms')) WHERE id=? AND revision=? AND status='interrupted'`)
      .run(JSON.stringify({ input_ref: input.input_ref, registration: "pending" }), watch_ref, revision);
    if (retry.changes !== 1) throw new Error("Registration revision changed");
    return { state: "registered", watch_ref, revision: revision + 1, registration: "pending", requested_at_ms: input.now,
      text: `已提交 ${watch_ref} 的重新注册申请。可以直接问我注册进度。` };
  }
  if (command.kind === "pause_watch" || command.kind === "resume_watch") {
    const { watch_ref, expected_revision, reason } = command.args;
    const pause = command.kind === "pause_watch";
    const text = pause ? "已暂停观察" : "已恢复观察，等待新采样";
    const changed = db.prepare(`UPDATE watches AS w SET revision=revision+1,status=?,capability_status='degraded',
      registration_json=json_set(json_remove(registration_json,'$.market_bid_baseline','$.market_bid_checked_at_ms'),'$.paused',?,'$.detail',?,'$.reason',?,'$.control_input_ref',?,
        '$.control_revision',revision+1,'$.market_registered_at_ms',?,'$.resumed_at_ms',?)
      WHERE id=? AND session_id=? AND revision=? AND status=? AND finished_at IS NULL AND ${sampled_observation}
        AND (registration_json->>'$.last_close_ms' IS NULL OR registration_json->>'$.last_close_ms'>?)
        AND coalesce(registration_json->>'$.paused',0)=?
        AND (intent_json->>'$.trigger.expires_at_ms' IS NULL OR intent_json->>'$.trigger.expires_at_ms'>?) AND ${applicable}`)
      .run(pause ? "interrupted" : "active", Number(pause), text, reason, input.input_ref, input.now, pause ? null : input.now,
        watch_ref, input.session_ref, expected_revision, pause ? "active" : "interrupted", input.now, Number(!pause), input.now);
    if (changed.changes !== 1) return invalid();
    db.prepare("UPDATE market_watch_state SET baseline_json=NULL WHERE watch_id=?").run(watch_ref);
    dismiss_stale_events(db, watch_ref, input.now);
    return { state: pause ? "paused" : "resumed", watch_ref, revision: expected_revision + 1, text };
  }
  const args = command.args;
  if ("draft" in args && !is_valid_draft(db, input, args.draft)) return invalid();
  if ("expected_revision" in args) {
    const status = command.kind === "replace_watch" ? "superseded" : "cancelled";
    const changed = db.prepare(`UPDATE watches AS w SET status=:status,revision=revision+1,finished_at=:now,next_due_at=NULL,
      registration_json=json_set(CASE WHEN :tool IS NULL THEN registration_json ELSE json_set(registration_json,
        '$.cancellation',json_object('tool_call_ref',:tool,'previous_status',status,'previous_due_at_ms',next_due_at)) END,
        '$.reason',:reason,'$.ended_by',:input) WHERE id=:watch AND session_id=:session
      AND kind=:kind AND revision=:revision AND finished_at IS NULL AND ${applicable}`)
      .run({ status, now: input.now, tool: command.kind === "cancel_watch" ? tool_call_ref ?? null : null, reason: args.reason,
        input: input.input_ref, watch: args.watch_ref, session: input.session_ref, kind: args.kind, revision: args.expected_revision });
    if (changed.changes !== 1) return invalid();
    dismiss_stale_events(db, args.watch_ref, input.now);
    if (status === "cancelled") return { state: status, watch_ref: args.watch_ref, revision: args.expected_revision + 1,
      text: `已取消 ${args.watch_ref}，其他安排不变。` };
  }
  if (!("draft" in args)) return invalid();
  const watch_ref = create_observation(db, input, args.draft);
  return { state: "registered", watch_ref, revision: 1, registration: "pending", requested_at_ms: input.now,
    ...("expected_revision" in args && { previous_watch_ref: args.watch_ref, previous_revision: args.expected_revision + 1 }),
    text: `已提交观察 ${watch_ref} 的注册申请。可以直接问我注册进度。${args.draft.trigger.kind === "mark_replay" ? mark_scope : "未确认注册前不保证监测"}。` };
}

export function list_input_watch_controls(db: DatabaseSync, session_ref: string, input_ref: string) {
  const rows = db.prepare(`SELECT w.id watch_ref,t.result_json->>'$.revision' revision,t.result_json->>'$.status' status
    FROM tool_calls t JOIN watches w ON w.id=t.result_json->>'$.watch_ref' AND w.session_id=?
    WHERE t.input_id=? AND t.tool_name IN ('pause_watch','resume_watch') AND t.status='succeeded' AND t.canonical_call_id IS NULL
      AND w.registration_json->>'$.control_input_ref'=t.input_id AND w.registration_json->>'$.control_revision'=t.result_json->>'$.revision'
      AND (w.intent_json->>'$.trigger.expires_at_ms' IS NULL OR w.intent_json->>'$.trigger.expires_at_ms'>?)
      AND (t.result_json->>'$.status'='paused' AND w.status='interrupted' AND w.registration_json->>'$.paused'=1
        OR t.result_json->>'$.status'='resumed' AND (w.status='active' OR w.registration_json->>'$.terminal_record_ref' IS NOT NULL))
      AND ${applicable} ORDER BY t.rowid`).all(session_ref, input_ref, Date.now());
  return z.array(watch_control_receipt).parse(rows);
}

const stale_fixed_follow_up = `e.source='core:follow' AND e.kind='watch' AND e.semantic_status='pending'
  AND e.processing_json IS NULL AND (e.run_id IS NULL OR EXISTS (
    SELECT 1 FROM agent_runs r WHERE r.id=e.run_id AND r.scope_id=e.scope_id AND r.status IN ('succeeded','failed','cancelled')))
  AND NOT (${current_follow_up})`;

// A claimed reply can still be in flight. Wait for a definite cancellation before rechecking it.
const stale_market_watch = `e.source='${market_watch_source}' AND e.kind='watch' AND (
  (e.semantic_status='pending' AND e.processing_json IS NULL) OR EXISTS (
    SELECT 1 FROM outbox_messages m WHERE m.scope_id=e.scope_id AND m.dedupe_key='${market_watch_reply}'||e.id
      AND m.id=json_extract(e.processing_json,'$.message_ref') AND (m.status='queued' OR (
        m.status='cancelled' AND ${has_applicable_market_trigger} AND NOT EXISTS (
          SELECT 1 FROM inbox_events next WHERE next.source=e.source AND next.scope_id=e.scope_id
          AND next.source_event_id='${market_watch_recheck_key}'||e.id)))))
  AND NOT ${current_market_watch}`;

export const stale_follow_up = `((${stale_fixed_follow_up}) OR (${stale_market_watch}))`;

function dismiss_stale_market_watch_events(db: DatabaseSync, watch_ref: string | null, now: number) {
  const stale = db.prepare(`SELECT e.id,e.scope_id,(
    SELECT json_set(e.payload_json,'$.checks',json_group_array(json(check_entry.value) ORDER BY check_entry.key))
    FROM ${market_watch_checks} WHERE ${applicable_market_watch_check}
    HAVING count(*) FILTER (WHERE ${triggered_market_watch_check})>0
  ) payload_json FROM inbox_events e WHERE ${stale_market_watch}
    AND (? IS NULL OR EXISTS (SELECT 1 FROM ${market_watch_checks}
      WHERE json_extract(check_entry.value,'$.watch_ref')=?)) ORDER BY e.scope_id,e.seq`).all(watch_ref, watch_ref);
  if (!stale.length) return;
  const retire = db.prepare(`UPDATE inbox_events SET semantic_status='processed',processed_at=max(received_at,?),
    processing_json='{"kind":"inapplicable"}' WHERE id=? AND scope_id=? AND semantic_status='pending'`);
  const cancel = db.prepare(`UPDATE outbox_messages SET status='cancelled',finished_at=max(created_at,?)
    WHERE scope_id=? AND dedupe_key=? AND status='queued'`);
  const event = z.object({ id: z.uuid(), scope_id: z.uuid(), payload_json: z.string().nullable() });
  for (const row of stale) {
    const { id, scope_id, payload_json } = event.parse(row);
    retire.run(now, id, scope_id);
    cancel.run(now, scope_id, `${market_watch_reply}${id}`);
    if (payload_json !== null) enqueue_market_watch_recheck(db, { id, scope_id, payload_json }, now);
    finish_idle_session_driver(db, scope_id, now);
  }
}

export function dismiss_stale_events(db: DatabaseSync, watch_ref: string | null, now: number) {
  dismiss_stale_market_watch_events(db, watch_ref, now);
  const retired = db.prepare(`UPDATE inbox_events AS e SET semantic_status='processed',processed_at=max(received_at,?),
      processing_json='{"kind":"inapplicable"}' WHERE ${stale_fixed_follow_up}
      AND (? IS NULL OR json_extract(payload_json,'$.watch_ref')=? OR EXISTS (
        SELECT 1 FROM json_each(e.payload_json,'$.dependents') WHERE value=?))
      RETURNING id,scope_id`).all(now, now, watch_ref, watch_ref, watch_ref);
  for (const event of retired) {
    const scope_ref = z.uuid().parse(event.scope_id);
    db.prepare(`UPDATE outbox_messages SET status='cancelled',finished_at=max(created_at,?)
      WHERE scope_id=? AND dedupe_key=? AND status='queued'`).run(now, scope_ref, `follow:${event.id}`);
    finish_idle_session_driver(db, scope_ref, now);
  }
}

const pending = z.object({ watch_ref: z.uuid(), revision: z.int(), intent_json: z.string(), created_at: instant });
export const registration_operations = {
  list_pending_watches: define_operation("read", z.undefined(), db => db.prepare(`SELECT id watch_ref,revision,intent_json,created_at
    FROM watches WHERE status='pending' AND kind='observation' ORDER BY rowid LIMIT 32`).all().map(row => pending.parse(row))),
  record_registration: define_operation("write", pending.extend({ now: instant, market_watch: z.boolean().optional(),
    market: z.object({ exchange: z.string(), network: z.string() }).optional() }), (db, args) => {
    const parsed = observation.safeParse(JSON.parse(args.intent_json));
    if (!parsed.success) return false;
    const { trigger } = parsed.data;
    const review = trigger.kind === "review";
    const book = trigger.kind === "btc_bid_below";
    if (sampled_watch_kinds.some(kind => kind === trigger.kind)) {
      if (trigger.kind === "channel_close" && db.prepare(`UPDATE watches AS w SET status='completed',finished_at=?,
        revision=revision+1,registration_json=json_set(registration_json,'$.reason','expired','$.detail','线段内已无未来收盘')
        WHERE id=? AND revision=? AND status='pending' AND intent_json=? AND registration_json->>'$.last_close_ms'<=?
          AND ${applicable}`).run(args.now, args.watch_ref, args.revision, args.intent_json, args.now).changes) return true;
      const supported = args.market_watch === true;
      const detail = supported ? "等待 Hyperliquid 主网新鲜行情，条件未知" : "缺少 Hyperliquid 主网观察来源，条件未知";
      return db.prepare(`UPDATE watches AS w SET revision=revision+1,status=?,capability_status=?,
        registration_json=json_set(registration_json,'$.registration',?,'$.detail',?,'$.market_registered_at_ms',?)
        WHERE id=? AND revision=? AND status='pending' AND intent_json=? AND ${applicable}`)
        .run(supported ? "active" : "interrupted", supported ? "degraded" : "unavailable", supported ? "registered" : "unsupported",
          trigger.kind === "candle_close_all" ? `${trigger.interval} 同一收盘 · ${format_close_conditions(trigger)} · ${detail}`
            : trigger.kind === "channel_close" ? `${format_channel_condition(trigger)} · ${detail}`
            : trigger.kind === "chart_retest" ? `${format_retest_condition(trigger)} · ${detail}`
            : trigger.kind === "candle_reclaim" ? `${format_reclaim_condition(trigger)} · ${detail}`
            : trigger.kind === "candle_close_streak" ? `${format_streak_condition(trigger)} · ${detail}`
            : trigger.kind === "cross_interval_close" ? `${format_cross_interval_condition(trigger)} · ${detail}` : detail,
          args.now, args.watch_ref, args.revision, args.intent_json).changes === 1;
    }
    const unsupported = trigger.kind === "unsupported" || (book && (trigger.exchange !== args.market?.exchange
      || trigger.network !== args.market.network));
    const registration = unsupported ? "unsupported" : review && trigger.due_at_ms < args.created_at ? "failed" : "registered";
    const ok = registration === "registered";
    const detail = trigger.kind === "unsupported" ? `缺少来源「${trigger.source}」，无法监测`
      : unsupported ? "配置与盘口来源不符，无法监测" : !ok ? "注册失败，时间早于创建，请替换"
      : book ? `${trigger.exchange} ${trigger.network} BTC 买一价低于 ${trigger.price}，等待有效采样`
      : review ? "仅定期复查，不获取行情" : mark_scope;
    return db.prepare(`UPDATE watches AS w SET revision=revision+1,status=?,capability_status=?,next_due_at=?,
      registration_json=json_set(registration_json,'$.registration',?,'$.detail',?)
      WHERE id=? AND revision=? AND status='pending' AND intent_json=? AND ${applicable}`)
      .run(ok ? "active" : "interrupted", ok ? "available" : "unavailable", ok && review ? trigger.due_at_ms : null,
        registration, detail, args.watch_ref, args.revision, args.intent_json).changes === 1;
  }),
};

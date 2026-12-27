import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { Finance } from "../adapters/exchanges/wire.js";
import { record_market } from "../context/facts.js";
import { market_facts } from "../contracts/facts.js";
import type { CoreWatchCommands, WatchInvalidationCommand } from "../contracts/protocols.js";
import { instant, observation, watch_invalidation } from "../contracts/watch.js";
import { are_ordinary_reminders_enabled, build_reminder_delivery } from "../delivery/ordinary-reminders.js";
import { ensure_live_session_driver, event_ref, finish_idle_session_driver } from "../runtime/ingress.js";
import { define_operation } from "../store/db-operation.js";
import { applicable, dismiss_stale_events, invalidation_reason, stale_follow_up } from "./lifecycle.js";
import { discussion_time } from "./timer.js";

export function enqueue_follow_up(db: DatabaseSync, session_ref: string, key: string,
  payload: { kind: "observation" | "discussion_timer" | "evidence" } & Record<string, unknown>, text: string, now: number) {
  const scope = z.object({ scope_id: z.uuid(), route_json: z.string() }).parse(db.prepare(`SELECT c.id scope_id,s.route_json
    FROM trading_sessions s JOIN conversation_scopes c ON c.session_id=s.id WHERE s.id=? AND s.status='active'`).get(session_ref));
  const input_ref = event_ref.parse(randomUUID()), message_ref = randomUUID();
  db.prepare(`INSERT INTO inbox_events (id,scope_id,source,source_event_id,kind,seq,payload_json,schema_version,received_at,semantic_status)
    VALUES (?,?,'core:follow',?,'watch',(SELECT coalesce(max(seq),0)+1 FROM inbox_events WHERE scope_id=?),?,1,?,'pending')`)
    .run(input_ref, scope.scope_id, key, scope.scope_id, JSON.stringify(payload), now);
  ensure_live_session_driver(db, scope.scope_id, input_ref, now);
  const http = JSON.parse(scope.route_json).channel === "http";
  const muted = payload.kind === "observation" && !are_ordinary_reminders_enabled(db, scope.scope_id);
  const delivery = build_reminder_delivery(muted, http, now);
  db.prepare(`INSERT INTO outbox_messages (id,scope_id,dedupe_key,target_snapshot_json,content_json,schema_version,
    status,next_attempt_at,created_at,finished_at,delivery_result_json) VALUES (?,?,?,?,?,1,?,?,?,?,?)`)
    .run(message_ref, scope.scope_id, `follow:${input_ref}`, scope.route_json,
      JSON.stringify({ text: `${text}\n这是定时或条件提醒。直接回复这条消息就能继续讨论。` }),
      delivery.status, now, now, delivery.finished_at, delivery.result);
  return { session_ref, input_ref, message_ref };
}

export const watch_row = z.object({ id: z.uuid(), session_id: z.uuid(), revision: z.int(), trigger_generation: z.int(),
  pinned_version_id: z.uuid(), intent_json: z.string(), kind: z.enum(["observation", "discussion_timer"]),
  next_due_at: instant.nullable() });
type Watch = z.infer<typeof watch_row>;

export function trigger_watch(db: DatabaseSync, watch: Watch, now: number, text: string, facts: object,
  next: { kind: "complete" } | { kind: "continue"; due: number | null }) {
  const generation = watch.trigger_generation + 1;
  const done = next.kind === "complete";
  const book = `json_extract(intent_json,'$.trigger.kind')='btc_bid_below'`;
  const changed = db.prepare(`UPDATE watches AS w SET revision=revision+1,trigger_generation=trigger_generation+1,
    capability_status=CASE WHEN ${book} THEN 'available' ELSE capability_status END,
    registration_json=CASE WHEN ${book} THEN json_set(registration_json,'$.detail','已取得新鲜盘口，买一价低于阈值，已触发')
      ELSE registration_json END,
    status=?,finished_at=?,next_due_at=? WHERE id=? AND status='active' AND revision=? AND trigger_generation=? AND ${applicable}`)
    .run(done ? "completed" : "active", done ? now : null, done ? null : next.due, watch.id, watch.revision, generation - 1);
  if (changed.changes !== 1) throw new Error("Watch changed during trigger");
  if (generation > 1) dismiss_stale_events(db, watch.id, now);
  return enqueue_follow_up(db, watch.session_id, `${watch.id}:${generation}`, { kind: watch.kind, watch_ref: watch.id,
    trigger_generation: generation, system_version_ref: watch.pinned_version_id, ...facts }, text, now);
}

function trigger_due_watches(db: DatabaseSync, now: number) {
  const due = db.prepare(`SELECT * FROM watches w WHERE status='active' AND next_due_at<=? AND ${applicable}
    ORDER BY next_due_at,id LIMIT 32`).all(now);
  for (const row of due) {
    const watch = watch_row.extend({ next_due_at: instant }).parse(row);
    const due_at_ms = watch.next_due_at;
    const time = new Date(due_at_ms).toISOString();
    if (watch.kind === "discussion_timer") {
      const { proposal_ref, purpose, time_zone } = JSON.parse(watch.intent_json);
      const due = time_zone === "UTC" ? `UTC ${time}` : discussion_time({ due_at_ms, time_zone });
      trigger_watch(db, watch, now, `复议时间已到（${due}）。${purpose}。\n预约涉及的提案项仍暂缓，交易须另行确认。`,
        { proposal_ref, due_at_ms, time_zone }, { kind: "complete" });
    } else {
      const { trigger, purpose, condition } = observation.parse(JSON.parse(watch.intent_json));
      if (trigger.kind !== "review") throw new Error("Expected scheduled observation");
      const interval = trigger.interval_ms;
      const count = interval ? Math.floor((now - due_at_ms) / interval) + 1 : 1;
      const last = interval ? due_at_ms + (count - 1) * interval : due_at_ms;
      const next = interval && instant.safeParse(last + interval).success ? last + interval : null;
      const schedule = count === 1 ? `计划复查（${time}）`
        : `计划复查（本次检查 ${new Date(now).toISOString()}，合并 ${count} 次到期复查，${time} 至本次检查期间变化未知，末次原定 ${new Date(last).toISOString()}）`;
      const next_review = count > 1 && next !== null ? `\n下次复查 ${new Date(next).toISOString()}。` : "";
      trigger_watch(db, watch, now, `${schedule} · ${purpose}。当前缺少新行情，请核对「${condition}」。${next_review}`,
        { due_at_ms, ...(count > 1 && { due_count: count, last_due_at_ms: last, checked_at_ms: now, next_due_at_ms: next }) },
        next === null ? { kind: "complete" } : { kind: "continue", due: next });
    }
  }
}

type InvalidationResult = Awaited<ReturnType<CoreWatchCommands["invalidate_watch_if_inapplicable"]>>;

function invalidate_watch_if_inapplicable(db: DatabaseSync, command: WatchInvalidationCommand, now: number): InvalidationResult {
  const { watch_ref, session_ref, expected_revision, reason } = command;
  const changed = db.prepare(`UPDATE watches AS w SET status='cancelled',next_due_at=NULL,revision=revision+1,
    finished_at=?,registration_json=json_set(registration_json,'$.reason',?,'$.detail','范围、版本或暂缓状态已失效')
    WHERE id=? AND session_id=? AND revision=? AND finished_at IS NULL AND ${invalidation_reason}=? RETURNING revision`)
    .get(now, reason, watch_ref, session_ref, expected_revision, reason);
  if (changed) {
    const revision = watch_invalidation.shape.expected_revision.parse(changed.revision);
    return { kind: "accepted", value: { watch_ref, revision, disposition: "invalidated" } };
  }
  const watch = db.prepare(`SELECT session_id,revision,finished_at,${applicable} current FROM watches w WHERE id=?`).get(watch_ref);
  if (!watch) return { kind: "rejected", reason: "invalid_reference" };
  if (watch.session_id !== session_ref) return { kind: "rejected", reason: "wrong_session" };
  if (watch.revision !== expected_revision) return { kind: "conflict", reason: "revision_mismatch" };
  if (watch.finished_at !== null || !watch.current) return { kind: "rejected", reason: "item_not_applicable" };
  return { kind: "accepted", value: { watch_ref, revision: expected_revision, disposition: "still_applicable" } };
}

const expired_retest = `w.finished_at IS NULL AND w.intent_json->>'$.trigger.kind'='chart_retest'
  AND w.intent_json->>'$.trigger.expires_at_ms'<=?`;
const invalid = `w.finished_at IS NULL AND NOT ${applicable}`;
const ticket = watch_row.pick({ id: true, revision: true });
export const watch_operations = {
  invalidate_watch_if_inapplicable: define_operation("write", watch_invalidation, (db, command) => {
    const now = Date.now();
    const result = invalidate_watch_if_inapplicable(db, command, now);
    if (result.kind === "accepted" && result.value.disposition === "invalidated") dismiss_stale_events(db, command.watch_ref, now);
    return result;
  }),
  recover_watch_work: define_operation("write", z.undefined(), db => {
    const now = Date.now();
    dismiss_stale_events(db, null, now);
    const scopes = db.prepare(`SELECT scope_id FROM jobs j WHERE kind='session_driver' AND status='queued'
      AND run_id IS NULL AND EXISTS (SELECT 1 FROM inbox_events e WHERE e.scope_id=j.scope_id
        AND e.source='core:follow' AND e.semantic_status='processed')`).all();
    for (const row of scopes) finish_idle_session_driver(db, z.uuid().parse(row.scope_id), now);
    return null;
  }),
  list_book_watches: define_operation("read", z.undefined(), db => db.prepare(`SELECT id,revision FROM watches w
    WHERE kind='observation' AND status='active' AND json_extract(intent_json,'$.trigger.kind')='btc_bid_below'
      AND ${applicable}`).all().map(row => ticket.parse(row))),
  record_book_sample: define_operation("write", z.strictObject({ tickets: z.array(ticket),
    sample: market_facts.extend({ network: z.string() }).nullable() }), (db, { tickets, sample }) => {
    for (const { id, revision } of tickets) {
      const row = db.prepare(`SELECT * FROM watches w WHERE id=? AND revision=? AND status='active'
        AND kind='observation' AND ${applicable}`).get(id, revision);
      if (!row) continue;
      const watch = watch_row.parse(row);
      const { trigger, purpose } = observation.parse(JSON.parse(watch.intent_json));
      if (trigger.kind !== "btc_bid_below") continue;
      const expected_market = trigger.exchange === "hyperliquid" ? "BTC" : "BTC_USDC";
      const matching = sample && sample.exchange === trigger.exchange && sample.network === trigger.network
        && sample.market === expected_market;
      const book = matching && sample.status === "current" ? record_market(db, watch.session_id, sample) : null;
      if (!book || book.status !== "current" || !("quote" in book) || !book.quote) {
        if (row.capability_status !== "degraded") db.prepare(`UPDATE watches SET revision=revision+1,capability_status='degraded',
          registration_json=json_set(registration_json,'$.detail','缺少新鲜盘口，条件未知，等待恢复') WHERE id=? AND revision=?`).run(id, revision);
        continue;
      }
      if (new Finance(book.quote.bid.price).gte(trigger.price)) {
        if (row.capability_status !== "available") db.prepare(`UPDATE watches SET revision=revision+1,capability_status='available',
          registration_json=json_set(registration_json,'$.detail','已恢复盘口采样') WHERE id=? AND revision=?`).run(id, revision);
        continue;
      }
      const label = book.network === "replay" ? "合成回放" : book.network;
      const source_time = book.source_time_us === null ? "时间未知" : new Date(Number(BigInt(book.source_time_us) / 1000n)).toISOString();
      trigger_watch(db, watch, Date.now(), `${book.exchange} ${label} ${book.market} 买一价 ${book.quote.bid.price}，已低于 ${trigger.price}（${source_time}）。\n`
        + `「${purpose}」。该报价未证实成交。`,
        { source: book.source, source_time_us: book.source_time_us, observed_at_ms: book.observed_at_ms }, { kind: "complete" });
    }
    return null;
  }),
  has_watch_work: define_operation("read", instant, (db, now) => !!db.prepare(`SELECT 1 FROM watches w
    WHERE (status='active' AND next_due_at<=?) OR (${invalid}) OR (${expired_retest})
    UNION ALL SELECT 1 FROM inbox_events e WHERE ${stale_follow_up} LIMIT 1`).get(now, now, now)),
  advance_watches: define_operation("write", z.undefined(), db => {
    const now = Date.now();
    db.prepare(`UPDATE watches AS w SET status='completed',finished_at=?,revision=revision+1,
      registration_json=json_set(registration_json,'$.reason','expired','$.detail','观察已到期')
      WHERE ${expired_retest} AND ${applicable}`).run(now, now);
    const expired = db.prepare(`SELECT session_id session_ref,id watch_ref,revision expected_revision,
      ${invalidation_reason} reason FROM watches w WHERE ${invalid} LIMIT 32`).all();
    for (const row of expired) {
      const result = invalidate_watch_if_inapplicable(db, watch_invalidation.parse(row), now);
      if (result.kind !== "accepted" || result.value.disposition !== "invalidated") throw new Error("Watch invalidation conflict");
    }
    dismiss_stale_events(db, null, now);
    trigger_due_watches(db, now);
    return null;
  }),
};

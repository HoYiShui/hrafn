import { dialogue_parent, get_active_envelope, get_saved_paired_history, personal_binding } from "../contracts/personal.js";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { telegram_message_id, telegram_target } from "../adapters/telegram/protocol.js";
import { get_recap_command_receipt, read_telegram_recap_notice } from "../context/active-recap.js";
import { get_input_memory_failure, get_legacy_memory_clarification_reply, get_readable_topic_reminder, is_session_reply_current } from "../context/conversation.js";
import { is_session_clarification_reply_current } from "../context/session-clarifications.js";
import { get_legacy_memory_order_reply } from "../context/session-results.js";
import { is_position_review_current, position_review_prefix } from "../context/position-review.js";
import { testnet_grants, testnet_read_access } from "../contracts/hl-testnet.js";
import type { TelegramTarget } from "../contracts/protocols.js";
import { failed_session_input, failed_session_input_ref } from "../runtime/session-queue.js";
import { get_failed_text_notice, get_telegram_recovery, is_failed_text_notice_current, legacy_model_pause_notice, model_pause_notice } from "../runtime/session-text.js";
import { define_operation } from "../store/db-operation.js";
import { get_telegram_permission } from "../store/telegram-config.js";
import { market_watch_reply } from "../contracts/watch.js";
import { applicable, build_watch_list, current_follow_up, current_market_watch } from "../watch/lifecycle.js";
import { is_testnet_notice_current, testnet_notice_prefix } from "../trading/hl-testnet-notices.js";
import { get_delivered_topic_proposal, get_telegram_decision_origin } from "../trading/proposal-views.js";
import { effective_ordinary_reminders, muted_reminder_receipt, ordinary_reminder_message } from "./ordinary-reminders.js";
import { insert_outbox_message } from "./outbox-message.js";

export const outbox_operation = z.enum(["send", "pin", "edit", "unpin"]);
export const outbox_status = z.enum(["queued", "sending", "response_lost", "sent", "dead_letter", "cancelled"]);
const health_text = "想检查服务状态，直接在这里问「现在服务正常吗？」。";

const id = z.string().min(1);
const instant = z.int().nonnegative();
const revision = z.int().positive();
const outbox_candidate = z.object({ id, mode: z.enum(["deliver", "verify_pin"]) });
const claim_row = outbox_candidate.extend({ claim_generation: revision, attempts: revision, operation: outbox_operation,
  scope_id: id, view_id: z.string().nullable(), target_snapshot_json: z.string(), content_json: z.string(),
  remote_message_id: z.string().nullable() });
export type OutboxClaim = z.infer<typeof claim_row> & { replacement_text?: string; reply_to_message_id?: number };
const health_row = z.object({ scope_id: id, revision, desired_enabled: z.literal([0, 1]),
  target_snapshot_json: z.string(), managed_send_id: id.nullable() });
export type HealthSettingRow = z.infer<typeof health_row>;
const managed_send_row = z.object({ id, scope_id: id, target_snapshot_json: z.string(), result_remote_message_id: id });
const pin_verification_reason = z.enum(["pin_not_observed", "pin_state_unavailable", "unpin_state_unverified",
  "invalid_delivery", "target_not_allowed"]);
const receipt_outcome = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("sent"), remote_id: z.string().nullable(), replacement_text: id.optional() }),
  z.object({ kind: z.literal(["observed_pinned", "observed_unpinned"]) }),
  z.object({ kind: z.literal("response_lost") }),
  z.object({ kind: z.literal("pin_conflict"), bot_message_id: id.nullable() }),
  z.object({ kind: z.literal("pin_unverified"), retry_at: instant, reason: pin_verification_reason }),
  z.object({ kind: z.literal("rejected"), retry_at: instant.nullable(),
    reason: z.enum(["remote_rejected", "credential_unavailable", "pin_conflict", ...pin_verification_reason.options]) }),
]);

// Older absence receipts could be saved while the original pin was still in flight.
export const completed_health_unpin = `(cleanup.status='sent' AND (
  json_extract(cleanup.delivery_result_json,'$.observed_unpinned') IS NOT 1 OR EXISTS (
    SELECT 1 FROM outbox_messages pin WHERE pin.managed_send_id=cleanup.managed_send_id
      AND pin.operation='pin' AND pin.status='sent' AND json_extract(pin.delivery_result_json,'$.kind')='sent'
  )))`;

const confirmed_health_pin = `SELECT 1 FROM outbox_messages pin
  WHERE pin.operation='pin' AND pin.status='sent'`;
const confirmed_cleanup_key = "health:unpin:confirmed:";
export type OutboxOutcome = z.infer<typeof receipt_outcome>;

export function get_health_setting(db: DatabaseSync): HealthSettingRow | null {
  const row = db.prepare(`SELECT scope_id, revision, desired_enabled, target_snapshot_json, managed_send_id
    FROM health_settings WHERE id=1`).get();
  return row ? health_row.parse(row) : null;
}

export function enqueue_message(db: DatabaseSync, args: {
  scope_id: string; key: string; target: TelegramTarget; text: string; now: number; next_attempt_at?: number;
}): void {
  const notice = /^telegram:(pending|failed):(.+)$/u.exec(args.key);
  const recovery = notice?.[2] ? get_telegram_recovery(db, notice[2]) : undefined;
  insert_outbox_message(db, { scope_id: args.scope_id, key: args.key, target_json: JSON.stringify(args.target),
    content_json: JSON.stringify({ text: args.text, recovery }), delivery: "telegram", now: args.now,
    ...(args.next_attempt_at === undefined ? {} : { next_attempt_at: args.next_attempt_at }) }, "ignore_dedupe");
}

export function enqueue_health_send(db: DatabaseSync, scope_id: string, target: TelegramTarget, health_revision: number, now: number): void {
  db.prepare(`INSERT INTO outbox_messages (id,scope_id,dedupe_key,target_snapshot_json,content_json,
    schema_version,status,next_attempt_at,created_at,health_revision)
    VALUES (?,?,?,?,?,1,'queued',?,?,?) ON CONFLICT(dedupe_key) DO NOTHING`).run(
    randomUUID(), scope_id, `health:send:${health_revision}`, JSON.stringify(target), JSON.stringify({ text: health_text }), now, now, health_revision,
  );
}

function enqueue_health_operation(db: DatabaseSync, send_id: string, operation: "pin" | "unpin", revision: number, now: number): void {
  const send = managed_send_row.parse(db.prepare(`SELECT id,scope_id,target_snapshot_json,result_remote_message_id
    FROM outbox_messages WHERE id=? AND operation='send' AND status='sent' AND health_revision IS NOT NULL`).get(send_id));
  const key = operation === "unpin" ? `${confirmed_cleanup_key}${revision}:${send.id}` : `health:pin:${revision}:${send.id}`;
  db.prepare(`INSERT INTO outbox_messages (id,scope_id,dedupe_key,target_snapshot_json,content_json,
    schema_version,status,next_attempt_at,created_at,operation,health_revision,managed_send_id,remote_message_id)
    VALUES (?,?,?,?, '{}',1,'queued',?,?,?,?,?,?) ON CONFLICT(dedupe_key) DO NOTHING`).run(
    randomUUID(), send.scope_id, key, send.target_snapshot_json, now, now,
    operation, revision, send.id, send.result_remote_message_id,
  );
}

export function refresh_health_outbox(db: DatabaseSync, now: number): void {
  const setting = get_health_setting(db);
  if (!setting) return;
  db.prepare(`UPDATE outbox_messages SET status='cancelled',finished_at=max(created_at,?)
    WHERE health_revision IS NOT NULL AND operation<>'unpin' AND status='queued'
    AND (health_revision<>? OR ?=0 OR target_snapshot_json<>?)`).run(
    now, setting.revision, setting.desired_enabled, setting.target_snapshot_json,
  );
  db.prepare(`UPDATE outbox_messages SET status='cancelled',finished_at=max(created_at,?)
    WHERE operation='unpin' AND status='queued' AND attempts=0 AND NOT EXISTS (
      SELECT 1 FROM outbox_messages pin WHERE pin.managed_send_id=outbox_messages.managed_send_id
        AND pin.operation='pin' AND pin.status IN ('sending','response_lost','sent'))`).run(now);
  const stale = db.prepare(`SELECT pin.managed_send_id FROM outbox_messages pin
    WHERE pin.operation='pin' AND pin.status='sent'
    AND (pin.health_revision<>? OR ?=0 OR pin.target_snapshot_json<>?)
    AND NOT EXISTS (SELECT 1 FROM outbox_messages cleanup WHERE cleanup.managed_send_id=pin.managed_send_id
      AND cleanup.operation='unpin' AND (cleanup.status IN ('queued','sending','response_lost')
        OR ${completed_health_unpin} OR cleanup.dedupe_key=? || ? || ':' || pin.managed_send_id))`)
    .all(setting.revision, setting.desired_enabled, setting.target_snapshot_json, confirmed_cleanup_key, setting.revision);
  for (const pin of stale) enqueue_health_operation(db, id.parse(pin.managed_send_id), "unpin", setting.revision, now);
}

export function reconcile_health_receipt(db: DatabaseSync, claim_id: string, now: number): void {
  const message = db.prepare(`SELECT operation, health_revision, target_snapshot_json FROM outbox_messages
    WHERE id=? AND status='sent' AND health_revision IS NOT NULL`).get(claim_id);
  if (!message) return;
  if (message.operation === "send") {
    const adopted = db.prepare(`UPDATE health_settings SET managed_send_id=? WHERE id=1 AND revision=?
      AND desired_enabled=1 AND target_snapshot_json=?`).run(claim_id, message.health_revision ?? null, message.target_snapshot_json ?? null);
    if (adopted.changes === 1) enqueue_health_operation(db, claim_id, "pin", revision.parse(message.health_revision), now);
  }
  refresh_health_outbox(db, now);
}

const prior_pin_in_chat = `pin.operation='pin' AND pin.health_revision<pending.health_revision
  AND json_extract(pin.target_snapshot_json,'$.chat_id')=json_extract(pending.target_snapshot_json,'$.chat_id')`;

function resolve_pin_conflict(db: DatabaseSync, claim_id: string, bot_message_id: string | null, now: number):
  | { kind: "deferred"; reason: "managed_pin_cleanup_pending"; retry_at: number }
  | { kind: "rejected"; reason: "pin_conflict"; retry_at: null; conflict_checked: true } {
  const blocker = bot_message_id === null ? undefined : db.prepare(`SELECT CASE
      WHEN pin.status='response_lost' THEN max(pin.next_attempt_at,?) ELSE ? END AS retry_at
    FROM outbox_messages pending JOIN outbox_messages pin ON ${prior_pin_in_chat}
    WHERE pending.id=? AND pin.remote_message_id=? AND pin.status IN ('response_lost','sent')
      AND NOT EXISTS (SELECT 1 FROM outbox_messages cleanup WHERE cleanup.managed_send_id=pin.managed_send_id
        AND cleanup.operation='unpin' AND ${completed_health_unpin})`)
    .get(now + 1000, now + 60_000, claim_id, bot_message_id);
  return blocker ? { kind: "deferred", reason: "managed_pin_cleanup_pending", retry_at: instant.parse(blocker.retry_at) }
    : { kind: "rejected", reason: "pin_conflict", retry_at: null, conflict_checked: true };
}

function reopen_legacy_pin_conflict(db: DatabaseSync, now: number): void {
  // Older conflicts did not record ownership.
  db.prepare(`UPDATE outbox_messages AS pending SET status='queued', finished_at=NULL, next_attempt_at=?,
      attempts=max(attempts-1,0), delivery_result_json=NULL
    WHERE pending.operation='pin' AND pending.status='dead_letter'
      AND json_extract(pending.delivery_result_json,'$.reason')='pin_conflict'
      AND json_extract(pending.delivery_result_json,'$.conflict_checked') IS NOT 1
      AND EXISTS (SELECT 1 FROM health_settings h WHERE h.desired_enabled=1 AND h.revision=pending.health_revision
        AND h.managed_send_id=pending.managed_send_id AND h.target_snapshot_json=pending.target_snapshot_json)
      AND EXISTS (SELECT 1 FROM outbox_messages pin WHERE ${prior_pin_in_chat} AND pin.created_at<=pending.finished_at
        AND (pin.status='response_lost' OR (pin.status='sent' AND pin.finished_at>=pending.finished_at)))`).run(now);
}

const telegram_reply = "telegram:reply:";
const telegram_pending = "telegram:pending:";
const telegram_failed = "telegram:failed:";
const telegram_session_prefixes = [telegram_reply, telegram_pending, telegram_failed] as const;
const pin_needs_verification = `pending.operation='pin' AND pending.status='response_lost'`;
const deliverable_cleanup = `(cleanup.status='queued' OR (cleanup.status='response_lost' AND cleanup.attempts<3))
  AND EXISTS (${confirmed_health_pin} AND pin.managed_send_id=cleanup.managed_send_id)`;

const outbox_scan = z.union([instant, z.object({ now: instant, account_ref: z.uuid() })])
  .transform(args => typeof args === "number" ? { now: args, account_ref: undefined } : args);
const outbox_claim_args = z.object({ owner: id, now: instant, account_ref: z.uuid().optional(),
  simulate: z.boolean().optional(), testnet: testnet_grants.optional() });
const outbox_partition = `CASE WHEN $account_pattern IS NULL THEN dedupe_key NOT GLOB '${testnet_notice_prefix}*'
  ELSE dedupe_key GLOB $account_pattern END`;

function get_outbox_account_pattern(account_ref?: string) {
  return account_ref ? `${testnet_notice_prefix}${account_ref}:*` : null;
}

const next_outbox_message = `SELECT pending.id,
    CASE WHEN ${pin_needs_verification} THEN 'verify_pin' ELSE 'deliver' END AS mode
  FROM outbox_messages pending WHERE (${outbox_partition}) AND pending.next_attempt_at<=$now AND (pending.status='queued'
    OR (${pin_needs_verification} AND NOT EXISTS (SELECT 1 FROM outbox_messages cleanup
      WHERE cleanup.managed_send_id=pending.managed_send_id AND cleanup.operation='unpin' AND ${completed_health_unpin}))
    OR (pending.operation='unpin' AND pending.status='response_lost' AND pending.attempts<3))
  AND (pending.operation<>'unpin' OR EXISTS (${confirmed_health_pin} AND pin.managed_send_id=pending.managed_send_id))
  AND (pending.health_revision IS NULL OR pending.operation='unpin' OR (${pin_needs_verification}) OR EXISTS (
    SELECT 1 FROM health_settings h WHERE h.desired_enabled=1 AND h.revision=pending.health_revision
      AND h.target_snapshot_json=pending.target_snapshot_json))
  AND ((${pin_needs_verification}) OR NOT EXISTS (SELECT 1 FROM outbox_messages earlier
    WHERE earlier.managed_send_id=pending.managed_send_id AND earlier.id<>pending.id
    AND earlier.status IN ('sending','response_lost')))
  AND (pending.operation<>'pin' OR (${pin_needs_verification}) OR NOT EXISTS (SELECT 1 FROM outbox_messages cleanup
    WHERE cleanup.operation='unpin' AND cleanup.managed_send_id<>pending.managed_send_id
    AND json_extract(cleanup.target_snapshot_json,'$.chat_id')=json_extract(pending.target_snapshot_json,'$.chat_id')
    AND ${deliverable_cleanup}))
  AND NOT (pending.dedupe_key GLOB '${telegram_pending}*' AND EXISTS (
    SELECT 1 FROM agent_runs r WHERE r.scope_id=pending.scope_id AND r.status='running' AND r.lease_expires_at>$now))
  ORDER BY pending.operation<>'unpin', pending.next_attempt_at, pending.created_at, pending.id LIMIT 1`;

const pending_telegram_input = `e.semantic_status='pending' AND e.processing_json IS NULL`;
const general_model_pause = `e.kind IN ('user_message','user_callback')
  AND r.status='failed' AND r.error_json->>'$.kind'='model_unavailable'
  AND e.principal_json->>'$.kind'='user' AND e.payload_json->>'$.target.channel'='telegram'
  AND e.payload_json->>'$.target.topic.kind'='general'`;

// The Session driver appends the failure as the last checkpoint in the transaction that pauses the Run.
const next_failed_telegram_input = `SELECT e.id,e.scope_id,c.kind,coalesce(s.route_json,e.payload_json->'$.target') target_json
  FROM inbox_events e JOIN agent_runs r ON r.id=e.run_id AND r.scope_id=e.scope_id
  JOIN conversation_scopes c ON c.id=e.scope_id
  LEFT JOIN trading_sessions s ON s.id=c.session_id AND s.status='active'
  WHERE ${pending_telegram_input} AND e.source GLOB 'telegram:[0-9]*'
    AND ((c.kind='general' AND ${general_model_pause}) OR (c.kind='session' AND e.kind='user_message'
      AND json_extract(e.payload_json,'$.target')=s.route_json AND json_extract(s.route_json,'$.topic.kind')='topic'
      AND CASE r.status WHEN 'failed' THEN 1 WHEN 'queued' THEN e.id=(
        SELECT ${failed_session_input_ref} FROM checkpoints f WHERE f.run_id=r.id ORDER BY f.sequence DESC LIMIT 1) END))
    AND NOT EXISTS (SELECT 1 FROM outbox_messages m WHERE m.dedupe_key IN ('${telegram_failed}'||e.id,'${telegram_reply}'||e.id))
  ORDER BY r.finished_at,e.seq LIMIT 1`;

function enqueue_failed_telegram_notice_if_needed(db: DatabaseSync, now: number): boolean {
  const row = db.prepare(next_failed_telegram_input).get();
  if (!row) return false;
  const input_ref = id.parse(row.id);
  const target = telegram_target.parse(JSON.parse(z.string().parse(row.target_json)));
  enqueue_message(db, { scope_id: id.parse(row.scope_id), target, key: `${telegram_failed}${input_ref}`,
    text: row.kind === "general" ? model_pause_notice : get_failed_text_notice(db, input_ref), now });
  return true;
}

function is_general_model_pause_current(db: DatabaseSync, claim: z.infer<typeof claim_authorization>, input_ref: string) {
  const row = db.prepare(`SELECT e.principal_json->>'$.id' AS user_id FROM outbox_messages m
    JOIN inbox_events e ON e.id=? AND e.scope_id=m.scope_id
    JOIN agent_runs r ON r.id=e.run_id AND r.scope_id=e.scope_id
    WHERE m.id=? AND m.operation='send' AND e.source=?
      AND json_extract(e.payload_json,'$.target')=m.target_snapshot_json
      AND ${pending_telegram_input} AND ${general_model_pause}
      AND m.content_json->>'$.text' IN (?,?)
      AND NOT EXISTS (SELECT 1 FROM outbox_messages reply WHERE reply.dedupe_key='${telegram_reply}'||e.id)`)
    .get(input_ref, claim.id, claim.source, model_pause_notice, legacy_model_pause_notice);
  return typeof row?.user_id === "string" && claim.users.includes(row.user_id);
}

const claim_authorization = z.object({ id, owner: id, claim_generation: revision, source: id, users: z.array(id),
  personal: personal_binding.optional(),
  testnet_access: testnet_read_access.optional(), content_json: z.string().optional(),
  simulate: z.boolean().optional(), testnet: testnet_grants.optional() });
const recap_prefix = "recap:";
const topic_notice = z.object({ session_ref: z.uuid(), scope_ref: z.uuid(), system_ref: z.uuid(), version_ref: z.uuid().nullable(),
  user_id: id, content_json: z.string() });
const notice_content = z.strictObject({ text: id });

function is_topic_notice_current(db: DatabaseSync, claim: z.infer<typeof claim_authorization>, key: string): boolean {
  const origin = topic_notice.safeParse(db.prepare(`SELECT s.id session_ref,c.id scope_ref,s.system_id system_ref,
      s.default_version_id version_ref,owner.principal_json->>'id' user_id,m.content_json
    FROM outbox_messages m JOIN conversation_scopes c ON c.id=m.scope_id AND c.kind='session'
    JOIN trading_sessions s ON s.id=c.session_id AND s.status='active' AND s.route_json=m.target_snapshot_json
    JOIN trading_systems t ON t.id=s.system_id AND t.status<>'archived'
    JOIN inbox_events owner ON owner.scope_id=c.id AND owner.seq=1 AND owner.source=? AND owner.kind='user_message'
      AND owner.principal_json->>'kind'='user' AND owner.payload_json->>'target'=m.target_snapshot_json
    WHERE m.id=? AND m.operation='send' AND m.view_id IS NULL AND m.health_revision IS NULL
      AND m.target_snapshot_json->>'channel'='telegram' AND m.target_snapshot_json->>'$.topic.kind'='topic'`)
    .get(claim.source, claim.id));
  if (!origin.success || !claim.users.includes(origin.data.user_id)) return false;
  const { session_ref, scope_ref, content_json } = origin.data;
  const content = notice_content.safeParse(JSON.parse(content_json));
  if (!content.success) return false;
  const { text } = content.data;
  if (key.startsWith(position_review_prefix)) {
    return is_position_review_current(db, { session_ref, record_ref: key.slice(position_review_prefix.length), text });
  }
  const recap = read_telegram_recap_notice(db, origin.data, key.slice(recap_prefix.length));
  if (recap.state !== "recap_available" || recap.text !== text) return false;
  return !!db.prepare(`SELECT 1 FROM jobs j
    JOIN agent_steps step ON step.background_job_id=j.id AND step.kind='tool' AND step.status='succeeded'
    JOIN tool_calls call ON call.step_id=step.id AND call.tool_name='submit_background_result' AND call.status='succeeded'
      AND call.idempotency_key=j.dedupe_key AND call.claim_generation=j.claim_generation AND call.canonical_call_id IS NULL
    WHERE j.scope_id=? AND j.dedupe_key=? AND j.kind='recap' AND j.status='succeeded'
      AND call.result_json->>'message_ref'=? AND call.result_json->>'record_ref'=?`)
    .get(scope_ref, key, claim.id, recap.record_ref);
}

function has_committed_session_reply(db: DatabaseSync, message_ref: string, input_ref: string): boolean {
  return !!db.prepare(`SELECT 1 FROM inbox_events e JOIN agent_runs r ON r.id=e.run_id AND r.scope_id=e.scope_id
    JOIN agent_steps step ON step.run_id=r.id
    JOIN tool_calls t ON t.step_id=step.id AND t.id=json_extract(e.processing_json,'$.tool_call_ref')
    WHERE e.id=? AND e.semantic_status IN ('processed','needs_clarification','resolved')
      AND json_extract(e.processing_json,'$.outcome.kind')='reply'
      AND t.status='succeeded' AND t.input_id=e.id
      AND t.canonical_call_id IS NULL AND t.claim_generation<=r.claim_generation
      AND ((t.tool_name='record_input_processing' AND (json_extract(t.result_json,'$.question_message_ref')=? OR EXISTS (
        SELECT 1 FROM json_each(t.result_json,'$.message_refs') ref WHERE ref.value=?)))
        OR (t.tool_name IN ('create_proposal','replace_proposal_items','record_order_confirmation','present_session_proposal')
          AND json_extract(t.result_json,'$.message_ref')=?))`)
    .get(input_ref, message_ref, message_ref, message_ref);
}

function is_market_watch_reply_current(db: DatabaseSync, claim: z.infer<typeof claim_authorization>, input_ref: string) {
  const origin = db.prepare(`SELECT owner.principal_json->>'id' user_id
    FROM outbox_messages m JOIN conversation_scopes c ON c.id=m.scope_id AND c.kind='session'
    JOIN trading_sessions s ON s.id=c.session_id AND s.status='active' AND s.route_json=m.target_snapshot_json
    JOIN inbox_events owner ON owner.scope_id=c.id AND owner.seq=1 AND owner.source=? AND owner.kind='user_message'
      AND owner.principal_json->>'kind'='user' AND owner.payload_json->'target'=m.target_snapshot_json
    JOIN inbox_events e ON e.scope_id=c.id AND e.id=? AND e.payload_json->'target'=m.target_snapshot_json
      AND e.processing_json->>'kind'='session' AND e.processing_json->>'message_ref'=m.id
      AND e.processing_json->>'$.result.session_ref'=s.id
    WHERE m.id=? AND m.operation='send' AND m.view_id IS NULL AND m.target_snapshot_json->>'$.topic.kind'='topic'
      AND ${current_market_watch}`).get(claim.source, input_ref, claim.id);
  return typeof origin?.user_id === "string" && claim.users.includes(origin.user_id)
    && has_committed_session_reply(db, claim.id, input_ref) && is_session_reply_current(db, input_ref);
}

type TelegramReplyAccess = Pick<z.infer<typeof claim_authorization>, "id" | "source" | "users" | "content_json" | "simulate" | "testnet">;

export function is_telegram_session_reply_current(db: DatabaseSync, claim: TelegramReplyAccess, input_ref: string,
  prefix: (typeof telegram_session_prefixes)[number] = telegram_reply): boolean {
  const row = db.prepare(`SELECT e.kind input_kind,json_extract(e.principal_json,'$.id') user_id,
      json_extract(e.processing_json,'$.kind') processing_kind,
      e.semantic_status,e.run_id,e.seq,e.received_at,m.scope_id,m.target_snapshot_json,json_extract(e.payload_json,'$.reply_to') reply_to,
      CASE WHEN ?='${telegram_failed}' AND e.processing_json IS NULL
        THEN r.status='failed' OR (r.status='queued' AND ${failed_session_input}) END input_failed,
      (s.id=json_extract(e.processing_json,'$.result.session_ref')
        AND m.id=json_extract(e.processing_json,'$.message_ref')) matches_receipt,
      json_extract(e.processing_json,'$.result.state') expected_status,
      s.id session_ref,s.default_version_id,json_extract(m.content_json,'$.text') text,
      json_extract(e.processing_json,'$.result.binding_ref') binding_ref,
      json_extract(e.processing_json,'$.result.generation') generation,
      b.id,b.status,b.binding_generation
    FROM outbox_messages m JOIN conversation_scopes c ON c.id=m.scope_id
    JOIN inbox_events e ON e.id=? AND e.scope_id=c.id
    JOIN trading_sessions s ON s.id=c.session_id JOIN trading_systems t ON t.id=s.system_id
    LEFT JOIN agent_runs r ON r.id=e.run_id AND r.scope_id=e.scope_id
    LEFT JOIN account_bindings b ON b.session_id=s.id AND b.closed_at IS NULL
    WHERE m.id=? AND m.operation='send' AND e.source=? AND e.kind IN ('user_message','user_callback')
      AND json_extract(e.principal_json,'$.kind')='user' AND s.status='active' AND t.status<>'archived'
      AND json_extract(m.target_snapshot_json,'$.topic.kind')='topic' AND s.route_json=m.target_snapshot_json
      AND json_extract(e.payload_json,'$.target')=m.target_snapshot_json`).get(prefix, input_ref, claim.id, claim.source);
  if (!row || typeof row.user_id !== "string" || !claim.users.includes(row.user_id)) return false;
  if (prefix === telegram_pending) return row.input_kind === "user_message" && row.semantic_status === "pending" && row.run_id === null;
  if (prefix === telegram_failed) return row.input_kind === "user_message" && row.semantic_status === "pending"
    && row.input_failed === 1 && is_failed_text_notice_current(db, input_ref, row.text);
  if (row.processing_kind === "telegram_command") return row.input_kind === "user_message";
  if (row.matches_receipt !== 1) return false;
  if (row.processing_kind === "session") {
    if (row.input_kind !== "user_message" || !has_committed_session_reply(db, claim.id, input_ref)
      || !is_session_clarification_reply_current(db, input_ref, id.parse(row.session_ref), claim.id)) return false;
    if (!is_session_reply_current(db, input_ref)
      && !is_order_message_current(db, claim, { require_recovery: true })
      && !get_legacy_memory_clarification_reply(db, claim.id, input_ref)) return false;
    if (row.reply_to === null) return true;
    const scope_ref = id.parse(row.scope_id);
    const reply = { source: claim.source, target_json: z.string().parse(row.target_snapshot_json), remote_id: id.parse(row.reply_to) };
    return !!get_readable_topic_reminder(db, { scope_id: scope_ref, ...reply, user_id: row.user_id,
      before_seq: z.int().parse(row.seq), received_at: z.int().parse(row.received_at) })
      || !!get_delivered_topic_proposal(db, { scope_ref, ...reply });
  }
  if (row.processing_kind !== "session_command") return false;
  const recap = get_recap_command_receipt(db, input_ref);
  if (recap !== undefined) return recap?.message_ref === claim.id && recap.result.text === row.text;
  if (row.expected_status === "watches") {
    return row.text === build_watch_list(db, id.parse(row.session_ref), id.nullable().parse(row.default_version_id));
  }
  if (row.expected_status === "registered" || row.expected_status === "scheduled") {
    return !!db.prepare(`SELECT 1 FROM inbox_events e JOIN conversation_scopes c ON c.id=e.scope_id
      JOIN watches w ON w.session_id=c.session_id AND w.id=json_extract(e.processing_json,'$.result.watch_ref')
      WHERE e.id=? AND ${applicable} AND w.finished_at IS NULL AND CASE
        WHEN json_extract(e.processing_json,'$.result.requested_at_ms')=e.received_at
          THEN json_extract(w.registration_json,'$.input_ref')=e.id
        WHEN json_extract(e.processing_json,'$.result.registration')='pending'
          THEN w.status='pending' AND w.revision=json_extract(e.processing_json,'$.result.revision')
        ELSE w.status='active' AND w.revision=json_extract(e.processing_json,'$.result.revision')
          AND (w.next_due_at IS NULL OR w.next_due_at>?) END`).get(input_ref, Date.now());
  }
  if (row.expected_status === "unbound") return row.id === null;
  if (row.expected_status === "active" || row.expected_status === "closing") {
    return row.id === row.binding_ref && row.binding_generation === row.generation && row.status === row.expected_status;
  }
  return true;
}

function is_order_message_current(db: DatabaseSync, claim: TelegramReplyAccess, { require_recovery = false } = {}) {
  const row = db.prepare(`SELECT json_extract(owner.principal_json,'$.id') owner_id,e.source,e.id input_ref,
    json_extract(e.principal_json,'$.id') user_id FROM outbox_messages m
    JOIN conversation_scopes c ON c.id=m.scope_id
    JOIN trading_sessions s ON s.id=c.session_id AND s.status='active' AND s.route_json=m.target_snapshot_json
    JOIN trading_systems sys ON sys.id=s.system_id AND sys.status<>'archived'
    JOIN inbox_events owner ON owner.scope_id=c.id AND owner.seq=1 AND owner.source=?
      AND json_extract(owner.payload_json,'$.target')=m.target_snapshot_json
    LEFT JOIN proposal_views v ON v.id=m.view_id AND v.session_id=s.id AND v.sealed_at IS NOT NULL
    LEFT JOIN tool_calls t ON t.status='succeeded' AND t.canonical_call_id IS NULL
      AND t.tool_name IN ('create_proposal','replace_proposal_items','record_order_confirmation')
      AND json_extract(t.result_json,'$.message_ref')=m.id
      AND (m.dedupe_key='order-tool:'||t.id OR m.dedupe_key LIKE '%:reply:'||t.input_id)
    JOIN inbox_events e ON e.id=coalesce(json_extract(v.calculation_basis_json,'$.input_ref'),t.input_id) AND e.scope_id=c.id
    WHERE m.id=? AND m.operation='send' AND e.kind='user_message'
      AND ((e.source='http' AND json_extract(e.principal_json,'$.id')='api-operator')
        OR (e.source=? AND json_extract(e.payload_json,'$.target')=m.target_snapshot_json))
      AND ((t.id IS NOT NULL AND t.input_id=e.id) OR (e.semantic_status='processed'
        AND json_extract(e.processing_json,'$.message_ref')=m.id AND json_extract(e.processing_json,'$.result.session_ref')=s.id))
      AND (m.view_id IS NULL OR (v.id IS NOT NULL
        AND json_extract(v.display_json,'$.text')=json_extract(m.content_json,'$.text')
        AND NOT EXISTS (SELECT 1 FROM proposal_views newer WHERE newer.proposal_id=v.proposal_id
          AND newer.revision>v.revision AND newer.sealed_at IS NOT NULL)))`).get(claim.source, claim.id, claim.source);
  if (typeof row?.owner_id !== "string" || !claim.users.includes(row.owner_id)
    || (row.source !== "http" && (typeof row.user_id !== "string" || !claim.users.includes(row.user_id)))) return false;
  const input_ref = id.parse(row.input_ref);
  if (!require_recovery && is_session_reply_current(db, input_ref) && !get_input_memory_failure(db, input_ref)) return true;
  const text = get_legacy_memory_order_reply(db, claim.id, input_ref, claim);
  return text !== undefined && claim.content_json === JSON.stringify({ text });
}

const telegram_text_reply_origin = z.object({ message_id: telegram_message_id }).and(z.union([
  z.object({ dialogue_parent }),
  z.object({ reply_to: telegram_message_id }),
]));

function get_telegram_text_reply_message_id(db: DatabaseSync, message_ref: string, input_ref: string): number | undefined {
  const row = db.prepare(`SELECT e.payload_json FROM inbox_events e JOIN outbox_messages m ON m.scope_id=e.scope_id
    WHERE e.id=? AND m.id=? AND m.operation='send' AND m.view_id IS NULL AND m.health_revision IS NULL
      AND e.source LIKE 'telegram:%' AND e.kind='user_message' AND e.principal_json->>'kind'='user'
      AND m.target_snapshot_json->>'channel'='telegram' AND e.payload_json->'target'=m.target_snapshot_json
      AND e.processing_json->>'kind' IN ('general','session') AND e.processing_json->>'message_ref'=m.id
      AND e.processing_json->>'$.outcome.kind'='reply'`)
    .get(input_ref, message_ref);
  if (typeof row?.payload_json !== "string") return;
  // Ingress stores either verified reference. The reply target comes from the current input.
  const origin = telegram_text_reply_origin.safeParse(JSON.parse(row.payload_json));
  if (!origin.success) return;
  const message_id = Number(origin.data.message_id);
  return Number.isSafeInteger(message_id) ? message_id : undefined;
}

export const outbox_operations = {
  has_due_outbox_message: define_operation("read", outbox_scan, (db, { now, account_ref }) => {
    return db.prepare(next_outbox_message).get({ now, account_pattern: get_outbox_account_pattern(account_ref) }) !== undefined
      || (account_ref === undefined && db.prepare(next_failed_telegram_input).get() !== undefined);
  }),
  recover_outbox: define_operation("write", outbox_scan, (db, { now, account_ref }) => {
    db.prepare(`UPDATE outbox_messages SET status='response_lost', lease_owner=NULL, lease_expires_at=NULL,
      delivery_result_json='{"kind":"response_lost"}',
      next_attempt_at=CASE WHEN operation='pin' THEN max(next_attempt_at,$pin_retry) ELSE next_attempt_at END
      WHERE status='sending' AND (${outbox_partition})`).run({ pin_retry: now + 1000,
      account_pattern: get_outbox_account_pattern(account_ref) });
    if (account_ref === undefined) {
      refresh_health_outbox(db, now);
      reopen_legacy_pin_conflict(db, now);
    }
    return null;
  }),
  claim_outbox_message: define_operation("write", outbox_claim_args, (db, { owner, now, account_ref, ...order_mode }) => {
    const due = db.prepare(next_outbox_message);
    const scan = { now, account_pattern: get_outbox_account_pattern(account_ref) };
    let next = due.get(scan);
    if (!next && account_ref === undefined && enqueue_failed_telegram_notice_if_needed(db, now)) next = due.get(scan);
    if (!next) return null;
    const candidate = outbox_candidate.parse(next);
    const row = db.prepare(`UPDATE outbox_messages SET status='sending', attempts=attempts+1, claim_generation=claim_generation+1,
      lease_owner=?, lease_expires_at=? WHERE id=?
      RETURNING id, claim_generation, attempts, operation, scope_id, view_id, target_snapshot_json, content_json, remote_message_id, dedupe_key`)
      .get(owner, now + 60_000, candidate.id);
    const claim = claim_row.parse({ ...row, mode: candidate.mode });
    const key = z.string().parse(row?.dedupe_key);
    // Use fixed text even if the target or model context temporarily changes between claim and dispatch.
    const text = key.startsWith(telegram_reply)
      && get_legacy_memory_clarification_reply(db, claim.id, key.slice(telegram_reply.length), { require_current: false });
    const input_ref = /^(?:telegram|http):reply:(.+)$/u.exec(key)?.[1];
    const reply = text || (input_ref && get_legacy_memory_order_reply(db, claim.id, input_ref, order_mode));
    const reply_to_message_id = input_ref && key.startsWith(telegram_reply)
      ? get_telegram_decision_origin(db, input_ref)?.message_id ?? get_telegram_text_reply_message_id(db, claim.id, input_ref)
      : undefined;
    return { ...claim, ...(reply && { content_json: JSON.stringify({ text: reply }), replacement_text: reply }),
      ...(reply_to_message_id !== undefined && { reply_to_message_id }) };
  }),
  is_outbox_claim_current: define_operation("read", claim_authorization, (db, claim) => {
    const message = db.prepare(`SELECT m.dedupe_key,c.kind scope_kind,m.target_snapshot_json->>'$.chat_id' chat_id,
      json_type(m.content_json,'$.order_labels')='array' order_view FROM outbox_messages m
      JOIN conversation_scopes c ON c.id=m.scope_id WHERE m.id=? AND m.status='sending' AND m.lease_owner=?
      AND m.claim_generation=? AND (m.health_revision IS NULL OR m.operation='unpin' OR EXISTS (
        SELECT 1 FROM health_settings h WHERE h.desired_enabled=1 AND h.revision=m.health_revision
          AND h.target_snapshot_json=m.target_snapshot_json))
      AND m.delivery_result_json IS NOT ?
      AND NOT (c.kind='session' AND (${ordinary_reminder_message}) AND ${effective_ordinary_reminders}=0)`)
      .get(claim.id, claim.owner, claim.claim_generation, muted_reminder_receipt);
    if (!message) return false;
    const settings = get_telegram_permission(db);
    if (settings) {
      if (!settings.enabled || claim.source !== `telegram:${settings.bot_id}`
          || typeof message.chat_id !== "string" || !settings.chats.includes(message.chat_id)) return false;
      claim.users = claim.users.filter(user => settings.users.includes(user));
      if (message.scope_kind === "session" && !db.prepare(`SELECT 1 FROM outbox_messages m
        JOIN conversation_scopes c ON c.id=m.scope_id JOIN trading_sessions s ON s.id=c.session_id
        WHERE m.id=? AND s.status='active' AND s.route_json=m.target_snapshot_json`).get(claim.id)) return false;
    }
    const key = z.string().parse(message.dedupe_key);
    if (key.startsWith(testnet_notice_prefix)) return is_testnet_notice_current(db, claim);
    if (claim.testnet_access) return false;
    if (key.startsWith(position_review_prefix) || key.startsWith(recap_prefix)) return is_topic_notice_current(db, claim, key);
    if (key.startsWith(telegram_reply)) {
      // A retry can outlive the Desktop pairing even while Telegram itself remains enabled.
      const call = db.prepare(`SELECT e.principal_json->>'id' sender,m.request_json FROM inbox_events e
        JOIN tool_calls t ON t.id=e.processing_json->>'tool_call_ref' AND t.input_id=e.id
        JOIN model_calls m ON m.id=t.model_call_id WHERE e.id=?`).get(key.slice(telegram_reply.length));
      if (typeof call?.request_json === "string" && (!claim.personal || claim.personal.source !== claim.source
        || claim.personal.chat_id !== message.chat_id || claim.personal.user_id !== call.sender)) {
        if (message.scope_kind === "session") {
          if (get_saved_paired_history(call.request_json) !== undefined) return false;
        } else {
          const input = get_active_envelope(call.request_json);
          if (input && typeof input === "object" && "personal_history" in input) return false;
        }
      }
    }
    if (message.scope_kind !== "session") {
      if (key.startsWith(telegram_failed)) return is_general_model_pause_current(db, claim, key.slice(telegram_failed.length));
      if (!key.startsWith(telegram_reply)) return true;
      const origin = db.prepare(`SELECT e.principal_json->>'$.id' user_id FROM outbox_messages m
        JOIN inbox_events e ON e.scope_id=m.scope_id AND e.id=? AND e.source=?
        WHERE m.id=? AND m.operation='send' AND e.principal_json->>'$.kind'='user'
          AND e.payload_json->'$.target'=m.target_snapshot_json AND e.semantic_status='processed'
          AND (e.processing_json->>'$.message_ref'=m.id OR e.processing_json->>'$.kind'='telegram_command')`)
        .get(key.slice(telegram_reply.length), claim.source, claim.id);
      return typeof origin?.user_id === "string" && claim.users.includes(origin.user_id);
    }
    if (message.order_view === 1 || key.startsWith("order-tool:")) return is_order_message_current(db, claim);
    if (key.startsWith(market_watch_reply)) return is_market_watch_reply_current(db, claim, key.slice(market_watch_reply.length));
    if (key.startsWith("follow:")) {
      const origin = db.prepare(`SELECT json_extract(owner.principal_json,'$.id') user_id
        FROM outbox_messages m JOIN conversation_scopes c ON c.id=m.scope_id
        JOIN trading_sessions s ON s.id=c.session_id AND s.status='active' AND s.route_json=m.target_snapshot_json
        JOIN trading_systems t ON t.id=s.system_id AND t.status='active'
        JOIN inbox_events owner ON owner.scope_id=c.id AND owner.seq=1 AND owner.source=?
        JOIN inbox_events e ON e.scope_id=c.id AND e.source='core:follow' AND e.id=?
        WHERE m.id=? AND json_extract(owner.payload_json,'$.target')=m.target_snapshot_json
          AND (${current_follow_up})`)
        .get(claim.source, key.slice("follow:".length), claim.id, Date.now());
      return typeof origin?.user_id === "string" && claim.users.includes(origin.user_id);
    }
    const prefix = telegram_session_prefixes.find(prefix => key.startsWith(prefix));
    return prefix === undefined || is_telegram_session_reply_current(db, claim, key.slice(prefix.length), prefix);
  }),
  record_outbox_outcome: define_operation("write", z.object({ id, owner: id, claim_generation: revision, now: instant,
    outcome: z.union([receipt_outcome, z.object({ kind: z.literal(["cancelled", "deferred"]) })]) }), (db, args) => {
    const { now } = args;
    const outcome = args.outcome.kind === "pin_conflict"
      ? resolve_pin_conflict(db, args.id, args.outcome.bot_message_id, now) : args.outcome;
    let status = outcome.kind === "deferred" ? "queued"
      : outcome.kind === "rejected" ? (outcome.retry_at === null ? "dead_letter" : "queued")
      : outcome.kind === "pin_unverified" ? "response_lost"
      : outcome.kind === "observed_pinned" || outcome.kind === "observed_unpinned" ? "sent" : outcome.kind;
    let receipt = JSON.stringify(outcome);
    if ((status === "queued" || status === "cancelled") && db.prepare(`SELECT 1 FROM outbox_messages
      WHERE id=? AND delivery_result_json=?`).get(args.id, muted_reminder_receipt)) {
      status = "cancelled";
      receipt = muted_reminder_receipt;
    }
    const retry_at = "retry_at" in outcome ? outcome.retry_at : null;
    const terminal = status === "sent" || status === "dead_letter" || status === "cancelled";
    const write = db.prepare(`UPDATE outbox_messages SET status=?,delivery_result_json=?,result_remote_message_id=?,
      lease_owner=NULL,lease_expires_at=NULL,finished_at=CASE WHEN ? THEN max(created_at,?) END,
      next_attempt_at=CASE WHEN operation IN ('pin','unpin') AND ? THEN ? ELSE coalesce(?,next_attempt_at) END,
      attempts=attempts-? WHERE id=? AND status='sending' AND lease_owner=? AND claim_generation=?`).run(
      status, receipt, outcome.kind === "sent" ? outcome.remote_id : null,
      Number(terminal), now, Number(outcome.kind === "response_lost"), now + 1000, retry_at,
      Number(outcome.kind === "deferred"), args.id, args.owner, args.claim_generation,
    );
    if (write.changes !== 1) throw new Error("outbox claim no longer current");
    if (status === "sent") reconcile_health_receipt(db, args.id, now);
    if (status === "queued") refresh_health_outbox(db, now);
    return null;
  }),
};

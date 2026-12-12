import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { TelegramTarget } from "../contracts/protocols.js";
import { define_operation } from "../store/db-operation.js";

export const outbox_operation = z.enum(["send", "pin", "edit", "unpin"]);
export const outbox_status = z.enum(["queued", "sending", "response_lost", "sent", "dead_letter", "cancelled"]);
export const health_text = "Hrafn core health. For current status, send /health or query the authenticated API.";

const id = z.string().min(1);
const instant = z.int().nonnegative();
const revision = z.int().positive();
const claim_row = z.object({ id, claim_generation: revision, attempts: revision, operation: outbox_operation,
  target_snapshot_json: z.string(), content_json: z.string(), remote_message_id: z.string().nullable(),
  verify_unpin: z.literal([0, 1]) });
export type OutboxClaim = z.infer<typeof claim_row>;
const health_row = z.object({ scope_id: id, revision, desired_enabled: z.literal([0, 1]),
  target_snapshot_json: z.string(), managed_send_id: id.nullable() });
export type HealthSettingRow = z.infer<typeof health_row>;
const managed_send_row = z.object({ id, scope_id: id, target_snapshot_json: z.string(), result_remote_message_id: id });
const receipt_outcome = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("sent"), remote_id: z.string().nullable(), observed_unpinned: z.literal(true).optional() }),
  z.object({ kind: z.literal("response_lost") }),
  z.object({ kind: z.literal("rejected"), retry_at: instant.nullable(),
    reason: z.enum(["remote_rejected", "pin_conflict", "invalid_delivery", "target_not_allowed", "pin_state_unavailable", "unpin_state_unverified"]) }),
]);
export type OutboxOutcome = z.infer<typeof receipt_outcome>;

export function get_health_setting(db: DatabaseSync): HealthSettingRow | null {
  const row = db.prepare(`SELECT scope_id, revision, desired_enabled, target_snapshot_json, managed_send_id
    FROM health_settings WHERE id=1`).get();
  return row ? health_row.parse(row) : null;
}

export function enqueue_message(db: DatabaseSync, args: {
  scope_id: string; key: string; target: TelegramTarget; text: string; now: number; health_revision?: number;
}): void {
  db.prepare(`INSERT INTO outbox_messages (id,scope_id,dedupe_key,target_snapshot_json,content_json,
    schema_version,status,next_attempt_at,created_at,health_revision)
    VALUES (?,?,?,?,?,1,'queued',?,?,?) ON CONFLICT(dedupe_key) DO NOTHING`).run(
    randomUUID(), args.scope_id, args.key, JSON.stringify(args.target), JSON.stringify({ text: args.text }),
    args.now, args.now, args.health_revision ?? null,
  );
}

function enqueue_health_operation(db: DatabaseSync, send_id: string, operation: "pin" | "unpin", revision: number, now: number): void {
  const send = managed_send_row.parse(db.prepare(`SELECT id,scope_id,target_snapshot_json,result_remote_message_id
    FROM outbox_messages WHERE id=? AND operation='send' AND status='sent' AND health_revision IS NOT NULL`).get(send_id));
  if (operation === "unpin" && db.prepare(`SELECT 1 FROM outbox_messages WHERE managed_send_id=? AND operation='unpin'
      AND status IN ('queued','sending','response_lost','sent')`).get(send_id)) return;
  db.prepare(`INSERT INTO outbox_messages (id,scope_id,dedupe_key,target_snapshot_json,content_json,
    schema_version,status,next_attempt_at,created_at,operation,health_revision,managed_send_id,remote_message_id)
    VALUES (?,?,?,?, '{}',1,'queued',?,?,?,?,?,?) ON CONFLICT(dedupe_key) DO NOTHING`).run(
    randomUUID(), send.scope_id, `health:${operation}:${revision}:${send.id}`, send.target_snapshot_json, now, now,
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
  const stale = db.prepare(`SELECT id FROM outbox_messages WHERE health_revision IS NOT NULL AND operation='send'
    AND status='sent' AND (health_revision<>? OR ?=0 OR target_snapshot_json<>?)
    AND NOT EXISTS(SELECT 1 FROM outbox_messages cleanup WHERE cleanup.managed_send_id=outbox_messages.id
      AND cleanup.operation='unpin' AND (cleanup.status IN ('queued','sending','response_lost','sent')
        OR cleanup.health_revision=?))`).all(setting.revision, setting.desired_enabled, setting.target_snapshot_json, setting.revision);
  for (const send of stale) enqueue_health_operation(db, id.parse(send.id), "unpin", setting.revision, now);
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

const cleanup_pending = `(cleanup.status IN ('queued','sending')
  OR (cleanup.status='response_lost' AND cleanup.attempts<3))`;

const next_outbox_message = `SELECT pending.id FROM outbox_messages pending
  WHERE pending.next_attempt_at<=? AND (pending.status='queued'
    OR (pending.operation='unpin' AND pending.status='response_lost' AND pending.attempts<3))
  AND (pending.health_revision IS NULL OR pending.operation='unpin' OR EXISTS (
    SELECT 1 FROM health_settings h WHERE h.desired_enabled=1 AND h.revision=pending.health_revision
      AND h.target_snapshot_json=pending.target_snapshot_json))
  AND NOT EXISTS (SELECT 1 FROM outbox_messages earlier WHERE earlier.managed_send_id=pending.managed_send_id
    AND earlier.id<>pending.id AND earlier.status IN ('sending','response_lost')
    AND NOT (pending.operation='unpin' AND earlier.operation='pin' AND earlier.status='response_lost'))
  AND (pending.operation<>'pin' OR NOT EXISTS (SELECT 1 FROM outbox_messages cleanup
    WHERE cleanup.operation='unpin' AND cleanup.managed_send_id<>pending.managed_send_id
    AND json_extract(cleanup.target_snapshot_json,'$.chat_id')=json_extract(pending.target_snapshot_json,'$.chat_id')
    AND ${cleanup_pending}))
  ORDER BY pending.operation<>'unpin', pending.next_attempt_at, pending.created_at, pending.id LIMIT 1`;

export const outbox_operations = {
  has_due_outbox_message: define_operation("read", instant, (db, now) =>
    db.prepare(next_outbox_message).get(now) !== undefined),
  recover_outbox: define_operation("write", instant, (db, now) => {
    db.prepare(`UPDATE outbox_messages SET status='response_lost', lease_owner=NULL, lease_expires_at=NULL,
      delivery_result_json='{"kind":"response_lost"}' WHERE status='sending'`).run();
    refresh_health_outbox(db, now);
    return null;
  }),
  claim_outbox_message: define_operation("write", z.object({ owner: id, now: instant }), (db, { owner, now }) => {
    const row = db.prepare(`UPDATE outbox_messages SET status='sending', attempts=attempts+1, claim_generation=claim_generation+1,
      lease_owner=?, lease_expires_at=? WHERE id=(${next_outbox_message})
      RETURNING id, claim_generation, attempts, operation, target_snapshot_json, content_json, remote_message_id,
      (operation='unpin' AND (attempts>1 OR EXISTS (SELECT 1 FROM outbox_messages earlier
        WHERE earlier.managed_send_id=outbox_messages.managed_send_id AND earlier.operation='pin'
        AND earlier.status='response_lost'))) AS verify_unpin`).get(owner, now + 60_000, now);
    return row ? claim_row.parse(row) : null;
  }),
  is_outbox_claim_current: define_operation("read", z.object({ id, owner: id, claim_generation: revision }), (db, claim) =>
    db.prepare(`SELECT 1 FROM outbox_messages m WHERE m.id=? AND m.status='sending' AND m.lease_owner=?
      AND m.claim_generation=? AND (m.health_revision IS NULL OR m.operation='unpin' OR EXISTS (
        SELECT 1 FROM health_settings h WHERE h.desired_enabled=1 AND h.revision=m.health_revision
          AND h.target_snapshot_json=m.target_snapshot_json))`).get(claim.id, claim.owner, claim.claim_generation) !== undefined),
  record_outbox_outcome: define_operation("write", z.object({ id, owner: id, claim_generation: revision, now: instant,
    outcome: z.union([receipt_outcome, z.object({ kind: z.literal(["cancelled", "deferred"]) })]) }), (db, args) => {
    const { outcome, now } = args;
    const status = outcome.kind === "deferred" ? "queued"
      : outcome.kind === "rejected" ? (outcome.retry_at === null ? "dead_letter" : "queued") : outcome.kind;
    const terminal = status === "sent" || status === "dead_letter" || status === "cancelled";
    const write = db.prepare(`UPDATE outbox_messages SET status=?,delivery_result_json=?,result_remote_message_id=?,
      lease_owner=NULL,lease_expires_at=NULL,finished_at=CASE WHEN ? THEN max(created_at,?) END,
      next_attempt_at=CASE WHEN operation='unpin' AND ?='response_lost' THEN ? ELSE coalesce(?,next_attempt_at) END,
      attempts=attempts-? WHERE id=? AND status='sending' AND lease_owner=? AND claim_generation=?`).run(
      status, JSON.stringify(outcome), outcome.kind === "sent" ? outcome.remote_id : null,
      Number(terminal), now, status, now + 1000, outcome.kind === "rejected" ? outcome.retry_at : null,
      Number(outcome.kind === "deferred"), args.id, args.owner, args.claim_generation,
    );
    if (write.changes !== 1) throw new Error("outbox claim no longer current");
    if (status === "sent") reconcile_health_receipt(db, args.id, now);
    if (status === "queued") refresh_health_outbox(db, now);
    return null;
  }),
};

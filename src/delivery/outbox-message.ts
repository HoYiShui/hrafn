import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { muted_reminder_receipt } from "./ordinary-reminders.js";

const initial_delivery = {
  http: { status: "sent", receipt: '{"kind":"api_available"}' },
  telegram: { status: "queued", receipt: null },
  muted: { status: "cancelled", receipt: muted_reminder_receipt },
} as const;

type OutboxMessage = {
  id?: string; scope_id: string; view_id?: string | undefined; key: string;
  target_json: string; content_json: string; delivery: keyof typeof initial_delivery;
  now: number; next_attempt_at?: number;
};

export function insert_outbox_message(db: DatabaseSync, message: OutboxMessage): string;
export function insert_outbox_message(db: DatabaseSync, message: OutboxMessage, conflict: "ignore_dedupe"): void;
export function insert_outbox_message(db: DatabaseSync, message: OutboxMessage, conflict?: "ignore_dedupe"): string | void {
  const { id = randomUUID(), scope_id, view_id = null, key, target_json, content_json, delivery, now, next_attempt_at = now } = message;
  const { status, receipt } = initial_delivery[delivery];
  db.prepare(`INSERT INTO outbox_messages (id,scope_id,view_id,dedupe_key,target_snapshot_json,content_json,
    schema_version,status,next_attempt_at,created_at,finished_at,delivery_result_json) VALUES (?,?,?,?,?,?,1,?,?,?,?,?)
    ${conflict === "ignore_dedupe" ? "ON CONFLICT(dedupe_key) DO NOTHING" : ""}`)
    .run(id, scope_id, view_id, key, target_json, content_json, status, next_attempt_at, now, status === "queued" ? null : now, receipt);
  if (!conflict) return id;
}

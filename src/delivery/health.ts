import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { telegram_target } from "../adapters/telegram/protocol.js";
import { api_principal, request_id } from "../adapters/http/protocol.js";
import { ingress_operations } from "../runtime/ingress.js";
import { define_operation } from "../store/db-operation.js";
import { insert_outbox_message } from "./outbox-message.js";
import { completed_health_unpin, enqueue_health_send, get_health_setting, outbox_operation, outbox_status, refresh_health_outbox } from "./outbox-store.js";

const instant = z.int().nonnegative();
const id = z.string().min(1);
const general_row = z.object({ id });
export const health_choice = z.strictObject({ expected_revision: instant, enabled: z.boolean(), target: telegram_target.optional() });
const setting_result = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("applied"), revision: z.int().positive(), enabled: z.boolean() }),
  z.object({ kind: z.literal("revision_conflict") }),
]);
const processed_health = z.object({ kind: z.literal("health_setting"), result: setting_result });
const delivery_row = z.object({ id, revision: z.int().positive(), operation: outbox_operation, status: outbox_status,
  managed_send_id: id.nullable(), remote_message_id: id.nullable(), reason: z.string().nullable() });
export const health_pin_status = z.object({ enabled: z.boolean(), revision: z.int().positive(),
  pending: z.array(delivery_row), actual: z.array(z.object({ send_ref: id,
    state: z.enum(["sent", "pinned", "unpinned", "unknown"]), revision: z.int().positive() })),
  failures: z.array(delivery_row),
});

function get_general_scope_id(db: DatabaseSync): string {
  return general_row.parse(db.prepare("SELECT id FROM conversation_scopes WHERE kind='general'").get()).id;
}

function record_deterministic_input(db: DatabaseSync, event_ref: string, now: number, processing: object): void {
  const row = db.prepare(`UPDATE inbox_events SET semantic_status='processed',processed_at=max(received_at,?),processing_json=?
    WHERE id=? AND semantic_status='pending' AND run_id IS NULL`).run(now, JSON.stringify(processing), event_ref);
  if (row.changes !== 1) throw new Error("deterministic command requires an unclaimed pending Inbox event");
}

function ensure_health_setting(db: DatabaseSync, target: z.infer<typeof telegram_target>, enabled: boolean, now: number): void {
  const scope_id = get_general_scope_id(db);
  const result = db.prepare(`INSERT INTO health_settings (id,scope_id,revision,desired_enabled,target_snapshot_json,updated_at)
    VALUES (1,?,1,?,?,?) ON CONFLICT(id) DO NOTHING`).run(scope_id, Number(enabled), JSON.stringify(target), now);
  if (result.changes === 1 && enabled) enqueue_health_send(db, scope_id, target, 1, now);
}

function get_delivery_status(db: DatabaseSync) {
  const counts = z.array(z.object({ status: outbox_status, count: instant })).parse(
    db.prepare("SELECT status, count(*) AS count FROM outbox_messages GROUP BY status ORDER BY status").all());
  const setting = get_health_setting(db);
  if (!setting) return { outbox: counts, pin: null };
  const columns = `id, health_revision AS revision, operation, status, managed_send_id,
    coalesce(remote_message_id,result_remote_message_id) AS remote_message_id,
    json_extract(delivery_result_json,'$.reason') AS reason`;
  const pending = z.array(delivery_row).parse(db.prepare(`SELECT ${columns} FROM outbox_messages
    WHERE health_revision IS NOT NULL AND status IN ('queued','sending','response_lost')
    AND NOT (operation='pin' AND status='response_lost' AND EXISTS (SELECT 1 FROM outbox_messages cleanup
      WHERE cleanup.managed_send_id=outbox_messages.managed_send_id AND cleanup.operation='unpin' AND ${completed_health_unpin}))
    ORDER BY created_at,id`).all());
  const failures = z.array(delivery_row).parse(db.prepare(`SELECT ${columns} FROM outbox_messages
    WHERE health_revision IS NOT NULL AND status='dead_letter' ORDER BY finished_at DESC,id LIMIT 20`).all());
  const actual = z.array(health_pin_status.shape.actual.element).parse(db.prepare(`SELECT s.id AS send_ref, s.health_revision AS revision,
    CASE WHEN EXISTS (SELECT 1 FROM outbox_messages cleanup WHERE cleanup.managed_send_id=s.id
      AND cleanup.operation='unpin' AND ${completed_health_unpin}) THEN 'unpinned'
    WHEN EXISTS (SELECT 1 FROM outbox_messages m WHERE m.managed_send_id=s.id
      AND m.operation IN ('pin','unpin','edit') AND m.status IN ('sending','response_lost')) THEN 'unknown'
    WHEN EXISTS (SELECT 1 FROM outbox_messages m WHERE m.managed_send_id=s.id AND m.operation='pin' AND m.status='sent') THEN 'pinned'
    ELSE 'sent' END AS state FROM outbox_messages s WHERE s.operation='send' AND s.health_revision IS NOT NULL AND s.status='sent'
    ORDER BY s.health_revision,s.id`).all());
  return { outbox: counts, pin: { enabled: setting.desired_enabled === 1, revision: setting.revision, actual, pending, failures } };
}

export const health_operations = {
  initialize_health_setting: define_operation("write", z.object({ target: telegram_target, enabled: z.boolean(), now: instant }),
    (db, { target, enabled, now }) => {
      ensure_health_setting(db, target, enabled, now);
      return null;
    }),
  get_delivery_status: define_operation("read", z.undefined(), get_delivery_status),
  update_health_setting: define_operation("write", z.object({ input: health_choice, request_id,
    allowed_chats: z.array(id), now: instant }), (db, { input, request_id, allowed_chats, now }) => {
    const previous = get_health_setting(db);
    const target = input.target ?? (previous && telegram_target.parse(JSON.parse(previous.target_snapshot_json)));
    if (!target || !allowed_chats.includes(target.chat_id)) return { kind: "target_not_allowed" as const };
    const scope_ref = get_general_scope_id(db);
    const receipt = ingress_operations.record_inbound_event.run(db, {
      authorization: { scope_ref, source: "http", principal: api_principal },
      event: { source_event_id: request_id, kind: "user_message", payload_json: JSON.stringify({ kind: "update_health_setting", ...input }) },
      received_at: now,
    });
    if (receipt.kind !== "accepted") return { kind: "idempotency_conflict" as const };
    const processed = db.prepare("SELECT processing_json FROM inbox_events WHERE id=?").get(receipt.event_ref)?.processing_json;
    if (typeof processed === "string") {
      const replay = processed_health.parse(JSON.parse(processed)).result;
      return { ...receipt, ...replay, scope_ref };
    }
    let result: z.infer<typeof setting_result>;
    if ((previous?.revision ?? 0) !== input.expected_revision) {
      result = { kind: "revision_conflict" };
    } else {
      if (!previous) ensure_health_setting(db, target, false, now);
      const revision = (previous?.revision ?? 1) + 1;
      const update = db.prepare(`UPDATE health_settings SET revision=?,desired_enabled=?,target_snapshot_json=?,
        choice_input_id=?,managed_send_id=NULL,updated_at=? WHERE id=1 AND revision=?`)
        .run(revision, Number(input.enabled), JSON.stringify(target), receipt.event_ref, now, revision - 1);
      if (update.changes !== 1) throw new Error("health setting revision changed");
      refresh_health_outbox(db, now);
      if (input.enabled) enqueue_health_send(db, scope_ref, target, revision, now);
      result = { kind: "applied", revision, enabled: input.enabled };
    }
    record_deterministic_input(db, receipt.event_ref, now, { kind: "health_setting", result });
    return { ...receipt, ...result, scope_ref };
  }),
  record_telegram_command: define_operation("write", z.object({ request: ingress_operations.record_inbound_event.input,
    target: telegram_target, command: z.enum(["receipt", "health"]) }), (db, { request, target, command }) => {
    const receipt = ingress_operations.record_inbound_event.run(db, request);
    if (receipt.kind !== "accepted") return receipt;
    const event = db.prepare("SELECT semantic_status, run_id FROM inbox_events WHERE id=?").get(receipt.event_ref);
    if (event?.semantic_status !== "pending" || event.run_id !== null) return receipt;
    const now = request.received_at;
    const pin = command === "health" ? get_delivery_status(db).pin : null;
    const text = command === "receipt" ? `Received. Request ID: ${target.chat_id}:${request.event.source_event_id}`
      : `Hrafn core ready. Health pin: ${pin ? `revision ${pin.revision}, desired ${pin.enabled ? "on" : "off"}, ${pin.pending.length} pending, ${pin.failures.length} failed` : "unconfigured"}.`;
    insert_outbox_message(db, { scope_id: request.authorization.scope_ref, key: `telegram:reply:${receipt.event_ref}`,
      target_json: JSON.stringify(target), content_json: JSON.stringify({ text }), delivery: "telegram", now }, "ignore_dedupe");
    record_deterministic_input(db, receipt.event_ref, now, { kind: "telegram_command", command });
    return receipt;
  }),
};

import { z } from "zod";

export const max_api_response_bytes = 1024 * 1024;
export const session_history_limit = z.string().regex(/^[1-9][0-9]{0,2}$/).transform(Number).pipe(z.int().max(100));
export const session_history_cursor = z.string().max(512).regex(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/);
export const cursor_signature_bytes = 44;

export const history_collections = ["versions", "bindings", "events", "watches", "records", "links", "follow_up",
  "execution_notifications"] as const;
const collection = z.enum(history_collections);
const history_key = z.int().nonnegative();
export const history_cursor_payload = z.strictObject({
  version: z.literal(1),
  session_ref: z.uuid(),
  through: z.strictObject({
    versions: history_key, bindings: history_key, events: history_key, watches: history_key,
    records: history_key, links: history_key, follow_up: history_key, execution_notifications: history_key.optional(),
  }),
  collection,
  after: history_key.positive(),
}).refine(cursor => cursor.after <= (cursor.through[cursor.collection] ?? 0));

export const history_page_request = z.strictObject({
  session_ref: z.uuid(),
  limit: z.int().min(1).max(100),
  cursor: history_cursor_payload.optional(),
}).refine(request => !request.cursor || request.cursor.session_ref === request.session_ref);
export type HistoryPageRequest = z.infer<typeof history_page_request>;

const notice_quantity = z.string().regex(/^\d{1,80}(?:\.\d{1,80})?$/);
export const execution_notification = z.object({
  message_ref: z.uuid(), item_ref: z.uuid(), attempt_ref: z.uuid().nullable(), created_at_ms: history_key,
  kind: z.enum(["waiting", "blocked", "accepted", "rejected", "manual_review", "order_update", "protection_failed"]),
  acceptance: z.enum(["not_submitted", "unknown", "accepted", "not_accepted"]),
  order_status: z.enum(["open", "partially_filled", "filled", "cancelled"]).nullable(),
  filled_quantity: notice_quantity.nullable(), remaining_quantity: notice_quantity.nullable(),
  protection: z.enum(["not_requested", "failed"]).nullable(), text: z.string(),
});
export const execution_notifications = z.array(execution_notification).optional();

const rows = z.array(z.record(z.string(), z.unknown()));
export const session_history_page = z.object({
  schema_version: z.literal(1), kind: z.literal("session_history_page"),
  session_ref: z.uuid(), system_ref: z.uuid(), version_ref: z.uuid().nullable(), name: z.string(),
  versions: rows, bindings: rows, events: rows, watches: rows,
  context: z.object({ records: rows, links: rows }), follow_up: rows, execution_notifications,
  next_cursor: session_history_cursor.nullable(),
});

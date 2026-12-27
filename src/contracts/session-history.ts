import { personal_binding } from "./personal.js";
import { z } from "zod";
import { decimal, source_version } from "./facts.js";

export const max_api_response_bytes = 1024 * 1024;
export const session_history_limit = z.string().regex(/^[1-9][0-9]{0,2}$/).transform(Number).pipe(z.int().max(100));
export const session_history_cursor = z.string().max(768).regex(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/);
export const cursor_signature_bytes = 44;

export const history_collections = ["versions", "bindings", "events", "watches", "records", "links", "follow_up",
  "execution_notifications", "episodes", "episode_records", "orders", "fills"] as const;
const collection = z.enum(history_collections);
const history_key = z.int().nonnegative();
export const history_cursor_payload = z.strictObject({
  version: z.literal(1),
  session_ref: z.uuid(),
  through: z.strictObject({
    versions: history_key, bindings: history_key, events: history_key, watches: history_key,
    records: history_key, links: history_key, follow_up: history_key, execution_notifications: history_key.optional(),
    episodes: history_key.optional(), episode_records: history_key.optional(), orders: history_key.optional(), fills: history_key.optional(),
  }),
  follow_up_outbox_through: history_key.optional(),
  collection,
  after: history_key.positive(),
}).refine(cursor => cursor.after <= (cursor.through[cursor.collection] ?? 0));

export const history_page_request = z.strictObject({
  session_ref: z.uuid(),
  limit: z.int().min(1).max(100),
  desktop: z.literal(true).optional(),
  personal: personal_binding.optional(),
  cursor: history_cursor_payload.optional(),
}).refine(request => !request.cursor || request.cursor.session_ref === request.session_ref);
export type HistoryPageRequest = z.infer<typeof history_page_request>;

const notice_quantity = z.string().regex(/^\d{1,80}(?:\.\d{1,80})?$/);
export const execution_notification = z.object({
  message_ref: z.uuid(), item_ref: z.uuid(), attempt_ref: z.uuid().nullable(), created_at_ms: history_key,
  kind: z.enum(["waiting", "blocked", "accepted", "rejected", "manual_review", "order_update", "protection_failed",
    "fill", "account_anomaly"]),
  network: z.enum(["MAINNET", "TESTNET"]).optional(),
  delivery: z.enum(["available", "queued", "sending", "response_lost", "sent", "dead_letter", "cancelled"]).optional(),
  acceptance: z.enum(["not_submitted", "unknown", "accepted", "not_accepted"]),
  order_status: z.enum(["open", "partially_filled", "filled", "cancelled"]).nullable(),
  filled_quantity: notice_quantity.nullable(), remaining_quantity: notice_quantity.nullable(),
  protection: z.enum(["not_requested", "failed"]).nullable(), text: z.string(),
});
export const execution_notifications = z.array(execution_notification).optional();

export const episode_evidence_source = z.enum(["episode:participation", "episode:closure"]);
export const max_episode_participation_refs = 32;
const episode_evidence = z.object({ episode_ref: z.uuid(), pinned_version_ref: z.uuid(),
  sources: z.array(source_version).min(1).max(4) });
export const history_episode_participation = episode_evidence.extend({
  kind: z.literal("participation"), basis: source_version, executed_at_ms: history_key,
  order_ref: z.uuid(), order_revision: history_key.positive(), fill_ref: z.uuid(), fill_revision: history_key.positive(),
});
export const history_episode_closure = episode_evidence.extend({
  kind: z.literal("closure"), finished_at_ms: history_key,
  participation: z.array(source_version).min(1).max(max_episode_participation_refs), partial: z.literal(true).optional(),
});

export const history_episode = z.object({
  episode_ref: z.uuid(), pinned_version_ref: z.uuid(), status: z.enum(["ongoing", "ended"]), started_at_ms: history_key,
  finished_at_ms: history_key.nullable(), attribution_record_ref: z.string().nullable(), closure_record_ref: z.string().nullable(),
});
const attribution = {
  revision: history_key.positive(), account_ref: z.union([z.uuid(), z.enum(["demo-open", "demo-empty"])]),
  episode_ref: z.uuid().nullable(), attribution_source: z.enum(["submission", "user", "exchange", "unresolved"]),
  source: source_version.nullable(), observed_at_ms: history_key.nullable(), attribution: source_version.optional(),
};
export const history_order = z.object({
  ...attribution, order_ref: z.uuid(), status: z.enum(["unknown", "open", "partially_filled", "filled", "cancelled", "rejected", "expired"]),
  quantity: notice_quantity.nullable(), filled_quantity: notice_quantity.nullable(), recorded_at_ms: history_key,
  occurred_at_ms: history_key.nullable().optional(),
});
export const history_fill = z.object({
  ...attribution, fill_ref: z.uuid(), order_ref: z.uuid().nullable(), price: notice_quantity, quantity: notice_quantity,
  executed_at_ms: history_key, fee: decimal.optional(), fee_asset: z.string().regex(/^[A-Z][A-Z0-9]{0,31}$/).optional(),
});

export const session_episode_history = {
  episodes: z.array(history_episode).optional(), orders: z.array(history_order).optional(), fills: z.array(history_fill).optional(),
};

const rows = z.array(z.record(z.string(), z.unknown()));
export const session_history_page = z.object({
  schema_version: z.literal(1), kind: z.literal("session_history_page"),
  session_ref: z.uuid(), system_ref: z.uuid(), version_ref: z.uuid().nullable(), name: z.string(),
  versions: rows, bindings: rows, events: rows, watches: rows,
  context: z.object({ records: rows, links: rows }), follow_up: rows, execution_notifications, ...session_episode_history,
  next_cursor: session_history_cursor.nullable(),
});

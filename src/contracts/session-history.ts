import { z } from "zod";

export const max_api_response_bytes = 1024 * 1024;
export const session_history_limit = z.string().regex(/^[1-9][0-9]{0,2}$/).transform(Number).pipe(z.int().max(100));
export const session_history_cursor = z.string().max(512).regex(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/);
export const cursor_signature_bytes = 44;

export const history_collections = ["versions", "bindings", "events", "watches", "records", "links", "follow_up"] as const;
const collection = z.enum(history_collections);
const history_key = z.int().nonnegative();
export const history_cursor_payload = z.strictObject({
  version: z.literal(1),
  session_ref: z.uuid(),
  through: z.record(collection, history_key),
  collection,
  after: history_key.positive(),
}).refine(cursor => cursor.after <= cursor.through[cursor.collection]);

export const history_page_request = z.strictObject({
  session_ref: z.uuid(),
  limit: z.int().min(1).max(100),
  cursor: history_cursor_payload.optional(),
}).refine(request => !request.cursor || request.cursor.session_ref === request.session_ref);
export type HistoryPageRequest = z.infer<typeof history_page_request>;

const rows = z.array(z.record(z.string(), z.unknown()));
export const session_history_page = z.object({
  schema_version: z.literal(1), kind: z.literal("session_history_page"),
  session_ref: z.uuid(), system_ref: z.uuid(), version_ref: z.uuid().nullable(), name: z.string(),
  versions: rows, bindings: rows, events: rows, watches: rows,
  context: z.object({ records: rows, links: rows }), follow_up: rows,
  next_cursor: session_history_cursor.nullable(),
});

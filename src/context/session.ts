import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { z } from "zod";
import { system_content } from "../contracts/session.js";
import { cursor_signature_bytes, history_collections, history_cursor_payload, history_page_request,
  max_api_response_bytes, type HistoryPageRequest } from "../contracts/session-history.js";
import { instant } from "../contracts/watch.js";
import { define_operation } from "../store/db-operation.js";
import type { DbValue } from "../store/db-protocol.js";
import { session_watch_columns } from "../watch/lifecycle.js";
import { execution_notification_query } from "./execution-notifications.js";

const system_metadata = z.object({ system_ref: z.uuid(), version_ref: z.uuid().nullable(), name: z.string() });
const version = z.object({ version_ref: z.uuid(), revision: z.int(), definition_json: z.string(), item_ref: z.uuid() });
const binding = z.object({ binding_ref: z.uuid(), account_ref: z.string(), generation: z.int(),
  status: z.enum(["active", "closing", "closed"]), opened_at_ms: z.int(), closed_at_ms: z.int().nullable(),
  item_ref: z.uuid(), unbind_item_ref: z.uuid().nullable() });
const event = z.object({ input_ref: z.uuid(), seq: z.int(), received_at_ms: z.int(), text: z.string() });
const follow_up = z.object({ input_ref: z.uuid(), seq: z.int(), received_at_ms: instant,
  semantic_status: z.string(), payload_json: z.string(), message_ref: z.uuid(), delivery: z.string(),
  text: z.string(), queued_at_ms: instant });

type HistoryCollection = typeof history_collections[number];
type Row = Record<string, SQLOutputValue>;
type HistoryRow = { [key: string]: DbValue };
type HistoryQuery<Result extends HistoryRow> = {
  columns: string;
  scope: string;
  key: string;
  parse: (row: Row) => Result;
  by_system?: true;
};
const keep_row = (row: Row) => row;

const queries = {
  versions: {
    columns: "id version_ref,revision,definition_json,approval_item_id item_ref",
    scope: "FROM system_versions WHERE system_id=?", key: "revision", by_system: true,
    parse(row) {
      const { definition_json, ...fields } = version.parse(row);
      return { ...fields, content: system_content.parse(JSON.parse(definition_json)) };
    },
  },
  bindings: {
    columns: `id binding_ref,account_id account_ref,binding_generation generation,status,
      opened_at opened_at_ms,closed_at closed_at_ms,approval_item_id item_ref,unbind_item_id unbind_item_ref`,
    scope: "FROM account_bindings WHERE session_id=?", key: "rowid", parse: row => binding.parse(row),
  },
  events: {
    columns: `e.id input_ref,e.seq,e.received_at received_at_ms,json_extract(e.processing_json,'$.result.text') text`,
    scope: `FROM inbox_events e JOIN conversation_scopes c ON c.id=e.scope_id
      WHERE c.session_id=? AND json_extract(e.processing_json,'$.kind')='session_command'`,
    key: "e.seq", parse: row => event.parse(row),
  },
  watches: {
    columns: session_watch_columns, scope: "FROM watches WHERE session_id=?", key: "rowid", parse: keep_row,
  },
  records: {
    columns: `r.id record_ref,r.kind,r.source,r.revision,r.supersedes_id,r.created_at created_at_ms,
      r.content_json,(SELECT s.id FROM context_records s
        WHERE s.supersedes_id=r.id AND s.session_id=r.session_id AND s.account_id IS NULL) successor_ref`,
    scope: `FROM context_records r WHERE session_id=? AND account_id IS NULL AND
      (kind IN ('evidence','correction','memory','summary') OR source IN ('mark_replay','discussion'))`,
    key: "r.rowid",
    parse({ content_json, ...row }) { return { ...row, content: JSON.parse(z.string().parse(content_json)) }; },
  },
  links: {
    columns: "source_record_id,relation,target_record_id,target_watch_id,target_item_id,target_episode_id,target_version_id",
    scope: `FROM context_links l JOIN context_records r ON l.source_record_id=r.id WHERE r.session_id=? AND r.account_id IS NULL`,
    key: "l.rowid", parse: keep_row,
  },
  follow_up: {
    columns: `e.id input_ref,e.seq,e.received_at received_at_ms,e.semantic_status,e.payload_json,
      m.id message_ref,m.status delivery,json_extract(m.content_json,'$.text') text,m.created_at queued_at_ms`,
    scope: `FROM conversation_scopes c JOIN inbox_events e ON c.id=e.scope_id
      JOIN outbox_messages m ON m.dedupe_key='follow:'||e.id AND m.scope_id=e.scope_id
      WHERE c.session_id=? AND e.source='core:follow'`,
    key: "e.seq",
    parse(row) {
      const { payload_json, ...fields } = follow_up.parse(row);
      return { ...fields, event: JSON.parse(payload_json) };
    },
  },
  execution_notifications: execution_notification_query,
} satisfies Record<HistoryCollection, HistoryQuery<HistoryRow>>;

function get_session_metadata(db: DatabaseSync, session_ref: string) {
  const session = db.prepare(`SELECT s.system_id system_ref,s.default_version_id version_ref,t.name FROM trading_sessions s
    JOIN trading_systems t ON s.system_id=t.id WHERE s.id=?`).get(session_ref);
  return session ? { session_ref, ...system_metadata.parse(session) } : null;
}

type SessionMetadata = NonNullable<ReturnType<typeof get_session_metadata>>;

function scope_ref(query: HistoryQuery<HistoryRow>, session: SessionMetadata) {
  return query.by_system ? session.system_ref : session.session_ref;
}

function list_history_rows<Result extends HistoryRow>(db: DatabaseSync, query: HistoryQuery<Result>, session: SessionMetadata) {
  return db.prepare(`SELECT ${query.columns} ${query.scope} ORDER BY ${query.key}`).all(scope_ref(query, session)).map(query.parse);
}

export const get_session_history = define_operation("read", z.uuid(), (db, session_ref) => {
  const session = get_session_metadata(db, session_ref);
  if (!session) return null;
  const notices = list_history_rows(db, queries.execution_notifications, session);
  return { ...session, versions: list_history_rows(db, queries.versions, session),
    bindings: list_history_rows(db, queries.bindings, session), events: list_history_rows(db, queries.events, session),
    watches: list_history_rows(db, queries.watches, session), context: {
      records: list_history_rows(db, queries.records, session), links: list_history_rows(db, queries.links, session),
    }, follow_up: list_history_rows(db, queries.follow_up, session),
    execution_notifications: notices.length ? notices : undefined };
});

function get_history_upper_bounds(db: DatabaseSync, session: SessionMetadata) {
  return history_cursor_payload.shape.through.parse(Object.fromEntries(history_collections.map(collection => {
    const query: HistoryQuery<HistoryRow> = queries[collection];
    const last = db.prepare(`SELECT ${query.key} AS key ${query.scope} ORDER BY ${query.key} DESC LIMIT 1`)
      .get(scope_ref(query, session));
    return [collection, collection === "execution_notifications" ? last?.key : last?.key ?? 0];
  })));
}

type HistoryCursor = z.infer<typeof history_cursor_payload>;

function* list_history_page_rows(db: DatabaseSync, session: SessionMetadata, through: HistoryCursor["through"],
  { limit, cursor }: HistoryPageRequest) {
  const start = cursor ? history_collections.indexOf(cursor.collection) : 0;
  for (const collection of history_collections.slice(start)) {
    const after = cursor?.collection === collection ? cursor.after : 0;
    const upper = through[collection] ?? 0;
    if (after >= upper) continue;
    const query: HistoryQuery<HistoryRow> = queries[collection];
    const rows = db.prepare(`SELECT ${query.key} AS history_key,${query.columns} ${query.scope}
      AND ${query.key}>? AND ${query.key}<=? ORDER BY ${query.key} LIMIT ?`)
      .iterate(scope_ref(query, session), after, upper, limit + 1);
    for (const { history_key, ...row } of rows) {
      yield { collection, after: z.int().positive().parse(history_key), row, parse: query.parse };
    }
  }
}

export const get_session_history_page = define_operation("read", history_page_request, (db, request) => {
  const session = get_session_metadata(db, request.session_ref);
  if (!session) return { kind: "not_found" } as const;
  const through = request.cursor?.through ?? get_history_upper_bounds(db, session);
  const collections: Record<HistoryCollection, HistoryRow[]> = {
    versions: [], bindings: [], events: [], watches: [], records: [], links: [], follow_up: [], execution_notifications: [],
  };
  const { records, links, execution_notifications, ...fields } = collections;
  const page = { ...session, kind: "session_history_page", ...fields, context: { records, links }, next_cursor: null };
  const with_notifications = () => ({ ...page, execution_notifications: execution_notifications.length ? execution_notifications : undefined });
  const base_bytes = Buffer.byteLength(JSON.stringify({ schema_version: 1, ...page })) + 1;
  const rows = list_history_page_rows(db, session, through, request);
  let bytes = base_bytes;
  let prefix: { count: number; next_cursor: string } | undefined;
  try {
    let current = rows.next();
    for (let count = 1; count <= request.limit && !current.done; count++) {
      const { collection, after, row, parse } = current.value;
      const target = collections[collection];
      const item = parse(row);
      bytes += Buffer.byteLength(JSON.stringify(item)) + Number(target.length > 0);
      if (collection === "execution_notifications" && target.length === 0) {
        bytes += Buffer.byteLength(',"execution_notifications":[]');
      }
      if (bytes > max_api_response_bytes) break;
      target.push(item);

      current = rows.next();
      if (current.done) break;
      const next_cursor = Buffer.from(JSON.stringify({
        version: 1, session_ref: session.session_ref, through, collection, after,
      } satisfies HistoryCursor)).toString("base64url");
      const cursor_bytes = next_cursor.length + cursor_signature_bytes - 2;
      if (bytes + cursor_bytes <= max_api_response_bytes) prefix = { count, next_cursor };
    }
    if (current.done) return { kind: "page", body: with_notifications() } as const;
  } finally {
    rows.return(undefined);
  }

  if (!prefix) return { kind: "item_too_large" } as const;
  let remaining = prefix.count;
  for (const collection of history_collections) {
    const target = collections[collection];
    target.length = Math.min(target.length, remaining);
    remaining -= target.length;
  }
  return { kind: "page" as const, body: { ...with_notifications(), next_cursor: prefix.next_cursor } };
});

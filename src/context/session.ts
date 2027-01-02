import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { z } from "zod";
import { system_content } from "../contracts/session.js";
import { cursor_signature_bytes, episode_evidence_source, history_collections, history_cursor_payload, history_page_request,
  max_api_response_bytes, type HistoryPageRequest } from "../contracts/session-history.js";
import { instant, market_watch_reply, market_watch_source } from "../contracts/watch.js";
import { define_operation } from "../store/db-operation.js";
import type { DbValue } from "../store/db-protocol.js";
import { session_watch_columns } from "../watch/lifecycle.js";
import { get_recap_command_receipt, recap_receipt_unavailable } from "./active-recap.js";
import { is_session_reply_current } from "./conversation.js";
import { delivered_topic_sample, list_watch_chart_drawings, readable_http_market_reply } from "./watch-charts.js";
import { execution_notification_query } from "./execution-notifications.js";
import { can_accept_telegram } from "../store/telegram-config.js";
import { can_read_client_session } from "./session-dialogue.js";
import { desktop_history_collections, project_desktop_episode, project_desktop_follow_up, project_desktop_watch,
  project_topic_price_alert } from "./desktop-history.js";
import { episode_history_query, fill_history_query, get_episode_evidence_content, get_episode_history_grants, get_recap_content, is_episode_evidence,
  is_readable_account_attribution, is_session_recap, order_history_query } from "./episode-history.js";

const system_metadata = z.object({ system_ref: z.uuid(), version_ref: z.uuid().nullable(), name: z.string() });
const version = z.object({ version_ref: z.uuid(), revision: z.int(), definition_json: z.string(), item_ref: z.uuid() });
const binding = z.object({ binding_ref: z.uuid(), account_ref: z.string(), generation: z.int(),
  status: z.enum(["active", "closing", "closed"]), opened_at_ms: z.int(), closed_at_ms: z.int().nullable(),
  item_ref: z.uuid(), unbind_item_ref: z.uuid().nullable() });
const event = z.object({ input_ref: z.uuid(), seq: z.int(), received_at_ms: z.int(), text: z.string() });
const follow_up = z.object({ input_ref: z.uuid(), seq: z.int(), received_at_ms: instant,
  semantic_status: z.string(), payload_json: z.string(), message_ref: z.uuid(), delivery: z.string(),
  text: z.string(), queued_at_ms: instant, source: z.string() });

type HistoryCollection = typeof history_collections[number];
type Row = Record<string, SQLOutputValue>;
type HistoryRow = { [key: string]: DbValue };
type HistoryQuery<Result extends HistoryRow> = {
  columns: string;
  scope: string;
  key: string;
  parse: (row: Row, db: DatabaseSync, history: HistoryScope) => Result | null;
  by_system?: true;
  account_scoped?: true;
};
const keep_row = (row: Row) => row;

function follow_up_scope(market: string) {
  return `FROM conversation_scopes c JOIN trading_sessions s ON s.id=c.session_id
    JOIN inbox_events e ON c.id=e.scope_id
    JOIN outbox_messages m ON m.scope_id=e.scope_id AND m.dedupe_key=(CASE e.source
      WHEN 'core:follow' THEN 'follow:' WHEN '${market_watch_source}' THEN '${market_watch_reply}' END)||e.id
    WHERE c.session_id=? AND (e.source='core:follow' OR ${market})`;
}

const legacy_record = `(r.kind NOT IN ('attribution','recap') AND
  (r.kind IN ('evidence','correction','memory','summary') OR r.source IN ('mark_replay','discussion')))`;
const record_columns = `r.id record_ref,r.kind,r.source,r.revision,r.created_at created_at_ms,
  (SELECT p.id FROM context_records p WHERE p.id=r.supersedes_id AND p.session_id=r.session_id AND p.account_id IS NULL) supersedes_id,
  (SELECT s.id FROM context_records s WHERE s.supersedes_id=r.id AND s.session_id=r.session_id AND s.account_id IS NULL) successor_ref`;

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
    key: "e.seq", parse(row, db) {
      const entry = event.parse(row);
      const recap = get_recap_command_receipt(db, entry.input_ref);
      return recap === undefined ? entry : { ...entry, text: recap?.result.text ?? recap_receipt_unavailable };
    },
  },
  watches: {
    columns: session_watch_columns, scope: "FROM watches WHERE session_id=?", key: "rowid", parse(row, db, history) {
      return history.desktop ? project_desktop_watch(db, history.session_ref, row) : row;
    },
  },
  records: {
    columns: `${record_columns},CASE WHEN NOT ${is_episode_evidence} THEN r.content_json END content_json`,
    scope: `FROM context_records r WHERE r.session_id=? AND r.account_id IS NULL AND ${legacy_record}`,
    key: "r.rowid",
    parse({ content_json, ...row }) { return { ...row, content: content_json === null ? null : JSON.parse(z.string().parse(content_json)) }; },
  },
  links: {
    columns: "source_record_id,relation,target_record_id,target_watch_id,target_item_id,target_episode_id,target_version_id",
    scope: `FROM context_links l JOIN context_records r ON l.source_record_id=r.id WHERE r.session_id=? AND r.account_id IS NULL
      AND (l.target_record_id IS NULL OR EXISTS (SELECT 1 FROM context_records p WHERE p.id=l.target_record_id
        AND p.session_id=r.session_id AND p.account_id IS NULL))
      AND (l.target_episode_id IS NULL OR EXISTS (SELECT 1 FROM trading_episodes e WHERE e.id=l.target_episode_id AND e.session_id=r.session_id))
      AND (l.target_watch_id IS NULL OR EXISTS (SELECT 1 FROM watches w WHERE w.id=l.target_watch_id AND w.session_id=r.session_id))
      AND (l.target_item_id IS NULL OR EXISTS (SELECT 1 FROM proposal_items i WHERE i.id=l.target_item_id AND i.session_id=r.session_id))
      AND (l.target_version_id IS NULL OR EXISTS (SELECT 1 FROM system_versions v JOIN trading_sessions s ON s.system_id=v.system_id
        WHERE v.id=l.target_version_id AND s.id=r.session_id))
      AND (l.target_session_id IS NULL OR l.target_session_id=r.session_id)`,
    key: "l.rowid", parse: keep_row,
  },
  follow_up: {
    columns: `e.id input_ref,e.seq,e.received_at received_at_ms,e.semantic_status,e.payload_json,e.source,
      m.id message_ref,m.status delivery, m.target_snapshot_json->>'channel' channel,
      CASE WHEN e.source='${market_watch_source}' AND m.target_snapshot_json->>'channel'='telegram'
        THEN '' ELSE json_extract(m.content_json,'$.text') END text,m.created_at queued_at_ms`,
    scope: follow_up_scope(readable_http_market_reply),
    key: "e.seq",
    parse(row, db, history) {
      const topic = row.channel === "telegram" && row.source === market_watch_source;
      if (topic && !history.topic) return null;
      const { payload_json, source, ...fields } = follow_up.parse(row);
      if (source === market_watch_source && !is_session_reply_current(db, fields.input_ref)) return null;
      if (topic) {
        const event = project_topic_price_alert(db, history.session_ref, payload_json);
        if (!event?.checks?.length) return null;
        const prices = event.checks.map(({sample}) => `${sample.instrument} 买一价 ${sample.price}`);
        return { ...fields, event, text: `${prices.join("、")}，已触发画线观察。提醒已送达原 Telegram 话题。` };
      }
      const event = history.desktop ? project_desktop_follow_up(db, history.session_ref, fields, payload_json) : JSON.parse(payload_json);
      if (!event) return null;
      const drawings = source === market_watch_source ? list_watch_chart_drawings(db, history.session_ref, fields.input_ref) : [];
      return { ...fields, event, ...(drawings.length && { chart_drawings: drawings }) };
    },
  },
  execution_notifications: execution_notification_query,
  episodes: {
    ...episode_history_query,
    parse(row, db, history) {
      return history.desktop ? project_desktop_episode(db, history.session_ref, history.account_grants, row) : episode_history_query.parse(row);
    },
  },
  episode_records: {
    columns: `${record_columns},CASE WHEN r.kind='recap' THEN r.content_json END content_json`,
    scope: `FROM context_records r WHERE r.session_id=?1 AND NOT ${legacy_record}
      AND ((r.account_id IS NULL AND (${is_session_recap} OR r.kind='attribution' OR ${is_episode_evidence}))
        OR ${is_readable_account_attribution("r")})`,
    key: "r.rowid",
    account_scoped: true,
    parse({ content_json, ...row }, db, history) {
      const source = episode_evidence_source.safeParse(row.source);
      const content = typeof content_json === "string"
        ? get_recap_content(db, history.session_ref, history.account_grants, z.uuid().parse(row.record_ref), content_json)
        : row.kind === "attribution" && source.success && typeof row.record_ref === "string"
          ? get_episode_evidence_content(db, history.session_ref, history.account_grants, row.record_ref, source.data, true)
          : null;
      return { ...row, content };
    },
  },
  orders: order_history_query,
  fills: fill_history_query,
} satisfies Record<HistoryCollection, HistoryQuery<HistoryRow>>;

function get_session_metadata(db: DatabaseSync, session_ref: string) {
  const session = db.prepare(`SELECT s.system_id system_ref,s.default_version_id version_ref,t.name FROM trading_sessions s
    JOIN trading_systems t ON s.system_id=t.id WHERE s.id=?`).get(session_ref);
  return session ? { session_ref, ...system_metadata.parse(session) } : null;
}

type SessionMetadata = NonNullable<ReturnType<typeof get_session_metadata>>;

function get_history_scope(db: DatabaseSync, session: SessionMetadata, desktop = false, personal?: HistoryPageRequest["personal"]) {
  // Only the original Topic owner can see their own Desktop-triggered price observations.
  const topic = !!(desktop && personal && can_accept_telegram(db, personal.source, personal.chat_id, personal.user_id)
    && db.prepare(`SELECT 1 FROM trading_sessions s JOIN conversation_scopes c ON c.session_id=s.id
      JOIN inbox_events owner ON owner.scope_id=c.id AND owner.seq=1 AND owner.kind='user_message'
      WHERE s.id=? AND s.status='active' AND owner.source=? AND owner.principal_json->>'kind'='user'
        AND owner.principal_json->>'id'=? AND owner.payload_json->'target'=s.route_json
        AND s.route_json->>'chat_id'=? AND s.route_json->>'$.topic.kind'='topic'
        AND CAST(s.route_json->>'$.topic.topic_id' AS INTEGER)>1`)
      .get(session.session_ref, personal.source, personal.user_id, personal.chat_id));
  return { ...session, desktop, topic, account_grants: get_episode_history_grants(db, session.session_ref) };
}

type HistoryScope = ReturnType<typeof get_history_scope>;

function scope_args(query: HistoryQuery<HistoryRow>, history: HistoryScope) {
  if (query.account_scoped) return [history.session_ref, history.account_grants];
  return [query.by_system ? history.system_ref : history.session_ref];
}

function list_history_rows<Result extends HistoryRow>(db: DatabaseSync, query: HistoryQuery<Result>, history: HistoryScope) {
  return db.prepare(`SELECT ${query.columns} ${query.scope} ORDER BY ${query.key}`).all(...scope_args(query, history))
    .map(row => query.parse(row, db, history)).filter(row => row !== null);
}

export const get_session_history = define_operation("read", z.uuid(), (db, session_ref) => {
  const session = get_session_metadata(db, session_ref);
  if (!session) return null;
  const history = get_history_scope(db, session);
  const notices = list_history_rows(db, queries.execution_notifications, history);
  return { ...session, versions: list_history_rows(db, queries.versions, history),
    bindings: list_history_rows(db, queries.bindings, history), events: list_history_rows(db, queries.events, history),
    watches: list_history_rows(db, queries.watches, history), context: {
      records: [...list_history_rows(db, queries.records, history), ...list_history_rows(db, queries.episode_records, history)],
      links: list_history_rows(db, queries.links, history),
    }, follow_up: list_history_rows(db, queries.follow_up, history),
    execution_notifications: notices.length ? notices : undefined,
    episodes: list_history_rows(db, queries.episodes, history), orders: list_history_rows(db, queries.orders, history),
    fills: list_history_rows(db, queries.fills, history) };
});

function history_query(collection: HistoryCollection, history: HistoryScope): HistoryQuery<HistoryRow> {
  const query = queries[collection];
  if (collection !== "follow_up" || !history.topic) return query;
  return { ...query, scope: follow_up_scope(delivered_topic_sample) };
}

function get_history_upper_bounds(db: DatabaseSync, history: HistoryScope) {
  return history_cursor_payload.shape.through.parse(Object.fromEntries(history_collections.map(collection => {
    if (history.desktop && !desktop_history_collections.has(collection)) return [collection, 0];
    const query = history_query(collection, history);
    const last = db.prepare(`SELECT ${query.key} AS key ${query.scope} ORDER BY ${query.key} DESC LIMIT 1`)
      .get(...scope_args(query, history));
    return [collection, history_cursor_payload.shape.through.shape[collection].isOptional() ? last?.key : last?.key ?? 0];
  })));
}

type HistoryCursor = z.infer<typeof history_cursor_payload>;
type HistoryBounds = Pick<HistoryCursor, "through" | "follow_up_outbox_through">;

function* list_history_page_rows(db: DatabaseSync, history: HistoryScope, bounds: HistoryBounds,
  cursor: HistoryPageRequest["cursor"]) {
  const start = cursor ? history_collections.indexOf(cursor.collection) : 0;
  for (const collection of history_collections.slice(start)) {
    if (history.desktop && !desktop_history_collections.has(collection)) continue;
    const after = cursor?.collection === collection ? cursor.after : 0;
    const upper = bounds.through[collection] ?? 0;
    if (after >= upper) continue;
    const query = history_query(collection, history);
    const outbox_through = collection === "follow_up" ? bounds.follow_up_outbox_through : undefined;
    const publication_bound = outbox_through === undefined ? "" : "AND m.rowid<=?";
    const rows = db.prepare(`SELECT ${query.key} AS history_key,${query.columns} ${query.scope}
      AND ${query.key}>? AND ${query.key}<=? ${publication_bound} ORDER BY ${query.key}`)
      .iterate(...scope_args(query, history), after, upper, ...(outbox_through === undefined ? [] : [outbox_through]));
    for (const { history_key, ...row } of rows) {
      if (history.desktop && collection === "execution_notifications" && row.delivery !== "available") continue;
      const item = query.parse(row, db, history);
      if (item !== null) yield { collection, after: z.int().positive().parse(history_key), item };
    }
  }
}

export const get_session_history_page = define_operation("read", history_page_request, (db, request) => {
  const session = get_session_metadata(db, request.session_ref);
  if (!session || (request.desktop && !can_read_client_session(db, request.session_ref))) return { kind: "not_found" } as const;
  const history = get_history_scope(db, session, request.desktop, request.personal);
  const bounds: HistoryBounds = request.cursor ? {
    through: request.cursor.through, follow_up_outbox_through: request.cursor.follow_up_outbox_through,
  } : {
    through: get_history_upper_bounds(db, history),
    // HTTP market replies enter Outbox already published, possibly long after their input.
    follow_up_outbox_through: history_cursor_payload.shape.follow_up_outbox_through.unwrap().parse(
      db.prepare(`SELECT coalesce(max(m.rowid), 0) AS last FROM outbox_messages m
        JOIN conversation_scopes c ON c.id=m.scope_id WHERE c.session_id=?`).get(session.session_ref)?.last),
  };
  const collections: Record<HistoryCollection, HistoryRow[]> = {
    versions: [], bindings: [], events: [], watches: [], records: [], links: [], follow_up: [], execution_notifications: [],
    episodes: [], episode_records: [], orders: [], fills: [],
  };
  const { records, episode_records, links, execution_notifications, ...fields } = collections;
  const page = { ...session, kind: "session_history_page", ...fields, context: { records, links }, next_cursor: null };
  const build_page = () => ({ ...page, context: { records: [...records, ...episode_records], links },
    execution_notifications: execution_notifications.length ? execution_notifications : undefined });
  const base_bytes = Buffer.byteLength(JSON.stringify({ schema_version: 1, ...page })) + 1;
  const rows = list_history_page_rows(db, history, bounds, request.cursor);
  let bytes = base_bytes;
  let prefix: { count: number; next_cursor: string } | undefined;
  try {
    let current = rows.next();
    for (let count = 1; count <= request.limit && !current.done; count++) {
      const { collection, after, item } = current.value;
      const target = collections[collection];
      const follows_item = target.length > 0 || (collection === "episode_records" && records.length > 0);
      bytes += Buffer.byteLength(JSON.stringify(item)) + Number(follows_item);
      if (collection === "execution_notifications" && target.length === 0) {
        bytes += Buffer.byteLength(',"execution_notifications":[]');
      }
      if (bytes > max_api_response_bytes) break;
      target.push(item);

      current = rows.next();
      if (current.done) break;
      const next_cursor = Buffer.from(JSON.stringify({
        version: 1, session_ref: session.session_ref, ...bounds, collection, after,
      } satisfies HistoryCursor)).toString("base64url");
      const cursor_bytes = next_cursor.length + cursor_signature_bytes - 2;
      if (bytes + cursor_bytes <= max_api_response_bytes) prefix = { count, next_cursor };
    }
    if (current.done) return { kind: "page", body: build_page() } as const;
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
  return { kind: "page" as const, body: { ...build_page(), next_cursor: prefix.next_cursor } };
});

import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { api_principal } from "../adapters/http/protocol.js";
import { workspace_operation, workspace_value, type WorkspaceItem, type WorkspaceValue } from "../contracts/client-sync.js";
import { can_read_client_session } from "../context/dialogue-access.js";
import { define_operation } from "../store/db-operation.js";
import { is_workspace_source_readable, list_workspace_watches, matches_workspace_submission } from "./workspace-sources.js";

const workspace_request = z.strictObject({ session_ref: z.uuid() });
const page_size = 100;
const identity = { principal: api_principal.id };
const workspace_filter = "session_id=:session_ref AND principal_id=:principal";
const stored_operation = z.object({
  op_id: z.uuid(), annotation_ref: z.uuid(), revision: z.int().positive(), cursor: z.int().positive(),
  deleted: z.literal([0, 1]), value_json: z.string(), request_digest: z.string(),
});

function get_workspace_cursor(db: DatabaseSync, session_ref: string): number {
  const row = db.prepare(`SELECT COALESCE(MAX(cursor), 0) AS cursor FROM workspace_operations WHERE ${workspace_filter}`)
    .get({ ...identity, session_ref });
  return z.int().nonnegative().parse(row?.cursor);
}

function build_workspace_item(row: z.infer<typeof stored_operation>, value: WorkspaceValue): WorkspaceItem {
  const { op_id, annotation_ref, revision, cursor } = row;
  return row.deleted ? { op_id, annotation_ref, revision, cursor, deleted: true }
    : { op_id, annotation_ref, revision, cursor, deleted: false, value };
}

function get_readable_workspace_item(db: DatabaseSync, session_ref: string, data: unknown): WorkspaceItem | undefined {
  const row = stored_operation.parse(data);
  const value = workspace_value.parse(JSON.parse(row.value_json));
  if (is_workspace_source_readable(db, session_ref, value, "read")) return build_workspace_item(row, value);
}

function get_workspace_operation(db: DatabaseSync, session_ref: string, op_id: string) {
  return db.prepare(`SELECT * FROM workspace_operations WHERE ${workspace_filter} AND op_id=:op_id`)
    .get({ ...identity, session_ref, op_id });
}

function is_same_workspace_submission(a: WorkspaceValue["submitted"], b: WorkspaceValue["submitted"]): boolean {
  return a?.event_ref === b?.event_ref && a?.annotation_index === b?.annotation_index;
}

export const client_workspace_operations = {
  get_workspace_snapshot: define_operation("read", workspace_request, (db, { session_ref }) => {
    if (!can_read_client_session(db, session_ref)) return;
    const cursor = get_workspace_cursor(db, session_ref);
    const rows = db.prepare(`SELECT w.* FROM workspace_operations w WHERE ${workspace_filter}
      AND NOT EXISTS (SELECT 1 FROM workspace_operations newer WHERE newer.session_id=w.session_id
        AND newer.principal_id=w.principal_id AND newer.annotation_ref=w.annotation_ref AND newer.revision>w.revision)
      ORDER BY w.cursor`).iterate({ ...identity, session_ref });
    // A snapshot replaces the client's previous authorized view, including items since revoked.
    const items: WorkspaceItem[] = [];
    for (const row of rows) {
      const item = get_readable_workspace_item(db, session_ref, row);
      if (item) items.push(item);
    }
    return { cursor, items };
  }),
  list_workspace_changes: define_operation("read", workspace_request.extend({ after: z.int().nonnegative() }),
    (db, { session_ref, after }) => {
      if (!can_read_client_session(db, session_ref)) return { kind: "not_found" } as const;
      const head = get_workspace_cursor(db, session_ref);
      if (after > head) return { kind: "cursor_gap" } as const;
      const rows = db.prepare(`SELECT * FROM workspace_operations WHERE ${workspace_filter} AND cursor>:after
        ORDER BY cursor LIMIT ${page_size}`).all({ ...identity, session_ref, after });
      const changes: WorkspaceItem[] = [];
      let cursor = after;
      for (const row of rows) {
        if (row.cursor !== cursor + 1) return { kind: "cursor_gap" } as const;
        const item = get_readable_workspace_item(db, session_ref, row);
        if (!item) return { kind: "unreadable" } as const;
        changes.push(item);
        cursor = item.cursor;
      }
      if (!changes.length && cursor < head) return { kind: "cursor_gap" } as const;
      return { kind: "page", cursor, changes, has_more: cursor < head } as const;
    }),
  get_workspace_operation: define_operation("read", workspace_request.extend({ op_id: z.uuid() }), (db, { session_ref, op_id }) => {
    if (!can_read_client_session(db, session_ref)) return { kind: "not_found" } as const;
    const row = get_workspace_operation(db, session_ref, op_id);
    if (!row) return { kind: "not_found" } as const;
    const item = get_readable_workspace_item(db, session_ref, row);
    return item ? { kind: "receipt", item } as const : { kind: "unreadable" } as const;
  }),
  apply_workspace_operation: define_operation("write", workspace_request.extend({ operation: workspace_operation, request_digest: z.string() }),
    (db, { session_ref, operation, request_digest }) => {
      if (!can_read_client_session(db, session_ref)) return { kind: "not_found" } as const;
      const { op_id, annotation_ref, expected_revision } = operation;
      const receipt = get_workspace_operation(db, session_ref, op_id);
      if (receipt) {
        const item = get_readable_workspace_item(db, session_ref, receipt);
        if (!item) return { kind: "unreadable" } as const;
        if (receipt.request_digest !== request_digest) return { kind: "op_id_conflict" } as const;
        return { kind: "receipt", item } as const;
      }

      const data = db.prepare(`SELECT * FROM workspace_operations WHERE ${workspace_filter} AND annotation_ref=:annotation_ref
        ORDER BY revision DESC LIMIT 1`).get({ ...identity, session_ref, annotation_ref });
      const row = data && stored_operation.parse(data);
      // A tombstone retains the last value privately so replays and restores still recheck its provenance.
      const previous = row && workspace_value.parse(JSON.parse(row.value_json));
      if (previous && !is_workspace_source_readable(db, session_ref, previous, "read")) {
        return { kind: "unreadable" } as const;
      }
      if (operation.kind === "put" && (!is_workspace_source_readable(db, session_ref, operation.value, "write")
        || (operation.value.submitted && !is_same_workspace_submission(operation.value.submitted, previous?.submitted)
          && !matches_workspace_submission(db, session_ref, operation.value)))) {
        return { kind: "unreadable" } as const;
      }
      if ((row?.revision ?? 0) !== expected_revision || (operation.kind === "delete" && !previous)) {
        return { kind: "revision_conflict", current: row && previous ? build_workspace_item(row, previous) : null } as const;
      }
      const value = operation.kind === "put" ? operation.value : previous!;
      const saved = {
        op_id, annotation_ref, revision: expected_revision + 1, cursor: get_workspace_cursor(db, session_ref) + 1,
        deleted: (operation.kind === "delete" ? 1 : 0) as 0 | 1, value_json: JSON.stringify(value), request_digest,
      };
      db.prepare(`INSERT INTO workspace_operations (session_id, principal_id, op_id, annotation_ref, revision, cursor,
        deleted, value_json, request_digest)
        VALUES (:session_ref, :principal, :op_id, :annotation_ref, :revision, :cursor, :deleted, :value_json, :request_digest)`)
        .run({ ...identity, session_ref, ...saved });
      return { kind: "receipt", item: build_workspace_item(saved, value) } as const;
    }),
  list_workspace_watches: define_operation("read", workspace_request.extend({ event_ref: z.uuid(), annotation_index: z.int().nonnegative() }),
    (db, { session_ref, event_ref, annotation_index }) => {
      if (!can_read_client_session(db, session_ref)) return { kind: "not_found" } as const;
      const watches = list_workspace_watches(db, session_ref, event_ref, annotation_index);
      return watches ? { kind: "watches", watches } as const : { kind: "unreadable" } as const;
    }),
};

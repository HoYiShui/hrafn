import { createHash } from "node:crypto";
import { z } from "zod";
import { workspace_changes_query, workspace_operation, workspace_watches_query } from "../../contracts/client-sync.js";
import type { Database } from "../../store/db.js";
import { reject_http, type ApiRequest, type ApiResponse } from "./server.js";

function digest_workspace_request(body: unknown): string {
  const ordered = JSON.stringify(body, (_key, value: unknown) => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
    const fields = Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
    return Object.fromEntries(fields);
  });
  return createHash("sha256").update(ordered).digest("hex");
}

function reject_workspace_access(kind: "not_found" | "unreadable"): never {
  reject_http(404, kind === "unreadable" ? "WORKSPACE_SOURCE_UNAVAILABLE" : "NOT_FOUND");
}

export async function route_workspace_request(db: Database, request: ApiRequest): Promise<ApiResponse | undefined> {
  const { method, pathname, has_query, search_params, signal } = request;
  const path = /^\/v1\/sessions\/([^/]+)\/workspace(?:\/(changes|watches|operations)(?:\/([^/]+))?)?$/.exec(pathname);
  if (!path) return;
  const session_ref = z.uuid().safeParse(path[1]).data;
  if (!session_ref) reject_http(404, "NOT_FOUND");
  const [, , resource, op] = path;
  if (method === "GET" && !resource && !has_query) {
    const body = await db.execute("get_workspace_snapshot", { session_ref }, signal);
    if (!body) reject_http(404, "NOT_FOUND");
    return { status: 200, body };
  }
  if (method === "GET" && resource === "changes" && !op) {
    const query = workspace_changes_query.safeParse(Object.fromEntries(search_params));
    if (!query.success || search_params.size !== 1) reject_http(400, "INVALID_QUERY");
    const result = await db.execute("list_workspace_changes", { session_ref, ...query.data }, signal);
    if (result.kind === "cursor_gap") reject_http(409, "CURSOR_GAP");
    if (result.kind !== "page") reject_workspace_access(result.kind);
    const { cursor, changes, has_more } = result;
    return { status: 200, body: { cursor, changes, has_more } };
  }
  if (method === "POST" && resource === "operations" && !op && !has_query) {
    const body = await request.read_json();
    const operation = workspace_operation.safeParse(body).data;
    if (!operation) reject_http(400, "INVALID_WORKSPACE_OPERATION");
    const result = await db.execute("apply_workspace_operation", { session_ref, operation,
      request_digest: digest_workspace_request(body) }, signal);
    if (result.kind === "op_id_conflict") reject_http(409, "OP_ID_CONFLICT");
    if (result.kind === "revision_conflict") {
      return { status: 409, body: { error: { code: "REVISION_CONFLICT" }, current: result.current } };
    }
    if (result.kind !== "receipt") reject_workspace_access(result.kind);
    return { status: 200, body: { item: result.item } };
  }
  if (method === "GET" && resource === "operations" && op && !has_query) {
    const op_id = z.uuid().safeParse(op).data;
    if (!op_id) reject_http(404, "NOT_FOUND");
    const result = await db.execute("get_workspace_operation", { session_ref, op_id }, signal);
    if (result.kind !== "receipt") reject_workspace_access(result.kind);
    return { status: 200, body: { item: result.item } };
  }
  if (method === "GET" && resource === "watches" && !op) {
    const query = workspace_watches_query.safeParse(Object.fromEntries(search_params));
    if (!query.success || search_params.size !== 2) reject_http(400, "INVALID_QUERY");
    const result = await db.execute("list_workspace_watches", { session_ref, ...query.data }, signal);
    if (result.kind !== "watches") reject_workspace_access(result.kind);
    return { status: 200, body: { watches: result.watches } };
  }
  reject_http(404, "NOT_FOUND");
}

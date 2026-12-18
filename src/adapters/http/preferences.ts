import type { SessionRuntime } from "../../bootstrap/session-runtime.js";
import { config_status_path, is_config_status_path, preference_change, preference_edit, preference_path, preference_scope } from "../../contracts/preferences.js";
import { get_request_id } from "./api.js";
import { reject_http, type ApiRequest, type ApiResponse } from "./server.js";

export async function route_preference_request(sessions: SessionRuntime, request: ApiRequest): Promise<ApiResponse> {
  const { method, pathname, has_query, signal } = request;
  const is_status = is_config_status_path(pathname);
  if (method !== "GET" && (is_status || method !== "POST")) reject_http(404, "NOT_FOUND");
  if (has_query) reject_http(400, "INVALID_QUERY");
  const preview = !is_status && pathname.endsWith("/preview");
  if (preview && method !== "POST") reject_http(404, "NOT_FOUND");
  const selector = pathname.slice((is_status ? config_status_path : preference_path).length, preview ? -"/preview".length : undefined);
  const scope = preference_scope.safeParse(selector === "/global" ? { kind: "global" }
    : { kind: "session", session_ref: /^\/session\/([^/]+)$/.exec(selector)?.[1] });
  if (!scope.success) reject_http(400, "INVALID_SCOPE");
  if (method === "GET") {
    const result = is_status ? await sessions.get_config_status(scope.data, signal) : await sessions.get_preferences(scope.data, signal);
    if (result.kind === "not_found") reject_http(404, "NOT_FOUND");
    if (result.kind === "session_archived") reject_http(409, "SESSION_ARCHIVED");
    return { status: 200, body: result };
  }
  if (preview) {
    const edit = preference_edit.safeParse(await request.read_json());
    if (!edit.success) reject_http(400, "INVALID_PREFERENCE_CHANGE");
    const result = await sessions.get_preference_preview({ scope: scope.data, edit: edit.data }, signal);
    if (result.kind === "not_found") reject_http(404, "NOT_FOUND");
    if (result.kind === "session_archived") reject_http(409, "SESSION_ARCHIVED");
    return { status: 200, body: result };
  }
  const request_id = get_request_id(request);
  const change = preference_change.safeParse(await request.read_json());
  if (!change.success) reject_http(400, "INVALID_PREFERENCE_CHANGE");
  const result = await sessions.update_preference({ scope: scope.data, change: change.data, request_id }, signal);
  switch (result.kind) {
    case "not_found": reject_http(404, "NOT_FOUND");
    case "session_archived": reject_http(409, "SESSION_ARCHIVED");
    case "revision_conflict": reject_http(409, "REVISION_CONFLICT");
    case "preview_conflict": reject_http(409, "PREVIEW_CONFLICT");
    case "idempotency_conflict": reject_http(409, "IDEMPOTENCY_CONFLICT");
    case "applied": return { status: 200, body: result };
  }
}

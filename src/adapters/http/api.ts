import type { Database } from "../../store/db.js";
import { get_inbound_receipt, record_inbound_event, type IngressAuthorization } from "../../runtime/ingress.js";
import { api_principal, request_id, scope_selector, user_message } from "./protocol.js";
import { reject_http, type ApiRequest, type ApiResponse } from "./server.js";

export function get_request_id(request: ApiRequest): string {
  const parsed = request_id.safeParse(request.get_header("idempotency-key"));
  if (!parsed.success) reject_http(400, "INVALID_REQUEST_ID");
  return parsed.data;
}

export async function route_api_request(db: Database, request: ApiRequest): Promise<ApiResponse> {
  const { method, url, signal } = request;
  const is_send = method === "POST" && url.pathname === "/v1/messages";
  const is_receipt = method === "GET" && url.pathname.startsWith("/v1/receipts/");
  if (method === "GET" && url.pathname === "/v1/health" && !url.search) {
    return { status: 200, body: { kind: "health", core: "ready" } };
  }
  if (!is_send && !is_receipt) reject_http(404, "NOT_FOUND");
  const selector = scope_selector.safeParse(url.searchParams.get("scope") ?? "general");
  if (!selector.success || url.searchParams.size > Number(url.searchParams.has("scope"))) {
    reject_http(400, "INVALID_SCOPE");
  }
  const id = is_send ? get_request_id(request) : url.pathname.slice("/v1/receipts/".length);
  if (!request_id.safeParse(id).success) reject_http(400, "INVALID_REQUEST_ID");
  const scope = await db.execute("get_client_scope", selector.data, signal);
  if (!scope) reject_http(404, "NOT_FOUND");
  const grant: IngressAuthorization = { source: "http", scope_ref: scope.id, principal: api_principal };
  if (is_send) {
    const payload = user_message.safeParse(await request.read_json());
    if (!payload.success) reject_http(400, "INVALID_MESSAGE");
    const outcome = await record_inbound_event(db, grant, {
      source_event_id: id, kind: "user_message", payload_json: JSON.stringify(payload.data),
    }, { signal });
    if (outcome.kind === "conflict") reject_http(409, "IDEMPOTENCY_CONFLICT");
    if (outcome.kind !== "accepted") reject_http(400, "INVALID_MESSAGE");
    return { status: 201, body: { ...outcome, scope_ref: scope.id } };
  }
  const outcome = await get_inbound_receipt(db, grant, id, signal);
  if (outcome.kind !== "accepted") reject_http(404, "NOT_FOUND");
  return { status: 200, body: { ...outcome, scope_ref: scope.id } };
}

import { can_access_telegram, telegram_user_id, type TelegramAccess } from "../telegram/protocol.js";
import type { TelegramPollStatus } from "../telegram/poll.js";
import { health_choice } from "../../delivery/health.js";
import type { Database } from "../../store/db.js";
import { get_inbound_receipt, record_inbound_event, type IngressAuthorization } from "../../runtime/ingress.js";
import { api_principal, request_id, scope_selector, user_message } from "./protocol.js";
import { reject_http, type ApiRequest, type ApiResponse } from "./server.js";

export function get_request_id(request: ApiRequest): string {
  const parsed = request_id.safeParse(request.get_header("idempotency-key"));
  if (!parsed.success) reject_http(400, "INVALID_REQUEST_ID");
  return parsed.data;
}

export async function route_api_request(
  db: Database, request: ApiRequest, poll: TelegramPollStatus, telegram?: TelegramAccess,
): Promise<ApiResponse> {
  const { method, url, signal } = request;
  const is_send = method === "POST" && url.pathname === "/v1/messages";
  const is_receipt = method === "GET" && url.pathname.startsWith("/v1/receipts/");
  if (method === "GET" && url.pathname === "/v1/health" && !url.search) {
    const delivery = await db.execute("get_delivery_status", undefined, signal);
    return { status: 200, body: { kind: "health", core: "ready", telegram: { enabled: !!telegram, ...poll }, ...delivery } };
  }
  if (method === "POST" && url.pathname === "/v1/health/pin" && !url.search) {
    if (!telegram) reject_http(404, "NOT_FOUND");
    const id = get_request_id(request);
    const choice = health_choice.safeParse(await request.read_json());
    if (!choice.success) reject_http(400, "INVALID_HEALTH_SETTING");
    if (choice.data.target && !telegram.chats.has(choice.data.target.chat_id)) reject_http(404, "NOT_FOUND");
    const result = await db.execute("update_health_setting", { input: choice.data, request_id: id,
      allowed_chats: [...telegram.chats], now: Date.now() }, signal);
    if (result.kind === "target_not_allowed") reject_http(404, "NOT_FOUND");
    if (result.kind === "revision_conflict") reject_http(409, "REVISION_CONFLICT");
    if (result.kind === "idempotency_conflict") reject_http(409, "IDEMPOTENCY_CONFLICT");
    return { status: 200, body: result };
  }
  if (!is_send && !is_receipt) reject_http(404, "NOT_FOUND");
  const selector = scope_selector.safeParse(url.searchParams.get("scope") ?? "general");
  const telegram_user = url.searchParams.get("telegram_user_id");
  if (!selector.success || url.searchParams.size !== Number(url.searchParams.has("scope")) + Number(telegram_user !== null)
      || (is_send && telegram_user !== null)) {
    reject_http(400, "INVALID_SCOPE");
  }
  const id = is_send ? get_request_id(request) : url.pathname.slice("/v1/receipts/".length);
  if (!request_id.safeParse(id).success) reject_http(400, "INVALID_REQUEST_ID");
  const [, chat_id, update_id] = /^(-?[1-9][0-9]*):(0|[1-9][0-9]*)$/.exec(id) ?? [];
  if (telegram_user !== null && (!telegram || !chat_id || !telegram_user_id.safeParse(telegram_user).success
      || !can_access_telegram(telegram, chat_id, telegram_user))) reject_http(404, "NOT_FOUND");
  const scope = await db.execute("get_client_scope", selector.data, signal);
  if (!scope) reject_http(404, "NOT_FOUND");
  const grant: IngressAuthorization = telegram_user !== null && telegram
    ? { source: telegram.source, scope_ref: scope.id, principal: { kind: "user", id: telegram_user } }
    : { source: "http", scope_ref: scope.id, principal: api_principal };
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
  const outcome = telegram_user !== null && chat_id && update_id
    ? await db.execute("get_telegram_receipt", { chat_id, request: { authorization: grant, source_event_id: update_id } }, signal)
    : await get_inbound_receipt(db, grant, id, signal);
  if (outcome.kind !== "accepted") reject_http(404, "NOT_FOUND");
  return { status: 200, body: { ...outcome, scope_ref: scope.id } };
}

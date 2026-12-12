import { z } from "zod";
import type { SessionRuntime } from "../../bootstrap/session-runtime.js";
import { read_grant_confirmation } from "../../contracts/account-read.js";
import { create_session, session_command } from "../../contracts/session.js";
import { can_access_telegram, telegram_user_id, type TelegramAccess } from "../telegram/protocol.js";
import type { TelegramPollStatus } from "../telegram/poll.js";
import { health_choice } from "../../delivery/health.js";
import type { Database } from "../../store/db.js";
import { get_inbound_receipt, record_inbound_event, type IngressAuthorization } from "../../runtime/ingress.js";
import { get_pending_text_notice } from "../../runtime/session-text.js";
import { api_principal, request_id, scope_selector, user_message } from "./protocol.js";
import { reject_http, type ApiRequest, type ApiResponse } from "./server.js";

export function get_request_id(request: ApiRequest): string {
  const parsed = request_id.safeParse(request.get_header("idempotency-key"));
  if (!parsed.success) reject_http(400, "INVALID_REQUEST_ID");
  return parsed.data;
}

async function record_session_request(sessions: SessionRuntime, request: ApiRequest,
  operation: Parameters<SessionRuntime["record"]>[0]["operation"]): Promise<ApiResponse> {
  const result = await sessions.record({ origin: { channel: "http" }, operation,
    request_id: get_request_id(request), now: Date.now() }, request.signal);
  if (result.kind === "conflict") reject_http(409, "IDEMPOTENCY_CONFLICT");
  if (result.kind !== "receipt") reject_http(404, "NOT_FOUND");
  return { status: 200, body: JSON.parse(result.json).result };
}

export async function route_api_request(
  db: Database, request: ApiRequest, poll: TelegramPollStatus, sessions: SessionRuntime, telegram?: TelegramAccess,
): Promise<ApiResponse> {
  const { method, pathname, has_query, search_params, signal } = request;
  const account_read = /^\/v1\/accounts\/([^/]+)\/read-authorization$/.exec(pathname);
  if (account_read && !has_query) {
    const ref = z.uuid().safeParse(account_read[1]);
    if (!ref.success) reject_http(404, "NOT_FOUND");
    if (method === "GET") {
      const view = await sessions.get_read_authorization(ref.data, signal);
      if (!view) reject_http(404, "NOT_FOUND");
      return { status: 200, body: view };
    }
    if (method === "POST") {
      const confirmation = read_grant_confirmation.safeParse(await request.read_json());
      if (!confirmation.success) reject_http(400, "INVALID_READ_AUTHORIZATION_CONFIRMATION");
      const result = await sessions.confirm_read_authorization(ref.data, confirmation.data, signal);
      if (result.kind === "not_found") reject_http(404, "NOT_FOUND");
      if (result.kind === "revision_conflict") reject_http(409, "REVISION_CONFLICT");
      if (result.kind === "identity_conflict") reject_http(409, "ACCOUNT_IDENTITY_CONFLICT");
      return { status: 200, body: result };
    }
  }
  if (!has_query && pathname === "/v1/sessions" && method === "POST") {
    const args = create_session.safeParse(await request.read_json());
    if (!args.success) reject_http(400, "INVALID_SESSION");
    return record_session_request(sessions, request, { kind: "create", args: args.data });
  }
  const replay = /^\/v1\/sessions\/([^/]+)\/mark-replay(?:\/([^/]+))?$/.exec(pathname);
  if (replay) {
    const session = z.uuid().safeParse(replay[1]);
    const record_ref = replay[2];
    if (!session.success || (record_ref ? method !== "GET" || !z.uuid().safeParse(record_ref).success : method !== "POST")) {
      reject_http(404, "NOT_FOUND");
    }
    const cutoff = search_params.get("as_of_ms");
    if (search_params.size !== 1 || !cutoff || !/^[1-9]\d{12}$/.test(cutoff)) reject_http(400, "INVALID_QUERY");
    const input = record_ref ? { record_ref } : { text: await request.read_json_text() };
    const body = await sessions.get_mark_replay(session.data, Number(cutoff), input, signal);
    if (body === "invalid") reject_http(400, "INVALID_REPLAY");
    if (!body) reject_http(404, "NOT_FOUND");
    return { status: 200, body };
  }
  if (method === "GET" && pathname.startsWith("/v1/sessions/") && pathname.endsWith("/facts")) {
    const ref = z.uuid().safeParse(pathname.slice("/v1/sessions/".length, -"/facts".length));
    if (!ref.success) reject_http(404, "NOT_FOUND");
    if (has_query && (search_params.size !== 1 || search_params.get("refresh") !== "1")) reject_http(400, "INVALID_QUERY");
    const body = await sessions.get_session_facts(ref.data, has_query, signal);
    if (!body) reject_http(404, "NOT_FOUND");
    return { status: 200, body };
  }
  if (!has_query && pathname.startsWith("/v1/sessions/")) {
    const parsed = z.uuid().safeParse(pathname.slice("/v1/sessions/".length));
    if (!parsed.success) reject_http(404, "NOT_FOUND");
    if (method === "GET") {
      const history = await sessions.history(parsed.data, signal);
      if (!history) reject_http(404, "NOT_FOUND");
      return { status: 200, body: history };
    }
    if (method === "POST") {
      const command = session_command.safeParse(await request.read_json());
      if (!command.success) reject_http(400, "INVALID_SESSION_COMMAND");
      return record_session_request(sessions, request, { kind: "command", session_ref: parsed.data, command: command.data });
    }
  }
  const is_send = method === "POST" && pathname === "/v1/messages";
  const is_result = method === "GET" && pathname.startsWith("/v1/results/");
  const prefix = is_result ? "/v1/results/" : "/v1/receipts/";
  const is_receipt = method === "GET" && pathname.startsWith(prefix);
  if (method === "GET" && pathname === "/v1/health" && !has_query) {
    const delivery = await db.execute("get_delivery_status", undefined, signal);
    return { status: 200, body: { kind: "health", core: "ready", telegram: { enabled: !!telegram, ...poll }, ...delivery } };
  }
  if (method === "POST" && pathname === "/v1/health/pin" && !has_query) {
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
  const selector = scope_selector.safeParse(search_params.get("scope") ?? "general");
  const telegram_user = search_params.get("telegram_user_id");
  if (!selector.success || search_params.size !== Number(search_params.has("scope")) + Number(telegram_user !== null)
      || (is_send && telegram_user !== null)) {
    reject_http(400, "INVALID_SCOPE");
  }
  const id = is_send ? get_request_id(request) : pathname.slice(prefix.length);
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
    return { status: 201, body: { ...outcome, scope_ref: scope.id,
      ...(scope.kind === "session" && { notice: get_pending_text_notice("http", outcome.event_ref) }) } };
  }
  const outcome = telegram_user !== null && chat_id && update_id
    ? await db.execute("get_telegram_receipt", { chat_id, request: { authorization: grant, source_event_id: update_id } }, signal)
    : await get_inbound_receipt(db, grant, id, signal);
  if (outcome.kind !== "accepted") reject_http(404, "NOT_FOUND");
  if (is_result) {
    const result = await db.execute("get_client_result", { event_ref: outcome.event_ref, scope_ref: scope.id }, signal);
    if (!result) reject_http(404, "NOT_FOUND");
    return { status: 200, body: { kind: "result", event_ref: outcome.event_ref, ...result } };
  }
  return { status: 200, body: { ...outcome, scope_ref: scope.id } };
}

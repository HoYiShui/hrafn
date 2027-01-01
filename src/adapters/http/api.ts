import { skill, skill_edit } from "../../contracts/research.js";
import { entry_window } from "../../contracts/entry-review.js";
import { memory_edit, memory_query, personal_recall_path, personal_source_path, recall_query } from "../../contracts/personal-memory.js";
import { resolve_personal_binding } from "../../context/personal.js";
import { side_chat_message } from "../../context/side-chat.js";
import { side_chat_parent } from "../../contracts/side-chat.js";
import { rank_recall_candidates } from "../../context/personal-ranking.js";
import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { SessionRuntime } from "../../bootstrap/session-runtime.js";
import { read_grant_confirmation } from "../../contracts/account-read.js";
import { chart_fill_query } from "../../context/chart-fills.js";
import { session_messages_query } from "../../contracts/session-dialogue.js";
import { history_cursor_payload, session_history_cursor, session_history_limit } from "../../contracts/session-history.js";
import { create_session, session_command } from "../../contracts/session.js";
import { can_access_telegram, telegram_user_id, type TelegramAccess } from "../telegram/protocol.js";
import type { TelegramPollStatus } from "../telegram/poll.js";
import { health_choice } from "../../delivery/health.js";
import type { Database } from "../../store/db.js";
import { get_inbound_receipt, record_inbound_event, type IngressAuthorization } from "../../runtime/ingress.js";
import type { SessionPreviews } from "../../runtime/session-preview.js";
import type { SessionGenerations } from "../../runtime/session-stop.js";
import { get_pending_text_notice } from "../../runtime/session-text.js";
import { api_principal, is_discussion_input, post_user_message, request_id, scope_selector, steering_message } from "./protocol.js";
import { personal_main_change } from "../../store/personal-conversations.js";
import { reject_http, type ApiRequest, type ApiResponse } from "./server.js";
import { route_workspace_request } from "./workspace.js";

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
  const body = JSON.parse(result.json).result;
  const invalid_order_selection = operation.kind === "command" && operation.command.kind === "record_order_confirmation"
    && body.state === "refused" && body.reason === "invalid_selection";
  return { status: invalid_order_selection ? 400 : 200, body };
}

function sign_history_cursor(payload: string, key: string, desktop: boolean) {
  const domain = desktop ? "hrafn:desktop-history:" : "hrafn:session-history:";
  return createHmac("sha256", key).update(domain).update(payload).digest("base64url");
}

function parse_history_cursor(cursor: string, session_ref: string, key: string, desktop: boolean) {
  if (!session_history_cursor.safeParse(cursor).success) reject_http(400, "INVALID_CURSOR");
  const [payload = "", signature = ""] = cursor.split(".");
  if (!timingSafeEqual(Buffer.from(signature), Buffer.from(sign_history_cursor(payload, key, desktop)))) {
    reject_http(400, "INVALID_CURSOR");
  }
  let raw: unknown;
  try { raw = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")); }
  catch { reject_http(400, "INVALID_CURSOR"); }
  const parsed = history_cursor_payload.safeParse(raw);
  if (!parsed.success || parsed.data.session_ref !== session_ref) reject_http(400, "INVALID_CURSOR");
  return parsed.data;
}

async function get_session_history_page(sessions: SessionRuntime, request: ApiRequest, session_ref: string, key: string,
  personal?: { source: string; chat_id: string; user_id: string }) {
  const { search_params, signal } = request;
  const limit = session_history_limit.safeParse(search_params.get("limit"));
  const cursor_text = search_params.get("cursor");
  const desktop = search_params.get("desktop") === "1";
  if (!limit.success || search_params.size !== 1 + Number(cursor_text !== null) + Number(desktop)) reject_http(400, "INVALID_QUERY");
  const cursor = cursor_text === null ? undefined : parse_history_cursor(cursor_text, session_ref, key, desktop);
  const result = await sessions.history_page({ session_ref, limit: limit.data, cursor, ...(desktop && { desktop: true, personal }) }, signal);
  if (result.kind === "not_found") reject_http(404, "NOT_FOUND");
  if (result.kind === "item_too_large") reject_http(413, "SESSION_HISTORY_ITEM_TOO_LARGE");
  const next = result.body.next_cursor;
  return { status: 200, body: { ...result.body, next_cursor: next ? `${next}.${sign_history_cursor(next, key, desktop)}` : null } };
}

export async function route_api_request(
  db: Database, request: ApiRequest, poll: TelegramPollStatus, sessions: SessionRuntime, cursor_key: string, telegram?: TelegramAccess,
  previews?: SessionPreviews, generations?: SessionGenerations, binding?: [string, string, string], embedding_socket?: string,
  workspace_epoch?: string,
): Promise<ApiResponse> {
  const { method, pathname, has_query, search_params, signal } = request;
  const workspace = await route_workspace_request(db, request);
  if (workspace) return workspace;
  const personal = resolve_personal_binding(binding, telegram);
  const side_chat = /^\/v1\/(sessions|personal)\/([^/]+)\/side-chat$/.exec(pathname);
  if (side_chat) {
    const parent = side_chat_parent.safeParse({ kind: side_chat[1] === "sessions" ? "session" : "personal", ref: side_chat[2] }).data;
    if (!parent) reject_http(404, "NOT_FOUND");
    if (method === "GET") {
      const before = search_params.get("before");
      const query = session_messages_query.safeParse({ limit: "30", before: before ?? undefined });
      if (!query.success || search_params.size !== Number(before !== null)) reject_http(400, "INVALID_QUERY");
      const body = await db.execute("list_side_chat_messages", { parent, personal, before: query.data.before }, signal);
      if (!body) reject_http(404, "NOT_FOUND");
      return { status: 200, body };
    }
    if (method === "POST" && !has_query) {
      const message = side_chat_message.safeParse(await request.read_json()).data;
      if (!message) reject_http(400, "INVALID_MESSAGE");
      const outcome = await db.execute("record_side_chat_message", { parent, personal, message,
        request_id: get_request_id(request), now: Date.now() }, signal);
      if (outcome.kind === "not_found") reject_http(404, "NOT_FOUND");
      if (outcome.kind === "conflict") reject_http(409, "IDEMPOTENCY_CONFLICT");
      if (outcome.kind !== "accepted") reject_http(400, "INVALID_MESSAGE");
      return { status: 201, body: outcome };
    }
    reject_http(404, "NOT_FOUND");
  }
  const personal_agents = /^\/v1\/personal\/([^/]+)\/agents$/.exec(pathname);
  if (personal_agents && method === "GET" && !has_query) {
    const ref = z.uuid().safeParse(personal_agents[1]).data;
    if (!ref) reject_http(404, "NOT_FOUND");
    const body = await db.execute("list_personal_studies", ref, signal);
    if (!body) reject_http(404, "NOT_FOUND");
    return { status: 200, body };
  }
  if (pathname === "/v1/research-skills") {
    if (method === "GET" && !has_query) {
      return { status: 200, body: { skills: await db.execute("list_research_skills", undefined, signal) } };
    }
    if (method === "GET") {
      const id = skill.safeParse(search_params.get("skill"));
      if (!id.success || search_params.size !== 1) reject_http(400, "INVALID_QUERY");
      const body = await db.execute("get_research_skill", { skill: id.data }, signal);
      if (!body) reject_http(404, "NOT_FOUND");
      return { status: 200, body };
    }
    if (method === "POST" && !has_query) {
      const id = get_request_id(request);
      const edit = skill_edit.safeParse(await request.read_json());
      if (!edit.success) reject_http(400, "INVALID_RESEARCH_SKILL");
      const body = await db.execute("update_research_skill", { request_id: id, edit: edit.data }, signal);
      if (body.kind === "idempotency_conflict") reject_http(409, "IDEMPOTENCY_CONFLICT");
      if (body.kind === "revision_conflict") reject_http(409, "REVISION_CONFLICT");
      return { status: 200, body };
    }
  }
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
  if (pathname === "/v1/personal/entry-review" && method === "GET") {
    const params = Object.fromEntries(search_params);
    const query = entry_window.safeParse(Object.fromEntries(Object.entries(params).map(([key, value]) =>
      [key, /^\d+$/.test(value) ? Number(value) : value])));
    if (!query.success || Object.keys(params).length !== search_params.size || (query.data.from_ms ?? 0) > (query.data.through_ms ?? Date.now())) {
      reject_http(400, "INVALID_QUERY");
    }
    return { status: 200, body: await db.execute("review_entries", query.data, signal) };
  }
  if (pathname === personal_recall_path && method === "GET") {
    const params = Object.fromEntries(search_params);
    const query = recall_query.safeParse({ ...params, limit: params.limit === undefined ? undefined : Number(params.limit) });
    if (!query.success || search_params.size !== Object.keys(params).length) reject_http(400, "INVALID_QUERY");
    const args = { ...query.data, personal };
    // Leave room within the HTTP deadline for the final authorized read and literal fallback.
    const batch = embedding_socket && await db.execute("list_recall_candidates", args, signal);
    const ranking = batch && embedding_socket ? await rank_recall_candidates(batch, embedding_socket, signal, 2200) : undefined;
    const page = await db.execute("search_personal_recall", { ...args, scored: batch ? ranking ?? [] : undefined }, signal);
    return { status: 200, body: page };
  }
  if (pathname === personal_source_path && method === "GET") {
    const ref = z.uuid().safeParse(search_params.get("event_ref"));
    if (!ref.success || search_params.size !== 1) reject_http(400, "INVALID_QUERY");
    const body = await db.execute("get_personal_source", { event_ref: ref.data, personal }, signal);
    if (!body) reject_http(404, "NOT_FOUND");
    return { status: 200, body };
  }
  if (pathname === "/v1/personal/memory" && method === "GET") {
    const params = Object.fromEntries(search_params);
    const query = memory_query.safeParse({ ...params, limit: params.limit === undefined ? undefined : Number(params.limit) });
    if (!query.success || search_params.size !== Object.keys(params).length) reject_http(400, "INVALID_QUERY");
    return { status: 200, body: await db.execute("list_personal_memory", { ...query.data, personal }, signal) };
  }
  if (pathname === "/v1/personal/memory" && method === "POST") {
    if (has_query) reject_http(400, "INVALID_QUERY");
    const edit = memory_edit.safeParse(await request.read_json());
    if (!edit.success) reject_http(400, "INVALID_MEMORY");
    const result = await db.execute("record_personal_memory", { edit: edit.data, personal }, signal);
    if (result === "conflict") reject_http(409, "REVISION_CONFLICT");
    if (result === "unavailable") reject_http(404, "NOT_FOUND");
    return { status: 200, body: result };
  }
  if (pathname === "/v1/personal/overview" && method === "GET") {
    if (has_query && (search_params.size !== 1 || search_params.get("account_details") !== "1")) reject_http(400, "INVALID_QUERY");
    return { status: 200, body: await db.execute("get_personal_overview", has_query ? { account_details: true } : {}, signal) };
  }
  if (pathname === "/v1/personal/position-risk" && method === "GET") {
    if (has_query) reject_http(400, "INVALID_QUERY");
    return { status: 200, body: await db.execute("get_personal_overview", { include_legs: true }, signal) };
  }
  if (pathname === "/v1/personal/main" && method === "POST" && !has_query) {
    const input = personal_main_change.safeParse(await request.read_json());
    if (!input.success) reject_http(400, "INVALID_PERSONAL_CONVERSATION");
    const result = await db.execute("change_personal_main", { ...input.data, now: Date.now() }, signal);
    if (result.kind === "changed") reject_http(409, "PERSONAL_MAIN_CHANGED");
    if (result.kind === "not_found") reject_http(404, "NOT_FOUND");
    return { status: 200, body: result };
  }
  if (pathname === "/v1/personal/messages" && method === "GET") {
    const before = search_params.get("before") ?? undefined;
    const ref = z.uuid().optional().safeParse(search_params.get("conversation") ?? undefined);
    const query = session_messages_query.safeParse({ limit: search_params.get("limit"), before });
    if (!query.success || !ref.success || search_params.size !== 1 + Number(before !== undefined) + Number(ref.data !== undefined)) {
      reject_http(400, "INVALID_QUERY");
    }
    const body = await db.execute("get_personal_messages", { ...query.data, session_ref: ref.data, personal }, signal);
    if (body === "item_too_large") reject_http(413, "SESSION_MESSAGE_TOO_LARGE");
    if (!body) reject_http(404, "NOT_FOUND");
    return { status: 200, body };
  }
  if (pathname === "/v1/sessions" && method === "GET") {
    if (!has_query) return { status: 200, body: await db.execute("list_client_sessions", personal, signal) };
    if (search_params.size !== 1 || search_params.get("navigation") !== "1") reject_http(400, "INVALID_QUERY");
    const navigation = await db.execute("list_client_session_navigation", { ...sessions.order_mode, personal }, signal);
    return { status: 200, body: { ...navigation, watch_layer: true, market_studies: true } };
  }
  const stop = /^\/v1\/sessions\/([^/]+)\/messages\/stop$/.exec(pathname);
  if (stop && method === "POST" && !has_query) {
    const body = z.strictObject({ request_id, event_ref: z.uuid() }).safeParse(await request.read_json());
    const session = z.uuid().safeParse(stop[1]);
    if (!session.success || !body.success) reject_http(400, "INVALID_STOP_TARGET");
    if (!generations) reject_http(404, "NOT_FOUND");
    const args = { session_ref: session.data, ...body.data };
    const state = await db.execute("stop_session_input_if_current", args, signal);
    if (!state) reject_http(404, "NOT_FOUND");
    if (state === "stopped") {
      previews?.clear(args.event_ref);
      generations.abort(args.event_ref);
    }
    return { status: 200, body: { kind: "stop_generation", ...args, state } };
  }
  const plans = /^\/v1\/sessions\/([^/]+)\/plans$/.exec(pathname);
  if (plans && method === "GET" && !has_query) {
    const ref = z.uuid().safeParse(plans[1]);
    if (!ref.success) reject_http(404, "NOT_FOUND");
    const body = await db.execute("list_session_plans", ref.data, signal);
    if (!body) reject_http(404, "NOT_FOUND");
    return { status: 200, body };
  }
  const review = /^\/v1\/sessions\/([^/]+)\/review$/.exec(pathname);
  if (review && method === "GET") {
    const ref = z.uuid().safeParse(review[1]);
    if (!ref.success) reject_http(404, "NOT_FOUND");
    const query = z.strictObject({ episode_ref: z.uuid().optional(),
      as_of_ms: z.string().regex(/^\d+$/).transform(Number).pipe(z.int().nonnegative()).optional(),
    }).safeParse(Object.fromEntries(search_params));
    if (!query.success || Object.keys(query.data).length !== search_params.size) reject_http(400, "INVALID_QUERY");
    const body = await db.execute("get_decision_review", { session_ref: ref.data, ...query.data }, signal);
    if (!body) reject_http(404, "NOT_FOUND");
    return { status: 200, body };
  }
  const chart_fills = /^\/v1\/sessions\/([^/]+)\/chart-fills$/.exec(pathname);
  if (chart_fills && method === "GET") {
    const ref = z.uuid().safeParse(chart_fills[1]);
    if (!ref.success) reject_http(404, "NOT_FOUND");
    const query = chart_fill_query.safeParse({ instrument: search_params.get("instrument"),
      from_ms: search_params.get("from_ms"), through_ms: search_params.get("through_ms") });
    if (!query.success || search_params.size !== 3) reject_http(400, "INVALID_QUERY");
    const body = await db.execute("list_chart_fills", { session_ref: ref.data, ...query.data }, signal);
    if (!body) reject_http(404, "NOT_FOUND");
    return { status: 200, body };
  }
  const messages = /^\/v1\/sessions\/([^/]+)\/messages$/.exec(pathname);
  if (messages && method === "GET") {
    const ref = z.uuid().safeParse(messages[1]);
    if (!ref.success) reject_http(404, "NOT_FOUND");
    const before = search_params.get("before") ?? undefined;
    const query = session_messages_query.safeParse({ limit: search_params.get("limit"), before });
    if (!query.success || search_params.size !== 1 + Number(before !== undefined)) reject_http(400, "INVALID_QUERY");
    const include_order_cards = request.get_header("hrafn-order-cards") === "1";
    const body = await db.execute("get_session_messages", { session_ref: ref.data, ...query.data, ...sessions.order_mode, personal,
      include_order_cards }, signal);
    if (body === "item_too_large") reject_http(413, "SESSION_MESSAGE_TOO_LARGE");
    if (!body) reject_http(404, "NOT_FOUND");
    return { status: 200, body };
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
  const view = /^\/v1\/sessions\/([^/]+)\/views\/([^/]+)$/.exec(pathname);
  if (view && method === "GET" && !has_query) {
    const refs = z.tuple([z.uuid(), z.uuid()]).safeParse(view.slice(1));
    if (!refs.success) reject_http(404, "NOT_FOUND");
    const body = await sessions.get_proposal_view(...refs.data, signal);
    if (!body) reject_http(404, "NOT_FOUND");
    return { status: 200, body };
  }
  if (pathname.startsWith("/v1/sessions/")) {
    const parsed = z.uuid().safeParse(pathname.slice("/v1/sessions/".length));
    if (!parsed.success) reject_http(404, "NOT_FOUND");
    if (method === "GET") {
      if (has_query) return get_session_history_page(sessions, request, parsed.data, cursor_key, personal);
      const history = await sessions.history(parsed.data, signal);
      if (!history) reject_http(404, "NOT_FOUND");
      return { status: 200, body: history };
    }
    if (method === "POST" && !has_query) {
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
  const progress = search_params.get("progress");
  if (!selector.success || search_params.size !== Number(search_params.has("scope")) + Number(telegram_user !== null) + Number(progress !== null)
      || (is_send && telegram_user !== null)
      || (progress !== null && (!is_result || progress !== "1" || telegram_user !== null || !search_params.has("scope")))) {
    reject_http(400, "INVALID_SCOPE");
  }
  const id = is_send ? get_request_id(request) : pathname.slice(prefix.length);
  if (!request_id.safeParse(id).success) reject_http(400, "INVALID_REQUEST_ID");
  const [, chat_id, update_id] = /^(-?[1-9][0-9]*):(0|[1-9][0-9]*)$/.exec(id) ?? [];
  if (telegram_user !== null && (!telegram || !chat_id || !telegram_user_id.safeParse(telegram_user).success
      || !can_access_telegram(telegram, chat_id, telegram_user))) reject_http(404, "NOT_FOUND");
  const identity = telegram_user !== null && telegram
    ? { source: telegram.source, principal: { kind: "user" as const, id: telegram_user } }
    : { source: "http", principal: api_principal };
  const scope = selector.data === "general"
    ? await db.execute("get_general_request_scope", { ...identity, source_event_id: telegram_user === null ? id : update_id! }, signal)
    : await db.execute("get_client_scope", selector.data, signal);
  if (!scope) reject_http(404, "NOT_FOUND");
  const grant: IngressAuthorization = { ...identity, scope_ref: scope.id };
  if (is_send) {
    const payload = post_user_message.or(steering_message).safeParse(await request.read_json());
    if (!payload.success) reject_http(400, "INVALID_MESSAGE");
    if (("steer_event_ref" in payload.data || is_discussion_input(payload.data.text) || ("chart_context" in payload.data && payload.data.chart_context)) && (scope.kind !== "session"
      || !z.uuid().safeParse(selector.data.slice("session:".length)).success)) reject_http(400, "INVALID_SCOPE");
    if ("dialogue_parent" in payload.data && payload.data.dialogue_parent && (!personal || !await db.execute("can_quote_forum_turn", {
      ...sessions.order_mode, scope_ref: scope.id, personal, parent: payload.data.dialogue_parent,
    }, signal))) reject_http(404, "NOT_FOUND");
    const shared = "audience" in payload.data;
    const forum_audience = shared && personal && await db.execute("get_forum_audience", { scope_ref: scope.id, personal }, signal);
    if (shared && !forum_audience) reject_http(403, "FORUM_UNAVAILABLE");
    const message = forum_audience ? { text: payload.data.text, forum_audience } : payload.data;
    const event = { source_event_id: id, kind: "user_message" as const, payload_json: JSON.stringify(message) };
    const outcome = "steer_event_ref" in message
      ? await db.execute("steer_session_text", { scope_ref: scope.id, request_id: id, message, workspace_epoch }, signal)
      : scope.kind === "general"
      ? await db.execute("record_personal_http_text", { authorization: grant, event, received_at: Date.now() }, signal)
      : await record_inbound_event(db, grant, event, { signal,
        ...(workspace_epoch && !shared && !is_discussion_input(message.text) && { workspace_epoch }) });
    if (outcome.kind === "not_found") reject_http(404, "NOT_FOUND");
    if (outcome.kind === "inactive") reject_http(409, "STEERING_INACTIVE");
    if (outcome.kind === "archived") reject_http(409, "PERSONAL_MAIN_CHANGED");
    if (outcome.kind === "conflict") reject_http(409, "IDEMPOTENCY_CONFLICT");
    if (outcome.kind !== "accepted") reject_http(400, "INVALID_MESSAGE");
    if ("steer_event_ref" in message) previews?.clear(message.steer_event_ref);
    return { status: 201, body: { ...outcome, scope_ref: scope.id,
      ...(scope.kind === "session" && { notice: get_pending_text_notice("http", outcome.event_ref) }) } };
  }
  const outcome = telegram_user !== null && chat_id && update_id
    ? await db.execute("get_telegram_receipt", { chat_id, request: { authorization: grant, source_event_id: update_id } }, signal)
    : await get_inbound_receipt(db, grant, id, signal);
  if (outcome.kind !== "accepted") reject_http(404, "NOT_FOUND");
  if (is_result) {
    const args = { event_ref: outcome.event_ref, scope_ref: scope.id, ...sessions.order_mode, personal };
    if (progress === "1") {
      const read = (active: ReturnType<SessionPreviews["get"]>) => db.execute("get_session_progress", { ...args, preview_binding: active?.binding,
        ...(scope.kind === "general" ? { general: true } : { workspace_epoch }),
        telegram: active && telegram ? { source: telegram.source, users: [...telegram.users], chats: [...telegram.chats] } : null,
      }, signal);
      let active = previews?.get(outcome.event_ref);
      let snapshot = await read(active);
      // The first read can straddle a continuation dispatch. Authorize the new binding independently.
      if (active && previews?.get(outcome.event_ref) !== active) {
        active = previews?.get(outcome.event_ref);
        snapshot = await read(active);
      }
      if (active && !snapshot?.preview_allowed) previews?.remove(outcome.event_ref, active);
      if (!snapshot) reject_http(404, "NOT_FOUND");
      const preview = snapshot.preview_allowed && active && previews?.get(outcome.event_ref) === active ? active.preview : undefined;
      return { status: 200, body: { kind: "result", event_ref: outcome.event_ref, ...snapshot.result,
        progress: { ...snapshot.result.progress, ...(preview && { preview }) } } };
    }
    const result = await db.execute("get_client_result", args, signal);
    if (!result) reject_http(404, "NOT_FOUND");
    return { status: 200, body: { kind: "result", event_ref: outcome.event_ref, ...result } };
  }
  return { status: 200, body: { ...outcome, scope_ref: scope.id } };
}

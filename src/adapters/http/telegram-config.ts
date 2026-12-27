import type { TelegramRuntime } from "../../bootstrap/telegram-runtime.js";
import { telegram_change, telegram_config_path, telegram_confirmation } from "../../contracts/telegram-config.js";
import { retry_database_while_busy, type Database } from "../../store/db.js";
import { get_request_id } from "./api.js";
import { read_config_input, reject_config_error } from "./config.js";
import { reject_http, type ApiRequest, type ApiResponse } from "./server.js";

export async function route_telegram_config(db: Database, runtime: TelegramRuntime, request: ApiRequest): Promise<ApiResponse> {
  const { method, pathname, has_query, signal } = request;
  if (has_query) reject_http(400, "INVALID_QUERY");
  if (method === "GET" && pathname === telegram_config_path) {
    const { desired } = await db.execute("get_telegram_config", undefined, signal);
    const actual = runtime.get_telegram_runtime_status();
    const desired_version = desired?.version ?? 0;
    const failure_reason = desired?.failure_reason ?? actual.failure_reason;
    const state = desired?.apply_state === "failed" || actual.failure_reason ? "failed"
      : desired?.apply_state === "pending" || (desired && desired_version !== actual.effective_version) ? "pending"
      : actual.effective?.enabled ? "effective" : "disabled";
    return { status: 200, body: { kind: "telegram_status", resource: "telegram", owner_role: "core",
      source: desired ? "managed" : "startup", desired_version, desired: desired?.settings ?? runtime.startup.settings,
      ...actual, state, failure_reason } };
  }
  if (method === "POST" && pathname === `${telegram_config_path}/preview`) {
    const operation = await read_config_input(request, telegram_change, "INVALID_TELEGRAM_CHANGE");
    const candidate = operation.action === "rotate" ? runtime.get_credential_identity(operation.credential_ref) : null;
    return { status: 200, body: await db.execute("get_telegram_preview", { startup: runtime.startup, operation, candidate }, signal) };
  }
  if (method !== "POST" || pathname !== telegram_config_path) reject_http(404, "NOT_FOUND");
  const request_id = get_request_id(request);
  const change = await read_config_input(request, telegram_confirmation, "INVALID_TELEGRAM_CHANGE");
  const { operation } = change;
  const candidate = operation.action === "rotate" ? runtime.get_credential_identity(operation.credential_ref) : null;
  signal.throwIfAborted();
  // Finish an accepted configuration request even if the management client disconnects.
  const result = await retry_database_while_busy(() => db.execute("apply_telegram_config", {
    startup: runtime.startup, change: { ...change, request_id }, candidate, now: Date.now(),
  }), AbortSignal.timeout(2500));
  if (result.kind === "config_conflict") reject_http(result.code === "SESSION_NOT_FOUND" ? 404 : 409, result.code);
  if (result.kind !== "telegram_confirmation") reject_config_error(result.kind);
  runtime.notify_telegram_config_changed();
  return { status: 200, body: result };
}

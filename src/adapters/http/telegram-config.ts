import { z } from "zod";
import type { TelegramRuntime } from "../../bootstrap/telegram-runtime.js";
import { telegram_change, telegram_config_path, telegram_confirmation } from "../../contracts/telegram-config.js";
import { retry_database_while_busy, type Database } from "../../store/db.js";
import { telegram_bot_token } from "../telegram/protocol.js";
import { request_id } from "./protocol.js";
import { reject_http, type ApiRequest, type ApiResponse } from "./server.js";

const credential_input = z.strictObject({ token: telegram_bot_token });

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
    const operation = telegram_change.safeParse(await request.read_json());
    if (!operation.success) reject_http(400, "INVALID_TELEGRAM_CHANGE");
    return { status: 200, body: await db.execute("get_telegram_preview", { startup: runtime.startup, operation: operation.data }, signal) };
  }
  if (method === "POST" && pathname === `${telegram_config_path}/credential`) {
    const input = credential_input.safeParse(await request.read_json());
    if (!input.success) reject_http(400, "INVALID_TELEGRAM_CREDENTIAL");
    const { desired, effective } = await db.execute("get_telegram_config", undefined, signal);
    const api_base = effective?.settings.api_base ?? desired?.settings.api_base ?? runtime.startup.settings.api_base;
    signal.throwIfAborted();
    try {
      return { status: 201, body: { kind: "telegram_credential", credential_ref: runtime.register_credential(input.data.token, api_base) } };
    } catch { reject_http(503, "CREDENTIAL_UNAVAILABLE"); }
  }
  if (method !== "POST" || pathname !== telegram_config_path) reject_http(404, "NOT_FOUND");
  const id = request_id.safeParse(request.get_header("idempotency-key"));
  if (!id.success) reject_http(400, "INVALID_REQUEST_ID");
  const change = telegram_confirmation.safeParse(await request.read_json());
  if (!change.success) reject_http(400, "INVALID_TELEGRAM_CHANGE");
  const { operation, expected_version, preview_id } = change.data;
  const preview = await db.execute("get_telegram_preview", { startup: runtime.startup, operation }, signal);
  let candidate_ref = null;
  let candidate_bot_id = null;
  if (preview_id === preview.preview_id && expected_version === preview.expected_version && preview.conflicts.length === 0) {
    if (operation.action === "import" && preview.target.enabled) {
      try { candidate_ref = runtime.import_credential() ?? null; }
      catch { reject_http(503, "CREDENTIAL_UNAVAILABLE"); }
    }
    if (operation.action === "rotate") candidate_bot_id = runtime.get_credential_bot_id(operation.credential_ref, preview.target.api_base);
  }
  // Finish an accepted configuration request even if the management client disconnects.
  const result = await retry_database_while_busy(() => db.execute("apply_telegram_config", {
    startup: runtime.startup, change: { ...change.data, request_id: id.data }, candidate_ref, candidate_bot_id, now: Date.now(),
  }), AbortSignal.timeout(2500));
  if (result.kind === "telegram_confirmation") runtime.notify_telegram_config_changed();
  if (candidate_ref && (result.kind !== "telegram_confirmation" || !result.imported_credential)) {
    try { runtime.delete_unused_credential(candidate_ref); } catch { /* The unused reference was never committed. */ }
  }
  switch (result.kind) {
    case "revision_conflict": reject_http(409, "REVISION_CONFLICT");
    case "preview_conflict": reject_http(409, "PREVIEW_CONFLICT");
    case "idempotency_conflict": reject_http(409, "IDEMPOTENCY_CONFLICT");
    case "config_conflict": reject_http(result.code === "SESSION_NOT_FOUND" ? 404 : 409, result.code);
    case "telegram_confirmation": {
      const { imported_credential, ...body } = result;
      return { status: 200, body };
    }
  }
}

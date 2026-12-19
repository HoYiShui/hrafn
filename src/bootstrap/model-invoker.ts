import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { reject_http, type ApiRequest } from "../adapters/http/server.js";
import { send_messages } from "../adapters/llm/messages.js";
import type { TelegramAccess } from "../adapters/telegram/protocol.js";
import { get_pending_model_call } from "../agent/loop.js";
import { open_provider_registry } from "../config/providers.js";
import { run_model_binding, type ModelSelection } from "../contracts/model-config.js";
import { provider_test_timeout_ms } from "../contracts/model-provider.js";
import { run_claim, verify_run_claim } from "../runtime/run_lifecycle.js";
import { run_transaction } from "../store/db-connection.js";
import { is_database_busy } from "../store/db-protocol.js";
import { get_effective_model_config } from "../store/model-config.js";
import { conversation_operations } from "../tool_runtime/conversation.js";
import { general_operations } from "../tool_runtime/general.js";
import { is_core_instance_live } from "./core-lock.js";

const invocation = z.strictObject({ claim: run_claim, model_call_ref: z.uuid(), core_instance: z.uuid() });
const unavailable = { kind: "unavailable" } as const;

function invoke_model(directory: string, selection: ModelSelection, request_json: string,
  scope: "general" | "session" | "probe", signal: AbortSignal) {
  const target = open_provider_registry(directory).get_invocation_target(selection);
  if (!target) return unavailable;
  switch (target.protocol) {
    case "messages": return send_messages(target, selection, request_json, scope, signal);
  }
}

export async function test_provider_model(directory: string, selection: ModelSelection, signal: AbortSignal) {
  const timeout_ms = Math.min(selection.timeout_ms, provider_test_timeout_ms);
  const request = JSON.stringify({ model: selection.model, max_tokens: 1, messages: [{ role: "user", content: "Ping" }] });
  const deadline = performance.now() + timeout_ms;
  try {
    const result = await invoke_model(directory, { ...selection, max_tokens: 1, timeout_ms }, request, "probe", signal);
    if (result.kind === "reply") return "passed" as const;
    if (result.kind === "unavailable") return "unavailable" as const;
    if (signal.aborted) return "unknown" as const;
    if (performance.now() >= deadline - 1) return "timeout" as const;
    return result.kind === "response_lost" ? "unknown" as const : "failed" as const;
  } catch { return "unavailable" as const; }
}

export async function route_model_invocation(db: DatabaseSync, directory: string, http: ApiRequest,
  core_instance: string, api_enabled: boolean, telegram?: TelegramAccess) {
  if (http.method !== "POST" || http.has_query) reject_http(404, "NOT_FOUND");
  const parsed = invocation.safeParse(await http.read_json());
  if (!parsed.success) reject_http(400, "INVALID_MODEL_CALL");
  const { claim, model_call_ref } = parsed.data;
  if (parsed.data.core_instance !== core_instance || !is_core_instance_live(db.location()!, core_instance)) {
    reject_http(403, "MODEL_DENIED");
  }
  const { scope, run_ref, claim_generation } = claim;
  const channels = { api_enabled, telegram: telegram
    ? { source: telegram.source, users: [...telegram.users], chats: [...telegram.chats] } : null };
  try {
    // Only the synchronous handoff runs under the authorization lock. Wait for the reply after COMMIT.
    const result = run_transaction(db, "write", 1, undefined, () => {
      const call = get_pending_model_call(db, claim, model_call_ref);
      const work = { scope, run_ref, claim_generation };
      const access = scope.kind === "session"
        ? conversation_operations.get_session_access.run(db, { work, ...channels, core_instance })
        : general_operations.get_general_access.run(db, { work, ...channels });
      if (!access.allowed || !access.input_ref || access.input_ref !== call.input.active_input_ref ||
        !isDeepStrictEqual(call.input.visible_input_refs, access.kind === "session_access" ? access.visible_input_refs : [access.input_ref])) {
        reject_http(403, "MODEL_DENIED");
      }
      const row = db.prepare("SELECT binding_json FROM run_model_bindings WHERE run_id=?").get(run_ref);
      const binding = run_model_binding.parse(JSON.parse(String(row?.binding_json)));
      if (binding.kind !== "managed" && binding.kind !== "reference") return unavailable;
      if (binding.selection.model !== call.model || (binding.kind === "managed" && binding.scope &&
          (scope.kind !== "session" || scope.session_ref !== binding.scope.session_ref))) reject_http(403, "MODEL_DENIED");
      if (get_effective_model_config(db).kind === "disabled") return unavailable;
      verify_run_claim(db, claim);
      try { return invoke_model(directory, binding.selection, call.request_json, scope.kind, http.signal); }
      catch { return unavailable; }
    });
    return { status: 200, body: await result };
  } catch (error) {
    if (is_database_busy(error)) reject_http(503, "CORE_UNAVAILABLE");
    reject_http(403, "MODEL_DENIED");
  }
}

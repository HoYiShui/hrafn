import { is_side_chat_context_current } from "../context/side-chat.js";
import { get_fill_replay_input } from "../context/fill-replay.js";
import { http_personal_input_owner, personal_context_current, resolve_personal_binding } from "../context/personal.js";
import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { api_principal } from "../adapters/http/protocol.js";
import { reject_http, type ApiRequest } from "../adapters/http/server.js";
import { send_messages, type ModelInvocationDiagnostic } from "../adapters/llm/messages.js";
import type { TelegramAccess } from "../adapters/telegram/protocol.js";
import { get_pending_model_call, has_model_stream_dispatch, record_model_stream_dispatch } from "../agent/loop.js";
import { open_provider_registry } from "../config/providers.js";
import { run_model_binding, type ModelSelection } from "../contracts/model-config.js";
import { provider_test_timeout_ms } from "../contracts/model-provider.js";
import { run_claim, verify_run_claim } from "../runtime/run_lifecycle.js";
import type { SessionPreviews } from "../runtime/session-preview.js";
import { http_session_input_owner, type SessionGenerations } from "../runtime/session-stop.js";
import { run_transaction } from "../store/db-connection.js";
import { is_database_busy } from "../store/db-protocol.js";
import { get_effective_model_config } from "../store/model-config.js";
import { conversation_operations } from "../tool_runtime/conversation.js";
import { general_operations } from "../tool_runtime/general.js";
import { is_core_instance_live, type CoreInstance } from "./core-lock.js";
import { record_model_core_dispatch_if_non_trading } from "./model-recovery.js";

const invocation = z.strictObject({ claim: run_claim, model_call_ref: z.uuid(), core_instance: z.uuid() });
const unavailable = { kind: "unavailable" } as const;

function invoke_model(directory: string, selection: ModelSelection, request_json: string,
  scope: "general" | "session" | "probe", signal: AbortSignal, report_failure?: (diagnostic: ModelInvocationDiagnostic) => void) {
  const target = open_provider_registry(directory).get_invocation_target(selection);
  if (!target) return unavailable;
  switch (target.protocol) {
    case "messages": return send_messages(target, selection, request_json, scope, signal, undefined, report_failure);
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
  instance: CoreInstance, api_enabled: boolean, generations: SessionGenerations, telegram?: TelegramAccess, previews?: SessionPreviews,
  paired?: [string, string, string]) {
  if (http.method !== "POST" || http.has_query) reject_http(404, "NOT_FOUND");
  const parsed = invocation.safeParse(await http.read_json());
  if (!parsed.success) reject_http(400, "INVALID_MODEL_CALL");
  const { claim, model_call_ref } = parsed.data;
  const core_instance = instance.id;
  if (parsed.data.core_instance !== core_instance || !is_core_instance_live(db.location()!, core_instance)) {
    reject_http(403, "MODEL_DENIED");
  }
  const { scope, run_ref, claim_generation } = claim;
  const channels = { api_enabled, telegram: telegram
    ? { source: telegram.source, users: [...telegram.users], chats: [...telegram.chats] } : null };
  try {
    // Validate and record dispatch for recoverable calls in the same transaction. Send those only after COMMIT.
    const result = run_transaction(db, "write", 1, undefined, () => {
      const call = get_pending_model_call(db, claim, model_call_ref);
      const work = { scope, run_ref, claim_generation };
      const personal = resolve_personal_binding(paired, telegram);
      const access = scope.kind === "session"
        ? conversation_operations.get_session_access.run(db, { work, ...channels, personal, core_instance })
        : general_operations.get_general_access.run(db, { work, ...channels, personal });
      if (!access.allowed || !access.input_ref || access.input_ref !== call.input.active_input_ref ||
        !isDeepStrictEqual(call.input.visible_input_refs, access.kind === "session_access" ? access.visible_input_refs : [access.input_ref])) {
        reject_http(403, "MODEL_DENIED");
      }
      if (scope.kind === "general" && (!personal_context_current(db, access.input_ref, call.request_json, personal)
        || !is_side_chat_context_current(db, access.input_ref, call.request_json, personal))) {
        reject_http(403, "MODEL_DENIED");
      }
      const row = db.prepare("SELECT binding_json FROM run_model_bindings WHERE run_id=?").get(run_ref);
      const binding = run_model_binding.parse(JSON.parse(String(row?.binding_json)));
      if (binding.kind !== "managed" && binding.kind !== "reference") return unavailable;
      if (binding.selection.model !== call.model || (binding.kind === "managed" && binding.scope &&
          (scope.kind !== "session" || scope.session_ref !== binding.scope.session_ref))) reject_http(403, "MODEL_DENIED");
      if (get_effective_model_config(db).kind === "disabled") return unavailable;
      const now = verify_run_claim(db, claim);
      if (has_model_stream_dispatch(db, run_ref, call.step_ref)) {
        return { kind: "response_lost" } as const;
      }
      // The claim and pending call have already been matched against Core's records.
      function report_failure({ reason, outcome, upstream_status }: ModelInvocationDiagnostic) {
        process.stderr.write(JSON.stringify({ kind: "model_invocation_error", model_call_ref, scope: scope.kind,
          reason, outcome, upstream_status }) + "\n");
      }
      const input_ref = access.input_ref;
      const can_preview = previews && !(scope.kind === "session" && get_fill_replay_input(db, scope.session_ref, input_ref));
      const owner = scope.kind === "session" ? http_session_input_owner : http_personal_input_owner;
      if ((scope.kind === "session" || previews) && api_enabled && db.prepare(`SELECT 1 ${owner}
        AND e.id=? AND e.scope_id=? AND e.run_id=? AND e.semantic_status='pending'`)
        .get(JSON.stringify(api_principal), input_ref, scope.scope_ref, run_ref)) {
        const selection = binding.selection;
        let target;
        try { target = open_provider_registry(directory).get_invocation_target(selection); }
        catch (error) {
          if (previews) throw error;
          return unavailable;
        }
        if (!target) return unavailable;
        if (can_preview) {
          http.signal.throwIfAborted();
          record_model_stream_dispatch(db, run_ref, call.step_ref, model_call_ref, now);
        }
        record_model_core_dispatch_if_non_trading(db, claim, call.step_ref, model_call_ref, input_ref, instance, now);
        return () => generations.run(input_ref, async stop => {
          const preview = can_preview ? previews.start(input_ref, { claim: { ...claim, scope }, model_call_ref }) : undefined;
          const signal = AbortSignal.any([http.signal, stop]);
          try { return await send_messages(target, selection, call.request_json, scope.kind, signal, preview?.publish, report_failure); }
          finally { preview?.close(); }
        });
      }
      try { return invoke_model(directory, binding.selection, call.request_json, scope.kind, http.signal, report_failure); }
      catch { return unavailable; }
    });
    return { status: 200, body: await (typeof result === "function" ? result() : result) };
  } catch (error) {
    if (is_database_busy(error)) reject_http(503, "CORE_UNAVAILABLE");
    reject_http(403, "MODEL_DENIED");
  }
}

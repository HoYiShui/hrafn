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
import { append_checkpoint, get_pending_model_call, has_model_stream_dispatch, record_model_stream_dispatch } from "../agent/loop.js";
import { get_answer_prefix } from "../agent/turn.js";
import { open_provider_registry } from "../config/providers.js";
import { run_model_binding, type ModelSelection } from "../contracts/model-config.js";
import { provider_test_timeout_ms } from "../contracts/model-provider.js";
import { is_session_steered } from "../runtime/session-steering.js";
import { run_claim, verify_run_claim, type RunClaim } from "../runtime/run_lifecycle.js";
import type { SessionPreviews } from "../runtime/session-preview.js";
import { http_session_input_owner, type SessionGenerations } from "../runtime/session-stop.js";
import { run_transaction } from "../store/db-connection.js";
import { is_database_busy } from "../store/db-protocol.js";
import { get_effective_model_config } from "../store/model-config.js";
import { conversation_operations } from "../tool_runtime/conversation.js";
import { general_operations } from "../tool_runtime/general.js";
import { is_core_instance_live, type CoreInstance } from "./core-lock.js";
import { record_model_core_dispatch_if_non_trading } from "./model-recovery.js";
import { get_model_retry, record_model_retry } from "./model-retry.js";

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

export type OnChunk = (event: { claim: RunClaim; model_call_ref: string; input_ref: string }) => void;

export async function route_model_invocation(db: DatabaseSync, directory: string, http: ApiRequest,
  instance: CoreInstance, api_enabled: boolean, generations: SessionGenerations, telegram?: TelegramAccess, previews?: SessionPreviews,
  paired?: [string, string, string], on_chunk?: OnChunk,
  repair_tool_call?: import("../adapters/llm/messages-continuation.js").RepairToolCall) {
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
      if (scope.kind === "session" && is_session_steered(db, call.input.active_input_ref)) return { kind: "stopped" } as const;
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
      const retry = get_model_retry(db, run_ref, call.step_ref);
      if (retry) {
        if (retry.model_call_ref !== model_call_ref || retry.retry_at_ms === null) return unavailable;
        if (retry.retry_at_ms > now) return { kind: "retry", retry_at_ms: retry.retry_at_ms } as const;
      } else if (has_model_stream_dispatch(db, run_ref, call.step_ref)) {
        return { kind: "response_lost" } as const;
      }
      // The claim and pending call have already been matched against Core's records.
      function report_failure({ reason, outcome, upstream_status }: ModelInvocationDiagnostic) {
        process.stderr.write(JSON.stringify({ kind: "model_invocation_error", model_call_ref, scope: scope.kind,
          reason, outcome, upstream_status }) + "\n");
      }
      const input_ref = access.input_ref;
      const owner = scope.kind === "session" ? http_session_input_owner : http_personal_input_owner;
      const stoppable = (scope.kind === "session" || previews) && api_enabled && db.prepare(`SELECT 1 ${owner}
        AND e.id=? AND e.scope_id=? AND e.run_id=? AND e.semantic_status='pending'`)
        .get(JSON.stringify(api_principal), input_ref, scope.scope_ref, run_ref);
      const can_preview = stoppable && previews && !(scope.kind === "session" && get_fill_replay_input(db, scope.session_ref, input_ref));
      const selection = binding.selection;
      let target;
      try { target = open_provider_registry(directory).get_invocation_target(selection); }
      catch (error) {
        if (stoppable && previews) throw error;
        return unavailable;
      }
      if (!target) return unavailable;
      http.signal.throwIfAborted();
      if (retry) append_checkpoint(db, run_ref, call.step_ref, { version: 1, kind: "model_retry_dispatch", model_call_ref }, now);
      if (can_preview) record_model_stream_dispatch(db, run_ref, call.step_ref, model_call_ref, now);
      if (stoppable) record_model_core_dispatch_if_non_trading(db, claim, call.step_ref, model_call_ref, input_ref, instance, now);
      const send = async (signal: AbortSignal) => {
        const prefix = can_preview ? get_answer_prefix(call.request_json) : "";
        const previous = can_preview ? previews.get(input_ref)?.binding : undefined;
        const preview = can_preview ? previews.start(input_ref, { claim: { ...claim, scope }, model_call_ref }) : undefined;
        if (prefix && !retry && previous?.continuation === prefix && previous.claim.run_ref === run_ref
          && previous.claim.claim_generation === claim.claim_generation && previous.model_call_ref !== model_call_ref) {
          // Publish only the prefix in this newly authorized request, never an old draft.
          preview?.publish(prefix);
        }
        // An empty publication clears the preview when the provider switches to tools.
        const publish = preview && ((text: string) => preview.publish(text && prefix && !text.startsWith(prefix) ? prefix + text : text));
        const notify = on_chunk && (() => on_chunk({ claim, model_call_ref, input_ref }));
        let handoff = false, continuation = false;
        try {
          const result = await send_messages(target, selection, call.request_json, scope.kind, signal, publish, report_failure, notify, repair_tool_call);
          continuation = !signal.aborted && result.kind === "max_tokens" && result.continuation?.kind === "text";
          if (preview && result.kind === "reply" && !signal.aborted && result.reply.tools.length === 1) {
            const finish = result.reply.tools[0]!;
            handoff = finish.tool_use_id === "final_reply" && finish.tool_name === (scope.kind === "session"
              ? "record_input_processing" : "record_general_input_processing");
          }
          return result;
        } finally {
          if (handoff || continuation) preview?.retain_until_reply(continuation);
          else preview?.close();
        }
      };
      return () => stoppable ? generations.run(input_ref, stop => send(AbortSignal.any([http.signal, stop]))) : send(http.signal);
    });
    const outcome = typeof result === "function" ? await result() : result;
    if ("retry" in outcome && outcome.retry && !http.signal.aborted) {
      const { retry, retry_after_ms } = outcome;
      const state = run_transaction(db, "write", 1, undefined, () => {
        const call = get_pending_model_call(db, claim, model_call_ref);
        if (scope.kind === "session" && is_session_steered(db, call.input.active_input_ref)) return null;
        return record_model_retry(db, claim, call.step_ref, model_call_ref, retry, retry_after_ms);
      });
      if (!state) return { status: 200, body: { kind: "stopped" } };
      if (state.retry_at_ms !== null) return { status: 200, body: { kind: "retry", retry_at_ms: state.retry_at_ms } };
      return { status: 200, body: { kind: outcome.kind } };
    }
    return { status: 200, body: outcome };
  } catch (error) {
    if (is_database_busy(error)) reject_http(503, "CORE_UNAVAILABLE");
    reject_http(403, "MODEL_DENIED");
  }
}

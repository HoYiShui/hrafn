import { z } from "zod";
import { get_provider_failure, open_provider_registry, resolve_provider_model } from "../../config/providers.js";
import { are_model_parameters_supported, model_disable_change, model_disable_path, model_disable_preview_path, model_status_path,
  session_model_status_path, type ModelParameters, type ModelSelection } from "../../contracts/model-config.js";
import { model_choice, model_context_notice, model_use_change, model_use_input, model_use_path } from "../../contracts/model-provider.js";
import { session_preference_scope } from "../../contracts/preferences.js";
import type { Database } from "../../store/db.js";
import { get_request_id } from "./api.js";
import { read_config_input, reject_config_error } from "./config.js";
import { reject_http, type ApiRequest } from "./server.js";

export function create_model_config_route(db: Database, directory: string) {
  const registry = open_provider_registry(directory);

  function resolve_model_choice(choice: z.infer<typeof model_choice>) {
    const provider = registry.get(choice.name);
    if (!provider) return { kind: "not_found" } as const;
    if (!provider.enabled) return { kind: "provider_disabled" } as const;
    const selection = resolve_provider_model(provider, choice);
    if (!selection) return { kind: "not_found" } as const;
    return are_model_parameters_supported(selection, selection) ? selection : { kind: "unsupported_model_parameters" } as const;
  }

  function get_dispatch_status(disabled: boolean, selection: ModelSelection | null, parameters: ModelParameters | null) {
    if (disabled) return { state: "disabled", failure_reason: null } as const;
    if (!selection) return { state: "unavailable", failure_reason: "NO_MODEL_SELECTED" } as const;
    const provider = selection.provider ? registry.get(selection.provider.name) :
      registry.list().find(entry => entry.credential_ref === selection.credential_ref);
    const failure_reason = get_provider_failure(provider, selection, parameters ?? selection);
    if (failure_reason) return { state: "unavailable", failure_reason } as const;
    return { state: "ready_for_new_runs", failure_reason: null } as const;
  }

  return async function route_model_config(request: ApiRequest) {
    const { pathname, method, has_query, signal } = request;
    if (has_query) reject_http(400, "INVALID_QUERY");
    if (method === "GET" && pathname === model_status_path) {
      const { disabled, ...config } = await db.execute("get_model_status", undefined, signal);
      return { status: 200, body: { kind: "model_config_status", ...config,
        ...get_dispatch_status(disabled, config.selection, config.parameters) } };
    }
    if (method === "GET" && pathname.startsWith(`${session_model_status_path}/`)) {
      const session_ref = pathname.slice(session_model_status_path.length + 1);
      const scope = session_preference_scope.safeParse({ kind: "session", session_ref });
      if (!scope.success) reject_http(404, "NOT_FOUND");
      const result = await db.execute("get_session_model_config", scope.data, signal);
      if (result.kind !== "session_model_status") reject_config_error(result.kind);
      const { disabled, parameters, ...config } = result;
      return { status: 200, body: { ...config, parameters, ...get_dispatch_status(disabled, config.effective.value,
        parameters && { timeout_ms: parameters.timeout_ms.value, max_tokens: parameters.max_tokens.value }) } };
    }
    if (method === "GET" && pathname === model_disable_preview_path) {
      return { status: 200, body: await db.execute("get_model_disable_preview", undefined, signal) };
    }
    if (method === "POST" && pathname === model_disable_path) {
      const change = await read_config_input(request, model_disable_change, "INVALID_MODEL_CHANGE");
      const result = await db.execute("apply_model_config", { action: "disable", change, request_id: get_request_id(request) }, signal);
      if (result.kind !== "model_config_applied") reject_config_error(result.kind);
      return { status: 200, body: result };
    }
    if (method !== "POST" || (pathname !== model_use_path && pathname !== `${model_use_path}/preview`)) reject_http(404, "NOT_FOUND");
    const confirmation = pathname === model_use_path ? await read_config_input(request, model_use_change, "INVALID_MODEL_CHANGE") : null;
    const { scope, choice } = confirmation ?? await read_config_input(request, model_use_input, "INVALID_MODEL_CHANGE");
    const target = choice && resolve_model_choice(choice);
    if (!confirmation) {
      if (target && "kind" in target) reject_config_error(target.kind);
      const result = scope.kind === "global" && target ? await db.execute("get_model_apply_preview", target, signal)
        : scope.kind === "session" ? await db.execute("get_session_model_preview", { scope, selection: target }, signal)
          : reject_http(400, "INVALID_MODEL_CHANGE");
      if (result.kind !== "model_apply_preview" && result.kind !== "session_model_preview") reject_config_error(result.kind);
      return { status: 200, body: { ...result, context_notice: model_context_notice[scope.kind] } };
    }
    const { scope: _, ...change } = confirmation;
    const request_id = get_request_id(request);
    const result = scope.kind === "global" && choice && target
      ? await db.execute("apply_model_config", { action: "apply", change: { ...change, choice }, target, request_id }, signal)
      : scope.kind === "session" ? await db.execute("apply_session_model_config", { scope, change, target, request_id }, signal)
        : reject_http(400, "INVALID_MODEL_CHANGE");
    if (result.kind !== "model_config_applied" && result.kind !== "session_model_config_applied") reject_config_error(result.kind);
    return { status: 200, body: result };
  };
}

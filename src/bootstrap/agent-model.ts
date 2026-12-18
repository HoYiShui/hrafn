import { createHash } from "node:crypto";
import type { z } from "zod";
import type { DatabaseSync } from "node:sqlite";
import { normalize_credential_base_url, open_agent_secret_store } from "../adapters/llm/model-credentials.js";
import { create_messages_client, default_messages_base_url, type ModelDispatch } from "../adapters/llm/messages.js";
import { are_model_parameters_supported, model_selection, type ModelSelection, type ModelTarget, type RunModelBinding } from "../contracts/model-config.js";
import { provider_test_timeout_ms, type provider_definition } from "../contracts/model-provider.js";
import { is_database_busy } from "../store/db-protocol.js";
import { get_pending_model_config, record_model_config_result_if_current } from "../store/model-config.js";
import { list_pending_session_models, record_session_model_result_if_current } from "../store/session-model-config.js";
import type { RoleConfig } from "./config.js";

type AgentConfig = Extract<RoleConfig, { kind: "agent" }>;
const default_timeout_ms = 30000;

export function has_model_credential(config: AgentConfig, selection: ModelSelection): boolean {
  if (!config.HRAFN_AGENT_SECRET_DIR) return false;
  try {
    const store = open_agent_secret_store(config.HRAFN_AGENT_SECRET_DIR);
    return store.get_credential_metadata(selection.credential_ref, selection.model).base_url === selection.base_url;
  } catch {
    return false;
  }
}

export function has_provider_credential(config: AgentConfig, provider: z.infer<typeof provider_definition>): boolean {
  if (!config.HRAFN_AGENT_SECRET_DIR) return false;
  try {
    const store = open_agent_secret_store(config.HRAFN_AGENT_SECRET_DIR);
    const identifiers = [provider.name, ...provider.models.map(({ model }) => model)].join("\0");
    return store.get_credential_metadata(provider.credential_ref, identifiers).base_url === provider.base_url;
  } catch {
    return false;
  }
}

export async function test_provider_model(config: AgentConfig, selection: ModelSelection, signal: AbortSignal, dispatch: ModelDispatch) {
  if (!config.HRAFN_AGENT_SECRET_DIR) return "unavailable" as const;
  const timeout = Math.min(selection.timeout_ms, provider_test_timeout_ms);
  const deadline = performance.now() + timeout;
  const request_model = create_messages_client(config, selection, timeout);
  const body = JSON.stringify({ model: selection.model, max_tokens: 1, messages: [{ role: "user", content: "Ping" }] });
  const result = await request_model(body, signal, () => !signal.aborted, "probe", dispatch);
  if (result.kind === "reply") return "passed" as const;
  if (result.kind === "unavailable") return "unavailable" as const;
  if (signal.aborted) return "unknown" as const;
  if (performance.now() >= deadline - 1) return "timeout" as const;
  return result.kind === "response_lost" ? "unknown" as const : "failed" as const;
}

function validate_model_candidate(config: AgentConfig, selection: ModelSelection, record: (result: "applied" | "failed") => void): void {
  const directory = config.HRAFN_AGENT_SECRET_DIR;
  if (directory) {
    let validated = false;
    try {
      const store = open_agent_secret_store(directory);
      store.with_credential_metadata(selection.credential_ref, selection.model, metadata => {
        validated = true;
        // Revocation and dispatch use the same credential lock. This write
        // compares the desired version again while the credential is authorized.
        record(metadata.base_url === selection.base_url ? "applied" : "failed");
      });
      return;
    } catch (error) {
      if (validated || is_database_busy(error)) throw error;
    }
  }
  record("failed");
}

export function apply_model_candidates_if_pending(db: DatabaseSync, config: AgentConfig): void {
  const global = get_pending_model_config(db);
  if (global) validate_model_candidate(config, global.selection, result => record_model_config_result_if_current(db, global.version, result));
  for (const candidate of list_pending_session_models(db)) {
    validate_model_candidate(config, candidate.selection,
      result => record_session_model_result_if_current(db, candidate.session_ref, candidate.version, result));
  }
}

export function get_startup_model(config: AgentConfig) {
  const { HRAFN_MODEL_CREDENTIAL_REF: ref, HRAFN_AGENT_SECRET_DIR: directory, LLM_MODEL: model } = config;
  if (ref && directory) {
    const { base_url } = open_agent_secret_store(directory).get_credential_metadata(ref, model);
    const selection = model_selection.parse({ protocol: "messages", model, base_url, credential_ref: ref,
      timeout_ms: config.LLM_TIMEOUT_MS ?? default_timeout_ms, max_tokens: config.ANTHROPIC_MAX_TOKENS ?? null });
    return { kind: "reference", selection } as const;
  }
  if (model && config.ANTHROPIC_API_KEY) {
    // Legacy mode remains local to Agent. Pin the destination fingerprint and call parameters.
    const base = config.ANTHROPIC_BASE_URL ?? default_messages_base_url;
    return { kind: "legacy", fingerprint: createHash("sha256").update(base).digest("hex"), model,
      parameters: { timeout_ms: config.LLM_TIMEOUT_MS ?? default_timeout_ms, max_tokens: config.ANTHROPIC_MAX_TOKENS ?? null } } as const;
  }
  return { kind: "unavailable" } as const;
}

type StartupModel = ReturnType<typeof get_startup_model>;

export function get_startup_model_target(config: AgentConfig, startup: StartupModel): ModelTarget | null {
  if (startup.kind === "unavailable") return null;
  if (startup.kind === "reference") return has_model_credential(config, startup.selection) ? startup.selection : null;
  const key = config.ANTHROPIC_API_KEY;
  if (!key || startup.model.includes(key)) return null;
  try {
    const base_url = normalize_credential_base_url(config.ANTHROPIC_BASE_URL ?? default_messages_base_url, key);
    return { protocol: "messages", model: startup.model, base_url, credential_ref: null, ...startup.parameters };
  } catch {
    return null;
  }
}

export function create_run_model(config: AgentConfig, startup: StartupModel, binding: RunModelBinding) {
  if (binding.kind === "managed" || binding.kind === "reference") {
    const { selection } = binding;
    const permitted_parameters = are_model_parameters_supported(selection, selection);
    return { model: selection.model, max_tokens: selection.max_tokens ?? undefined, timeout_ms: selection.timeout_ms,
      send: config.HRAFN_AGENT_SECRET_DIR && permitted_parameters ? create_messages_client(config, selection) : undefined,
      legacy: false, provider: selection.provider?.name };
  }
  if (binding.kind === "legacy" && startup.kind === "legacy" && startup.fingerprint === binding.fingerprint && config.LLM_MODEL) {
    const timeout_ms = binding.parameters?.timeout_ms ?? config.LLM_TIMEOUT_MS ?? default_timeout_ms;
    const max_tokens = binding.parameters ? binding.parameters.max_tokens ?? undefined : config.ANTHROPIC_MAX_TOKENS;
    return { model: binding.model ?? config.LLM_MODEL, max_tokens, timeout_ms,
      send: create_messages_client(config, undefined, timeout_ms), legacy: true };
  }
  return { model: "unavailable", max_tokens: undefined, timeout_ms: default_timeout_ms, send: undefined, legacy: false };
}

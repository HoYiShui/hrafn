import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { normalize_credential_base_url, open_agent_secret_store } from "../adapters/llm/model-credentials.js";
import { create_messages_client, default_messages_base_url } from "../adapters/llm/messages.js";
import { model_selection, type ModelSelection, type ModelTarget, type RunModelBinding } from "../contracts/model-config.js";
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
    return { model: selection.model, max_tokens: selection.max_tokens ?? undefined, timeout_ms: selection.timeout_ms,
      send: config.HRAFN_AGENT_SECRET_DIR ? create_messages_client(config, selection) : undefined, legacy: false };
  }
  if (binding.kind === "legacy" && startup.kind === "legacy" && startup.fingerprint === binding.fingerprint && config.LLM_MODEL) {
    const timeout_ms = binding.parameters?.timeout_ms ?? config.LLM_TIMEOUT_MS ?? default_timeout_ms;
    const max_tokens = binding.parameters ? binding.parameters.max_tokens ?? undefined : config.ANTHROPIC_MAX_TOKENS;
    return { model: binding.model ?? config.LLM_MODEL, max_tokens, timeout_ms,
      send: create_messages_client(config, undefined, timeout_ms), legacy: true };
  }
  return { model: "unavailable", max_tokens: undefined, timeout_ms: default_timeout_ms, send: undefined, legacy: false };
}

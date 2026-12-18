import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { request_id } from "../adapters/http/protocol.js";
import { are_model_parameters_supported, model_selection, model_target, session_model_change, session_model_input, session_model_preview,
  type ModelParameters, type ModelSelection, type ModelTarget, type RunModelBinding } from "../contracts/model-config.js";
import { session_preference_scope, type PreferenceScope } from "../contracts/preferences.js";
import { define_operation } from "./db-operation.js";
import { get_effective_model_config } from "./model-config.js";
import { get_provider_selection_error } from "./model-provider.js";
import { get_preference_session_error, get_preferences } from "./preferences.js";

type SessionScope = z.infer<typeof session_preference_scope>;
const resource = { resource: "session_messages_model", owner_role: "agent" } as const;
const apply_state = z.enum(["pending", "applied", "failed"]);

export function get_model_parameters(db: DatabaseSync, scope: PreferenceScope) {
  const state = get_preferences(db, scope);
  if (state.kind !== "preferences") return null;
  return { timeout_ms: state.effective.timeout_ms, max_tokens: state.effective.max_tokens };
}

export function resolve_model_parameters(parameters: ReturnType<typeof get_model_parameters>, defaults: ModelParameters,
  source: "global" | "session" | "default", source_version: number) {
  return {
    timeout_ms: parameters?.timeout_ms.value == null ? { value: defaults.timeout_ms, source, source_version } :
      { ...parameters.timeout_ms, value: parameters.timeout_ms.value },
    max_tokens: parameters?.max_tokens.value == null ? { value: defaults.max_tokens, source, source_version } : parameters.max_tokens,
  };
}

export function get_effective_session_model(db: DatabaseSync, scope: SessionScope) {
  const row = db.prepare(`SELECT version, selection_json FROM session_model_config_changes
    WHERE session_id=? AND apply_state='applied' ORDER BY version DESC LIMIT 1`).get(scope.session_ref);
  const selection = typeof row?.selection_json === "string" ? model_selection.parse(JSON.parse(row.selection_json)) : null;
  return { version: Number(row?.version ?? 0), selection };
}

function get_session_model_config(db: DatabaseSync, scope: SessionScope) {
  const error = get_preference_session_error(db, scope);
  if (error) return error;
  const row = db.prepare(`SELECT version, selection_json, apply_state FROM session_model_config_changes
    WHERE session_id=? ORDER BY version DESC LIMIT 1`).get(scope.session_ref);
  const global = get_effective_model_config(db);
  const current = get_effective_session_model(db, scope);
  const source: "session" | "default" | "global" = current.selection ? "session" : global.kind === "startup" ? "default" : "global";
  const globally_disabled = global.kind === "disabled";
  const effective = globally_disabled ? { value: null, source: "global" as const, source_version: global.version }
    : { value: current.selection ?? global.selection, source, source_version: current.selection ? current.version : global.version };
  const selection = typeof row?.selection_json === "string" ? model_selection.parse(JSON.parse(row.selection_json)) : null;
  const state = row ? apply_state.parse(row.apply_state) : "inherited" as const;
  return { kind: "session_model_config" as const, scope, desired_version: Number(row?.version ?? 0), effective_version: current.version,
    apply_state: state, explicit: selection, effective, globally_disabled, parameter_preferences: get_model_parameters(db, scope) };
}

function get_session_model_preview(db: DatabaseSync, scope: SessionScope, selection: ModelSelection | null,
  startup_target: ModelTarget | null) {
  const config = get_session_model_config(db, scope);
  if (config.kind !== "session_model_config") return config;
  const global = get_effective_model_config(db);
  const target = selection ? { value: selection, source: "session" as const, source_version: config.desired_version + 1 }
    : { value: global.kind === "startup" ? global.selection ?? startup_target : global.selection,
      source: global.kind === "startup" ? "default" as const : "global" as const, source_version: global.version };
  const conflict = config.globally_disabled && selection !== null ? "MODEL_DISABLED"
    : target.source === "default" && !target.value ? "STARTUP_TARGET_UNAVAILABLE" : null;
  const parameters = target.value && resolve_model_parameters(config.parameter_preferences, target.value, target.source, target.source_version);
  if (selection?.provider && !conflict) {
    const error = get_provider_selection_error(db, selection);
    if (error) return error;
    if (parameters && !are_model_parameters_supported(selection, { timeout_ms: parameters.timeout_ms.value, max_tokens: parameters.max_tokens.value })) {
      return { kind: "unsupported_model_parameters" } as const;
    }
  }
  const instance = db.prepare("SELECT id FROM conversation_scopes WHERE kind='general'").get()?.id;
  const preview_id = conflict ? null : createHash("sha256")
    .update(JSON.stringify([db.location(), instance, scope, config.desired_version, target, parameters])).digest("hex");
  return session_model_preview.parse({ kind: "session_model_preview", ...resource, scope,
    expected_version: config.desired_version, preview_id, selection, target, parameters,
    conflicts: conflict ? [conflict] : [],
    pending_confirmation: conflict ? [] : ["SESSION_MODEL_FOR_NEW_RUNS_WITH_AUTHORIZED_CONVERSATION_CONTEXT"],
  });
}

export function bind_model_parameters(db: DatabaseSync, scope: PreferenceScope, binding: RunModelBinding): RunModelBinding {
  const preferences = get_model_parameters(db, scope);
  if (binding.kind === "unavailable") return binding;
  if (binding.kind === "legacy") {
    if (!binding.parameters) return binding;
    const parameters = resolve_model_parameters(preferences, binding.parameters, "default", 0);
    return { ...binding, parameters: { timeout_ms: parameters.timeout_ms.value, max_tokens: parameters.max_tokens.value } };
  }
  const parameters = resolve_model_parameters(preferences, binding.selection, "default", 0);
  return { ...binding, selection: { ...binding.selection, timeout_ms: parameters.timeout_ms.value, max_tokens: parameters.max_tokens.value } };
}

export function list_pending_session_models(db: DatabaseSync) {
  return db.prepare(`SELECT c.session_id, c.version, c.selection_json FROM session_model_config_changes c
    JOIN trading_sessions s ON s.id=c.session_id AND s.status='active'
    WHERE c.apply_state='pending' AND c.version=(SELECT max(version) FROM session_model_config_changes WHERE session_id=c.session_id)
    AND NOT EXISTS (SELECT 1 FROM model_config_changes WHERE version=2)`).all().map(row => ({
    session_ref: String(row.session_id), version: Number(row.version), selection: model_selection.parse(JSON.parse(String(row.selection_json))),
  }));
}

export function record_session_model_result_if_current(db: DatabaseSync, session_ref: string, version: number,
  result: "applied" | "failed"): void {
  db.prepare(`UPDATE session_model_config_changes SET apply_state=CASE
    WHEN json_type(selection_json, '$.provider')='object' AND NOT EXISTS (
      SELECT 1 FROM model_providers WHERE version=1 AND name=json_extract(session_model_config_changes.selection_json, '$.provider.name')
    ) THEN 'failed' ELSE ? END
    WHERE session_id=? AND version=? AND apply_state='pending'
    AND version=(SELECT max(version) FROM session_model_config_changes WHERE session_id=?)
    AND EXISTS (SELECT 1 FROM trading_sessions WHERE id=? AND status='active')
    AND NOT EXISTS (SELECT 1 FROM model_config_changes WHERE version=2)`).run(result, session_ref, version, session_ref, session_ref);
}

const session_model_scope = { scope: session_preference_scope, startup_target: model_target.nullable() };

export const session_model_config_operations = {
  get_session_model_config: define_operation("read", session_preference_scope, get_session_model_config),
  get_session_model_preview: define_operation("read", session_model_input.extend(session_model_scope),
    (db, { scope, selection, startup_target }) => get_session_model_preview(db, scope, selection, startup_target)),
  apply_session_model_config: define_operation("write", z.strictObject({ ...session_model_scope, change: session_model_change, request_id }),
    (db, { scope, change, request_id, startup_target }) => {
      const fingerprint = createHash("sha256").update(JSON.stringify([scope, change])).digest("hex");
      const prior = db.prepare("SELECT version, fingerprint FROM session_model_config_changes WHERE request_id=?").get(request_id);
      if (prior) {
        if (prior.fingerprint !== fingerprint) return { kind: "idempotency_conflict" } as const;
        return { kind: "session_model_config_applied", scope, version: Number(prior.version) } as const;
      }
      const preview = get_session_model_preview(db, scope, change.selection, startup_target);
      if (preview.kind !== "session_model_preview") return preview;
      if (preview.expected_version !== change.expected_version) return { kind: "revision_conflict" } as const;
      if (preview.conflicts.includes("STARTUP_TARGET_UNAVAILABLE")) return { kind: "startup_target_unavailable" } as const;
      if (preview.preview_id !== change.preview_id) return { kind: "preview_conflict" } as const;
      const version = change.expected_version + 1;
      db.prepare(`INSERT INTO session_model_config_changes
        (session_id,version,expected_version,request_id,fingerprint,selection_json,changed_at,apply_state) VALUES (?,?,?,?,?,?,?,?)`)
        .run(scope.session_ref, version, change.expected_version, request_id, fingerprint,
          change.selection && JSON.stringify(change.selection), Date.now(), change.selection ? "pending" : "applied");
      return { kind: "session_model_config_applied", scope, version } as const;
    }),
};

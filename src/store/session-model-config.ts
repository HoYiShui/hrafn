import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { request_id } from "../adapters/http/protocol.js";
import { are_model_parameters_supported, model_selection, session_model_preview,
  type ModelParameters, type ModelSelection, type RunModelBinding } from "../contracts/model-config.js";
import { model_choice, provider_confirmation } from "../contracts/model-provider.js";
import { session_preference_scope, type PreferenceScope } from "../contracts/preferences.js";
import { define_operation } from "./db-operation.js";
import { get_effective_model_config, get_model_preview_id, model_choice_resolution } from "./model-config.js";
import { get_preference_session_error, get_preferences } from "./preferences.js";

type SessionScope = z.infer<typeof session_preference_scope>;
const resource = { resource: "session_messages_model", owner_role: "core" } as const;

function get_model_parameters(db: DatabaseSync, scope: PreferenceScope) {
  const state = get_preferences(db, scope);
  if (state.kind !== "preferences") return null;
  return { timeout_ms: state.effective.timeout_ms, max_tokens: state.effective.max_tokens };
}

function resolve_model_parameters(parameters: ReturnType<typeof get_model_parameters>, defaults: ModelParameters,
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

function get_session_model_version(db: DatabaseSync, scope: SessionScope): number {
  return Number(db.prepare("SELECT max(version) AS version FROM session_model_config_changes WHERE session_id=?")
    .get(scope.session_ref)?.version ?? 0);
}

function get_inherited_model(global: ReturnType<typeof get_effective_model_config>) {
  return { value: global.selection, source: global.kind === "startup" ? "default" as const : "global" as const, source_version: global.version };
}

function get_session_model_config(db: DatabaseSync, scope: SessionScope) {
  const error = get_preference_session_error(db, scope);
  if (error) return error;
  const global = get_effective_model_config(db);
  const current = get_effective_session_model(db, scope);
  const disabled = global.kind === "disabled";
  const effective = current.selection && !disabled
    ? { value: current.selection, source: "session" as const, source_version: current.version }
    : get_inherited_model(global);
  const parameters = effective.value && resolve_model_parameters(get_model_parameters(db, scope), effective.value,
    effective.source, effective.source_version);
  return { kind: "session_model_status" as const, ...resource, scope, disabled,
    version: get_session_model_version(db, scope), effective_version: current.version,
    explicit: current.selection, effective, parameters };
}

function get_session_model_preview(db: DatabaseSync, scope: SessionScope, selection: ModelSelection | null) {
  const error = get_preference_session_error(db, scope);
  if (error) return error;
  const version = get_session_model_version(db, scope);
  const global = get_effective_model_config(db);
  const conflict = global.kind === "disabled" && selection !== null;
  const target = selection ? { value: selection, source: "session" as const, source_version: version + 1 } : get_inherited_model(global);
  const parameters = target.value && resolve_model_parameters(get_model_parameters(db, scope), target.value, target.source, target.source_version);
  if (selection && parameters && !are_model_parameters_supported(selection, {
    timeout_ms: parameters.timeout_ms.value, max_tokens: parameters.max_tokens.value,
  })) return { kind: "unsupported_model_parameters" } as const;
  const preview_id = conflict ? null : get_model_preview_id(db, ["session", scope, version, target, parameters]);
  return session_model_preview.parse({ kind: "session_model_preview", ...resource, scope,
    expected_version: version, preview_id, selection, target, parameters,
    conflicts: conflict ? ["MODEL_DISABLED"] : [],
    pending_confirmation: conflict ? [] : ["SESSION_MODEL_FOR_NEW_RUNS_WITH_AUTHORIZED_CONVERSATION_CONTEXT"],
  });
}

export function bind_model_parameters(db: DatabaseSync, scope: PreferenceScope, binding: RunModelBinding): RunModelBinding {
  if (binding.kind === "unavailable" || binding.kind === "legacy") return binding;
  const parameters = resolve_model_parameters(get_model_parameters(db, scope), binding.selection, "default", 0);
  return { ...binding, selection: { ...binding.selection, timeout_ms: parameters.timeout_ms.value, max_tokens: parameters.max_tokens.value } };
}

export const session_model_config_operations = {
  get_session_model_config: define_operation("read", session_preference_scope, get_session_model_config),
  get_session_model_preview: define_operation("read", z.strictObject({ scope: session_preference_scope, selection: model_selection.nullable() }),
    (db, { scope, selection }) => get_session_model_preview(db, scope, selection)),
  apply_session_model_config: define_operation("write", z.strictObject({ scope: session_preference_scope, request_id,
    change: provider_confirmation.extend({ choice: model_choice.nullable() }), target: model_choice_resolution.nullable() }),
    (db, { scope, change, request_id, target }) => {
      const fingerprint = createHash("sha256").update(JSON.stringify([scope, change])).digest("hex");
      const prior = db.prepare("SELECT version, fingerprint FROM session_model_config_changes WHERE request_id=?").get(request_id);
      if (prior) {
        if (prior.fingerprint !== fingerprint) return { kind: "idempotency_conflict" } as const;
        return { kind: "session_model_config_applied", scope, version: Number(prior.version) } as const;
      }
      if (target && "kind" in target) return target;
      const preview = get_session_model_preview(db, scope, target);
      if (preview.kind !== "session_model_preview") return preview;
      if (preview.expected_version !== change.expected_version) return { kind: "revision_conflict" } as const;
      if (preview.preview_id !== change.preview_id) return { kind: "preview_conflict" } as const;
      const version = change.expected_version + 1;
      db.prepare(`INSERT INTO session_model_config_changes
        (session_id,version,expected_version,request_id,fingerprint,selection_json,changed_at,apply_state) VALUES (?,?,?,?,?,?,?,'applied')`)
        .run(scope.session_ref, version, change.expected_version, request_id, fingerprint, target && JSON.stringify(target), Date.now());
      return { kind: "session_model_config_applied", scope, version } as const;
    }),
};

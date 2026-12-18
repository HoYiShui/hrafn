import { z } from "zod";
import { messages_base_url, model_credential_ref } from "../adapters/llm/model-credentials.js";
import { config_status_path, effective_value, model_parameter_fields, session_preference_scope } from "./preferences.js";
import { model_name, provider_limits } from "./model-provider.js";

export const model_import_path = "/v1/config/import";
export const model_status_path = `${config_status_path}/model`;
export const model_status_header = "x-hrafn-model-status";
export const candidate_model_status = "candidate";
export const model_disable_path = "/v1/config/model/disable";
export const model_disable_preview_path = `${model_disable_path}/preview`;
export const model_apply_path = "/v1/config/model/apply";
export const model_apply_preview_path = `${model_apply_path}/preview`;
export const session_model_path = "/v1/config/model/session";
export const session_model_status_path = `${model_status_path}/session`;
export const startup_model_target_path = "/v1/config/model/startup-target";

export function is_model_management_path(pathname: string): boolean {
  return pathname === model_import_path || pathname === model_status_path || pathname === model_disable_path || pathname === startup_model_target_path ||
    pathname === model_apply_path || pathname === model_apply_preview_path || pathname === model_disable_preview_path ||
    pathname.startsWith(`${session_model_path}/`) || pathname.startsWith(`${session_model_status_path}/`);
}

export const model_selection = z.strictObject({
  protocol: z.literal("messages"),
  model: model_name,
  provider: provider_limits.optional(),
  base_url: messages_base_url.max(2048),
  credential_ref: model_credential_ref,
  timeout_ms: model_parameter_fields.timeout_ms,
  max_tokens: model_parameter_fields.max_tokens.nullable(),
});
export type ModelSelection = z.infer<typeof model_selection>;

export const model_target = model_selection.extend({ credential_ref: model_credential_ref.nullable() });
export type ModelTarget = z.infer<typeof model_target>;
export const startup_model_target_response = z.strictObject({ schema_version: z.literal(1), target: model_target.nullable() });

export function are_model_parameters_supported(selection: ModelSelection, parameters: ModelParameters): boolean {
  const { provider } = selection;
  return !provider || (parameters.timeout_ms <= provider.max_timeout_ms && parameters.max_tokens !== null &&
    parameters.max_tokens <= provider.max_tokens);
}

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const version = z.int().nonnegative();
export const model_import_change = z.strictObject({ confirmed: z.literal(true), expected_version: version, preview_id: digest });
export const model_disable_change = model_import_change.partial({ preview_id: true });
export const model_disable_preview = z.strictObject({
  kind: z.literal("model_disable_preview"), resource: z.literal("global_messages_model"), owner_role: z.literal("agent"),
  expected_version: version, preview_id: digest.nullable(), selection: model_selection.nullable(), effective_selection: model_selection.nullable(),
  conflicts: z.array(z.enum(["MODEL_NOT_MANAGED", "MODEL_DISABLED"])),
  pending_confirmation: z.array(z.literal("STOP_MESSAGES_DISPATCH_IN_ALL_SCOPES")),
});
export const model_apply_input = z.strictObject({ selection: model_selection });
export const model_apply_change = model_import_change.extend(model_apply_input.shape);
export const model_apply_preview = z.strictObject({
  kind: z.literal("model_apply_preview"), resource: z.literal("global_messages_model"), owner_role: z.literal("agent"),
  expected_version: version, preview_id: digest.nullable(), selection: model_selection,
  conflicts: z.array(z.enum(["MODEL_NOT_MANAGED", "MODEL_DISABLED"])),
  parameters: z.strictObject({ timeout_ms: model_parameter_fields.timeout_ms, max_tokens: model_parameter_fields.max_tokens.nullable() }).optional(),
  pending_confirmation: z.array(z.literal("GLOBAL_MODEL_FOR_NEW_RUNS_WITH_AUTHORIZED_CONVERSATION_CONTEXT")),
});
export const model_config_receipt = z.strictObject({ kind: z.literal("model_config_applied"), version: version.positive(),
  action: z.enum(["import", "disable", "apply"]) });

export const wait_for_model_runs_hint = "Resolve the cause of any paused model Run without a trusted credential reference. Once those Runs and any other active model Runs without a trusted reference have finished, rerun config import --dry-run.";

export const model_import_preview = z.strictObject({
  kind: z.literal("model_import_preview"), resource: z.literal("global_messages_model"), owner_role: z.literal("agent"),
  source: z.enum(["agent_startup_reference", "agent_startup_plaintext", "managed", "unavailable"]),
  expected_version: version, preview_id: digest.nullable(), selection: model_selection.nullable(),
  conflicts: z.array(z.enum(["MODEL_ALREADY_MANAGED", "CONVERT_PLAINTEXT_ON_AGENT", "AGENT_UNAVAILABLE",
    "AGENT_CREDENTIAL_UNAVAILABLE", "NO_STARTUP_MODEL", "ACTIVE_MODEL_RUNS_WITHOUT_REFERENCE"])),
  hint: z.string().optional(),
  pending_confirmation: z.array(z.literal("GLOBAL_MODEL_FOR_NEW_RUNS_WITH_AUTHORIZED_CONVERSATION_CONTEXT")),
  excluded_resources: z.tuple([z.literal("trading"), z.literal("channels")]),
});

export const model_config_status = z.strictObject({
  kind: z.literal("model_config_status"), resource: z.literal("global_messages_model"), owner_role: z.literal("agent"),
  source: z.enum(["agent_startup", "managed"]), desired_version: version, effective_version: version.nullable(),
  selection: model_selection.nullable(), effective_selection: model_selection.nullable(),
  apply_state: z.enum(["startup", "pending", "applied", "failed"]),
  apply_failure_reason: z.literal("AGENT_CREDENTIAL_UNAVAILABLE").nullable(),
  state: z.enum(["ready_for_new_runs", "disabled", "unavailable"]),
  failure_reason: z.enum(["AGENT_UNAVAILABLE", "AGENT_CREDENTIAL_UNAVAILABLE", "NO_STARTUP_MODEL", "PROVIDER_DISABLED", "UNSUPPORTED_MODEL_PARAMETERS"]).nullable(),
});

const candidate_model_status_response = model_config_status.extend({ schema_version: z.literal(1) });
const legacy_model_status_response = candidate_model_status_response.omit({
  effective_selection: true, apply_state: true, apply_failure_reason: true,
});
export const model_status_response = candidate_model_status_response.or(legacy_model_status_response);

const session_model_selection = { selection: model_selection.nullable() };
export const session_model_input = z.strictObject(session_model_selection);
export const session_model_change = model_import_change.extend(session_model_selection);
export const session_model_receipt = z.strictObject({ kind: z.literal("session_model_config_applied"),
  scope: session_preference_scope, version: version.positive() });
const model_parameters = z.strictObject({ timeout_ms: model_parameter_fields.timeout_ms, max_tokens: model_parameter_fields.max_tokens.nullable() });
const effective_model_parameters = z.strictObject({
  timeout_ms: effective_value(model_parameter_fields.timeout_ms), max_tokens: effective_value(model_parameter_fields.max_tokens.nullable()),
});
export type ModelParameters = z.infer<typeof model_parameters>;
export const session_model_status = z.strictObject({
  kind: z.literal("session_model_status"), resource: z.literal("session_messages_model"), owner_role: z.literal("agent"),
  scope: session_preference_scope, desired_version: version, effective_version: version,
  explicit: model_selection.nullable(), effective: effective_value(model_selection.nullable()),
  parameters: effective_model_parameters.nullable(),
  apply_state: z.enum(["inherited", "pending", "applied", "failed"]),
  apply_failure_reason: z.literal("AGENT_CREDENTIAL_UNAVAILABLE").nullable(),
  state: model_config_status.shape.state, failure_reason: model_config_status.shape.failure_reason,
});
export const session_model_preview = z.strictObject({
  kind: z.literal("session_model_preview"), resource: z.literal("session_messages_model"), owner_role: z.literal("agent"),
  scope: session_preference_scope, expected_version: version, preview_id: digest.nullable(),
  selection: model_selection.nullable(), target: effective_value(model_target.nullable()),
  parameters: effective_model_parameters.nullable(), conflicts: z.array(z.enum(["MODEL_DISABLED", "STARTUP_TARGET_UNAVAILABLE"])),
  pending_confirmation: z.array(z.literal("SESSION_MODEL_FOR_NEW_RUNS_WITH_AUTHORIZED_CONVERSATION_CONTEXT")),
});

export const startup_model_binding = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("reference"), selection: model_selection }),
  z.strictObject({ kind: z.literal("legacy"), fingerprint: digest, model: model_selection.shape.model.optional(), parameters: model_parameters.optional() }),
  z.strictObject({ kind: z.literal("unavailable") }),
]);
export const run_model_binding = z.union([startup_model_binding,
  z.strictObject({ kind: z.literal("managed"), version: version.positive(), selection: model_selection,
    scope: session_preference_scope.optional() }),
]);
export type RunModelBinding = z.infer<typeof run_model_binding>;

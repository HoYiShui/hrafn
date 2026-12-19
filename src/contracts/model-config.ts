import { z } from "zod";
import { messages_base_url, model_credential_ref } from "../adapters/llm/model-credentials.js";
import { config_preview_id, config_status_path, effective_value, model_parameter_fields, session_preference_scope } from "./preferences.js";
import { model_name, provider_confirmation, provider_limits } from "./model-provider.js";

export const model_status_path = `${config_status_path}/model`;
export const model_disable_path = "/v1/config/model/disable";
export const model_disable_preview_path = `${model_disable_path}/preview`;
export const session_model_status_path = `${model_status_path}/session`;

export function is_model_management_path(pathname: string): boolean {
  return pathname === model_status_path || pathname === model_disable_path || pathname === model_disable_preview_path ||
    pathname.startsWith(`${session_model_status_path}/`);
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

export function are_model_parameters_supported(selection: ModelSelection, parameters: ModelParameters): boolean {
  const { provider } = selection;
  return !provider || (parameters.timeout_ms <= provider.max_timeout_ms && parameters.max_tokens !== null &&
    parameters.max_tokens <= provider.max_tokens);
}

const version = z.int().nonnegative();
const model_parameters = z.strictObject({ timeout_ms: model_parameter_fields.timeout_ms, max_tokens: model_parameter_fields.max_tokens.nullable() });
const effective_model_parameters = z.strictObject({
  timeout_ms: effective_value(model_parameter_fields.timeout_ms), max_tokens: effective_value(model_parameter_fields.max_tokens.nullable()),
});
export type ModelParameters = z.infer<typeof model_parameters>;

const global_model_resource = { resource: z.literal("global_messages_model"), owner_role: z.literal("core") };
const session_model_resource = { resource: z.literal("session_messages_model"), owner_role: z.literal("core") };
const preview = { expected_version: version, preview_id: config_preview_id.nullable() };
const status = {
  version,
  effective_version: version,
  state: z.enum(["ready_for_new_runs", "disabled", "unavailable"]),
  failure_reason: z.enum(["NO_MODEL_SELECTED", "PROVIDER_UNAVAILABLE", "PROVIDER_DISABLED", "UNSUPPORTED_MODEL_PARAMETERS"]).nullable(),
};

export const model_disable_change = provider_confirmation;
export const model_disable_preview = z.strictObject({
  kind: z.literal("model_disable_preview"), ...global_model_resource, ...preview,
  selection: model_selection.nullable(),
  conflicts: z.array(z.enum(["MODEL_NOT_MANAGED", "MODEL_DISABLED"])),
  pending_confirmation: z.array(z.literal("STOP_MESSAGES_DISPATCH_IN_ALL_SCOPES")),
});
export const model_apply_preview = z.strictObject({
  kind: z.literal("model_apply_preview"), ...global_model_resource, ...preview,
  selection: model_selection, parameters: model_parameters,
  conflicts: z.array(z.literal("MODEL_DISABLED")),
  pending_confirmation: z.array(z.literal("GLOBAL_MODEL_FOR_NEW_RUNS_WITH_AUTHORIZED_CONVERSATION_CONTEXT")),
});
export const model_config_receipt = z.strictObject({ kind: z.literal("model_config_applied"), version: version.positive(),
  action: z.enum(["disable", "apply"]) });
export const model_config_status = z.strictObject({
  kind: z.literal("model_config_status"), ...global_model_resource, ...status,
  selection: model_selection.nullable(), parameters: model_parameters.nullable(),
});
export const model_status_response = model_config_status.extend({ schema_version: z.literal(1) });

export const session_model_receipt = z.strictObject({ kind: z.literal("session_model_config_applied"),
  scope: session_preference_scope, version: version.positive() });
export const session_model_status = z.strictObject({
  kind: z.literal("session_model_status"), ...session_model_resource, ...status,
  scope: session_preference_scope, explicit: model_selection.nullable(), effective: effective_value(model_selection.nullable()),
  parameters: effective_model_parameters.nullable(),
});
export const session_model_preview = z.strictObject({
  kind: z.literal("session_model_preview"), ...session_model_resource, ...preview,
  scope: session_preference_scope,
  selection: model_selection.nullable(), target: effective_value(model_selection.nullable()),
  parameters: effective_model_parameters.nullable(), conflicts: z.array(z.literal("MODEL_DISABLED")),
  pending_confirmation: z.array(z.literal("SESSION_MODEL_FOR_NEW_RUNS_WITH_AUTHORIZED_CONVERSATION_CONTEXT")),
});

export const startup_model_binding = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("reference"), selection: model_selection }),
  z.strictObject({ kind: z.literal("legacy"), fingerprint: config_preview_id, model: model_selection.shape.model.optional(), parameters: model_parameters.optional() }),
  z.strictObject({ kind: z.literal("unavailable") }),
]);
export const run_model_binding = z.union([startup_model_binding,
  z.strictObject({ kind: z.literal("managed"), version: version.positive(), selection: model_selection,
    scope: session_preference_scope.optional() }),
]);
export type RunModelBinding = z.infer<typeof run_model_binding>;

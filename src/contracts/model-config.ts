import { z } from "zod";
import { messages_base_url, model_credential_ref } from "../adapters/llm/model-credentials.js";
import { config_status_path } from "./preferences.js";

export const model_import_path = "/v1/config/import";
export const model_status_path = `${config_status_path}/model`;
export const model_status_header = "x-hrafn-model-status";
export const candidate_model_status = "candidate";
export const model_disable_path = "/v1/config/model/disable";
export const model_apply_path = "/v1/config/model/apply";
export const model_apply_preview_path = `${model_apply_path}/preview`;

export function is_model_management_path(pathname: string): boolean {
  return pathname === model_import_path || pathname === model_status_path || pathname === model_disable_path ||
    pathname === model_apply_path || pathname === model_apply_preview_path;
}

export const model_selection = z.strictObject({
  protocol: z.literal("messages"),
  model: z.string().min(1).max(256).refine(value => value.isWellFormed() && !value.includes("\0")),
  base_url: messages_base_url.max(2048),
  credential_ref: model_credential_ref,
  timeout_ms: z.int().positive().max(300000),
  max_tokens: z.int().positive().nullable(),
});
export type ModelSelection = z.infer<typeof model_selection>;

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const version = z.int().nonnegative();
export const model_import_change = z.strictObject({ confirmed: z.literal(true), expected_version: version, preview_id: digest });
export const model_disable_change = model_import_change.omit({ preview_id: true });
export const model_apply_input = z.strictObject({ selection: model_selection });
export const model_apply_change = model_import_change.extend(model_apply_input.shape);
export const model_apply_preview = z.strictObject({
  kind: z.literal("model_apply_preview"), resource: z.literal("global_messages_model"), owner_role: z.literal("agent"),
  expected_version: version, preview_id: digest.nullable(), selection: model_selection,
  conflicts: z.array(z.enum(["MODEL_NOT_MANAGED", "MODEL_DISABLED"])),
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
  failure_reason: z.enum(["AGENT_UNAVAILABLE", "AGENT_CREDENTIAL_UNAVAILABLE", "NO_STARTUP_MODEL"]).nullable(),
});

const candidate_model_status_response = model_config_status.extend({ schema_version: z.literal(1) });
const legacy_model_status_response = candidate_model_status_response.omit({
  effective_selection: true, apply_state: true, apply_failure_reason: true,
});
export const model_status_response = candidate_model_status_response.or(legacy_model_status_response);

export const startup_model_binding = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("reference"), selection: model_selection }),
  z.strictObject({ kind: z.literal("legacy"), fingerprint: digest }),
  z.strictObject({ kind: z.literal("unavailable") }),
]);
export const run_model_binding = z.union([startup_model_binding,
  z.strictObject({ kind: z.literal("managed"), version: version.positive(), selection: model_selection }),
]);
export type RunModelBinding = z.infer<typeof run_model_binding>;

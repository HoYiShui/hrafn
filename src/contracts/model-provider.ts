import { z } from "zod";
import { messages_base_url, model_credential_ref } from "../adapters/llm/model-credentials.js";
import { model_parameter_fields, preference_scope } from "./preferences.js";

export const provider_path = "/v1/config/providers";
export const model_catalog_path = "/v1/config/models";
export const model_use_path = `${model_catalog_path}/use`;

export function is_provider_management_path(pathname: string): boolean {
  return pathname === provider_path || pathname.startsWith(`${provider_path}/`) ||
    pathname === model_catalog_path || pathname.startsWith(`${model_catalog_path}/`);
}

export const provider_name = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/);
export const model_name = z.string().min(1).max(256).refine(value => value.isWellFormed() && !value.includes("\0"));
const version = z.int().nonnegative();
export const provider_limits = z.strictObject({ name: provider_name, max_tokens: model_parameter_fields.max_tokens,
  max_timeout_ms: model_parameter_fields.timeout_ms });
const catalog_model = z.strictObject({ model: model_name, max_tokens: model_parameter_fields.max_tokens,
  default_max_tokens: model_parameter_fields.max_tokens.optional(), max_timeout_ms: model_parameter_fields.timeout_ms.optional() });
export const provider_input = z.strictObject({ name: provider_name, protocol: z.literal("messages"),
  base_url: messages_base_url.max(2048).transform(value => new URL(value).href).pipe(z.string().max(2048)),
  credential_ref: model_credential_ref, timeout_ms: model_parameter_fields.timeout_ms,
  models: z.array(catalog_model).min(1).max(64).refine(models => new Set(models.map(({ model }) => model)).size === models.length),
});
export const provider_definition = provider_input.refine(({ timeout_ms, models }) => models.every(model =>
  (model.default_max_tokens ?? 1) <= model.max_tokens && timeout_ms <= (model.max_timeout_ms ?? 300000)));
export const provider_view = provider_input.extend({ version: version.positive(), enabled: z.boolean() });
export const provider_inventory = z.strictObject({ kind: z.literal("model_providers"), providers: z.array(provider_view) });
export const model_inventory = z.strictObject({ kind: z.literal("provider_models"), models: z.array(catalog_model.extend({
  provider: provider_name, enabled: z.boolean(), timeout_ms: model_parameter_fields.timeout_ms,
})) });
export const provider_selector = z.strictObject({ name: provider_name });
export const provider_test_input = provider_selector.extend({ model: model_name });
export const model_choice = z.strictObject({ name: provider_name, model: model_name, timeout_ms: model_parameter_fields.timeout_ms.optional(),
  max_tokens: model_parameter_fields.max_tokens.optional() });
export const model_use_input = z.strictObject({ scope: preference_scope, choice: model_choice.nullable() }).refine(({ scope, choice }) =>
  choice !== null || scope.kind === "session");
export const provider_confirmation = z.strictObject({ confirmed: z.literal(true), expected_version: version,
  preview_id: z.string().regex(/^[a-f0-9]{64}$/) });
export const provider_add_change = provider_input.extend(provider_confirmation.shape);
export const provider_disable_change = provider_selector.extend(provider_confirmation.shape);
export const provider_test_change = provider_test_input.extend(provider_confirmation.shape);
export const model_use_change = z.strictObject({ ...model_use_input.shape, ...provider_confirmation.shape })
  .refine(({ scope, choice }) => choice !== null || scope.kind === "session");
export const provider_preview = z.strictObject({ kind: z.literal("provider_preview"), action: z.enum(["add", "disable", "test"]),
  expected_version: version, preview_id: provider_confirmation.shape.preview_id, name: provider_name, protocol: z.literal("messages"),
  base_url: provider_input.shape.base_url, model: model_name.optional(), models: z.array(catalog_model).optional(),
  credential_ref: model_credential_ref.optional(), timeout_ms: model_parameter_fields.timeout_ms.optional(), notice: z.string() });
export const provider_receipt = z.strictObject({ kind: z.literal("provider_changed"), action: z.enum(["add", "disable"]), provider: provider_view });
export const provider_test_outcome = z.enum(["passed", "unavailable", "failed", "timeout", "unknown"]);
export const provider_test_receipt = z.strictObject({ kind: z.literal("provider_test"), name: provider_name, model: model_name,
  version: version.positive(), outcome: provider_test_outcome });

export const model_context_notice = {
  global: "New Runs inheriting this choice send their authorized context to this target. General can send current and pending inputs, prior General messages and tool results. Each Session can send only its own authorized context.",
  session: "New Runs in this Session can send its current and pending inputs, prior discussion and memory, system and Watch context, authorized account facts, and tool results to this target.",
} as const;
export const provider_test_notice = "One synthetic Messages request containing only the selected model, a one-token output limit, and the user text 'Ping'. No conversation context is sent.";
export const provider_test_timeout_ms = 1500;

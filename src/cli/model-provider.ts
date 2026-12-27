import { z } from "zod";
import { model_apply_preview, model_config_receipt, session_model_preview, session_model_receipt } from "../contracts/model-config.js";
import { model_catalog_path, model_inventory, model_use_change, model_use_input, model_use_path, provider_confirmation,
  provider_path, provider_preview, provider_test_input, provider_test_receipt } from "../contracts/model-provider.js";
import { build_config_request, parse_config_confirmation, parse_config_flags, parse_config_scope, revision_arg } from "./config-request.js";

const context_notice = { context_notice: z.string() };
export const provider_usage = {
  provider: "provider test <name> <model> <confirmation flags>",
  model: "model list\n  pnpm --silent hrafn model use <provider> <model> [--scope <global|session:id>] [--timeout-ms <n>] [--max-tokens <n>] <confirmation flags>\n  pnpm --silent hrafn model clear --scope session:<id> <confirmation flags>\n      Confirmation flags are --dry-run or --confirm --expected-version <n> --preview-id <id> --request-id <id>.",
};

export function parse_provider_options(command: "provider" | "model", args: string[]) {
  const [action, name, model] = args;
  const kind = "model-config";
  if (command === "model" && action === "list" && args.length === 1) return build_config_request(kind, model_catalog_path, model_inventory);
  if (command === "provider" ? action !== "test" : action !== "use" && action !== "clear") return;
  const select_model = action === "use";
  const positional_count = action === "test" || select_model ? 3 : 1;
  const values = parse_config_flags(args.slice(positional_count), {
    scope: { type: "string", multiple: true }, "timeout-ms": { type: "string", multiple: true },
    "max-tokens": { type: "string", multiple: true },
  });
  if (!values || (action === "test" && values.scope) || (!select_model && (values["timeout-ms"] || values["max-tokens"]))) return;
  const state = parse_config_confirmation(values);
  if (!state) return;
  const confirmation = state.kind === "confirm" ? provider_confirmation.parse(state.fields) : undefined;
  if (command === "provider") {
    const input = provider_test_input.parse({ name, model });
    const path = `${provider_path}/test`;
    return state.kind === "preview" ? build_config_request(kind, `${path}/preview`, provider_preview, { input })
      : build_config_request(kind, path, provider_test_receipt, { input: { ...input, ...confirmation }, id: state.id });
  }
  const scope = parse_config_scope(values.scope?.[0] ?? "global");
  if (!scope.success) return;
  const timeout = values["timeout-ms"]?.[0];
  const max_tokens = values["max-tokens"]?.[0];
  const choice = select_model ? { name, model, ...(timeout !== undefined && { timeout_ms: revision_arg.parse(timeout) }),
    ...(max_tokens !== undefined && { max_tokens: revision_arg.parse(max_tokens) }) } : null;
  const global = scope.data.kind === "global";
  if (state.kind === "preview") {
    const schema = global ? model_apply_preview.extend(context_notice) : session_model_preview.extend(context_notice);
    return build_config_request(kind, `${model_use_path}/preview`, schema, { input: model_use_input.parse({ scope: scope.data, choice }) });
  }
  const input = model_use_change.parse({ scope: scope.data, choice, ...confirmation });
  return build_config_request(kind, model_use_path, global ? model_config_receipt : session_model_receipt, { input, id: state.id });
}

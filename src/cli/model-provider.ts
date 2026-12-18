import { parseArgs } from "node:util";
import { z } from "zod";
import { request_id } from "../adapters/http/protocol.js";
import { model_apply_preview, model_config_receipt, session_model_preview, session_model_receipt } from "../contracts/model-config.js";
import { model_catalog_path, model_inventory, model_use_change, model_use_input, model_use_path, provider_confirmation, provider_inventory,
  provider_path, provider_preview, provider_receipt, provider_selector, provider_test_input, provider_test_receipt } from "../contracts/model-provider.js";
import { preference_scope } from "../contracts/preferences.js";

const integer_arg = z.string().regex(/^(0|[1-9][0-9]*)$/).transform(Number).pipe(z.int().nonnegative());
const context_notice = { context_notice: z.string() };
export const provider_usage = {
  provider: "provider list\n  pnpm --silent hrafn provider add <confirmation flags> < provider.json\n  pnpm --silent hrafn provider test <name> <model> <confirmation flags>\n  pnpm --silent hrafn provider disable <name> <confirmation flags>",
  model: "model list\n  pnpm --silent hrafn model use <provider> <model> [--scope <global|session:id>] [--timeout-ms <n>] [--max-tokens <n>] <confirmation flags>\n  pnpm --silent hrafn model clear --scope session:<id> <confirmation flags>\n      Confirmation flags are --dry-run or --confirm --expected-version <n> --preview-id <id> --request-id <id>.",
};

export function parse_provider_options(command: "provider" | "model", args: string[]) {
  const [action, name, model] = args;
  const kind = "model-config" as const;
  if (action === "list" && args.length === 1) {
    return command === "provider" ? { kind, path: provider_path, schema: provider_inventory }
      : { kind, path: model_catalog_path, schema: model_inventory };
  }
  if (command === "provider" ? !["add", "disable", "test"].includes(action ?? "") : !["use", "clear"].includes(action ?? "")) return;
  const select_model = action === "use";
  const scope_flags = select_model || action === "clear";
  const positional_count = action === "test" || select_model ? 3 : action === "disable" ? 2 : 1;
  const { values } = parseArgs({ args: args.slice(positional_count), options: {
    "dry-run": { type: "boolean", multiple: true }, confirm: { type: "boolean", multiple: true },
    "request-id": { type: "string", multiple: true }, "expected-version": { type: "string", multiple: true },
    "preview-id": { type: "string", multiple: true },
    scope: { type: "string", multiple: true }, "timeout-ms": { type: "string", multiple: true },
    "max-tokens": { type: "string", multiple: true },
  } });
  if (Object.values(values).some(entries => entries.length !== 1)) return;
  if ((!scope_flags && values.scope) || (!select_model && (values["timeout-ms"] || values["max-tokens"]))) return;
  const preview = values["dry-run"]?.[0] === true;
  let confirmation: z.infer<typeof provider_confirmation> | undefined;
  let id: string | undefined;
  if (preview) {
    if (values.confirm || values["request-id"] || values["expected-version"] || values["preview-id"]) return;
  } else {
    id = request_id.parse(values["request-id"]?.[0]);
    confirmation = provider_confirmation.parse({ confirmed: values.confirm?.[0],
      expected_version: integer_arg.parse(values["expected-version"]?.[0]), preview_id: values["preview-id"]?.[0] });
  }
  const suffix = preview ? "/preview" : "";
  if (command === "provider") {
    const schema = preview ? provider_preview : action === "test" ? provider_test_receipt : provider_receipt;
    const path = `${provider_path}/${action}${suffix}`;
    const options = { kind, path, schema, id };
    if (action === "add") return { ...options, provider_from_stdin: { confirmation } };
    const selector = action === "test" ? provider_test_input.parse({ name, model }) : provider_selector.parse({ name });
    return { ...options, body: JSON.stringify({ ...selector, ...confirmation }) };
  }
  const selector = values.scope?.[0] ?? "global";
  const scope = preference_scope.parse(selector === "global" ? { kind: "global" } :
    { kind: "session", session_ref: /^session:([^:]+)$/.exec(selector)?.[1] });
  const timeout = values["timeout-ms"]?.[0];
  const max_tokens = values["max-tokens"]?.[0];
  const choice = select_model ? { name, model, ...(timeout !== undefined && { timeout_ms: integer_arg.parse(timeout) }),
    ...(max_tokens !== undefined && { max_tokens: integer_arg.parse(max_tokens) }) } : null;
  const body = preview ? model_use_input.parse({ scope, choice }) : model_use_change.parse({ scope, choice, ...confirmation });
  const schema = scope.kind === "global" ? (preview ? model_apply_preview.extend(context_notice) : model_config_receipt)
    : (preview ? session_model_preview.extend(context_notice) : session_model_receipt);
  return { kind, path: `${model_use_path}${suffix}`, schema, id, body: JSON.stringify(body) };
}

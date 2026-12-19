import { z } from "zod";
import { is_local_messages_client_id } from "../adapters/llm/model-credentials.js";
import { are_model_parameters_supported, model_selection, type ModelParameters, type ModelSelection } from "../contracts/model-config.js";
import { provider_definition, provider_input, type model_choice } from "../contracts/model-provider.js";
import { open_private_json } from "./private-json.js";

export const provider_key = z.string().min(1).max(4096).regex(/^[!-~]+$/);
export const provider_record = provider_input.extend({
  api_key: provider_key, version: z.int().positive(), enabled: z.boolean(),
}).refine(({ api_key, version, enabled, ...definition }) => {
  if (!provider_definition.safeParse(definition).success) return false;
  if (is_local_messages_client_id(definition.base_url, api_key)) return true;
  const address = definition.base_url.replace(/%([0-9a-f]{2})/gi, (_, byte: string) => String.fromCharCode(parseInt(byte, 16)));
  return ![address, definition.base_url, definition.name, ...definition.models.map(m => m.model)]
    .some(value => value.includes(api_key));
});
type ProviderRecord = z.infer<typeof provider_record>;
export type Provider = Omit<ProviderRecord, "api_key">;

export function resolve_provider_model(provider: Provider, choice: z.infer<typeof model_choice>): ModelSelection | undefined {
  const model = provider.models.find(entry => entry.model === choice.model);
  if (!model || provider.name !== choice.name) return;
  return model_selection.parse({ protocol: provider.protocol, model: model.model, base_url: provider.base_url,
    credential_ref: provider.credential_ref, timeout_ms: choice.timeout_ms ?? provider.timeout_ms,
    max_tokens: choice.max_tokens ?? model.default_max_tokens ?? Math.min(model.max_tokens, 1024),
    provider: { name: provider.name, max_tokens: model.max_tokens, max_timeout_ms: model.max_timeout_ms ?? 300000 } });
}

export function get_provider_failure(provider: Provider | undefined, selection: ModelSelection, parameters: ModelParameters) {
  if (!provider || provider.credential_ref !== selection.credential_ref || provider.base_url !== selection.base_url ||
      provider.protocol !== selection.protocol) return "PROVIDER_UNAVAILABLE" as const;
  if (!provider.enabled) return "PROVIDER_DISABLED" as const;
  const entry = provider.models.find(m => m.model === selection.model);
  if (!entry) return "PROVIDER_UNAVAILABLE" as const;
  if (!are_model_parameters_supported(selection, parameters) || parameters.timeout_ms > (entry.max_timeout_ms ?? 300000)
    || (parameters.max_tokens ?? 0) > entry.max_tokens) return "UNSUPPORTED_MODEL_PARAMETERS" as const;
  return null;
}

export function open_provider_registry(directory: string) {
  const files = open_private_json(directory, "provider");

  function read(name: string) {
    const raw = files.get(name);
    if (raw === undefined) return;
    const record = provider_record.safeParse(raw);
    if (!record.success || record.data.name !== name) throw new Error("Invalid provider");
    return record.data;
  }

  function get(name: string): Provider | undefined {
    const record = read(name);
    if (!record) return;
    const { api_key, ...provider } = record;
    return provider;
  }

  function list(): Provider[] {
    return files.list().flatMap(name => get(name) ?? []);
  }

  function get_invocation_target(selection: ModelSelection) {
    const name = selection.provider?.name ?? list().find(entry => entry.credential_ref === selection.credential_ref)?.name;
    const record = name && read(name);
    if (!record || get_provider_failure(record, selection, selection)) return;
    return { api_key: record.api_key, base_url: record.base_url, protocol: record.protocol };
  }

  return { get, list, get_invocation_target };
}

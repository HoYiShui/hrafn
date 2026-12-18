import { createHash } from "node:crypto";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { z } from "zod";
import { request_id } from "../adapters/http/protocol.js";
import { are_model_parameters_supported, model_selection, type ModelSelection } from "../contracts/model-config.js";
import { model_choice, provider_add_change, provider_definition, provider_disable_change, provider_name, provider_receipt,
  provider_selector, provider_test_change, provider_test_input, provider_test_notice, provider_test_receipt,
  provider_test_timeout_ms, type provider_preview } from "../contracts/model-provider.js";
import { define_operation } from "./db-operation.js";

type Provider = z.infer<typeof provider_definition>;
type Choice = z.infer<typeof model_choice>;
type Receipt = z.infer<typeof provider_receipt> | z.infer<typeof provider_test_receipt>;
const provider_edit = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("add"), change: provider_add_change, request_id }),
  z.strictObject({ action: z.literal("disable"), change: provider_disable_change, request_id }),
  z.strictObject({ action: z.literal("test"), change: provider_test_change, request_id }),
]);
type ProviderEdit = z.infer<typeof provider_edit>;

function digest(input: unknown): string {
  return createHash("sha256").update(JSON.stringify(input)).digest("hex");
}

function parse_provider(row: Record<string, SQLOutputValue>) {
  const version = Number(row.version);
  const definition = provider_definition.parse(JSON.parse(String(row.definition_json)));
  return { ...definition, version, enabled: version === 1 };
}

function get_provider(db: DatabaseSync, name: string) {
  const row = db.prepare("SELECT definition_json, version FROM model_providers WHERE name=?").get(name);
  return row && parse_provider(row);
}

function list_providers(db: DatabaseSync) {
  return db.prepare("SELECT definition_json, version FROM model_providers ORDER BY name").all().map(parse_provider);
}

export function is_provider_enabled(db: DatabaseSync, name: string): boolean {
  return db.prepare("SELECT 1 FROM model_providers WHERE name=? AND version=1").get(name) !== undefined;
}

function resolve_provider_model(db: DatabaseSync, choice: Choice) {
  const provider = get_provider(db, choice.name);
  const model = provider?.models.find(entry => entry.model === choice.model);
  if (!provider || !model) return null;
  const selection = model_selection.parse({ protocol: provider.protocol, model: model.model, base_url: provider.base_url,
    credential_ref: provider.credential_ref, timeout_ms: choice.timeout_ms ?? provider.timeout_ms,
    max_tokens: choice.max_tokens ?? model.default_max_tokens ?? Math.min(model.max_tokens, 1024),
    provider: { name: provider.name, max_tokens: model.max_tokens, max_timeout_ms: model.max_timeout_ms ?? 300000 } });
  return { selection, enabled: provider.enabled };
}

export function get_provider_selection_error(db: DatabaseSync, selection: ModelSelection) {
  const { provider } = selection;
  if (!provider) return null;
  const entry = resolve_provider_model(db, { name: provider.name, model: selection.model, timeout_ms: selection.timeout_ms,
    max_tokens: selection.max_tokens ?? undefined });
  if (!entry) return { kind: "not_found" } as const;
  if (!entry.enabled) return { kind: "provider_disabled" } as const;
  if (JSON.stringify(entry.selection) !== JSON.stringify(model_selection.parse(selection)) ||
    !are_model_parameters_supported(selection, selection)) return { kind: "unsupported_model_parameters" } as const;
  return null;
}

function build_provider_preview(db: DatabaseSync, action: "add" | "disable" | "test", provider: Provider, expected_version: number,
  model?: string): z.infer<typeof provider_preview> {
  const instance = db.prepare("SELECT id FROM conversation_scopes WHERE kind='general'").get()?.id;
  const notice = action === "add" ? "Register this Messages target and model catalog." : action === "disable"
    ? "Existing selections will be unavailable. Requests already sent may finish." : provider_test_notice;
  return { kind: "provider_preview", action, expected_version, preview_id: digest([db.location(), instance, action, expected_version, provider, model]),
    name: provider.name, protocol: provider.protocol, base_url: provider.base_url, notice,
    ...(action === "add" && { models: provider.models, timeout_ms: provider.timeout_ms, credential_ref: provider.credential_ref }),
    ...(model && { model, timeout_ms: Math.min(provider.timeout_ms, provider_test_timeout_ms) }) };
}

function get_provider_add_preview(db: DatabaseSync, provider: Provider) {
  return get_provider(db, provider.name) ? { kind: "revision_conflict" } as const : build_provider_preview(db, "add", provider, 0);
}

function get_provider_action_preview(db: DatabaseSync, action: "disable" | "test", name: string, model?: string) {
  const provider = get_provider(db, name);
  if (!provider || (model && !provider.models.some(entry => entry.model === model))) return { kind: "not_found" } as const;
  if (!provider.enabled) return { kind: "provider_disabled" } as const;
  return build_provider_preview(db, action, provider, provider.version, model);
}

function get_request_fingerprint(edit: ProviderEdit) {
  return digest([edit.action, edit.change]);
}

function get_provider_receipt(db: DatabaseSync, edit: ProviderEdit) {
  const row = db.prepare("SELECT fingerprint, receipt_json FROM model_provider_requests WHERE request_id=?").get(edit.request_id);
  if (!row) return null;
  if (row.fingerprint !== get_request_fingerprint(edit)) return { kind: "idempotency_conflict" } as const;
  return provider_receipt.or(provider_test_receipt).parse(JSON.parse(String(row.receipt_json)));
}

function record_provider_receipt(db: DatabaseSync, edit: ProviderEdit, receipt: Receipt) {
  db.prepare("INSERT INTO model_provider_requests (request_id,provider_name,fingerprint,action,receipt_json) VALUES (?,?,?,?,?)")
    .run(edit.request_id, edit.change.name, get_request_fingerprint(edit), edit.action, JSON.stringify(receipt));
  return receipt;
}

function apply_provider_change(db: DatabaseSync, edit: ProviderEdit) {
  const prior = get_provider_receipt(db, edit);
  if (prior) return prior;
  const { action, change } = edit;
  const { confirmed: _confirmed, expected_version, preview_id, ...target } = change;
  const provider = action === "add" ? provider_definition.parse(target) : null;
  const preview = provider ? get_provider_add_preview(db, provider) : get_provider_action_preview(db,
    action === "test" ? "test" : "disable", change.name, edit.action === "test" ? edit.change.model : undefined);
  if (preview.kind !== "provider_preview") return preview;
  if (preview.expected_version !== expected_version) return { kind: "revision_conflict" } as const;
  if (preview.preview_id !== preview_id) return { kind: "preview_conflict" } as const;
  if (edit.action === "test") {
    const { name, model } = edit.change;
    const receipt = { kind: "provider_test", name, model, version: expected_version, outcome: "unknown" } as const;
    const resolved = resolve_provider_model(db, { name, model });
    if (!resolved) return { kind: "not_found" } as const;
    record_provider_receipt(db, edit, receipt);
    return { kind: "provider_test_claimed", receipt, selection: resolved.selection } as const;
  }
  if (provider) {
    db.prepare("INSERT INTO model_providers (name,definition_json,version) VALUES (?,?,1)").run(provider.name, JSON.stringify(provider));
  } else {
    db.prepare("UPDATE model_providers SET version=2 WHERE name=?").run(change.name);
  }
  return record_provider_receipt(db, edit, provider_receipt.parse({ kind: "provider_changed", action, provider: get_provider(db, change.name) }));
}

export const model_provider_operations = {
  list_model_providers: define_operation("read", z.undefined(), db => ({ kind: "model_providers" as const, providers: list_providers(db) })),
  list_provider_models: define_operation("read", z.undefined(), db => ({ kind: "provider_models" as const,
    models: list_providers(db).flatMap(({ models, name, enabled, timeout_ms }) => models.map(model => ({ ...model, provider: name, enabled, timeout_ms }))) })),
  resolve_provider_model: define_operation("read", model_choice, resolve_provider_model),
  is_model_provider_enabled: define_operation("read", provider_name, is_provider_enabled),
  get_provider_add_preview: define_operation("read", provider_definition, get_provider_add_preview),
  get_provider_disable_preview: define_operation("read", provider_selector, (db, { name }) => get_provider_action_preview(db, "disable", name)),
  get_provider_test_preview: define_operation("read", provider_test_input, (db, { name, model }) => get_provider_action_preview(db, "test", name, model)),
  get_provider_receipt: define_operation("read", provider_edit, get_provider_receipt),
  apply_provider_change: define_operation("write", provider_edit, apply_provider_change),
  record_provider_test_result: define_operation("write", z.strictObject({ request_id, receipt: provider_test_receipt }),
    (db, { request_id, receipt }) => {
      if (receipt.outcome !== "unknown") db.prepare("UPDATE model_provider_requests SET receipt_json=? WHERE request_id=? AND action='test'")
        .run(JSON.stringify(receipt), request_id);
      return null;
    }),
};

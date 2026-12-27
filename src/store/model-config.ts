import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { request_id } from "../adapters/http/protocol.js";
import { are_model_parameters_supported, model_disable_change, model_selection, run_model_binding,
  type ModelSelection, type RunModelBinding } from "../contracts/model-config.js";
import { model_choice, provider_confirmation } from "../contracts/model-provider.js";
import { define_operation } from "./db-operation.js";
import { get_preferences } from "./preferences.js";

const unavailable = { kind: "unavailable" } as const;
const resource = { resource: "global_messages_model", owner_role: "core" } as const;
const global_scope = { kind: "global" } as const;

export function get_effective_model_config(db: DatabaseSync) {
  const row = db.prepare(`SELECT version, action, selection_json FROM model_config_history
    WHERE apply_state='applied' ORDER BY version DESC LIMIT 1`).get();
  if (!row) return { version: 0, kind: "startup", selection: null } as const;
  if (row.action === "disable") return { version: Number(row.version), kind: "disabled", selection: null } as const;
  return { version: Number(row.version), kind: "managed", selection: model_selection.parse(JSON.parse(String(row.selection_json))) } as const;
}

export function bind_run_model(db: DatabaseSync, run_ref: string, has_started: boolean,
  candidate: () => RunModelBinding): RunModelBinding {
  const prior = db.prepare("SELECT binding_json FROM run_model_bindings WHERE run_id=?").get(run_ref);
  if (prior) return run_model_binding.parse(JSON.parse(String(prior.binding_json)));
  // A Run that already started needs its original destination snapshot.
  const binding = has_started ? unavailable : candidate();
  db.prepare("INSERT INTO run_model_bindings (run_id, binding_json) VALUES (?,?)").run(run_ref, JSON.stringify(binding));
  return binding;
}

function get_model_config_version(db: DatabaseSync): number {
  return Number(db.prepare("SELECT max(version) AS version FROM model_config_history").get()?.version ?? 0);
}

function get_global_model_parameters(db: DatabaseSync, selection: ModelSelection) {
  const preferences = get_preferences(db, global_scope);
  return {
    timeout_ms: (preferences.kind === "preferences" ? preferences.effective.timeout_ms.value : null) ?? selection.timeout_ms,
    max_tokens: (preferences.kind === "preferences" ? preferences.effective.max_tokens.value : null) ?? selection.max_tokens,
  };
}

export function get_model_preview_id(db: DatabaseSync, payload: unknown): string {
  const instance = db.prepare("SELECT id FROM conversation_scopes WHERE kind='general' ORDER BY rowid LIMIT 1").get()?.id;
  return createHash("sha256").update(JSON.stringify([db.location(), instance, payload])).digest("hex");
}

function get_model_disable_preview(db: DatabaseSync) {
  const config = get_effective_model_config(db);
  const version = get_model_config_version(db);
  const conflict = config.kind === "disabled" ? "MODEL_DISABLED" : version === 0 ? "MODEL_NOT_MANAGED" : null;
  return { kind: "model_disable_preview", ...resource, expected_version: version,
    preview_id: conflict ? null : get_model_preview_id(db, ["disable", version, config]),
    selection: config.selection, conflicts: conflict ? [conflict] : [],
    pending_confirmation: conflict ? [] : ["STOP_MESSAGES_DISPATCH_IN_ALL_SCOPES"],
  } as const;
}

function get_model_apply_preview(db: DatabaseSync, selection: ModelSelection) {
  const version = get_model_config_version(db);
  const disabled = get_effective_model_config(db).kind === "disabled";
  const parameters = get_global_model_parameters(db, selection);
  if (!are_model_parameters_supported(selection, parameters)) return { kind: "unsupported_model_parameters" } as const;
  return { kind: "model_apply_preview", ...resource, expected_version: version,
    preview_id: disabled ? null : get_model_preview_id(db, ["apply", version, selection, parameters]),
    selection, parameters, conflicts: disabled ? ["MODEL_DISABLED"] : [],
    pending_confirmation: disabled ? [] : ["GLOBAL_MODEL_FOR_NEW_RUNS_WITH_AUTHORIZED_CONVERSATION_CONTEXT"],
  } as const;
}

export const model_choice_resolution = model_selection.or(
  z.strictObject({ kind: z.enum(["not_found", "provider_disabled", "unsupported_model_parameters"]) }),
);

const config_edit = z.discriminatedUnion("action", [
  z.strictObject({ request_id, action: z.literal("apply"), change: provider_confirmation.extend({ choice: model_choice }), target: model_choice_resolution }),
  z.strictObject({ request_id, action: z.literal("disable"), change: model_disable_change }),
]);

export const model_config_operations = {
  get_model_status: define_operation("read", z.undefined(), db => {
    const config = get_effective_model_config(db);
    return { ...resource, version: get_model_config_version(db), effective_version: config.version, disabled: config.kind === "disabled",
      selection: config.selection, parameters: config.selection && get_global_model_parameters(db, config.selection) };
  }),
  get_model_disable_preview: define_operation("read", z.undefined(), get_model_disable_preview),
  get_model_apply_preview: define_operation("read", model_selection, get_model_apply_preview),
  apply_model_config: define_operation("write", config_edit, (db, edit) => {
    const { action, change, request_id } = edit;
    const fingerprint = createHash("sha256").update(JSON.stringify([action, change])).digest("hex");
    const prior = db.prepare("SELECT receipt_version, fingerprint FROM model_config_history WHERE request_id=?").get(request_id);
    if (prior) {
      if (prior.fingerprint !== fingerprint) return { kind: "idempotency_conflict" } as const;
      return { kind: "model_config_applied", version: Number(prior.receipt_version), action } as const;
    }
    if (get_model_config_version(db) !== change.expected_version) return { kind: "revision_conflict" } as const;
    if (action === "apply" && "kind" in edit.target) return edit.target;
    const selection = action === "apply" ? model_selection.parse(edit.target) : null;
    const preview = selection ? get_model_apply_preview(db, selection) : get_model_disable_preview(db);
    if (preview.kind === "unsupported_model_parameters") return preview;
    if (preview.preview_id !== change.preview_id) return { kind: "preview_conflict" } as const;
    const version = change.expected_version + 1;
    const stored_action = version === 1 ? "import" : action;
    db.prepare(`INSERT INTO model_config_updates
      (version, expected_version, request_id, fingerprint, action, selection_json, changed_at, apply_state)
      VALUES (?,?,?,?,?,?,?,'applied')`)
      .run(version, change.expected_version, request_id, fingerprint, stored_action, selection && JSON.stringify(selection), Date.now());
    return { kind: "model_config_applied", version, action } as const;
  }),
};

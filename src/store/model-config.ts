import { createHash } from "node:crypto";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { z } from "zod";
import { request_id } from "../adapters/http/protocol.js";
import { are_model_parameters_supported, model_apply_change, model_disable_change, model_import_change, model_selection, run_model_binding,
  type ModelSelection, type RunModelBinding } from "../contracts/model-config.js";
import { define_operation } from "./db-operation.js";
import { get_provider_selection_error, is_provider_enabled } from "./model-provider.js";
import { get_preferences } from "./preferences.js";

const unavailable = { kind: "unavailable" } as const;
const startup_config = { version: 0, kind: "startup", apply_state: "startup" } as const;
const apply_state = z.enum(["pending", "applied", "failed"]);

function get_model_selection(value: unknown): ModelSelection {
  return model_selection.parse(JSON.parse(String(value)));
}

function parse_model_config(row: Record<string, SQLOutputValue> | undefined) {
  if (!row) return startup_config;
  const version = Number(row.version);
  if (row.action === "disable") return { version, kind: "disabled", apply_state: "applied" } as const;
  return { version, kind: "managed", selection: get_model_selection(row.selection_json), apply_state: apply_state.parse(row.apply_state) } as const;
}

function get_model_config(db: DatabaseSync) {
  return parse_model_config(db.prepare(`SELECT version, action, selection_json, apply_state
    FROM model_config_history ORDER BY version DESC LIMIT 1`).get());
}

function get_legacy_model_config(db: DatabaseSync) {
  const config = parse_model_config(db.prepare(`SELECT version, action, selection_json, 'applied' AS apply_state
    FROM model_config_changes ORDER BY version DESC LIMIT 1`).get());
  return { ...config, effective: { version: config.version, kind: config.kind,
    selection: config.kind === "managed" ? config.selection : null } };
}

export function has_model_config(db: DatabaseSync): boolean {
  return db.prepare("SELECT 1 FROM model_config_changes LIMIT 1").get() !== undefined ||
    db.prepare("SELECT 1 FROM model_config_updates LIMIT 1").get() !== undefined;
}

export function get_effective_model_config(db: DatabaseSync) {
  const row = db.prepare(`SELECT version, action, selection_json, apply_state FROM model_config_history
    WHERE apply_state='applied' OR version=1 ORDER BY version DESC LIMIT 1`).get();
  if (!row) return { version: 0, kind: "startup", selection: null } as const;
  if (row.action === "disable") return { version: Number(row.version), kind: "disabled", selection: null } as const;
  const selection = get_model_selection(row.selection_json);
  // The pending import was already in use at startup. Pin its reference while
  // applying it, so a restart cannot substitute a different startup target.
  if (row.apply_state !== "applied") return { version: 0, kind: "startup", selection: selection.provider ? null : selection } as const;
  return { version: Number(row.version), kind: "managed", selection } as const;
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

function has_active_model_runs_without_reference(db: DatabaseSync): boolean {
  // Conversation drivers create Runs before the first model step. Background Jobs have no run_id.
  const active = db.prepare(`SELECT b.binding_json FROM agent_runs r
    LEFT JOIN run_model_bindings b ON b.run_id=r.id WHERE r.status IN ('queued','running')`);
  for (const { binding_json } of active.iterate()) {
    if (typeof binding_json !== "string") return true;
    const binding = run_model_binding.safeParse(JSON.parse(binding_json));
    if (!binding.success || (binding.data.kind !== "reference" && binding.data.kind !== "managed")) return true;
  }
  return false;
}

const config_request = z.discriminatedUnion("action", [
  z.strictObject({ request_id, change: model_import_change, action: z.literal("import") }),
  z.strictObject({ request_id, change: model_disable_change, action: z.literal("disable") }),
  z.strictObject({ request_id, change: model_apply_change, action: z.literal("apply") }),
]);
type ConfigRequest = z.infer<typeof config_request>;

function get_model_preview_id(db: DatabaseSync, source: "agent_startup_reference" | "managed_candidate" | "disable", version: number,
  selection: ModelSelection | null): string {
  // Core creates a stable General scope for each database before serving management requests.
  const general_scope = z.string().parse(db.prepare("SELECT id FROM conversation_scopes WHERE kind='general'").get()?.id);
  return createHash("sha256").update(JSON.stringify([source, db.location(), general_scope, version, selection && model_selection.parse(selection)])).digest("hex");
}

function get_request_fingerprint({ action, change }: ConfigRequest) {
  const identity = [action, change.expected_version, "preview_id" in change ? change.preview_id : null];
  return createHash("sha256").update(JSON.stringify(action === "apply" ? [...identity, change.selection] : identity)).digest("hex");
}

function get_model_config_confirmation(db: DatabaseSync, request: ConfigRequest) {
  const prior = db.prepare("SELECT receipt_version, fingerprint FROM model_config_history WHERE request_id=?").get(request.request_id);
  if (prior) {
    if (prior.fingerprint !== get_request_fingerprint(request)) return { kind: "idempotency_conflict" } as const;
    return { kind: "model_config_applied", version: Number(prior.receipt_version), action: request.action } as const;
  }
  const { action, change } = request;
  const { version, kind } = get_model_config(db);
  const first_named_selection = action === "apply" && request.change.selection.provider !== undefined && kind === "startup";
  if (version !== change.expected_version || (!first_named_selection && kind !== (action === "import" ? "startup" : "managed"))) {
    return { kind: "revision_conflict" } as const;
  }
  if (action === "import" && has_active_model_runs_without_reference(db)) {
    return { kind: "active_model_runs_without_reference" } as const;
  }
  return null;
}

export function get_pending_model_config(db: DatabaseSync) {
  const row = db.prepare(`SELECT version, selection_json FROM model_config_updates
    WHERE version=(SELECT max(version) FROM model_config_history) AND apply_state='pending'`).get();
  return row ? { version: Number(row.version), selection: get_model_selection(row.selection_json) } : null;
}

export function record_model_config_result_if_current(db: DatabaseSync, version: number, result: "applied" | "failed"): boolean {
  // Recheck the saved candidate's provider in the same write that settles it.
  return db.prepare(`UPDATE model_config_updates SET apply_state=CASE
    WHEN json_type(selection_json, '$.provider')='object' AND NOT EXISTS (
      SELECT 1 FROM model_providers WHERE version=1 AND name=json_extract(model_config_updates.selection_json, '$.provider.name')
    ) THEN 'failed' ELSE ? END
    WHERE version=? AND apply_state='pending' AND version=(SELECT max(version) FROM model_config_history)`)
    .run(result, version).changes === 1;
}

export function dispatch_run_model(db: DatabaseSync, legacy: boolean, handoff: () => Promise<Response>, provider?: string): Promise<Response> | undefined {
  // The same write lock orders import/disable and the synchronous call to native fetch.
  // This dedicated connection has no busy timeout and the transaction performs no writes.
  db.exec("BEGIN IMMEDIATE");
  try {
    if (db.prepare("SELECT 1 FROM model_config_changes WHERE version=2").get()) return undefined;
    if (provider !== undefined && !is_provider_enabled(db, provider)) return undefined;
    if (legacy && has_model_config(db) && !db.prepare(`SELECT 1 FROM model_config_updates
      WHERE version=1 AND json_type(selection_json,'$.provider')='object'`).get()) return undefined;
    return handoff();
  } finally {
    db.exec("ROLLBACK");
  }
}

function get_model_disable_preview(db: DatabaseSync) {
  const config = get_model_config(db);
  const conflict = config.kind === "disabled" ? "MODEL_DISABLED" : config.kind === "startup" ? "MODEL_NOT_MANAGED" : null;
  return { expected_version: config.version, preview_id: conflict ? null : get_model_preview_id(db, "disable", config.version, null),
    selection: config.kind === "managed" ? config.selection : null, effective_selection: get_effective_model_config(db).selection,
    conflict } as const;
}

function get_global_model_parameters(db: DatabaseSync, selection: ModelSelection) {
  const preferences = get_preferences(db, { kind: "global" });
  if (preferences.kind !== "preferences") return selection;
  return { timeout_ms: preferences.effective.timeout_ms.value ?? selection.timeout_ms,
    max_tokens: preferences.effective.max_tokens.value ?? selection.max_tokens };
}

function get_model_apply_preview(db: DatabaseSync, selection: ModelSelection) {
  const { kind, version } = get_model_config(db);
  const conflict = kind === "disabled" ? "MODEL_DISABLED" : kind === "startup" && !selection.provider ? "MODEL_NOT_MANAGED" : null;
  if (selection.provider) {
    const error = get_provider_selection_error(db, selection);
    if (error) return error;
    const parameters = get_global_model_parameters(db, selection);
    if (!are_model_parameters_supported(selection, parameters)) return { kind: "unsupported_model_parameters" } as const;
    // Confirmation covers the parameters shown by the preview as well as the target.
    const preview_id = conflict ? null : createHash("sha256").update(JSON.stringify([
      get_model_preview_id(db, "managed_candidate", version, selection), parameters,
    ])).digest("hex");
    return { kind: "model_apply_preview" as const, expected_version: version, preview_id, conflict, parameters };
  }
  return { kind: "model_apply_preview" as const, expected_version: version,
    preview_id: conflict ? null : get_model_preview_id(db, "managed_candidate", version, selection), conflict };
}

export const model_config_operations = {
  get_global_model_parameters: define_operation("read", model_selection, get_global_model_parameters),
  get_model_disable_preview: define_operation("read", z.undefined(), get_model_disable_preview),
  get_model_config: define_operation("read", z.undefined(), db => ({ ...get_model_config(db), effective: get_effective_model_config(db) })),
  get_legacy_model_config: define_operation("read", z.undefined(), get_legacy_model_config),
  get_model_import_preview_id: define_operation("read", model_selection,
    (db, selection) => get_model_preview_id(db, "agent_startup_reference", 0, selection)),
  get_model_apply_preview: define_operation("read", model_selection, get_model_apply_preview),
  has_active_model_runs_without_reference: define_operation("read", z.undefined(), has_active_model_runs_without_reference),
  get_model_config_confirmation: define_operation("read", config_request, get_model_config_confirmation),
  apply_model_config: define_operation("write", z.strictObject({ request: config_request, selection: model_selection.nullable() }),
    (db, { request, selection: startup_selection }) => {
      const prior = get_model_config_confirmation(db, request);
      if (prior) return prior;
      const { action, change, request_id } = request;
      const selection = action === "apply" ? request.change.selection : action === "import" ? startup_selection : null;
      if (action === "apply") {
        const preview = get_model_apply_preview(db, request.change.selection);
        if (preview.kind !== "model_apply_preview") return preview;
        if (preview.preview_id !== request.change.preview_id) return { kind: "preview_conflict" } as const;
      }
      if (action === "import" && (!selection ||
          get_model_preview_id(db, "agent_startup_reference", change.expected_version, selection) !== change.preview_id)) {
        return { kind: "preview_conflict" } as const;
      }
      if (action === "disable" && request.change.preview_id && get_model_disable_preview(db).preview_id !== request.change.preview_id) {
        return { kind: "preview_conflict" } as const;
      }
      const version = change.expected_version + 1;
      // The existing version-one row uses the import storage format. A named
      // selection still requires Agent adoption before it can serve any Run.
      const stored_action = action === "apply" && version === 1 ? "import" : action;
      db.prepare(`INSERT INTO model_config_updates
        (version, expected_version, request_id, fingerprint, action, selection_json, changed_at, apply_state) VALUES (?,?,?,?,?,?,?,?)`)
        .run(version, change.expected_version, request_id, get_request_fingerprint(request), stored_action,
          selection && JSON.stringify(selection), Date.now(), action === "disable" ? "applied" : "pending");
      // Keep the #66 acknowledgement format. Agent application is reported by status.
      return { kind: "model_config_applied", version, action } as const;
    }),
};

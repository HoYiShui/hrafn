import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { request_id } from "../adapters/http/protocol.js";
import { model_disable_change, model_import_change, model_selection, run_model_binding,
  startup_model_binding, type RunModelBinding } from "../contracts/model-config.js";
import { define_operation } from "./db-operation.js";

const unavailable = { kind: "unavailable" } as const;

export function get_model_config(db: DatabaseSync) {
  const row = db.prepare("SELECT version, action, selection_json FROM model_config_changes ORDER BY version DESC LIMIT 1").get();
  if (!row) return { version: 0 as const, kind: "startup" } as const;
  if (row.action === "disable") return { version: 2 as const, kind: "disabled" } as const;
  return { version: 1 as const, kind: "managed", selection: model_selection.parse(JSON.parse(String(row.selection_json))) } as const;
}

export function bind_run_model(db: DatabaseSync, run_ref: string, has_started: boolean,
  startup: z.infer<typeof startup_model_binding>): RunModelBinding {
  const prior = db.prepare("SELECT binding_json FROM run_model_bindings WHERE run_id=?").get(run_ref);
  if (prior) return run_model_binding.parse(JSON.parse(String(prior.binding_json)));
  const config = get_model_config(db);
  // Pre-migration Runs without a snapshot cannot establish a destination after handover.
  const binding = config.kind === "startup" ? startup : config.kind === "managed" && !has_started
    ? config : unavailable;
  db.prepare("INSERT INTO run_model_bindings (run_id, binding_json) VALUES (?,?)").run(run_ref, JSON.stringify(binding));
  return binding;
}

const import_request = z.strictObject({ request_id, change: model_import_change });
const config_request = z.discriminatedUnion("action", [
  import_request.extend({ action: z.literal("import") }),
  z.strictObject({ request_id, change: model_disable_change, action: z.literal("disable") }),
]);
type ConfigRequest = z.infer<typeof config_request>;

export function get_model_import_preview_id(selection: z.infer<typeof model_selection>) {
  return createHash("sha256").update(JSON.stringify(["agent_startup_reference", 0, model_selection.parse(selection)])).digest("hex");
}

function get_request_fingerprint({ action, change }: ConfigRequest) {
  return createHash("sha256").update(JSON.stringify([action, change.expected_version,
    "preview_id" in change ? change.preview_id : null])).digest("hex");
}

function get_model_config_receipt(db: DatabaseSync, request: ConfigRequest) {
  const prior = db.prepare("SELECT version, fingerprint FROM model_config_changes WHERE request_id=?").get(request.request_id);
  if (!prior) return null;
  if (prior.fingerprint !== get_request_fingerprint(request)) return { kind: "idempotency_conflict" } as const;
  return { kind: "model_config_applied", version: Number(prior.version), action: request.action } as const;
}

export function dispatch_run_model(db: DatabaseSync, legacy: boolean, handoff: () => Promise<Response>): Promise<Response> | undefined {
  // The same write lock orders import/disable and the synchronous call to native fetch.
  // This dedicated connection has no busy timeout and the transaction performs no writes.
  db.exec("BEGIN IMMEDIATE");
  try {
    const latest = db.prepare("SELECT action FROM model_config_changes ORDER BY version DESC LIMIT 1").get();
    if (latest?.action === "disable" || (legacy && latest)) return undefined;
    return handoff();
  } finally {
    db.exec("ROLLBACK");
  }
}

export const model_config_operations = {
  get_model_config: define_operation("read", z.undefined(), get_model_config),
  get_model_config_receipt: define_operation("read", config_request, get_model_config_receipt),
  apply_model_config: define_operation("write", z.strictObject({ request: config_request, selection: model_selection.nullable() }),
    (db, { request, selection }) => {
      const prior = get_model_config_receipt(db, request);
      if (prior) return prior;
      const { action, change, request_id } = request;
      const current = get_model_config(db);
      if (current.version !== change.expected_version || (action === "import" ? current.version !== 0 : current.version !== 1)) {
        return { kind: "revision_conflict" } as const;
      }
      if (request.action === "import" && (!selection || get_model_import_preview_id(selection) !== request.change.preview_id)) {
        return { kind: "preview_conflict" } as const;
      }
      const version = current.version + 1;
      db.prepare(`INSERT INTO model_config_changes
        (version, expected_version, request_id, fingerprint, action, selection_json, changed_at) VALUES (?,?,?,?,?,?,?)`)
        .run(version, change.expected_version, request_id, get_request_fingerprint(request), action,
          action === "import" ? JSON.stringify(selection) : null, Date.now());
      return { kind: "model_config_applied", version, action } as const;
    }),
};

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
  startup: z.infer<typeof startup_model_binding>, config: ReturnType<typeof get_model_config>): RunModelBinding {
  const prior = db.prepare("SELECT binding_json FROM run_model_bindings WHERE run_id=?").get(run_ref);
  if (prior) return run_model_binding.parse(JSON.parse(String(prior.binding_json)));
  // A Run that already started needs its original destination snapshot.
  const binding = has_started || config.kind === "disabled" ? unavailable : config.kind === "managed" ? config : startup;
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

const import_request = z.strictObject({ request_id, change: model_import_change });
const config_request = z.discriminatedUnion("action", [
  import_request.extend({ action: z.literal("import") }),
  z.strictObject({ request_id, change: model_disable_change, action: z.literal("disable") }),
]);
type ConfigRequest = z.infer<typeof config_request>;

function get_model_import_preview_id(db: DatabaseSync, selection: z.infer<typeof model_selection>) {
  // Core creates a stable General scope for each database before serving management requests.
  const general_scope = z.string().parse(db.prepare("SELECT id FROM conversation_scopes WHERE kind='general'").get()?.id);
  return createHash("sha256").update(JSON.stringify(["agent_startup_reference", db.location(), general_scope,
    0, model_selection.parse(selection)])).digest("hex");
}

function get_request_fingerprint({ action, change }: ConfigRequest) {
  return createHash("sha256").update(JSON.stringify([action, change.expected_version,
    "preview_id" in change ? change.preview_id : null])).digest("hex");
}

function get_model_config_confirmation(db: DatabaseSync, request: ConfigRequest) {
  const prior = db.prepare("SELECT version, fingerprint FROM model_config_changes WHERE request_id=?").get(request.request_id);
  if (prior) {
    if (prior.fingerprint !== get_request_fingerprint(request)) return { kind: "idempotency_conflict" } as const;
    return { kind: "model_config_applied", version: Number(prior.version), action: request.action } as const;
  }
  const { action, change } = request;
  const { version } = get_model_config(db);
  if (version !== change.expected_version || version !== (action === "import" ? 0 : 1)) {
    return { kind: "revision_conflict" } as const;
  }
  if (action === "import" && has_active_model_runs_without_reference(db)) {
    return { kind: "active_model_runs_without_reference" } as const;
  }
  return null;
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
  get_model_import_preview_id: define_operation("read", model_selection, get_model_import_preview_id),
  has_active_model_runs_without_reference: define_operation("read", z.undefined(), has_active_model_runs_without_reference),
  get_model_config_confirmation: define_operation("read", config_request, get_model_config_confirmation),
  apply_model_config: define_operation("write", z.strictObject({ request: config_request, selection: model_selection.nullable() }),
    (db, { request, selection }) => {
      const prior = get_model_config_confirmation(db, request);
      if (prior) return prior;
      const { action, change, request_id } = request;
      if (request.action === "import" && (!selection || get_model_import_preview_id(db, selection) !== request.change.preview_id)) {
        return { kind: "preview_conflict" } as const;
      }
      const version = change.expected_version + 1;
      db.prepare(`INSERT INTO model_config_changes
        (version, expected_version, request_id, fingerprint, action, selection_json, changed_at) VALUES (?,?,?,?,?,?,?)`)
        .run(version, change.expected_version, request_id, get_request_fingerprint(request), action,
          action === "import" ? JSON.stringify(selection) : null, Date.now());
      return { kind: "model_config_applied", version, action } as const;
    }),
};

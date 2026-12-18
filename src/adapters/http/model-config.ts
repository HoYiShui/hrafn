import { createHash } from "node:crypto";
import { z } from "zod";
import { candidate_model_status, model_apply_change, model_apply_input, model_apply_path, model_apply_preview_path, model_config_status,
  model_disable_change, model_disable_path, model_import_change, model_import_path, model_import_preview, model_status_header,
  model_status_path, model_status_response, wait_for_model_runs_hint, type ModelSelection, type run_model_binding } from "../../contracts/model-config.js";
import type { Database } from "../../store/db.js";
import type { model_config_operations } from "../../store/model-config.js";
import { get_request_id } from "./api.js";
import { loopback } from "./protocol.js";
import { reject_http, type ApiRequest } from "./server.js";

type StoredConfig = ReturnType<typeof model_config_operations.get_model_config.run | typeof model_config_operations.get_legacy_model_config.run>;
type Result = ReturnType<typeof model_config_operations.apply_model_config.run>;
type StartupModel = Exclude<z.infer<typeof run_model_binding>, { kind: "managed" }>;
type Preview = z.infer<typeof model_import_preview>;
type Status = z.infer<typeof model_config_status>;
const resource = { resource: "global_messages_model", owner_role: "agent" } as const;
const database_header = "x-hrafn-config-database";
const messages_confirmation = "GLOBAL_MODEL_FOR_NEW_RUNS_WITH_AUTHORIZED_CONVERSATION_CONTEXT";

function get_database_fingerprint(path: string) {
  return createHash("sha256").update(path).digest("hex");
}

async function build_model_import_preview(db: Database, config: StoredConfig, signal: AbortSignal, startup?: StartupModel,
  unavailable_reason: "AGENT_UNAVAILABLE" | "AGENT_CREDENTIAL_UNAVAILABLE" = "AGENT_CREDENTIAL_UNAVAILABLE"): Promise<Preview> {
  const base: Omit<Preview, "source" | "conflicts"> = { kind: "model_import_preview", ...resource, expected_version: config.version,
    preview_id: null, selection: null, pending_confirmation: [], excluded_resources: ["trading", "channels"] };
  if (config.kind !== "startup") return { ...base, source: "managed", conflicts: ["MODEL_ALREADY_MANAGED"],
    selection: config.kind === "managed" ? config.selection : null };
  if (!startup) return { ...base, source: "unavailable", conflicts: [unavailable_reason] };
  if (startup.kind === "legacy") return { ...base, source: "agent_startup_plaintext", conflicts: ["CONVERT_PLAINTEXT_ON_AGENT"] };
  if (startup.kind === "unavailable") return { ...base, source: "unavailable", conflicts: ["NO_STARTUP_MODEL"] };
  return { ...base, source: "agent_startup_reference", conflicts: [], selection: startup.selection,
    preview_id: await db.execute("get_model_import_preview_id", startup.selection, signal),
    pending_confirmation: [messages_confirmation] };
}

function build_model_status(config: StoredConfig, state: Status["state"], failure_reason: Status["failure_reason"],
  startup_selection: ModelSelection | null = null): Status {
  const { effective, apply_state } = config;
  const has_effective_version = state !== "unavailable" || (failure_reason === "AGENT_UNAVAILABLE" && effective.version > 0);
  return { ...resource, kind: "model_config_status", source: config.kind === "startup" ? "agent_startup" : "managed",
    desired_version: config.version, effective_version: has_effective_version ? effective.version : null, state, failure_reason,
    selection: config.kind === "managed" ? config.selection : startup_selection,
    effective_selection: has_effective_version ? effective.selection ?? startup_selection : null,
    apply_state, apply_failure_reason: apply_state === "failed" ? "AGENT_CREDENTIAL_UNAVAILABLE" : null };
}

function build_legacy_model_status(status: Status) {
  const { effective_selection, apply_state, apply_failure_reason: _reason, ...legacy_status } = status;
  // Preserve #66 metadata when an established selection is unavailable.
  const has_established_selection = apply_state === "applied" || apply_state === "startup";
  return { ...legacy_status, selection: status.effective_version === null && has_established_selection
    ? status.selection : effective_selection };
}

export function create_agent_model_probe(db: Database, path: string, get_startup: () => StartupModel,
  has_credential: (selection: ModelSelection) => boolean) {
  const identity = get_database_fingerprint(path);
  return async function probe_model_config(request: ApiRequest) {
    if (request.method !== "GET" || request.get_header(database_header) !== identity ||
        (request.pathname !== model_import_path && request.pathname !== model_status_path)) reject_http(404, "NOT_FOUND");
    if (request.has_query) reject_http(400, "INVALID_QUERY");
    // #66 Core parses the exact status shape and uses its desired version to stop the model.
    const legacy_status = request.pathname === model_status_path && request.get_header(model_status_header) !== candidate_model_status;
    const config = await db.execute(legacy_status ? "get_legacy_model_config" : "get_model_config", undefined, request.signal);
    let startup: StartupModel | undefined;
    if (config.kind === "startup") {
      try { startup = get_startup(); } catch { /* Report only the unavailable state. */ }
    }
    if (request.pathname === model_import_path) {
      return { status: 200, body: await build_model_import_preview(db, config, request.signal, startup) };
    }
    const effective_selection = config.effective.selection;
    const ready = effective_selection ? has_credential(effective_selection) : startup && startup.kind !== "unavailable";
    const reason = startup?.kind === "unavailable" ? "NO_STARTUP_MODEL" : "AGENT_CREDENTIAL_UNAVAILABLE";
    const status = config.kind === "disabled" ? build_model_status(config, "disabled", null) : ready
      ? build_model_status(config, "ready_for_new_runs", null, startup?.kind === "reference" ? startup.selection : null)
      : build_model_status(config, "unavailable", reason);
    const { effective_selection: _selection, apply_state: _state, apply_failure_reason: _reason, ...legacy_body } = status;
    return { status: 200, body: legacy_status ? legacy_body : status };
  };
}

function reply_model_change(result: Result) {
  switch (result.kind) {
    case "revision_conflict": reject_http(409, "REVISION_CONFLICT");
    case "idempotency_conflict": reject_http(409, "IDEMPOTENCY_CONFLICT");
    case "preview_conflict": reject_http(409, "PREVIEW_CONFLICT");
    case "active_model_runs_without_reference": return { status: 409,
      body: { error: { code: "ACTIVE_MODEL_RUNS_WITHOUT_REFERENCE", hint: wait_for_model_runs_hint } } };
    case "model_config_applied": return { status: 200, body: result };
  }
}

export function create_model_config_route(db: Database, path: string, port: number | undefined, token: string | undefined) {
  const identity = get_database_fingerprint(path);
  async function get_agent_probe<T>(pathname: string, schema: z.ZodType<T>, signal: AbortSignal): Promise<T> {
    if (port && token) {
      try {
        const response = await fetch(`http://${loopback}:${port}${pathname}`, {
          headers: { authorization: `Bearer ${token}`, [database_header]: identity, [model_status_header]: candidate_model_status },
          redirect: "error",
          signal: AbortSignal.any([signal, AbortSignal.timeout(1200)]),
        });
        if (response.ok) return schema.parse(await response.json());
        await response.body?.cancel();
      } catch { /* Keep role and transport details out of the response. */ }
    }
    reject_http(503, "AGENT_UNAVAILABLE");
  }

  async function get_model_status(signal: AbortSignal): Promise<Status> {
    const config = await db.execute("get_model_config", undefined, signal);
    if (config.kind === "disabled") return build_model_status(config, "disabled", null);
    try {
      const status = await get_agent_probe(model_status_path, model_status_response, signal);
      if ("apply_state" in status) return status;
      const latest = await db.execute("get_model_config", undefined, signal);
      if (latest.kind === "disabled") return build_model_status(latest, "disabled", null);
      const body = build_model_status(latest, status.state, status.failure_reason,
        status.source === "agent_startup" ? status.selection : null);
      return { ...body, effective_version: status.effective_version,
        effective_selection: status.effective_version === null ? null : status.selection };
    } catch {
      const latest = await db.execute("get_model_config", undefined, signal);
      return latest.kind === "disabled" ? build_model_status(latest, "disabled", null)
        : build_model_status(latest, "unavailable", "AGENT_UNAVAILABLE");
    }
  }

  return async function route_model_config(request: ApiRequest) {
    const { pathname, method, has_query, signal } = request;
    if (has_query) reject_http(400, "INVALID_QUERY");
    if (method === "GET" && pathname === model_status_path) {
      const status = await get_model_status(signal);
      const body = request.get_header(model_status_header) === candidate_model_status ? status : build_legacy_model_status(status);
      return { status: 200, body };
    }
    if (method === "GET" && pathname === model_import_path) {
      const config = await db.execute("get_model_config", undefined, signal);
      if (config.kind !== "startup") return { status: 200, body: await build_model_import_preview(db, config, signal) };
      let preview: Preview;
      try {
        preview = await get_agent_probe(pathname, model_import_preview.extend({ schema_version: z.literal(1) }), signal);
      } catch {
        preview = await build_model_import_preview(db, config, signal, undefined, "AGENT_UNAVAILABLE");
      }
      if (preview.source !== "managed" && await db.execute("has_active_model_runs_without_reference", undefined, signal)) {
        preview = { ...preview, conflicts: [...preview.conflicts, "ACTIVE_MODEL_RUNS_WITHOUT_REFERENCE"],
          preview_id: null, pending_confirmation: [], hint: wait_for_model_runs_hint };
      }
      return { status: 200, body: preview };
    }
    if (method === "POST" && pathname === model_apply_preview_path) {
      const input = model_apply_input.safeParse(await request.read_json());
      if (!input.success) reject_http(400, "INVALID_MODEL_CHANGE");
      const { selection } = input.data;
      const { conflict, ...preview } = await db.execute("get_model_apply_preview", selection, signal);
      return { status: 200, body: { ...resource, kind: "model_apply_preview", ...preview, selection,
        conflicts: conflict ? [conflict] : [], pending_confirmation: conflict ? [] : [messages_confirmation] } };
    }
    if (method !== "POST" || (pathname !== model_import_path && pathname !== model_disable_path && pathname !== model_apply_path)) {
      reject_http(404, "NOT_FOUND");
    }
    const request_id = get_request_id(request);
    const body = await request.read_json();
    if (pathname === model_apply_path) {
      const change = model_apply_change.safeParse(body);
      if (!change.success) reject_http(400, "INVALID_MODEL_CHANGE");
      return reply_model_change(await db.execute("apply_model_config", {
        request: { action: "apply", change: change.data, request_id }, selection: null,
      }, signal));
    }
    if (pathname === model_disable_path) {
      const change = model_disable_change.safeParse(body);
      if (!change.success) reject_http(400, "INVALID_MODEL_CHANGE");
      return reply_model_change(await db.execute("apply_model_config", {
        request: { action: "disable", change: change.data, request_id }, selection: null,
      }, signal));
    }
    const change = model_import_change.safeParse(body);
    if (!change.success) reject_http(400, "INVALID_MODEL_CHANGE");
    const input = { action: "import", change: change.data, request_id } as const;
    const prior = await db.execute("get_model_config_confirmation", input, signal);
    if (prior) return reply_model_change(prior);
    let preview;
    try {
      preview = await get_agent_probe(pathname, model_import_preview.extend({ schema_version: z.literal(1) }), signal);
    } catch (error) {
      // An identical confirmation may have committed while this Agent probe was in flight.
      const settled = await db.execute("get_model_config_confirmation", input, signal);
      if (settled) return reply_model_change(settled);
      throw error;
    }
    const selection = preview.preview_id === input.change.preview_id ? preview.selection : null;
    return reply_model_change(await db.execute("apply_model_config", { request: input, selection }, signal));
  };
}

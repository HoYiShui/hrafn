import { z } from "zod";
import { model_apply_path, session_model_path, type ModelSelection } from "../../contracts/model-config.js";
import { model_catalog_path, model_context_notice, model_use_change, model_use_input, model_use_path, provider_add_change,
  provider_definition, provider_disable_change, provider_path, provider_preview, provider_receipt, provider_selector,
  provider_test_change, provider_test_input, provider_test_receipt, type provider_test_outcome } from "../../contracts/model-provider.js";
import type { Database } from "../../store/db.js";
import type { model_provider_operations } from "../../store/model-provider.js";
import { get_request_id } from "./api.js";
import { database_header, get_database_fingerprint, reject_model_selection_error } from "./model-config.js";
import { loopback } from "./protocol.js";
import { reject_http, type ApiRequest, type ApiResponse } from "./server.js";

type Route = (request: ApiRequest) => Promise<ApiResponse>;
type ProviderResult = ReturnType<(typeof model_provider_operations)["apply_provider_change" | "get_provider_add_preview" |
  "get_provider_disable_preview" | "get_provider_test_preview"]["run"]>;

function parse_input<T>(schema: z.ZodType<T>, input: unknown): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success) reject_http(400, "INVALID_MODEL_CHANGE");
  return parsed.data;
}

function reply_provider_result(result: Exclude<ProviderResult, { kind: "provider_test_claimed" }>) {
  switch (result.kind) {
    case "provider_disabled": case "not_found": reject_model_selection_error(result);
    case "revision_conflict": reject_http(409, "REVISION_CONFLICT");
    case "preview_conflict": reject_http(409, "PREVIEW_CONFLICT");
    case "idempotency_conflict": reject_http(409, "IDEMPOTENCY_CONFLICT");
    case "provider_changed": case "provider_preview": case "provider_test": return { status: 200, body: result };
  }
}

const agent_error = z.object({ error: z.object({ code: z.enum(["NOT_FOUND", "REVISION_CONFLICT", "PREVIEW_CONFLICT",
  "IDEMPOTENCY_CONFLICT", "PROVIDER_DISABLED", "AGENT_CREDENTIAL_UNAVAILABLE", "INVALID_MODEL_CHANGE"]) }) });

export function create_model_provider_route(db: Database, path: string, port: number | undefined, token: string | undefined, route_model_config: Route): Route {
  const identity = get_database_fingerprint(path);
  async function post_to_agent(request: ApiRequest, body: object, id?: string) {
    if (!port || !token) reject_http(503, "AGENT_UNAVAILABLE");
    let response: Response;
    let payload: unknown;
    try {
      response = await fetch(`http://${loopback}:${port}${request.pathname}`, {
        method: "POST", headers: { authorization: `Bearer ${token}`, [database_header]: identity, "content-type": "application/json",
          ...(id && { "idempotency-key": id }) }, body: JSON.stringify(body), signal: request.signal, redirect: "error",
      });
      payload = await response.json();
    } catch {
      reject_http(503, "AGENT_UNAVAILABLE");
    }
    if (!response.ok) {
      const failure = agent_error.safeParse(payload);
      if (failure.success && [400, 404, 409, 503].includes(response.status)) reject_http(response.status, failure.data.error.code);
      reject_http(503, "AGENT_UNAVAILABLE");
    }
    const wire = z.union([provider_preview.extend({ schema_version: z.literal(1) }),
      provider_receipt.extend({ schema_version: z.literal(1) }), provider_test_receipt.extend({ schema_version: z.literal(1) })]).safeParse(payload);
    if (!wire.success) reject_http(503, "AGENT_UNAVAILABLE");
    return reply_provider_result(wire.data);
  }

  return async request => {
    const { pathname, method, has_query, signal } = request;
    if (has_query) reject_http(400, "INVALID_QUERY");
    if (method === "GET" && pathname === provider_path) return { status: 200, body: await db.execute("list_model_providers", undefined, signal) };
    if (method === "GET" && pathname === model_catalog_path) return { status: 200, body: await db.execute("list_provider_models", undefined, signal) };
    const preview = pathname.endsWith("/preview");
    const target = preview ? pathname.slice(0, -"/preview".length) : pathname;
    if (method !== "POST" || ![model_use_path, `${provider_path}/add`, `${provider_path}/disable`, `${provider_path}/test`].includes(target)) {
      reject_http(404, "NOT_FOUND");
    }
    const raw = await request.read_json();
    if (target === model_use_path) {
      const input = parse_input(preview ? model_use_input : model_use_change, raw);
      const { scope, choice, ...confirmation } = input;
      const resolved = choice && await db.execute("resolve_provider_model", choice, signal);
      if (choice && !resolved) reject_http(404, "NOT_FOUND");
      const path = scope.kind === "session" ? `${session_model_path}/${scope.session_ref}` : model_apply_path;
      const result = await route_model_config({ ...request, pathname: preview ? `${path}/preview` : path,
        read_json: async () => ({ ...confirmation, selection: resolved?.selection ?? null }) });
      return preview ? { ...result, body: { ...result.body, context_notice: model_context_notice[scope.kind] } } : result;
    }
    if (target === `${provider_path}/add`) {
      if (preview) return post_to_agent(request, parse_input(provider_definition, raw));
      const edit = { action: "add", change: parse_input(provider_add_change, raw), request_id: get_request_id(request) } as const;
      const prior = await db.execute("get_provider_receipt", edit, signal);
      return prior ? reply_provider_result(prior) : post_to_agent(request, edit.change, edit.request_id);
    }
    if (target === `${provider_path}/disable`) {
      if (preview) return reply_provider_result(await db.execute("get_provider_disable_preview", parse_input(provider_selector, raw), signal));
      const edit = { action: "disable", change: parse_input(provider_disable_change, raw), request_id: get_request_id(request) } as const;
      const result = await db.execute("apply_provider_change", edit, signal);
      if (result.kind === "provider_test_claimed") reject_http(503, "CORE_UNAVAILABLE");
      return reply_provider_result(result);
    }
    if (preview) return reply_provider_result(await db.execute("get_provider_test_preview", parse_input(provider_test_input, raw), signal));
    const edit = { action: "test", change: parse_input(provider_test_change, raw), request_id: get_request_id(request) } as const;
    const prior = await db.execute("get_provider_receipt", edit, signal);
    return prior ? reply_provider_result(prior) : post_to_agent(request, edit.change, edit.request_id);
  };
}

export function create_agent_provider_route(db: Database, path: string, has_credential: (provider: z.infer<typeof provider_definition>) => boolean,
  test_model: (selection: ModelSelection, signal: AbortSignal) => Promise<z.infer<typeof provider_test_outcome>>): Route {
  const identity = get_database_fingerprint(path);
  return async request => {
    const { method, pathname, has_query, signal } = request;
    if (method !== "POST" || request.get_header(database_header) !== identity) reject_http(404, "NOT_FOUND");
    if (has_query) reject_http(400, "INVALID_QUERY");
    if (pathname === `${provider_path}/add/preview`) {
      const provider = parse_input(provider_definition, await request.read_json());
      if (!has_credential(provider)) reject_http(503, "AGENT_CREDENTIAL_UNAVAILABLE");
      return reply_provider_result(await db.execute("get_provider_add_preview", provider, signal));
    }
    if (pathname === `${provider_path}/add`) {
      const change = parse_input(provider_add_change, await request.read_json());
      const edit = { action: "add", change, request_id: get_request_id(request) } as const;
      const prior = await db.execute("get_provider_receipt", edit, signal);
      if (prior) return reply_provider_result(prior);
      const { confirmed: _confirmed, expected_version: _version, preview_id: _preview, ...target } = change;
      if (!has_credential(parse_input(provider_definition, target))) reject_http(503, "AGENT_CREDENTIAL_UNAVAILABLE");
      const result = await db.execute("apply_provider_change", edit, signal);
      if (result.kind === "provider_test_claimed") reject_http(503, "AGENT_UNAVAILABLE");
      return reply_provider_result(result);
    }
    if (pathname !== `${provider_path}/test`) reject_http(404, "NOT_FOUND");
    const edit = { action: "test", change: parse_input(provider_test_change, await request.read_json()), request_id: get_request_id(request) } as const;
    const result = await db.execute("apply_provider_change", edit, signal);
    if (result.kind !== "provider_test_claimed") return reply_provider_result(result);
    // A claimed test is never resent, including after losing its HTTP reply or restarting Agent.
    const outcome = await test_model(result.selection, signal);
    const receipt = { ...result.receipt, outcome };
    await db.execute("record_provider_test_result", { request_id: edit.request_id, receipt });
    return reply_provider_result(receipt);
  };
}

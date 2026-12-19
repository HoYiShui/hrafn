import { test_provider_model } from "../../bootstrap/model-invoker.js";
import { open_provider_registry, resolve_provider_model } from "../../config/providers.js";
import { model_catalog_path, model_use_path, provider_path, provider_test_change, provider_test_input, provider_test_notice,
  provider_test_timeout_ms } from "../../contracts/model-provider.js";
import type { Database } from "../../store/db.js";
import { get_request_id } from "./api.js";
import { reject_http, type ApiRequest, type ApiResponse } from "./server.js";

type Route = (request: ApiRequest) => Promise<ApiResponse>;

export function create_model_provider_route(db: Database, directory: string, route_model_config: Route): Route {
  const registry = open_provider_registry(directory);
  const test_path = `${provider_path}/test`;
  return async request => {
    const { pathname, method, has_query, signal } = request;
    if (has_query) reject_http(400, "INVALID_QUERY");
    if (pathname === model_use_path || pathname === `${model_use_path}/preview`) return route_model_config(request);
    if (method === "GET" && pathname === model_catalog_path) {
      const models = registry.list().flatMap(({ models, name, enabled, timeout_ms }) =>
        models.map(model => ({ ...model, provider: name, enabled, timeout_ms })));
      return { status: 200, body: { kind: "provider_models", models } };
    }
    const preview = pathname === `${test_path}/preview`;
    if (method !== "POST" || (!preview && pathname !== test_path)) reject_http(404, "NOT_FOUND");
    const raw = await request.read_json();
    const change = preview ? null : provider_test_change.safeParse(raw);
    const input = change ?? provider_test_input.safeParse(raw);
    if (!input.success) reject_http(400, "INVALID_MODEL_CHANGE");
    const { name, model } = input.data;
    const provider = registry.get(name);
    const selection = provider?.enabled ? resolve_provider_model(provider, { name, model }) : undefined;
    const preview_id = provider && selection ? await db.execute("get_provider_test_preview_id", JSON.stringify(["test", provider, model]), signal) : null;
    if (preview) {
      if (provider && !provider.enabled) reject_http(409, "PROVIDER_DISABLED");
      if (!provider || !selection) reject_http(404, "NOT_FOUND");
      return { status: 200, body: { kind: "provider_preview", action: "test", expected_version: provider.version, preview_id,
        name, protocol: provider.protocol, base_url: provider.base_url, model,
        timeout_ms: Math.min(provider.timeout_ms, provider_test_timeout_ms), notice: provider_test_notice } };
    }
    if (!change?.success) reject_http(400, "INVALID_MODEL_CHANGE");
    const request_id = get_request_id(request);
    const result = await db.execute("claim_provider_test", { request_id, change: change.data,
      preview_id, version: selection && provider ? provider.version : null }, signal);
    switch (result.kind) {
      case "provider_unavailable": return provider && !provider.enabled ? reject_http(409, "PROVIDER_DISABLED") : reject_http(404, "NOT_FOUND");
      case "revision_conflict": reject_http(409, "REVISION_CONFLICT");
      case "preview_conflict": reject_http(409, "PREVIEW_CONFLICT");
      case "idempotency_conflict": reject_http(409, "IDEMPOTENCY_CONFLICT");
      case "provider_test": return { status: 200, body: result };
      case "provider_test_claimed": {
        if (!selection) reject_http(404, "NOT_FOUND");
        const outcome = await test_provider_model(directory, selection, signal);
        const receipt = { ...result.receipt, outcome };
        await db.execute("record_provider_test_result", { request_id, receipt });
        return { status: 200, body: receipt };
      }
    }
  };
}

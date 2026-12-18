import { z } from "zod";
import { is_hyperliquid_master, list_hyperliquid_sub_accounts } from "../exchanges/hyperliquid/discovery.js";
import type { Target } from "../exchanges/transport.js";
import { account_directory_path, exchange_change, exchange_edit, exchange_import_path, exchange_path, exchange_status_path,
  type ConnectionTarget, type legacy_exchange_account } from "../../contracts/exchange-connections.js";
import { preference_scope } from "../../contracts/preferences.js";
import type { Database } from "../../store/db.js";
import { get_request_id } from "./api.js";
import { reject_http, type ApiRequest, type ApiResponse } from "./server.js";

function get_directory_scope(request: ApiRequest) {
  const selector = request.search_params.get("scope") ?? "global";
  const scope = preference_scope.safeParse(selector === "global" ? { kind: "global" }
    : { kind: "session", session_ref: /^session:([^:]+)$/.exec(selector)?.[1] });
  if (!scope.success || (request.has_query && (request.search_params.size !== 1 || !request.search_params.has("scope")))) {
    reject_http(400, "INVALID_QUERY");
  }
  return scope.data;
}

export function create_exchange_route(db: Database, legacy_account: z.infer<typeof legacy_exchange_account> | null,
  get_target: (network: ConnectionTarget["network"]) => Target) {
  async function prepare_exchange_candidate(action: "connect" | "import" | "sync", target: ConnectionTarget, signal: AbortSignal) {
    const { master_address, network } = target;
    const endpoint = get_target(network);
    try {
      const [master, accounts] = await Promise.all([
        action === "sync" ? true : is_hyperliquid_master(endpoint, master_address, signal),
        action === "connect" ? [] : list_hyperliquid_sub_accounts(endpoint, master_address, signal),
      ]);
      return master ? accounts : "MASTER_NOT_VERIFIED" as const;
    } catch {
      return signal.aborted ? "INTERRUPTED" as const : "DISCOVERY_FAILED" as const;
    }
  }

  return async function route_exchange_request(request: ApiRequest): Promise<ApiResponse> {
    const { method, pathname, has_query, signal } = request;
    if (method === "GET" && [exchange_path, account_directory_path, exchange_status_path].includes(pathname)) {
      const scope = get_directory_scope(request);
      const result = await db.execute("list_exchange_directory", { scope, legacy_account,
        view: pathname === exchange_path ? "connections" : pathname === account_directory_path ? "accounts" : "status" }, signal);
      if (result.kind === "not_found") reject_http(404, "NOT_FOUND");
      if (result.kind === "session_archived") reject_http(409, "SESSION_ARCHIVED");
      return { status: 200, body: result };
    }
    if (has_query) reject_http(400, "INVALID_QUERY");
    const importing = pathname === exchange_import_path || pathname === `${exchange_import_path}/preview`;
    if ((method === "POST" && [exchange_path, exchange_import_path].some(path => pathname === `${path}/preview`))
      || (method === "GET" && pathname === exchange_import_path)) {
      const input = method === "GET" ? { action: "import" } : await request.read_json();
      const edit = exchange_edit.safeParse(input);
      if (!edit.success || (edit.data.action === "import") !== importing) reject_http(400, "INVALID_EXCHANGE_CHANGE");
      const preview = await db.execute("get_exchange_preview", { edit: edit.data, legacy_account }, signal);
      if (!preview) reject_http(404, "NOT_FOUND");
      return { status: 200, body: preview };
    }
    if (method !== "POST" || (pathname !== exchange_path && pathname !== exchange_import_path)) reject_http(404, "NOT_FOUND");
    const request_id = get_request_id(request);
    const change = exchange_change.safeParse(await request.read_json());
    if (!change.success || (change.data.edit.action === "import") !== importing) reject_http(400, "INVALID_EXCHANGE_CHANGE");
    const reserved = await db.execute("reserve_exchange_change", { change: change.data, request_id, legacy_account, now: Date.now() }, signal);
    switch (reserved.kind) {
      case "not_found": reject_http(404, "NOT_FOUND");
      case "revision_conflict": reject_http(409, "REVISION_CONFLICT");
      case "idempotency_conflict": reject_http(409, "IDEMPOTENCY_CONFLICT");
      case "preview_conflict": reject_http(409, "PREVIEW_CONFLICT");
      case "receipt": return { status: 200, body: reserved.receipt };
      case "pending": {
        const { connection_ref, version, action, target } = reserved;
        const result = await prepare_exchange_candidate(action, target, signal);
        // A disconnected client can query the persisted outcome. Never rerun its discovery request automatically.
        const receipt = await db.execute("apply_exchange_result", { connection_ref, version, legacy_account,
          now: Date.now(), result: signal.aborted ? "INTERRUPTED" : result });
        return { status: 200, body: receipt };
      }
    }
  };
}

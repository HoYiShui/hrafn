import { rank_personal_candidates } from "../../context/personal-ranking.js";
import { resolve_personal_binding } from "../../context/personal.js";
import type { PublicMarketReader } from "../exchanges/hyperliquid/public-market.js";
import { is_market_tool, market_tool } from "../../contracts/market.js";
import type { SessionRuntime } from "../../bootstrap/session-runtime.js";
import { session_access_request, session_replay_timeout_ms, session_request } from "../../contracts/conversation.js";
import { live_account_read_timeout_ms } from "../../contracts/facts.js";
import { general_access_request, general_request, tool_receipt } from "../../contracts/general.js";
import { is_public_source_tool, public_source_read_timeout_ms } from "../../contracts/research.js";
import { DatabaseError, type Database } from "../../store/db.js";
import type { TelegramAccess } from "../telegram/protocol.js";
import { reject_http, type ApiResponse, type HttpRouteRequest } from "./server.js";

export async function route_tool_request(db: Database, sessions: SessionRuntime, http: HttpRouteRequest, core_instance: string, api_enabled: boolean,
  market: PublicMarketReader, telegram?: TelegramAccess, binding?: [string, string, string], wake_studies?: () => void,
  embedding_socket?: string): Promise<ApiResponse> {
  if (http.method !== "POST" || http.has_query) reject_http(404, "NOT_FOUND");
  const personal = resolve_personal_binding(binding, telegram);
  const channels = { api_enabled, telegram: telegram
    ? { source: telegram.source, users: [...telegram.users], chats: [...telegram.chats] } : null };
  try {
    if (http.pathname === "/v1/session/access") {
      const work = session_access_request.safeParse(await http.read_json());
      if (!work.success) reject_http(400, "INVALID_WORK");
      http.extend_response_deadline_by(session_replay_timeout_ms);
      const body = await sessions.get_session_access({ work: work.data, ...channels, personal, core_instance }, http.signal);
      return { status: 200, body: { ...body, core_instance } };
    }
    if (http.pathname === "/v1/general/access") {
      const work = general_access_request.safeParse(await http.read_json());
      if (!work.success) reject_http(400, "INVALID_WORK");
      const args = { work: work.data, ...channels, personal };
      const batch = embedding_socket && api_enabled ? await db.execute("list_personal_candidates", args, http.signal) : null;
      const ranking = batch && embedding_socket ? await rank_personal_candidates(batch, embedding_socket, http.signal) : undefined;
      const body = await db.execute("get_general_access", { ...args, ranking }, http.signal);
      return { status: 200, body: { ...body, core_instance } };
    }
    if (http.pathname !== "/v1/tools") reject_http(404, "NOT_FOUND");
    const raw = await http.read_json();
    const session = session_request.safeParse(raw);
    if (session.success) {
      http.extend_response_deadline_by(session_replay_timeout_ms);
      if (is_public_source_tool(session.data.tool_name)) http.extend_response_deadline_by(public_source_read_timeout_ms);
      if (session.data.tool_name === "get_account_facts") http.extend_response_deadline_by(live_account_read_timeout_ms);
      try {
        const body = await sessions.invoke_tool({ request: session.data, ...channels, personal, core_instance }, http.signal);
        return { status: 200, body };
      } finally {
        if (session.data.tool_name === "start_market_study") wake_studies?.();
      }
    }
    const parsed = general_request.safeParse(raw);
    if (!parsed.success) reject_http(400, "INVALID_TOOL");
    const args = { request: parsed.data, ...channels, personal };
    const saved = await db.execute("register_general_tool", args, http.signal);
    const outcome = saved ?? await db.execute("commit_general_tool", { ...args, market_enabled: market.enabled,
      ...(is_market_tool(args.request.tool_name) && { market_result: await market.read_market(market_tool.parse(args.request), http.signal) }),
    }, http.signal);
    const body = tool_receipt.parse(outcome);
    return { status: 200, body };
  } catch (error) {
    if (error instanceof DatabaseError && error.failure.kind === "operation") reject_http(403, "TOOL_DENIED");
    throw error;
  }
}

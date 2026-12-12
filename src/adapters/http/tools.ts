import { general_request, tool_receipt } from "../../contracts/general.js";
import { DatabaseError, type Database } from "../../store/db.js";
import type { TelegramAccess } from "../telegram/protocol.js";
import { reject_http, type ApiRequest, type ApiResponse } from "./server.js";

export async function route_tool_request(db: Database, http: ApiRequest, api_enabled: boolean,
  telegram?: TelegramAccess): Promise<ApiResponse> {
  if (http.method !== "POST" || http.pathname !== "/v1/tools" || http.has_query) reject_http(404, "NOT_FOUND");
  const parsed = general_request.safeParse(await http.read_json());
  if (!parsed.success) reject_http(400, "INVALID_TOOL");
  const args = { request: parsed.data, api_enabled, telegram: telegram
    ? { source: telegram.source, users: [...telegram.users], chats: [...telegram.chats] } : null };
  try {
    await db.execute("register_general_tool", args, http.signal);
    const body = tool_receipt.parse(await db.execute("commit_general_tool", args, http.signal));
    return { status: 200, body };
  } catch (error) {
    if (error instanceof DatabaseError && error.failure.kind === "operation") reject_http(403, "TOOL_DENIED");
    throw error;
  }
}

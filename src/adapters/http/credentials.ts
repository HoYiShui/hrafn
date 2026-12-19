import { apply_credential_command } from "../../config/credentials.js";
import { credential_command } from "../../contracts/credentials.js";
import { reject_http, type ApiRequest, type ApiResponse } from "./server.js";

export async function route_credentials(directory: string, request: ApiRequest): Promise<ApiResponse> {
  if (request.method !== "POST" || request.has_query) reject_http(400, "INVALID_CREDENTIAL_COMMAND");
  const command = credential_command.safeParse(await request.read_json());
  if (!command.success) reject_http(400, "INVALID_CREDENTIAL_COMMAND");
  const result = apply_credential_command(directory, command.data);
  switch (result) {
    case "not_found": reject_http(404, "NOT_FOUND");
    case "invalid": reject_http(400, "INVALID_CREDENTIAL");
    case "conflict": reject_http(409, "CREDENTIAL_EXISTS");
    case "unavailable": reject_http(503, "CREDENTIAL_UNAVAILABLE");
    default: return { status: 200, body: result };
  }
}

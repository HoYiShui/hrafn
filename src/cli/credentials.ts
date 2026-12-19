import { randomUUID } from "node:crypto";
import { max_body_bytes } from "../adapters/http/protocol.js";
import { credential_command, credential_path, credential_result } from "../contracts/credentials.js";
import { parse_json_with_unique_keys } from "../contracts/strict-json.js";
import { read_hidden_lines_from_terminal } from "./credential-terminal.js";

export const credential_usage = `credential <provider|exchange|telegram> list
  pnpm --silent hrafn credential <purpose> get <id>
  pnpm --silent hrafn credential <purpose> <add|update|rotate> <id> [--stdin]
  pnpm --silent hrafn credential <purpose> delete <id> --confirm
  Supply one JSON object via hidden input or --stdin. Telegram add can generate the ID.
  Provider commands also accept "provider <action>" instead of "credential provider <action>".`;

export function parse_credential_options(args: string[]) {
  const [purpose, action, ...rest] = args;
  const id = rest[0] === "--stdin" ? undefined : rest[0];
  const flags = id ? rest.slice(1) : rest;
  const options = { kind: "credential" as const, path: credential_path, schema: credential_result };
  if (action === "list" && !rest.length || action === "get" && rest.length === 1 ||
      action === "delete" && rest.length === 2 && flags[0] === "--confirm") {
    const command = credential_command.parse({ purpose, action, ...(id && { id }), ...(action === "delete" && { confirmed: true }) });
    return { ...options, body: JSON.stringify(command) };
  }
  if (flags.length > 1 || (flags.length && flags[0] !== "--stdin")) return;
  const command = credential_command.parse({ purpose, action, id: id ?? (purpose === "telegram" && action === "add" ? randomUUID() : undefined), value: {} });
  return { ...options, async read_input(read_stdin: () => Promise<string | undefined>) {
    const text = flags.length ? await read_stdin() : (await read_hidden_lines_from_terminal(
      ["Credential JSON (hidden, Ctrl-C to cancel): "], max_body_bytes))[0];
    if (!text) throw new Error("Missing private input");
    return JSON.stringify(credential_command.parse({ ...command, value: parse_json_with_unique_keys(text) }));
  } };
}

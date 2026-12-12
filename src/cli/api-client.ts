import { parseArgs } from "node:util";
import { z } from "zod";
import { api_port, api_token, loopback, max_body_bytes, request_id, scope_selector, user_message } from "../adapters/http/protocol.js";

export const api_commands = z.enum(["send", "receipt", "health"]);
type ApiCommand = z.infer<typeof api_commands>;

export const api_usage = {
  send: "send --request-id <id> [--scope <general|session:id>] < message.txt",
  receipt: "receipt --request-id <id> [--scope <general|session:id>]",
  health: "health",
} satisfies Record<ApiCommand, string>;

export const api_help = `The client uses API_AUTH_TOKEN and API_PORT (default 8000) from the environment.
It connects to 127.0.0.1. Reuse --request-id after disconnect or timeout.
Exit codes: 2 invalid arguments, 7 missing or invalid client config, 8 unauthorized,
9 not found, 10 conflict, 11 unavailable or outcome unknown.`;

const receipt = z.object({ schema_version: z.literal(1), kind: z.literal("accepted"),
  event_ref: z.uuid(), seq: z.int().positive(), scope_ref: z.string().min(1).max(256) });
const health = z.object({ schema_version: z.literal(1), kind: z.literal("health"), core: z.literal("ready") });

export const api_errors = {
  api_config: { code: "API_CONFIG", exit: 7 },
  unauthorized: { code: "UNAUTHORIZED", exit: 8 },
  not_found: { code: "NOT_FOUND", exit: 9 },
  conflict: { code: "IDEMPOTENCY_CONFLICT", exit: 10 },
  api_unavailable: { code: "API_UNAVAILABLE", exit: 11 },
};

type ApiError = keyof typeof api_errors | "invalid_arguments";

function parse_client_options(command: ApiCommand, args: string[]) {
  if (command === "health") return args.length ? undefined : { kind: "health" as const };
  const { values } = parseArgs({ args, options: {
    "request-id": { type: "string", multiple: true },
    scope: { type: "string", multiple: true },
  } });
  const id = request_id.safeParse(values["request-id"]?.[0]);
  const scope = scope_selector.safeParse(values.scope?.[0] ?? "general");
  if (values["request-id"]?.length !== 1 || (values.scope?.length ?? 0) > 1 || !id.success || !scope.success) return;
  return { kind: command, id: id.data, scope: scope.data };
}

async function read_message(): Promise<string | undefined> {
  if (process.stdin.isTTY) return;
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += data.length;
    if (size > max_body_bytes) return;
    chunks.push(data);
  }
  const text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, size));
  if (user_message.safeParse({ text }).success) return JSON.stringify({ text });
}

export async function run_api_command(command: ApiCommand, args: string[], write_error: (kind: ApiError) => number): Promise<number> {
  let options;
  try {
    options = parse_client_options(command, args);
  } catch {
    return write_error("invalid_arguments");
  }
  if (!options) return write_error("invalid_arguments");
  const token = api_token.safeParse(process.env.API_AUTH_TOKEN);
  const port = api_port.safeParse(process.env.API_PORT ?? "8000");
  if (!token.success || !port.success) return write_error("api_config");
  const url = new URL(`http://${loopback}:${port.data}/v1/health`);
  const headers = new Headers({ Authorization: `Bearer ${token.data}` });
  let body: string | undefined;
  if (options.kind !== "health") {
    url.searchParams.set("scope", options.scope);
    url.pathname = options.kind === "send" ? "/v1/messages" : `/v1/receipts/${options.id}`;
    if (options.kind === "send") {
      try {
        body = await read_message();
      } catch {
        return write_error("invalid_arguments");
      }
      if (!body || Buffer.byteLength(body) > max_body_bytes) return write_error("invalid_arguments");
      headers.set("Content-Type", "application/json");
      headers.set("Idempotency-Key", options.id);
    }
  }
  try {
    const response = await fetch(url, {
      headers, method: body === undefined ? "GET" : "POST", ...(body !== undefined && { body }),
      signal: AbortSignal.timeout(4500), redirect: "error",
    });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 401 || response.status === 403) return write_error("unauthorized");
      if (response.status === 404) return write_error("not_found");
      if (response.status === 409) return write_error("conflict");
      if ([400, 413, 415].includes(response.status)) return write_error("invalid_arguments");
      return write_error("api_unavailable");
    }
    const parsed = (options.kind === "health" ? health : receipt).safeParse(await response.json());
    if (!parsed.success) return write_error("api_unavailable");
    process.stdout.write(`${JSON.stringify(parsed.data)}\n`);
    return 0;
  } catch {
    return write_error("api_unavailable");
  }
}

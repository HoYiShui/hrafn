import { parseArgs } from "node:util";
import { api_commands, api_errors, api_help, api_usage, run_api_command } from "./api-client.js";
import { inspect_database, type InspectOptions } from "./inspect.js";
import type { InspectTarget, ScopeLookup } from "./inspect-details.js";

const default_limit = 20;
const max_limit = 100;
const help = `Usage: pnpm --silent hrafn inspect --db <path> [--scope <id>] [--limit <n>] [--execution]

Inspect an existing Hrafn SQLite database. Prints redacted JSON.
  --db <path>    Database file to inspect (required)
  --scope <id>   Filter by exact ConversationScope ID
  --limit <n>    Recent rows per table (1-${max_limit}, default ${default_limit})
  --execution    Include order execution, reconciliation, and fill counts
  --help         Show this help

  pnpm --silent hrafn inspect run <id> --db <path> [--limit <n>]
  pnpm --silent hrafn inspect scope <id> --db <path> [--limit <n>]
      [--since-ms <ms>] [--until-ms <ms>] [--event <id> | --request <id> [--source <source>]]
  pnpm --silent hrafn inspect watch <id> --db <path> [--limit <n>]

  --since-ms, --until-ms   Inclusive UTC millisecond bounds for the scope timeline
  --event <id>             Match an Inbox or Run event by its stored ID
  --request <id>           Match an Inbox event by its source event ID (HTTP idempotency key)
  --source <source>        Match the exact Inbox source, for example http

  pnpm --silent hrafn mark-at <as_of_ms> < replay.json   Read completed Backpack Mark bars offline

${Object.values(api_usage).map((usage) => `  pnpm --silent hrafn ${usage}`).join("\n")}

${api_help}
`;

const errors = {
  ...api_errors,
  invalid_arguments: { code: "INVALID_ARGUMENTS", exit: 2 },
  database_unavailable: { code: "DATABASE_UNAVAILABLE", exit: 3 },
  database_snapshot_unavailable: { code: "DATABASE_SNAPSHOT_UNAVAILABLE", exit: 4 },
  scope_not_found: { code: "SCOPE_NOT_FOUND", exit: 5 },
  unsupported_database_version: { code: "UNSUPPORTED_DATABASE_VERSION", exit: 6 },
  run_not_found: { code: "RUN_NOT_FOUND", exit: 9 },
  watch_not_found: { code: "WATCH_NOT_FOUND", exit: 9 },
};

function write_error(kind: keyof typeof errors): number {
  const error = errors[kind];
  const hint = "hint" in error ? error.hint : undefined;
  process.stderr.write(`${JSON.stringify({ schema_version: 1, error: { code: error.code, hint } })}\n`);
  return error.exit;
}

function is_inspect_ref(value: string | undefined): value is string {
  return value !== undefined && value.length > 0 && value.length <= 256 && !value.includes("\0");
}

function parse_inspect_time(value: string | undefined, fallback: number) {
  if (value === undefined) return fallback;
  return /^(0|[1-9][0-9]{0,15})$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : undefined;
}

function parse_inspect_options(args: string[]): InspectOptions | undefined {
  const [kind, id] = args;
  const detail = kind === "run" || kind === "scope" || kind === "watch";
  if (detail && (!is_inspect_ref(id) || id.startsWith("-"))) return undefined;
  const { values } = parseArgs({
    args: detail ? args.slice(2) : args,
    options: {
      db: { type: "string", multiple: true },
      scope: { type: "string", multiple: true },
      limit: { type: "string", multiple: true },
      execution: { type: "boolean", multiple: true },
      "since-ms": { type: "string", multiple: true },
      "until-ms": { type: "string", multiple: true },
      event: { type: "string", multiple: true },
      request: { type: "string", multiple: true },
      source: { type: "string", multiple: true },
    },
  });
  if (Object.values(values).some(entries => entries.length !== 1)) return undefined;
  const { db, scope, limit, execution, "since-ms": since, "until-ms": until, event, request, source } = values;
  const path = db?.[0];
  const scope_id = scope?.[0];
  const requested_limit = limit?.[0] ?? String(default_limit);
  if (!path || path.includes("\0") || (scope && !scope_id) || !/^[1-9][0-9]{0,2}$/.test(requested_limit)) return undefined;
  const row_limit = Number(requested_limit);
  if (row_limit > max_limit) return undefined;
  if (kind !== "scope" && (since || until || event || request || source)) return undefined;
  if (!detail) return { db: path, limit: row_limit, scope: scope_id, execution: execution?.[0] === true };
  if (scope || execution || !is_inspect_ref(id)) return undefined;

  let target: InspectTarget;
  if (kind === "scope") {
    const since_ms = parse_inspect_time(since?.[0], 0);
    const until_ms = parse_inspect_time(until?.[0], Number.MAX_SAFE_INTEGER);
    if (since_ms === undefined || until_ms === undefined || since_ms > until_ms) return undefined;
    let lookup: ScopeLookup | undefined;
    if (event) {
      if (!is_inspect_ref(event[0]) || request || source) return undefined;
      lookup = { kind: "event", id: event[0] };
    } else if (request) {
      if (!is_inspect_ref(request[0]) || (source && !is_inspect_ref(source[0]))) return undefined;
      lookup = { kind: "request", id: request[0], source: source?.[0] };
    } else if (source) return undefined;
    target = { kind, id, since_ms, until_ms, lookup };
  } else target = { kind, id };
  return { db: path, limit: row_limit, target };
}

async function run_cli(args: string[]): Promise<number> {
  const [command, ...flags] = args;
  if (args.length === 0 || (command === "--help" && flags.length === 0) ||
    (command === "inspect" && flags.length === 1 && flags[0] === "--help")) {
    process.stdout.write(help);
    return 0;
  }
  if (command === "mark-at") {
    const [cutoff] = flags;
    if (flags.length !== 1 || !cutoff || !/^[1-9]\d{12}$/.test(cutoff) || process.stdin.isTTY) return write_error("invalid_arguments");
    try {
      const { get_mark_facts_at } = await import("../context/mark.js");
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of process.stdin) {
        size += chunk.length;
        if (size > 2 * 1024 * 1024) return write_error("invalid_arguments");
        chunks.push(chunk);
      }
      const text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
      process.stdout.write(`${JSON.stringify(get_mark_facts_at(text, Number(cutoff)))}\n`);
      return 0;
    } catch { return write_error("invalid_arguments"); }
  }
  const api_command = api_commands.safeParse(command);
  if (api_command.success) {
    if (flags.length === 1 && flags[0] === "--help") {
      process.stdout.write(`Usage: pnpm --silent hrafn ${api_usage[api_command.data]}\n\n${api_help}\n`);
      return 0;
    }
    return run_api_command(api_command.data, flags, write_error);
  }
  if (command !== "inspect") return write_error("invalid_arguments");

  let options: InspectOptions | undefined;
  try {
    options = parse_inspect_options(flags);
  } catch {
    return write_error("invalid_arguments");
  }
  if (options === undefined) return write_error("invalid_arguments");

  try {
    const result = inspect_database(options);
    if (result.kind !== "ok") return write_error(result.kind);
    process.stdout.write(`${JSON.stringify(result.report)}\n`);
    return 0;
  } catch {
    return write_error("database_unavailable");
  }
}

process.exitCode = await run_cli(process.argv.slice(2));

import { parseArgs } from "node:util";
import { api_commands, api_errors, api_help, api_usage, run_api_command } from "./api-client.js";
import { inspect_database, type InspectOptions } from "./inspect.js";

const default_limit = 20;
const max_limit = 100;
const help = `Usage: pnpm --silent hrafn inspect --db <path> [--scope <id>] [--limit <n>] [--execution]

Inspect an existing Hrafn SQLite database. Prints redacted JSON.
  --db <path>    Database file to inspect (required)
  --scope <id>   Filter by exact ConversationScope ID
  --limit <n>    Recent rows per table (1-${max_limit}, default ${default_limit})
  --execution    Include order execution, reconciliation, and fill counts
  --help         Show this help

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
};

function write_error(kind: keyof typeof errors): number {
  const error = errors[kind];
  const hint = "hint" in error ? error.hint : undefined;
  process.stderr.write(`${JSON.stringify({ schema_version: 1, error: { code: error.code, hint } })}\n`);
  return error.exit;
}

function parse_inspect_options(args: string[]): InspectOptions | undefined {
  const { values } = parseArgs({
    args,
    options: {
      db: { type: "string", multiple: true },
      scope: { type: "string", multiple: true },
      limit: { type: "string", multiple: true },
      execution: { type: "boolean", multiple: true },
    },
  });
  const { db, scope, limit, execution } = values;
  const path = db?.[0];
  const scope_id = scope?.[0];
  const requested_limit = limit?.[0] ?? String(default_limit);
  if (db?.length !== 1 || !path || path.includes("\0")) return undefined;
  if (scope && (scope.length !== 1 || !scope_id)) return undefined;
  if (limit && (limit.length !== 1 || !/^[1-9][0-9]{0,2}$/.test(requested_limit))) return undefined;
  if (execution && execution.length !== 1) return undefined;
  const row_limit = Number(requested_limit);
  if (row_limit > max_limit) return undefined;
  const options = { db: path, limit: row_limit, execution: execution?.[0] === true };
  return scope_id === undefined ? options : { ...options, scope: scope_id };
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

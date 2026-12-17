import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { ParseError } from "../contracts/protocols.js";
import { assembled_roles } from "./assembled.js";
import { build_role_env, parse_role_config_for_startup } from "./config.js";
import { parse_bootstrap_options, type Role } from "./options.js";

const usage = `Usage: pnpm dev --help
       HRAFN_DB_PATH=<absolute-path> pnpm dev --roles=core

       pnpm dev --roles=agent
       pnpm dev --roles=core,agent
       pnpm start:reconciler

Starts core, agent and reconciler in isolated processes. Set API_AUTH_TOKEN to enable the loopback API.
Agent needs HRAFN_DB_PATH, TOOL_RUNTIME_PORT and TOOL_RUNTIME_TOKEN.
For startup model selection, set LLM_MODEL and either ANTHROPIC_API_KEY or the Agent credential reference and directory.
After import, keep HRAFN_AGENT_SECRET_DIR and use the persisted model selection.
Set ANTHROPIC_MAX_TOKENS only when the startup Messages endpoint requires max_tokens.
Reconciler needs HRAFN_DB_PATH and either HRAFN_HL_TESTNET_READ or the simulator read settings.
Every selected role must pass preflight before any role starts.
`;

function format_parse_error(error: ParseError): string {
  return [...error.path, error.reason].join(": ");
}

function get_bootstrap_failure(roles: readonly Role[], source: Readonly<NodeJS.ProcessEnv>): string | undefined {
  for (const role of roles) {
    const config = parse_role_config_for_startup(role, source);
    if (config.kind === "error") return `${role}: ${format_parse_error(config.error)}`;
  }
  if (roles.some((role) => !assembled_roles.has(role))) {
    return `bootstrap not implemented: ${roles.join(",")}`;
  }
}

function start_role_processes(roles: readonly Role[], source: Readonly<NodeJS.ProcessEnv>): void {
  const entry = fileURLToPath(new URL("./role-process.ts", import.meta.url));
  const loader = import.meta.resolve("tsx");
  const children = roles.map((role) => {
    const child = spawn(process.execPath, ["--import", loader, entry, `--roles=${role}`], {
      env: {
        ...build_role_env(role, source),
        TMPDIR: source.TMPDIR,
        TSX_DISABLE_CACHE: source.TSX_DISABLE_CACHE,
        // Node copies parent coverage into a spawn environment unless it has this own key.
        NODE_V8_COVERAGE: undefined,
      },
      shell: false,
      stdio: ["inherit", "inherit", "inherit", "ipc"],
    });
    child.on("error", () => process.stderr.write(`could not run role process: ${role}\n`));
    return child;
  });

  let stopping = false;
  function stop_roles(): void {
    stopping = true;
    for (const child of children) child.kill("SIGTERM");
  }
  process.on("SIGTERM", stop_roles);
  process.on("SIGINT", stop_roles);
  let remaining = children.length;
  for (const child of children) {
    child.once("close", (status, signal) => {
      if (!stopping && status !== 0) {
        process.exitCode = status ?? 1;
        stop_roles();
      }
      if (--remaining === 0) {
        process.off("SIGTERM", stop_roles);
        process.off("SIGINT", stop_roles);
      }
    });
  }
}

function run_bootstrap(): void {
  const parsed = parse_bootstrap_options(process.argv.slice(2));
  if (parsed.kind === "error") {
    process.stderr.write(`${format_parse_error(parsed.error)}\n`);
    process.exitCode = 1;
    return;
  }
  if (parsed.value.kind === "help") {
    process.stdout.write(usage);
    return;
  }
  const { roles } = parsed.value;
  const failure = get_bootstrap_failure(roles, process.env);
  if (failure !== undefined) {
    process.stderr.write(`${failure}\n`);
    process.exitCode = 1;
    return;
  }
  start_role_processes(roles, process.env);
}

run_bootstrap();

import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { ParseError } from "../contracts/protocols.js";
import { assembled_roles } from "./assembled.js";
import { build_role_env, parse_role_config } from "./config.js";
import { parse_bootstrap_options, type Role } from "./options.js";

const usage = `Usage: pnpm dev --help
       pnpm dev --roles=core,agent,reconciler

hrafn bootstrap skeleton: services are not implemented.
Select any nonempty combination of core, agent, reconciler without duplicates.
All roles are checked before startup; this version starts no services.
`;

function format_parse_error(error: ParseError): string {
  return [...error.path, error.reason].join(": ");
}

function get_bootstrap_failure(roles: readonly Role[], source: Readonly<NodeJS.ProcessEnv>): string | undefined {
  for (const role of roles) {
    const config = parse_role_config(role, source);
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
      // Node copies parent coverage into a spawn environment unless it has this own key.
      env: { ...build_role_env(role, source), NODE_V8_COVERAGE: undefined },
      shell: false,
      stdio: "inherit",
    });
    child.on("error", () => process.stderr.write(`could not run role process: ${role}\n`));
    return child;
  });

  for (const child of children) {
    child.once("close", (status) => {
      if (status === 0 || process.exitCode !== undefined) return;
      process.exitCode = status ?? 1;
      for (const sibling of children) {
        if (sibling !== child) sibling.kill();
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

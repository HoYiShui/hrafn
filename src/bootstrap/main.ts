import type { ParseError } from "../contracts/protocols.js";
import { parse_role_config } from "./config.js";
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

function get_bootstrap_failure(roles: readonly Role[]): string {
  for (const role of roles) {
    const config = parse_role_config(role, process.env);
    if (config.kind === "error") return `${role}: ${format_parse_error(config.error)}`;
  }
  return `bootstrap not implemented: ${roles.join(",")}`;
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
  process.stderr.write(`${get_bootstrap_failure(parsed.value.roles)}\n`);
  process.exitCode = 1;
}

run_bootstrap();

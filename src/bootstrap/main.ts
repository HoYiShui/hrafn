import { parse_bootstrap_options } from "./options.js";

const usage = `Usage: pnpm dev --help
       pnpm dev --roles=core,agent,reconciler

hrafn bootstrap skeleton: services are not implemented.
Select any nonempty combination of core, agent, reconciler without duplicates.
All roles are checked before startup; this version starts no services.
`;

try {
  const options = parse_bootstrap_options(process.argv.slice(2));
  if (options.kind === "help") {
    process.stdout.write(usage);
  } else {
    // No role is implemented in this version; reject the entire selection before startup.
    throw new Error(`bootstrap not implemented: ${options.roles.join(",")}`);
  }
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : "Invalid bootstrap options"}\n`);
  process.exitCode = 1;
}

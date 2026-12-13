import { assembled_roles } from "./assembled.js";
import { parse_role_config_for_startup, type RoleConfig } from "./config.js";
import { parse_bootstrap_options } from "./options.js";

async function start_role(config: RoleConfig): Promise<void> {
  switch (config.kind) {
    case "core": {
      const { start_core } = await import("./core.js");
      await start_core(config);
      return;
    }
    case "agent": {
      const { start_agent } = await import("./agent.js");
      await start_agent(config);
      return;
    }
    case "reconciler": {
      const { start_reconciler } = await import("./reconciler.js");
      await start_reconciler(config);
      return;
    }
  }
}

const options = parse_bootstrap_options(process.argv.slice(2));
if (options.kind === "error" || options.value.kind !== "roles" || options.value.roles.length !== 1) {
  process.stderr.write("role process requires exactly one role\n");
  process.exitCode = 1;
} else {
  const [role] = options.value.roles;
  const config = parse_role_config_for_startup(role, process.env);
  if (config.kind === "error") {
    process.stderr.write(`${role}: ${[...config.error.path, config.error.reason].join(": ")}\n`);
    process.exitCode = 1;
  } else {
    if (!assembled_roles.has(role)) {
      process.stderr.write(`bootstrap not implemented: ${role}\n`);
      process.exitCode = 1;
    } else {
      try {
        await start_role(config.value);
      } catch {
        process.stderr.write(`${role}: service unavailable\n`);
        process.exitCode = 1;
      } finally {
        if (process.connected) process.disconnect();
      }
    }
  }
}

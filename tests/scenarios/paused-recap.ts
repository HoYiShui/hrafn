import { once } from "node:events";
import { parse_role_config_for_startup } from "../../src/bootstrap/config.js";
import { start_core } from "../../src/bootstrap/core.js";

const config = parse_role_config_for_startup("core", process.env);
if (config.kind !== "ok" || config.value.kind !== "core") throw new Error("Missing isolated core configuration");
await start_core(config.value, undefined, async (_claim, signal) => {
  process.stdout.write("recap_claimed\n");
  if (!signal.aborted) await once(signal, "abort");
  throw signal.reason;
});

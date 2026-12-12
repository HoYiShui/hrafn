import type { RoleConfig } from "./config.js";

export function start_core(_config: Extract<RoleConfig, { kind: "core" }>): never {
  throw new Error("bootstrap not implemented: core");
}

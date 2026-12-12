import type { RoleConfig } from "./config.js";

export function start_agent(_config: Extract<RoleConfig, { kind: "agent" }>): never {
  throw new Error("bootstrap not implemented: agent");
}

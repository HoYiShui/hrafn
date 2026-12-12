import type { RoleConfig } from "./config.js";

export function start_reconciler(_config: Extract<RoleConfig, { kind: "reconciler" }>): never {
  throw new Error("bootstrap not implemented: reconciler");
}

import type { Role } from "./options.js";

export const assembled_roles: ReadonlySet<Role> = new Set(["core", "agent", "reconciler"]);

import { z } from "zod";
import type { NonEmpty, ParseError, Result } from "../contracts/protocols.js";

const role_schema = z.enum(["core", "agent", "reconciler"]);
const roles_schema = z.tuple([role_schema], role_schema);

export type Role = z.infer<typeof role_schema>;
export type BootstrapOptions = Readonly<{ kind: "help" }>
  | Readonly<{ kind: "roles"; roles: NonEmpty<Role> }>;

export function parse_bootstrap_options(args: readonly string[]): Result<BootstrapOptions, ParseError> {
  const [argument] = args;
  if (args.length !== 1 || argument === undefined) {
    return { kind: "error", error: { path: [], reason: "expected --help or --roles" } };
  }
  if (argument === "--help") return { kind: "ok", value: { kind: "help" } };
  if (!argument.startsWith("--roles=")) {
    return { kind: "error", error: { path: ["roles"], reason: "expected --roles" } };
  }

  const parsed = roles_schema.safeParse(argument.slice("--roles=".length).split(","));
  if (!parsed.success) {
    return { kind: "error", error: { path: ["roles"], reason: "expected a list of known roles" } };
  }
  if (new Set(parsed.data).size !== parsed.data.length) {
    return { kind: "error", error: { path: ["roles"], reason: "duplicate roles" } };
  }
  return { kind: "ok", value: { kind: "roles", roles: parsed.data } };
}

import { z } from "zod";

const roles_schema = z.array(z.enum(["core", "agent", "reconciler"]))
  .nonempty()
  .refine((roles) => new Set(roles).size === roles.length, "Duplicate roles are not allowed");

const options_schema = z.union([
  z.tuple([z.literal("--help")]).transform(() => ({ kind: "help" as const })),
  z.tuple([z.string().startsWith("--roles=")])
    .transform(([argument]) => argument.slice("--roles=".length).split(","))
    .pipe(roles_schema)
    .transform((roles) => ({ kind: "roles" as const, roles })),
]);

export type BootstrapOptions = z.infer<typeof options_schema>;

export function parse_bootstrap_options(args: readonly string[]): BootstrapOptions {
  return options_schema.parse(args);
}

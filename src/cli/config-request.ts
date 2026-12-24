import { parseArgs, type ParseArgsOptionsConfig } from "node:util";
import { z } from "zod";
import { request_id } from "../adapters/http/protocol.js";
import { preference_scope } from "../contracts/preferences.js";

export const revision_arg = z.string().regex(/^(0|[1-9][0-9]*)$/).transform(Number).pipe(z.int().nonnegative());
const confirmation_flags = {
  "dry-run": { type: "boolean", multiple: true }, confirm: { type: "boolean", multiple: true },
  "request-id": { type: "string", multiple: true }, "expected-version": { type: "string", multiple: true },
  "preview-id": { type: "string", multiple: true },
} as const;

type ConfirmationFlags = ReturnType<typeof parseArgs<{ options: typeof confirmation_flags }>>["values"];

export function parse_config_flags<T extends ParseArgsOptionsConfig>(args: string[], options: T) {
  const { values } = parseArgs({ args, options: { ...confirmation_flags, ...options } });
  if (Object.values(values).every(entries => Array.isArray(entries) && entries.length === 1)) return values;
}

export function parse_config_confirmation(values: ConfirmationFlags) {
  if (values["dry-run"]) {
    if (values.confirm || values["request-id"] || values["expected-version"] || values["preview-id"]) return;
    return { kind: "preview" } as const;
  }
  const id = request_id.safeParse(values["request-id"]?.[0]);
  const version = revision_arg.safeParse(values["expected-version"]?.[0]);
  if (!id.success || !version.success || values.confirm?.[0] !== true) return;
  return { kind: "confirm", id: id.data,
    fields: { confirmed: true, expected_version: version.data, preview_id: values["preview-id"]?.[0] } } as const;
}

export function parse_config_scope(selector: string | undefined) {
  return preference_scope.safeParse(selector === "global" ? { kind: "global" }
    : { kind: "session", session_ref: /^session:([^:]+)$/.exec(selector ?? "")?.[1] });
}

export function build_config_request<Kind extends string, Schema extends z.ZodObject>(kind: Kind, path: string, schema: Schema,
  post?: { input: object; id?: string }) {
  return { kind, management: true as const, path, schema, body: post && JSON.stringify(post.input), id: post?.id };
}

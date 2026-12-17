import { z } from "zod";

export const preference_scope = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("global") }),
  z.strictObject({ kind: z.literal("session"), session_ref: z.uuid() }),
]);

export type PreferenceScope = z.output<typeof preference_scope>;

export const preference_path = "/v1/preferences";

export function is_preference_path(pathname: string): boolean {
  return pathname === preference_path || pathname.startsWith(`${preference_path}/`);
}

export const preference_key = z.enum(["language", "timezone"]);
export const preference_version = z.int().nonnegative();
export const preference_defaults = { language: "auto", timezone: "Asia/Shanghai" } as const;

function is_language_tag(value: string): boolean {
  try { return Intl.getCanonicalLocales(value).length === 1; } catch { return false; }
}

function is_named_timezone(value: string): boolean {
  try { new Intl.DateTimeFormat("en", { timeZone: value }); return true; } catch { return false; }
}

const language = z.union([z.literal("auto"), z.string().max(64).regex(/^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$/).refine(is_language_tag)]);
const timezone = z.string().max(64).regex(/^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)*$/).refine(is_named_timezone);
export const model_preferences = z.strictObject({
  version: z.literal(1), kind: z.literal("model_preferences"), language, timezone: timezone.nullable(),
});
export type ModelPreferences = z.infer<typeof model_preferences>;

const authorization = { expected_version: preference_version, confirmed: z.literal(true) };

export const preference_change = z.union([
  z.strictObject({ ...authorization, action: z.literal("set"), key: z.literal("language"), value: language }),
  z.strictObject({ ...authorization, action: z.literal("set"), key: z.literal("timezone"), value: timezone }),
  z.strictObject({ ...authorization, action: z.literal("clear"), key: preference_key }),
]);

const source = z.enum(["default", "global", "session"]);
export const preference_state = z.strictObject({
  kind: z.literal("preferences"), scope: preference_scope, version: preference_version, global_version: preference_version,
  explicit: z.strictObject({ language: language.nullable(), timezone: timezone.nullable() }),
  effective: z.strictObject({
    language: z.strictObject({ value: language, source, source_version: preference_version }),
    timezone: z.strictObject({ value: timezone, source, source_version: preference_version }),
  }),
});

export const preference_receipt = z.strictObject({
  kind: z.literal("applied"), scope: preference_scope, version: preference_version.positive(),
});

import { z } from "zod";

export const session_preference_scope = z.strictObject({ kind: z.literal("session"), session_ref: z.uuid() });
export const preference_scope = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("global") }), session_preference_scope,
]);

export type PreferenceScope = z.output<typeof preference_scope>;

export const preference_path = "/v1/preferences";
export const config_status_path = "/v1/config/status";

export function is_config_status_path(pathname: string): boolean {
  return pathname === config_status_path || pathname.startsWith(`${config_status_path}/`);
}

export function is_preference_management_path(pathname: string): boolean {
  return pathname === preference_path || pathname.startsWith(`${preference_path}/`) || is_config_status_path(pathname);
}

export const preference_key = z.enum(["language", "timezone", "ordinary_reminders", "default_connection", "timeout_ms", "max_tokens"]);
export const preference_version = z.int().nonnegative();
export const preference_defaults = { language: "auto", timezone: "Asia/Shanghai", ordinary_reminders: true,
  default_connection: null, timeout_ms: null, max_tokens: null } as const;
export const model_parameter_fields = { timeout_ms: z.int().positive().max(300000), max_tokens: z.int().positive() };
const default_connection = z.string().max(128).regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]*$/);
export const config_preview_id = z.string().regex(/^[a-f0-9]{64}$/);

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

const preference_set = { action: z.literal("set") };
export const preference_edit = z.union([
  z.strictObject({ ...preference_set, key: z.literal("language"), value: language }),
  z.strictObject({ ...preference_set, key: z.literal("timezone"), value: timezone }),
  z.strictObject({ ...preference_set, key: z.literal("ordinary_reminders"), value: z.boolean() }),
  z.strictObject({ ...preference_set, key: z.literal("default_connection"), value: default_connection }),
  z.strictObject({ ...preference_set, key: z.literal("timeout_ms"), value: model_parameter_fields.timeout_ms }),
  z.strictObject({ ...preference_set, key: z.literal("max_tokens"), value: model_parameter_fields.max_tokens }),
  z.strictObject({ action: z.literal("clear"), key: preference_key }),
]);
const confirmation = { expected_version: preference_version, confirmed: z.literal(true), preview_id: config_preview_id.optional() };
const [set_language, set_timezone, set_reminders, set_connection, set_timeout, set_max_tokens, clear_preference] = preference_edit.options;
export const preference_change = z.union([
  set_language.extend(confirmation), set_timezone.extend(confirmation), set_reminders.extend(confirmation),
  set_connection.extend(confirmation), set_timeout.extend(confirmation), set_max_tokens.extend(confirmation),
  clear_preference.extend(confirmation),
]);

export function requires_preference_preview(key: z.infer<typeof preference_key>): boolean {
  return key === "default_connection" || key === "timeout_ms" || key === "max_tokens";
}

export const preference_source = z.enum(["default", "global", "session"]);
export function effective_value<T extends z.ZodType>(value: T) {
  return z.strictObject({ value, source: preference_source, source_version: preference_version });
}
export const preference_state = z.strictObject({
  kind: z.literal("preferences"), scope: preference_scope, version: preference_version, global_version: preference_version,
  explicit: z.strictObject({ language: language.nullable(), timezone: timezone.nullable(), ordinary_reminders: z.boolean().nullable(),
    default_connection: default_connection.nullable(), timeout_ms: model_parameter_fields.timeout_ms.nullable(),
    max_tokens: model_parameter_fields.max_tokens.nullable() }),
  effective: z.strictObject({ language: effective_value(language), timezone: effective_value(timezone),
    ordinary_reminders: effective_value(z.boolean()), default_connection: effective_value(default_connection.nullable()),
    timeout_ms: effective_value(model_parameter_fields.timeout_ms.nullable()),
    max_tokens: effective_value(model_parameter_fields.max_tokens.nullable()) }),
});

export const preference_receipt = z.strictObject({
  kind: z.literal("applied"), scope: preference_scope, version: preference_version.positive(),
});

const preference_versions = z.strictObject({ scope_version: preference_version, global_version: preference_version });
export type PreferenceVersions = z.infer<typeof preference_versions>;

export function get_preference_versions(state: Pick<z.infer<typeof preference_state>, "version" | "global_version">): PreferenceVersions {
  return { scope_version: state.version, global_version: state.global_version };
}

export function build_model_preferences(state: z.infer<typeof preference_state>): ModelPreferences {
  return model_preferences.parse({ version: 1, kind: "model_preferences", language: state.effective.language.value,
    timezone: state.effective.timezone.source === "default" ? null : state.effective.timezone.value });
}

export const preference_preview = z.strictObject({
  kind: z.literal("preference_preview"), scope: preference_scope, expected_version: preference_version,
  preview_id: config_preview_id, edit: preference_edit,
  current: preference_state, proposed: preference_state,
  impact: z.enum(["GLOBAL_DEFAULT", "SESSION_OVERRIDE", "CONNECTION_PRESELECTION_ONLY"]),
});

export const preference_adoption = z.strictObject({
  version: z.literal(1), kind: z.literal("preference_adoption"), applied_version: preference_versions,
});

const live_run = { run_ref: z.string().min(1), run_status: z.enum(["queued", "running"]) };
const active_run = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("no_active_run") }),
  z.strictObject({ ...live_run, state: z.enum(["awaiting_model_request", "unsupported_model", "version_unknown"]) }),
  z.strictObject({ ...live_run, state: z.literal("adopted"), applied_version: preference_versions }),
]);

export const preference_change_summary = z.strictObject({
  request_id: z.string().min(1).max(128), version: preference_version.positive(), expected_version: preference_version,
  action: z.enum(["set", "clear"]), key: preference_key, changed_at_ms: z.int().nonnegative(),
});

export const config_status = z.strictObject({
  kind: z.literal("config_status"), resource: z.literal("preferences"), scope: preference_scope, owner_role: z.literal("agent"),
  desired_version: preference_versions, latest_change: preference_change_summary.nullable(), active_run,
  resolution: z.discriminatedUnion("state", [
    preference_state.pick({ explicit: true, effective: true }).extend({
      state: z.literal("ready_for_new_run"), effective_version: preference_versions, failure_reason: z.null(),
    }),
    z.strictObject({ state: z.literal("failed"), effective_version: z.null(), failure_reason: z.literal("INVALID_STORED_PREFERENCES") }),
  ]),
});

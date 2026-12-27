import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { request_id } from "../adapters/http/protocol.js";
import { config_status, get_preference_versions, preference_adoption, preference_change, preference_change_summary,
  preference_defaults, preference_edit, preference_preview, preference_scope, preference_state, requires_preference_preview, type PreferenceScope } from "../contracts/preferences.js";
import { cancel_muted_ordinary_reminders } from "../delivery/ordinary-reminders.js";
import { define_operation } from "./db-operation.js";

const global_scope = { kind: "global" } as const;

type ExplicitPreferences = z.infer<typeof preference_state>["explicit"] & { version: number };

function get_preference_scope_key(scope: PreferenceScope): string {
  return scope.kind === "global" ? "global" : scope.session_ref;
}

export function get_preference_session_error(db: DatabaseSync, scope: PreferenceScope) {
  if (scope.kind === "global") return;
  const row = db.prepare("SELECT status FROM trading_sessions WHERE id = ?").get(scope.session_ref);
  if (!row) return { kind: "not_found" } as const;
  if (row.status !== "active") return { kind: "session_archived" } as const;
}

function get_explicit_preferences(db: DatabaseSync, scope: PreferenceScope): ExplicitPreferences {
  const row = db.prepare("SELECT version, language, timezone, ordinary_reminders, default_connection, timeout_ms, max_tokens FROM preferences WHERE scope_key = ?")
    .get(get_preference_scope_key(scope)) as (Omit<ExplicitPreferences, "ordinary_reminders"> & { ordinary_reminders: 0 | 1 | null }) | undefined;
  return row ? { ...row, ordinary_reminders: row.ordinary_reminders === null ? null : row.ordinary_reminders === 1 }
    : { version: 0, language: null, timezone: null, ordinary_reminders: null, default_connection: null, timeout_ms: null, max_tokens: null };
}

function get_effective_preference<K extends keyof typeof preference_defaults>(key: K, scope: PreferenceScope,
  explicit: ExplicitPreferences, global: ExplicitPreferences) {
  const value = explicit[key];
  if (value !== null) return { value, source: scope.kind, source_version: explicit.version };
  const inherited = global[key];
  if (inherited !== null) return { value: inherited, source: "global", source_version: global.version } as const;
  return { value: preference_defaults[key], source: "default", source_version: 0 } as const;
}

export function get_preferences(db: DatabaseSync, scope: PreferenceScope) {
  const error = get_preference_session_error(db, scope);
  if (error) return error;
  const scoped = get_explicit_preferences(db, scope);
  const global = scope.kind === "global" ? scoped : get_explicit_preferences(db, global_scope);
  return build_preferences(scope, scoped, global);
}

function build_preferences(scope: PreferenceScope, scoped: ExplicitPreferences, global: ExplicitPreferences) {
  const { version, ...explicit } = scoped;
  return { kind: "preferences" as const, scope, version, global_version: global.version, explicit, effective: {
    language: get_effective_preference("language", scope, scoped, global),
    timezone: get_effective_preference("timezone", scope, scoped, global),
    ordinary_reminders: get_effective_preference("ordinary_reminders", scope, scoped, global),
    default_connection: get_effective_preference("default_connection", scope, scoped, global),
    timeout_ms: get_effective_preference("timeout_ms", scope, scoped, global),
    max_tokens: get_effective_preference("max_tokens", scope, scoped, global),
  } };
}

type PreferenceEdit = z.infer<typeof preference_edit>;

function build_preference_preview(db: DatabaseSync, scope: PreferenceScope, edit: PreferenceEdit): z.infer<typeof preference_preview> {
  const explicit = get_explicit_preferences(db, scope);
  const global = scope.kind === "global" ? explicit : get_explicit_preferences(db, global_scope);
  const updated = { ...explicit, version: explicit.version + 1, [edit.key]: edit.action === "set" ? edit.value : null };
  const current = build_preferences(scope, explicit, global);
  const proposed = build_preferences(scope, updated, scope.kind === "global" ? updated : global);
  const instance = db.prepare("SELECT id FROM conversation_scopes WHERE kind='general' ORDER BY rowid LIMIT 1").get()?.id;
  const preview_id = createHash("sha256").update(JSON.stringify([db.location(), instance, current, edit])).digest("hex");
  return { kind: "preference_preview", scope, expected_version: explicit.version, preview_id, current, proposed, edit,
    impact: edit.key === "default_connection" ? "CONNECTION_PRESELECTION_ONLY" : scope.kind === "global" ? "GLOBAL_DEFAULT" : "SESSION_OVERRIDE" };
}

type ConfigStatus = z.infer<typeof config_status>;

function get_active_run_preference_adoption(db: DatabaseSync, scope: PreferenceScope): ConfigStatus["active_run"] {
  const run = db.prepare(`SELECT id AS run_ref, status AS run_status FROM agent_runs
    WHERE scope_id=(SELECT id FROM conversation_scopes WHERE kind=? AND session_id IS ?
      ORDER BY id=(SELECT scope_id FROM personal_main_conversation WHERE singleton=1) DESC, rowid LIMIT 1)
      AND status IN ('queued','running')`)
    .get(scope.kind === "global" ? "general" : "session", scope.kind === "global" ? null : scope.session_ref) as
    { run_ref: string; run_status: "queued" | "running" } | undefined;
  if (!run) return { state: "no_active_run" };
  const first = db.prepare(`SELECT s.id AS step_id,m.provider FROM agent_steps s JOIN model_calls m ON m.step_id=s.id
    WHERE s.run_id=? ORDER BY s.step_index LIMIT 1`).get(run.run_ref) as { step_id: string; provider: string } | undefined;
  if (!first) return { ...run, state: "awaiting_model_request" };
  if (first.provider !== "anthropic") return { ...run, state: "unsupported_model" };
  const rows = db.prepare(`SELECT state_json FROM checkpoints WHERE run_id=? AND step_id=?
    AND state_json->>'$.kind'='preference_adoption' LIMIT 2`).all(run.run_ref, first.step_id);
  const adoption = rows.length === 1 && preference_adoption.safeParse(JSON.parse(String(rows[0]?.state_json)));
  return adoption && adoption.success ? { ...run, state: "adopted", applied_version: adoption.data.applied_version }
    : { ...run, state: "version_unknown" };
}

function get_config_status(db: DatabaseSync, scope: PreferenceScope): ConfigStatus | { kind: "not_found" | "session_archived" } {
  const state = get_preferences(db, scope);
  if (state.kind !== "preferences") return state;
  const desired_version = get_preference_versions(state);
  const change = db.prepare(`SELECT request_id,version,expected_version,action,key,changed_at AS changed_at_ms
    FROM preference_changes WHERE scope_key=? AND version=?`).get(get_preference_scope_key(scope), state.version);
  const preferences = preference_state.safeParse(state);
  return { kind: "config_status", resource: "preferences", scope, owner_role: "agent", desired_version,
    latest_change: change ? preference_change_summary.parse(change) : null,
    active_run: get_active_run_preference_adoption(db, scope),
    resolution: preferences.success ? { state: "ready_for_new_run", effective_version: desired_version, failure_reason: null,
      explicit: preferences.data.explicit, effective: preferences.data.effective }
      : { state: "failed", effective_version: null, failure_reason: "INVALID_STORED_PREFERENCES" } };
}

export const preference_operations = {
  get_preferences: define_operation("read", preference_scope, get_preferences),
  get_config_status: define_operation("read", preference_scope, get_config_status),
  get_preference_preview: define_operation("read", z.strictObject({ scope: preference_scope, edit: preference_edit }),
    (db, { scope, edit }) => get_preference_session_error(db, scope) ?? build_preference_preview(db, scope, edit)),
  update_preference: define_operation("write", z.strictObject({ scope: preference_scope, change: preference_change, request_id }),
    (db, { scope, change, request_id }) => {
      const error = get_preference_session_error(db, scope);
      if (error) return error;
      const key = get_preference_scope_key(scope);
      const value = change.action === "set" ? change.value : null;
      const identity = [key, change.expected_version, change.action, change.key, value];
      if (change.preview_id) identity.push(change.preview_id);
      const fingerprint = createHash("sha256").update(JSON.stringify(identity)).digest("hex");
      const prior = db.prepare("SELECT fingerprint, version FROM preference_requests WHERE request_id = ?").get(request_id);
      if (prior) {
        if (prior.fingerprint !== fingerprint) return { kind: "idempotency_conflict" } as const;
        return { kind: "applied", scope, version: Number(prior.version) } as const;
      }
      const current = get_explicit_preferences(db, scope);
      if (current.version !== change.expected_version) return { kind: "revision_conflict" } as const;
      if (change.preview_id || requires_preference_preview(change.key)) {
        const edit = preference_edit.parse(change.action === "set" ? { action: "set", key: change.key, value }
          : { action: "clear", key: change.key });
        if (build_preference_preview(db, scope, edit).preview_id !== change.preview_id) return { kind: "preview_conflict" } as const;
      }
      const previous_value = current[change.key];
      const updated = { ...current, [change.key]: value };
      const version = current.version + 1;
      const reminders = updated.ordinary_reminders === null ? null : Number(updated.ordinary_reminders);
      const now = Date.now();
      // The worker commits the scoped value, receipt, history and suppression in one write transaction.
      const values = [updated.language, updated.timezone, reminders, updated.default_connection, updated.timeout_ms, updated.max_tokens];
      db.prepare(`INSERT INTO preferences (scope_key, session_id, version, language, timezone, ordinary_reminders, default_connection, timeout_ms, max_tokens)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (scope_key) DO UPDATE SET version=excluded.version, language=excluded.language,
          timezone=excluded.timezone, ordinary_reminders=excluded.ordinary_reminders, default_connection=excluded.default_connection,
          timeout_ms=excluded.timeout_ms, max_tokens=excluded.max_tokens`)
        .run(key, scope.kind === "session" ? scope.session_ref : null, version, ...values);
      db.prepare("INSERT INTO preference_requests (request_id, fingerprint, version) VALUES (?, ?, ?)")
        .run(request_id, fingerprint, version);
      db.prepare(`INSERT INTO preference_changes
        (scope_key, version, expected_version, request_id, action, key, previous_value, language, timezone, ordinary_reminders,
         default_connection, timeout_ms, max_tokens, changed_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(key, version, change.expected_version, request_id, change.action, change.key,
          previous_value === null ? null : String(previous_value), ...values, now);
      if (change.key === "ordinary_reminders") cancel_muted_ordinary_reminders(db, scope, now);
      return { kind: "applied", scope, version } as const;
    }),
};

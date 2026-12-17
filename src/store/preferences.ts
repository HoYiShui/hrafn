import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { request_id } from "../adapters/http/protocol.js";
import { preference_change, preference_defaults, preference_scope, type PreferenceScope } from "../contracts/preferences.js";
import { define_operation } from "./db-operation.js";

const global_scope = { kind: "global" } as const;

type ExplicitPreferences = { version: number; language: string | null; timezone: string | null };

function get_preference_scope_key(scope: PreferenceScope): string {
  return scope.kind === "global" ? "global" : scope.session_ref;
}

function get_preference_session_error(db: DatabaseSync, scope: PreferenceScope) {
  if (scope.kind === "global") return;
  const row = db.prepare("SELECT status FROM trading_sessions WHERE id = ?").get(scope.session_ref);
  if (!row) return { kind: "not_found" } as const;
  if (row.status !== "active") return { kind: "session_archived" } as const;
}

function get_explicit_preferences(db: DatabaseSync, scope: PreferenceScope): ExplicitPreferences {
  const row = db.prepare("SELECT version, language, timezone FROM preferences WHERE scope_key = ?")
    .get(get_preference_scope_key(scope)) as ExplicitPreferences | undefined;
  return row ?? { version: 0, language: null, timezone: null };
}

function get_effective_preference(key: keyof typeof preference_defaults, scope: PreferenceScope,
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
  const { version, ...explicit } = scoped;
  return { kind: "preferences" as const, scope, version, global_version: global.version, explicit, effective: {
    language: get_effective_preference("language", scope, scoped, global),
    timezone: get_effective_preference("timezone", scope, scoped, global),
  } };
}

export const preference_operations = {
  get_preferences: define_operation("read", preference_scope, get_preferences),
  update_preference: define_operation("write", z.strictObject({ scope: preference_scope, change: preference_change, request_id }),
    (db, { scope, change, request_id }) => {
      const error = get_preference_session_error(db, scope);
      if (error) return error;
      const key = get_preference_scope_key(scope);
      const value = change.action === "set" ? change.value : null;
      const fingerprint = createHash("sha256")
        .update(JSON.stringify([key, change.expected_version, change.action, change.key, value])).digest("hex");
      const prior = db.prepare("SELECT fingerprint, version FROM preference_requests WHERE request_id = ?").get(request_id);
      if (prior) {
        if (prior.fingerprint !== fingerprint) return { kind: "idempotency_conflict" } as const;
        return { kind: "applied", scope, version: Number(prior.version) } as const;
      }
      const current = get_explicit_preferences(db, scope);
      if (current.version !== change.expected_version) return { kind: "revision_conflict" } as const;
      current[change.key] = value;
      const version = current.version + 1;
      // The worker commits the scoped value and its request receipt in one write transaction.
      db.prepare(`INSERT INTO preferences (scope_key, session_id, version, language, timezone) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (scope_key) DO UPDATE SET version=excluded.version, language=excluded.language, timezone=excluded.timezone`)
        .run(key, scope.kind === "session" ? scope.session_ref : null, version, current.language, current.timezone);
      db.prepare("INSERT INTO preference_requests (request_id, fingerprint, version) VALUES (?, ?, ?)")
        .run(request_id, fingerprint, version);
      return { kind: "applied", scope, version } as const;
    }),
};

import type { DatabaseSync } from "node:sqlite";
import { build_model_preferences, get_preference_versions, model_preferences, type ModelPreferences } from "../contracts/preferences.js";
import type { RunClaim } from "../runtime/run_lifecycle.js";
import { get_preferences } from "../store/preferences.js";

export function get_model_preferences(db: DatabaseSync, scope: RunClaim["scope"]) {
  const state = get_preferences(db, scope.kind === "general" ? { kind: "global" } : { kind: "session", session_ref: scope.session_ref });
  if (state.kind !== "preferences") return;
  return { preferences: build_model_preferences(state), applied_version: get_preference_versions(state) };
}

export function get_model_preferences_from_run(db: DatabaseSync, run: RunClaim["run_ref"]): ModelPreferences | undefined {
  const checkpoint = db.prepare(`SELECT state_json FROM checkpoints WHERE run_id=?
    AND json_extract(state_json,'$.kind')='model_preferences' AND step_id=(
      SELECT s.id FROM agent_steps s JOIN model_calls m ON m.step_id=s.id
      WHERE s.run_id=? ORDER BY s.step_index LIMIT 1
    )`).get(run, run);
  // A first model request without this checkpoint keeps the legacy instructions for the whole Run.
  return checkpoint ? model_preferences.parse(JSON.parse(String(checkpoint.state_json))) : undefined;
}

export function build_reply_language_instruction(language = "auto"): string {
  return language === "auto" ? "in the user's language."
    : `in the configured reply language (${language}). Use that language for user-facing prose, including replies sent through tools.`;
}

export function build_display_timezone_instruction(timezone: string | null | undefined): string {
  return timezone ? ` For display only, add local times in ${timezone} alongside source times when presenting timestamps.`
    + " Keep required UTC times and use the original timestamps for sampling, candle close boundaries, and trading decisions." : "";
}

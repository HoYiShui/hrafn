import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

export function fingerprint_config(payload: unknown): string {
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

export function get_config_preview_id(db: DatabaseSync, ...payload: unknown[]): string {
  const instance = db.prepare("SELECT id FROM conversation_scopes WHERE kind='general' ORDER BY rowid LIMIT 1").get()?.id;
  return fingerprint_config([db.location(), instance, ...payload]);
}

type ConfigPreview = { expected_version: number; preview_id: string | null };

export function get_config_confirmation_conflict(preview: ConfigPreview, change: ConfigPreview) {
  if (preview.expected_version !== change.expected_version) return { kind: "revision_conflict" } as const;
  if (preview.preview_id !== change.preview_id) return { kind: "preview_conflict" } as const;
}

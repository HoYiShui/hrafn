import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { request_id } from "../adapters/http/protocol.js";
import { telegram_target } from "../adapters/telegram/protocol.js";
import { telegram_change, telegram_confirmation_args, telegram_credential_ref, telegram_failure, telegram_settings,
  telegram_version, type TelegramChange, type TelegramSettings } from "../contracts/telegram-config.js";
import { define_operation } from "./db-operation.js";

const resource = { resource: "telegram", owner_role: "core" } as const;
const startup_input = z.object({ settings: telegram_settings, fingerprint: z.string().nullable() });
type Startup = z.infer<typeof startup_input>;
const stored_change = z.object({ version: telegram_version, expected_version: telegram_version, request_id,
  fingerprint: z.string(), settings_json: z.string(), apply_state: z.enum(["pending", "applied", "failed"]),
  failure_reason: telegram_failure.nullable(), operation_json: z.string() });

function read_change(row: unknown) {
  if (!row) return null;
  const { settings_json, operation_json, ...rest } = stored_change.parse(row);
  return { ...rest, settings: telegram_settings.parse(JSON.parse(settings_json)), operation: telegram_change.parse(JSON.parse(operation_json)) };
}

export function get_telegram_config(db: DatabaseSync) {
  const desired = read_change(db.prepare("SELECT * FROM telegram_config_changes ORDER BY version DESC LIMIT 1").get());
  const effective = desired?.apply_state === "applied" ? desired : desired && read_change(db.prepare(
    "SELECT * FROM telegram_config_changes WHERE apply_state='applied' ORDER BY version DESC LIMIT 1").get());
  return { desired, effective };
}

// Called in the same transaction that accepts an update or authorizes a delivery.
export function get_telegram_permission(db: DatabaseSync) {
  const row = db.prepare(`SELECT settings_json FROM telegram_config_changes
    WHERE apply_state='applied' ORDER BY version DESC LIMIT 1`).get();
  return row ? telegram_settings.parse(JSON.parse(z.string().parse(row.settings_json))) : null;
}

export function can_accept_telegram(db: DatabaseSync, source: string, chat: string, user: string, explicit_route = false) {
  const settings = get_telegram_permission(db);
  if (!settings) return !explicit_route;
  return settings.enabled && `telegram:${settings.bot_id}` === source && settings.chats.includes(chat) && settings.users.includes(user);
}

function digest(data: unknown) {
  return createHash("sha256").update(JSON.stringify(data)).digest("hex");
}

function is_credential_revoked(db: DatabaseSync, ref: string) {
  return !!db.prepare(`SELECT 1 FROM telegram_config_changes revoked WHERE revoked.operation_json->>'$.action'='revoke'
    AND (revoked.revoked_credential_ref=? OR EXISTS (SELECT 1 FROM telegram_config_changes selected
      WHERE selected.version<revoked.version AND selected.settings_json->>'$.credential_ref'=?)) LIMIT 1`).get(ref, ref);
}

function get_route_preview(db: DatabaseSync, operation: Extract<TelegramChange, { action: "route" | "unroute" }>, settings: TelegramSettings) {
  const session = db.prepare(`SELECT s.route_json,s.status FROM trading_sessions s JOIN conversation_scopes c
    ON c.session_id=s.id AND c.kind='session' WHERE s.id=?`).get(operation.session_ref);
  const previous_target = typeof session?.route_json === "string" ? session.route_json : null;
  if (!session) return { previous_target, conflict: "SESSION_NOT_FOUND" };
  if (session.status !== "active") return { previous_target, conflict: "SESSION_ARCHIVED" };
  if (operation.action === "unroute") return { previous_target, conflict: null };
  if (!settings.chats.includes(operation.chat_id)) return { previous_target, conflict: "CHAT_NOT_ALLOWED" };
  const allocated = db.prepare(`SELECT 1 FROM trading_sessions WHERE status='active' AND id<>?
    AND route_json->>'$.channel'='telegram' AND route_json->>'$.chat_id'=?
    AND route_json->>'$.topic.kind'='topic' AND route_json->>'$.topic.topic_id'=?`).get(
    operation.session_ref, operation.chat_id, operation.topic_id);
  return { previous_target, conflict: allocated ? "TOPIC_ALREADY_ROUTED" : null };
}

function get_telegram_preview(db: DatabaseSync, startup: Startup, operation: TelegramChange) {
  const { desired, effective } = get_telegram_config(db);
  const source = desired ? "managed" as const : "startup" as const;
  // Once an instance has managed state, its startup authorization cannot be reapplied.
  const current = effective?.settings ?? (desired ? { ...desired.settings, enabled: false, credential_ref: null } : startup.settings);
  let target = current;
  let previous_target: string | null = null;
  let conflict: string | null = null;
  switch (operation.action) {
    case "import":
      if (desired) conflict = "ALREADY_MANAGED";
      break;
    case "enable":
      if (!current.credential_ref) conflict = "CREDENTIAL_UNAVAILABLE";
      else if (!current.chats.length || !current.users.length) conflict = "ALLOWLIST_REQUIRED";
      target = { ...current, enabled: true };
      break;
    case "disable":
      target = { ...current, enabled: false };
      break;
    case "revoke":
      target = { ...current, enabled: false, credential_ref: null };
      break;
    case "rotate":
      if (!desired && startup.settings.enabled) conflict = "IMPORT_STARTUP_FIRST";
      else if (is_credential_revoked(db, operation.credential_ref)) conflict = "CREDENTIAL_REVOKED";
      target = { ...current, credential_ref: operation.credential_ref };
      break;
    case "allow":
      if (!desired && startup.settings.enabled) conflict = "IMPORT_STARTUP_FIRST";
      target = { ...current, chats: operation.chats, users: operation.users };
      break;
    case "route": case "unroute": {
      const route = get_route_preview(db, operation, current);
      previous_target = route.previous_target;
      conflict = route.conflict ?? (source === "startup" ? "IMPORT_STARTUP_FIRST" : null);
      break;
    }
  }
  if (desired?.apply_state === "pending" && operation.action !== "disable" && operation.action !== "revoke" && operation.action !== "rotate") {
    conflict ??= "CHANGE_PENDING";
  }
  const expected_version = desired?.version ?? 0;
  const preview_id = digest({ operation, expected_version, target, previous_target, conflict,
    startup_fingerprint: source === "startup" ? startup.fingerprint : null });
  return { ...resource, kind: "telegram_preview" as const, source, operation, expected_version, target, previous_target, preview_id,
    conflicts: conflict ? [conflict] : [], pending_confirmation: conflict ? [] : ["UPDATE_INSTANCE_TELEGRAM"] };
}

function build_confirmation(version: number, id: string, pending: boolean, imported_credential = false) {
  return { ...resource, kind: "telegram_confirmation" as const, request_id: id, desired_version: version,
    state: pending ? "pending" as const : "applied" as const, imported_credential };
}

function needs_verification(action: TelegramChange["action"], target: TelegramSettings) {
  return action === "enable" || action === "rotate" || (action === "import" && target.enabled);
}

export const telegram_config_operations = {
  get_telegram_config: define_operation("read", z.undefined(), get_telegram_config),
  get_telegram_preview: define_operation("read", z.object({ startup: startup_input, operation: telegram_change }),
    (db, { startup, operation }) => get_telegram_preview(db, startup, operation)),
  apply_telegram_config: define_operation("write", z.object({ startup: startup_input, change: telegram_confirmation_args,
    candidate_ref: telegram_credential_ref.nullable(), candidate_bot_id: telegram_settings.shape.bot_id, now: z.int().nonnegative() }),
  (db, { startup, change, candidate_ref, candidate_bot_id, now }) => {
    const { request_id: id, operation, expected_version, preview_id } = change;
    const fingerprint = digest({ operation, expected_version, preview_id });
    const prior = read_change(db.prepare("SELECT * FROM telegram_config_changes WHERE request_id=?").get(id));
    if (prior) return prior.fingerprint === fingerprint
      ? build_confirmation(prior.version, id, needs_verification(prior.operation.action, prior.settings))
      : { kind: "idempotency_conflict" as const };
    const preview = get_telegram_preview(db, startup, operation);
    if (expected_version !== preview.expected_version) return { kind: "revision_conflict" as const };
    if (preview_id !== preview.preview_id) return { kind: "preview_conflict" as const };
    if (preview.conflicts.length) return { kind: "config_conflict" as const, code: preview.conflicts[0]! };
    const settings = { ...preview.target };
    if (operation.action === "import" && settings.enabled) {
      if (!candidate_ref) return { kind: "config_conflict" as const, code: "CREDENTIAL_UNAVAILABLE" };
      settings.credential_ref = candidate_ref;
    }
    if (operation.action === "rotate") {
      if (!candidate_bot_id) return { kind: "config_conflict" as const, code: "CREDENTIAL_UNAVAILABLE" };
      if (settings.bot_id && settings.bot_id !== candidate_bot_id) return { kind: "config_conflict" as const, code: "BOT_IDENTITY_MISMATCH" };
      settings.bot_id = candidate_bot_id;
    }
    if (operation.action === "route" || operation.action === "unroute") {
      const target = operation.action === "unroute" ? { channel: "http" }
        : telegram_target.parse({ channel: "telegram", chat_id: operation.chat_id, topic: { kind: "topic", topic_id: operation.topic_id } });
      db.prepare("UPDATE trading_sessions SET route_json=? WHERE id=?").run(JSON.stringify(target), operation.session_ref);
    }
    const version = expected_version + 1;
    const pending = needs_verification(operation.action, settings);
    const revoked = operation.action === "revoke" ? get_telegram_config(db).effective?.settings.credential_ref ?? null : null;
    db.prepare(`INSERT INTO telegram_config_changes (version,expected_version,request_id,fingerprint,operation_json,settings_json,
      revoked_credential_ref,changed_at,apply_state) VALUES (?,?,?,?,?,?,?,?,?)`).run(
      version, expected_version, id, fingerprint, JSON.stringify(operation), JSON.stringify(settings), revoked, now, pending ? "pending" : "applied");
    return build_confirmation(version, id, pending, operation.action === "import" && settings.enabled);
  }),
  settle_telegram_config_if_latest: define_operation("write", z.object({ version: telegram_version, reason: telegram_failure.nullable() }),
    (db, { version, reason }) => db.prepare(`UPDATE telegram_config_changes SET apply_state=?,failure_reason=?
      WHERE version=? AND apply_state='pending' AND version=(SELECT max(version) FROM telegram_config_changes)`).run(
      reason ? "failed" : "applied", reason, version).changes === 1),
};

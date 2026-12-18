import { z } from "zod";
import { request_id } from "../adapters/http/protocol.js";
import { telegram_chat_id, telegram_replay_url, telegram_topic_id, telegram_user_id } from "../adapters/telegram/protocol.js";

export const telegram_config_path = "/v1/config/telegram";
export const telegram_api_default = "https://api.telegram.org";
export const telegram_api_base = z.union([z.literal(telegram_api_default), telegram_replay_url]);
export const telegram_credential_ref = z.uuidv4().regex(/^[0-9a-f-]+$/u);
export const telegram_version = z.int().nonnegative();
const ids = (item: typeof telegram_chat_id) => z.array(item).max(100).refine(list => new Set(list).size === list.length);
export const telegram_allowlist = z.strictObject({ chats: ids(telegram_chat_id), users: ids(telegram_user_id) });
const session_ref = z.string().min(1).max(256).refine(value => value.isWellFormed() && !value.includes("\0"));
export const telegram_route_change = z.strictObject({ action: z.literal("route"), session_ref,
  chat_id: telegram_chat_id, topic_id: telegram_topic_id });
export const telegram_unroute_change = z.strictObject({ action: z.literal("unroute"), session_ref });
export const telegram_change = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("import") }),
  z.strictObject({ action: z.literal("enable") }),
  z.strictObject({ action: z.literal("disable") }),
  z.strictObject({ action: z.literal("revoke") }),
  telegram_allowlist.extend({ action: z.literal("allow") }),
  z.strictObject({ action: z.literal("rotate"), credential_ref: telegram_credential_ref }),
  telegram_route_change, telegram_unroute_change,
]);
export type TelegramChange = z.infer<typeof telegram_change>;
const preview_id = z.string().regex(/^[0-9a-f]{64}$/u);
export const telegram_confirmation = z.strictObject({ operation: telegram_change, expected_version: telegram_version, preview_id });
export const telegram_confirmation_args = telegram_confirmation.extend({ request_id });

export const telegram_settings = telegram_allowlist.extend({ enabled: z.boolean(), bot_id: telegram_user_id.nullable(),
  credential_ref: telegram_credential_ref.nullable(), api_base: telegram_api_base });
export type TelegramSettings = z.infer<typeof telegram_settings>;
export const telegram_failure = z.enum(["CREDENTIAL_UNAVAILABLE", "BOT_IDENTITY_MISMATCH", "BOT_VERIFICATION_FAILED"]);
export type TelegramFailure = z.infer<typeof telegram_failure>;
const resource = { resource: z.literal("telegram"), owner_role: z.literal("core") };
export const telegram_config_preview = z.strictObject({ ...resource, kind: z.literal("telegram_preview"),
  source: z.enum(["startup", "managed"]), operation: telegram_change, expected_version: telegram_version,
  preview_id, conflicts: z.array(z.string()), pending_confirmation: z.array(z.string()),
  target: telegram_settings, previous_target: z.string().nullable(),
});
export const telegram_config_status = z.strictObject({ ...resource, kind: z.literal("telegram_status"),
  source: z.enum(["startup", "managed"]), desired_version: telegram_version, effective_version: telegram_version.nullable(),
  state: z.enum(["effective", "disabled", "pending", "failed"]), failure_reason: telegram_failure.nullable(),
  desired: telegram_settings, effective: telegram_settings.nullable(),
  connected: z.boolean(), last_poll_at: z.int().nonnegative().nullable(),
});
export const telegram_config_receipt = z.strictObject({ ...resource, kind: z.literal("telegram_confirmation"),
  request_id, desired_version: telegram_version, state: z.enum(["pending", "applied"]),
});
export const telegram_credential_receipt = z.strictObject({ kind: z.literal("telegram_credential"),
  credential_ref: telegram_credential_ref });

export function is_telegram_management_path(pathname: string): boolean {
  return pathname === telegram_config_path || pathname.startsWith(`${telegram_config_path}/`);
}

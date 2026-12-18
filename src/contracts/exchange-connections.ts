import { z } from "zod";
import { preference_scope, preference_state } from "./preferences.js";
import { read_grant_revision } from "./account-read.js";

export const exchange_path = "/v1/config/exchanges";
export const exchange_status_path = "/v1/config/status/exchange";
export const exchange_import_path = "/v1/config/import/exchange";
export const account_directory_path = "/v1/config/accounts";

export function is_exchange_management_path(pathname: string): boolean {
  return [exchange_path, exchange_status_path, exchange_import_path, account_directory_path]
    .some(path => pathname === path || pathname.startsWith(`${path}/`));
}

export const wallet_address = z.string().regex(/^0x[0-9a-fA-F]{40}$/).transform(value => value.toLowerCase());
export const exchange_network = z.enum(["MAINNET", "TESTNET"]);
export const connection_target = z.strictObject({ exchange: z.literal("hyperliquid"), network: exchange_network, master_address: wallet_address });
export type ConnectionTarget = z.infer<typeof connection_target>;
export const legacy_exchange_account = z.strictObject({ account_ref: z.uuid(), network: exchange_network, address: wallet_address });
export const exchange_account_role = z.enum(["main", "sub"]);
export const exchange_account_alias = z.string().trim().min(1).max(128).regex(/^[^\p{C}]+$/u);
export const discovered_account = z.strictObject({ address: wallet_address, alias: exchange_account_alias });

export const exchange_edit = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("connect"), target: connection_target }),
  z.strictObject({ action: z.literal("import"), master_address: wallet_address.optional() }),
  z.strictObject({ action: z.literal("sync"), connection_ref: z.uuid() }),
  z.strictObject({ action: z.literal("disable"), connection_ref: z.uuid() }),
]);
export const exchange_change = z.strictObject({ edit: exchange_edit, expected_version: z.int().nonnegative(),
  preview_id: z.hex().length(64), confirmed: z.literal(true) });

export const exchange_failure = z.enum(["DISCOVERY_FAILED", "MASTER_NOT_VERIFIED", "LEGACY_ACCOUNT_NOT_FOUND",
  "ACCOUNT_IDENTITY_CONFLICT", "IMPORT_REQUIRED", "SUPERSEDED", "INTERRUPTED"]);
export const exchange_apply_state = z.enum(["pending", "applied", "failed"]);
const exchange_state = z.enum(["unavailable", "active", "disabled"]);
const source = z.enum(["managed", "core_startup"]);
const time = z.int().nonnegative();
const core_owned = { owner_role: z.literal("core"), credential_ref: z.null() };

export const exchange_status = connection_target.extend({ ...core_owned, kind: z.literal("exchange_connection"), connection_ref: z.uuid(),
  source, state: exchange_state, desired_version: z.int().positive(), effective_version: z.int().positive().nullable(),
  apply_state: exchange_apply_state, failure_reason: exchange_failure.nullable(), requested_at_ms: time,
  finished_at_ms: time.nullable(), effective_at_ms: time.nullable() });

export const exchange_preview = z.strictObject({ ...core_owned, kind: z.literal("exchange_preview"), edit: exchange_edit,
  source, target: connection_target.nullable(), connection_ref: z.uuid().nullable(), expected_version: z.int().nonnegative(),
  preview_id: exchange_change.shape.preview_id.nullable(), legacy_account: legacy_exchange_account.nullable(),
  conflicts: z.array(z.enum(["NO_STARTUP_CONNECTION", "STARTUP_CONNECTION_ALREADY_IMPORTED", "CONNECTION_ALREADY_ACTIVE",
    "CONNECTION_DISABLED", "CHANGE_PENDING", "CONNECTION_UNAVAILABLE", "ACCOUNT_IDENTITY_CONFLICT"])),
  pending_confirmation: z.array(z.enum(["REGISTER_READ_ONLY_CONNECTION", "ADOPT_STARTUP_READ_SOURCE", "REFRESH_ACCOUNT_DIRECTORY", "STOP_CONNECTION_READS"])) });

export const exchange_receipt = z.strictObject({ kind: z.literal("exchange_change"), action: z.enum(["connect", "import", "sync", "disable"]),
  connection_ref: z.uuid(), version: z.int().positive(), apply_state: exchange_apply_state, failure_reason: exchange_failure.nullable(),
  requested_at_ms: time, finished_at_ms: time.nullable() });

export const exchange_preselection = preference_state.shape.effective.shape.default_connection.extend({
  connection_ref: z.uuid().nullable(), state: z.enum(["unset", "available", "unavailable"]),
});
export const exchange_directory = z.strictObject({ kind: z.literal("exchange_directory"), scope: preference_scope,
  preselection: exchange_preselection, connections: z.array(exchange_status) });
export const exchange_config_status = exchange_directory.extend({ kind: z.literal("exchange_config_status"),
  startup: legacy_exchange_account.nullable() });
export const account_directory = z.strictObject({ kind: z.literal("account_directory"), scope: preference_scope,
  preselection: exchange_preselection, accounts: z.array(z.strictObject({ account_ref: z.uuid(), connection_ref: z.uuid(),
    exchange: connection_target.shape.exchange, network: exchange_network, address: wallet_address, role: exchange_account_role,
    alias: exchange_account_alias.nullable(), available: z.boolean(),
    read_authorization: z.strictObject({ account_facts: z.boolean(), revision: read_grant_revision, can_grant: z.boolean() }),
    binding: z.strictObject({ session_ref: z.uuid(), binding_ref: z.uuid(), generation: z.int().positive(),
      status: z.enum(["active", "closing"]) }).nullable(), trading_enabled: z.literal(false) })) });

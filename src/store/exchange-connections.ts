import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { request_id } from "../adapters/http/protocol.js";
import { account_directory, connection_target, discovered_account, exchange_apply_state, exchange_change, exchange_edit,
  exchange_failure, exchange_preview, exchange_receipt, exchange_status, legacy_exchange_account,
  type ConnectionTarget } from "../contracts/exchange-connections.js";
import { preference_scope } from "../contracts/preferences.js";
import { account_read_operations, get_read_grant_revision, is_read_account } from "../trading/account-read.js";
import { define_operation } from "./db-operation.js";
import { get_exchange_account_ownership, has_imported_hyperliquid } from "./exchange-ownership.js";
import { preference_operations } from "./preferences.js";

type Preview = z.infer<typeof exchange_preview>;
type Edit = z.infer<typeof exchange_edit>;
type LegacyAccount = z.infer<typeof legacy_exchange_account>;
type Failure = z.infer<typeof exchange_failure>;
type DiscoveredAccount = z.infer<typeof discovered_account>;
const core_owned = { owner_role: "core", credential_ref: null } as const;
const context = z.strictObject({ legacy_account: legacy_exchange_account.nullable() });
const status_fields = `c.id connection_ref,c.exchange,c.network,c.master_address,c.state,c.desired_version,c.effective_version,
  r.apply_state,r.failure_reason,r.requested_at requested_at_ms,r.finished_at finished_at_ms,e.finished_at effective_at_ms,
  CASE WHEN c.legacy_account_id IS NULL THEN 'managed' ELSE 'core_startup' END source`;
const status_tables = `FROM exchange_connections c JOIN exchange_connection_changes r ON r.connection_id=c.id AND r.version=c.desired_version
  LEFT JOIN exchange_connection_changes e ON e.connection_id=c.id AND e.version=c.effective_version`;

function parse_connection_status(row: object) {
  return exchange_status.parse({ kind: "exchange_connection", ...core_owned, ...row });
}

function get_connection_status(db: DatabaseSync, target: string | ConnectionTarget) {
  const row = typeof target === "string"
    ? db.prepare(`SELECT ${status_fields} ${status_tables} WHERE c.id=?`).get(target)
    : db.prepare(`SELECT ${status_fields} ${status_tables} WHERE c.exchange=? AND c.network=? AND c.master_address=?`)
      .get(target.exchange, target.network, target.master_address);
  return row && parse_connection_status(row);
}

const account_identity = z.strictObject({ account_ref: z.uuid(), external_account_id: z.string(), exchange: z.literal("hyperliquid"),
  credential_config_ref: z.string(), capabilities_json: z.string(), read_authorization_json: z.string() });
const account_columns = "id account_ref,external_account_id,exchange,credential_config_ref,capabilities_json,read_authorization_json";
function list_wallet_accounts(db: DatabaseSync, target: ConnectionTarget, address: string) {
  return db.prepare(`SELECT ${account_columns} FROM accounts WHERE exchange=? AND network=? AND lower(external_account_id)=?`)
    .all(target.exchange, target.network, address);
}

function has_legacy_identity_conflict(db: DatabaseSync, target: ConnectionTarget, legacy: LegacyAccount) {
  const matches = list_wallet_accounts(db, target, legacy.address);
  const by_ref = db.prepare("SELECT 1 FROM accounts WHERE id=?").get(legacy.account_ref);
  if (!matches.length) return !!by_ref;
  const account = account_identity.safeParse(matches[0]);
  return matches.length !== 1 || !account.success || account.data.account_ref !== legacy.account_ref || !is_read_account(account.data);
}

function fingerprint(value: object) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function build_exchange_preview(db: DatabaseSync, edit: Edit, legacy_account: LegacyAccount | null) {
  const importing = edit.action === "import";
  const target = edit.action === "connect" ? edit.target : importing && legacy_account
    ? { exchange: "hyperliquid" as const, network: legacy_account.network, master_address: edit.master_address ?? legacy_account.address }
    : null;
  const connection = target ? get_connection_status(db, target) : "connection_ref" in edit ? get_connection_status(db, edit.connection_ref) : undefined;
  if ("connection_ref" in edit && !connection) return null;
  const conflicts: Preview["conflicts"] = [];
  if (importing) {
    if (has_imported_hyperliquid(db)) conflicts.push("STARTUP_CONNECTION_ALREADY_IMPORTED");
    else if (!legacy_account || !target) conflicts.push("NO_STARTUP_CONNECTION");
    else if (has_legacy_identity_conflict(db, target, legacy_account)) conflicts.push("ACCOUNT_IDENTITY_CONFLICT");
  }
  if (connection?.state === "disabled") conflicts.push("CONNECTION_DISABLED");
  if (connection?.apply_state === "pending" && edit.action !== "disable") conflicts.push("CHANGE_PENDING");
  if (edit.action === "connect" && connection?.state === "active") conflicts.push("CONNECTION_ALREADY_ACTIVE");
  if (edit.action === "sync" && connection?.state !== "active") conflicts.push("CONNECTION_UNAVAILABLE");
  const expected_version = connection?.desired_version ?? 0;
  const pending: Record<Edit["action"], Preview["pending_confirmation"][number]> = { connect: "REGISTER_READ_ONLY_CONNECTION",
    import: "ADOPT_STARTUP_READ_SOURCE", sync: "REFRESH_ACCOUNT_DIRECTORY", disable: "STOP_CONNECTION_READS" };
  const basis = { edit, target: target ?? (connection ? { exchange: connection.exchange, network: connection.network,
    master_address: connection.master_address } : null), connection_ref: connection?.connection_ref ?? null,
    expected_version, legacy_account: importing ? legacy_account : null };
  return exchange_preview.parse({ kind: "exchange_preview", ...core_owned, ...basis,
    source: importing ? "core_startup" : connection?.source ?? "managed", conflicts,
    preview_id: conflicts.length ? null : fingerprint(basis), pending_confirmation: conflicts.length ? [] : [pending[edit.action]] });
}

const change_lookup = `SELECT connection_id connection_ref,version,action,apply_state,failure_reason,
  requested_at requested_at_ms,finished_at finished_at_ms FROM exchange_connection_changes`;
function get_exchange_receipt(db: DatabaseSync, connection_ref: string, version: number) {
  return exchange_receipt.parse({ kind: "exchange_change", ...db.prepare(`${change_lookup} WHERE connection_id=? AND version=?`)
    .get(connection_ref, version) });
}

function finish_exchange_change(db: DatabaseSync, connection_ref: string, version: number, now: number, failure: Failure | null) {
  db.prepare(`UPDATE exchange_connection_changes SET apply_state=?,failure_reason=?,finished_at=max(requested_at,?)
    WHERE connection_id=? AND version=? AND apply_state='pending'`).run(failure ? "failed" : "applied", failure, now, connection_ref, version);
  return get_exchange_receipt(db, connection_ref, version);
}

function get_candidate_accounts(db: DatabaseSync, target: ConnectionTarget, connection_ref: string, discovered: DiscoveredAccount[],
  action: Edit["action"], legacy: LegacyAccount | null) {
  const addresses = [{ address: target.master_address, alias: null }, ...discovered];
  const is_legacy = (address: string) => legacy?.network === target.network && address === legacy.address;
  const candidates = [];
  for (const { address, alias } of addresses) {
    const matches = list_wallet_accounts(db, target, address);
    const account = account_identity.optional().safeParse(matches[0]);
    if (matches.length > 1 || !account.success || (account.data && !is_read_account(account.data))) return "ACCOUNT_IDENTITY_CONFLICT";
    const existing_ref = account.data?.account_ref;
    if (existing_ref) {
      const owner = get_exchange_account_ownership(db, existing_ref);
      if (owner && owner.connection_ref !== connection_ref) return "ACCOUNT_IDENTITY_CONFLICT";
    }
    if (is_legacy(address) && !has_imported_hyperliquid(db) && action !== "import") return "IMPORT_REQUIRED";
    candidates.push({ address, alias, existing_ref, account_ref: existing_ref ?? (is_legacy(address) && legacy ? legacy.account_ref : randomUUID()) });
  }
  return candidates;
}

function apply_exchange_directory(db: DatabaseSync, status: z.infer<typeof exchange_status>, now: number,
  action: Edit["action"], discovered: DiscoveredAccount[], legacy_account: LegacyAccount | null) {
  const { connection_ref, desired_version, exchange, network, master_address } = status;
  const addresses = new Set(discovered.map(account => account.address));
  if (addresses.size !== discovered.length || addresses.has(master_address)) return "DISCOVERY_FAILED";
  if (action === "import") {
    if (!legacy_account || has_imported_hyperliquid(db) || has_legacy_identity_conflict(db, status, legacy_account)) return "ACCOUNT_IDENTITY_CONFLICT";
    if (legacy_account.address !== master_address && !addresses.has(legacy_account.address)) return "LEGACY_ACCOUNT_NOT_FOUND";
  }
  const candidates = get_candidate_accounts(db, status, connection_ref, discovered, action, legacy_account);
  if (typeof candidates === "string") return candidates;
  for (const { address, alias, existing_ref, account_ref } of candidates) {
    if (!existing_ref) db.prepare(`INSERT INTO accounts (id,exchange,network,external_account_id,credential_config_ref,
      capabilities_json,read_authorization_json,schema_version,created_at) VALUES (?,?,?,?,?,'{"read_only":true}','{}',1,?)`)
      .run(account_ref, exchange, network, address, `core:${exchange}:read`, now);
    db.prepare(`INSERT INTO exchange_connection_accounts (account_id,connection_id,role,alias,present) VALUES (?,?,?,?,1)
      ON CONFLICT(account_id) DO UPDATE SET alias=excluded.alias,present=1`)
      .run(account_ref, connection_ref, address === master_address ? "main" : "sub", alias);
  }
  if (action !== "connect") {
    // A successful roster can withdraw membership. Require a fresh read grant if that account later reappears.
    const missing = db.prepare(`SELECT ${account_columns} FROM accounts WHERE id IN (
      SELECT account_id FROM exchange_connection_accounts WHERE connection_id=? AND role='sub' AND present=1
        AND account_id NOT IN (SELECT value FROM json_each(?)))`).all(connection_ref, JSON.stringify(candidates.map(row => row.account_ref)));
    for (const row of missing) {
      const account = account_identity.parse(row);
      const revision = get_read_grant_revision(account);
      if (revision !== undefined) db.prepare("UPDATE accounts SET read_authorization_json=? WHERE id=?")
        .run(JSON.stringify({ account_facts: false, revision: revision + 1 }), account.account_ref);
      db.prepare("UPDATE exchange_connection_accounts SET present=0 WHERE account_id=?").run(account.account_ref);
    }
  }
  db.prepare(`UPDATE exchange_connections SET state='active',effective_version=?,legacy_account_id=coalesce(?,legacy_account_id) WHERE id=?`)
    .run(desired_version, action === "import" ? legacy_account!.account_ref : null, connection_ref);
  return null;
}

export const exchange_connection_operations = {
  get_exchange_preview: define_operation("read", context.extend({ edit: exchange_edit }),
    (db, { edit, legacy_account }) => build_exchange_preview(db, edit, legacy_account)),
  reserve_exchange_change: define_operation("write", context.extend({ change: exchange_change, request_id, now: z.int().nonnegative() }),
    (db, { change, request_id, legacy_account, now }) => {
      const digest = fingerprint(change);
      const prior = db.prepare(`SELECT fingerprint,connection_id,version FROM exchange_connection_changes WHERE request_id=?`).get(request_id);
      if (prior) {
        if (prior.fingerprint !== digest) return { kind: "idempotency_conflict" } as const;
        return { kind: "receipt", receipt: get_exchange_receipt(db, String(prior.connection_id), Number(prior.version)) } as const;
      }
      const preview = build_exchange_preview(db, change.edit, legacy_account);
      if (!preview) return { kind: "not_found" } as const;
      if (preview.expected_version !== change.expected_version) return { kind: "revision_conflict" } as const;
      if (!preview.target || !preview.preview_id || preview.preview_id !== change.preview_id) return { kind: "preview_conflict" } as const;
      const connection_ref = preview.connection_ref ?? randomUUID();
      const version = change.expected_version + 1;
      const { exchange, network, master_address } = preview.target;
      if (!preview.connection_ref) db.prepare(`INSERT INTO exchange_connections
        (id,exchange,network,master_address,state,desired_version) VALUES (?,?,?,?,'unavailable',?)`)
        .run(connection_ref, exchange, network, master_address, version);
      else db.prepare("UPDATE exchange_connections SET desired_version=? WHERE id=?").run(version, connection_ref);
      const { action } = change.edit;
      db.prepare(`INSERT INTO exchange_connection_changes (connection_id,version,request_id,fingerprint,action,apply_state,requested_at)
        VALUES (?,?,?,?,?,'pending',?)`).run(connection_ref, version, request_id, digest, action, now);
      if (action === "disable") {
        finish_exchange_change(db, connection_ref, change.expected_version, now, "SUPERSEDED");
        db.prepare("UPDATE exchange_connections SET state='disabled',effective_version=? WHERE id=?").run(version, connection_ref);
        return { kind: "receipt", receipt: finish_exchange_change(db, connection_ref, version, now, null) } as const;
      }
      return { kind: "pending", connection_ref, version, action, target: preview.target } as const;
    }),
  apply_exchange_result: define_operation("write", context.extend({ connection_ref: z.uuid(), version: z.int().positive(),
    now: z.int().nonnegative(), result: z.union([z.array(discovered_account).max(1000), exchange_failure]) }),
  (db, { connection_ref, version, legacy_account, now, result }) => {
    const receipt = get_exchange_receipt(db, connection_ref, version);
    if (receipt.apply_state !== "pending") return receipt;
    const status = get_connection_status(db, connection_ref);
    if (status?.desired_version !== version || status.state === "disabled") return finish_exchange_change(db, connection_ref, version, now, "SUPERSEDED");
    const failure = typeof result === "string" ? result : apply_exchange_directory(db, status, now, receipt.action, result, legacy_account);
    return finish_exchange_change(db, connection_ref, version, now, failure);
  }),
  recover_exchange_changes: define_operation("write", z.int().nonnegative(), (db, now) => {
    return Number(db.prepare(`UPDATE exchange_connection_changes SET apply_state='failed',failure_reason='INTERRUPTED',finished_at=max(requested_at,?)
      WHERE apply_state='pending'`).run(now).changes);
  }),
  list_exchange_directory: define_operation("read", context.extend({ scope: preference_scope,
    view: z.enum(["accounts", "connections", "status"]) }), (db, { scope, view, legacy_account }) => {
    const preferences = preference_operations.get_preferences.run(db, scope);
    if (preferences.kind !== "preferences") return preferences;
    const preferred = preferences.effective.default_connection;
    const selected = preferred.value && get_connection_status(db, preferred.value);
    const connection_ref = selected && selected.state === "active" ? selected.connection_ref : null;
    const preselection = { ...preferred, connection_ref, state: connection_ref ? "available" : preferred.value ? "unavailable" : "unset" } as const;
    if (view === "accounts") {
      const rows = db.prepare(`SELECT a.id account_ref,c.id connection_ref,a.exchange,a.network,a.external_account_id address,m.role,m.alias,
        (c.state='active' AND m.present=1) available,b.session_id,b.id binding_ref,b.binding_generation,b.status
        FROM exchange_connection_accounts m JOIN accounts a ON a.id=m.account_id JOIN exchange_connections c ON c.id=m.connection_id
        LEFT JOIN account_bindings b ON b.account_id=a.id AND b.closed_at IS NULL
        ORDER BY a.exchange,a.network,c.master_address,m.role,m.alias,a.external_account_id`).all();
      const accounts = rows.map(({ session_id, binding_ref, binding_generation, status, available, ...account }) => {
        const grant = account_read_operations.get_read_authorization.run(db, { account_ref: z.uuid().parse(account.account_ref) });
        if (!grant) throw new Error("Missing account authorization state");
        const { account_facts, revision, can_grant } = grant;
        return { ...account, available: available === 1, read_authorization: { account_facts, revision, can_grant }, trading_enabled: false,
          binding: binding_ref ? { session_ref: session_id, binding_ref, generation: binding_generation, status } : null };
      });
      return account_directory.parse({ kind: "account_directory", scope, preselection, accounts });
    }
    const connections = db.prepare(`SELECT ${status_fields} ${status_tables} ORDER BY c.exchange,c.network,c.master_address`)
      .all().map(parse_connection_status);
    return view === "status" ? { kind: "exchange_config_status", scope, preselection, connections,
      startup: has_imported_hyperliquid(db) ? null : legacy_account } as const
      : { kind: "exchange_directory", scope, preselection, connections } as const;
  }),
};

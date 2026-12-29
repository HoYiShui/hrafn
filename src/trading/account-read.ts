import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { read_account_identity, read_grant_confirmation, read_grant_revision, read_grant_view } from "../contracts/account-read.js";
import { parse_json_with_unique_keys } from "../contracts/strict-json.js";
import { define_operation } from "../store/db-operation.js";
import { get_exchange_account_ownership, has_imported_hyperliquid, is_exchange_account_available } from "../store/exchange-ownership.js";

const authorization = z.strictObject({ account_facts: z.boolean(), revision: read_grant_revision.min(1) });
const legacy_grant = z.strictObject({ account_facts: z.literal(true) });
const legacy_revocation = z.strictObject({});
const read_only = z.strictObject({ read_only: z.literal(true) });
const account = read_account_identity.extend({ credential_config_ref: z.string(), capabilities_json: z.string(),
  read_authorization_json: z.string() });
type ReadAccount = z.infer<typeof account>;

function parse_read_authorization(json: string) {
  try {
    const raw = parse_json_with_unique_keys(json);
    const managed = authorization.safeParse(raw);
    if (managed.success) return managed.data;
    if (legacy_grant.safeParse(raw).success) return { account_facts: true, revision: 0 };
    if (legacy_revocation.safeParse(raw).success) return { account_facts: false, revision: 0 };
  } catch { return undefined; }
}

export function get_missing_read_access(json: string) {
  const grant = parse_read_authorization(json);
  return grant && !grant.account_facts && grant.revision > 0 ? "revoked" : "not_authorized";
}

export function is_read_account(row: Pick<ReadAccount, "account_ref" | "exchange" | "credential_config_ref" | "capabilities_json">) {
  if (!z.uuid().safeParse(row.account_ref).success || row.credential_config_ref !== `core:${row.exchange}:read`) return false;
  try { return read_only.safeParse(parse_json_with_unique_keys(row.capabilities_json)).success; }
  catch { return false; }
}

export function get_read_grant_revision(row: Pick<ReadAccount, "account_ref" | "exchange" | "credential_config_ref" |
  "capabilities_json" | "read_authorization_json">) {
  if (!is_read_account(row)) return;
  const grant = parse_read_authorization(row.read_authorization_json);
  return grant?.account_facts ? grant.revision : undefined;
}

export function get_available_read_grant_revision(db: DatabaseSync, row: Parameters<typeof get_read_grant_revision>[0]) {
  const revision = get_read_grant_revision(row);
  return revision !== undefined && is_exchange_account_available(db, row.account_ref) ? revision : undefined;
}

const lookup = z.strictObject({ account_ref: z.uuid(), configured: read_account_identity.optional() });
type Lookup = z.infer<typeof lookup>;

function get_read_account(db: DatabaseSync, args: Lookup) {
  const { account_ref } = args;
  const raw = db.prepare(`SELECT id account_ref,exchange,network,external_account_id,credential_config_ref,
    capabilities_json,read_authorization_json FROM accounts WHERE id=?`).get(account_ref);
  const parsed = account.safeParse(raw);
  const stored = parsed.success && is_read_account(parsed.data) ? parsed.data : undefined;
  if (raw && !stored) return;
  const ownership = get_exchange_account_ownership(db, account_ref);
  const configured = ownership ? (ownership.available ? stored : undefined)
    : args.configured?.exchange === "hyperliquid" && has_imported_hyperliquid(db) ? undefined : args.configured;
  const identity = stored ?? configured;
  if (!identity || identity.account_ref !== account_ref) return;
  const grant = stored ? parse_read_authorization(stored.read_authorization_json) : { account_facts: false, revision: 0 };
  if (!grant) return;
  const { exchange, network, external_account_id } = identity;
  const can_grant = configured?.account_ref === account_ref && configured.exchange === exchange
    && configured.network === network && configured.external_account_id === external_account_id;
  return { stored, identity, view: read_grant_view.parse({ kind: "account_read_authorization", account_ref, exchange, network,
    ...grant, can_grant }) };
}

export const account_read_operations = {
  get_read_authorization: define_operation("read", lookup, (db, args) => get_read_account(db, args)?.view ?? null),
  confirm_read_authorization: define_operation("write", lookup.extend({ confirmation: read_grant_confirmation, now: z.int().nonnegative() }),
    (db, args) => {
      const current = get_read_account(db, args);
      if (!current) return { kind: "not_found" } as const;
      const { view, identity, stored } = current;
      const { action, expected_revision } = args.confirmation;
      if (view.revision !== expected_revision) return { kind: "revision_conflict" } as const;
      const account_facts = action === "grant";
      if (account_facts && !view.can_grant) return { kind: "not_found" } as const;
      if (view.account_facts === account_facts && (!account_facts || view.revision > 0)) return view;
      const revision = read_grant_revision.parse(view.revision + 1);
      const json = JSON.stringify({ account_facts, revision });
      if (stored) {
        db.prepare("UPDATE accounts SET read_authorization_json=? WHERE id=?").run(json, view.account_ref);
      } else {
        const result = db.prepare(`INSERT INTO accounts (id,exchange,network,external_account_id,credential_config_ref,
          capabilities_json,read_authorization_json,schema_version,created_at)
          VALUES (?,?,?,?,?,'{"read_only":true}',?,1,?) ON CONFLICT DO NOTHING`).run(view.account_ref, view.exchange, view.network,
          identity.external_account_id, `core:${view.exchange}:read`, json, args.now);
        if (result.changes !== 1) return { kind: "identity_conflict" } as const;
      }
      return { ...view, revision, account_facts };
    }),
};

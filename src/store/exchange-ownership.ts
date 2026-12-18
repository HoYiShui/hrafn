import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { connection_target, exchange_account_role, wallet_address } from "../contracts/exchange-connections.js";

const ownership = connection_target.extend({ account_ref: z.uuid(), connection_ref: z.uuid(), address: wallet_address,
  role: exchange_account_role, available: z.literal([0, 1]).transform(Boolean), credential_ref: z.null() });

// C3 can resolve the persisted owner of an Account selected by an active binding.
// Availability describes public reads. Execution must check its own authorization.
export function get_exchange_account_ownership(db: DatabaseSync, account_ref: string) {
  const row = db.prepare(`SELECT a.id account_ref,a.external_account_id address,c.id connection_ref,c.exchange,c.network,
    c.master_address,c.credential_ref,m.role,(c.state='active' AND m.present=1) available
    FROM exchange_connection_accounts m JOIN accounts a ON a.id=m.account_id
    JOIN exchange_connections c ON c.id=m.connection_id WHERE m.account_id=?`).get(account_ref);
  return row ? ownership.parse(row) : null;
}

export function has_imported_hyperliquid(db: DatabaseSync): boolean {
  return !!db.prepare("SELECT 1 FROM exchange_connections WHERE exchange='hyperliquid' AND legacy_account_id IS NOT NULL").get();
}

export function is_exchange_account_available(db: DatabaseSync, account_ref: string): boolean {
  return get_exchange_account_ownership(db, account_ref)?.available ?? true;
}

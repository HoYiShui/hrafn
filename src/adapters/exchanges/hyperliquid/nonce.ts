import type { DatabaseSync } from "node:sqlite";
import { address, timestamp_ms } from "./scope.js";
import { validate_signing_window } from "./signing.js";

// The caller commits the nonce and immutable request in the same write transaction.
export function allocate_replay_nonce(db: DatabaseSync, signer_address: string, now_ms: number) {
  if (!db.isTransaction) throw new Error("Nonce allocation requires an attempt transaction");
  const signer = address.parse(signer_address);
  const now = timestamp_ms.parse(now_ms);
  const row = db.prepare(`INSERT INTO signer_nonces (signer_scope,exchange,network,signer_identity,last_nonce,updated_at)
    VALUES (?,'hyperliquid','replay',?,?,?) ON CONFLICT(exchange,network,signer_identity) DO UPDATE SET
    last_nonce=max(last_nonce+1,excluded.last_nonce),updated_at=max(updated_at,excluded.updated_at)
    RETURNING last_nonce`).get(`hyperliquid:replay:${signer}`, signer, now, now);
  const nonce = timestamp_ms.parse(row?.last_nonce);
  validate_signing_window({ nonce, expires_after: now + 15_000, now_ms: now });
  return nonce;
}

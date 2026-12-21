import type { DatabaseSync } from "node:sqlite";
import { address, timestamp_ms } from "./scope.js";
import { get_latest_signing_nonce, validate_signing_window } from "./signing.js";

// The caller commits the nonce and immutable request in the same write transaction.
function allocate_nonce_if_available(db: DatabaseSync, network: "replay" | "testnet" | "mainnet", signer_address: string,
  now_ms: number, expires_after: number) {
  if (!db.isTransaction) throw new Error("Nonce allocation requires an attempt transaction");
  const signer = address.parse(signer_address);
  const now = timestamp_ms.parse(now_ms);
  validate_signing_window({ nonce: now, expires_after, now_ms: now });
  const latest = get_latest_signing_nonce({ now_ms: now, expires_after });
  const row = db.prepare(`INSERT INTO signer_nonces (signer_scope,exchange,network,signer_identity,last_nonce,updated_at)
    VALUES (?,'hyperliquid',?,?,?,?) ON CONFLICT(exchange,network,signer_identity) DO UPDATE SET
    last_nonce=max(last_nonce+1,excluded.last_nonce),updated_at=max(updated_at,excluded.updated_at)
    WHERE last_nonce<? RETURNING last_nonce`).get(`hyperliquid:${network}:${signer}`, network, signer, now, now, latest);
  return row ? timestamp_ms.parse(row.last_nonce) : undefined;
}

export function allocate_replay_nonce(db: DatabaseSync, signer_address: string, now_ms: number) {
  const nonce = allocate_nonce_if_available(db, "replay", signer_address, now_ms, now_ms + 15_000);
  if (nonce === undefined) throw new Error("Hyperliquid nonce is outside the signing window");
  return nonce;
}

export function allocate_testnet_nonce_if_available(db: DatabaseSync, signer_address: string, now_ms: number, expires_after: number,
  network: "mainnet" | "testnet" = "testnet") {
  return allocate_nonce_if_available(db, network, signer_address, now_ms, expires_after);
}

import { computeAddress, getBytes, keccak256, SigningKey, TypedDataEncoder } from "ethers";
import { get_exchange_credential } from "../../../config/exchange.js";
import { stringify } from "lossless-json";
import { parse_native_json } from "./native.js";
import { createHash } from "node:crypto";
import { build_agent_typed_data, encode_signing_input } from "./signing.js";
import type { PreparedAction } from "./actions.js";
import { parse_submission_receipt } from "./receipts.js";
import { testnet_origin } from "./testnet-info.js";
import { is_same_account, type AccountScope } from "./scope.js";

export function create_testnet_sender(secret: string, signer_address: string) {
  let key: SigningKey;
  try {
    key = new SigningKey(secret);
    if (computeAddress(key).toLowerCase() !== signer_address) throw new Error();
  } catch { throw new Error("Hyperliquid Testnet signer does not match the execution grant"); }

  return async (prepared: PreparedAction, request: { scope: AccountScope; signer_address: string; vault_address?: string | undefined;
    nonce: number; expires_at_ms: number; action_hash: string }, signal: AbortSignal) => {
    const origin = prepared.account.scope;
    if (origin.network !== "testnet" || !is_same_account(origin, request.scope)
      || prepared.account.signer_address !== signer_address || request.signer_address !== signer_address) {
      throw new Error("Invalid Hyperliquid Testnet signing scope");
    }
    signal.throwIfAborted();
    const input = encode_signing_input({ prepared, nonce: request.nonce, now_ms: Date.now(), expires_after: request.expires_at_ms });
    if (input.source !== "b" || input.vaultAddress !== (request.vault_address ?? null)
      || (request.vault_address !== undefined && request.vault_address !== origin.external_account_id)
      || createHash("sha256").update(input.action_json).digest("hex") !== request.action_hash) {
      throw new Error("Testnet signing input changed after registration");
    }
    const typed = build_agent_typed_data(input, bytes => getBytes(keccak256(bytes)));
    const { r, s, v } = key.sign(TypedDataEncoder.hash(typed.domain, { Agent: [...typed.types.Agent] }, typed.message));
    const body = stringify({ action: parse_native_json(input.action_json), nonce: input.nonce,
      signature: { r, s, v }, vaultAddress: input.vaultAddress, expiresAfter: input.expiresAfter });
    if (!body || Date.now() >= input.expiresAfter) throw new Error("Hyperliquid Testnet request is missing or expired");
    signal.throwIfAborted();
    try {
      const response = await fetch(`${testnet_origin}/exchange`, { method: "POST", redirect: "error",
        headers: { "Content-Type": "application/json" }, body,
        signal: AbortSignal.any([signal, AbortSignal.timeout(4000)]) });
      return parse_submission_receipt({ prepared, origin, reply: { kind: "response", status: response.status, text: await response.text() } });
    } catch {
      return parse_submission_receipt({ prepared, origin, reply: { kind: "connection_lost" } });
    }
  };
}
export function create_testnet_sender_from_config(directory: string, signer_address: string) {
  return () => {
    const credential = get_exchange_credential(directory, signer_address);
    if (credential?.kind !== "hyperliquid_testnet_signing") return undefined;
    try { return create_testnet_sender(credential.signing_key, signer_address); }
    catch { return undefined; }
  };
}

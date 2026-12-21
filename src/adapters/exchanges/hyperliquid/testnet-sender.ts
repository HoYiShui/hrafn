import { computeAddress, getBytes, keccak256, SigningKey, TypedDataEncoder } from "ethers";
import { build_testnet_basis, type TestnetGrant } from "../../../contracts/hl-testnet.js";
import { get_exchange_credential } from "../../../config/exchange.js";
import { stringify } from "lossless-json";
import { parse_native_json } from "./native.js";
import { createHash } from "node:crypto";
import { build_agent_typed_data, encode_signing_input } from "./signing.js";
import type { PreparedAction } from "./actions.js";
import { parse_submission_receipt } from "./receipts.js";
import { get_hl_origin } from "./testnet-info.js";
import { is_same_account, type AccountScope } from "./scope.js";

export function create_testnet_sender(secret: string, signer_address: string, mainnet_grants?: readonly TestnetGrant[]) {
  const network = mainnet_grants ? "mainnet" : "testnet";
  const origin = get_hl_origin(network);
  let key: SigningKey;
  try {
    key = new SigningKey(secret);
    if (computeAddress(key).toLowerCase() !== signer_address) throw new Error();
  } catch { throw new Error("Hyperliquid signer does not match the execution grant"); }

  return async (prepared: PreparedAction, request: { scope: AccountScope; signer_address: string; vault_address?: string | undefined;
    nonce: number; expires_at_ms: number; action_hash: string; grant?: ReturnType<typeof build_testnet_basis> }, signal: AbortSignal) => {
    const scope = prepared.account.scope;
    if (scope.network !== network || !is_same_account(scope, request.scope)
      || prepared.account.signer_address !== signer_address || request.signer_address !== signer_address) {
      throw new Error("Invalid Hyperliquid signing scope");
    }
    if (mainnet_grants) {
      const grant = mainnet_grants.find(grant => grant.network === "MAINNET" && grant.account_ref === scope.account_id
        && grant.account_address === scope.external_account_id && grant.signer_address === signer_address
        && grant.market === prepared.market && grant.connection_ref !== undefined);
      const now = Date.now();
      if (!grant || request.grant?.network !== "MAINNET" || request.grant.grant_ref !== grant.grant_ref
        || request.grant.fingerprint !== build_testnet_basis(grant).fingerprint
        || now < grant.starts_at_ms || request.expires_at_ms > grant.expires_at_ms
        || prepared.account.kind !== "vault_or_subaccount" || request.vault_address !== grant.account_address
        || (prepared.kind === "place" ? prepared.action.type !== "order"
          : !grant.allow_cancel || (prepared.action.type !== "cancel" && prepared.action.type !== "cancelByCloid"))) {
        throw new Error("Invalid Hyperliquid Mainnet execution grant or action");
      }
    }
    signal.throwIfAborted();
    const input = encode_signing_input({ prepared, nonce: request.nonce, now_ms: Date.now(), expires_after: request.expires_at_ms });
    if (input.source !== (network === "mainnet" ? "a" : "b") || input.vaultAddress !== (request.vault_address ?? null)
      || (request.vault_address !== undefined && request.vault_address !== scope.external_account_id)
      || createHash("sha256").update(input.action_json).digest("hex") !== request.action_hash) {
      throw new Error("Hyperliquid signing input changed after registration");
    }
    const typed = build_agent_typed_data(input, bytes => getBytes(keccak256(bytes)));
    const { r, s, v } = key.sign(TypedDataEncoder.hash(typed.domain, { Agent: [...typed.types.Agent] }, typed.message));
    const body = stringify({ action: parse_native_json(input.action_json), nonce: input.nonce,
      signature: { r, s, v }, vaultAddress: input.vaultAddress, expiresAfter: input.expiresAfter });
    if (!body || Date.now() >= input.expiresAfter) throw new Error("Hyperliquid request is missing or expired");
    signal.throwIfAborted();
    try {
      const response = await fetch(`${origin}/exchange`, { method: "POST", redirect: "error",
        headers: { "Content-Type": "application/json" }, body,
        signal: AbortSignal.any([signal, AbortSignal.timeout(4000)]) });
      if (network === "mainnet" && (response.redirected || new URL(response.url).origin !== origin)) {
        throw new Error("Hyperliquid response origin mismatch");
      }
      return parse_submission_receipt({ prepared, origin: scope, reply: { kind: "response", status: response.status, text: await response.text() } });
    } catch {
      return parse_submission_receipt({ prepared, origin: scope, reply: { kind: "connection_lost" } });
    }
  };
}
export function create_testnet_sender_from_config(directory: string, signer_address: string, mainnet_grants?: readonly TestnetGrant[]) {
  const kind = mainnet_grants ? "hyperliquid_mainnet_signing" : "hyperliquid_testnet_signing";
  return () => {
    const credential = get_exchange_credential(directory, signer_address);
    if (!credential || credential.kind === "backpack_read" || credential.kind !== kind) return undefined;
    try { return create_testnet_sender(credential.signing_key, signer_address, mainnet_grants); }
    catch { return undefined; }
  };
}

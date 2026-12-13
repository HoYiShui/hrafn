import { stringify } from "lossless-json";
import { timestamp_ms } from "./scope.js";
import type { PreparedAction } from "./actions.js";

const max_nonce_age_ms = 30_000;
const max_nonce_ahead_ms = 1_000;
const max_action_lifetime_ms = 60_000;
const exchange_domain = Object.freeze({ chainId: 1337, name: "Exchange",
  verifyingContract: "0x0000000000000000000000000000000000000000", version: "1" });
const exchange_types = Object.freeze({
  Agent: Object.freeze([Object.freeze({ name: "source", type: "string" }), Object.freeze({ name: "connectionId", type: "bytes32" })]),
  EIP712Domain: Object.freeze([Object.freeze({ name: "name", type: "string" }),
    Object.freeze({ name: "version", type: "string" }), Object.freeze({ name: "chainId", type: "uint256" }),
    Object.freeze({ name: "verifyingContract", type: "address" })]),
});

type MsgpackValue = number | bigint | boolean | string | readonly MsgpackValue[] | { readonly [key: string]: MsgpackValue };

function encode_uint64(value: bigint): Buffer {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64BE(value);
  return bytes;
}

function encode_msgpack_unsigned(value: bigint): Buffer {
  if (value < 0n) throw new Error("Unsupported negative Hyperliquid action integer");
  if (value <= 127n) return Buffer.from([Number(value)]);
  if (value <= 255n) return Buffer.from([0xcc, Number(value)]);
  if (value <= 65_535n) {
    const bytes = Buffer.alloc(3, 0xcd);
    bytes.writeUInt16BE(Number(value), 1);
    return bytes;
  }
  if (value <= 4_294_967_295n) {
    const bytes = Buffer.alloc(5, 0xce);
    bytes.writeUInt32BE(Number(value), 1);
    return bytes;
  }
  return Buffer.concat([Buffer.from([0xcf]), encode_uint64(value)]);
}

function encode_msgpack_action(value: MsgpackValue): Buffer {
  if (typeof value === "number" || typeof value === "bigint") return encode_msgpack_unsigned(BigInt(value));
  if (typeof value === "boolean") return Buffer.from([value ? 0xc3 : 0xc2]);
  if (typeof value === "string") {
    const bytes = Buffer.from(value, "utf8");
    if (bytes.length > 255) throw new Error("Unsupported Hyperliquid action string length");
    const header = bytes.length < 32 ? [0xa0 + bytes.length] : [0xd9, bytes.length];
    return Buffer.concat([Buffer.from(header), bytes]);
  }
  if (Array.isArray(value)) {
    if (value.length > 15) throw new Error("Unsupported Hyperliquid action array length");
    return Buffer.concat([Buffer.from([0x90 + value.length]), ...value.map(encode_msgpack_action)]);
  }
  const fields = Object.entries<MsgpackValue>(value);
  if (fields.length > 15) throw new Error("Unsupported Hyperliquid action map length");
  return Buffer.concat([Buffer.from([0x80 + fields.length]),
    ...fields.flatMap(([key, field]) => [encode_msgpack_action(key), encode_msgpack_action(field)])]);
}

export function get_latest_signing_nonce(args: { expires_after: number; now_ms: number }) {
  return Math.min(args.now_ms + max_nonce_ahead_ms, args.expires_after - 1);
}

export function validate_signing_window(args: { nonce: number; expires_after: number; now_ms: number }): void {
  const nonce = timestamp_ms.parse(args.nonce);
  const expiry = timestamp_ms.parse(args.expires_after);
  const now = timestamp_ms.parse(args.now_ms);
  if (nonce < now - max_nonce_age_ms || nonce > get_latest_signing_nonce({ now_ms: now, expires_after: expiry })
    || expiry <= now || expiry - nonce > max_action_lifetime_ms) throw new Error("Hyperliquid signing window is invalid or expired");
}

export function encode_signing_input(args: {
  prepared: PreparedAction; nonce: number; expires_after: number; now_ms: number;
}) {
  validate_signing_window(args);
  const { action, account } = args.prepared;
  const vaultAddress = account.kind === "direct" ? null : account.scope.external_account_id;
  const vault = vaultAddress === null ? Buffer.from([0]) : Buffer.from(`01${vaultAddress.slice(2)}`, "hex");
  const action_hash_input = Buffer.concat([encode_msgpack_action(action), encode_uint64(BigInt(args.nonce)), vault,
    Buffer.from([0]), encode_uint64(BigInt(args.expires_after))]);
  const action_json = stringify(action);
  if (action_json === undefined) throw new Error("Hyperliquid action is missing");
  return { action_json, nonce: args.nonce, expiresAfter: args.expires_after, vaultAddress,
    account: account.scope, signer_address: account.signer_address,
    source: account.scope.network === "replay" ? "replay" : account.scope.network === "mainnet" ? "a" : "b", action_hash_input } as const;
}

export function build_agent_typed_data(input: ReturnType<typeof encode_signing_input>,
  keccak256: (bytes: Uint8Array) => Uint8Array) {
  if (input.source === "replay" || input.account.network === "replay") throw new Error("Replay actions cannot be signed");
  const hash = keccak256(input.action_hash_input);
  if (hash.length !== 32) throw new Error("Invalid Keccak-256 output length");
  return { domain: exchange_domain, types: exchange_types, primaryType: "Agent",
    message: { source: input.source, connectionId: `0x${Buffer.from(hash).toString("hex")}` } };
}

import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { nonnegative_decimal, positive_decimal } from "../adapters/exchanges/hyperliquid/native.js";
import { account_scope, address, cloid, market, native_id } from "../adapters/exchanges/hyperliquid/scope.js";
import { get_hl_network, testnet_basis } from "../contracts/hl-testnet.js";

export const testnet_fill_evidence_version = 1;
export const testnet_scope = account_scope.unwrap().extend({ network: z.enum(["testnet", "mainnet"]) });
export const testnet_order_identity = z.object({ role: z.enum(["parent", "take_profit", "stop_loss"]), cloid,
  quantity: positive_decimal, price: positive_decimal, side: z.enum(["buy", "sell"]), reduce_only: z.boolean(),
  trigger_price: positive_decimal.optional(), time_in_force: z.literal("Ioc").optional() });
export type TestnetOrderIdentity = z.output<typeof testnet_order_identity>;
export const protected_parent_anchor = z.object({ oid: native_id, cloid, updated_at: z.int().nonnegative(),
  status: z.enum(["filled", "cancelled"]) });
const protected_cancel_identity = z.object({ attempt_ref: z.uuid(),
  action_hash: z.string().regex(/^[0-9a-f]{64}$/u), read_revision: z.int().positive(), identity: testnet_order_identity,
  created_at: z.int().nonnegative(), updated_at: z.int().nonnegative() });
const protected_cancel_observation = z.object({ observation_ref: z.uuid(), revision: z.int().positive(), observed_at: z.int().nonnegative() });
export const protected_cancel_basis = z.discriminatedUnion("version", [
  protected_cancel_identity.extend({ version: z.literal(1), parent: protected_parent_anchor.optional() }),
  protected_cancel_identity.extend({ version: z.literal(2), original_created_at: z.int().nonnegative().nullable(),
    evidence: protected_cancel_observation, parent: protected_parent_anchor.extend(protected_cancel_observation.shape) }),
]);
export type ProtectedCancelBasis = z.output<typeof protected_cancel_basis>;
export const testnet_cancel_target = z.object({ order_ref: z.uuid(), oid: native_id, identity: testnet_order_identity,
  protection: protected_cancel_basis.optional(), filled_quantity: nonnegative_decimal.optional() });
const request = z.object({ mode: z.enum(["hyperliquid_testnet", "hyperliquid_mainnet"]), scope: testnet_scope, market, client_order_id: cloid,
  signer_address: address, grant: testnet_basis, read_revision: z.int().positive(), nonce: z.int().nonnegative(),
  expires_at_ms: z.int().positive(), notional_usdc: nonnegative_decimal, action_hash: z.string().regex(/^[0-9a-f]{64}$/u),
  vault_address: address.optional() });
export const testnet_request = z.discriminatedUnion("operation_key", [
  request.extend({ operation_key: z.literal("place"), orders: z.array(testnet_order_identity).min(1).max(3)
    .refine(orders => orders[0]?.role === "parent" && orders.every(order => (order.role === "parent") === !order.trigger_price
      && (order.time_in_force === undefined || (orders.length === 1 && order.reduce_only)))
      && new Set(orders.map(order => order.role)).size === orders.length && new Set(orders.map(order => order.cloid)).size === orders.length) }),
  request.extend({ operation_key: z.literal("cancel"), target: testnet_cancel_target }),
]).refine(request => request.scope.network === get_hl_network(request.grant.network)
  && request.mode === `hyperliquid_${request.scope.network}`
  && (request.scope.network !== "mainnet" || request.vault_address !== undefined)
  && (request.vault_address === undefined || request.vault_address === request.scope.external_account_id));
export type TestnetRequest = z.output<typeof testnet_request>;

export type TestnetAttemptScope = { attempt_ref: string; account_ref: string; session_ref: string; binding_ref: string };
export function get_hl_account_network(db: DatabaseSync, account_ref: string) {
  return z.enum(["MAINNET", "TESTNET"]).parse(db.prepare("SELECT network FROM accounts WHERE id=? AND exchange='hyperliquid'")
    .get(account_ref)?.network);
}

export function record_testnet_evidence(db: DatabaseSync, scope: TestnetAttemptScope, kind: "receipt" | "observation" | "calculation",
  source: string, content: object, now: number, observed_at = now) {
  const id = randomUUID();
  db.prepare(`INSERT INTO context_records (id,kind,session_id,account_id,scope_json,source,revision,content_json,
    observed_at,schema_version,created_at) VALUES (?,?,?,?,?,?,1,?,?,1,?)`).run(id, kind, scope.session_ref, scope.account_ref,
    JSON.stringify({ attempt_ref: scope.attempt_ref, binding_ref: scope.binding_ref }), `hyperliquid:${get_hl_network(get_hl_account_network(db, scope.account_ref))}:${source}`,
    JSON.stringify(content), observed_at, now);
  return id;
}

export function require_testnet_update({ changes }: { changes: number | bigint }) {
  if (Number(changes) !== 1) throw new Error("Testnet execution state changed");
}

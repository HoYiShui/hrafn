import type { DatabaseSync } from "node:sqlite";
import { Decimal } from "decimal.js";
import { z } from "zod";
import { positive_decimal } from "../adapters/exchanges/hyperliquid/native.js";
import { read_account_identity } from "../contracts/account-read.js";
import { get_hl_network, type HlNetwork, type TestnetGrant } from "../contracts/hl-testnet.js";
import type { OrderIntentFields } from "../contracts/order-proposals.js";
import { get_exchange_account_ownership } from "../store/exchange-ownership.js";
import { get_available_read_grant_revision } from "./account-read.js";
import { testnet_scope } from "./hl-testnet-records.js";

// Native wire decimals may have 36 digits. Keep multiplication and grant sums exact.
export const TestnetDecimal = Decimal.clone({ precision: 100 });
const account = read_account_identity.extend({ credential_config_ref: z.string(), capabilities_json: z.string(),
  read_authorization_json: z.string() });

export function get_testnet_read_revision(db: DatabaseSync, ref: string, address: string, network: HlNetwork = "TESTNET") {
  const row = account.safeParse(db.prepare(`SELECT id account_ref, exchange, network, external_account_id,
    credential_config_ref, capabilities_json, read_authorization_json FROM accounts WHERE id=?`).get(ref));
  if (row.success && row.data.exchange === "hyperliquid" && row.data.network === network && row.data.external_account_id === address) {
    return get_available_read_grant_revision(db, row.data);
  }
}

export function get_testnet_execution_target(db: DatabaseSync, grant: TestnetGrant, now: number) {
  if (now < grant.starts_at_ms || now >= grant.expires_at_ms
    || get_testnet_read_revision(db, grant.account_ref, grant.account_address, grant.network) !== grant.read_revision) return;
  const owner = get_exchange_account_ownership(db, grant.account_ref);
  const scope = testnet_scope.parse({ account_id: grant.account_ref, external_account_id: owner?.address ?? grant.account_address,
    exchange: "hyperliquid", network: get_hl_network(grant.network) });
  const signer_address = grant.signer_address;
  if (!owner && grant.network !== "MAINNET" && grant.connection_ref === undefined) return { account: { kind: "direct", scope, signer_address } } as const;
  if (owner?.available && owner.role === "sub" && owner.network === (grant.network ?? "TESTNET")
    && owner.connection_ref === grant.connection_ref && owner.address === grant.account_address
    && owner.master_address !== owner.address && owner.master_address !== signer_address) {
    return { account: { kind: "vault_or_subaccount", scope, signer_address }, master_address: owner.master_address } as const;
  }
}

export function is_testnet_grant_active(db: DatabaseSync, grant: TestnetGrant, now: number) {
  return get_testnet_execution_target(db, grant, now) !== undefined;
}

type Place = Extract<OrderIntentFields, { action: "place" }>;

export function build_testnet_protections(intent: Place, quantity: string, reference: string) {
  const result = [];
  const long = intent.side === "buy";
  for (const child of intent.protections) {
    if (intent.position_effect !== "increase" || child.trigger_basis !== "mark" || child.quantity.kind !== "absolute"
      || child.quantity.unit !== "base" || !child.limit_price || !new TestnetDecimal(child.quantity.quantity).eq(quantity)) return;
    const above = long === (child.purpose === "take_profit");
    const trigger = new TestnetDecimal(child.trigger_price);
    const limit = new TestnetDecimal(child.limit_price);
    if ((above ? !trigger.gt(reference) : !trigger.lt(reference)) || (long ? limit.gt(trigger) : limit.lt(trigger))) return;
    result.push({ purpose: child.purpose, trigger_basis: child.trigger_basis, trigger_price: child.trigger_price,
      limit_price: child.limit_price, quantity: child.quantity.quantity });
  }
  return result;
}

export function get_testnet_limit_tif({ method, position_effect, protections }: Place) {
  if (method.kind === "limit" && (method.time_in_force === "GTC"
    || (method.time_in_force === "IOC" && position_effect === "reduce" && protections.length === 0))) return method.time_in_force;
}

export function is_testnet_intent_allowed(intent: OrderIntentFields, grant: TestnetGrant) {
  if (intent.account_ref !== grant.account_ref) return false;
  if (intent.action === "cancel") return grant.allow_cancel;
  const { quantity, method } = intent;
  return intent.market === grant.market && quantity.kind === "absolute" && quantity.unit === "base"
    && method.kind === "limit" && get_testnet_limit_tif(intent) !== undefined
    && positive_decimal.safeParse(quantity.quantity).success && positive_decimal.safeParse(method.price).success
    && new TestnetDecimal(quantity.quantity).times(method.price).lte(grant.max_order_usdc)
    && (!intent.protections.length || (grant.allow_protection === true && !!build_testnet_protections(intent, quantity.quantity, method.price)));
}

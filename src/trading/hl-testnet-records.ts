import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { nonnegative_decimal, positive_decimal } from "../adapters/exchanges/hyperliquid/native.js";
import type { FillFact, OrderObservation } from "../adapters/exchanges/hyperliquid/observations.js";
import { account_scope, address, cloid, market, native_id } from "../adapters/exchanges/hyperliquid/scope.js";
import type { ReplayRequest } from "./hyperliquid-replay.js";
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

// Each caller adds its own selection, binding and authority checks before consuming this Job.
export const hyperliquid_approval_joins = `FROM proposal_items i JOIN trading_sessions s ON s.id=i.session_id AND s.status='active'
    JOIN trading_systems t ON t.id=s.system_id AND t.status='active'
    JOIN conversation_scopes c ON c.session_id=s.id
    JOIN account_bindings b ON b.id=i.intent_json->>'binding_ref' AND b.account_id=i.account_id AND b.session_id=s.id
    JOIN proposal_views v ON v.id=i.approved_view_id AND v.sealed_at>=b.opened_at
    JOIN proposal_decisions d ON d.id=i.approval_decision_id AND d.view_id=v.id AND d.action='approve' AND d.outcome='accepted'
    JOIN inbox_events e ON e.id=d.input_id AND e.scope_id=c.id AND e.kind='user_callback' AND e.semantic_status='processed'
      AND e.principal_json=d.principal_json AND e.received_at BETWEEN v.sealed_at AND d.created_at
    JOIN inbox_events draft ON draft.id=v.calculation_basis_json->>'input_ref' AND draft.scope_id=c.id
      AND draft.kind='user_message' AND draft.semantic_status='processed' AND draft.seq<e.seq
    JOIN jobs j ON j.scope_id=c.id AND j.item_id=i.id AND j.kind='submit_order' AND j.dedupe_key='submit_order:'||i.id
      AND j.status='queued' AND j.payload_json=? AND j.available_at<=? AND j.attempts=0`;
export const hyperliquid_approval_where = `WHERE i.id=? AND i.account_id=? AND i.kind='order' AND i.status='approved' AND i.superseded_by_view_id IS NULL
      AND NOT EXISTS (SELECT 1 FROM inbox_events p WHERE p.scope_id=c.id AND p.kind='user_message'
        AND p.semantic_status IN ('pending','needs_clarification'))
      AND NOT EXISTS (SELECT 1 FROM order_attempts a WHERE a.item_id=i.id)`;

// Both senders consume one approved Job in the nonce transaction. Only its read-only successor survives a restart.
export function record_hyperliquid_attempt(db: DatabaseSync, scope: TestnetAttemptScope, item_ref: string, job_ref: string,
  request: TestnetRequest | ReplayRequest, calculation_ref: string, now: number) {
  const { attempt_ref, account_ref, session_ref, binding_ref } = scope;
  db.prepare(`INSERT INTO order_attempts (id,item_id,account_id,session_id,binding_id,client_order_id,operation_key,
    request_json,calculation_record_id,status,schema_version,created_at,sent_at) VALUES (?,?,?,?,?,?,?,?,?,'running',1,?,?)`)
    .run(attempt_ref, item_ref, account_ref, session_ref, binding_ref, request.client_order_id,
      request.operation_key, JSON.stringify(request), calculation_ref, now, now);
  require_testnet_update(db.prepare("UPDATE proposal_items SET status='executing' WHERE id=? AND status='approved'").run(item_ref));
  require_testnet_update(db.prepare(`UPDATE jobs SET status='succeeded',finished_at=?,attempts=1,claim_generation=claim_generation+1
    WHERE id=? AND item_id=? AND kind='submit_order' AND status='queued' AND attempts=0`).run(now, job_ref, item_ref));
  require_testnet_update(db.prepare(`INSERT INTO jobs (id,kind,scope_id,attempt_id,dedupe_key,payload_json,schema_version,status,available_at,max_attempts,created_at)
    SELECT ?,'reconcile_order',scope_id,?,?,payload_json,1,'queued',?,3,? FROM jobs WHERE id=?`)
    .run(randomUUID(), attempt_ref, `reconcile_order:${attempt_ref}`, now, now, job_ref));
}

export function record_hyperliquid_order(db: DatabaseSync, scope: TestnetAttemptScope, fact: OrderObservation["fact"],
  prior: { id: string; revision: number } | undefined, ref: string, now: number, identity: TestnetOrderIdentity | "replay") {
  if (prior) {
    // Only replay supplies a final remainder on cancellation. An unknown live cumulative must preserve the previous bound.
    require_testnet_update(identity === "replay"
      ? db.prepare(`UPDATE orders SET status=?,filled_quantity=?,exchange_updated_at=?,last_observation_id=?,recorded_at=?,
        revision=revision+1 WHERE id=? AND revision=?`).run(fact.status, fact.filled_quantity, fact.exchange_updated_at, ref, now, prior.id, prior.revision)
      : db.prepare(`UPDATE orders SET status=?,filled_quantity=coalesce(?,filled_quantity),last_observation_id=?,
        exchange_updated_at=?,revision=revision+1 WHERE id=? AND revision=?`).run(fact.status, fact.filled_quantity, ref, fact.exchange_updated_at, prior.id, prior.revision));
    return prior.id;
  }
  const id = randomUUID();
  db.prepare(`INSERT INTO orders (id,account_id,exchange_namespace,exchange_order_id,attempt_id,origin_session_id,attribution_source,
    native_relationship_json,status,price,quantity,filled_quantity,last_observation_id,schema_version,exchange_updated_at,recorded_at)
    VALUES (?,?,'perp',?,?,?,'submission',?,?,?,?,?,?,1,?,?)`).run(id, scope.account_ref, fact.exchange_order_id, scope.attempt_ref,
      scope.session_ref, identity === "replay" ? null : JSON.stringify({ role: identity.role, cloid: identity.cloid }), fact.status,
      fact.price, fact.quantity, fact.filled_quantity, ref, fact.exchange_updated_at, now);
  return id;
}

export function record_hyperliquid_fill(db: DatabaseSync, scope: TestnetAttemptScope, order_ref: string, fact: FillFact, ref: string, now: number) {
  const id = randomUUID();
  db.prepare(`INSERT INTO fills (id,account_id,exchange_namespace,exchange_fill_id,order_id,origin_session_id,attribution_source,
    price,quantity,fee,fee_asset,observation_id,executed_at,recorded_at)
    VALUES (?,?,'perp',?,?,?,'submission',?,?,?,?,?,?,?)`).run(id, scope.account_ref, fact.exchange_fill_id, order_ref,
      scope.session_ref, fact.price, fact.quantity, fact.fee, fact.fee_asset, ref, fact.executed_at, now);
  return id;
}

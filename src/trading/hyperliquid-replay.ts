import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { asset_meta, prepare_cancel_action, prepare_place_action, type PreparedAction } from "../adapters/exchanges/hyperliquid/actions.js";
import { account_scope, address, cloid } from "../adapters/exchanges/hyperliquid/scope.js";
import { encode_signing_input } from "../adapters/exchanges/hyperliquid/signing.js";
import { read_account_identity } from "../contracts/account-read.js";
import type { OrderIntentFields } from "../contracts/order-proposals.js";
import type { AttemptRef } from "../contracts/protocols.js";
import { account_read_operations } from "./account-read.js";

export const replay_account = read_account_identity.extend({ exchange: z.literal("hyperliquid"), network: z.literal("replay"),
  external_account_id: address });
export const replay_route = z.strictObject({ account: replay_account, asset: asset_meta.extend({ network: z.literal("replay") }),
  signer_address: address });
export const replay_request = replay_route.extend({ operation_key: z.enum(["place", "cancel"]), client_order_id: cloid,
  action_json: z.string(), nonce: z.int().nonnegative(), expiresAfter: z.int().positive() });
export type ReplayAccount = z.input<typeof replay_account>;
export type ReplayRoute = z.input<typeof replay_route>;
export type ReplayRequest = z.output<typeof replay_request>;
export const attempt_id = z.custom<AttemptRef>(value => z.uuid().safeParse(value).success);
export const replay_job = JSON.stringify({ mode: "hyperliquid_replay" });

export function get_replay_grant(db: DatabaseSync, account: ReplayAccount) {
  const view = account_read_operations.get_read_authorization.run(db, { account_ref: account.account_ref, configured: account });
  return view?.network === account.network && view.account_facts && view.can_grant ? view.revision : undefined;
}

export function prepare_replay_action(db: DatabaseSync, route: ReplayRoute, item_ref: string, intent: OrderIntentFields) {
  if (intent.account_ref !== route.account.account_ref) return;
  const { account_ref, ...fields } = route.account;
  const scope = account_scope.parse({ ...fields, account_id: account_ref });
  const account = { kind: "direct", scope, signer_address: route.signer_address } as const;
  const identity = { item_ref, operation_key: intent.action };
  if (intent.action === "cancel") {
    const row = db.prepare(`SELECT o.exchange_order_id FROM orders o JOIN order_attempts a ON a.id=o.attempt_id
      JOIN context_records r ON r.id=o.last_observation_id AND r.source='hyperliquid:replay:rest_order_status'
      WHERE o.id=? AND o.account_id=? AND o.exchange_namespace='perp' AND o.attribution_source='submission'
        AND a.operation_key='place' AND a.status='succeeded' AND a.binding_id=? AND a.session_id=o.origin_session_id
        AND json_extract(a.request_json,'$.asset')=? AND json_extract(a.request_json,'$.signer_address')=?
        AND json_extract(r.content_json,'$.market')=? AND json_extract(r.content_json,'$.client_order_id')=a.client_order_id`)
      .get(intent.order_ref, account_ref, intent.binding_ref, JSON.stringify(route.asset), route.signer_address, route.asset.coin);
    if (!row) return;
    return prepare_cancel_action({ account, asset: route.asset, identity, order: { scope, market: route.asset.coin,
      target: { kind: "oid", value: z.string().parse(row.exchange_order_id) } } });
  }
  if (intent.quantity.kind !== "absolute" || intent.quantity.unit !== "base" || intent.method.kind !== "limit"
    || intent.method.time_in_force === "FOK" || intent.protections.length || intent.position_effect !== "increase") return;
  return prepare_place_action({ account, asset: route.asset, identity, order: { market: intent.market, side: intent.side,
      position_effect: intent.position_effect, quantity: intent.quantity.quantity, limit_price: intent.method.price,
      time_in_force: intent.method.time_in_force, protections: [] } });
}

export function build_replay_request(route: ReplayRoute, prepared: PreparedAction, nonce: number, now_ms: number,
  expires_after: number): ReplayRequest {
  const { action_json, expiresAfter, source } = encode_signing_input({ prepared, nonce, now_ms, expires_after });
  if (source !== "replay") throw new Error("Expected an unsigned replay action");
  return replay_request.parse({ account: route.account, asset: route.asset, signer_address: route.signer_address,
    operation_key: prepared.kind, client_order_id: prepared.client_order_id, action_json, nonce, expiresAfter });
}

export const submission_scope = z.object({ attempt_ref: attempt_id, session_ref: z.uuid(), account_ref: z.uuid(),
  binding_ref: z.uuid(), generation: z.int().positive(), client_order_id: cloid });
export type SubmissionScope = z.infer<typeof submission_scope>;

export function record_replay_evidence(db: DatabaseSync, scope: SubmissionScope, kind: "receipt" | "observation" | "calculation",
  source: string, content: object, now: number, observed_at = now) {
  const id = randomUUID();
  db.prepare(`INSERT INTO context_records (id,kind,session_id,account_id,scope_json,source,revision,content_json,
    schema_version,observed_at,created_at) VALUES (?,?,?,?,?,?,1,?,1,?,?)`)
    .run(id, kind, scope.session_ref, scope.account_ref, JSON.stringify(submission_scope.parse(scope)),
      `hyperliquid:replay:${source}`, JSON.stringify(content), observed_at, now);
  return id;
}

export function require_one(result: { changes: number | bigint }) {
  if (result.changes !== 1) throw new Error("Hyperliquid replay state changed during transaction");
}

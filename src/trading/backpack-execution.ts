import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { client_id, parse_market_precision, parse_order_response, type MarketPrecision } from "../adapters/exchanges/backpack/native.js";
import { get_cancel_outcome } from "../adapters/exchanges/backpack/reconciliation.js";
import { build_cancel_request, build_order_request } from "../adapters/exchanges/backpack/requests.js";
import { order_intent } from "../contracts/order-proposals.js";
import { parse_json_with_unique_keys } from "../contracts/strict-json.js";
import { demo_account } from "../contracts/session.js";
import { run_transaction } from "../store/db-connection.js";
import { reconcile_late_backpack_placement_receipt } from "./backpack-reconciliation.js";
import { has_demo_account } from "./bindings.js";
import { calculate_execution } from "./execution-sizing.js";
import { has_applicable_order_approval, simulation_payload } from "./order-proposals.js";

export type BackpackOfflineWriter = {
  network: "synthetic";
  account_ref: z.infer<typeof demo_account>;
  market_json: string;
  send(request: ReturnType<typeof build_order_request>): { status: number | null; body: string };
};

const candidate = z.object({ job_id: z.uuid(), scope_id: z.uuid(), binding_id: z.uuid(), session_id: z.uuid(),
  generation: z.int().positive(), account_id: demo_account });
const blocked = { kind: "blocked" } as const;

function prepare_placement(db: DatabaseSync, item_ref: string, account_id: string, market: MarketPrecision, now: number) {
  const size = calculate_execution(db, item_ref, now);
  if (size.kind !== "ready" || market.marketType !== "PERP" || market.symbol !== `${size.trade.market}_USDC_PERP`) return;
  const next = db.prepare(`SELECT coalesce(max(CAST(client_order_id AS INTEGER)),0)+1 id FROM order_attempts
    WHERE account_id=? AND client_order_id<>'' AND client_order_id NOT GLOB '*[^0-9]*'`).get(account_id);
  const id = client_id.safeParse(next?.id);
  if (!id.success) return;
  try {
    const request = build_order_request(market, { symbol: market.symbol, side: size.trade.side === "buy" ? "Bid" : "Ask",
      clientId: id.data, orderType: "Market", quantity: size.quantity, reduceOnly: size.trade.position_effect === "reduce" });
    return { request, client_order_id: String(id.data), calculation: { ...size.calculation, market } };
  } catch (error) {
    if (!(error instanceof RangeError || error instanceof z.ZodError)) throw error;
  }
}

function prepare_cancellation(db: DatabaseSync, item_ref: string, order_ref: string, market: MarketPrecision, now: number) {
  const row = db.prepare(`SELECT o.exchange_order_id,o.last_observation_id,o.attempt_id,i.approval_decision_id,i.approved_view_id
    FROM proposal_items i JOIN orders o ON o.account_id=i.account_id AND o.origin_session_id=i.session_id
    JOIN order_attempts a ON a.id=o.attempt_id AND a.binding_id=json_extract(i.intent_json,'$.binding_ref')
      AND a.status='succeeded' AND a.operation_key='place'
    JOIN context_records r ON r.id=o.last_observation_id AND r.source='backpack:offline:reconciliation'
      AND r.parent_id=a.calculation_record_id AND r.observed_at BETWEEN ? AND ?
    JOIN jobs j ON j.attempt_id=a.id AND j.kind='reconcile_order' AND j.error_json IS NULL
    WHERE i.id=? AND o.id=? AND o.exchange_namespace=? AND o.status IN ('open','partially_filled')
      AND NOT EXISTS (SELECT 1 FROM order_attempts prior JOIN proposal_items p ON p.id=prior.item_id
        WHERE prior.account_id=i.account_id AND prior.operation_key='cancel' AND json_extract(p.intent_json,'$.order_ref')=o.id)`)
    .get(now - 30_000, now, item_ref, order_ref, `backpack:${market.symbol}`);
  if (!row || market.marketType !== "PERP") return;
  try {
    const request = build_cancel_request({ symbol: market.symbol, orderId: z.string().parse(row.exchange_order_id) });
    return { request, client_order_id: `cancel:${item_ref}`, calculation: { item_ref, order_ref, placement_ref: row.attempt_id,
      observation_ref: row.last_observation_id, decision_ref: row.approval_decision_id, view_ref: row.approved_view_id } };
  } catch (error) {
    if (!(error instanceof z.ZodError)) throw error;
  }
}

// The original commit grants one synchronous handoff. Recovery only sees a reconcilable attempt.
function start_submission(db: DatabaseSync, item_ref: string, account_id: BackpackOfflineWriter["account_ref"], market: MarketPrecision) {
  const now = Date.now();
  if (!has_demo_account(db, account_id) || !has_applicable_order_approval(db, item_ref, now)) return;
  const row = db.prepare(`SELECT i.intent_json,j.id job_id,j.scope_id,b.id binding_id,b.binding_generation generation,b.session_id,b.account_id
    FROM jobs j JOIN proposal_items i ON i.id=j.item_id
    JOIN conversation_scopes c ON c.id=j.scope_id AND c.session_id=i.session_id
    JOIN account_bindings b ON b.id=json_extract(i.intent_json,'$.binding_ref') AND b.account_id=i.account_id
      AND b.session_id=i.session_id AND b.status='active' AND b.closed_at IS NULL
    WHERE j.kind='submit_order' AND j.item_id=? AND i.account_id=? AND j.payload_json=? AND j.status='queued'
      AND j.dedupe_key='submit_order:'||i.id AND j.available_at<=?
      AND NOT EXISTS (SELECT 1 FROM order_attempts WHERE item_id=i.id)`).get(item_ref, account_id, simulation_payload, now);
  if (!row) return;
  const { job_id, scope_id, binding_id, generation, session_id } = candidate.parse(row);
  const intent = order_intent.parse(parse_json_with_unique_keys(z.string().parse(row.intent_json)));
  const submission = intent.action === "place" ? prepare_placement(db, item_ref, account_id, market, now)
    : prepare_cancellation(db, item_ref, intent.order_ref, market, now);
  if (!submission) return;
  const { request, client_order_id, calculation } = submission;
  const attempt_ref = randomUUID();
  const calculation_ref = randomUUID();
  const scope = JSON.stringify({ attempt_ref, item_ref, binding_ref: binding_id, generation, client_order_id });
  db.prepare(`INSERT INTO context_records (id,kind,session_id,account_id,scope_json,source,revision,content_json,schema_version,created_at)
    VALUES (?,'calculation',?,?,?,'backpack:offline',1,?,1,?)`)
    .run(calculation_ref, session_id, account_id, scope, JSON.stringify(calculation), now);
  db.prepare(`INSERT INTO order_attempts (id,item_id,account_id,session_id,binding_id,client_order_id,operation_key,
    request_json,calculation_record_id,status,schema_version,created_at,sent_at) VALUES (?,?,?,?,?,?,?,?,?,'running',1,?,?)`)
    .run(attempt_ref, item_ref, account_id, session_id, binding_id, client_order_id, intent.action, JSON.stringify(request), calculation_ref, now, now);
  db.prepare("UPDATE proposal_items SET status='executing' WHERE id=?").run(item_ref);
  db.prepare(`UPDATE jobs SET status='succeeded',claim_generation=claim_generation+1,attempts=attempts+1,finished_at=? WHERE id=?`)
    .run(now, job_id);
  db.prepare(`INSERT INTO jobs (id,kind,scope_id,attempt_id,dedupe_key,payload_json,schema_version,status,available_at,max_attempts,created_at)
    VALUES (?,'reconcile_order',?,?,?,'{"backpack_offline":true}',1,'queued',?,3,?)`)
    .run(randomUUID(), scope_id, attempt_ref, `reconcile_order:${attempt_ref}`, now, now);
  return { attempt_ref, calculation_ref, scope, session_id, account_id, request };
}

type Dispatch = NonNullable<ReturnType<typeof start_submission>>;

function send_once(writer: BackpackOfflineWriter, dispatch: Dispatch) {
  const { request, account_id } = dispatch;
  try {
    const { status, body } = writer.send(structuredClone(request));
    if (request.method === "DELETE") {
      const response = parse_order_response({ account_ref: account_id, source: "cancel", status, body });
      const outcome = get_cancel_outcome({ account_ref: account_id, symbol: z.string().parse(request.body.symbol),
        order_id: z.string().parse(request.body.orderId) }, response);
      return outcome === "unknown" ? { kind: "unknown" } as const : response;
    }
    const result = parse_order_response({ account_ref: account_id, source: "execute", status, body });
    if (result.kind === "observed" && result.order.client_id === request.body.clientId
      && result.order.symbol === request.body.symbol && result.order.side === request.body.side) return result;
  } catch {
    return { kind: "unknown" } as const;
  }
  return { kind: "unknown" } as const;
}

export function complete_backpack_items(db: DatabaseSync, account_ref: BackpackOfflineWriter["account_ref"]) {
  return run_transaction(db, "write", 1, undefined, () => {
    if (!has_demo_account(db, account_ref)) return 0;
    return db.prepare(`UPDATE proposal_items AS i SET status='completed',execution_json=json_object('attempt_ref',a.id,
        'state',CASE a.operation_key WHEN 'cancel' THEN 'cancelled' ELSE 'accepted' END)
      FROM order_attempts a JOIN context_records r ON r.id=a.receipt_record_id AND r.kind='observation'
        AND r.source='backpack:offline:reconciliation' AND r.parent_id=a.calculation_record_id
        AND json_extract(r.scope_json,'$.attempt_ref')=a.id
      JOIN jobs j ON j.attempt_id=a.id AND j.kind='reconcile_order' AND j.error_json IS NULL
      WHERE i.id=a.item_id AND i.status='executing' AND a.account_id=? AND a.status='succeeded'
        AND a.reconciliation_outcome='succeeded' AND (a.operation_key,json_extract(r.content_json,'$.kind'))
          IN (('place','observed'),('cancel','cancelled'))`).run(account_ref).changes;
  });
}

export function submit_backpack_offline(db: DatabaseSync, item_ref: string, writer: BackpackOfflineWriter) {
  if (writer.network !== "synthetic" || !demo_account.safeParse(writer.account_ref).success || typeof writer.send !== "function") return blocked;
  let market: MarketPrecision;
  try { market = parse_market_precision(writer.market_json); } catch { return blocked; }
  const dispatch = run_transaction(db, "write", 1, undefined, () => start_submission(db, item_ref, writer.account_ref, market));
  if (!dispatch) return blocked;
  const { attempt_ref, session_id, account_id, scope } = dispatch;
  const result = send_once(writer, dispatch);
  run_transaction(db, "write", 1, undefined, () => {
    const now = Date.now();
    const receipt = randomUUID();
    db.prepare(`INSERT INTO context_records (id,kind,session_id,account_id,parent_id,scope_json,source,revision,content_json,schema_version,observed_at,created_at)
      VALUES (?,'receipt',?,?,?,?,'backpack:offline:submission',1,?,1,?,?)`)
      .run(receipt, session_id, account_id, dispatch.calculation_ref, scope, JSON.stringify(result), now, now);
    const updated = db.prepare(`UPDATE order_attempts SET receipt_record_id=?,status=?,reconciliation_outcome='unknown',revision=revision+1
      WHERE id=? AND status='running' AND revision=1`).run(receipt, result.kind === "unknown" ? "response_lost" : "running", attempt_ref);
    if (updated.changes === 0 && result.kind === "observed" && dispatch.request.method === "POST") {
      reconcile_late_backpack_placement_receipt(db, attempt_ref, account_id);
    }
  });
  return { kind: result.kind === "unknown" ? "unknown" : "pending", attempt_ref } as const;
}

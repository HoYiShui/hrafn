import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { PreparedAction } from "../adapters/exchanges/hyperliquid/actions.js";
import { native_order_status, type Observation, type OrderObservation } from "../adapters/exchanges/hyperliquid/observations.js";
import { plan_fill_inserts, reconcile_order_fact, reconcile_submission } from "../adapters/exchanges/hyperliquid/reconciliation.js";
import { account_id, cloid, exchange_namespace, native_id, timestamp_ms } from "../adapters/exchanges/hyperliquid/scope.js";
import { Finance } from "../adapters/exchanges/wire.js";
import { decimal } from "../contracts/facts.js";
import { record_replay_evidence, require_one, submission_scope, type SubmissionScope } from "./hyperliquid-replay.js";

const identity = z.object({ account_id, exchange_namespace: z.literal(exchange_namespace), exchange_order_id: native_id,
  market: z.string(), side: z.enum(["buy", "sell"]), price: decimal, quantity: decimal });
const stored_order = identity.extend({ id: z.uuid(), revision: z.int().positive(), last_observation_id: z.uuid(),
  status: z.enum(["unknown", "open", "partially_filled", "filled", "cancelled", "rejected"]),
  client_order_id: cloid, exchange_updated_at: timestamp_ms, created_at_ms: timestamp_ms, native_status: native_order_status,
  remaining_quantity: decimal, filled_quantity: decimal.nullable() });
const stored_fill = identity.extend({ exchange_fill_id: z.string(), executed_at: timestamp_ms, fee: decimal,
  fee_asset: z.string(), native_hash: z.string() });
const conflict = { kind: "conflict" } as const;
type OrderFact = OrderObservation["fact"];

function get_order(db: DatabaseSync, scope: SubmissionScope, oid: string) {
  const rows = db.prepare(`SELECT o.*,json_extract(r.content_json,'$.market') market,json_extract(r.content_json,'$.side') side,
    json_extract(r.content_json,'$.native_status') native_status,json_extract(r.content_json,'$.client_order_id') client_order_id,
    json_extract(r.content_json,'$.created_at_ms') created_at_ms,json_extract(r.content_json,'$.remaining_quantity') remaining_quantity,
    r.source,json_extract(r.scope_json,'$.attempt_ref') source_attempt FROM orders o JOIN context_records r ON r.id=o.last_observation_id
    WHERE o.account_id=? AND o.exchange_namespace=? AND (o.attempt_id=? OR o.exchange_order_id=?) LIMIT 2`)
    .all(scope.account_ref, exchange_namespace, scope.attempt_ref, oid);
  const [row] = rows;
  if (!row) return;
  if (rows.length !== 1 || row.attempt_id !== scope.attempt_ref || row.origin_session_id !== scope.session_ref
    || row.attribution_source !== "submission" || row.exchange_order_id !== oid || row.source_attempt !== scope.attempt_ref
    || row.source !== "hyperliquid:replay:rest_order_status") return null;
  return stored_order.parse(row);
}

function record_order(db: DatabaseSync, scope: SubmissionScope, prior: z.infer<typeof stored_order> | undefined,
  fact: OrderFact, now: number, observed_at: number) {
  const evidence = record_replay_evidence(db, scope, "observation", "rest_order_status", fact, now, observed_at);
  const id = prior?.id ?? randomUUID();
  if (prior) {
    require_one(db.prepare(`UPDATE orders SET status=?,filled_quantity=?,exchange_updated_at=?,last_observation_id=?,
      recorded_at=?,revision=revision+1 WHERE id=? AND revision=?`).run(fact.status, fact.filled_quantity,
        fact.exchange_updated_at, evidence, now, id, prior.revision));
  } else {
    db.prepare(`INSERT INTO orders (id,account_id,exchange_namespace,exchange_order_id,attempt_id,origin_session_id,
      attribution_source,status,price,quantity,filled_quantity,last_observation_id,schema_version,exchange_updated_at,recorded_at)
      VALUES (?,?,?,?,?,?,'submission',?,?,?,?,?,1,?,?)`).run(id, scope.account_ref, exchange_namespace, fact.exchange_order_id,
        scope.attempt_ref, scope.session_ref, fact.status, fact.price, fact.quantity, fact.filled_quantity, evidence, fact.exchange_updated_at, now);
  }
  return { id, last_observation_id: evidence };
}

function record_unassigned_fills(db: DatabaseSync, observations: readonly Observation[], sent_at: number, now: number) {
  const insert = db.prepare(`INSERT INTO context_records (id,kind,account_id,scope_json,source,revision,content_json,
    schema_version,observed_at,created_at) SELECT ?,'observation',?,?,'hyperliquid:replay:unassigned',1,?,1,?,?
    WHERE NOT EXISTS (SELECT 1 FROM context_records WHERE account_id=? AND source='hyperliquid:replay:unassigned'
      AND content_json=?)`);
  for (const observation of observations) {
    if (observation.kind !== "fills") continue;
    for (const fill of observation.fills) {
      if (fill.executed_at < sent_at) continue;
      const content = JSON.stringify({ source: observation.source, fill });
      insert.run(randomUUID(), fill.account_id, JSON.stringify(observation.scope), content, observation.observed_at_ms, now,
        fill.account_id, content);
    }
  }
}

const buffered = z.object({ source: z.enum(["rest_fills", "ws_fills"]), fill: stored_fill });
function list_unassigned_fills(db: DatabaseSync, prepared: PreparedAction, order: OrderFact): Observation[] {
  const rows = db.prepare(`SELECT content_json,observed_at FROM context_records WHERE account_id=? AND session_id IS NULL
    AND source='hyperliquid:replay:unassigned' AND json_extract(scope_json,'$.external_account_id')=?
    AND json_extract(content_json,'$.fill.exchange_order_id')=? AND observed_at>=? ORDER BY rowid`)
    .all(order.account_id, prepared.account.scope.external_account_id, order.exchange_order_id, order.created_at_ms);
  return rows.map(row => {
    const raw_json = z.string().parse(row.content_json);
    const { source, fill } = buffered.parse(JSON.parse(raw_json));
    return { kind: "fills", source, scope: prepared.account.scope, market: order.market, raw_json,
      observed_at_ms: timestamp_ms.parse(row.observed_at), fills: [fill] };
  });
}

function get_fill_plan(db: DatabaseSync, scope: SubmissionScope, prepared: PreparedAction, order: OrderFact,
  order_id: string | undefined, observations: readonly Observation[]) {
  const all = [...list_unassigned_fills(db, prepared, order), ...observations];
  const batches = all.flatMap(observation => observation.kind === "fills" ? [{ ...observation,
    fills: observation.fills.filter(fill => fill.exchange_order_id === order.exchange_order_id) }] : []);
  if (batches.some(batch => batch.fills.some(fill => fill.market !== order.market || fill.side !== order.side
    || fill.executed_at < order.created_at_ms || fill.executed_at > order.exchange_updated_at))) return conflict;
  const find = db.prepare(`SELECT f.*,o.exchange_order_id,json_extract(r.content_json,'$.market') market,
    json_extract(r.content_json,'$.side') side,json_extract(r.content_json,'$.native_hash') native_hash,
    json_extract(r.scope_json,'$.attempt_ref') source_attempt FROM fills f LEFT JOIN orders o ON o.id=f.order_id
    JOIN context_records r ON r.id=f.observation_id WHERE f.account_id=? AND f.exchange_namespace=? AND f.exchange_fill_id=?`);
  let wrong_owner = false;
  const plan = plan_fill_inserts({ scope: prepared.account.scope, observations: batches, get_fill: key => {
    const row = find.get(key.account_id, key.exchange_namespace, key.exchange_fill_id);
    if (!row) return;
    if (!order_id || row.order_id !== order_id || row.origin_session_id !== scope.session_ref || row.attribution_source !== "submission"
      || row.source_attempt !== scope.attempt_ref) {
      wrong_owner = true;
      return;
    }
    return stored_fill.parse(row);
  } });
  if (wrong_owner || plan.kind === "conflict") return conflict;
  let total = new Finance("0");
  if (order_id) {
    for (const row of db.prepare("SELECT quantity FROM fills WHERE order_id=?").all(order_id)) {
      total = total.plus(decimal.parse(row.quantity));
    }
  }
  for (const { fact } of plan.inserts) total = total.plus(fact.quantity);
  if (total.gt(order.filled_quantity ?? order.quantity) || (order.status === "rejected" && !total.isZero())) return conflict;
  return { kind: "ready", inserts: plan.inserts, total } as const;
}

function merge_order_facts(db: DatabaseSync, scope: SubmissionScope, prepared: PreparedAction, args: {
  prior: z.infer<typeof stored_order> | undefined; fact: OrderFact; observations: readonly Observation[];
  now: number; observed_at: number;
}) {
  const { prior, fact, observations, now, observed_at } = args;
  const decision = reconcile_order_fact(prior, fact);
  if (decision === "conflict") return conflict;
  if (prior && decision === "apply" && prior.filled_quantity !== null && fact.filled_quantity !== null
    && new Finance(fact.filled_quantity).lt(prior.filled_quantity)) return conflict;
  const current = prior && decision === "ignore" ? prior : fact;
  const plan = get_fill_plan(db, scope, prepared, current, prior?.id, observations);
  if (plan.kind === "conflict") return conflict;
  const order = prior && decision === "ignore" ? prior : record_order(db, scope, prior, fact, now, observed_at);
  const insert = db.prepare(`INSERT INTO fills (id,account_id,exchange_namespace,exchange_fill_id,order_id,origin_session_id,
    attribution_source,price,quantity,fee,fee_asset,observation_id,executed_at,recorded_at)
    VALUES (?,?,?,?,?,?,'submission',?,?,?,?,?,?,?)`);
  for (const { fact: fill, observation } of plan.inserts) {
    const ref = record_replay_evidence(db, scope, "observation", observation.source, fill, now, observation.observed_at_ms);
    insert.run(randomUUID(), scope.account_ref, exchange_namespace, fill.exchange_fill_id, order.id, scope.session_ref,
      fill.price, fill.quantity, fill.fee, fill.fee_asset, ref, fill.executed_at, now);
  }
  const rejected = current.status === "rejected";
  const final_quantity = current.status === "filled" || current.status === "cancelled" ? current.filled_quantity : null;
  const complete = rejected || (final_quantity !== null && plan.total.eq(final_quantity));
  return { kind: "verified", rejected, complete, evidence: order.last_observation_id } as const;
}

function reconcile_cancel(db: DatabaseSync, scope: SubmissionScope, prepared: PreparedAction, args: {
  fact: OrderFact; observations: readonly Observation[]; sent_at: number; now: number; observed_at: number;
}) {
  const { fact, sent_at } = args;
  const row = db.prepare(`SELECT a.id attempt_ref,a.client_order_id,r.id acknowledgement FROM orders o
    JOIN order_attempts a ON a.id=o.attempt_id AND a.binding_id=? AND a.operation_key='place'
    JOIN order_attempts cancel ON cancel.id=? LEFT JOIN context_records r ON r.id=cancel.receipt_record_id
      AND r.source='hyperliquid:replay:submission' AND json_extract(r.content_json,'$.kind')='cancel_report'
      AND json_extract(r.content_json,'$.state')='acknowledged'
    WHERE o.account_id=? AND o.exchange_namespace='perp' AND o.exchange_order_id=? AND o.origin_session_id=?`)
    .get(scope.binding_ref, scope.attempt_ref, scope.account_ref, fact.exchange_order_id, scope.session_ref);
  if (!row || row.client_order_id !== fact.client_order_id) return conflict;
  const original = submission_scope.parse({ ...scope, ...row });
  const prior = get_order(db, original, fact.exchange_order_id);
  if (!prior || fact.price !== prior.price || fact.quantity !== prior.quantity || fact.side !== prior.side) return conflict;
  if (fact.native_status !== "canceled" || fact.exchange_updated_at < sent_at) {
    return reconcile_order_fact(prior, fact) === "conflict" ? conflict : { kind: "unknown" } as const;
  }
  const merged = merge_order_facts(db, original, prepared, { ...args, prior });
  if (merged.kind === "conflict") return merged;
  if (typeof row.acknowledgement !== "string") return { kind: "unknown" } as const;
  return { kind: "verified", rejected: false, complete: true, evidence: row.acknowledgement } as const;
}

export function has_replay_submission_conflict(db: DatabaseSync, scope: SubmissionScope) {
  return db.prepare(`SELECT 1 FROM orders o JOIN context_records r ON r.account_id=o.account_id
    AND r.session_id=o.origin_session_id AND r.kind='receipt' AND r.source='hyperliquid:replay:submission'
    AND json_extract(r.scope_json,'$.attempt_ref')=o.attempt_id AND json_extract(r.content_json,'$.kind')='order_reports'
    WHERE o.attempt_id=? AND o.account_id=? AND o.origin_session_id=? AND o.attribution_source='submission'
    AND (json_extract(r.content_json,'$.reports[0].state.exchange_order_id')<>o.exchange_order_id
      OR (json_extract(r.content_json,'$.reports[0].state.kind')='rejected' AND o.status<>'rejected')) LIMIT 1`)
    .get(scope.attempt_ref, scope.account_ref, scope.session_ref) !== undefined;
}

export function merge_replay_facts(db: DatabaseSync, scope: SubmissionScope, prepared: PreparedAction,
  observations: readonly Observation[], sent_at: number, now: number) {
  const result = reconcile_submission({ prepared, observations, freshness: { now_ms: now, max_age_ms: 30_000 } });
  const histories = observations.filter(entry => entry.source === "rest_order_status");
  const [history] = histories;
  if (result.kind === "cancel") {
    const target = history?.kind === "orders" && history.orders[0];
    if (histories.length !== 1 || !target || target.source !== "rest_order_status" || result.target.state === "unverified") {
      return { kind: "unknown" } as const;
    }
    if (target.details.is_trigger || target.details.reduce_only || target.details.position_tpsl) return conflict;
    return reconcile_cancel(db, scope, prepared, { fact: target.fact, observations, sent_at, now, observed_at: history.observed_at_ms });
  }
  if (histories.length !== 1 || history?.kind !== "orders" || result.parent.state === "unverified") {
    if (!history || history.kind === "unknown_order") record_unassigned_fills(db, observations, sent_at, now);
    return { kind: "unknown" } as const;
  }
  const fact = history.orders[0]?.fact;
  if (!fact || fact.created_at_ms < sent_at || fact.client_order_id !== scope.client_order_id
    || fact.exchange_order_id !== result.parent.exchange_order_id || result.parent.state === "triggered") return conflict;
  const prior = get_order(db, scope, fact.exchange_order_id);
  if (prior === null) return conflict;
  return merge_order_facts(db, scope, prepared, { prior, fact, observations, now, observed_at: history.observed_at_ms });
}

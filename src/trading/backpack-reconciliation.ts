import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { observation, type OrderStatus } from "../adapters/exchanges/backpack/native.js";
import { merge_backpack_observations, placement_request, read_backpack_observations,
  type BackpackOfflineReader } from "../adapters/exchanges/backpack/offline.js";
import { demo_account } from "../contracts/session.js";
import { parse_json_with_unique_keys } from "../contracts/strict-json.js";
import { run_transaction } from "../store/db-connection.js";
import { has_demo_account } from "./bindings.js";

const blocked = { kind: "blocked" } as const;
const source = "backpack:offline:reconciliation";
const attempt_row = z.object({ id: z.uuid(), account_id: demo_account, session_id: z.uuid(), binding_id: z.uuid(),
  generation: z.int().positive(), item_id: z.uuid(), client_order_id: z.string(), request_json: z.string(),
  calculation_record_id: z.uuid(), revision: z.int().positive(), status: z.enum(["running", "response_lost", "succeeded"]),
  job_id: z.uuid(), acknowledgement_json: z.string().nullable(), operation_key: z.enum(["place", "cancel"]) });
const jobs = `FROM order_attempts a JOIN account_bindings b ON (b.id,b.session_id,b.account_id)=(a.binding_id,a.session_id,a.account_id)
  JOIN context_records calc ON calc.id=a.calculation_record_id AND calc.source='backpack:offline' AND calc.kind='calculation'
    AND calc.account_id=a.account_id AND calc.session_id=a.session_id AND json_extract(calc.scope_json,'$.attempt_ref')=a.id
    AND json_extract(calc.scope_json,'$.generation')=b.binding_generation
  JOIN jobs j ON j.attempt_id=a.id AND j.kind='reconcile_order' AND j.dedupe_key='reconcile_order:'||a.id
  LEFT JOIN context_records receipt ON receipt.parent_id=calc.id AND receipt.source='backpack:offline:submission'
    AND receipt.account_id=a.account_id AND receipt.session_id=a.session_id AND receipt.kind='receipt'
  WHERE a.account_id=? AND a.sent_at IS NOT NULL AND a.operation_key IN ('place','cancel')
    AND a.status IN ('running','response_lost','succeeded') AND j.status IN ('queued','succeeded')`;
const previous_observation = z.object({ evidence: z.array(observation), lookups: z.array(z.string()).optional() });
const order_status = { New: "open", PartiallyFilled: "partially_filled", Filled: "filled", Cancelled: "cancelled",
  Expired: "expired", TriggerPending: "unknown", TriggerFailed: "unknown" } satisfies Record<OrderStatus, string>;

type Attempt = z.infer<typeof attempt_row>;
type Observed = Extract<ReturnType<typeof merge_backpack_observations>, { kind: "observed" }>;
type Fill = Observed["order"]["fills"][number];

export function list_pending_backpack_attempts(db: DatabaseSync, account_ref: BackpackOfflineReader["account_ref"]) {
  if (!has_demo_account(db, account_ref)) return [];
  return db.prepare(`SELECT a.id ${jobs} AND j.status='queued' ORDER BY j.created_at,j.rowid`)
    .all(account_ref).map(row => z.uuid().parse(row.id));
}

function get_attempt(db: DatabaseSync, id: string, account_ref: string) {
  if (!has_demo_account(db, account_ref)) return;
  const row = db.prepare(`SELECT a.*,b.binding_generation generation,j.id job_id,
    json_extract(receipt.content_json,'$.order') acknowledgement_json ${jobs} AND a.id=?`).get(account_ref, id);
  if (row) return attempt_row.parse(row);
}

function get_target(db: DatabaseSync, id: string, account_ref: string) {
  const original = get_attempt(db, id, account_ref);
  if (!original) return;
  const cancel = original.operation_key === "cancel" ? original : null;
  let attempt = original;
  let order_id: string | undefined;
  if (cancel) {
    const row = db.prepare(`SELECT o.attempt_id,o.exchange_order_id FROM orders o
      JOIN proposal_items i ON i.id=? AND o.id=json_extract(i.intent_json,'$.order_ref')
      WHERE o.account_id=? AND o.origin_session_id=? AND o.exchange_order_id=json_extract(?,'$.body.orderId')
        AND o.exchange_namespace='backpack:'||json_extract(?,'$.body.symbol')`)
      .get(cancel.item_id, account_ref, cancel.session_id, cancel.request_json, cancel.request_json);
    if (!row || typeof row.attempt_id !== "string" || typeof row.exchange_order_id !== "string") return;
    const placement = get_attempt(db, row.attempt_id, account_ref);
    if (!placement || placement.binding_id !== cancel.binding_id || placement.operation_key !== "place") return;
    attempt = placement;
    order_id = row.exchange_order_id;
  }
  const { body } = placement_request.parse(parse_json_with_unique_keys(attempt.request_json));
  if (String(body.clientId) !== attempt.client_order_id) return;
  return { attempt, body, cancel, order_id };
}

function get_execution_time(fill: Fill) {
  const time = fill.engine_time_us;
  if (time !== null) return z.int().nonnegative().safeParse(Number(BigInt(time) / 1000n)).data;
  const utc = fill.history_timestamp_utc;
  if (!utc) return;
  return z.int().nonnegative().safeParse(Date.parse(/(?:Z|[+-]\d\d:\d\d)$/.test(utc) ? utc : `${utc}Z`)).data;
}

function record_fills(db: DatabaseSync, attempt: Attempt, order_ref: string, namespace: string, fills: Fill[], record: string, now: number) {
  const insert = db.prepare(`INSERT INTO fills (id,account_id,exchange_namespace,exchange_fill_id,order_id,origin_session_id,
    attribution_source,price,quantity,fee,fee_asset,observation_id,executed_at,recorded_at)
    VALUES (?,?,?,?,?,?,'submission',?,?,?,?,?,?,?)`);
  let complete = true;
  for (const fill of fills) {
    const executed_at = get_execution_time(fill);
    if (executed_at === undefined) { complete = false; continue; }
    const previous = db.prepare(`SELECT id,order_id,price,quantity,executed_at,fee,fee_asset,revision FROM fills
      WHERE account_id=? AND exchange_namespace=? AND exchange_fill_id=?`).get(attempt.account_id, namespace, fill.trade_id);
    if (!previous) {
      insert.run(randomUUID(), attempt.account_id, namespace, fill.trade_id, order_ref, attempt.session_id,
        fill.price, fill.quantity, fill.fee, fill.fee_symbol, record, executed_at, now);
      continue;
    }
    if (previous.order_id !== order_ref || previous.quantity !== fill.quantity || previous.price !== fill.price
      || previous.executed_at !== executed_at || (previous.fee !== null && previous.fee !== fill.fee)
      || (previous.fee_asset !== null && previous.fee_asset !== fill.fee_symbol)) {
      complete = false;
      continue;
    }
    if (previous.fee !== fill.fee || previous.fee_asset !== fill.fee_symbol) {
      const changes = db.prepare(`UPDATE fills SET fee=?,fee_asset=?,observation_id=?,revision=revision+1 WHERE id=? AND revision=?`)
        .run(fill.fee, fill.fee_symbol, record, z.uuid().parse(previous.id), z.int().parse(previous.revision));
      if (changes.changes !== 1) throw new Error("Backpack fill revision changed");
    }
  }
  return complete;
}

function record_order(db: DatabaseSync, attempt: Attempt, namespace: string, observed: Observed, record: string, now: number) {
  const { order } = observed;
  const status = order.status === null ? "unknown" : order_status[order.status];
  const prior = db.prepare(`SELECT id,revision,attempt_id FROM orders WHERE account_id=? AND exchange_namespace=? AND exchange_order_id=?`)
    .get(attempt.account_id, namespace, order.order_id);
  const id = prior ? z.uuid().parse(prior.id) : randomUUID();
  if (prior) {
    const changed = db.prepare(`UPDATE orders SET status=?,quantity=?,filled_quantity=?,last_observation_id=?,recorded_at=?,revision=revision+1
      WHERE id=? AND revision=? AND attempt_id=?`).run(status, order.quantity, order.executed_quantity, record, now,
        id, z.int().parse(prior.revision), attempt.id);
    if (changed.changes !== 1) throw new Error("Backpack order identity or revision changed");
  } else {
    db.prepare(`INSERT INTO orders (id,account_id,exchange_namespace,exchange_order_id,attempt_id,origin_session_id,
      attribution_source,status,quantity,filled_quantity,last_observation_id,schema_version,recorded_at)
      VALUES (?,?,?,?,?,?,'submission',?,?,?,?,1,?)`).run(id, attempt.account_id, namespace, order.order_id, attempt.id,
        attempt.session_id, status, order.quantity, order.executed_quantity, record, now);
  }
  const complete = record_fills(db, attempt, id, `${namespace}:${order.order_id}`, order.fills, record, now);
  return complete && observed.protection?.requires_monitoring === false
    && !order.has_unidentified_fill && ["filled", "cancelled", "expired"].includes(status)
    && order.executed_quantity !== null && order.executed_quantity === (order.unique_fill_quantity ?? "0");
}

function record_observation(db: DatabaseSync, attempt: Attempt, content: string, now: number) {
  const record = randomUUID();
  const scope = { attempt_ref: attempt.id, client_order_id: attempt.client_order_id, binding_ref: attempt.binding_id,
    generation: attempt.generation, item_ref: attempt.item_id };
  db.prepare(`INSERT INTO context_records (id,kind,session_id,account_id,parent_id,scope_json,source,revision,content_json,
    schema_version,observed_at,created_at) VALUES (?,'observation',?,?,?,?,?,1,?,1,?,?)`)
    .run(record, attempt.session_id, attempt.account_id, attempt.calculation_record_id, JSON.stringify(scope), source, content, now, now);
  return record;
}

function record_outcome(db: DatabaseSync, attempt: Attempt, record: string, outcome: "unknown" | "monitor" | "complete", now: number) {
  const observed = outcome !== "unknown";
  if (attempt.status !== "succeeded") {
    const changed = db.prepare(`UPDATE order_attempts SET status=?,reconciliation_outcome=?,receipt_record_id=?,finished_at=?,
      revision=revision+1 WHERE id=? AND revision=?`).run(observed ? "succeeded" : "response_lost", observed ? "succeeded" : "unknown",
        record, observed ? now : null, attempt.id, attempt.revision);
    if (changed.changes !== 1) throw new Error("Backpack attempt revision changed");
  }
  const complete = outcome === "complete";
  db.prepare(`UPDATE jobs SET status=?,finished_at=?,error_json=? WHERE id=?`)
    .run(complete ? "succeeded" : "queued", complete ? now : null, observed ? null : '{"reason":"evidence_unknown"}', attempt.job_id);
}

function collect_unassigned_observations(db: DatabaseSync, account: string, target: z.output<typeof placement_request>["body"],
  incoming: ReturnType<typeof read_backpack_observations>["facts"]) {
  const insert = db.prepare(`INSERT INTO context_records (id,kind,account_id,scope_json,source,revision,content_json,
    schema_version,observed_at,created_at) SELECT ?,'observation',?,?,'backpack:offline:unassigned',1,?,1,?,?
    WHERE NOT EXISTS (SELECT 1 FROM context_records WHERE source='backpack:offline:unassigned' AND account_id=?
      AND session_id IS NULL AND scope_json->>'$.symbol'=? AND scope_json->>'$.order_id'=? AND content_json=?)`);
  const now = Date.now();
  for (const row of incoming) {
    if (row.account_ref !== account || row.symbol !== target.symbol) continue;
    const linked = row.kind === "order" && row.related_order_id !== null;
    const unmatched_update = row.client_id !== target.clientId && (row.kind === "fill" || row.source.kind === "ws");
    if (row.client_id !== null && !linked && !unmatched_update) continue;
    const json = JSON.stringify(observation.parse(row));
    const scope = JSON.stringify({ symbol: row.symbol, order_id: row.order_id });
    insert.run(randomUUID(), account, scope, json, now, now, account, row.symbol, row.order_id, json);
  }
  return db.prepare(`SELECT content_json FROM context_records WHERE source='backpack:offline:unassigned'
    AND account_id=? AND session_id IS NULL AND scope_json->>'$.symbol'=? ORDER BY rowid`)
    .all(account, target.symbol).map(row => observation.parse(parse_json_with_unique_keys(z.string().parse(row.content_json))));
}

function apply_observations(db: DatabaseSync, target: NonNullable<ReturnType<typeof get_target>>,
  batch?: ReturnType<typeof read_backpack_observations>) {
  const { attempt, body } = target;
  const prior = db.prepare(`SELECT content_json FROM context_records WHERE parent_id=? AND kind='observation' AND source=?
    AND account_id=? AND session_id=? ORDER BY rowid DESC LIMIT 1`)
    .get(attempt.calculation_record_id, source, attempt.account_id, attempt.session_id);
  const previous = prior && previous_observation.parse(parse_json_with_unique_keys(z.string().parse(prior.content_json)));
  const acknowledgement = attempt.acknowledgement_json === null ? null
    : observation.parse(parse_json_with_unique_keys(attempt.acknowledgement_json));
  const incoming = batch?.facts ?? [];
  const unassigned = collect_unassigned_observations(db, attempt.account_id, body, incoming);
  const merged = merge_backpack_observations({ account_ref: attempt.account_id, target: body, previous: previous?.evidence ?? [],
    incoming, unassigned, receipt: acknowledgement });
  const namespace = `backpack:${body.symbol}`;
  const conflict = merged.kind === "observed" && db.prepare(`SELECT 1 FROM orders WHERE account_id=?
    AND exchange_namespace=? AND exchange_order_id=? AND attempt_id IS NOT ?`)
    .get(attempt.account_id, namespace, merged.order.order_id, attempt.id);
  const result = merged.kind === "unknown" || conflict
    ? { kind: "unknown", evidence: merged.evidence, lookups: batch?.lookups ?? previous?.lookups ?? [] } as const : merged;
  const content = JSON.stringify(result);
  const now = Date.now();
  if (content !== prior?.content_json) {
    const record = record_observation(db, attempt, content, now);
    const complete = result.kind === "observed" && record_order(db, attempt, namespace, result, record, now);
    record_outcome(db, attempt, record, result.kind === "unknown" ? "unknown" : complete ? "complete" : "monitor", now);
  }
  const { cancel, order_id } = target;
  if (!cancel) return result;
  const matched = result.kind === "observed" && result.order.status === "Cancelled" && result.order.order_id === order_id;
  const receipt = { kind: matched ? "cancelled" : "unknown", placement_ref: attempt.id, order_id } as const;
  const json = JSON.stringify(receipt);
  if (!db.prepare(`SELECT 1 FROM context_records WHERE parent_id=? AND source=? AND content_json=?`)
    .get(cancel.calculation_record_id, source, json)) {
    const record = record_observation(db, cancel, json, now);
    record_outcome(db, cancel, record, matched ? "complete" : "unknown", now);
  }
  return receipt;
}

// Run inside the receipt write transaction so the queued work and receipt commit together.
export function reconcile_late_backpack_placement_receipt(db: DatabaseSync, attempt_ref: string,
  account_ref: BackpackOfflineReader["account_ref"]) {
  const target = get_target(db, attempt_ref, account_ref);
  if (target?.attempt.status === "succeeded" && !target.cancel) apply_observations(db, target);
}

export function reconcile_backpack_offline(db: DatabaseSync, attempt_ref: string, reader: BackpackOfflineReader) {
  if (reader.network !== "synthetic" || typeof reader.query !== "function" || "send" in reader) return blocked;
  const { account_ref } = reader;
  const target = get_target(db, attempt_ref, account_ref);
  if (!target) return blocked;
  const batch = read_backpack_observations(reader, target.body, target.order_id);
  return run_transaction(db, "write", 1, undefined, () => {
    const current = get_target(db, attempt_ref, account_ref);
    if (!current || current.attempt.request_json !== target.attempt.request_json) return blocked;
    return apply_observations(db, current, batch);
  });
}

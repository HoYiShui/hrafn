import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { SimulatorHttpError, type create_simulator_reader } from "../adapters/exchanges/simulator/client.js";
import {
  event_batch, fill_event, found_history, has_event_order_ref, history, published_order_snapshot, submission,
  type EventBatch, type History, type SimOrderRef, type SubmissionResult,
} from "../adapters/exchanges/simulator/protocol.js";
import { Finance } from "../adapters/exchanges/wire.js";
import { demo_account } from "../contracts/session.js";
import type { DatabaseClient } from "../store/db-client.js";
import { define_operation } from "../store/db-operation.js";
import { retry_database_while_busy } from "../store/db.js";
import { has_demo_account } from "./bindings.js";

const namespace = "simulator";
const lease_ms = 15_000;
const follow_up_ms = 1_000;
const maximum_backoff_ms = 60_000;
const instant = z.int().min(0).max(Number.MAX_SAFE_INTEGER - maximum_backoff_ms);
const owner_args = z.strictObject({ owner: z.string().min(1), now: instant });
const claim_args = owner_args.extend({ attempt_ref: z.uuid(), generation: z.int().positive() });
const apply_args = z.union([
  claim_args.extend({ history, events: event_batch.optional() }),
  claim_args.extend({ reason: z.literal("read_authorization_unavailable") }),
]);
const attempt_row = z.object({
  attempt_ref: z.uuid(), account_id: demo_account, session_id: z.string(), binding_id: z.string(),
  binding_generation: z.int().positive(), client_order_id: z.string(), request_json: z.string(),
  route_json: z.string(), scope_id: z.string(), revision: z.int().positive(),
  receipt_record_id: z.string().nullable(), status: z.enum(["running", "response_lost", "succeeded"]),
});
const job_row = attempt_row.extend({ job_id: z.string(), attempts: z.int(), max_attempts: z.int(), generation: z.int() });
const order_row = z.object({
  id: z.string(), revision: z.int().positive(), exchange_order_id: z.string(),
  attempt_id: z.string().nullable(), origin_session_id: z.string().nullable(), source: z.string(), content_json: z.string(),
});
const fill_row = z.object({
  order_id: z.string().nullable(), origin_session_id: z.string().nullable(), price: z.string(), quantity: z.string(), executed_at: z.int(),
});

type Attempt = z.infer<typeof attempt_row>;
type Job = z.infer<typeof job_row>;
type NativeOrder = z.infer<typeof order_row>;
type Found = z.infer<typeof found_history>;
type Snapshot = Found | z.infer<typeof published_order_snapshot>;
type Fill = Found["fills"][number];
type FillEvent = z.infer<typeof fill_event>;
type ReviewReason = "history_unknown" | "order_identity_conflict" | "fill_identity_conflict" | "order_snapshot_conflict"
  | "fill_history_incomplete" | "read_authorization_unavailable";

const attempts = `SELECT a.id attempt_ref,a.account_id,a.session_id,a.binding_id,b.binding_generation,
  a.client_order_id,a.request_json,a.status,a.revision,a.receipt_record_id,s.route_json,c.id scope_id`;
const attempt_source = `FROM order_attempts a
  JOIN account_bindings b ON (b.id,b.account_id,b.session_id)=(a.binding_id,a.account_id,a.session_id)
  JOIN accounts ac ON ac.id=a.account_id AND ac.exchange='backpack' AND ac.network='synthetic' AND ac.external_account_id=ac.id
  JOIN trading_sessions s ON s.id=a.session_id JOIN conversation_scopes c ON c.session_id=s.id`;
const reconcilable_attempt = `a.status IN ('running','response_lost','succeeded') AND a.account_id IN ('demo-open','demo-empty')
  AND a.operation_key='place' AND a.sent_at IS NOT NULL AND a.client_order_id='synthetic-'||a.id`;
const jobs = `${attempts},j.id job_id,j.attempts,j.max_attempts,j.claim_generation generation ${attempt_source}
  JOIN jobs j ON j.attempt_id=a.id AND j.scope_id=c.id AND (j.item_id IS NULL OR j.item_id=a.item_id)
  WHERE ${reconcilable_attempt} AND j.kind='reconcile_order' AND j.dedupe_key='reconcile_order:'||a.id`;

function record_feedback(db: DatabaseSync, attempt: Attempt, kind: "receipt" | "observation", source: string,
  content: object, now: number, observed_at = now): string {
  const id = randomUUID();
  const scope = { attempt_ref: attempt.attempt_ref, client_order_id: attempt.client_order_id,
    binding_ref: attempt.binding_id, binding_generation: attempt.binding_generation };
  db.prepare(`INSERT INTO context_records (id,kind,session_id,account_id,scope_json,source,revision,
    content_json,schema_version,observed_at,created_at) VALUES (?,?,?,?,?,?,1,?,1,?,?)`)
    .run(id, kind, attempt.session_id, attempt.account_id, JSON.stringify(scope), source, JSON.stringify(content), observed_at, now);
  return id;
}

function enqueue_notice(db: DatabaseSync, attempt: Attempt, key: string, text: string, now: number): void {
  const target = z.object({ channel: z.enum(["http", "telegram"]) }).safeParse(JSON.parse(attempt.route_json));
  if (!target.success) return;
  const http = target.data.channel === "http";
  db.prepare(`INSERT INTO outbox_messages (id,scope_id,dedupe_key,target_snapshot_json,content_json,schema_version,
    status,next_attempt_at,created_at,finished_at,delivery_result_json) VALUES (?,?,?,?,?,1,?,?,?,?,?)
    ON CONFLICT(dedupe_key) DO NOTHING`).run(randomUUID(), attempt.scope_id, `reconcile_order:${attempt.attempt_ref}:${key}`,
    attempt.route_json, JSON.stringify({ text: `模拟订单 ${attempt.client_order_id}（${attempt.account_id}）。${text}` }),
    http ? "sent" : "queued", now, now, http ? now : null, http ? '{"kind":"api_available"}' : null);
}

function request_manual_review(db: DatabaseSync, attempt: Attempt, reason: ReviewReason, now: number, evidence?: object): void {
  const current = db.prepare(`SELECT revision FROM order_attempts WHERE id=? AND manual_review_requested_at IS NULL`)
    .get(attempt.attempt_ref);
  if (!current) return;
  const updated = db.prepare(`UPDATE order_attempts SET manual_review_requested_at=?,revision=revision+1
    WHERE id=? AND revision=?`).run(now, attempt.attempt_ref, z.int().parse(current.revision));
  if (updated.changes !== 1) throw new Error("Order attempt changed during reconciliation");
  record_feedback(db, attempt, "observation", "simulator:manual_review", { reason, evidence }, now);
  enqueue_notice(db, attempt, "manual_review", `核对证据不足，需要人工复核（${reason}）。`, now);
}

function mark_submission_unknown(db: DatabaseSync, attempt: Attempt, receipt_id: string | null = null): void {
  if (attempt.status === "succeeded" ||
      (attempt.status === "response_lost" && (attempt.receipt_record_id !== null || receipt_id === null))) return;
  const updated = db.prepare(`UPDATE order_attempts SET status='response_lost',reconciliation_outcome='unknown',
    receipt_record_id=COALESCE(receipt_record_id,?),revision=revision+1 WHERE id=? AND revision=?`)
    .run(receipt_id, attempt.attempt_ref, attempt.revision);
  if (updated.changes !== 1) throw new Error("Order attempt changed during reconciliation");
}

function mark_submission_accepted(db: DatabaseSync, attempt: Attempt, receipt_id: string, now: number): void {
  if (attempt.status === "succeeded") return;
  const updated = db.prepare(`UPDATE order_attempts SET status='succeeded',reconciliation_outcome='succeeded',
    receipt_record_id=?,finished_at=max(created_at,?),revision=revision+1 WHERE id=? AND revision=?`)
    .run(receipt_id, now, attempt.attempt_ref, attempt.revision);
  if (updated.changes !== 1) throw new Error("Order attempt changed during reconciliation");
}

const select_order = `SELECT o.id,o.revision,o.exchange_order_id,o.attempt_id,o.origin_session_id,r.source,r.content_json
  FROM orders o JOIN context_records r ON r.id=o.last_observation_id`;

function get_native_order(db: DatabaseSync, attempt: Attempt, exchange_order_id: string) {
  const owned = db.prepare(`${select_order} WHERE o.attempt_id=? AND o.exchange_namespace=? ORDER BY o.id LIMIT 2`)
    .all(attempt.attempt_ref, namespace).map(row => order_row.parse(row));
  const row = db.prepare(`${select_order} WHERE o.account_id=? AND o.exchange_namespace=? AND o.exchange_order_id=?`)
    .get(attempt.account_id, namespace, exchange_order_id);
  const native = row && order_row.parse(row);
  if (owned.length > 1 || (owned[0] && owned[0].exchange_order_id !== exchange_order_id)
      || (native && (native.attempt_id !== attempt.attempt_ref || native.origin_session_id !== attempt.session_id))) {
    return { kind: "conflict" } as const;
  }
  return { kind: "order", value: native ?? null } as const;
}

function record_native_order(db: DatabaseSync, attempt: Attempt, order: NativeOrder | null, exchange_order_id: string,
  record_id: string, now: number, snapshot?: Found["order"]): string {
  if (order) {
    if (snapshot) {
      const updated = db.prepare(`UPDATE orders SET status=?,quantity=?,filled_quantity=?,last_observation_id=?,recorded_at=?,revision=revision+1
        WHERE id=? AND revision=?`).run(snapshot.status, snapshot.quantity, snapshot.cumulative_filled, record_id, now, order.id, order.revision);
      if (updated.changes !== 1) throw new Error("Order changed during reconciliation");
    }
    return order.id;
  }
  const id = randomUUID();
  db.prepare(`INSERT INTO orders (id,account_id,exchange_namespace,exchange_order_id,attempt_id,origin_session_id,
    attribution_source,status,quantity,filled_quantity,last_observation_id,schema_version,recorded_at)
    VALUES (?,?,?,?,?,?,'submission',?,?,?,?,1,?)`).run(id, attempt.account_id, namespace, exchange_order_id,
    attempt.attempt_ref, attempt.session_id, snapshot?.status ?? "unknown", snapshot?.quantity ?? null,
    snapshot?.cumulative_filled ?? null, record_id, now);
  return id;
}

function record_submission_receipt(db: DatabaseSync, attempt: Attempt, result: SubmissionResult, now: number): string {
  const saved = db.prepare(`SELECT id FROM context_records WHERE session_id=? AND account_id=? AND kind='receipt'
    AND source='simulator:submission' AND json_extract(scope_json,'$.attempt_ref')=?
    AND json_extract(content_json,'$.kind')=?`).get(attempt.session_id, attempt.account_id, attempt.attempt_ref, result.kind);
  return saved ? z.string().parse(saved.id) : record_feedback(db, attempt, "receipt", "simulator:submission", result, now);
}

function record_submission_rejection(db: DatabaseSync, attempt: Attempt,
  result: Extract<SubmissionResult, { kind: "rejected" }>, now: number): void {
  if (attempt.status === "succeeded") return;
  const request = submission.safeParse(JSON.parse(attempt.request_json));
  if (!request.success || !request.data.trade || request.data.account_id !== `sim-${attempt.account_id}`
    || request.data.client_order_id !== attempt.client_order_id) {
    mark_submission_unknown(db, attempt);
    return;
  }
  const receipt_id = record_submission_receipt(db, attempt, result, now);
  const updated = db.prepare(`UPDATE order_attempts SET status='failed',reconciliation_outcome='failed',
    receipt_record_id=?,finished_at=max(created_at,?),revision=revision+1 WHERE id=? AND revision=?`)
    .run(receipt_id, now, attempt.attempt_ref, attempt.revision);
  if (updated.changes !== 1) throw new Error("Order attempt changed during reconciliation");
  db.prepare(`UPDATE proposal_items SET status='failed',execution_json=json_object('attempt_ref',?,'reason',?)
    WHERE id=(SELECT item_id FROM order_attempts WHERE id=?) AND status='executing'`)
    .run(attempt.attempt_ref, result.reason, attempt.attempt_ref);
  db.prepare(`UPDATE jobs SET status='succeeded',lease_owner=NULL,lease_expires_at=NULL,finished_at=max(created_at,?),error_json=NULL
    WHERE attempt_id=? AND kind='reconcile_order' AND scope_id=? AND dedupe_key=? AND status IN ('queued','running')`)
    .run(now, attempt.attempt_ref, attempt.scope_id, `reconcile_order:${attempt.attempt_ref}`);
  enqueue_notice(db, attempt, "rejected", "交易所拒绝，账户可用保证金或可减数量不足。", now);
}

// The sender invokes this inside its own write transaction, after entering the sending lifecycle.
export function record_submission_result(db: DatabaseSync, attempt_ref: string, result: SubmissionResult, now: number): void {
  const row = db.prepare(`${attempts} ${attempt_source} WHERE a.id=? AND a.sent_at<=? AND ${reconcilable_attempt}`).get(attempt_ref, now);
  if (!row) return;
  const attempt = attempt_row.parse(row);
  if (result.kind === "rejected") return record_submission_rejection(db, attempt, result, now);
  if (result.kind !== "accepted") {
    const receipt_id = record_submission_receipt(db, attempt, result, now);
    mark_submission_unknown(db, attempt, receipt_id);
    return;
  }
  const native_id = String(z.int().positive().parse(result.order_id));
  const native = get_native_order(db, attempt, native_id);
  if (native.kind === "conflict") {
    request_manual_review(db, attempt, "order_identity_conflict", now, result);
    return;
  }
  const receipt_id = record_submission_receipt(db, attempt, result, now);
  if (attempt.status === "succeeded") return;
  record_native_order(db, attempt, native.value, native_id, receipt_id, now);
  mark_submission_accepted(db, attempt, receipt_id, now);
  enqueue_notice(db, attempt, "accepted", `交易所已受理，原生订单 ${native_id}。成交与余量待核对。`, now);
}

function finish_reconciliation_claim(db: DatabaseSync, job: Job, now: number,
  next: { kind: "complete" } | { kind: "poll" } | { kind: "retry"; reason: ReviewReason }): void {
  if (next.kind === "complete") {
    db.prepare(`UPDATE jobs SET status='succeeded',lease_owner=NULL,lease_expires_at=NULL,finished_at=?,error_json=NULL
      WHERE id=?`).run(now, job.job_id);
    return;
  }
  const retry = next.kind === "retry";
  const delay = retry ? Math.min(maximum_backoff_ms, 250 * 2 ** Math.min(job.attempts, 8)) : follow_up_ms;
  db.prepare(`UPDATE jobs SET status='queued',lease_owner=NULL,lease_expires_at=NULL,available_at=?,attempts=?,error_json=?
    WHERE id=?`).run(now + delay, retry ? job.attempts + 1 : 0, retry ? JSON.stringify({ reason: next.reason }) : null, job.job_id);
}

function defer_reconciliation(db: DatabaseSync, job: Job, now: number, reason: ReviewReason, evidence?: object): void {
  if (reason !== "fill_history_incomplete") mark_submission_unknown(db, job);
  if (job.attempts + 1 >= job.max_attempts || (reason !== "history_unknown" && reason !== "fill_history_incomplete")) {
    request_manual_review(db, job, reason, now, evidence);
  }
  finish_reconciliation_claim(db, job, now, { kind: "retry", reason });
}

function claim_reconciliation(db: DatabaseSync, { owner, now }: z.infer<typeof owner_args>) {
  const row = db.prepare(`${jobs} AND j.created_at<=? AND
    ((j.status='queued' AND j.available_at<=?) OR (j.status='running' AND j.lease_expires_at<=?))
    ORDER BY j.available_at,j.created_at,j.id LIMIT 1`).get(now, now, now);
  if (!row) return null;
  const job = job_row.parse(row);
  const generation = job.generation + 1;
  db.prepare(`UPDATE jobs SET status='running',claim_generation=?,lease_owner=?,lease_expires_at=?
    WHERE id=?`).run(generation, owner, now + lease_ms, job.job_id);
  if (!has_demo_account(db, job.account_id)) {
    defer_reconciliation(db, job, now, "read_authorization_unavailable");
    return null;
  }
  return { attempt_ref: job.attempt_ref, account_id: job.account_id, client_order_id: job.client_order_id, generation };
}

function is_same_fill(previous: Pick<Fill, "quantity" | "price"> & { executed_at_ms: number }, fill: Fill): boolean {
  return previous.executed_at_ms === fill.executed_at_ms && new Finance(previous.quantity).eq(fill.quantity)
    && new Finance(previous.price).eq(fill.price);
}

function get_fill_merge(db: DatabaseSync, attempt: Attempt, native: NativeOrder | null, candidates: Fill[]) {
  const unique = new Map<string, Fill>();
  const find_fill = db.prepare(`SELECT order_id,origin_session_id,price,quantity,executed_at FROM fills
    WHERE account_id=? AND exchange_namespace=? AND exchange_fill_id=?`);
  let total = new Finance(0);
  const additions: Fill[] = [];
  for (const fill of candidates) {
    const duplicate = unique.get(fill.fill_id);
    if (duplicate) {
      if (!is_same_fill(duplicate, fill)) return { kind: "conflict", reason: "fill_identity_conflict" } as const;
      continue;
    }
    unique.set(fill.fill_id, fill);
    const row = find_fill.get(attempt.account_id, namespace, fill.fill_id);
    if (!row) {
      additions.push(fill);
      total = total.plus(fill.quantity);
      continue;
    }
    const prior = fill_row.parse(row);
    if (!native || prior.order_id !== native.id || prior.origin_session_id !== attempt.session_id
        || !is_same_fill({ ...prior, executed_at_ms: prior.executed_at }, fill)) {
      return { kind: "conflict", reason: "fill_identity_conflict" } as const;
    }
  }
  if (native) {
    for (const { quantity } of db.prepare(`SELECT quantity FROM fills
      WHERE order_id=? AND account_id=? AND exchange_namespace=?`).all(native.id, attempt.account_id, namespace)) {
      total = total.plus(z.string().parse(quantity));
    }
  }
  return { kind: "merge", additions, total } as const;
}

function get_previous_snapshot(order: NativeOrder | null): Snapshot | null {
  if (order?.source === "simulator:history") return found_history.parse(JSON.parse(order.content_json));
  if (order?.source === "simulator:order_event") return published_order_snapshot.parse(JSON.parse(order.content_json));
  return null;
}

function is_terminal_order(status: Found["order"]["status"]): boolean {
  return status !== "open" && status !== "partially_filled";
}

function can_advance_order(previous: Found["order"], next: Found["order"]): boolean {
  const cumulative = new Finance(next.cumulative_filled).cmp(previous.cumulative_filled);
  return cumulative >= 0
    && (!is_terminal_order(previous.status) || (next.status === previous.status && cumulative === 0))
    && (previous.protection !== "failed" || next.protection === "failed");
}

function is_valid_snapshot(request: z.infer<typeof submission>, snapshot: Snapshot): boolean {
  const { order, observed_at_ms } = snapshot;
  const cumulative = new Finance(order.cumulative_filled);
  const remaining = new Finance(order.remaining_quantity);
  const quantity = new Finance(order.quantity);
  const terminal = is_terminal_order(order.status);
  const visible_at_ms = "visible_at_ms" in snapshot ? snapshot.visible_at_ms : observed_at_ms;
  return order.client_order_id === request.client_order_id && order.account_id === request.account_id
    && quantity.eq(request.quantity) && order.accepted_at_ms <= visible_at_ms && visible_at_ms <= observed_at_ms
    && cumulative.lte(quantity) && remaining.lte(quantity)
    && (terminal ? remaining.isZero() : cumulative.plus(remaining).eq(quantity))
    && (order.status !== "filled" || quantity.eq(cumulative)) && (order.status !== "cancelled" || cumulative.lt(quantity))
    && (order.status !== "open" || cumulative.isZero())
    && (order.status !== "partially_filled" || (!cumulative.isZero() && !remaining.isZero()));
}

function get_snapshot_merge(prior: Snapshot | null, next: Snapshot): "advance" | "keep" | "conflict" {
  if (!prior) return "advance";
  const previous = prior.order;
  const { order } = next;
  if (previous.accepted_at_ms !== order.accepted_at_ms) return "conflict";
  const same = new Finance(order.cumulative_filled).eq(previous.cumulative_filled)
    && new Finance(order.remaining_quantity).eq(previous.remaining_quantity)
    && order.status === previous.status && order.protection === previous.protection;
  if (same) return "keep";
  if ("revision" in next && "revision" in prior) {
    if (next.revision > prior.revision && can_advance_order(previous, order)) return "advance";
    if (next.revision < prior.revision && can_advance_order(order, previous)) return "keep";
  } else {
    // Delivery time orders history reads. An event replay can include any older revision.
    const ordered = "visible_at_ms" in next && "visible_at_ms" in prior;
    if ((!ordered || next.observed_at_ms >= prior.observed_at_ms) && can_advance_order(previous, order)) return "advance";
    if ((!ordered || next.observed_at_ms <= prior.observed_at_ms) && can_advance_order(order, previous)) return "keep";
  }
  return "conflict";
}

function get_event_snapshot(request: z.infer<typeof submission>, batch: EventBatch | undefined) {
  let latest: z.infer<typeof published_order_snapshot> | null = null;
  if (!batch) return { kind: "snapshot", latest } as const;
  const snapshots = batch.events.filter(event => event.kind === "order_snapshot").sort((a, b) => a.revision - b.revision);
  for (const { revision, order } of snapshots) {
    const next = { kind: "found", revision, order, observed_at_ms: batch.observed_at_ms } satisfies Snapshot;
    if (!is_valid_snapshot(request, next) || get_snapshot_merge(latest, next) === "conflict") {
      return { kind: "conflict" } as const;
    }
    latest = next;
  }
  return { kind: "snapshot", latest } as const;
}

function list_buffered_fills(db: DatabaseSync, attempt: Attempt, order_id: number): FillEvent[] {
  return db.prepare(`SELECT content_json FROM context_records WHERE kind='observation' AND source='simulator:fill_event'
    AND session_id=? AND account_id=? AND json_extract(scope_json,'$.attempt_ref')=? AND json_extract(content_json,'$.order_id')=?`)
    .all(attempt.session_id, attempt.account_id, attempt.attempt_ref, order_id)
    .map(row => fill_event.parse(JSON.parse(z.string().parse(row.content_json))));
}

function has_valid_fills(fills: Fill[], observed_at_ms: number, accepted_at_ms = 0): boolean {
  return fills.every(fill => fill.fill_id && fill.executed_at_ms >= accepted_at_ms && fill.executed_at_ms <= observed_at_ms);
}

function apply_reconciliation(db: DatabaseSync, args: z.infer<typeof apply_args>): null {
  const { owner, now, attempt_ref, generation } = args;
  const row = db.prepare(`${jobs} AND a.id=? AND j.created_at<=? AND j.status='running' AND j.lease_owner=?
    AND j.claim_generation=? AND j.lease_expires_at>? AND j.lease_expires_at<=?`).get(attempt_ref, now, owner, generation, now, now + lease_ms);
  if (!row) return null;
  const job = job_row.parse(row);
  if ("reason" in args || !has_demo_account(db, job.account_id)) {
    defer_reconciliation(db, job, now, "read_authorization_unavailable");
  } else {
    merge_order_feedback(db, job, now, args.history, args.events);
  }
  return null;
}

function merge_order_feedback(db: DatabaseSync, job: Job, now: number, feedback: History, batch?: EventBatch): void {
  const from_history = feedback.kind === "found" ? feedback : null;
  const first_event = batch?.events[0];
  const native_id = from_history?.order.order_id ?? first_event?.order_id;
  if (native_id === undefined) return defer_reconciliation(db, job, now, "history_unknown", feedback);
  const ref = { account_id: `sim-${job.account_id}`, client_order_id: job.client_order_id };
  const request = submission.safeParse(JSON.parse(job.request_json));
  if (!request.success || request.data.account_id !== ref.account_id || request.data.client_order_id !== ref.client_order_id
      || (from_history && (from_history.order.account_id !== ref.account_id || from_history.order.client_order_id !== ref.client_order_id))
      || (first_event && first_event.order_id !== native_id) || (batch && !has_event_order_ref(ref, batch.events))) {
    return defer_reconciliation(db, job, now, "order_identity_conflict");
  }
  const native = get_native_order(db, job, String(native_id));
  if (native.kind === "conflict") return defer_reconciliation(db, job, now, "order_identity_conflict");
  const evidence = first_event ? { history: feedback, events: batch } : feedback;
  const prior = get_previous_snapshot(native.value);
  const published = get_event_snapshot(request.data, batch);
  if (published.kind === "conflict" || (from_history && !is_valid_snapshot(request.data, from_history))) {
    return defer_reconciliation(db, job, now, "order_snapshot_conflict", evidence);
  }

  let snapshot = prior;
  for (const candidate of [from_history, published.latest]) {
    if (!candidate) continue;
    const merge = get_snapshot_merge(snapshot, candidate);
    if (merge === "conflict") return defer_reconciliation(db, job, now, "order_snapshot_conflict", evidence);
    if (merge === "advance") snapshot = candidate;
  }

  const history_fills = from_history?.fills ?? [];
  const history_by_id = new Map(history_fills.map(fill => [fill.fill_id, fill]));
  const observed_fills = batch?.events.filter(event => event.kind === "fill") ?? [];
  const buffered_fills = list_buffered_fills(db, job, native_id);
  const event_fills = [...buffered_fills, ...observed_fills].map(event => event.fill);
  const observed_at_ms = Math.max(feedback.observed_at_ms, batch?.observed_at_ms ?? 0);
  const accepted_at_ms = snapshot?.order.accepted_at_ms;
  if (!has_valid_fills(history_fills, feedback.observed_at_ms, accepted_at_ms)
      || (batch && !has_valid_fills(observed_fills.map(event => event.fill), batch.observed_at_ms, accepted_at_ms))
      || event_fills.some(fill => accepted_at_ms !== undefined && fill.executed_at_ms < accepted_at_ms)) {
    return defer_reconciliation(db, job, now, "order_snapshot_conflict", evidence);
  }
  let fills = get_fill_merge(db, job, native.value, [...history_fills, ...event_fills]);
  if (fills.kind === "conflict") return defer_reconciliation(db, job, now, fills.reason, evidence);
  const history_total = [...history_by_id.values()].reduce((total, fill) => total.plus(fill.quantity), new Finance(0));
  if ((from_history && history_total.gt(from_history.order.cumulative_filled)) || fills.total.gt(request.data.quantity)) {
    return defer_reconciliation(db, job, now, "order_snapshot_conflict", evidence);
  }

  const waiting_for_snapshot = !snapshot || fills.total.gt(snapshot.order.cumulative_filled);
  if (waiting_for_snapshot) {
    if (snapshot && is_terminal_order(snapshot.order.status)) {
      return defer_reconciliation(db, job, now, "order_snapshot_conflict", evidence);
    }
    const confirmed = get_fill_merge(db, job, native.value, history_fills);
    if (confirmed.kind === "conflict") return defer_reconciliation(db, job, now, confirmed.reason, evidence);
    if (snapshot && confirmed.total.gt(snapshot.order.cumulative_filled)) {
      return defer_reconciliation(db, job, now, "order_snapshot_conflict", evidence);
    }
    // A fill can lead the order snapshot across polls and restarts. Keep the evidence until it can be attributed.
    const unconfirmed = new Set(fills.additions.map(fill => fill.fill_id));
    for (const { fill } of buffered_fills) unconfirmed.delete(fill.fill_id);
    for (const fill of confirmed.additions) unconfirmed.delete(fill.fill_id);
    for (const event of observed_fills) {
      if (unconfirmed.delete(event.fill.fill_id)) record_feedback(db, job, "observation", "simulator:fill_event", event, now, observed_at_ms);
    }
    fills = confirmed;
  }
  if (!snapshot) return defer_reconciliation(db, job, now, "history_unknown", feedback);

  const advanced = snapshot !== prior;
  const state = snapshot.order;
  const snapshot_id = advanced ? record_feedback(db, job, "observation",
    "revision" in snapshot ? "simulator:order_event" : "simulator:history", snapshot, now, snapshot.observed_at_ms) : null;
  const order_id = snapshot_id === null ? native.value?.id : record_native_order(db, job, native.value, String(native_id), snapshot_id, now, state);
  if (order_id === undefined) throw new Error("Reconciled snapshot has no order");
  if (snapshot_id !== null) mark_submission_accepted(db, job, snapshot_id, now);

  if (fills.additions.length > 0) {
    const fills_from_history = from_history && fills.additions.every(fill => history_by_id.has(fill.fill_id));
    const shared_observation = fills_from_history && snapshot === from_history ? snapshot_id : null;
    const fill_observation = shared_observation ?? (fills_from_history
      ? record_feedback(db, job, "observation", "simulator:history", from_history, now, from_history.observed_at_ms)
      : record_feedback(db, job, "observation", "simulator:fill_events", { order_id: native_id, fills: fills.additions }, now, observed_at_ms));
    const insert = db.prepare(`INSERT INTO fills (id,account_id,exchange_namespace,exchange_fill_id,order_id,origin_session_id,
      attribution_source,price,quantity,observation_id,executed_at,recorded_at) VALUES (?,?,?,?,?,?,'submission',?,?,?,?,?)`);
    for (const fill of fills.additions) {
      insert.run(randomUUID(), job.account_id, namespace, fill.fill_id, order_id, job.session_id,
        fill.price, fill.quantity, fill_observation, fill.executed_at_ms, now);
    }
  }
  const preview = `${state.status}，累计成交 ${state.cumulative_filled}，余量 ${state.remaining_quantity}。`;
  if (state.protection === "failed") enqueue_notice(db, job, "protection_failed", `保护不足。${preview}`, now);
  if (advanced && (!prior || prior.order.status !== state.status
      || !new Finance(state.cumulative_filled).eq(prior.order.cumulative_filled))) {
    enqueue_notice(db, job, `${state.status}:${new Finance(state.cumulative_filled).toFixed()}`, `核对结果 ${preview}`, now);
  }
  if (waiting_for_snapshot || !fills.total.eq(state.cumulative_filled)) {
    return defer_reconciliation(db, job, now, "fill_history_incomplete", evidence);
  }
  finish_reconciliation_claim(db, job, now, { kind: is_terminal_order(state.status) ? "complete" : "poll" });
}

export const reconciliation_operations = {
  claim_reconciliation: define_operation("write", owner_args, claim_reconciliation),
  apply_reconciliation: define_operation("write", apply_args, apply_reconciliation),
};

type ReconciliationReader = Pick<ReturnType<typeof create_simulator_reader>, "get_history" | "list_events">;
type ReconciliationWriter = Pick<DatabaseClient<Pick<typeof reconciliation_operations, "apply_reconciliation">>, "execute">;

function ignore_unavailable_read(error: unknown): undefined {
  if (error instanceof SimulatorHttpError && (error.status >= 500 || [404, 405, 408, 429].includes(error.status))) return;
  if (error instanceof Error && "code" in error && typeof error.code === "string"
    && ["ABORT_ERR", "ETIMEDOUT", "ECONNRESET", "ECONNREFUSED", "EPIPE"].includes(error.code)) return;
  throw error;
}

async function read_order_feedback(
  reader: ReconciliationReader, ref: SimOrderRef, signal: AbortSignal,
): Promise<{ history: History; events: EventBatch | undefined }> {
  const query_signal = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
  const history_signal = AbortSignal.any([query_signal, AbortSignal.timeout(5_000)]);
  const history = await reader.get_history(ref, history_signal).catch(ignore_unavailable_read);
  signal.throwIfAborted();
  const events = await reader.list_events(ref, query_signal).catch(ignore_unavailable_read);
  signal.throwIfAborted();
  return { history: history ?? { kind: "unknown", observed_at_ms: Date.now() }, events };
}

export async function reconcile_submission({ attempt, owner, reader, db, signal }: {
  attempt: NonNullable<ReturnType<typeof claim_reconciliation>>;
  owner: string;
  reader: ReconciliationReader;
  db: ReconciliationWriter;
  signal: AbortSignal;
}): Promise<"read_authorization_unavailable" | undefined> {
  const { attempt_ref, account_id, client_order_id, generation } = attempt;
  let feedback: Awaited<ReturnType<typeof read_order_feedback>> | { reason: "read_authorization_unavailable" };
  try {
    feedback = await read_order_feedback(reader, { account_id: `sim-${account_id}`, client_order_id }, signal);
  } catch (error) {
    signal.throwIfAborted();
    feedback = error instanceof SimulatorHttpError && error.status === 403
      ? { reason: "read_authorization_unavailable" }
      : { history: { kind: "unknown", observed_at_ms: Date.now() }, events: undefined };
  }

  await retry_database_while_busy(() => db.execute("apply_reconciliation", {
    owner, now: Date.now(), attempt_ref, generation, ...feedback,
  }, signal), signal);
  return "reason" in feedback ? feedback.reason : undefined;
}

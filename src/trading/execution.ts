import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { simulator_account, simulator_fault, simulator_fill_quantities, submission, submission_result } from "../adapters/exchanges/simulator/protocol.js";
import type { AttemptRef, ItemRef, OrderRef } from "../contracts/protocols.js";
import { demo_account } from "../contracts/session.js";
import { define_operation } from "../store/db-operation.js";
import { binding_identity, has_demo_account } from "./bindings.js";
import { record_submission_result } from "./reconciliation.js";
import { calculate_execution } from "./execution-sizing.js";
import { review_synthetic_positions } from "./synthetic-execution-facts.js";
import { cancel_order_job, has_applicable_order_approval, simulation_payload } from "./order-proposals.js";

const item_id = z.uuid().pipe(z.custom<ItemRef>(value => z.uuid().safeParse(value).success));
const attempt_id = z.uuid().pipe(z.custom<AttemptRef>(value => z.uuid().safeParse(value).success));
const preparation = z.strictObject({ item_ref: item_id, owner: z.uuid(), binding: binding_identity,
  account: simulator_account.nullable(), fault: simulator_fault, fill_quantities: simulator_fill_quantities.optional() });
const claim = z.strictObject({ item_ref: item_id, owner: z.uuid(), generation: z.int().positive(),
  attempt_ref: attempt_id, binding: binding_identity });
const lease_ms = 15_000;
// Observations are still fresh at exactly 30 seconds of age.
const observation_expiry_ms = 30_001;
const observation_time = z.object({ observed_at: z.int().nonnegative() });
const submission_observations = z.object({ original_observation: observation_time,
  current_observation: observation_time, ratio_basis: observation_time.nullable() });
const candidate = `FROM jobs j JOIN proposal_items i ON i.id=j.item_id AND i.status='approved' AND i.kind='order'
  JOIN conversation_scopes c ON c.id=j.scope_id AND c.session_id=i.session_id
  JOIN account_bindings b ON b.id=json_extract(i.intent_json,'$.binding_ref') AND b.account_id=i.account_id
    AND b.session_id=i.session_id AND b.status='active' AND b.closed_at IS NULL
  WHERE j.kind='submit_order' AND j.payload_json=? AND j.dedupe_key='submit_order:'||i.id
    AND ((j.status='queued' AND j.available_at<=?) OR (j.status='running' AND j.lease_expires_at<=?))
    AND NOT EXISTS (SELECT 1 FROM order_attempts a WHERE a.item_id=i.id AND a.status<>'prepared')`;

function get_next_submission(db: DatabaseSync, account_ref?: z.infer<typeof demo_account>) {
  const now = Date.now();
  const row = db.prepare(`SELECT i.id ${candidate} AND (? IS NULL OR b.account_id=?) ORDER BY j.available_at,j.rowid LIMIT 1`)
    .get(simulation_payload, now, now, account_ref ?? null, account_ref ?? null);
  return row ? item_id.parse(row.id) : null;
}

function get_submission_binding(db: DatabaseSync, item_ref: ItemRef) {
  const now = Date.now();
  const row = db.prepare(`SELECT b.id binding_ref,b.session_id session_ref,b.account_id account_ref,b.binding_generation generation
    ${candidate} AND i.id=?`).get(simulation_payload, now, now, item_ref);
  return row ? binding_identity.parse(row) : null;
}

function block_submission(db: DatabaseSync, item_ref: string, reason: string, now: number) {
  const waiting = reason === "awaiting_combination_predecessor" || reason === "awaiting_combination_observation";
  if (waiting) {
    db.prepare(`UPDATE jobs SET status='queued',available_at=?,error_json=?,lease_owner=NULL,lease_expires_at=NULL
      WHERE item_id=? AND kind='submit_order' AND status='running'`).run(now + 1000, JSON.stringify({ reason }), item_ref);
  } else {
    cancel_order_job(db, item_ref, now);
    db.prepare(`UPDATE proposal_items SET status='failed',execution_json=? WHERE id=? AND status='approved'`)
      .run(JSON.stringify({ reason }), item_ref);
  }
  const detail = waiting ? "等待前项结果和最新账户事实，核实后再检查。"
    : reason === "insufficient_collateral" ? "账户可用保证金不足。请核实资金并重新确认。"
    : reason === "insufficient_reducible" ? "账户可减数量不足。请核实持仓并重新确认。"
    : reason === "unresolved_combination" ? "请明确各项执行顺序和资金安排后重新确认。"
    : "请核实账户、交易条件和原批准范围，重新生成展示后确认。";
  const text = `模拟订单项 ${item_ref} 未发送（${reason}）。${detail}`;
  db.prepare(`INSERT INTO outbox_messages (id,scope_id,dedupe_key,target_snapshot_json,content_json,schema_version,
    status,next_attempt_at,created_at,finished_at,delivery_result_json)
    SELECT ?,c.id,?,s.route_json,?,1,CASE WHEN json_extract(s.route_json,'$.channel')='http' THEN 'sent' ELSE 'queued' END,
      ?,?,CASE WHEN json_extract(s.route_json,'$.channel')='http' THEN ? END,
      CASE WHEN json_extract(s.route_json,'$.channel')='http' THEN '{"kind":"api_available"}' END
    FROM proposal_items i JOIN trading_sessions s ON s.id=i.session_id JOIN conversation_scopes c ON c.session_id=s.id
    WHERE i.id=? ON CONFLICT(dedupe_key) DO NOTHING`)
    .run(randomUUID(), `submit_order:${item_ref}:${waiting ? "waiting" : "blocked"}`, JSON.stringify({ text }), now, now, now, item_ref);
  return { kind: "blocked", reason: "required_facts_missing" } as const;
}

function size_approved_item(db: DatabaseSync, item_ref: ItemRef, now: number) {
  if (!has_applicable_order_approval(db, item_ref, now)) return { kind: "blocked", reason: "approval_invalid" } as const;
  return calculate_execution(db, item_ref, now);
}

function prepare_submission(db: DatabaseSync, args: z.infer<typeof preparation>) {
  const { item_ref, binding, owner, fault, fill_quantities } = args;
  const { session_ref, binding_ref, account_ref, generation } = binding;
  const now = Date.now();
  const job = db.prepare(`UPDATE jobs SET status='running',lease_owner=?,lease_expires_at=?,claim_generation=claim_generation+1
    WHERE id=(SELECT j.id ${candidate} AND i.id=? AND b.id=? AND b.session_id=? AND b.account_id=? AND b.binding_generation=?)
    RETURNING claim_generation`).get(owner, now + lease_ms, simulation_payload, now, now, item_ref,
      binding_ref, session_ref, account_ref, generation);
  if (!job) return null;
  if (!args.account || !record_simulated_account(db, { binding, account: args.account })) {
    return block_submission(db, item_ref, "missing_account_observation", now);
  }
  const size = size_approved_item(db, item_ref, Date.now());
  if (size.kind === "blocked") return block_submission(db, item_ref, size.reason, now);
  const prior = db.prepare(`SELECT id,request_json FROM order_attempts WHERE item_id=? AND operation_key='place'`).get(item_ref);
  const attempt_ref = attempt_id.parse(prior?.id ?? randomUUID());
  const client_order_id = `synthetic-${attempt_ref}`;
  const request = submission.safeParse({ account_id: `sim-${account_ref}`, client_order_id, quantity: size.quantity, trade: size.trade,
    fault, ...(fill_quantities && { fill_quantities }) });
  if (!request.success) return block_submission(db, item_ref, "invalid_simulation_parameters", now);
  const json = JSON.stringify(request.data);
  if (prior && prior.request_json !== json) return block_submission(db, item_ref, "prepared_request_changed", now);
  if (!prior) {
    const calculation = randomUUID();
    db.prepare(`INSERT INTO context_records (id,kind,session_id,account_id,scope_json,source,revision,content_json,schema_version,created_at)
      VALUES (?,'calculation',?,?,?,'core',1,?,1,?)`).run(calculation, session_ref, account_ref,
        JSON.stringify({ binding_ref, generation, attempt_ref, item_ref }), JSON.stringify(size.calculation), now);
    db.prepare(`INSERT INTO order_attempts (id,item_id,account_id,session_id,binding_id,client_order_id,operation_key,
      request_json,calculation_record_id,status,schema_version,created_at) VALUES (?,?,?,?,?,?,'place',?,?,'prepared',1,?)`)
      .run(attempt_ref, item_ref, account_ref, session_ref, binding_ref, client_order_id, json, calculation, now);
  }
  return { kind: "prepared", claim: claim.parse({ item_ref, binding, owner, attempt_ref, generation: job.claim_generation }) } as const;
}

// Only this transaction's original commit reply grants a send. A running attempt belongs to reconciliation.
function start_submission(db: DatabaseSync, args: z.infer<typeof claim>) {
  const { item_ref, binding, owner, generation, attempt_ref } = args;
  const now = Date.now();
  const job = db.prepare(`SELECT j.id,j.scope_id,j.lease_expires_at,a.request_json
    FROM jobs j JOIN order_attempts a ON a.item_id=j.item_id AND a.status='prepared' AND a.operation_key='place'
    JOIN account_bindings b ON b.id=a.binding_id AND b.binding_generation=? AND b.status='active'
    JOIN conversation_scopes c ON c.id=j.scope_id AND c.session_id=a.session_id
    WHERE j.kind='submit_order' AND j.dedupe_key='submit_order:'||j.item_id AND j.payload_json=? AND j.item_id=?
      AND j.status='running' AND j.lease_owner=? AND j.claim_generation=? AND j.lease_expires_at>?
      AND a.id=? AND a.binding_id=? AND a.account_id=? AND a.session_id=? AND a.client_order_id='synthetic-'||a.id`)
    .get(binding.generation, simulation_payload, item_ref, owner, generation, now, attempt_ref,
      binding.binding_ref, binding.account_ref, binding.session_ref);
  if (!job) return null;
  const id = z.uuid().parse(job.id);
  const size = size_approved_item(db, item_ref, now);
  if (size.kind === "blocked") return block_submission(db, item_ref, size.reason, now);
  const request = submission.parse(JSON.parse(z.string().parse(job.request_json)));
  if (request.quantity !== size.quantity || request.trade?.market !== size.trade.market || request.trade.side !== size.trade.side
      || request.trade.position_effect !== size.trade.position_effect || request.account_id !== `sim-${binding.account_ref}`
      || request.client_order_id !== `synthetic-${attempt_ref}`) return block_submission(db, item_ref, "prepared_request_changed", now);
  const { original_observation, current_observation, ratio_basis } = submission_observations.parse(size.calculation);
  const observation_expires_at = Math.min(original_observation.observed_at, current_observation.observed_at,
    ratio_basis?.observed_at ?? Infinity) + observation_expiry_ms;
  const lease_expires_at = z.int().parse(job.lease_expires_at);
  const at = Date.now();
  if (at >= lease_expires_at) return null;
  if (at >= observation_expires_at) return block_submission(db, item_ref, "stale_account_observation", at);
  const expires_at = Math.min(lease_expires_at, observation_expires_at);
  const changed = db.prepare(`UPDATE order_attempts SET status='running',sent_at=?,revision=revision+1
    WHERE id=? AND status='prepared' AND sent_at IS NULL`).run(at, attempt_ref);
  if (changed.changes !== 1) return null;
  db.prepare(`UPDATE proposal_items SET status='executing' WHERE id=?`).run(item_ref);
  db.prepare(`UPDATE jobs SET status='succeeded',lease_owner=NULL,lease_expires_at=NULL,attempts=attempts+1,finished_at=?
    WHERE id=?`).run(at, id);
  db.prepare(`INSERT INTO jobs (id,kind,scope_id,attempt_id,dedupe_key,payload_json,schema_version,status,available_at,max_attempts,created_at)
    VALUES (?,'reconcile_order',?,?,?,'{}',1,'queued',?,3,?)`)
    .run(randomUUID(), z.uuid().parse(job.scope_id), attempt_ref, `reconcile_order:${attempt_ref}`, at, at);
  return { kind: "dispatch", request, expires_at } as const;
}

function complete_accepted_items(db: DatabaseSync) {
  return db.prepare(`UPDATE proposal_items AS i SET status='completed',execution_json=json_object('attempt_ref',a.id,'state','accepted')
    FROM order_attempts a WHERE a.item_id=i.id AND i.status='executing' AND a.status='succeeded'
      AND a.operation_key='place' AND a.client_order_id='synthetic-'||a.id`).run().changes;
}

const observed_account = z.strictObject({ binding: binding_identity, account: simulator_account });

function record_simulated_account(db: DatabaseSync, { binding, account }: z.infer<typeof observed_account>) {
  const { account_ref, session_ref, binding_ref, generation } = binding;
  const { account_id, observed_at_ms, execution, ...facts } = account;
  const now = Date.now();
  if (account_id !== `sim-${account_ref}` || !has_demo_account(db, account_ref)
    || observed_at_ms > now || now - observed_at_ms > 30_000
    || execution.order_impacts?.some(impact => impact.accepted_at_ms > observed_at_ms)) return false;
  const active = db.prepare(`SELECT 1 FROM account_bindings WHERE id=? AND session_id=? AND account_id=?
    AND binding_generation=? AND status='active' AND opened_at<=? AND closed_at IS NULL`)
    .get(binding_ref, session_ref, account_ref, generation, observed_at_ms);
  if (!active) return false;
  const accounted = db.prepare(`SELECT id FROM order_attempts WHERE binding_id=? AND account_id=? AND session_id=?
    AND operation_key='place' AND client_order_id='synthetic-'||id AND status IN ('running','response_lost','succeeded')
    AND sent_at<=? AND id IN (SELECT value FROM json_each(?))`)
    .all(binding_ref, account_ref, session_ref, observed_at_ms, JSON.stringify(execution.accounted_attempt_refs));
  const content = { ...facts, execution: { ...execution, accounted_attempt_refs: accounted.map(row => row.id) } };
  const record_ref = randomUUID();
  db.prepare(`INSERT INTO context_records (id,kind,session_id,account_id,scope_json,source,revision,content_json,
    schema_version,observed_at,created_at) VALUES (?,'observation',?,?,?,'synthetic',1,?,1,?,?)`)
    .run(record_ref, session_ref, account_ref, JSON.stringify({ binding_ref, generation, simulator: true }),
      JSON.stringify(content), observed_at_ms, now);
  review_synthetic_positions(db, { scope: binding, record_ref, now, simulator: true });
  return true;
}

function list_due_simulated_accounts(db: DatabaseSync, binding_ref?: string) {
  const rows = db.prepare(`SELECT b.id binding_ref,b.account_id account_ref,b.session_id session_ref,b.binding_generation generation
    FROM account_bindings b LEFT JOIN context_records r ON r.id=(SELECT n.id FROM context_records n
      WHERE n.kind='observation' AND n.source='synthetic' AND n.session_id=b.session_id AND n.account_id=b.account_id
        AND json_extract(n.scope_json,'$.binding_ref')=b.id AND json_extract(n.scope_json,'$.generation')=b.binding_generation
      ORDER BY n.created_at DESC,n.rowid DESC LIMIT 1)
    WHERE b.status='active' AND b.account_id IN ('demo-open','demo-empty')
      AND (? IS NULL OR b.id=?) AND (r.id IS NULL OR r.created_at<=?)`)
    .all(binding_ref ?? null, binding_ref ?? null, Date.now() - 15_000);
  return rows.map(row => binding_identity.parse(row));
}

const order_id = z.uuid().pipe(z.custom<OrderRef>(value => z.uuid().safeParse(value).success));
const feedback = z.strictObject({ attempt_ref: attempt_id, result: submission_result });

export const execution_operations = {
  complete_accepted_items: define_operation("write", z.undefined(), complete_accepted_items),
  list_due_simulated_accounts: define_operation("read", z.uuid().optional(), list_due_simulated_accounts),
  record_simulated_account: define_operation("write", observed_account, record_simulated_account),
  record_submission_result: define_operation("write", feedback, (db, { attempt_ref, result }) => {
    record_submission_result(db, attempt_ref, result, Date.now());
    complete_accepted_items(db);
    const row = db.prepare(`SELECT a.status,a.reconciliation_outcome,o.id FROM order_attempts a
      LEFT JOIN orders o ON o.attempt_id=a.id AND o.exchange_namespace='simulator' WHERE a.id=?`).get(attempt_ref);
    if (row?.status === "succeeded" && row.id !== null) return { kind: "accepted", order_ref: order_id.parse(row.id) } as const;
    if (row?.status === "failed" && row.reconciliation_outcome === "failed") return { kind: "rejected" } as const;
    return null;
  }),
  get_next_submission: define_operation("read", demo_account.optional(), get_next_submission),
  get_submission_binding: define_operation("read", item_id, get_submission_binding),
  prepare_submission: define_operation("write", preparation, prepare_submission),
  start_submission: define_operation("write", claim, start_submission),
};

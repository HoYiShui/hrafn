import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { simulator_fault, simulator_fill_quantities, submission, submission_reply } from "../adapters/exchanges/simulator/protocol.js";
import type { AttemptRef, ItemRef, OrderRef } from "../contracts/protocols.js";
import { define_operation } from "../store/db-operation.js";
import { binding_identity, record_demo_observation } from "./bindings.js";
import { record_submission_result } from "./reconciliation.js";
import { calculate_execution } from "./execution-sizing.js";
import { cancel_order_job, has_applicable_order_approval, simulation_payload } from "./order-proposals.js";

const item_id = z.uuid().pipe(z.custom<ItemRef>(value => z.uuid().safeParse(value).success));
const attempt_id = z.uuid().pipe(z.custom<AttemptRef>(value => z.uuid().safeParse(value).success));
const preparation = z.strictObject({ item_ref: item_id, owner: z.uuid(), binding: binding_identity,
  fault: simulator_fault, fill_quantities: simulator_fill_quantities.optional() });
const claim = z.strictObject({ item_ref: item_id, owner: z.uuid(), generation: z.int().positive(),
  attempt_ref: attempt_id, binding: binding_identity });
const lease_ms = 15_000;
const pending_text = `EXISTS (SELECT 1 FROM inbox_events e WHERE e.scope_id=j.scope_id AND e.kind='user_message'
  AND e.semantic_status IN ('pending','needs_clarification'))`;
const candidate = `FROM jobs j JOIN proposal_items i ON i.id=j.item_id AND i.status='approved' AND i.kind='order'
  JOIN conversation_scopes c ON c.id=j.scope_id AND c.session_id=i.session_id
  JOIN account_bindings b ON b.id=json_extract(i.intent_json,'$.binding_ref') AND b.account_id=i.account_id
    AND b.session_id=i.session_id AND b.status='active' AND b.closed_at IS NULL
  WHERE j.kind='submit_order' AND j.payload_json=? AND j.dedupe_key='submit_order:'||i.id
    AND ((j.status='queued' AND j.available_at<=?) OR (j.status='running' AND j.lease_expires_at<=?))
    AND NOT ${pending_text} AND NOT EXISTS (SELECT 1 FROM order_attempts a WHERE a.item_id=i.id AND a.status<>'prepared')`;

function get_next_submission(db: DatabaseSync) {
  const now = Date.now();
  const row = db.prepare(`SELECT i.id ${candidate} ORDER BY j.available_at,j.rowid LIMIT 1`).get(simulation_payload, now, now);
  return row ? item_id.parse(row.id) : null;
}

function get_submission_binding(db: DatabaseSync, item_ref: ItemRef) {
  const now = Date.now();
  const row = db.prepare(`SELECT b.id binding_ref,b.session_id session_ref,b.account_id account_ref,b.binding_generation generation
    ${candidate} AND i.id=?`).get(simulation_payload, now, now, item_ref);
  return row ? binding_identity.parse(row) : null;
}

function block_submission(db: DatabaseSync, item_ref: string, reason: string, now: number) {
  cancel_order_job(db, item_ref, now);
  db.prepare(`UPDATE proposal_items SET status='failed',execution_json=? WHERE id=? AND status='approved'`)
    .run(JSON.stringify({ reason }), item_ref);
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
  const size = size_approved_item(db, item_ref, now);
  if (size.kind === "blocked") return block_submission(db, item_ref, size.reason, now);
  const prior = db.prepare(`SELECT id,request_json FROM order_attempts WHERE item_id=? AND operation_key='place'`).get(item_ref);
  const attempt_ref = attempt_id.parse(prior?.id ?? randomUUID());
  const client_order_id = `synthetic-${attempt_ref}`;
  const request = submission.safeParse({ account_id: `sim-${account_ref}`, client_order_id, quantity: size.quantity,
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
  const job = db.prepare(`SELECT j.id,j.scope_id,j.lease_expires_at,a.request_json,${pending_text} pending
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
  if (job.pending) {
    db.prepare(`UPDATE jobs SET status='queued',lease_owner=NULL,lease_expires_at=NULL WHERE id=?`).run(id);
    return null;
  }
  const size = size_approved_item(db, item_ref, now);
  if (size.kind === "blocked") return block_submission(db, item_ref, size.reason, now);
  const request = submission.parse(JSON.parse(z.string().parse(job.request_json)));
  if (request.quantity !== size.quantity || request.account_id !== `sim-${binding.account_ref}`
      || request.client_order_id !== `synthetic-${attempt_ref}`) return block_submission(db, item_ref, "prepared_request_changed", now);
  const expires_at = z.int().parse(job.lease_expires_at);
  const at = Date.now();
  if (at >= expires_at) return null;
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
  db.prepare(`UPDATE proposal_items AS i SET status='completed',execution_json=json_object('attempt_ref',a.id,'state','accepted')
    FROM order_attempts a WHERE a.item_id=i.id AND i.status='executing' AND a.status='succeeded'
      AND a.operation_key='place' AND a.client_order_id='synthetic-'||a.id`).run();
}

function refresh_simulation(db: DatabaseSync) {
  complete_accepted_items(db);
  const now = Date.now();
  const rows = db.prepare(`SELECT b.id binding_ref,b.account_id account_ref,b.session_id session_ref,b.binding_generation generation
    FROM account_bindings b LEFT JOIN context_records r ON r.id=(SELECT n.id FROM context_records n
      WHERE n.kind='observation' AND n.source='synthetic' AND n.session_id=b.session_id AND n.account_id=b.account_id
        AND json_extract(n.scope_json,'$.binding_ref')=b.id AND json_extract(n.scope_json,'$.generation')=b.binding_generation
      ORDER BY n.created_at DESC,n.rowid DESC LIMIT 1)
    WHERE b.status='active' AND b.account_id IN ('demo-open','demo-empty')
      AND (r.id IS NULL OR (json_extract(r.scope_json,'$.simulator')=1 AND r.created_at<=?))`).all(now - 15_000);
  for (const row of rows) record_demo_observation(db, binding_identity.parse(row), now);
  return null;
}

const order_id = z.uuid().pipe(z.custom<OrderRef>(value => z.uuid().safeParse(value).success));
const feedback = z.strictObject({ attempt_ref: attempt_id, result: z.union([submission_reply, z.strictObject({ kind: z.literal("unknown") })]) });

export const execution_operations = {
  refresh_simulation: define_operation("write", z.undefined(), refresh_simulation),
  record_submission_result: define_operation("write", feedback, (db, { attempt_ref, result }) => {
    record_submission_result(db, attempt_ref, result, Date.now());
    complete_accepted_items(db);
    const row = db.prepare(`SELECT o.id FROM orders o JOIN order_attempts a ON a.id=o.attempt_id
      WHERE a.id=? AND a.status='succeeded' AND o.exchange_namespace='simulator'`).get(attempt_ref);
    return row ? order_id.parse(row.id) : null;
  }),
  get_next_submission: define_operation("read", z.undefined(), get_next_submission),
  get_submission_binding: define_operation("read", item_id, get_submission_binding),
  prepare_submission: define_operation("write", preparation, prepare_submission),
  start_submission: define_operation("write", claim, start_submission),
};

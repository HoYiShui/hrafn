import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { z } from "zod";
import { run_transaction } from "../../src/store/db-connection.js";
import { session_operations } from "../../src/tool_runtime/session.js";
import { execution_operations as execution } from "../../src/trading/execution.js";

function approve_order_for_tests(db: DatabaseSync, simulate = false) {
  db.exec(readFileSync(new URL("../../src/store/schema.sql", import.meta.url), "utf8"));
  let now = Date.now() - 100;
  function record(operation: object) {
    const receipt = run_transaction(db, "write", 1, undefined, () => session_operations.record_session_command.run(db, {
      origin: { channel: "http" }, operation, request_id: randomUUID(), now: ++now, ...(simulate && { simulate }),
    }));
    assert.equal(receipt.kind, "receipt");
    return z.looseObject({ state: z.string(), session_ref: z.uuid() }).parse(JSON.parse(receipt.json).result);
  }
  const { session_ref } = record({ kind: "create", args: { name: "simulated" } });
  const send = (command: unknown) => record({ kind: "command", session_ref, command });
  const version = send(send({ kind: "system_version", content: { trading_logic: "synthetic",
    entry_exit_conditions: "synthetic", position_management: "synthetic" } }).approve);
  const binding = send(send({ kind: "account_bind", account_ref: "demo-empty" }).approve);
  const binding_ref = z.uuid().parse(binding.binding_ref);
  const intent = { action: "place", account_ref: "demo-empty", binding_ref, system_version_ref: version.version_ref,
    market: "BTC", side: "buy", position_effect: "increase", quantity: { kind: "absolute", unit: "base", quantity: "1" },
    method: { kind: "market" }, protections: [], account_impact: "synthetic" };
  const approval = send(send({ kind: "order", items: [intent] }).approve);
  assert.equal(approval.state, "approved");
  const [item_ref] = z.tuple([z.uuid()]).parse(approval.item_refs);
  const withdraw = () => send({ kind: "record_order_confirmation", args: {
    view_ref: approval.view_ref, item_refs: [item_ref], decision: "defer" } });
  const unbind = () => send(send({ kind: "account_unbind", binding_ref }).approve);
  return { session_ref, binding_ref, item_ref, withdraw, unbind };
}

test("only simulation approvals opt in and receive binding-specific collateral", () => {
  for (const simulate of [false, true]) {
    using db = new DatabaseSync(":memory:");
    const order = approve_order_for_tests(db, simulate);
    const job = db.prepare("SELECT payload_json FROM jobs WHERE kind='submit_order' AND item_id=?").get(order.item_ref);
    assert.equal(job?.payload_json, simulate ? '{"simulation":true}' : "{}");
    const facts = db.prepare(`SELECT json_extract(content_json,'$.margin.value.available') available FROM context_records
      WHERE session_id=? AND account_id='demo-empty' AND kind='observation' AND source='synthetic'
        AND json_extract(scope_json,'$.binding_ref')=? AND json_extract(scope_json,'$.generation')=1`).get(order.session_ref, order.binding_ref);
    assert.equal(facts?.available, simulate ? "50000" : undefined);
  }
});

function prepare_order_for_tests(db: DatabaseSync, item_ref: string) {
  const binding = execution.get_submission_binding.run(db, item_ref);
  assert.ok(binding);
  const prepared = run_transaction(db, "write", 1, undefined, () => execution.prepare_submission.run(db, {
    binding, item_ref, owner: randomUUID(), fault: "normal",
  }));
  assert.equal(prepared?.kind, "prepared");
  return prepared.claim;
}

test("the first committed transition consumes the send job and queues reconciliation exactly once", () => {
  using db = new DatabaseSync(":memory:");
  const { item_ref } = approve_order_for_tests(db, true);
  assert.equal(execution.get_next_submission.run(db, undefined), item_ref);
  const claim = prepare_order_for_tests(db, item_ref);
  assert.equal(execution.get_next_submission.run(db, undefined), null);
  const start = () => run_transaction(db, "write", 1, undefined, () => execution.start_submission.run(db, claim));
  const grant = start();
  assert.equal(grant?.kind, "dispatch");
  assert.deepEqual(grant.request, { account_id: "sim-demo-empty", client_order_id: `synthetic-${claim.attempt_ref}`,
    quantity: "1", fault: "normal" });
  assert.equal(start(), null);
  assert.equal(execution.get_next_submission.run(db, undefined), null);
  const result = db.prepare(`SELECT a.status,a.request_json,r.content_json,j.dedupe_key FROM order_attempts a
    JOIN context_records r ON r.id=a.calculation_record_id JOIN jobs j ON j.attempt_id=a.id
    WHERE a.sent_at IS NOT NULL AND r.kind='calculation' AND j.status='queued' AND j.kind='reconcile_order'`).all();
  assert.equal(result.length, 1);
  assert.equal(result[0]?.status, "running");
  assert.equal(result[0]?.dedupe_key, `reconcile_order:${claim.attempt_ref}`);
  assert.equal(result[0]?.request_json, JSON.stringify(grant.request));
  assert.equal(JSON.parse(z.string().parse(result[0]?.content_json)).required_collateral, "50000");
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
});

for (const action of ["withdraw", "unbind"] as const) {
  test(`${action} cancels claimed work and its unsent prepared request`, () => {
    using db = new DatabaseSync(":memory:");
    const order = approve_order_for_tests(db);
    const calculation = randomUUID();
    const now = Date.now();
    db.prepare(`INSERT INTO context_records (id,kind,session_id,account_id,scope_json,source,revision,content_json,schema_version,created_at)
      VALUES (?,'calculation',?,'demo-empty','{}','core',1,'{}',1,?)`).run(calculation, order.session_ref, now);
    db.prepare(`UPDATE jobs SET status='running',claim_generation=1,lease_owner=?,lease_expires_at=? WHERE kind='submit_order'`)
      .run(randomUUID(), now + 5000);
    db.prepare(`INSERT INTO order_attempts (id,item_id,account_id,session_id,binding_id,client_order_id,operation_key,
      request_json,calculation_record_id,status,schema_version,created_at) VALUES (?,?,'demo-empty',?,?,'synthetic-test',
      'place','{}',?,'prepared',1,?)`).run(randomUUID(), order.item_ref, order.session_ref, order.binding_ref, calculation, now);
    assert.equal(order[action]().state, action === "withdraw" ? "deferred" : "closing");
    assert.equal(db.prepare("SELECT status FROM jobs WHERE kind='submit_order'").get()?.status, "cancelled");
    assert.equal(db.prepare("SELECT status FROM order_attempts WHERE sent_at IS NULL AND revision=2").get()?.status, "failed");
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  });
}

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { create_simulator_reader, create_simulator_sender } from "../../src/adapters/exchanges/simulator/client.js";
import type { History, Submission } from "../../src/adapters/exchanges/simulator/protocol.js";
import type { SessionInput } from "../../src/contracts/session.js";
import { initialize_connection, run_transaction } from "../../src/store/db-connection.js";
import { record_proposal_decision, seal_proposal_view } from "../../src/trading/proposal-views.js";
import { reconciliation_operations, record_submission_result } from "../../src/trading/reconciliation.js";
import { create_reader_for_tests, create_simulator_for_tests } from "./simulator/fixture.js";

const now = 1_000;
const account = "demo-open";
const owner = "reconciler-1";
const { claim_reconciliation, apply_reconciliation } = reconciliation_operations;
type Found = Extract<History, { kind: "found" }>;
type Claim = NonNullable<ReturnType<typeof claim_reconciliation.run>>;
type Result = Parameters<typeof record_submission_result>[2];

function create_session_for_tests(db: DatabaseSync): SessionInput {
  const session_ref = randomUUID(), scope_ref = randomUUID(), system_ref = randomUUID(), input_ref = randomUUID();
  db.prepare("INSERT INTO trading_systems VALUES (?,'Simulated execution','draft',?,?)").run(system_ref, now, now);
  db.prepare(`INSERT INTO trading_sessions (id,system_id,status,route_json,schema_version,created_at)
    VALUES (?,?,'active','{"channel":"http"}',1,?)`).run(session_ref, system_ref, now);
  db.prepare("INSERT INTO conversation_scopes VALUES (?,'session',?,?)").run(scope_ref, session_ref, now);
  db.prepare(`INSERT INTO inbox_events (id,scope_id,source,source_event_id,kind,seq,payload_json,principal_json,
    schema_version,received_at,semantic_status) VALUES (?,?,'http',?,'user_message',1,'{}','{}',1,?,'pending')`)
    .run(input_ref, scope_ref, input_ref, now);
  return { session_ref, scope_ref, system_ref, version_ref: null, input_ref, seq: 1, now, channel: "http" };
}

function approve_item_for_tests(db: DatabaseSync, session: SessionInput, kind: "account_bind" | "account_unbind" | "order") {
  const proposal = randomUUID(), item = randomUUID(), view = randomUUID(), decision = randomUUID();
  db.prepare(`INSERT INTO proposals (id,session_id,status,created_at) VALUES (?,?,'presented',?)`)
    .run(proposal, session.session_ref, now);
  db.prepare(`INSERT INTO proposal_items (id,proposal_id,session_id,system_id,account_id,kind,intent_json,
    schema_version,status,created_at) VALUES (?,?,?,?,?,?,'{}',1,'proposed',?)`)
    .run(item, proposal, session.session_ref, session.system_ref, account, kind, now);
  seal_proposal_view(db, session, proposal, view, 1, {}, [item], {}, []);
  record_proposal_decision(db, session, { view_ref: view, decision: "approve", item_refs: [item] }, proposal,
    [item], { decision_ref: decision, state: "approved" }, decision);
  db.prepare("UPDATE proposal_items SET status='approved',approval_decision_id=?,approved_view_id=? WHERE id=?")
    .run(decision, view, item);
  return item;
}

function bind_for_tests(db: DatabaseSync, session: SessionInput, generation: number) {
  const binding = randomUUID();
  const item = approve_item_for_tests(db, session, "account_bind");
  db.prepare(`INSERT INTO account_bindings (id,account_id,session_id,approval_item_id,binding_generation,status,opened_at)
    VALUES (?,?,?,?,?,'active',?)`).run(binding, account, session.session_ref, item, generation, now);
  return binding;
}

function rebind_for_tests(db: DatabaseSync, session: SessionInput, binding: string) {
  const item = approve_item_for_tests(db, session, "account_unbind");
  db.prepare("UPDATE account_bindings SET status='closing',closing_at=?,unbind_item_id=? WHERE id=?").run(now, item, binding);
  const insert = db.prepare(`INSERT INTO context_records (id,kind,session_id,account_id,scope_json,source,revision,
    content_json,schema_version,created_at) VALUES (?,?,?,?,'{}','test',1,'{}',1,?)`);
  const stop = randomUUID(), release = randomUUID();
  insert.run(stop, "sender_stopped", session.session_ref, account, now);
  insert.run(release, "binding_release", session.session_ref, account, now);
  db.prepare(`UPDATE account_bindings SET status='closed',closed_at=?,sender_stopped_record_id=?,release_record_id=? WHERE id=?`)
    .run(now, stop, release, binding);
  const next_session = create_session_for_tests(db);
  return bind_for_tests(db, next_session, 2);
}

async function setup_for_tests(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "hrafn-reconciliation-"));
  const path = join(dir, "ledger.sqlite");
  let db = new DatabaseSync(path);
  t.after(() => { db.close(); rmSync(dir, { recursive: true }); });
  await initialize_connection(db, 500);
  const txn = <T>(run: () => T) => run_transaction(db, "write", 1, undefined, run);
  const { session, binding } = txn(() => {
    db.prepare(`INSERT INTO accounts VALUES (?,'backpack','synthetic',?,'disabled','{}','{}',1,?)`).run(account, account, now);
    const session = create_session_for_tests(db);
    return { session, binding: bind_for_tests(db, session, 1) };
  });

  function start(fault: Submission["fault"] = "normal") {
    const attempt = randomUUID();
    const ref = { account_id: `sim-${account}`, client_order_id: `synthetic-${attempt}` };
    const base = { ...ref, quantity: "1.000000000000000000003" };
    const request: Submission = fault === "partial_fill" || fault === "fail_protection"
      ? { ...base, fault, fill_quantities: ["0.200000000000000000001", "0.500000000000000000001"] } : { ...base, fault };
    txn(() => {
      const item = approve_item_for_tests(db, session, "order");
      const calculation = randomUUID();
      db.prepare(`INSERT INTO context_records (id,kind,session_id,account_id,scope_json,source,revision,content_json,
        schema_version,created_at) VALUES (?,'calculation',?,?,'{}','test',1,'{}',1,?)`).run(calculation, session.session_ref, account, now);
      db.prepare(`INSERT INTO order_attempts (id,item_id,account_id,session_id,binding_id,client_order_id,operation_key,
        request_json,calculation_record_id,status,schema_version,created_at,sent_at) VALUES (?,?,?,?,?,?,'place',?,?,'running',1,?,?)`)
        .run(attempt, item, account, session.session_ref, binding, ref.client_order_id, JSON.stringify(request), calculation, now, now);
      const add = db.prepare(`INSERT INTO jobs (id,kind,scope_id,item_id,attempt_id,dedupe_key,payload_json,schema_version,
        status,available_at,max_attempts,created_at) VALUES (?,?,?,?,?,?,'{}',1,'queued',?,2,?)`);
      add.run(attempt, "reconcile_order", session.scope_ref, item, attempt, `reconcile_order:${attempt}`, now, now);
      add.run(`send-${attempt}`, "submit_order", session.scope_ref, item, attempt, `submit_order:${item}`, now, now);
    });
    return { attempt, request, ref };
  }

  return {
    get db() { return db; }, txn, session, binding, start,
    async reopen() {
      db.close();
      db = new DatabaseSync(path);
      await initialize_connection(db, 500);
    },
    claim: (at = now, worker = owner) => txn(() => claim_reconciliation.run(db, { owner: worker, now: at })),
    apply: (claim: Claim, history: History, at = now, worker = owner) => txn(() =>
      apply_reconciliation.run(db, { attempt_ref: claim.attempt_ref, generation: claim.generation, history, owner: worker, now: at })),
    receipt: (attempt: string, result: Result, at = now) => txn(() => record_submission_result(db, attempt, result, at)),
    job: (attempt: string) => db.prepare("SELECT * FROM jobs WHERE id=?").get(attempt),
    attempt: (attempt: string) => db.prepare("SELECT * FROM order_attempts WHERE id=?").get(attempt),
    order: (attempt: string) => db.prepare("SELECT * FROM orders WHERE attempt_id=?").get(attempt),
    fills: () => db.prepare(`SELECT exchange_fill_id,price,quantity,executed_at FROM fills
      WHERE exchange_namespace='simulator' ORDER BY exchange_fill_id`).all(),
    notices: () => db.prepare("SELECT scope_id,dedupe_key,content_json FROM outbox_messages ORDER BY dedupe_key").all(),
  };
}

async function simulator_for_tests(t: TestContext) {
  const simulator = await create_simulator_for_tests();
  t.after(() => simulator.dispose());
  const { send_access, read_access } = await simulator.start();
  return { simulator, sender: create_simulator_sender(send_access), reader: create_simulator_reader(read_access),
    events: create_reader_for_tests(read_access) };
}

function due_for_tests(store: Awaited<ReturnType<typeof setup_for_tests>>, attempt: string): number {
  const due = store.job(attempt)?.available_at;
  assert.ok(typeof due === "number");
  return due;
}

function assert_fills_for_tests(rows: ReturnType<Awaited<ReturnType<typeof setup_for_tests>>["fills"]>, feedback: Found["fills"]): void {
  assert.deepEqual(rows.map(({ exchange_fill_id, price, quantity, executed_at }) => [exchange_fill_id, price, quantity, executed_at]),
    [...feedback].sort((a, b) => a.fill_id.localeCompare(b.fill_id)).map(fill => [fill.fill_id, fill.price, fill.quantity, fill.executed_at_ms]));
}

test("merge raw protection failure history and repeated out-of-order feedback under the original binding", async t => {
  const store = await setup_for_tests(t);
  const { simulator, sender, reader, events } = await simulator_for_tests(t);
  const { attempt, ref, request } = store.start("fail_protection");
  const receipt = await sender.submit_order(request);
  assert.equal(receipt.kind, "accepted");
  store.receipt(attempt, receipt);
  const original_receipt = store.attempt(attempt)?.receipt_record_id;
  assert.equal(store.order(attempt)?.exchange_order_id, String(receipt.order_id));
  assert.equal(store.order(attempt)?.filled_quantity, null);
  assert.equal(store.job(attempt)?.status, "queued");
  const claim = store.claim();
  assert.deepEqual(claim, { attempt_ref: attempt, account_id: account, client_order_id: ref.client_order_id, generation: 1 });
  assert.ok(claim);
  const feedback = await reader.get_history(ref);
  assert.equal(feedback.kind, "found");
  const second_binding = store.txn(() => rebind_for_tests(store.db, store.session, store.binding));
  store.apply(claim, feedback, now, "other-owner");
  assert.equal(store.order(attempt)?.status, "unknown");
  assert.equal(store.job(attempt)?.status, "running");
  store.apply(claim, feedback);
  store.apply(claim, feedback);
  assert.equal(store.order(attempt)?.status, "partially_filled");
  assert.equal(store.order(attempt)?.filled_quantity, feedback.order.cumulative_filled);
  assert.equal(store.attempt(attempt)?.binding_id, store.binding);
  assert.equal(store.order(attempt)?.origin_session_id, store.session.session_ref);
  assert.equal(store.attempt(attempt)?.receipt_record_id, original_receipt);
  assert.notEqual(store.binding, second_binding);
  assert.equal(store.job(`send-${attempt}`)?.status, "queued");
  assert.equal(store.job(`send-${attempt}`)?.claim_generation, 0);

  const due = due_for_tests(store, attempt);
  const replay = store.claim(due);
  assert.ok(replay);
  const raw_events = await events.list_events(ref);
  const old = raw_events.find(event => event.kind === "order_snapshot" && event.order.status === "open");
  assert.ok(old?.kind === "order_snapshot");
  const partial = store.order(attempt);
  store.apply(replay, { ...feedback, order: old.order, fills: [] }, due);
  const second_due = due_for_tests(store, attempt);
  const prepared = store.claim(second_due);
  assert.ok(prepared);
  const repeated = raw_events.flatMap(event => event.kind === "fill" ? [event.fill] : []);
  store.apply(prepared, { ...feedback, observed_at_ms: feedback.observed_at_ms + 1, fills: repeated }, second_due);
  assert.deepEqual(store.order(attempt), partial);

  await simulator.cancel_remaining(ref);
  const final = await reader.get_history(ref);
  assert.equal(final.kind, "found");
  assert.equal(final.order.protection, "failed");
  const final_due = due_for_tests(store, attempt);
  const last = store.claim(final_due);
  assert.ok(last);
  store.apply(last, final, final_due);
  assert.equal(store.order(attempt)?.status, "cancelled");
  assert.equal(store.order(attempt)?.filled_quantity, feedback.order.cumulative_filled);
  const raw = await simulator.inspect();
  assert.equal(raw.receipts.length, 1);
  assert.equal(raw.orders.length, 1);
  assert.equal(raw.orders[0]?.cumulative_filled, store.order(attempt)?.filled_quantity);
  assert_fills_for_tests(store.fills(), raw.fills);
  assert.equal(store.notices().filter(row => String(row.dedupe_key).endsWith(":protection_failed")).length, 1);
  assert.ok(store.notices().every(row => row.scope_id === store.session.scope_ref));
  assert.equal(store.attempt(attempt)?.manual_review_requested_at, null);
});

test("follow an open order through a fill and cancellation of the remainder", async t => {
  const store = await setup_for_tests(t);
  const { simulator, sender, reader } = await simulator_for_tests(t);
  const { attempt, request, ref } = store.start();
  const receipt = await sender.submit_order(request);
  assert.equal(receipt.kind, "accepted");
  store.receipt(attempt, receipt);
  const first = store.claim();
  assert.ok(first);
  const open = await reader.get_history(ref);
  assert.equal(open.kind, "found");
  assert.equal(open.order.status, "open");
  store.apply(first, open);
  assert.equal(store.order(attempt)?.status, "open");
  assert.equal(store.job(attempt)?.status, "queued");
  assert.deepEqual(store.fills(), []);

  await simulator.fill_next(ref, { sequence: 1, quantity: "0.100000000000000000001" });
  const partial = await reader.get_history(ref);
  assert.equal(partial.kind, "found");
  assert.equal(partial.order.status, "partially_filled");
  const next_due = due_for_tests(store, attempt);
  const second = store.claim(next_due);
  assert.ok(second);
  store.apply(second, partial, next_due);
  assert.equal(store.order(attempt)?.filled_quantity, "0.100000000000000000001");
  assert_fills_for_tests(store.fills(), partial.fills);

  await simulator.cancel_remaining(ref);
  const cancelled = await reader.get_history(ref);
  assert.equal(cancelled.kind, "found");
  assert.equal(cancelled.order.status, "cancelled");
  assert.equal(cancelled.order.remaining_quantity, "0");
  // The reader has millisecond resolution. Cancellation can share the previous observation's timestamp.
  const final_due = due_for_tests(store, attempt);
  const third = store.claim(final_due);
  assert.ok(third);
  store.apply(third, { ...cancelled, observed_at_ms: partial.observed_at_ms }, final_due);
  assert.equal(store.order(attempt)?.status, "cancelled");
  assert.equal(store.order(attempt)?.filled_quantity, partial.order.cumulative_filled);
  assert.equal(store.job(attempt)?.status, "succeeded");
  assert.equal(store.claim(final_due + 60_000), null);
  assert.equal(store.notices().filter(row => String(row.dedupe_key).includes(":cancelled:")).length, 1);

  await store.reopen();
  store.receipt(attempt, { kind: "pending" }, final_due);
  store.apply(third, partial, final_due);
  const raw = await simulator.inspect();
  assert.equal(raw.receipts.length, 1);
  assert.equal(raw.orders.length, 1);
  assert.equal(store.order(attempt)?.status, raw.orders[0]?.status);
  assert.equal(store.order(attempt)?.filled_quantity, raw.orders[0]?.cumulative_filled);
  assert_fills_for_tests(store.fills(), raw.fills);
});

test("add only new fills after a partial execution and settle the fully filled order", async t => {
  const store = await setup_for_tests(t);
  const { simulator, sender, reader, events } = await simulator_for_tests(t);
  const { attempt, request, ref } = store.start("partial_fill");
  assert.equal((await sender.submit_order(request)).kind, "accepted");
  const first = store.claim();
  assert.ok(first);
  const partial = await reader.get_history(ref);
  assert.equal(partial.kind, "found");
  store.apply(first, partial);
  assert_fills_for_tests(store.fills(), partial.fills);

  await simulator.fill_next(ref, { sequence: 3, quantity: "0.100000000000000000000" });
  const progress = await reader.get_history(ref);
  assert.equal(progress.kind, "found");
  assert.equal(progress.order.status, "partially_filled");
  const next_due = due_for_tests(store, attempt);
  const second = store.claim(next_due);
  assert.ok(second);
  const raw_events = await events.list_events(ref);
  const repeated = raw_events.flatMap(event => event.kind === "fill" ? [event.fill] : []).reverse();
  store.apply(second, { ...progress, fills: repeated }, next_due);
  assert.equal(store.order(attempt)?.filled_quantity, "0.800000000000000000002");
  assert_fills_for_tests(store.fills(), progress.fills);

  await simulator.fill_next(ref, { sequence: 4, quantity: progress.order.remaining_quantity });
  const final = await reader.get_history(ref);
  assert.equal(final.kind, "found");
  assert.equal(final.order.status, "filled");
  const final_due = due_for_tests(store, attempt);
  const third = store.claim(final_due);
  assert.ok(third);
  store.apply(third, final, final_due);
  assert.equal(store.job(attempt)?.status, "succeeded");
  const raw = await simulator.inspect();
  assert.equal(raw.receipts.length, 1);
  assert.equal(raw.orders.length, 1);
  assert.equal(store.order(attempt)?.status, raw.orders[0]?.status);
  assert.equal(store.order(attempt)?.filled_quantity, request.quantity);
  assert_fills_for_tests(store.fills(), raw.fills);
});

test("recover an expired claim after atomic notification failure and restart", async t => {
  const store = await setup_for_tests(t);
  const { simulator, sender, reader } = await simulator_for_tests(t);
  const { attempt, request, ref } = store.start("partial_fill");
  assert.equal((await sender.submit_order(request)).kind, "accepted");
  const feedback = await reader.get_history(ref);
  assert.equal(feedback.kind, "found");
  const first = store.claim();
  assert.ok(first);
  const before = store.attempt(attempt);
  store.db.exec("CREATE TEMP TRIGGER fail_notice BEFORE INSERT ON outbox_messages BEGIN SELECT RAISE(ABORT,'simulated rollback'); END");
  assert.throws(() => store.apply(first, feedback), /simulated rollback/);
  assert.deepEqual(store.attempt(attempt), before);
  assert.equal(store.order(attempt), undefined);
  assert.deepEqual(store.fills(), []);
  assert.deepEqual(store.notices(), []);
  assert.equal(store.job(attempt)?.status, "running");
  await store.reopen();
  const expiry = store.job(attempt)?.lease_expires_at;
  assert.ok(typeof expiry === "number");
  store.apply(first, feedback, expiry);
  assert.equal(store.order(attempt), undefined);
  const second = store.claim(expiry, "restarted");
  assert.ok(second);
  assert.equal(second.generation, first.generation + 1);
  store.apply(first, feedback, expiry, "restarted");
  assert.equal(store.order(attempt), undefined);
  store.apply(second, feedback, expiry, "restarted");
  store.receipt(attempt, { kind: "unknown" }, expiry);
  assert.equal(store.attempt(attempt)?.status, "succeeded");
  assert.equal(store.attempt(attempt)?.reconciliation_outcome, "succeeded");
  assert.equal(store.notices().length, 1);
  const raw = await simulator.inspect();
  assert.equal(raw.receipts.length, 1);
  assert_fills_for_tests(store.fills(), raw.fills);
  assert.deepEqual(store.db.prepare("PRAGMA foreign_key_check").all(), []);
});

test("expired reconciliation claims do not count as observed failures", async t => {
  const store = await setup_for_tests(t);
  const { attempt } = store.start("hide_filled_history");
  let due = now;
  for (let abandoned = 0; abandoned < 3; abandoned++) {
    const interrupted = store.claim(due);
    assert.ok(interrupted);
    const expiry = store.job(attempt)?.lease_expires_at;
    assert.ok(typeof expiry === "number");
    await store.reopen();
    due = expiry;
  }
  const first = store.claim(due);
  assert.ok(first);
  assert.equal(first.generation, 4);
  store.apply(first, { kind: "unknown", observed_at_ms: due }, due);
  assert.equal(store.attempt(attempt)?.manual_review_requested_at, null);
  assert.equal(store.job(attempt)?.attempts, 1);
  assert.equal(due_for_tests(store, attempt), due + 250);
  const next = due_for_tests(store, attempt);
  const second = store.claim(next);
  assert.ok(second);
  store.apply(first, { kind: "unknown", observed_at_ms: next }, next);
  assert.equal(store.notices().length, 0);
  store.apply(second, { kind: "unknown", observed_at_ms: next }, next);
  assert.equal(store.job(attempt)?.attempts, 2);
  assert.equal(store.notices().length, 1);
  assert.equal(store.attempt(attempt)?.manual_review_requested_at, next);
});

test("back off hidden filled history, request one manual review and recover without resending", async t => {
  const store = await setup_for_tests(t);
  const { simulator, sender, reader, events } = await simulator_for_tests(t);
  const { attempt, request, ref } = store.start("hide_filled_history");
  await assert.rejects(sender.submit_order(request));
  store.receipt(attempt, { kind: "unknown" });
  const hidden = await reader.get_history(ref);
  assert.equal(hidden.kind, "unknown");
  assert.equal(await events.get_open_order(ref), null);
  let due = now;
  for (let count = 0; count < 3; count++) {
    const claim = store.claim(due);
    assert.ok(claim);
    store.apply(claim, hidden, due);
    const next = due_for_tests(store, attempt);
    assert.ok(next > due);
    assert.equal(store.claim(next - 1), null);
    due = next;
  }
  assert.equal(store.attempt(attempt)?.status, "response_lost");
  assert.equal(store.attempt(attempt)?.reconciliation_outcome, "unknown");
  assert.equal(store.order(attempt), undefined);
  assert.equal(store.notices().length, 1);
  assert.match(String(store.notices()[0]?.dedupe_key), /manual_review$/);
  assert.equal((await simulator.inspect()).receipts.length, 1);
  await simulator.release(ref);
  const visible = await reader.get_history(ref);
  assert.equal(visible.kind, "found");
  const claim = store.claim(due);
  assert.ok(claim);
  store.apply(claim, visible, due);
  assert.equal(store.job(attempt)?.status, "succeeded");
  assert.equal(store.attempt(attempt)?.status, "succeeded");
  assert.equal(store.order(attempt)?.status, "filled");
  assert.equal(store.claim(due + 60_000), null);
  const raw = await simulator.inspect();
  assert.equal(raw.receipts.length, 1);
  assert.equal(raw.orders.length, 1);
  assert_fills_for_tests(store.fills(), raw.fills);
});

test("recover an accepted order after its reply drops and wait for missing terminal fills", async t => {
  const store = await setup_for_tests(t);
  const { simulator, sender, reader } = await simulator_for_tests(t);
  const { attempt, request, ref } = store.start("drop_reply");
  await assert.rejects(sender.submit_order(request));
  store.receipt(attempt, { kind: "unknown" });
  const first = store.claim();
  assert.ok(first);
  const open = await reader.get_history(ref);
  assert.equal(open.kind, "found");
  store.apply(first, open);
  assert.equal(store.order(attempt)?.status, "open");
  assert.equal(store.attempt(attempt)?.status, "succeeded");
  const initial = await simulator.inspect();
  assert.equal(initial.receipts.length, 1);
  assert.equal(initial.receipts[0]?.reply_dropped, true);
  assert.equal(store.order(attempt)?.exchange_order_id, String(initial.orders[0]?.order_id));
  assert.deepEqual(store.fills(), []);

  await simulator.fill_next(ref, { sequence: 1, quantity: request.quantity });
  const filled = await reader.get_history(ref);
  assert.equal(filled.kind, "found");
  assert.equal(filled.order.status, "filled");
  const incomplete = { ...filled, fills: [] };
  const order = store.order(attempt);
  const order_id = order?.id, observation_id = order?.last_observation_id;
  assert.ok(typeof order_id === "string" && typeof observation_id === "string");
  const [fill] = filled.fills;
  assert.ok(fill);
  store.txn(() => store.db.prepare(`INSERT INTO fills (id,account_id,exchange_namespace,exchange_fill_id,order_id,
    origin_session_id,attribution_source,price,quantity,observation_id,executed_at,recorded_at)
    VALUES (?,?,'different_namespace',?,?,?,'exchange',?,?,?,?,?)`).run(randomUUID(), account, fill.fill_id, order_id,
      store.session.session_ref, fill.price, fill.quantity, observation_id, fill.executed_at_ms, now));
  let due = due_for_tests(store, attempt);
  for (let count = 0; count < 2; count++) {
    const claim = store.claim(due);
    assert.ok(claim);
    store.apply(claim, incomplete, due);
    assert.equal(store.order(attempt)?.status, "filled");
    assert.equal(store.job(attempt)?.status, "queued");
    assert.match(String(store.job(attempt)?.error_json), /fill_history_incomplete/);
    assert.deepEqual(store.fills(), []);
    due = due_for_tests(store, attempt);
  }
  assert.equal(store.notices().filter(row => String(row.dedupe_key).endsWith(":manual_review")).length, 1);

  await store.reopen();
  const final = store.claim(due);
  assert.ok(final);
  store.apply(final, filled, due);
  assert.equal(store.job(attempt)?.status, "succeeded");
  const raw = await simulator.inspect();
  assert.equal(raw.receipts.length, 1);
  assert.equal(raw.orders.length, 1);
  assert_fills_for_tests(store.fills(), raw.fills);
});

test("append late submission results without rewinding the order or repeating notices", async t => {
  const store = await setup_for_tests(t);
  const { simulator, sender, reader } = await simulator_for_tests(t);
  const { attempt, request, ref } = store.start("partial_fill");
  const accepted = await sender.submit_order(request);
  assert.equal(accepted.kind, "accepted");
  const first = store.claim();
  assert.ok(first);
  store.apply(first, { kind: "unknown", observed_at_ms: now });
  assert.equal(store.attempt(attempt)?.status, "response_lost");
  store.receipt(attempt, { kind: "unknown" });
  const due = due_for_tests(store, attempt);
  const second = store.claim(due);
  assert.ok(second);
  const partial = await reader.get_history(ref);
  assert.equal(partial.kind, "found");
  store.apply(second, partial, due);
  const order = store.order(attempt), settled = store.attempt(attempt), notices = store.notices();

  store.receipt(attempt, accepted, due);
  store.receipt(attempt, accepted, due);
  store.receipt(attempt, { kind: "pending" }, due);
  store.receipt(attempt, { kind: "unknown" }, due);
  assert.deepEqual(store.order(attempt), order);
  assert.deepEqual(store.attempt(attempt), settled);
  assert.deepEqual(store.notices(), notices);
  const receipts = store.db.prepare(`SELECT json_extract(content_json,'$.kind') kind FROM context_records
    WHERE kind='receipt' AND source='simulator:submission' AND json_extract(scope_json,'$.attempt_ref')=? ORDER BY rowid`)
    .all(attempt);
  assert.deepEqual(receipts.map(row => row.kind), ["unknown", "accepted", "pending"]);
  const raw = await simulator.inspect();
  assert.equal(raw.receipts.length, 1);
  assert_fills_for_tests(store.fills(), raw.fills);
});

test("reject wrong account, native-order collisions and conflicting fill facts without replacing settled observations", async t => {
  const store = await setup_for_tests(t);
  const { sender, reader } = await simulator_for_tests(t);
  const first = store.start("partial_fill");
  const other = store.start();
  const receipt = await sender.submit_order(first.request);
  assert.equal(receipt.kind, "accepted");
  const history = await reader.get_history(first.ref);
  assert.equal(history.kind, "found");
  store.receipt(first.attempt, receipt);
  store.receipt(other.attempt, receipt);
  assert.equal(store.order(other.attempt), undefined);
  const first_claim = store.claim();
  const second_claim = store.claim();
  assert.ok(first_claim && second_claim);
  const mine = first_claim.attempt_ref === first.attempt ? first_claim : second_claim;
  const theirs = mine === first_claim ? second_claim : first_claim;
  store.apply(theirs, { ...history, order: { ...history.order, account_id: "sim-demo-empty" } });
  assert.equal(store.order(other.attempt), undefined);
  store.apply(mine, history);
  const original_order = store.order(first.attempt);
  const original_fills = store.fills();
  const due = due_for_tests(store, first.attempt);
  const other_due = due_for_tests(store, other.attempt);
  const other_claim = store.claim(other_due);
  assert.equal(other_claim?.attempt_ref, other.attempt);
  const next = store.claim(due);
  assert.equal(next?.attempt_ref, first.attempt);
  assert.ok(next);
  const [fill, ...rest] = history.fills;
  assert.ok(fill);
  store.apply(next, { ...history, fills: [{ ...fill, price: "999" }, ...rest] }, due);
  assert.deepEqual(store.order(first.attempt), original_order);
  assert.deepEqual(store.fills(), original_fills);
  assert.equal(store.attempt(first.attempt)?.status, "succeeded");
  assert.match(String(store.job(first.attempt)?.error_json), /fill_identity_conflict/);
  assert.equal(store.notices().filter(row => String(row.dedupe_key).endsWith(":manual_review")).length, 2);
});

test("refuse missing read authorization and recover a durable claim after restoration", async t => {
  const store = await setup_for_tests(t);
  const { simulator, sender, reader } = await simulator_for_tests(t);
  const { attempt, request, ref } = store.start("partial_fill");
  assert.equal((await sender.submit_order(request)).kind, "accepted");
  const claim = store.claim();
  assert.ok(claim);
  const feedback = await reader.get_history(ref);
  assert.equal(feedback.kind, "found");
  store.db.prepare(`UPDATE accounts SET read_authorization_json='{"revoked":true}' WHERE id=?`).run(account);
  store.apply(claim, feedback);
  assert.equal(store.order(attempt), undefined);
  assert.deepEqual(store.fills(), []);
  assert.match(String(store.job(attempt)?.error_json), /read_authorization_unavailable/);
  assert.equal(store.claim(due_for_tests(store, attempt)), null);
  assert.equal(store.notices().length, 1);
  assert.equal(store.job(`send-${attempt}`)?.claim_generation, 0);

  await store.reopen();
  store.db.prepare(`UPDATE accounts SET read_authorization_json='{}' WHERE id=?`).run(account);
  const due = due_for_tests(store, attempt);
  const recovered = store.claim(due);
  assert.ok(recovered);
  assert.ok(recovered.generation > claim.generation);
  store.apply(claim, feedback, due);
  assert.equal(store.order(attempt), undefined);
  store.apply(recovered, feedback, due);
  const raw = await simulator.inspect();
  assert.equal(raw.receipts.length, 1);
  assert_fills_for_tests(store.fills(), raw.fills);
});

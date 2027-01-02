import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { z } from "zod";
import { parse_exchange_observation, type ObservationEnvelope } from "../../src/adapters/exchanges/hyperliquid/observations.js";
import { order_intent } from "../../src/contracts/order-proposals.js";
import { merge_replay_facts } from "../../src/trading/hyperliquid-facts.js";
import { account_scope } from "../../src/adapters/exchanges/hyperliquid/scope.js";
import { initialize_connection, run_transaction } from "../../src/store/db-connection.js";
import { session_operations } from "../../src/tool_runtime/session.js";
import { create_hyperliquid_replay_core, type ReplaySender } from "../../src/trading/hyperliquid-execution.js";
import { create_hyperliquid_replay_reconciler } from "../../src/trading/hyperliquid-reconciliation.js";
import { prepare_replay_action, type ReplayRequest } from "../../src/trading/hyperliquid-replay.js";
import { create_replay_session_for_tests, open_replay_for_tests } from "./hyperliquid-fixture.js";
import { market, native_fill, native_order, other_address, shared_oid, wire_json } from "./hyperliquid-replay.js";

function get_scope(request: ReplayRequest) {
  const { account_ref, ...identity } = request.account;
  return account_scope.parse({ ...identity, account_id: account_ref });
}

function feedback(request: ReplayRequest, at: number, remaining: string, fills: object[], updated = at): ObservationEnvelope[] {
  const scope = get_scope(request);
  const meta = { scope, market, observed_at_ms: Date.now() };
  const order = native_order({ timestamp: at, cloid: request.client_order_id, sz: remaining });
  return [
    { ...meta, source: "rest_order_status", lookup: { kind: "cloid", value: request.client_order_id },
      text: wire_json({ status: "order", order: { order, status: remaining === "0" ? "filled" : "open", statusTimestamp: updated } }) },
    { ...meta, source: "rest_fills", aggregate_by_time: false, text: wire_json(fills) },
    { ...meta, source: "ws_fills", aggregate_by_time: false, text: wire_json({ channel: "userFills",
      data: { user: scope.external_account_id, fills } }) },
  ];
}

function create_sender_for_tests(db: DatabaseSync, fixture: ReturnType<typeof create_replay_session_for_tests>,
  submit_order: ReplaySender["submit_order"]) {
  return create_hyperliquid_replay_core({ db, ...fixture.route, run_binding_work: fixture.run_binding_work, transport: { submit_order } });
}

async function dispatch_for_tests(db: DatabaseSync, index: 0 | 1 = 0, acknowledge = false) {
  const fixture = create_replay_session_for_tests(db, index);
  const item = fixture.approve_for_tests();
  const requests: ReplayRequest[] = [];
  const core = create_sender_for_tests(db, fixture, async request => {
    requests.push(request);
    if (!acknowledge) throw new Error("lost");
    return { origin: get_scope(request), reply: { kind: "response", status: 200, text: wire_json({ status: "ok",
      response: { type: "order", data: { statuses: [{ filled: { oid: shared_oid, totalSz: "1", avgPx: "1891.4" } }] } } }) } };
  });
  const result = await core.submit_approved_item(item);
  assert.equal(result.kind, "unresolved");
  assert.equal(requests.length, 1);
  const [request] = requests;
  assert.ok(request);
  const at = z.int().parse(db.prepare("SELECT sent_at FROM order_attempts WHERE item_id=?").get(item)?.sent_at);
  return { fixture, item, request, at, attempt_ref: result.attempt_ref };
}

test("a reopened database reconciles a lost reply by cloid, without core, a second send or duplicate fills", async t => {
  const dir = mkdtempSync(resolve(".hyperliquid-restart-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = resolve(dir, "orders.db");
  const first = new DatabaseSync(path);
  await initialize_connection(first, 500);
  const { fixture, item, request, at, attempt_ref } = await dispatch_for_tests(first);
  first.close();
  using db = new DatabaseSync(path);
  await initialize_connection(db, 500);
  let extra_sends = 0;
  const restarted = create_sender_for_tests(db, fixture, async () => { extra_sends++; throw new Error(); });
  assert.deepEqual(await restarted.submit_approved_item(item), { kind: "duplicate", attempt_ref });
  const fill = native_fill({ time: at, sz: "0.4" });
  const partial = feedback(request, at, "0.6", [fill]);
  let batch: ObservationEnvelope[] = [{ scope: get_scope(request), source: "rest_order_status", market,
    observed_at_ms: Date.now(), lookup: { kind: "cloid", value: request.client_order_id }, text: '{"status":"unknownOid"}' }];
  const reads: unknown[] = [];
  const reconciler = create_hyperliquid_replay_reconciler({ db, account: fixture.route.account,
    reader: { async get_observations(query) { reads.push({ ...query, transaction: db.isTransaction }); return batch; } } });
  assert.equal(await reconciler.reconcile_submission(), "unknown");
  assert.deepEqual(reads, [{ scope: get_scope(request), market, lookup: { kind: "cloid", value: request.client_order_id }, transaction: false }]);
  assert.equal(db.prepare("SELECT status FROM order_attempts").get()?.status, "response_lost");
  batch = partial;
  assert.equal(await reconciler.reconcile_submission(attempt_ref), "pending");
  assert.equal(await reconciler.reconcile_submission(attempt_ref), "pending");
  assert.deepEqual({ ...db.prepare("SELECT status,revision,price,quantity,filled_quantity FROM orders").get() },
    { status: "partially_filled", revision: 1, price: "1900", quantity: "1", filled_quantity: "0.4" });
  const later = Math.max(at + 1, Date.now());
  const last = native_fill({ time: later, sz: "0.6", tid: 21 });
  batch = feedback(request, at, "0", [], later);
  assert.equal(await reconciler.reconcile_submission(attempt_ref), "pending");
  batch = partial;
  assert.equal(await reconciler.reconcile_submission(attempt_ref), "pending");
  assert.equal(db.prepare("SELECT status FROM orders").get()?.status, "filled");
  batch = feedback(request, at, "0", [last, fill, last], later);
  assert.equal(await reconciler.reconcile_submission(attempt_ref), "complete");
  assert.equal(await reconciler.reconcile_submission(attempt_ref), "idle");
  const rows = db.prepare(`SELECT f.exchange_fill_id,f.price,f.quantity,f.fee,f.fee_asset,f.revision,f.attribution_source,
    o.exchange_order_id,o.status,o.revision order_revision,a.status attempt_status,j.status job_status,
    r.source order_source,c.source fill_source,json_extract(c.scope_json,'$.binding_ref') binding
    FROM fills f JOIN orders o ON f.order_id=o.id AND o.account_id=f.account_id AND o.origin_session_id=f.origin_session_id
    JOIN order_attempts a ON o.attempt_id=a.id AND o.origin_session_id=a.session_id JOIN jobs j ON j.attempt_id=a.id
    JOIN context_records r ON r.id=o.last_observation_id AND r.account_id=o.account_id
    JOIN context_records c ON c.id=f.observation_id AND c.account_id=f.account_id AND c.session_id=f.origin_session_id
    WHERE a.id=? ORDER BY f.executed_at`).all(attempt_ref);
  assert.deepEqual(rows.map(row => ({ ...row })), [fill, last].map(entry => ({ exchange_fill_id: `ETH:${entry.time}:${entry.tid}`,
    price: "1891.4", quantity: entry.sz, fee: "-0.000001", fee_asset: "USDC", revision: 1, attribution_source: "submission",
    exchange_order_id: String(shared_oid), status: "filled", order_revision: 2, attempt_status: "succeeded", job_status: "succeeded",
    order_source: "hyperliquid:replay:rest_order_status", fill_source: "hyperliquid:replay:rest_fills", binding: fixture.binding.binding_ref })));
  assert.equal(db.prepare("SELECT count(*) n FROM fills").get()?.n, 2);
  assert.equal(db.prepare("SELECT status FROM proposal_items WHERE id=?").get(item)?.status, "executing");
  assert.equal(extra_sends, 0);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
});

test("a WS fill before order history stays unassigned until its original order is verified", async () => {
  using db = open_replay_for_tests();
  const { fixture, request, attempt_ref, at, item } = await dispatch_for_tests(db);
  const frames = feedback(request, at, "0", [native_fill({ time: at, sz: "1" })]);
  const retry = (batch: ObservationEnvelope[]) => create_hyperliquid_replay_reconciler({ db, account: fixture.route.account,
    reader: { async get_observations() { return batch; } } }).reconcile_submission(attempt_ref);
  assert.equal(await retry(frames.slice(2)), "unknown");
  assert.equal(await retry(frames.slice(2)), "unknown");
  assert.equal(db.prepare("SELECT count(*) n FROM fills").get()?.n, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM orders").get()?.n, 0);
  assert.equal(await retry(frames.slice(0, 1)), "complete");
  assert.deepEqual({ ...db.prepare(`SELECT f.quantity,f.origin_session_id,c.source FROM fills f
    JOIN context_records c ON c.id=f.observation_id`).get() }, { quantity: "1", origin_session_id: fixture.binding.session_ref,
    source: "hyperliquid:replay:ws_fills" });
  const core = create_sender_for_tests(db, fixture, async () => { throw new Error(); });
  assert.equal(core.complete_reconciled_items(), 1);
  assert.equal(core.complete_reconciled_items(), 0);
  assert.equal(db.prepare("SELECT status FROM proposal_items WHERE id=?").get(item)?.status, "completed");
});

test("read grants fence the query and the write, including revoke and regrant inside a read", async () => {
  using db = open_replay_for_tests();
  const { fixture, request, attempt_ref, at } = await dispatch_for_tests(db, 0, true);
  assert.equal(db.prepare("SELECT count(*) n FROM fills").get()?.n, 0);
  const { account } = fixture.route;
  let calls = 0;
  const reader = { async get_observations() {
    calls++;
    fixture.authorize("revoke", 1);
    fixture.authorize("grant", 2);
    return feedback(request, at, "0", [native_fill({ time: at, sz: "1" })]);
  } };
  const wrong = create_hyperliquid_replay_reconciler({ db, account: { ...account, external_account_id: other_address }, reader });
  assert.equal(await wrong.reconcile_submission(attempt_ref), "unauthorized");
  assert.equal(calls, 0);
  const worker = create_hyperliquid_replay_reconciler({ db, account, reader });
  assert.equal(await worker.reconcile_submission(attempt_ref), "unauthorized");
  fixture.authorize("revoke", 3);
  assert.equal(await worker.reconcile_submission(attempt_ref), "unauthorized");
  assert.equal(calls, 1);
  assert.equal(db.prepare("SELECT count(*) n FROM orders").get()?.n, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM fills").get()?.n, 0);
});

test("a committed running attempt survives a missing receipt and an expired read lease after unbinding", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const dir = mkdtempSync(resolve(".hyperliquid-lost-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = resolve(dir, "replay.db");
  const original = new DatabaseSync(path);
  await initialize_connection(original, 500);
  const fixture = create_replay_session_for_tests(original);
  const item = fixture.approve_for_tests();
  const sent: ReplayRequest[] = [];
  const at = Date.now();
  const sender = create_sender_for_tests(original, fixture, async request => {
    sent.push(request);
    fixture.confirm({ kind: "account_unbind", binding_ref: fixture.binding.binding_ref });
    original.close();
    throw new Error("core stopped");
  });
  await assert.rejects(sender.submit_approved_item(item), /not open|closed/i);
  using db = new DatabaseSync(path);
  await initialize_connection(db, 500);
  assert.deepEqual({ ...db.prepare("SELECT status,receipt_record_id FROM order_attempts").get() },
    { status: "running", receipt_record_id: null });
  run_transaction(db, "write", 1, undefined, () => session_operations.release_binding.run(db,
    { binding: fixture.binding, exited: 1, instance: crypto.randomUUID(), now: Date.now() }));
  assert.equal(db.prepare("SELECT status FROM account_bindings").get()?.status, "closed");
  const restart = create_sender_for_tests(db, fixture, async request => { sent.push(request); throw new Error(); });
  assert.equal((await restart.submit_approved_item(item)).kind, "duplicate");
  assert.equal(sent.length, 1);
  const [request] = sent;
  assert.ok(request);
  const stalled = Promise.withResolvers<ObservationEnvelope[]>();
  const reader = create_hyperliquid_replay_reconciler({ db, account: fixture.route.account,
    reader: { get_observations: () => stalled.promise } });
  const old = reader.reconcile_submission();
  t.mock.timers.tick(15_001);
  const takeover = create_hyperliquid_replay_reconciler({ db, account: fixture.route.account,
    reader: { async get_observations() { return feedback(request, at, "0", [native_fill({ time: at, sz: "1" })]); } } });
  assert.equal(await takeover.reconcile_submission(), "complete");
  stalled.resolve([]);
  assert.equal(await old, "idle");
  assert.equal(db.prepare("SELECT status FROM order_attempts").get()?.status, "succeeded");
  assert.equal(db.prepare("SELECT count(*) n FROM fills").get()?.n, 1);
  assert.equal(db.prepare("SELECT count(*) n FROM order_attempts").get()?.n, 1);
});

test("a late send failure and an overlapping reader cannot undo a verified outcome", async () => {
  using db = open_replay_for_tests();
  const fixture = create_replay_session_for_tests(db);
  const item = fixture.approve_for_tests();
  const sent = Promise.withResolvers<ReplayRequest>();
  const lost = Promise.withResolvers<never>();
  const core = create_sender_for_tests(db, fixture, async request => { sent.resolve(request); return lost.promise; });
  const running = core.submit_approved_item(item);
  const request = await sent.promise;
  const at = Date.now();
  const wait = Promise.withResolvers<ObservationEnvelope[]>();
  const worker = create_hyperliquid_replay_reconciler({ db, account: fixture.route.account,
    reader: { get_observations: () => wait.promise } });
  const read = worker.reconcile_submission();
  assert.equal(await worker.reconcile_submission(), "idle");
  wait.resolve(feedback(request, at, "0", [native_fill({ time: at, sz: "1" })]));
  assert.equal(await read, "complete");
  const before = db.prepare("SELECT status,revision,receipt_record_id FROM order_attempts").get();
  assert.equal(before?.status, "succeeded");
  assert.equal(core.complete_reconciled_items(), 0);
  lost.reject(new Error("timeout"));
  await running;
  assert.deepEqual(db.prepare("SELECT status,revision,receipt_record_id FROM order_attempts").get(), before);
  assert.equal(db.prepare("SELECT count(*) n FROM fills").get()?.n, 1);
  assert.equal(core.complete_reconciled_items(), 1);
  assert.equal(db.prepare("SELECT status FROM proposal_items WHERE id=?").get(item)?.status, "completed");
});

for (const delivery of ["early", "late"]) {
  test(`a conflicting submission ID with ${delivery} receipt keeps the verified fill and blocks completion`, async t => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const dir = mkdtempSync(resolve(".hyperliquid-conflict-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const path = resolve(dir, "orders.db");
    using db = new DatabaseSync(path);
    await initialize_connection(db, 500);
    const fixture = create_replay_session_for_tests(db);
    const item = fixture.approve_for_tests();
    const sent = Promise.withResolvers<ReplayRequest>();
    const release = Promise.withResolvers<void>();
    let sends = 0;
    const core = create_sender_for_tests(db, fixture, async request => {
      sends++;
      sent.resolve(request);
      if (delivery === "late") await release.promise;
      return { origin: get_scope(request), reply: { kind: "response", status: 200, text: wire_json({ status: "ok",
        response: { type: "order", data: { statuses: [{ filled: { oid: 29, totalSz: "1", avgPx: "1891.4" } }] } } }) } };
    });
    const running = core.submit_approved_item(item);
    const request = await Promise.race([sent.promise, running.then(() => { throw new Error("Expected one submission"); })]);
    const at = Date.now();
    const observations = feedback(request, at, "0", [native_fill({ time: at, sz: "1" })]);
    let completed_before_receipt = 0;
    if (delivery === "late") {
      try {
        using read_db = new DatabaseSync(path);
        await initialize_connection(read_db, 500);
        const reader = create_hyperliquid_replay_reconciler({ db: read_db, account: fixture.route.account,
          reader: { async get_observations() { return observations; } } });
        assert.equal(await reader.reconcile_submission(), "complete");
        completed_before_receipt = Number(core.complete_reconciled_items());
      } finally {
        release.resolve();
      }
    }
    const result = await running;
    assert.equal(result.kind, "unresolved");
    using reopened = new DatabaseSync(path);
    await initialize_connection(reopened, 500);
    const worker = create_hyperliquid_replay_reconciler({ db: reopened, account: fixture.route.account,
      reader: { async get_observations() { return observations; } } });
    if (delivery === "early") assert.equal(await worker.reconcile_submission(result.attempt_ref), "conflict");
    const attempt = reopened.prepare(`SELECT a.status,a.reconciliation_outcome,a.manual_review_requested_at,j.status job_status,
      json_extract(j.error_json,'$.reason') reason FROM order_attempts a JOIN jobs j ON j.attempt_id=a.id WHERE a.id=?`)
      .get(result.attempt_ref);
    assert.deepEqual({ ...attempt }, { status: "succeeded", reconciliation_outcome: "succeeded", manual_review_requested_at: at,
      job_status: "queued", reason: "conflict" });
    assert.deepEqual(reopened.prepare(`SELECT o.exchange_order_id,o.status,f.quantity FROM orders o JOIN fills f ON f.order_id=o.id`)
      .all().map(row => ({ ...row })), [{ exchange_order_id: String(shared_oid), status: "filled", quantity: "1" }]);
    assert.equal(reopened.prepare(`SELECT json_extract(content_json,'$.reports[0].state.exchange_order_id') oid FROM context_records
      WHERE source='hyperliquid:replay:submission'`).get()?.oid, "29");
    const inspect = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", "--import", "tsx", "src/cli/main.ts",
      "inspect", "--execution", "--db", path], { cwd: resolve(import.meta.dirname, "../.."), encoding: "utf8",
      env: { HOME: dir, TMPDIR: dir, TSX_DISABLE_CACHE: "1" }, timeout: 10_000, killSignal: "SIGKILL" });
    assert.ifError(inspect.error);
    assert.equal(inspect.status, 0, inspect.stderr);
    assert.partialDeepStrictEqual(JSON.parse(inspect.stdout), { execution: {
      order_attempts: { succeeded: 1, unknown: 0, manual_review_requested: 1 },
      jobs: { reconcile_order: { queued: 1, succeeded: 0 } }, orders: { filled: 1 }, fills: { total: 1 },
    } });
    assert.equal(await worker.reconcile_submission(result.attempt_ref), "conflict");
    assert.equal(reopened.prepare("SELECT count(*) n FROM context_records WHERE source='hyperliquid:replay:manual_review'").get()?.n, 1);
    assert.equal(completed_before_receipt, 0);
    assert.equal(core.complete_reconciled_items(), 0);
    assert.equal(reopened.prepare("SELECT status FROM proposal_items WHERE id=?").get(item)?.status, "executing");
    assert.deepEqual(await core.submit_approved_item(item), { kind: "duplicate", attempt_ref: result.attempt_ref });
    assert.equal(sends, 1);
  });
}

test("valid replay history cannot bind fill observations from another account or network", async () => {
  using db = open_replay_for_tests();
  const { fixture, request, attempt_ref, at, item } = await dispatch_for_tests(db);
  const prepared = prepare_replay_action(db, request, item, order_intent.parse(fixture.intent));
  assert.ok(prepared);
  const scope = { ...fixture.binding, attempt_ref, client_order_id: request.client_order_id };
  const [history, fills] = feedback(request, at, "0", [native_fill({ time: at, sz: "1" })])
    .map(entry => parse_exchange_observation(prepared.account.scope, entry));
  assert.ok(history && fills?.kind === "fills");
  for (const change of [{ external_account_id: other_address }, { network: "testnet" }, { account_id: crypto.randomUUID() }]) {
    const foreign = account_scope.parse({ ...fills.scope, ...change });
    for (const batch of [fills.fills, []]) {
      const observations = [history, { ...fills, scope: foreign, fills: batch }];
      run_transaction(db, "write", 1, undefined, () => {
        assert.equal(merge_replay_facts(db, scope, prepared, observations, at, Date.now()).kind, "conflict");
      });
      assert.equal(db.prepare("SELECT count(*) n FROM orders").get()?.n, 0);
      assert.equal(db.prepare("SELECT count(*) n FROM fills").get()?.n, 0);
    }
  }
});

test("a mismatched order id or conflicting fill never overwrites evidence or advances the order", async () => {
  using db = open_replay_for_tests();
  const { fixture, request, attempt_ref, at } = await dispatch_for_tests(db, 0, true);
  const fill = native_fill({ time: at, sz: "0.4" });
  const snapshot = feedback(request, at, "0.6", [fill]);
  let batch = snapshot;
  const worker = create_hyperliquid_replay_reconciler({ db, account: fixture.route.account,
    reader: { async get_observations() { return batch; } } });
  assert.equal(await worker.reconcile_submission(attempt_ref), "pending");
  batch = snapshot.map(entry => ({ ...entry, text: entry.text.replaceAll(String(shared_oid), "29") }));
  assert.equal(await worker.reconcile_submission(attempt_ref), "conflict");
  assert.deepEqual(db.prepare("SELECT exchange_order_id FROM orders").all().map(row => row.exchange_order_id), [String(shared_oid)]);
  batch = feedback(request, at, "0", [{ ...fill, fee: "0.01" }, native_fill({ time: at, sz: "0.6", tid: 11 })], Date.now());
  assert.equal(await worker.reconcile_submission(attempt_ref), "conflict");
  assert.deepEqual({ ...db.prepare("SELECT status,revision FROM orders").get() }, { status: "partially_filled", revision: 1 });
  assert.deepEqual(db.prepare("SELECT fee FROM fills").all().map(row => row.fee), ["-0.000001"]);
  assert.equal(db.prepare("SELECT count(*) n FROM context_records WHERE source='hyperliquid:replay:manual_review'").get()?.n, 1);
});

for (const delivery of ["early", "late", "lost", "conflicting"]) {
  test(`a separately approved cancel preserves parent fills with ${delivery} feedback`, async t => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const lost = delivery === "lost";
    const dir = mkdtempSync(resolve(".hyperliquid-cancel-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const path = resolve(dir, "orders.db");
    using db = new DatabaseSync(path);
    await initialize_connection(db, 500);
    const { fixture, request, at, attempt_ref } = await dispatch_for_tests(db);
    const { account } = fixture.route;
    const fill = native_fill({ time: at, sz: "0.4" });
    const partial = feedback(request, at, "0.6", [fill]);
    const worker = create_hyperliquid_replay_reconciler({ db, account, reader: { async get_observations() { return partial; } } });
    assert.equal(await worker.reconcile_submission(), "pending");
    const order_ref = z.uuid().parse(db.prepare("SELECT id FROM orders").get()?.id);
    const item = fixture.approve_for_tests({ action: "cancel", binding_ref: fixture.binding.binding_ref,
      account_ref: account.account_ref, order_ref, reason: "Replay remainder" });
    const queries: unknown[] = [];
    const conflicting = delivery === "conflicting";
    const final_at = at + 1;
    const last_fill = native_fill({ time: final_at, sz: "0.2", tid: 21 });
    const fills = [last_fill, fill, conflicting ? { ...last_fill, fee: "0.01" } : last_fill];
    const check = create_hyperliquid_replay_reconciler({ db, account, reader: { async get_observations(query) {
      queries.push(query.lookup);
      const [, ...details] = feedback(request, at, "0.4", fills);
      return [{ ...query, observed_at_ms: Date.now(), source: "rest_order_status", text: wire_json({ status: "order",
        order: { order: native_order({ timestamp: at, cloid: request.client_order_id, sz: "0.4" }),
          status: "canceled", statusTimestamp: final_at } }) }, ...details];
    } } });
    const calls: string[] = [];
    const arrived = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const sender = create_sender_for_tests(db, fixture, async cancel => {
      calls.push(cancel.action_json);
      arrived.resolve();
      if (delivery === "late") await release.promise;
      if (lost) throw new Error();
      return { origin: get_scope(cancel), reply: { kind: "response", status: 200,
        text: wire_json({ status: "ok", response: { type: "cancel", data: { statuses: ["success"] } } }) } };
    });
    const outcome = sender.submit_approved_item(item);
    await Promise.race([arrived.promise, outcome]);
    assert.equal(db.prepare("SELECT status FROM orders").get()?.status, "partially_filled");
    t.mock.timers.tick(1);
    if (delivery === "late") {
      try {
        assert.equal(await check.reconcile_submission(), "unknown");
        assert.deepEqual(queries.splice(0), [{ kind: "oid", value: String(shared_oid) }]);
        assert.equal(db.prepare("SELECT count(*) n FROM fills").get()?.n, 2, "fills are committed before the cancel receipt");
      } finally {
        release.resolve();
      }
    }
    const result = await outcome;
    assert.equal(result.kind, "unresolved");
    assert.equal(await check.reconcile_submission(result.attempt_ref), conflicting ? "conflict" : lost ? "unknown" : "complete");
    assert.deepEqual(queries, [{ kind: "oid", value: String(shared_oid) }]);
    assert.equal((await sender.submit_approved_item(item)).kind, "duplicate");
    assert.deepEqual(calls, [`{"type":"cancel","cancels":[{"a":4,"o":${shared_oid}}]}`]);
    using reopened = new DatabaseSync(path);
    await initialize_connection(reopened, 500);
    assert.deepEqual(reopened.prepare("SELECT id,attempt_id,status,filled_quantity FROM orders").all().map(row => ({ ...row })),
      [{ id: order_ref, attempt_id: attempt_ref, status: conflicting ? "partially_filled" : "cancelled",
        filled_quantity: conflicting ? "0.4" : "0.6" }]);
    assert.deepEqual(reopened.prepare(`SELECT f.order_id,f.quantity,json_extract(r.scope_json,'$.attempt_ref') attempt_ref
      FROM fills f JOIN context_records r ON r.id=f.observation_id ORDER BY f.executed_at`).all().map(row => ({ ...row })),
      (conflicting ? [fill] : [fill, last_fill]).map(entry => ({ order_id: order_ref, quantity: entry.sz, attempt_ref })));
    const cancel = reopened.prepare("SELECT * FROM order_attempts WHERE item_id=?").get(item);
    assert.equal(cancel?.operation_key, "cancel");
    assert.notEqual(cancel.client_order_id, request.client_order_id);
    assert.equal(cancel.status, lost || conflicting ? "response_lost" : "succeeded");
    if (conflicting) {
      assert.equal(cancel.manual_review_requested_at, final_at);
      return;
    }
    const parent = create_hyperliquid_replay_reconciler({ db: reopened, account, reader: { async get_observations(query) {
      assert.deepEqual(query.lookup, { kind: "cloid", value: request.client_order_id });
      return [{ ...query, observed_at_ms: Date.now(), source: "rest_order_status", text: wire_json({ status: "order",
        order: { order: native_order({ timestamp: at, cloid: request.client_order_id, sz: "0.4" }),
          status: "canceled", statusTimestamp: final_at } }) }];
    } } });
    assert.equal(await parent.reconcile_submission(attempt_ref), "complete");
    assert.equal(reopened.prepare("SELECT status FROM jobs WHERE kind='reconcile_order' AND attempt_id=?").get(attempt_ref)?.status, "succeeded");
    t.mock.timers.tick(1);
    const next = fixture.approve_for_tests();
    let placements = 0;
    const core = create_sender_for_tests(db, fixture, async () => { placements++; throw new Error("lost reply"); });
    assert.equal((await core.submit_approved_item(next)).kind, lost ? "blocked" : "unresolved");
    assert.equal(placements, lost ? 0 : 1);
  });
}

test("a cancelled replay order needs all individual fills for its final remainder", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  for (const remainder of ["1", "0.6", "0"]) {
    using db = open_replay_for_tests();
    const { fixture, request, at, attempt_ref } = await dispatch_for_tests(db);
    const fills: object[] = [];
    const worker = create_hyperliquid_replay_reconciler({ db, account: fixture.route.account, reader: {
      async get_observations(query) {
        const [, ...details] = feedback(request, at, remainder, fills);
        return [{ ...query, observed_at_ms: Date.now(), source: "rest_order_status", text: wire_json({ status: "order",
          order: { order: native_order({ timestamp: at, cloid: request.client_order_id, sz: remainder }),
            status: "canceled", statusTimestamp: at } }) }, ...details];
      },
    } });
    if (remainder === "0") {
      assert.equal(await worker.reconcile_submission(attempt_ref), "pending");
      assert.equal(db.prepare("SELECT filled_quantity FROM orders").get()?.filled_quantity, null);
      continue;
    }
    if (remainder === "0.6") {
      assert.equal(await worker.reconcile_submission(attempt_ref), "pending");
      assert.equal(db.prepare("SELECT count(*) n FROM fills").get()?.n, 0);
      fills.push(native_fill({ time: at, sz: "0.4" }));
    }
    assert.equal(await worker.reconcile_submission(attempt_ref), "complete");
    assert.equal(await worker.reconcile_submission(attempt_ref), "idle");
    assert.equal(db.prepare("SELECT count(*) n FROM fills").get()?.n, fills.length);
  }
});

test("two replay accounts share one signer, never their native orders or fills", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  using db = open_replay_for_tests();
  const a = await dispatch_for_tests(db, 0);
  const b = await dispatch_for_tests(db, 1);
  assert.equal(b.request.nonce, a.request.nonce + 1);
  assert.equal(db.prepare("SELECT count(*) n FROM signer_nonces").get()?.n, 1);
  const rows = Array.from({ length: 50 }, (_, tid) => native_fill({ time: a.at, tid, sz: "0.02" }));
  const start = performance.now();
  for (const entry of [a, b]) {
    const worker = create_hyperliquid_replay_reconciler({ db, account: entry.fixture.route.account,
      reader: { async get_observations() {
        const frames = feedback(entry.request, entry.at, "0", rows);
        return entry === a ? frames : frames.reverse();
      } } });
    assert.equal(await worker.reconcile_submission(), "complete");
  }
  const elapsed = performance.now() - start;
  assert.equal(db.prepare("SELECT count(*) n FROM orders").get()?.n, 2);
  assert.equal(db.prepare("SELECT count(*) n FROM fills").get()?.n, 100);
  for (const entry of [a, b]) {
    const facts = db.prepare(`SELECT f.exchange_fill_id,f.price,f.quantity,f.fee,r.source,o.attempt_id
      FROM fills f JOIN orders o ON o.id=f.order_id AND o.account_id=f.account_id AND o.origin_session_id=f.origin_session_id
      JOIN context_records r ON r.id=f.observation_id AND r.session_id=f.origin_session_id AND r.account_id=f.account_id
      WHERE f.account_id=? AND f.origin_session_id=? AND o.exchange_order_id=? ORDER BY f.exchange_fill_id`)
      .all(entry.request.account.account_ref, entry.fixture.binding.session_ref, String(shared_oid));
    assert.deepEqual(facts.map(f => ({ ...f })), rows.map(fill => `ETH:${entry.at}:${fill.tid}`).sort().map(exchange_fill_id => ({
      exchange_fill_id, price: "1891.4", quantity: "0.02", fee: "-0.000001", attempt_id: entry.attempt_ref,
      source: entry === a ? "hyperliquid:replay:rest_fills" : "hyperliquid:replay:ws_fills" })));
  }
  t.diagnostic(`pairs=100 orders=2 fills=100 elapsed_ms=${elapsed.toFixed(3)}`);
});

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { create_simulator_sender } from "../../src/adapters/exchanges/simulator/client.js";
import type { Submission } from "../../src/adapters/exchanges/simulator/protocol.js";
import type { SessionInput } from "../../src/contracts/session.js";
import { connect_database } from "../../src/store/db-client.js";
import { initialize_connection, run_transaction } from "../../src/store/db-connection.js";
import type { DbOperations } from "../../src/store/db-operations.js";
import { DatabaseError } from "../../src/store/db-protocol.js";
import { record_proposal_decision, seal_proposal_view } from "../../src/trading/proposal-views.js";
import { run_entry_for_tests, wait_for_for_tests } from "../scenarios/core-fixture.js";
import { create_reader_for_tests, create_simulator_for_tests } from "../scenarios/simulator/fixture.js";

const account = "demo-open";

function approve_item_for_tests(db: DatabaseSync, session: SessionInput, kind: "account_bind" | "order") {
  const proposal = randomUUID(), item = randomUUID(), view = randomUUID(), decision = randomUUID();
  db.prepare("INSERT INTO proposals (id,session_id,status,created_at) VALUES (?,?,'presented',?)")
    .run(proposal, session.session_ref, session.now);
  db.prepare(`INSERT INTO proposal_items (id,proposal_id,session_id,system_id,account_id,kind,intent_json,
    schema_version,status,created_at) VALUES (?,?,?,?,?,?,'{}',1,'proposed',?)`)
    .run(item, proposal, session.session_ref, session.system_ref, account, kind, session.now);
  seal_proposal_view(db, session, proposal, view, 1, {}, [item], {}, []);
  record_proposal_decision(db, session, { view_ref: view, decision: "approve", item_refs: [item] }, proposal,
    [item], { decision_ref: decision, state: "approved" }, decision);
  db.prepare("UPDATE proposal_items SET status='approved',approval_decision_id=?,approved_view_id=? WHERE id=?")
    .run(decision, view, item);
  return item;
}

async function queue_reconciliation_for_tests(path: string) {
  using db = new DatabaseSync(path);
  await initialize_connection(db, 500);
  const now = Date.now();
  const attempt = randomUUID(), binding = randomUUID(), calculation = randomUUID();
  const ref = { account_id: `sim-${account}`, client_order_id: `synthetic-${attempt}` };
  const submission = { ...ref, quantity: "10.00", fault: "partial_fill", fill_quantities: ["1.25", "2.00"] } satisfies Submission;
  const session: SessionInput = {
    session_ref: randomUUID(), scope_ref: randomUUID(), system_ref: randomUUID(), input_ref: randomUUID(),
    version_ref: null, seq: 1, now, channel: "http",
  };
  run_transaction(db, "write", 1, undefined, () => {
    db.prepare("INSERT INTO accounts VALUES (?,'backpack','synthetic',?,'disabled','{}','{}',1,?)").run(account, account, now);
    db.prepare("INSERT INTO trading_systems VALUES (?,'Reconciliation','draft',?,?)").run(session.system_ref, now, now);
    db.prepare(`INSERT INTO trading_sessions (id,system_id,status,route_json,schema_version,created_at)
      VALUES (?,?,'active','{"channel":"http"}',1,?)`).run(session.session_ref, session.system_ref, now);
    db.prepare("INSERT INTO conversation_scopes VALUES (?,'session',?,?)").run(session.scope_ref, session.session_ref, now);
    db.prepare(`INSERT INTO inbox_events (id,scope_id,source,source_event_id,kind,seq,payload_json,principal_json,
      schema_version,received_at,semantic_status) VALUES (?,?,'http',?,'user_message',1,'{}','{}',1,?,'pending')`)
      .run(session.input_ref, session.scope_ref, session.input_ref, now);
    const binding_item = approve_item_for_tests(db, session, "account_bind");
    db.prepare(`INSERT INTO account_bindings (id,account_id,session_id,approval_item_id,binding_generation,status,opened_at)
      VALUES (?,?,?,?,1,'active',?)`).run(binding, account, session.session_ref, binding_item, now);
    const item = approve_item_for_tests(db, session, "order");
    db.prepare(`INSERT INTO context_records (id,kind,session_id,account_id,scope_json,source,revision,content_json,
      schema_version,created_at) VALUES (?,'calculation',?,?,'{}','test',1,'{}',1,?)`)
      .run(calculation, session.session_ref, account, now);
    db.prepare(`INSERT INTO order_attempts (id,item_id,account_id,session_id,binding_id,client_order_id,operation_key,
      request_json,calculation_record_id,status,schema_version,created_at,sent_at) VALUES (?,?,?,?,?,?,'place',?,?,'running',1,?,?)`)
      .run(attempt, item, account, session.session_ref, binding, ref.client_order_id, JSON.stringify(submission), calculation, now, now);
    const add_job = db.prepare(`INSERT INTO jobs (id,kind,scope_id,item_id,attempt_id,dedupe_key,payload_json,schema_version,
      status,available_at,max_attempts,created_at) VALUES (?,?,?,?,?,?,'{}',1,'queued',?,2,?)`);
    add_job.run(attempt, "reconcile_order", session.scope_ref, item, attempt, `reconcile_order:${attempt}`, now, now);
    add_job.run(`send-${attempt}`, "submit_order", session.scope_ref, item, attempt, `submit_order:${item}`, now, now);
  });
  return { attempt, ref, submission };
}

function create_reconciler_fixture_for_tests(t: TestContext) {
  const directory = mkdtempSync(join(import.meta.dirname, ".reconciler-"));
  const path = join(directory, "reconciliation.sqlite");
  const processes = new Set<ReturnType<typeof run_entry_for_tests>>();
  t.after(async () => {
    for (const { child } of processes) child.kill("SIGTERM");
    const timeout = setTimeout(() => {
      for (const { child } of processes) child.kill("SIGKILL");
    }, 3000);
    await Promise.allSettled([...processes].map(proc => proc.finished));
    clearTimeout(timeout);
    rmSync(directory, { recursive: true, force: true });
  });
  return {
    path,
    launch(access: { port: number; token: string }, extra: NodeJS.ProcessEnv = {}) {
      const proc = run_entry_for_tests("src/bootstrap/main.ts", ["--roles=reconciler"], {
        HRAFN_DB_PATH: path, HRAFN_SIM_READ_PORT: String(access.port), HRAFN_SIM_READ_TOKEN: access.token, ...extra,
      });
      processes.add(proc);
      void proc.finished.then(() => processes.delete(proc), () => processes.delete(proc));
      return proc;
    },
  };
}

test("the standalone reconciler denies a send token and records cancelled history with both fills using read access", { timeout: 15_000 }, async t => {
  const fixture = create_reconciler_fixture_for_tests(t);
  const simulator = await create_simulator_for_tests();
  t.after(() => simulator.dispose());
  const { attempt, ref, submission } = await queue_reconciliation_for_tests(fixture.path);
  const { send_access, read_access } = await simulator.start();
  const accepted = await create_simulator_sender(send_access).submit_order(submission);
  assert.equal(accepted.kind, "accepted");
  await simulator.cancel_remaining(ref);
  const snapshot = await simulator.inspect();
  assert.equal(snapshot.receipts.length, 1);
  const raw = await create_reader_for_tests(read_access).get_history(ref);
  assert.equal(raw.kind, "found");
  assert.equal(raw.order.status, "cancelled");
  assert.equal(raw.order.remaining_quantity, "0");
  assert.equal(raw.fills.length, 2);

  using db = new DatabaseSync(fixture.path, { readOnly: true });
  const job = db.prepare("SELECT status,claim_generation,error_json FROM jobs WHERE id=?");
  const attempt_state = db.prepare(`SELECT status,reconciliation_outcome,manual_review_requested_at
    FROM order_attempts WHERE id=?`);
  const reviews = db.prepare(`SELECT content_json FROM context_records WHERE source='simulator:manual_review'
    AND json_extract(scope_json,'$.attempt_ref')=?`);
  const notices = db.prepare("SELECT dedupe_key FROM outbox_messages ORDER BY dedupe_key");
  const denied_reason = '{"reason":"read_authorization_unavailable"}';
  for (const claim_generation of [1, 2]) {
    const denied = await fixture.launch(send_access).finished;
    assert.equal(denied.status, 1);
    assert.match(denied.stderr, /reconciler: simulator read authorization denied/);
    assert.ok(!denied.stderr.includes(send_access.token));
    assert.deepEqual({ ...job.get(attempt) }, { status: "queued", claim_generation, error_json: denied_reason });
    assert.equal(db.prepare("SELECT count(*) AS n FROM orders").get()?.n, 0);
    assert.equal(db.prepare("SELECT count(*) AS n FROM fills").get()?.n, 0);
    const pending = attempt_state.get(attempt);
    assert.equal(pending?.status, "response_lost");
    assert.equal(pending.reconciliation_outcome, "unknown");
    assert.equal(typeof pending.manual_review_requested_at, "number");
    assert.deepEqual(reviews.all(attempt).map(row => row.content_json), [denied_reason]);
    assert.deepEqual(notices.all().map(row => row.dedupe_key), [`reconcile_order:${attempt}:manual_review`]);
  }

  const reconciler = fixture.launch(read_access, {
    HRAFN_SIM_SEND_PORT: String(send_access.port), HRAFN_SIM_SEND_TOKEN: send_access.token,
  });
  await wait_for_for_tests(() => job.get(attempt)?.status === "succeeded");
  assert.match(reconciler.stdout, /"kind":"reconciler_ready"/);
  assert.deepEqual({ ...job.get(attempt) }, { status: "succeeded", claim_generation: 3, error_json: null });
  assert.equal(attempt_state.get(attempt)?.reconciliation_outcome, "succeeded");
  assert.deepEqual({ ...job.get(`send-${attempt}`) }, { status: "queued", claim_generation: 0, error_json: null });
  assert.deepEqual(reviews.all(attempt).map(row => row.content_json), [denied_reason]);
  assert.deepEqual(notices.all().map(row => row.dedupe_key), [
    `reconcile_order:${attempt}:cancelled:${raw.order.cumulative_filled}`, `reconcile_order:${attempt}:manual_review`,
  ]);
  const order = db.prepare(`SELECT o.status,o.exchange_order_id,o.filled_quantity,r.content_json FROM orders o
    JOIN context_records r ON r.id=o.last_observation_id WHERE o.attempt_id=?`).get(attempt);
  assert.equal(order?.status, "cancelled");
  assert.equal(order.exchange_order_id, String(accepted.order_id));
  assert.equal(order.filled_quantity, raw.order.cumulative_filled);
  assert.ok(typeof order.content_json === "string");
  assert.deepEqual(JSON.parse(order.content_json).order, raw.order);
  const fills = db.prepare(`SELECT exchange_fill_id AS fill_id,quantity,price,executed_at AS executed_at_ms
    FROM fills ORDER BY exchange_fill_id`).all().map(row => ({ ...row }));
  assert.deepEqual(fills, raw.fills);
  assert.deepEqual(await simulator.inspect(), snapshot);

  assert.ok(reconciler.child.kill("SIGTERM"));
  const stopped = await reconciler.finished;
  assert.equal(stopped.status, 0, stopped.stderr);
  assert.equal(stopped.signal, null);
});

for (const [status, name] of [
  [403, "an /events 403 blocks backfill even when history is available"],
  [503, "503 on both read endpoints keeps the reconciliation pending"],
] satisfies [number, string][]) {
  test(name, { timeout: 15_000 }, async t => {
    const fixture = create_reconciler_fixture_for_tests(t);
    const simulator = await create_simulator_for_tests();
    t.after(() => simulator.dispose());
    const { attempt, ref, submission } = await queue_reconciliation_for_tests(fixture.path);
    const { send_access, read_access } = await simulator.start();
    assert.equal((await create_simulator_sender(send_access).submit_order(submission)).kind, "accepted");
    const reader = create_reader_for_tests(read_access);
    const history = await reader.get_history(ref);
    assert.equal(history.kind, "found");

    const token = randomUUID();
    const requests: string[] = [];
    const server = createServer((req, res) => {
      requests.push(`${req.method} ${req.url}`);
      if (req.headers.authorization !== `Bearer ${token}`) return res.writeHead(401).end();
      if (requests.length > 2) return;
      if (req.url?.startsWith("/history?") && status === 403) {
        return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(history));
      }
      return res.writeHead(status).end();
    });
    server.listen(0, "127.0.0.1");
    t.after(() => { server.closeAllConnections(); server.close(); });
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const reconciler = fixture.launch({ port: address.port, token });
    using db = new DatabaseSync(fixture.path, { readOnly: true });
    const job = db.prepare("SELECT status,error_json FROM jobs WHERE id=?");
    const reason = status === 403 ? "read_authorization_unavailable" : "history_unknown";
    if (status === 403) {
      const denied = await reconciler.finished;
      assert.equal(denied.status, 1);
      assert.match(denied.stderr, /reconciler: simulator read authorization denied/);
      assert.deepEqual({ ...job.get(attempt) }, { status: "queued", error_json: JSON.stringify({ reason }) });
    } else {
      await wait_for_for_tests(() => job.get(attempt)?.status === "queued" && job.get(attempt)?.error_json !== null);
      assert.equal(job.get(attempt)?.error_json, JSON.stringify({ reason }));
      assert.ok(reconciler.child.kill("SIGTERM"));
      const stopped = await reconciler.finished;
      assert.equal(stopped.status, 0, stopped.stderr);
      assert.doesNotMatch(stopped.stderr, /authorization denied/);
    }
    const query = new URLSearchParams(ref);
    assert.deepEqual(requests.slice(0, 2), [`GET /history?${query}`, `GET /events?${query}`]);
    assert.equal(db.prepare("SELECT count(*) AS n FROM orders").get()?.n, 0);
    assert.equal(db.prepare("SELECT count(*) AS n FROM fills").get()?.n, 0);
    const reviews = db.prepare("SELECT content_json FROM context_records WHERE source='simulator:manual_review'").all();
    assert.deepEqual(reviews.map(row => row.content_json), status === 403 ? [JSON.stringify({ reason })] : []);
  });
}

test("terminating the dispatcher closes an in-flight history query and the database Worker", { timeout: 10_000 }, async t => {
  const fixture = create_reconciler_fixture_for_tests(t);
  const { attempt, ref } = await queue_reconciliation_for_tests(fixture.path);
  const token = randomUUID();
  const started = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  const requests: { method: string | undefined; url: string | undefined; authorization: string | undefined }[] = [];
  const server = createServer((req, res) => {
    requests.push({ method: req.method, url: req.url, authorization: req.headers.authorization });
    res.once("close", () => closed.resolve());
    started.resolve();
  });
  server.listen(0, "127.0.0.1");
  t.after(() => { server.closeAllConnections(); server.close(); });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const reconciler = fixture.launch({ port: address.port, token });
  await Promise.race([started.promise, reconciler.finished.then(result => assert.fail(result.stderr))]);
  assert.deepEqual(requests, [{ method: "GET", url: `/history?${new URLSearchParams(ref)}`, authorization: `Bearer ${token}` }]);
  using db = new DatabaseSync(fixture.path, { timeout: 0 });
  db.exec("BEGIN IMMEDIATE; ROLLBACK");
  assert.ok(reconciler.child.kill("SIGTERM"));
  const [stopped] = await Promise.all([reconciler.finished, closed.promise]);
  assert.equal(stopped.status, 0, stopped.stderr);
  assert.equal(stopped.signal, null);
  assert.equal(requests.length, 1);
  db.exec("BEGIN IMMEDIATE; ROLLBACK");
  const job = db.prepare("SELECT status,claim_generation FROM jobs WHERE id=?").get(attempt);
  assert.equal(job?.claim_generation, 1);
  assert.ok(job.status === "running" || job.status === "queued");
  assert.equal(db.prepare("SELECT count(*) AS n FROM orders").get()?.n, 0);
});

test("the reconciliation Worker rejects general database, dispatch and SQL operations", async t => {
  const { path } = create_reconciler_fixture_for_tests(t);
  const worker = new URL("../../src/bootstrap/reconcile-worker.ts", import.meta.url);
  const db = await connect_database<DbOperations>(worker, path, {});
  try {
    assert.equal(await db.execute("claim_reconciliation", { owner: randomUUID(), now: Date.now() }), null);
    for (const operation of ["get_database_info", "claim_scope_work", "get_next_submission", "prepare_submission", "start_submission", "execute_sql"]) {
      await assert.rejects(db.execute(operation, undefined), error => error instanceof DatabaseError
        && error.failure.kind === "operation" && error.message === "Unknown database operation");
    }
  } finally {
    await db.close();
  }
});

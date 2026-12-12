import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { advance_run } from "../../src/agent/loop.js";
import { record_inbound_event } from "../../src/runtime/ingress.js";
import { run_claim, type RunClaim } from "../../src/runtime/run_lifecycle.js";
import { open_database } from "../../src/store/db.js";
import { event, general } from "./ingress-fixtures.js";
import { complete_input_for_tests, create_session_for_tests, create_stepper_for_tests, model, reply } from "./run-fixtures.js";

const worker = { lease_owner: "agent", lease_ms: 60_000 };

async function open_scope_database_for_tests(t: TestContext, scopes: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "hrafn-run-process-"));
  const path = join(dir, "state.sqlite");
  const db = await open_database(path);
  const sql = new DatabaseSync(path, { timeout: 5000 });
  t.after(async () => {
    if (sql.isOpen) sql.close();
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  sql.exec("PRAGMA foreign_keys=ON; PRAGMA recursive_triggers=ON; PRAGMA synchronous=FULL; BEGIN IMMEDIATE");
  for (const scope of scopes) create_session_for_tests(sql, scope);
  sql.exec("COMMIT");
  for (const scope_ref of scopes) {
    const receipt = await record_inbound_event(db, { ...general, scope_ref }, { ...event, source_event_id: `first-${scope_ref}` });
    assert.equal(receipt.kind, "accepted");
    assert.equal(receipt.seq, 1);
  }
  return { path, db, sql };
}

function fork_worker_for_tests(t: TestContext, path: string, mode: "interrupt" | "receive") {
  const child = fork(new URL("./run-process.ts", import.meta.url), [path, mode], {
    execArgv: ["--import", "tsx"], env: {}, stdio: ["ignore", "ignore", "inherit", "ipc"],
  });
  const exit = once(child, "exit");
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exit;
  });
  const receive = () => Promise.race([
    once(child, "message").then(([value]) => value),
    exit.then(([code, signal]) => { throw new Error(`Worker exited before acknowledgement: ${code ?? signal}`); }),
  ]);
  return { child, exit, receive };
}

function measure_backlog_for_tests(sql: DatabaseSync) {
  const row = sql.prepare(`SELECT count(*) AS pending,
    count(*) FILTER (WHERE NOT EXISTS (SELECT 1 FROM jobs j WHERE j.scope_id=e.scope_id
      AND j.kind='session_driver' AND j.status IN ('queued','running'))) AS missing
    FROM inbox_events e WHERE e.semantic_status='pending'`).get();
  assert.ok(row);
  assert.equal(row.missing, 0);
  assert.deepEqual(sql.prepare(`SELECT scope_id FROM agent_runs WHERE status IN ('queued','running')
    GROUP BY scope_id HAVING count(*)>1`).all(), []);
  return row.pending;
}

function verify_drained_for_tests(sql: DatabaseSync, count: number) {
  assert.equal(measure_backlog_for_tests(sql), 0);
  assert.equal(sql.prepare("SELECT count(*) AS n FROM agent_runs WHERE status<>'succeeded'").get()?.n, 0);
  assert.equal(sql.prepare(`SELECT count(*) AS n FROM jobs WHERE status<>'succeeded' OR claim_generation<>0
    OR lease_owner IS NOT NULL OR lease_expires_at IS NOT NULL`).get()?.n, 0);
  assert.equal(sql.prepare(`SELECT count(*) AS n FROM inbox_events e JOIN agent_runs r ON r.id=e.run_id
    JOIN tool_calls t ON t.input_id=e.id AND t.id=json_extract(e.processing_json,'$.tool_call_ref')
    WHERE e.semantic_status='processed' AND t.status='succeeded' AND e.incorporated_checkpoint_id IS NOT NULL`).get()?.n, count);
  assert.deepEqual(sql.prepare("PRAGMA foreign_key_check").all(), []);
  assert.equal(sql.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok");
}

test("SIGKILL between two tools resumes the original Run even without pending input", { timeout: 30_000 }, async t => {
  for (let round = 1; round <= 5; round++) {
    await t.test(`kill ${round}`, async t => {
      const { path, db, sql } = await open_scope_database_for_tests(t, ["scope"]);
      await db.close();
      sql.close();
      const { child, exit, receive } = fork_worker_for_tests(t, path, "interrupt");
      const old = run_claim.parse(await receive());
      assert.equal(child.kill("SIGKILL"), true);
      assert.deepEqual(await exit, [null, "SIGKILL"]);
      const reopened = await open_database(path);
      try {
        using snapshot = new DatabaseSync(path);
        snapshot.exec("PRAGMA foreign_keys=ON; PRAGMA recursive_triggers=ON; PRAGMA synchronous=FULL");
        const before = snapshot.prepare("SELECT * FROM checkpoints ORDER BY sequence").all();
        assert.equal(before.length, 2);
        assert.equal(measure_backlog_for_tests(snapshot), 0);
        assert.equal(snapshot.prepare("SELECT count(*) AS n FROM tool_calls").get()?.n, 1);
        await delay(Math.max(0, old.lease_expires_at_ms - Date.now() + 1));
        assert.deepEqual(await reopened.execute("scan_ready_scopes", undefined), ["scope"]);
        const claim = await reopened.execute("claim_scope_work", { scope_ref: "scope", ...worker });
        assert.ok(claim);
        assert.equal(claim.run_ref, old.run_ref);
        assert.equal(claim.claim_generation, old.claim_generation + 1);
        const step = await reopened.execute("prepare_run_step", { claim, model });
        assert.equal(step.kind, "tools");
        assert.equal(step.input_checkpoint_ref, before[0]?.id);
        assert.deepEqual(step.tools.map(tool => tool.status), ["succeeded", "unregistered"]);
        assert.deepEqual(snapshot.prepare("SELECT * FROM checkpoints ORDER BY sequence").all(), before);
        for (const stale of [old, { ...claim, claim_generation: old.claim_generation }]) {
          const binding = { claim: stale, model_call_ref: step.model_call_ref };
          await assert.rejects(reopened.execute("prepare_run_step", { claim: stale, model }), /claim/);
          await assert.rejects(reopened.execute("record_model_reply", { ...binding, reply }), /claim/);
          await assert.rejects(reopened.execute("record_step_completion", binding), /claim/);
          await assert.rejects(reopened.execute("renew_run_claim", { claim: stale, lease_ms: 500 }), /claim/);
          await assert.rejects(reopened.execute("finalize_run_if_idle", stale), /claim/);
        }
        assert.equal(await advance_run(reopened, claim, create_stepper_for_tests(snapshot)), "succeeded");
        assert.equal(snapshot.prepare("SELECT count(*) AS n FROM model_calls").get()?.n, 1);
        const after = snapshot.prepare("SELECT * FROM checkpoints ORDER BY sequence").all();
        assert.equal(after.length, 3);
        assert.deepEqual(after.slice(0, 2), before);
        assert.deepEqual(snapshot.prepare(`SELECT id,claim_generation FROM tool_calls ORDER BY claim_generation`)
          .all().map(row => [row.id, row.claim_generation]), step.tools.map((tool, index) => [tool.tool_call_ref, index + 1]));
        verify_drained_for_tests(snapshot, 1);
      } finally {
        await reopened.close();
      }
    });
  }
});

type Order = "input" | "finalize" | "race";

async function race_inputs_for_tests(t: TestContext, order: Order) {
  const scopes = Array.from({ length: 100 }, (_, i) => `scope-${i}`);
  const { path, db, sql } = await open_scope_database_for_tests(t, scopes);
  const claims: RunClaim[] = [];
  for (const scope_ref of scopes) {
    const claim = await db.execute("claim_scope_work", { ...worker, scope_ref });
    assert.ok(claim);
    await complete_input_for_tests(db, sql, claim);
    claims.push(claim);
  }
  const { child, receive, exit } = fork_worker_for_tests(t, path, "receive");
  assert.equal(await receive(), "ready");
  const inject = async () => {
    const confirmed = receive();
    child.send(scopes.toReversed());
    assert.equal(await confirmed, scopes.length);
  };
  const finish = () => Promise.all(claims.map(claim => db.execute("finalize_run_if_idle", claim)));
  const start = performance.now();
  if (order === "input") await inject();
  const [outcomes] = await Promise.all([finish(), order === "race" ? inject() : undefined]);
  if (order === "finalize") await inject();
  const injected = performance.now();
  const continued = outcomes.filter(status => status === "continue").length;
  const succeeded = outcomes.filter(status => status === "succeeded").length;
  assert.equal(continued + succeeded, scopes.length);
  if (order !== "race") assert.equal(continued, order === "input" ? scopes.length : 0);
  const pending = measure_backlog_for_tests(sql);
  assert.equal(pending, scopes.length);
  const owners = new Map<string, RunClaim>();
  for (const [i, claim] of claims.entries()) {
    if (outcomes[i] === "continue") owners.set(claim.scope.scope_ref, claim);
  }
  for (let scan = 0; scan < 2; scan++) {
    for (const scope_ref of await db.execute("scan_ready_scopes", undefined)) {
      const owner = await db.execute("claim_scope_work", { ...worker, scope_ref });
      assert.ok(owner);
      assert.ok(!owners.has(scope_ref));
      owners.set(scope_ref, owner);
    }
  }
  assert.equal(measure_backlog_for_tests(sql), scopes.length);
  assert.equal(owners.size, scopes.length);
  const stepper = create_stepper_for_tests(sql);
  const drained = await Promise.all([...owners.values()].map(claim => advance_run(db, claim, stepper)));
  assert.equal(drained.filter(outcome => outcome === "succeeded").length, scopes.length);
  const remaining = measure_backlog_for_tests(sql);
  const end = performance.now();
  assert.equal(remaining, 0);
  assert.deepEqual(await exit, [0, null]);
  await db.close();
  sql.close();
  using snapshot = new DatabaseSync(path, { readOnly: true });
  verify_drained_for_tests(snapshot, 200);
  assert.equal(snapshot.prepare("SELECT count(*) AS n FROM agent_runs").get()?.n, scopes.length + succeeded);
  assert.equal(snapshot.prepare("SELECT count(*) AS n FROM jobs").get()?.n, scopes.length + succeeded);
  const second = snapshot.prepare("SELECT run_id FROM inbox_events WHERE scope_id=? AND seq=2");
  for (const [index, claim] of claims.entries()) {
    const actual = second.get(claim.scope.scope_ref)?.run_id;
    assert.equal(actual, owners.get(claim.scope.scope_ref)?.run_ref);
    assert.equal(actual === claim.run_ref, outcomes[index] === "continue");
  }
  const sample = { order, continued, succeeded, pending, remaining,
    drain_ms: Number((end - injected).toFixed(2)), total_ms: Number((end - start).toFixed(2)) };
  t.diagnostic(JSON.stringify(sample));
  return sample;
}

test("two processes commit 100 pairs in both orders and race freely for five rounds", { timeout: 180_000 }, async t => {
  const samples: Awaited<ReturnType<typeof race_inputs_for_tests>>[] = [];
  const orders: Order[] = ["input", "finalize", "race"];
  for (let round = 1; round <= 5; round++) {
    for (const order of round % 2 ? orders : orders.toReversed()) {
      await t.test(`${order} ${round}`, async t => { samples.push(await race_inputs_for_tests(t, order)); });
    }
  }
  for (const order of orders) {
    const rows = samples.filter(row => row.order === order);
    assert.equal(rows.length, 5);
    for (const metric of ["drain_ms", "total_ms"] as const) {
      const values = rows.map(row => row[metric]).sort((a, b) => a - b);
      t.diagnostic(JSON.stringify({ order, metric, median: values[2], range: [values[0], values[4]] }));
    }
  }
});

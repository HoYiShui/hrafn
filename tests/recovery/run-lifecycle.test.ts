import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { record_inbound_event } from "../../src/runtime/ingress.js";
import { open_database } from "../../src/store/db.js";
import { event, general } from "./ingress-fixtures.js";

const worker = { scope_ref: general.scope_ref, lease_owner: "worker", lease_ms: 30_000 };

async function open_run_for_tests(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "hrafn-run-"));
  const path = join(dir, "state.sqlite");
  const db = await open_database(path);
  const peer = await open_database(path);
  const sql = new DatabaseSync(path);
  t.after(async () => {
    sql.close();
    await Promise.all([db.close(), peer.close()]);
    rmSync(dir, { recursive: true, force: true });
  });
  sql.exec(`PRAGMA foreign_keys = ON; PRAGMA recursive_triggers = ON;
    INSERT INTO conversation_scopes VALUES ('general', 'general', NULL, 0);`);
  assert.equal((await record_inbound_event(db, general, event)).kind, "accepted");
  return { db, peer, sql, path };
}

test("duplicate scans race for one claim and a missing wake is repaired", async (t) => {
  const { db, peer, sql } = await open_run_for_tests(t);
  sql.exec("UPDATE jobs SET status='cancelled', finished_at=created_at");
  for (const client of [db, peer]) assert.deepEqual(await client.execute("scan_ready_scopes", undefined), ["general"]);
  const claims = await Promise.all([db, peer].map(client => client.execute("claim_scope_work", worker)));
  assert.equal(claims.filter(Boolean).length, 1);
  const claim = claims.find(value => value !== null);
  assert.ok(claim);
  assert.equal(claim.claim_generation, 1);
  assert.deepEqual(await peer.execute("scan_ready_scopes", undefined), []);
  const renewed = await db.execute("renew_run_claim", { claim, lease_ms: 60_000 });
  assert.ok(renewed.lease_expires_at_ms > claim.lease_expires_at_ms);
  assert.equal(renewed.claim_generation, claim.claim_generation);
  for (const stale of [claim, { ...renewed, lease_owner: "other" }]) {
    await assert.rejects(peer.execute("finalize_run_if_idle", stale), /claim/);
    await assert.rejects(peer.execute("renew_run_claim", { claim: stale, lease_ms: 10_000 }), /claim/);
  }
  assert.equal(sql.prepare("SELECT count(*) AS n FROM agent_runs").get()?.n, 1);
  assert.equal(sql.prepare("SELECT count(*) AS n FROM jobs WHERE status='running' AND claim_generation=0").get()?.n, 1);
});

test("expiry is checked after acquiring the write lock, even with the same owner", async (t) => {
  const { db, peer, sql } = await open_run_for_tests(t);
  sql.exec(`INSERT INTO agent_runs (id,scope_id,status,created_at) VALUES ('queued','general','queued',0)`);
  const claim = await db.execute("claim_scope_work", { ...worker, lease_ms: 100 });
  assert.ok(claim);
  assert.equal(claim.run_ref, "queued");
  sql.exec("BEGIN IMMEDIATE");
  const late = db.execute("finalize_run_if_idle", claim);
  await new Promise(resolve => setTimeout(resolve, 130));
  sql.exec("COMMIT");
  await assert.rejects(late, /claim/);
  await assert.rejects(db.execute("renew_run_claim", { claim, lease_ms: 1_000 }), /claim/);
  assert.deepEqual(await peer.execute("scan_ready_scopes", undefined), ["general"]);
  const resumed = await peer.execute("claim_scope_work", worker);
  assert.ok(resumed);
  assert.equal(resumed.run_ref, claim.run_ref);
  assert.equal(resumed.claim_generation, 2);
  await assert.rejects(db.execute("finalize_run_if_idle", { ...resumed, claim_generation: claim.claim_generation }), /claim/);
  assert.equal(await db.execute("finalize_run_if_idle", resumed), "continue");
});

test("clock rollback and a failed driver write cannot split Run completion", async (t) => {
  const { db, sql } = await open_run_for_tests(t);
  const claim = await db.execute("claim_scope_work", worker);
  assert.ok(claim);
  sql.exec(`UPDATE jobs SET created_at=created_at+3600000;
    UPDATE agent_runs SET created_at=created_at+3600000;
    UPDATE inbox_events SET semantic_status='processed',processing_json='{}',processed_at=received_at;
    CREATE TRIGGER reject_finish_for_tests BEFORE UPDATE ON jobs BEGIN SELECT RAISE(ABORT,'stop finish'); END;`);
  await assert.rejects(db.execute("finalize_run_if_idle", claim), /stop finish/);
  assert.equal(sql.prepare("SELECT status FROM agent_runs").get()?.status, "running");
  sql.exec("DROP TRIGGER reject_finish_for_tests");
  assert.equal(await db.execute("finalize_run_if_idle", claim), "succeeded");
  for (const table of ["jobs", "agent_runs"]) {
    assert.equal(sql.prepare(`SELECT finished_at>=created_at AS ok FROM ${table}`).get()?.ok, 1);
  }
  assert.equal(await db.execute("claim_scope_work", worker), null);
});

for (const first of ["input", "finalize"]) {
  test(`${first} commits first and the next input retains a live driver`, async (t) => {
    const { db, peer, sql } = await open_run_for_tests(t);
    const claim = await db.execute("claim_scope_work", worker);
    assert.ok(claim);
    assert.equal(sql.prepare("SELECT run_id FROM inbox_events").get()?.run_id, null);
    sql.exec(`UPDATE inbox_events SET semantic_status='processed', processed_at=received_at,
      processing_json='{"kind":"no_reply","reason":"already_addressed"}' WHERE seq=1`);
    const receive = () => record_inbound_event(peer, general, { ...event, source_event_id: "next" });
    if (first === "input") assert.equal((await receive()).kind, "accepted");
    const outcome = await db.execute("finalize_run_if_idle", claim);
    if (first === "finalize") assert.equal((await receive()).kind, "accepted");
    assert.equal(outcome, first === "input" ? "continue" : "succeeded");
    const next = await peer.execute("claim_scope_work", worker);
    if (first === "input") assert.equal(next, null);
    else {
      assert.ok(next);
      assert.notEqual(next.run_ref, claim.run_ref);
      assert.equal(sql.prepare("SELECT status FROM agent_runs WHERE id=?").get(claim.run_ref)?.status, "succeeded");
      await assert.rejects(db.execute("finalize_run_if_idle", claim), /claim/);
    }
    const owner = next ?? claim;
    assert.deepEqual(sql.prepare(`SELECT run_id, claim_generation, lease_owner FROM jobs
      WHERE status IN ('queued','running')`).all().map(row => ({ ...row })), [
      { run_id: owner.run_ref, claim_generation: 0, lease_owner: null },
    ]);
    assert.equal(sql.prepare("SELECT run_id FROM inbox_events WHERE seq=2").get()?.run_id, null);
    assert.equal(await db.execute("finalize_run_if_idle", owner), "continue");
  });
}

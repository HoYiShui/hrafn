import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { get_inbound_receipt, record_inbound_event, type InboundReceipt, type IngressAuthorization } from "../../src/runtime/ingress.js";
import { open_database } from "../../src/store/db.js";
import { initialize_connection } from "../../src/store/db-connection.js";
import { event, general } from "./ingress-fixtures.js";

const session = { ...general, scope_ref: "session-scope" };
const other_user = { ...general, principal: { ...general.principal, id: "another-user" } };

async function seed_inbox_for_tests(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "hrafn-inbox-test-"));
  const path = join(dir, "inbox.sqlite");
  const clients = new Set<ReturnType<typeof open_database>>();
  let closing = false;
  let sql: DatabaseSync | undefined;
  t.after(async () => {
    closing = true;
    try {
      if (sql?.isOpen) sql.close();
      const opened = await Promise.allSettled(clients);
      await Promise.all(opened.map(result => result.status === "fulfilled" ? result.value.close() : undefined));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  const open = async () => {
    assert.ok(!closing, "Cannot reopen a disposed inbox fixture");
    // A timeout can start cleanup while the database worker is still starting.
    const opening = open_database(path);
    clients.add(opening);
    const client = await opening;
    assert.ok(!closing, "Inbox fixture closed while opening the database");
    return client;
  };
  sql = new DatabaseSync(path);
  await initialize_connection(sql, 5000);
  sql.exec(`INSERT INTO conversation_scopes VALUES ('general', 'general', NULL, 0);
    INSERT INTO trading_systems VALUES ('system', 'Synthetic', 'draft', 0, 0);
    INSERT INTO trading_sessions (id, system_id, status, route_json, schema_version, created_at)
    VALUES ('session', 'system', 'active', '{}', 1, 0);
    INSERT INTO conversation_scopes VALUES ('session-scope', 'session', 'session', 0);`);
  return { path, sql, open };
}

async function open_inbox_for_tests(t: TestContext) {
  const fixture = await seed_inbox_for_tests(t);
  return { ...fixture, db: await fixture.open() };
}

test("receipts survive equivalent redelivery and sequence each scope independently", async (t) => {
  const { db, sql } = await open_inbox_for_tests(t);
  const receipt = await record_inbound_event(db, general, event, { received_at: 100 });
  assert.equal(receipt.kind, "accepted");
  assert.equal(receipt.seq, 1);
  assert.deepEqual(await get_inbound_receipt(db, general, event.source_event_id), receipt);
  assert.deepEqual(await record_inbound_event(db, general, {
    ...event, payload_json: ' { "meta": { "z": 2, "a": 1 }, "text": "hello" } ',
  }, { received_at: 200 }), receipt);
  const next = await record_inbound_event(db, general, { ...event, source_event_id: "second" });
  assert.equal(next.kind, "accepted");
  assert.equal(next.seq, 2);
  assert.notEqual(next.event_ref, receipt.event_ref);
  const routed = await record_inbound_event(db, session, { ...event, source_event_id: "third" });
  assert.equal(routed.kind, "accepted");
  assert.equal(routed.seq, 1);
  assert.deepEqual(await get_inbound_receipt(db, session, "third"), routed);
  assert.deepEqual(sql.prepare(`SELECT scope_id, seq, run_id, semantic_status
    FROM inbox_events ORDER BY scope_id, seq`).all().map((row) => ({ ...row })), [
    { scope_id: "general", seq: 1, run_id: null, semantic_status: "pending" },
    { scope_id: "general", seq: 2, run_id: null, semantic_status: "pending" },
    { scope_id: "session-scope", seq: 1, run_id: null, semantic_status: "pending" },
  ]);
  assert.deepEqual({ ...sql.prepare(`SELECT source, source_event_id, principal_json, received_at
    FROM inbox_events WHERE id = ?`).get(receipt.event_ref) }, {
    source: general.source, source_event_id: event.source_event_id,
    principal_json: JSON.stringify(general.principal), received_at: 100,
  });
  const service: IngressAuthorization = {
    source: "synthetic-watch", scope_ref: general.scope_ref, principal: { kind: "service", id: "sample-watch" },
  };
  const watched = await record_inbound_event(db, service, { ...event, kind: "watch" });
  assert.equal(watched.kind, "accepted");
  assert.equal(watched.seq, 3);
  assert.deepEqual(await get_inbound_receipt(db, service, event.source_event_id), watched);
  assert.equal(sql.prepare("SELECT count(*) AS count FROM jobs WHERE kind = 'session_driver' AND status = 'queued'").get()?.count, 2);
});

test("ingress rejects unauthenticated and self-authorizing input without writes", async (t) => {
  const { db, sql } = await open_inbox_for_tests(t);
  const denied = { kind: "rejected", reason: "unauthorized" };
  const invalid = { kind: "rejected", reason: "invalid_payload" };
  const missing = { kind: "not_found" };
  assert.deepEqual(await record_inbound_event(db, null, { ...event, authorization: general }), denied);
  assert.deepEqual(await record_inbound_event(db, general, { ...event, scope_ref: session.scope_ref }), invalid);
  assert.deepEqual(await record_inbound_event(db, general, { ...event, principal: general.principal }), invalid);
  assert.deepEqual(await record_inbound_event(db, general, { ...event, authorized: true }), invalid);
  assert.deepEqual(await record_inbound_event(db, general, { ...event, source: "self-claimed" }), invalid);
  assert.deepEqual(await record_inbound_event(db, general, { ...event, kind: "watch" }), denied);
  assert.deepEqual(await record_inbound_event(db, general, { ...event, payload_json: "invalid JSON" }), invalid);
  for (const field of ["principal", "authorization", "authorized", "source", "source_event_id", "scope_ref"]) {
    const payload_json = JSON.stringify({ text: "synthetic", [field]: "claimed" });
    assert.deepEqual(await record_inbound_event(db, general, { ...event, payload_json }), invalid, field);
  }
  assert.deepEqual(await record_inbound_event(db, { ...general, scope_ref: "missing" }, event), denied);
  assert.deepEqual(await get_inbound_receipt(db, null, event.source_event_id), denied);
  assert.equal(sql.prepare("SELECT count(*) AS count FROM inbox_events").get()?.count, 0);
  assert.equal(sql.prepare("SELECT count(*) AS count FROM jobs").get()?.count, 0);

  const receipt = await record_inbound_event(db, general, event);
  assert.equal(receipt.kind, "accepted");
  for (const authorization of [session, other_user, { ...general, source: "other-source" }]) {
    assert.deepEqual(await get_inbound_receipt(db, authorization, event.source_event_id), missing);
  }
  for (const authorization of [session, other_user]) {
    assert.deepEqual(await record_inbound_event(db, authorization, event), { kind: "conflict" });
  }
  for (const changed of [
    { ...event, kind: "user_callback" },
    { ...event, payload_json: '{"text":"different"}' },
    { ...event, payload_json: '{"text":"hello","meta":{"a":1,"z":2},"__proto__":null}' },
  ]) {
    assert.deepEqual(await record_inbound_event(db, general, changed), { kind: "conflict" });
  }
  assert.equal(sql.prepare("SELECT count(*) AS count FROM inbox_events").get()?.count, 1);
  assert.equal(sql.prepare("SELECT count(*) AS count FROM jobs").get()?.count, 1);
});

test("after a clock rollback a new input brings the queued driver forward without replacing it", async (t) => {
  const { db, sql, open } = await open_inbox_for_tests(t);
  const now = Date.now();
  const future = now + 3_600_000;
  assert.equal((await record_inbound_event(db, general, event, { received_at: future })).kind, "accepted");
  const original = sql.prepare("SELECT id, dedupe_key FROM jobs").get();
  await db.close();
  const reopened = await open();
  for (const received_at of [now, now + 1]) {
    const next = { ...event, source_event_id: `new-${received_at}` };
    assert.equal((await record_inbound_event(reopened, general, next, { received_at })).kind, "accepted");
  }
  const jobs = sql.prepare("SELECT id, dedupe_key, available_at, status FROM jobs").all();
  assert.deepEqual(jobs.map((row) => ({ ...row })), [{ ...original, available_at: now, status: "queued" }]);
});

test("a driver insert failure rolls back Inbox and leaves seq available", async (t) => {
  const { db, sql } = await open_inbox_for_tests(t);
  sql.exec(`CREATE TRIGGER reject_driver_for_tests BEFORE INSERT ON jobs
    BEGIN SELECT RAISE(ABORT, 'synthetic driver failure'); END;`);
  try {
    await assert.rejects(record_inbound_event(db, general, event), /synthetic driver failure/);
  } finally {
    sql.exec("DROP TRIGGER reject_driver_for_tests");
  }
  assert.deepEqual(await get_inbound_receipt(db, general, event.source_event_id), { kind: "not_found" });
  assert.equal(sql.prepare("SELECT count(*) AS count FROM inbox_events").get()?.count, 0);
  assert.equal(sql.prepare("SELECT count(*) AS count FROM jobs").get()?.count, 0);
  const recovered = await record_inbound_event(db, general, event);
  assert.equal(recovered.kind, "accepted");
  assert.equal(recovered.seq, 1);
});

test("redelivery across driver completion never reopens a job; a new event wakes the scope", async (t) => {
  const { db, sql } = await open_inbox_for_tests(t);
  const first = await record_inbound_event(db, general, event, { received_at: 100 });
  assert.equal(first.kind, "accepted");
  const original = sql.prepare("SELECT id, dedupe_key FROM jobs").get();
  sql.exec(`INSERT INTO agent_runs (id, scope_id, status, claim_generation, lease_owner, lease_expires_at, created_at, started_at)
    VALUES ('original-run', 'general', 'running', 1, 'synthetic-worker', 150, 100, 100);
    UPDATE jobs SET status = 'running', run_id = 'original-run';`);
  assert.deepEqual(await record_inbound_event(db, general, event), first);
  const second = { ...event, source_event_id: "during-run" };
  assert.equal((await record_inbound_event(db, general, second)).kind, "accepted");
  assert.equal(sql.prepare("SELECT count(*) AS count FROM jobs WHERE status = 'running'").get()?.count, 1);
  assert.equal(sql.prepare("SELECT run_id FROM inbox_events WHERE source_event_id = ?").get(second.source_event_id)?.run_id, null);

  sql.exec(`BEGIN IMMEDIATE;
    UPDATE agent_runs SET status = 'succeeded', finished_at = 150, lease_owner = NULL, lease_expires_at = NULL;
    UPDATE jobs SET status = 'succeeded', finished_at = 150;`);
  const replay = record_inbound_event(db, general, event);
  sql.exec("COMMIT");
  assert.deepEqual(await replay, first);
  assert.equal(sql.prepare("SELECT count(*) AS count FROM jobs").get()?.count, 1);
  assert.equal((await record_inbound_event(db, general, { ...event, source_event_id: "after-run" })).kind, "accepted");
  const jobs = sql.prepare("SELECT id, dedupe_key, status FROM jobs ORDER BY created_at").all().map((row) => ({ ...row }));
  assert.equal(jobs.length, 2);
  assert.deepEqual(jobs[0], { ...original, status: "succeeded" });
  assert.equal(jobs[1]?.status, "queued");
  assert.notEqual(jobs[1]?.dedupe_key, original?.dedupe_key);
});

test("Node and SQLite disagree on the value of a duplicate JSON key", () => {
  using sql = new DatabaseSync(":memory:");
  const payload = String.raw`{"text":"first","\u0074ext":"last"}`;
  assert.deepEqual(JSON.parse(payload), { text: "last" });
  assert.equal(sql.prepare("SELECT json_extract(?, '$.text') AS text").get(payload)?.text, "first");
});

test("ambiguous or malformed JSON never creates Inbox or Job rows", async (t) => {
  const { db, sql } = await open_inbox_for_tests(t);
  const invalid = { kind: "rejected", reason: "invalid_payload" };
  for (const payload_json of [
    '{"text":"A","text":"B"}',
    '{"nested":[{"text":"A","text":"B"}]}',
    String.raw`{"text":"A","\u0074ext":"B"}`,
    String.raw`{"nested":[{"💡":1,"\ud83d\udca1":2}]}`,
    String.raw`{"nested":{"":1,"":2}}`,
    String.raw`{"text":"\ud800"}`,
    String.raw`{"\udc00":"text"}`,
    '{"text":"\ud800"}',
    '{}\0{"trailing":true}',
    '{"text":"hello",}',
    '{text:"hello"}',
    '{"text":',
  ]) {
    assert.deepEqual(await record_inbound_event(db, general, { ...event, payload_json }), invalid, JSON.stringify(payload_json));
  }
  assert.deepEqual(await get_inbound_receipt(db, general, event.source_event_id), { kind: "not_found" });
  assert.equal(sql.prepare("SELECT count(*) AS count FROM inbox_events").get()?.count, 0);
  assert.equal(sql.prepare("SELECT count(*) AS count FROM jobs").get()?.count, 0);

  const payload_json = '{"text":"B","nested":[{"text":"A"},{"text":"B"}]}';
  const receipt = await record_inbound_event(db, general, { ...event, payload_json });
  assert.equal(receipt.kind, "accepted");
  assert.equal(receipt.seq, 1);
  assert.deepEqual(await record_inbound_event(db, general, {
    ...event, payload_json: '{"text":"A","text":"B","nested":[{"text":"A"},{"text":"B"}]}',
  }), invalid);
  assert.deepEqual(await record_inbound_event(db, general, {
    ...event, payload_json: String.raw`{"nested":[{"\u0074ext":"A"},{"text":"B"}],"\u0074ext":"B"}`,
  }), receipt);
  assert.deepEqual(await get_inbound_receipt(db, general, event.source_event_id), receipt);
});

test("JSON comparison and storage preserve exact large numeric tokens", async (t) => {
  const { db, sql } = await open_inbox_for_tests(t);
  const payload_json = '{"value":9007199254740992,"large":1e400}';
  const first = await record_inbound_event(db, general, { ...event, payload_json });
  assert.equal(first.kind, "accepted");
  assert.equal(sql.prepare("SELECT payload_json FROM inbox_events").get()?.payload_json, payload_json);
  assert.deepEqual(await record_inbound_event(db, general, { ...event, payload_json: '{"large":1e400,"value":9007199254740992}' }), first);
  for (const changed of [
    '{"value":9007199254740993,"large":1e400}',
    '{"value":9007199254740992,"large":2e400}',
    '{"value":"9007199254740992","large":1e400}',
  ]) {
    assert.deepEqual(await record_inbound_event(db, general, { ...event, payload_json: changed }), { kind: "conflict" });
  }
});

test("process SIGKILL leaves zero pairs before commit and one pair after commit", { timeout: 45_000 }, async (t) => {
  for (let round = 1; round <= 5; round++) {
    for (const cut of ["before_commit", "after_commit"]) {
      await t.test(`${cut} round ${round}`, { timeout: 10_000 }, async (t) => {
        const { path, sql, open } = await seed_inbox_for_tests(t);
        sql.close();
        const child = fork(new URL("./ingress-crash-process.ts", import.meta.url), [path, cut], {
          execArgv: ["--import", "tsx"], env: { TMPDIR: tmpdir() }, stdio: ["ignore", "ignore", "inherit", "ipc"],
        });
        const exit = once(child, "exit");
        t.after(async () => {
          if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
          await exit;
        });
        const [marker] = await Promise.race([
          once(child, "message"),
          exit.then(([code, signal]) => { throw new Error(`Ingress process exited before ${cut}: ${code ?? signal}`); }),
        ]);
        assert.equal(marker, cut);
        assert.equal(child.kill("SIGKILL"), true);
        assert.deepEqual(await exit, [null, "SIGKILL"]);

        const [reopened, peer] = await Promise.all([open(), open()]);
        using snapshot = new DatabaseSync(path, { readOnly: true });
        const committed = cut === "after_commit" ? 1 : 0;
        assert.equal(snapshot.prepare("SELECT count(*) AS count FROM inbox_events").get()?.count, committed);
        assert.equal(snapshot.prepare("SELECT count(*) AS count FROM jobs").get()?.count, committed);
        assert.equal(snapshot.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok");
        assert.deepEqual(snapshot.prepare("PRAGMA foreign_key_check").all(), []);
        const original = await get_inbound_receipt(reopened, general, event.source_event_id);
        if (cut === "before_commit") assert.deepEqual(original, { kind: "not_found" });
        else assert.equal(original.kind, "accepted");
        const [retry, duplicate] = await Promise.all([
          record_inbound_event(reopened, general, event),
          record_inbound_event(peer, general, event),
        ]);
        assert.equal(retry.kind, "accepted");
        assert.equal(retry.seq, 1);
        assert.deepEqual(duplicate, retry);
        if (original.kind === "accepted") assert.deepEqual(retry, original);
        assert.equal(snapshot.prepare("SELECT count(*) AS count FROM inbox_events").get()?.count, 1);
        const next = await record_inbound_event(peer, general, { ...event, source_event_id: "after-reopen" });
        assert.equal(next.kind, "accepted");
        assert.equal(next.seq, 2);
        assert.notEqual(next.event_ref, retry.event_ref);
        assert.equal(snapshot.prepare("SELECT count(*) AS count FROM inbox_events").get()?.count, 2);
        assert.equal(snapshot.prepare("SELECT count(*) AS count FROM jobs WHERE status = 'queued'").get()?.count, 1);
      });
    }
  }
});

function summarize_ms_for_tests(values: number[]) {
  const sorted = values.toSorted((a, b) => a - b);
  const low = sorted[0];
  const high = sorted.at(-1);
  const midpoint = Math.floor(sorted.length / 2);
  const middle = sorted[midpoint];
  assert.ok(low !== undefined && middle !== undefined && high !== undefined);
  const median = (middle + (sorted[(sorted.length - 1) >> 1] ?? middle)) / 2;
  return { median: Number(median.toFixed(2)), range: [Number(low.toFixed(2)), Number(high.toFixed(2))] };
}

test("20 concurrent redelivery pairs keep one live driver and every receipt through reopen", async (t) => {
  const confirmations_ms: number[] = [];
  const round_ms: number[] = [];
  for (let round = 1; round <= 5; round++) {
    await t.test(`round ${round}`, async (t) => {
      const { path, db, sql, open } = await open_inbox_for_tests(t);
      const peer = await open();
      const cases = Array.from({ length: 20 }, (_, index) => ({ ...event, source_event_id: `perf-${index}` }));
      const samples: number[] = [];
      const started = performance.now();
      const receipts = await Promise.all(cases.map(async (input, index): Promise<InboundReceipt> => {
        const confirm = async (writer: typeof db) => {
          const sent = performance.now();
          const result = await record_inbound_event(writer, general, input);
          samples.push(performance.now() - sent);
          return result;
        };
        const [first, duplicate] = await Promise.all(index % 2 === 0 ? [confirm(db), confirm(peer)] : [confirm(peer), confirm(db)]);
        assert.equal(first.kind, "accepted");
        assert.deepEqual(duplicate, first);
        return first;
      }));
      const elapsed = performance.now() - started;
      round_ms.push(elapsed);
      confirmations_ms.push(...samples);
      assert.equal(samples.length, 40);
      assert.equal(new Set(receipts.map(({ event_ref }) => event_ref)).size, 20);
      assert.deepEqual(receipts.map(({ seq }) => seq).sort((a, b) => a - b), cases.map((_, i) => i + 1));
      await Promise.all([db.close(), peer.close()]);
      sql.close();
      const reopened = await open();
      const recovered = await Promise.all(cases.map((input) => get_inbound_receipt(reopened, general, input.source_event_id)));
      assert.deepEqual(recovered, receipts);
      using snapshot = new DatabaseSync(path, { readOnly: true });
      const inbox = snapshot.prepare("SELECT count(*) AS count FROM inbox_events").get()?.count;
      const drivers = snapshot.prepare("SELECT count(*) AS count FROM jobs WHERE kind = 'session_driver' AND status IN ('queued', 'running')").get()?.count;
      assert.equal(inbox, 20);
      assert.equal(drivers, 1);
      t.diagnostic(JSON.stringify({ confirmed: samples.length, inbox, drivers, confirmation_ms: summarize_ms_for_tests(samples), elapsed_ms: Number(elapsed.toFixed(2)) }));
    });
  }
  t.diagnostic(JSON.stringify({ confirmed: confirmations_ms.length, confirmation_ms: summarize_ms_for_tests(confirmations_ms), round_ms: summarize_ms_for_tests(round_ms) }));
});

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { z } from "zod";
import { build_recap_result, recap_operations as ops } from "../../src/context/recap.js";
import type { BackgroundResultRequest } from "../../src/contracts/protocols.js";
import { outbox_operations } from "../../src/delivery/outbox-store.js";
import { connect_database } from "../../src/store/db-client.js";
import { initialize_connection, run_transaction } from "../../src/store/db-connection.js";
import { session_operations } from "../../src/tool_runtime/session.js";

type Evidence = {
  record_ref: string; revision: number; source: string; session: string; episode: string;
  account: string | null; scope?: Record<string, unknown>; content: Record<string, unknown>;
};

async function setup_for_tests(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "hrafn-recap-"));
  const path = join(dir, "recap.sqlite");
  let db = new DatabaseSync(path);
  t.after(() => { db.close(); rmSync(dir, { recursive: true }); });
  await initialize_connection(db, 500);
  function execute<R>(operation: { mode: "read" | "write"; run(db: DatabaseSync, args: unknown): R }, args: unknown) {
    return run_transaction(db, operation.mode, 1, undefined, () => operation.run(db, args));
  }
  function post(operation: object) {
    const receipt = execute(session_operations.record_session_command, { origin: { channel: "http" }, operation,
      request_id: randomUUID(), now: Date.now() });
    assert.equal(receipt.kind, "receipt");
    return z.looseObject({}).parse(JSON.parse(receipt.json).result);
  }
  const { session_ref, system_ref } = z.object({ session_ref: z.uuid(), system_ref: z.uuid() })
    .parse(post({ kind: "create", args: { name: "Synthetic recap" } }));
  const command = (command: unknown) => post({ kind: "command", session_ref, command });
  const system = command({ kind: "system_version", content: { trading_logic: "合成", entry_exit_conditions: "合成", position_management: "合成" } });
  const version = z.uuid().parse(command(system.approve).version_ref);
  const scope = z.uuid().parse(db.prepare("SELECT id FROM conversation_scopes WHERE session_id=?").get(session_ref)?.id);

  // These session-only records exercise Job recovery. Native fills are produced by episode-recap-correction.test.ts.
  function queue_recap_for_tests(adjust?: (records: { entry: Evidence; exit: Evidence; ending: Evidence }) => void) {
    const episode = randomUUID(), work = randomUUID();
    function evidence(source: string, content: object): Evidence {
      return { record_ref: randomUUID(), revision: 1, source, session: session_ref, episode, account: null,
        content: { ...content, pinned_version_ref: version, private: "other-account-detail", account_id: "demo-empty",
          route_json: "private-route", pnl: "-100.00" } };
    }
    const entry = evidence("episode:participation", { market: "BTC", side: "sell", position_effect: "increase",
      executed_at_ms: 1000, quantity: "0.1234567890123456789", price: "54000.10" });
    const exit = evidence("episode:participation", { market: "BTC", side: "buy", position_effect: "reduce",
      executed_at_ms: 2000, quantity: "0.1234567890123456789", price: "54000.20" });
    const source = ({ record_ref, revision }: Evidence) => ({ record_ref, revision });
    const ending = evidence("episode:closure", { finished_at_ms: 3000, participation: [source(entry), source(exit)] });
    ending.revision = 2;
    const participation = entry.record_ref, closure = ending.record_ref;
    const sources = [ending, entry, exit].map(source);
    const payload = { job_kind: "recap", product_kind: "recap", authorized: { episode_refs: [episode], sources, target: { kind: "create" } } };
    adjust?.({ entry, exit, ending });
    run_transaction(db, "write", 1, undefined, () => {
      const add = db.prepare(`INSERT INTO context_records (id,kind,session_id,account_id,scope_json,source,revision,
        content_json,schema_version,created_at) VALUES (?,'attribution',?,?,?,?,?,?,1,3000)`);
      for (const record of [entry, exit, ending]) {
        add.run(record.record_ref, record.session, record.account, JSON.stringify({ ...record.scope, episode_ref: record.episode }),
          record.source, record.revision, JSON.stringify(record.content));
      }
      db.prepare(`INSERT INTO trading_episodes (id,session_id,system_id,pinned_version_id,status,attribution_record_id,started_at)
        VALUES (?,?,?,?,'ongoing',?,1000)`).run(episode, session_ref, system_ref, version, participation);
      db.prepare("UPDATE trading_episodes SET status='ended',closure_record_id=?,finished_at=3000 WHERE id=?").run(closure, episode);
      db.prepare(`INSERT INTO jobs (id,kind,scope_id,dedupe_key,payload_json,schema_version,status,available_at,max_attempts,created_at)
        VALUES (?,'recap',?,?,?,1,'queued',3000,3,3000)`).run(work, scope, `recap:${episode}`, JSON.stringify(payload));
    });
    return { episode, work, participation, closure, sources };
  }
  function supersede_for_tests(id: string) {
    db.prepare(`INSERT INTO context_records (id,kind,session_id,scope_json,source,revision,content_json,schema_version,created_at,supersedes_id)
      SELECT ?,'correction',session_id,scope_json,source,revision+1,'{}',1,4000,id FROM context_records WHERE id=?`).run(randomUUID(), id);
  }
  return { get db() { return db; }, path, execute, queue_recap_for_tests, session_ref, scope, version, post, supersede_for_tests,
    async restart() { db.close(); db = new DatabaseSync(path); await initialize_connection(db, 500); } };
}

test("a recap Job produces one traceable Session recap and returns the original receipt after restart", async t => {
  const app = await setup_for_tests(t);
  const { episode, work, participation, closure, sources } = app.queue_recap_for_tests();
  const owner = randomUUID();
  assert.equal(app.execute(ops.has_recap_work, 2999), false);
  assert.equal(app.execute(ops.has_recap_work, 3000), true);
  const claim = app.execute(ops.claim_recap_work, owner);
  assert.ok(claim);
  assert.equal(claim.work_ref, work);
  assert.equal(app.execute(ops.claim_recap_work, randomUUID()), null);
  const request: BackgroundResultRequest = build_recap_result(claim);
  assert.deepEqual(build_recap_result(structuredClone(claim)), request);
  assert.equal(request.kind, "background_result");
  assert.equal(request.tool_name, "submit_background_result");
  assert.equal(request.payload.kind, "recap");
  assert.deepEqual(request.payload.episode_refs, [episode]);
  assert.deepEqual(request.payload.sources, sources);
  assert.deepEqual(request.payload.target, { kind: "create" });
  assert.ok(request.payload.content.includes(participation) && request.payload.content.includes(closure));
  assert.ok(request.payload.content.includes(app.version));
  assert.match(request.payload.content, /BTC 卖出增仓.*0\.1234567890123456789.*54000\.10/);
  assert.match(request.payload.content, /BTC 买入减仓.*0\.1234567890123456789.*54000\.20/);
  assert.doesNotMatch(request.payload.content, /输|赢|失败|盈利|亏损|-100\.00|pnl/i);
  assert.doesNotMatch(JSON.stringify(claim) + JSON.stringify(request), /other-account-detail|demo-empty|route_json/);
  const receipt = app.execute(ops.submit_background_result, { owner, request });
  assert.ok(receipt);
  await app.restart();
  assert.deepEqual(app.execute(ops.submit_background_result, { owner, request }), receipt);
  assert.equal(app.execute(ops.has_recap_work, Date.now()), false);
  using reader = new DatabaseSync(app.path, { readOnly: true });
  const results = reader.prepare(`SELECT r.id,r.account_id,r.content_json,m.id message_ref,m.status,m.content_json body,
    t.args_json,t.result_json FROM context_records r JOIN conversation_scopes c ON c.session_id=r.session_id
    JOIN jobs j ON j.scope_id=c.id AND j.status='succeeded' AND j.run_id IS NULL AND j.lease_owner IS NULL
    JOIN agent_steps s ON s.background_job_id=j.id AND s.status='succeeded' AND s.run_id IS NULL
    JOIN tool_calls t ON t.step_id=s.id AND t.status='succeeded' AND t.input_id IS NULL AND t.model_call_id IS NULL
      AND t.tool_name='submit_background_result' AND t.id=? AND t.claim_generation=j.claim_generation
    JOIN outbox_messages m ON m.scope_id=c.id AND m.dedupe_key=j.dedupe_key
    WHERE j.id=? AND r.kind='recap' AND r.session_id=?`).all(request.host.tool_call_ref, work, app.session_ref);
  assert.equal(results.length, 1);
  const [row] = results;
  assert.equal(row?.id, receipt.record_ref);
  assert.equal(row?.account_id, null);
  assert.equal(row?.message_ref, receipt.message_ref);
  assert.equal(row?.status, "sent");
  assert.deepEqual(JSON.parse(String(row?.content_json)), request.payload);
  assert.equal(row?.content_json, row?.args_json);
  assert.deepEqual(JSON.parse(String(row?.body)), { text: request.payload.content });
  assert.deepEqual(JSON.parse(String(row?.result_json)), receipt);
  assert.deepEqual(reader.prepare("SELECT target_record_id FROM context_links WHERE source_record_id=? AND relation='derived_from' AND target_record_id IS NOT NULL")
    .all(receipt.record_ref).map(r => r.target_record_id).sort(), sources.map(s => s.record_ref).sort());
  assert.equal(reader.prepare("SELECT count(*) n FROM agent_runs").get()?.n, 0);
});

test("only the current, visible participation and closure of this Session and episode can authorize a recap", async t => {
  const app = await setup_for_tests(t);
  const other = z.uuid().parse(app.post({ kind: "create", args: { name: "Other Session" } }).session_ref);
  const corrected = app.queue_recap_for_tests();
  app.supersede_for_tests(corrected.closure);
  const invalid = [
    corrected,
    app.queue_recap_for_tests(({ entry }) => { entry.account = "demo-empty"; }),
    app.queue_recap_for_tests(({ ending }) => { ending.account = "demo-empty"; }),
    app.queue_recap_for_tests(({ exit }) => { exit.account = "demo-open"; }),
    app.queue_recap_for_tests(({ exit }) => { exit.session = other; }),
    app.queue_recap_for_tests(({ entry }) => { entry.episode = randomUUID(); }),
    app.queue_recap_for_tests(({ ending }) => { ending.source = "episode:participation"; }),
    app.queue_recap_for_tests(({ exit }) => { exit.source = "discussion"; }),
    app.queue_recap_for_tests(({ entry }) => { entry.revision++; }),
    app.queue_recap_for_tests(({ exit }) => { exit.content.pinned_version_ref = randomUUID(); }),
    app.queue_recap_for_tests(({ exit }) => { exit.content.fill_ref = randomUUID(); }),
    app.queue_recap_for_tests(({ exit }) => { exit.scope = { binding_ref: randomUUID(), generation: 1 }; }),
    app.queue_recap_for_tests(({ ending, entry }) => {
      ending.content.participation = [{ record_ref: entry.record_ref, revision: entry.revision }];
    }),
  ];
  for (const { work } of invalid) {
    assert.equal(app.execute(ops.claim_recap_work, randomUUID()), null);
    assert.equal(app.db.prepare("SELECT status FROM jobs WHERE id=?").get(work)?.status, "cancelled");
  }
  assert.equal(app.db.prepare("SELECT count(*) n FROM tool_calls WHERE tool_name='submit_background_result'").get()?.n, 0);
  assert.equal(app.execute(ops.has_recap_work, Date.now()), false);
});

test("a correction between claim and submission invalidates the original authorization", async t => {
  const app = await setup_for_tests(t);
  for (const role of ["closure", "participation"] as const) {
    const job = app.queue_recap_for_tests();
    const owner = randomUUID();
    const claim = app.execute(ops.claim_recap_work, owner);
    assert.ok(claim);
    app.supersede_for_tests(job[role]);
    assert.equal(app.execute(ops.submit_background_result, { owner, request: build_recap_result(claim) }), null);
    assert.equal(app.db.prepare("SELECT status FROM jobs WHERE id=?").get(job.work)?.status, "cancelled");
    assert.equal(app.db.prepare("SELECT status FROM tool_calls WHERE id=?").get(claim.tool_call_ref)?.status, "failed");
  }
  assert.equal(app.db.prepare("SELECT count(*) n FROM context_records WHERE kind='recap'").get()?.n, 0);
  assert.equal(app.db.prepare("SELECT count(*) n FROM outbox_messages WHERE dedupe_key LIKE 'recap:%'").get()?.n, 0);
});

test("unknown trade fields are never rendered as market names, amounts or an inferred exit", async t => {
  const app = await setup_for_tests(t);
  app.queue_recap_for_tests(({ entry, exit }) => {
    entry.content.market = "ETH";
    entry.content.price = "private-details";
    exit.content.market = "sim-demo-empty";
  });
  const claim = app.execute(ops.claim_recap_work, randomUUID());
  assert.ok(claim);
  const result = build_recap_result(claim);
  assert.match(result.payload.content, /ETH 卖出增仓/);
  assert.doesNotMatch(JSON.stringify({ claim, result }), /买入减仓|private-details|sim-demo-empty|demo-empty|other-account-detail/);
});

test("an episode without displayable trade details keeps the source revisions and makes no trade inference", async t => {
  const app = await setup_for_tests(t);
  const { participation, closure } = app.queue_recap_for_tests(({ entry, exit }) => {
    delete entry.content.side;
    delete exit.content.position_effect;
  });
  const owner = randomUUID();
  const claim = app.execute(ops.claim_recap_work, owner);
  assert.ok(claim);
  const request = build_recap_result(claim);
  assert.ok(request.payload.content.includes(`${participation}（修订 1）`));
  assert.ok(request.payload.content.includes(`${closure}（修订 2）`));
  assert.doesNotMatch(request.payload.content, /买入|卖出|增仓|减仓|54000/);
  assert.ok(app.execute(ops.submit_background_result, { owner, request }));
});

test("repeated fills are counted without presenting one fill as the total", async t => {
  const app = await setup_for_tests(t);
  app.queue_recap_for_tests(({ entry, exit }) => {
    entry.content.market = "SOL";
    Object.assign(exit.content, { market: "SOL", side: "sell", position_effect: "increase" });
  });
  const claim = app.execute(ops.claim_recap_work, randomUUID());
  assert.ok(claim);
  const { payload } = build_recap_result(claim);
  assert.match(payload.content, /SOL 卖出增仓 2 笔/);
  assert.doesNotMatch(payload.content, /0\.123|54000|买入减仓/);
});

test("a failed Outbox write aborts the transaction and preserves the call for retry", async t => {
  const app = await setup_for_tests(t);
  app.queue_recap_for_tests();
  const owner = randomUUID();
  const claim = app.execute(ops.claim_recap_work, owner);
  assert.ok(claim);
  const args = { owner, request: build_recap_result(claim) };
  app.db.exec(`CREATE TEMP TRIGGER reject_outbox BEFORE INSERT ON outbox_messages BEGIN SELECT RAISE(ABORT,'interrupted'); END`);
  assert.throws(() => app.execute(ops.submit_background_result, args), { code: "ERR_SQLITE_ERROR" });
  await app.restart();
  assert.equal(app.db.prepare("SELECT count(*) n FROM context_records WHERE kind='recap'").get()?.n, 0);
  assert.equal(app.db.prepare("SELECT count(*) n FROM context_links").get()?.n, 0);
  assert.equal(app.db.prepare("SELECT status FROM tool_calls WHERE id=?").get(claim.tool_call_ref)?.status, "running");
  assert.ok(app.execute(ops.submit_background_result, args));
});

test("expiry after Outbox insertion rolls back the result and leaves the same worker able to reclaim", async t => {
  const app = await setup_for_tests(t);
  const { work } = app.queue_recap_for_tests();
  const owner = randomUUID();
  const claim = app.execute(ops.claim_recap_work, owner);
  assert.ok(claim);
  const deadline = z.int().parse(app.db.prepare("SELECT lease_expires_at FROM jobs WHERE id=?").get(work)?.lease_expires_at);
  t.mock.timers.enable({ apis: ["Date"], now: deadline - 1 });
  app.db.function("expire_lease", () => { t.mock.timers.tick(1); return null; });
  app.db.exec(`CREATE TEMP TRIGGER expire_recap AFTER INSERT ON outbox_messages BEGIN SELECT expire_lease(); END`);
  const request = build_recap_result(claim);
  assert.equal(app.execute(ops.submit_background_result, { owner, request }), null);
  assert.equal(Date.now(), deadline);
  using reader = new DatabaseSync(app.path, { readOnly: true });
  assert.equal(reader.prepare("SELECT count(*) n FROM context_records WHERE kind='recap'").get()?.n, 0);
  assert.equal(reader.prepare("SELECT count(*) n FROM context_links").get()?.n, 0);
  assert.equal(reader.prepare("SELECT count(*) n FROM outbox_messages WHERE dedupe_key LIKE 'recap:%'").get()?.n, 0);
  assert.ok(reader.prepare(`SELECT 1 FROM jobs j JOIN agent_steps s ON s.background_job_id=j.id
    JOIN tool_calls t ON t.step_id=s.id WHERE j.id=? AND j.status='running' AND s.status='running'
    AND t.status='running' AND t.result_json IS NULL`).get(work));
  assert.equal(app.execute(ops.has_recap_work, deadline), true);
  const retry = app.execute(ops.claim_recap_work, owner);
  assert.ok(retry);
  assert.equal(retry.tool_call_ref, claim.tool_call_ref);
  assert.equal(retry.claim_generation, claim.claim_generation + 1);
  assert.equal(app.execute(ops.submit_background_result, { owner, request }), null);
  assert.ok(app.execute(ops.submit_background_result, { owner, request: build_recap_result(retry) }));
});

test("two database Workers race for one claim, then submit the same call concurrently", async t => {
  const app = await setup_for_tests(t);
  const { work } = app.queue_recap_for_tests();
  const entry = new URL(`data:text/javascript,${encodeURIComponent(`
    import { parentPort, workerData } from 'node:worker_threads';
    import { serve_database } from '${new URL("../../src/store/db-service.ts", import.meta.url)}';
    import { recap_operations } from '${new URL("../../src/context/recap.ts", import.meta.url)}';
    await serve_database(parentPort, workerData, recap_operations, result => parentPort.postMessage(result));
  `)}`);
  const workers = await Promise.all([1, 2].map(() => connect_database<typeof ops>(entry, app.path, {})));
  try {
    const claims = await Promise.all(workers.map(worker => worker.execute("claim_recap_work", randomUUID())));
    const [claim, duplicate] = claims.filter(c => c !== null);
    assert.ok(claim);
    assert.equal(claim.work_ref, work);
    assert.equal(duplicate, undefined);
    const args = { owner: claim.owner, request: build_recap_result(claim) };
    const [first, second] = await Promise.all(workers.map(worker => worker.execute("submit_background_result", args)));
    assert.ok(first);
    assert.deepEqual(second, first);
    assert.equal(app.db.prepare("SELECT count(*) n FROM checkpoints WHERE background_job_id=?").get(work)?.n, 1);
    assert.equal(app.db.prepare("SELECT count(*) n FROM context_records WHERE kind='recap'").get()?.n, 1);
    assert.equal(app.db.prepare("SELECT count(*) n FROM outbox_messages WHERE dedupe_key LIKE 'recap:%'").get()?.n, 1);
  } finally {
    await Promise.all(workers.map(worker => worker.close()));
  }
});

test("reclaim resumes the checkpoint and restricts submission and receipt replay to that owner, generation, call and product", async t => {
  const app = await setup_for_tests(t);
  const { work } = app.queue_recap_for_tests();
  const original = app.execute(ops.claim_recap_work, randomUUID());
  assert.ok(original);
  await app.restart();
  const owner = randomUUID();
  assert.equal(app.execute(ops.claim_recap_work, owner), null);
  app.db.prepare("UPDATE jobs SET lease_expires_at=created_at+1 WHERE id=?").run(work);
  assert.equal(app.execute(ops.submit_background_result, { owner: original.owner, request: build_recap_result(original) }), null);
  const claim = app.execute(ops.claim_recap_work, owner);
  assert.ok(claim);
  const request = build_recap_result(claim);
  assert.equal(claim.tool_call_ref, original.tool_call_ref);
  assert.equal(claim.claim_generation, original.claim_generation + 1);
  assert.deepEqual(request.payload, build_recap_result(original).payload);
  const checkpoints = app.db.prepare(`SELECT sequence,state_json FROM checkpoints WHERE background_job_id=? ORDER BY sequence`).all(work);
  assert.deepEqual(checkpoints.map(row => [row.sequence, JSON.parse(String(row.state_json))]), [original, claim].map(c =>
    [c.claim_generation, { owner: c.owner, tool_call_ref: c.tool_call_ref }]));
  const { host, payload } = request;
  const rejected = [
    { owner: original.owner, request: build_recap_result(original) },
    { owner: original.owner, request },
    { owner, request: build_recap_result(original) },
    { owner, request: { ...request, host: { ...host, tool_call_ref: randomUUID() } } },
    { owner, request: { ...request, host: { ...host, work_ref: randomUUID() } } },
    { owner, request: { ...request, payload: { ...payload, content: "unapproved" } } },
    { owner, request: { ...request, payload: { ...payload, episode_refs: [randomUUID()] } } },
    { owner, request: { ...request, payload: { ...payload, sources: payload.sources.slice(1) } } },
  ];
  for (const invalid of rejected) assert.equal(app.execute(ops.submit_background_result, invalid), null);
  for (const invalid of [{ ...request, tool_name: "enqueue_message" }, { ...request, host: { ...host, run_ref: randomUUID() } },
    { ...request, payload: { ...payload, target: { kind: "replace", record_ref: randomUUID() } } }]) {
    assert.throws(() => app.execute(ops.submit_background_result, { owner, request: invalid }), z.ZodError);
  }
  const receipt = app.execute(ops.submit_background_result, { owner, request });
  assert.ok(receipt);
  await app.restart();
  for (const invalid of rejected) assert.equal(app.execute(ops.submit_background_result, invalid), null);
  assert.deepEqual(app.execute(ops.submit_background_result, { owner, request }), receipt);
  assert.equal(app.db.prepare("SELECT count(*) n FROM tool_calls WHERE tool_name='submit_background_result'").get()?.n, 1);
});

test("only delivery retries after rejection, and an unknown send never queues another recap", async t => {
  const app = await setup_for_tests(t);
  const target = { channel: "telegram", chat_id: "-200", topic: { kind: "topic", topic_id: "23" } };
  app.db.prepare("UPDATE trading_sessions SET route_json=? WHERE id=?").run(JSON.stringify(target), app.session_ref);
  app.queue_recap_for_tests();
  const owner = randomUUID();
  const claim = app.execute(ops.claim_recap_work, owner);
  assert.ok(claim);
  const args = { owner, request: build_recap_result(claim) };
  const receipt = app.execute(ops.submit_background_result, args);
  assert.ok(receipt);
  const now = Date.now();
  const send = app.execute(outbox_operations.claim_outbox_message, { owner, now });
  assert.ok(send);
  assert.equal(send.id, receipt.message_ref);
  assert.deepEqual(JSON.parse(send.target_snapshot_json), target);
  assert.deepEqual(JSON.parse(send.content_json), { text: args.request.payload.content });
  assert.doesNotMatch(JSON.stringify(args) + send.content_json, /chat_id|topic_id|demo-empty|other-account-detail/);
  app.execute(outbox_operations.record_outbox_outcome, { ...send, owner, now,
    outcome: { kind: "rejected", reason: "remote_rejected", retry_at: now + 1000 } });
  await app.restart();
  assert.deepEqual(app.execute(ops.submit_background_result, args), receipt);
  assert.equal(app.execute(outbox_operations.claim_outbox_message, { owner, now }), null);
  const retry = app.execute(outbox_operations.claim_outbox_message, { owner, now: now + 1000 });
  assert.equal(retry?.id, send.id);
  assert.equal(retry?.attempts, 2);
  await app.restart();
  app.execute(outbox_operations.recover_outbox, now + 2000);
  assert.deepEqual(app.execute(ops.submit_background_result, args), receipt);
  assert.equal(app.execute(ops.has_recap_work, now + 100_000), false);
  assert.equal(app.execute(outbox_operations.claim_outbox_message, { owner, now: now + 100_000 }), null);
  assert.equal(app.db.prepare("SELECT status FROM outbox_messages WHERE id=?").get(send.id)?.status, "response_lost");
  assert.equal(app.db.prepare("SELECT count(*) n FROM outbox_messages WHERE dedupe_key LIKE 'recap:%'").get()?.n, 1);
});

test("a tool from a different generation cannot be adopted on recovery", async t => {
  const app = await setup_for_tests(t);
  const { work } = app.queue_recap_for_tests();
  const claim = app.execute(ops.claim_recap_work, randomUUID());
  assert.ok(claim);
  app.db.prepare("UPDATE tool_calls SET claim_generation=claim_generation+1 WHERE id=?").run(claim.tool_call_ref);
  app.db.prepare("UPDATE jobs SET lease_expires_at=created_at+1 WHERE id=?").run(work);
  await app.restart();
  assert.equal(app.execute(ops.claim_recap_work, randomUUID()), null);
  assert.equal(app.db.prepare("SELECT status FROM jobs WHERE id=?").get(work)?.status, "cancelled");
  assert.equal(app.db.prepare("SELECT count(*) n FROM checkpoints WHERE background_job_id=?").get(work)?.n, 1);
});

test("exhausted claims close the original step and tool without blocking the next Job", async t => {
  const app = await setup_for_tests(t);
  const { work } = app.queue_recap_for_tests();
  const next = app.queue_recap_for_tests();
  const owner = randomUUID();
  for (let attempt = 1; attempt <= 3; attempt++) {
    const claim = app.execute(ops.claim_recap_work, owner);
    assert.equal(claim?.work_ref, work);
    assert.equal(claim?.claim_generation, attempt);
    app.db.prepare("UPDATE jobs SET lease_expires_at=created_at+1 WHERE id=?").run(work);
  }
  assert.equal(app.execute(ops.claim_recap_work, owner), null);
  assert.ok(app.db.prepare(`SELECT 1 FROM jobs j JOIN agent_steps s ON s.background_job_id=j.id JOIN tool_calls t ON t.step_id=s.id
    WHERE j.id=? AND j.status='dead_letter' AND j.lease_owner IS NULL AND s.status='failed' AND t.status='failed'`).get(work));
  assert.equal(app.execute(ops.claim_recap_work, owner)?.work_ref, next.work);
});

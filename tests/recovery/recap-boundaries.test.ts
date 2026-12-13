import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { z } from "zod";
import { start_session_runtime } from "../../src/bootstrap/session-runtime.js";
import { build_recap_result, recap_operations } from "../../src/context/recap.js";
import { session_command } from "../../src/contracts/session.js";
import { run_transaction } from "../../src/store/db-connection.js";
import type { SessionRequest } from "../../src/tool_runtime/session.js";

async function setup_for_tests(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "hrafn-recap-boundaries-"));
  const path = join(dir, "isolated.sqlite");
  const sessions = await start_session_runtime(path);
  const writer = new DatabaseSync(path, { timeout: 1000 });
  const reader = new DatabaseSync(path, { readOnly: true, timeout: 1000 });
  t.after(async () => {
    reader.close();
    writer.close();
    await sessions[Symbol.asyncDispose]();
    rmSync(dir, { recursive: true });
  });
  async function post(operation: SessionRequest["operation"], request_id = randomUUID()) {
    const receipt = await sessions.record({ origin: { channel: "http" }, operation, request_id, now: Date.now() });
    assert.equal(receipt.kind, "receipt");
    return z.looseObject({ result: z.looseObject({}) }).parse(JSON.parse(receipt.json)).result;
  }
  async function create_session_for_tests(name: string) {
    const { session_ref, system_ref } = z.object({ session_ref: z.uuid(), system_ref: z.uuid() })
      .parse(await post({ kind: "create", args: { name } }));
    const command = (body: unknown, id?: ReturnType<typeof randomUUID>) =>
      post({ kind: "command", session_ref, command: session_command.parse(body) }, id);
    const draft = await command({ kind: "system_version", content: { trading_logic: "Synthetic",
      entry_exit_conditions: "Synthetic", position_management: "Synthetic" } });
    const version = z.uuid().parse((await command(draft.approve)).version_ref);
    return { session_ref, system_ref, version, command };
  }
  function queue_recap_for_tests({ session_ref, system_ref, version }: Awaited<ReturnType<typeof create_session_for_tests>>) {
    const episode = randomUUID(), work = randomUUID();
    const participation = { record_ref: randomUUID(), revision: 1 };
    const closure = { record_ref: randomUUID(), revision: 1 };
    const scope = JSON.stringify({ episode_ref: episode });
    const key = `recap:${episode}`;
    run_transaction(writer, "write", 1, undefined, () => {
      const add = writer.prepare(`INSERT INTO context_records (id,kind,session_id,scope_json,source,revision,content_json,
        schema_version,created_at) VALUES (?,'attribution',?,?,?,1,?,1,2000)`);
      add.run(participation.record_ref, session_ref, scope, "episode:participation",
        JSON.stringify({ pinned_version_ref: version, executed_at_ms: 1000 }));
      add.run(closure.record_ref, session_ref, scope, "episode:closure",
        JSON.stringify({ pinned_version_ref: version, finished_at_ms: 2000, participation: [participation] }));
      writer.prepare(`INSERT INTO trading_episodes (id,session_id,system_id,pinned_version_id,status,attribution_record_id,
        closure_record_id,started_at,finished_at) VALUES (?,?,?,?,'ended',?,?,1000,2000)`)
        .run(episode, session_ref, system_ref, version, participation.record_ref, closure.record_ref);
      writer.prepare(`INSERT INTO jobs (id,scope_id,kind,dedupe_key,payload_json,schema_version,status,available_at,max_attempts,created_at)
        SELECT ?,id,'recap',?,?,1,'queued',2000,3,2000 FROM conversation_scopes WHERE session_id=?`)
        .run(work, key, JSON.stringify({ job_kind: "recap", product_kind: "recap", authorized: {
          kind: "recap", episode_refs: [episode], sources: [closure, participation], target: { kind: "create" },
        } }), session_ref);
    });
    return { episode, work, key, session_ref };
  }
  function result_for({ key, session_ref }: ReturnType<typeof queue_recap_for_tests>) {
    return reader.prepare(`SELECT r.id record_ref,m.id message_ref,t.result_json FROM jobs j
      JOIN context_records r ON r.session_id=? AND r.kind='recap' AND 'recap:'||(r.scope_json->>'episode_ref')=j.dedupe_key
      JOIN outbox_messages m ON m.scope_id=j.scope_id AND m.dedupe_key=j.dedupe_key
      JOIN agent_steps s ON s.background_job_id=j.id JOIN tool_calls t ON t.step_id=s.id
      WHERE j.dedupe_key=? AND j.status='succeeded' AND t.status='succeeded'`).all(session_ref, key);
  }
  return { sessions, writer, reader, create_session_for_tests, queue_recap_for_tests, result_for };
}

test("three lost recap leases leave a dead letter and the next Session gets its own durable result", async t => {
  const f = await setup_for_tests(t);
  const first_session = await f.create_session_for_tests("Expired recap");
  const next_session = await f.create_session_for_tests("Next recap");
  const first = f.queue_recap_for_tests(first_session);
  const next = f.queue_recap_for_tests(next_session);
  const stop = new AbortController();
  const lost: ReturnType<typeof build_recap_result>[] = [];
  const next_read_id = randomUUID();
  const next_read = { kind: "read_recap", episode_ref: next.episode };
  let submitted: { owner: string; request: ReturnType<typeof build_recap_result> } | undefined;
  await f.sessions.run_recaps(AbortSignal.any([stop.signal, AbortSignal.timeout(5000)]), async claim => {
    const request = build_recap_result(claim);
    if (claim.work_ref === first.work) {
      lost.push(request);
      assert.equal(claim.claim_generation, lost.length);
      assert.equal(claim.tool_call_ref, lost[0]?.host.tool_call_ref);
      if (lost.length === 1) {
        const pending = await next_session.command(next_read, next_read_id);
        assert.partialDeepStrictEqual(pending, { state: "recap_pending", progress: "queued", episode_ref: next.episode });
        assert.ok(f.reader.prepare(`SELECT 1 FROM inbox_events i JOIN conversation_scopes c ON c.id=i.scope_id
          WHERE i.id=? AND c.session_id=? AND i.semantic_status='processed'`)
          .get(z.uuid().parse(pending.input_ref), next.session_ref));
      }
      assert.equal(f.writer.prepare("UPDATE jobs SET lease_expires_at=created_at+1 WHERE id=?").run(first.work).changes, 1);
    } else {
      assert.equal(claim.work_ref, next.work);
      submitted = { owner: claim.owner, request };
      stop.abort();
    }
    return request;
  });
  assert.equal(lost.length, 3);
  assert.partialDeepStrictEqual(f.reader.prepare(`SELECT j.status,j.attempts,j.lease_owner,j.lease_expires_at,j.error_json,
    s.status step_status,t.status tool_status,t.result_json FROM jobs j JOIN agent_steps s ON s.background_job_id=j.id
    JOIN tool_calls t ON t.step_id=s.id WHERE j.id=?`).get(first.work), { status: "dead_letter", attempts: 3,
    lease_owner: null, lease_expires_at: null, error_json: '{"kind":"attempts_exhausted"}',
    step_status: "failed", tool_status: "failed", result_json: null });
  assert.equal(f.reader.prepare("SELECT count(*) n FROM context_records WHERE session_id=? AND kind='recap'").get(first.session_ref)?.n, 0);
  assert.equal(f.reader.prepare("SELECT count(*) n FROM outbox_messages WHERE dedupe_key=?").get(first.key)?.n, 0);
  const results = f.result_for(next);
  assert.equal(results.length, 1);
  const [result] = results;
  assert.ok(result);
  assert.ok(submitted);
  const replay = (args: typeof submitted) => run_transaction(f.writer, "write", 1, undefined,
    () => recap_operations.submit_background_result.run(f.writer, args));
  assert.deepEqual(replay(submitted), { record_ref: result.record_ref, revision: 1, message_ref: result.message_ref });
  for (const request of lost) assert.equal(replay({ owner: submitted.owner, request }), null);
  assert.equal(f.result_for(next).length, 1);
  assert.equal((await next_session.command(next_read, next_read_id)).state, "recap_pending");
  assert.partialDeepStrictEqual(await next_session.command(next_read), { state: "recap_available", record_ref: result.record_ref });
  assert.partialDeepStrictEqual(await first_session.command({ kind: "read_recap", episode_ref: first.episode }),
    { state: "recap_unavailable", reason: "not_generated" });
});

test("losing the final recap Job update rolls back its writes and leaves another Session able to finish", async t => {
  const f = await setup_for_tests(t);
  const original = f.queue_recap_for_tests(await f.create_session_for_tests("Rolled back recap"));
  const next_session = await f.create_session_for_tests("Independent recap");
  const next = f.queue_recap_for_tests(next_session);
  const owner = randomUUID();
  const claim = () => run_transaction(f.writer, "write", 1, undefined,
    () => recap_operations.claim_recap_work.run(f.writer, owner));
  const submit = (work: NonNullable<ReturnType<typeof claim>>) => run_transaction(f.writer, "write", 1, undefined,
    () => recap_operations.submit_background_result.run(f.writer, { owner, request: build_recap_result(work) }));
  const first_claim = claim();
  assert.ok(first_claim);
  assert.equal(first_claim.work_ref, original.work);
  f.writer.exec(`CREATE TEMP TRIGGER suppress_recap_completion BEFORE UPDATE OF status ON jobs
    WHEN OLD.kind='recap' AND NEW.status='succeeded' BEGIN SELECT RAISE(IGNORE); END`);
  assert.equal(submit(first_claim), null);
  assert.equal(f.reader.prepare("SELECT count(*) n FROM context_records WHERE kind='recap'").get()?.n, 0);
  assert.equal(f.reader.prepare("SELECT count(*) n FROM context_links").get()?.n, 0);
  assert.equal(f.reader.prepare("SELECT count(*) n FROM outbox_messages WHERE dedupe_key=?").get(original.key)?.n, 0);
  assert.partialDeepStrictEqual(f.reader.prepare(`SELECT j.status,s.status step_status,t.status tool_status,t.result_json
    FROM jobs j JOIN agent_steps s ON s.background_job_id=j.id JOIN tool_calls t ON t.step_id=s.id WHERE j.id=?`)
    .get(original.work), { status: "running", step_status: "running", tool_status: "running", result_json: null });
  f.writer.exec("DROP TRIGGER suppress_recap_completion");
  const next_claim = claim();
  assert.ok(next_claim);
  assert.equal(next_claim.work_ref, next.work);
  const receipt = submit(next_claim);
  assert.ok(receipt);
  assert.partialDeepStrictEqual(await next_session.command({ kind: "read_recap", episode_ref: next.episode }),
    { state: "recap_available", record_ref: receipt.record_ref });
  assert.deepEqual(f.result_for(original), []);
  assert.ok(submit(first_claim));
  assert.equal(f.result_for(original).length, 1);
  assert.equal(f.result_for(next).length, 1);
});

test("a malformed Session route does not interrupt recap processing for the next Session", async t => {
  const f = await setup_for_tests(t);
  const malformed = f.queue_recap_for_tests(await f.create_session_for_tests("Malformed route"));
  const next = f.queue_recap_for_tests(await f.create_session_for_tests("Valid route"));
  f.writer.prepare("UPDATE trading_sessions SET route_json='{}' WHERE id=?").run(malformed.session_ref);
  const stop = new AbortController();
  const failure = await f.sessions.run_recaps(AbortSignal.any([stop.signal, AbortSignal.timeout(5000)]), claim => {
    if (claim.work_ref === next.work) stop.abort();
    return build_recap_result(claim);
  }).then(() => undefined, (error: unknown) => String(error));
  assert.equal(f.reader.prepare("SELECT count(*) n FROM context_records WHERE session_id=? AND kind='recap'").get(malformed.session_ref)?.n, 0);
  assert.equal(f.reader.prepare("SELECT count(*) n FROM outbox_messages WHERE dedupe_key=?").get(malformed.key)?.n, 0);
  assert.partialDeepStrictEqual(f.reader.prepare("SELECT status,error_json,lease_owner FROM jobs WHERE id=?").get(malformed.work),
    { status: "cancelled", error_json: '{"kind":"invalid_route"}', lease_owner: null });
  const next_status = f.reader.prepare("SELECT status FROM jobs WHERE id=?").get(next.work)?.status;
  assert.equal(next_status, "succeeded", failure);
  assert.equal(failure, undefined);
  assert.equal(f.result_for(next).length, 1);
});

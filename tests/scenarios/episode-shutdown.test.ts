import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { setTimeout } from "node:timers/promises";
import { Worker } from "node:worker_threads";
import { z } from "zod";
import type { TelegramClient } from "../../src/adapters/telegram/client.js";
import { start_session_runtime, type SessionRuntime } from "../../src/bootstrap/session-runtime.js";
import { build_recap_result } from "../../src/context/recap.js";
import { session_command } from "../../src/contracts/session.js";
import { insert_outbox_message } from "../../src/delivery/outbox-message.js";
import { run_outbox } from "../../src/delivery/outbox-worker.js";
import { DatabaseError, open_database } from "../../src/store/db.js";
import type { DbReply, DbRequest } from "../../src/store/db-protocol.js";
import type { SessionRequest } from "../../src/tool_runtime/session.js";
import { queue_legacy_recap_for_tests } from "../recovery/queued-recap.js";

const access = { source: "telegram:7", chats: new Set(["-9"]), users: new Set(["8"]) };
const no_telegram: TelegramClient = {
  async request() { assert.fail("Telegram request was unexpected"); },
  async get_updates() { assert.fail("Outbox must not poll Telegram"); },
};

function create_database_path_for_tests(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "hrafn-episode-shutdown-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "isolated.sqlite");
}

function queue_message_for_tests(sql: DatabaseSync) {
  const scope_id = randomUUID();
  sql.prepare("INSERT INTO conversation_scopes (id,kind,created_at) VALUES (?,'general',0)").run(scope_id);
  insert_outbox_message(sql, { scope_id, key: "synthetic", content_json: '{"text":"Synthetic delivery"}', now: 0, delivery: "telegram",
    target_json: '{"channel":"telegram","chat_id":"-9","topic":{"kind":"general"}}' });
}

async function queue_recap_for_tests(sessions: SessionRuntime, sql: DatabaseSync) {
  async function post(operation: SessionRequest["operation"]) {
    const receipt = await sessions.record({ operation, origin: { channel: "http" }, request_id: randomUUID(), now: 1000 });
    assert.equal(receipt.kind, "receipt");
    return z.object({ result: z.looseObject({}) }).parse(JSON.parse(receipt.json)).result;
  }
  const { session_ref, system_ref } = z.object({ session_ref: z.uuid(), system_ref: z.uuid() })
    .parse(await post({ kind: "create", args: { name: "Synthetic recap" } }));
  const command = (body: unknown) => post({ kind: "command", session_ref, command: session_command.parse(body) });
  const draft = await command({ kind: "system_version", content: { trading_logic: "Synthetic", entry_exit_conditions: "Synthetic",
    position_management: "Synthetic" } });
  const pinned_version_ref = z.uuid().parse((await command(draft.approve)).version_ref);
  const scope_ref = z.uuid().parse(sql.prepare("SELECT id FROM conversation_scopes WHERE session_id=?").get(session_ref)?.id);
  const { key } = queue_legacy_recap_for_tests(sql, { session_ref, system_ref, scope_ref, pinned_version_ref }, {
    executed_at_ms: 1000, finished_at_ms: 2000, evidence_created_at_ms: 1000, available_at_ms: 2000,
  }, (episode_ref, participation, closure) => ({
    episode_refs: [episode_ref], sources: [participation, closure], target: { kind: "create" },
  }));
  return key;
}

function abort_at_database_request_for_tests(t: TestContext, name: string, when: "before worker" | "after result" = "before worker") {
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]);
  const replies: DbReply[] = [];
  const post = Worker.prototype.postMessage;
  t.mock.method(Worker.prototype, "postMessage", function (this: Worker, request: DbRequest) {
    if (request.kind === "execute" && request.name === name) {
      assert.ok(request.cancel);
      const receive = (reply: DbReply) => {
        if ((reply.kind !== "request_failed" && reply.kind !== "result") || reply.id !== request.id) return;
        this.off("message", receive);
        replies.push(reply);
        if (when === "after result") controller.abort();
      };
      this.prependListener("message", receive);
      // The DB client has already installed the real cancellation listener for this request.
      if (when === "before worker") controller.abort();
    }
    post.call(this, request);
  });
  return { signal, replies };
}

function assert_database_cancelled_for_tests(replies: DbReply[]) {
  assert.equal(replies.length, 1);
  const [reply] = replies;
  assert.ok(reply?.kind === "request_failed");
  assert.equal(reply.failure.kind, "cancelled");
}

for (const name of ["has_due_outbox_message", "claim_outbox_message"]) {
  test(`Outbox shuts down normally when SQLite cancels ${name}`, async t => {
    const path = create_database_path_for_tests(t);
    const db = await open_database(path);
    try {
      using sql = new DatabaseSync(path);
      queue_message_for_tests(sql);
      const { signal, replies } = abort_at_database_request_for_tests(t, name);
      await run_outbox(db, no_telegram, access, signal);
      assert_database_cancelled_for_tests(replies);
      const row = sql.prepare("SELECT status, attempts FROM outbox_messages").get();
      assert.equal(row?.status, "queued");
      assert.equal(row?.attempts, 0);
    } finally {
      await db.close();
    }
  });
}

for (const [name, loop] of [["has_episode_work", "run_episodes"], ["has_recap_work", "run_recaps"]] as const) {
  test(`${loop} shuts down normally when SQLite cancels ${name}`, async t => {
    await using sessions = await start_session_runtime(create_database_path_for_tests(t));
    const { signal, replies } = abort_at_database_request_for_tests(t, name);
    await sessions[loop](signal);
    assert_database_cancelled_for_tests(replies);
  });

  test(`${loop} shuts down normally when the idle timer is cancelled`, async t => {
    await using sessions = await start_session_runtime(create_database_path_for_tests(t));
    const { signal, replies } = abort_at_database_request_for_tests(t, name, "after result");
    await sessions[loop](signal);
    assert.equal(replies.length, 1);
    assert.equal(replies[0]?.kind, "result");
  });
}

test("Recap shuts down normally when SQLite cancels the claim", async t => {
  const path = create_database_path_for_tests(t);
  await using sessions = await start_session_runtime(path);
  using sql = new DatabaseSync(path);
  const key = await queue_recap_for_tests(sessions, sql);
  const { signal, replies } = abort_at_database_request_for_tests(t, "claim_recap_work");
  await sessions.run_recaps(signal, () => assert.fail("The cancelled claim must not build a recap"));
  assert_database_cancelled_for_tests(replies);
  const job = sql.prepare("SELECT status, attempts FROM jobs WHERE dedupe_key=?").get(key);
  assert.equal(job?.status, "queued");
  assert.equal(job?.attempts, 0);
});

test("Recap records a completed build during shutdown", async t => {
  const path = create_database_path_for_tests(t);
  await using sessions = await start_session_runtime(path);
  using sql = new DatabaseSync(path);
  const key = await queue_recap_for_tests(sessions, sql);
  const stop = new AbortController();
  const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(5000)]);
  await sessions.run_recaps(signal, claim => {
    const request = build_recap_result(claim);
    stop.abort();
    return request;
  });
  assert.equal(sql.prepare("SELECT status FROM jobs WHERE dedupe_key=?").get(key)?.status, "succeeded");
  assert.equal(sql.prepare("SELECT count(*) n FROM context_records WHERE kind='recap'").get()?.n, 1);
  assert.equal(sql.prepare("SELECT count(*) n FROM outbox_messages WHERE dedupe_key=?").get(key)?.n, 1);
});

for (const shutting_down of [false, true]) {
  test(`Outbox exposes an independent cancellation ${shutting_down ? "during" : "without"} shutdown`, async t => {
    const path = create_database_path_for_tests(t);
    const db = await open_database(path);
    try {
      using sql = new DatabaseSync(path);
      queue_message_for_tests(sql);
      const stop = new AbortController();
      const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(5000)]);
      const other = AbortSignal.abort(new Error("Independent cancellation"));
      const client: TelegramClient = { ...no_telegram, async request() {
        if (shutting_down) stop.abort();
        await setTimeout(100, undefined, { signal: other });
        assert.fail("The independent timer must reject");
      } };
      await assert.rejects(run_outbox(db, client, access, signal), { name: "AbortError", code: "ABORT_ERR", cause: other.reason });
    } finally {
      await db.close();
    }
  });
}

for (const close_before_recording of [false, true]) {
  test(close_before_recording ? "Outbox exposes a receipt write failure during shutdown" : "Outbox records a receipt during shutdown", async t => {
    const path = create_database_path_for_tests(t);
    const db = await open_database(path);
    try {
      using sql = new DatabaseSync(path);
      queue_message_for_tests(sql);
      const stop = new AbortController();
      const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(5000)]);
      const client: TelegramClient = { ...no_telegram, async request(method) {
        assert.equal(method, "sendMessage");
        stop.abort();
        if (close_before_recording) await db.close();
        return { kind: "ok", value: { message_id: 42, chat: { id: -9 } } };
      } };
      const worker = run_outbox(db, client, access, signal);
      if (close_before_recording) {
        await assert.rejects(worker, error => error instanceof DatabaseError && error.failure.kind === "closed");
      } else {
        await worker;
        const row = sql.prepare("SELECT status, result_remote_message_id FROM outbox_messages").get();
        assert.equal(row?.status, "sent");
        assert.equal(row?.result_remote_message_id, "42");
      }
    } finally {
      await db.close();
    }
  });
}

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { z } from "zod";
import type { TelegramClient } from "../../src/adapters/telegram/client.js";
import { build_recap_result, recap_operations } from "../../src/context/recap.js";
import { session_command } from "../../src/contracts/session.js";
import { outbox_operations } from "../../src/delivery/outbox-store.js";
import { run_outbox } from "../../src/delivery/outbox-worker.js";
import { initialize_connection, run_transaction } from "../../src/store/db-connection.js";
import { open_database } from "../../src/store/db.js";
import { session_operations, type SessionRequest } from "../../src/tool_runtime/session.js";
import { close_episode_for_tests } from "./closed-episode.js";
import { wait_for_for_tests } from "./core-fixture.js";

const origin = { channel: "telegram", source: "telegram:7", user_id: "8", raw: "synthetic",
  target: { channel: "telegram", chat_id: "-9", topic: { kind: "topic", topic_id: "10" } } } satisfies SessionRequest["origin"];
const access = { source: origin.source, chats: new Set([origin.target.chat_id]), users: new Set([origin.user_id]) };

async function queue_recap_for_tests(t: TestContext, with_trade = false) {
  const dir = mkdtempSync(join(tmpdir(), "hrafn-episode-delivery-"));
  const path = join(dir, "recap.sqlite");
  const sql = new DatabaseSync(path);
  t.after(() => { sql.close(); rmSync(dir, { recursive: true, force: true }); });
  await initialize_connection(sql, 500);
  const write = <T>(op: () => T) => run_transaction(sql, "write", 1, undefined, op);
  const start = Date.now();
  function post(operation: SessionRequest["operation"], from: SessionRequest["origin"] = origin) {
    const result = write(() => session_operations.record_session_command.run(sql,
      { origin: from, operation, request_id: randomUUID(), now: start }));
    assert.equal(result.kind, "receipt");
    return z.object({ result: z.looseObject({}) }).parse(JSON.parse(result.json)).result;
  }
  function queue_legacy_for_tests() {
    const { session_ref, system_ref } = z.object({ session_ref: z.uuid(), system_ref: z.uuid() })
      .parse(post({ kind: "create", args: { name: "Synthetic recap Topic" } }));
    const submit = (body: unknown, from: SessionRequest["origin"]) => post({ kind: "command", session_ref, command: session_command.parse(body) }, from);
    const http = { channel: "http" } satisfies SessionRequest["origin"];
    const draft = submit({ kind: "system_version", content: { trading_logic: "合成", entry_exit_conditions: "合成",
      position_management: "合成" } }, http);
    const pinned_version_ref = z.uuid().parse(submit(draft.approve, http).version_ref);
    const scope_ref = z.uuid().parse(sql.prepare("SELECT id FROM conversation_scopes WHERE session_id=?").get(session_ref)?.id);

    const episode_ref = randomUUID();
    const participation = { record_ref: randomUUID(), revision: 1 };
    const closure = { record_ref: randomUUID(), revision: 1 };
    const finished_at_ms = start - 1;
    const executed_at_ms = start - 2;
    const key = `recap:${episode_ref}`;
    const authorized = { kind: "recap", episode_refs: [episode_ref], sources: [participation, closure], target: { kind: "create" } };
    const job = { job_kind: "recap", product_kind: "recap", authorized };
    // Start at the Episode writer's durable boundary. The real recap operations create the product and Outbox row.
    write(() => {
      const evidence = sql.prepare(`INSERT INTO context_records (id,kind,session_id,scope_json,source,revision,content_json,
        schema_version,created_at) VALUES (?,'attribution',?,?,?,1,?,1,?)`);
      const scope = JSON.stringify({ episode_ref });
      evidence.run(participation.record_ref, session_ref, scope, "episode:participation",
        JSON.stringify({ pinned_version_ref, executed_at_ms }), start);
      evidence.run(closure.record_ref, session_ref, scope, "episode:closure",
        JSON.stringify({ pinned_version_ref, finished_at_ms, participation: [participation] }), start);
      sql.prepare(`INSERT INTO trading_episodes (id,session_id,system_id,pinned_version_id,status,attribution_record_id,
        closure_record_id,started_at,finished_at) VALUES (?,?,?,?,'ended',?,?,?,?)`)
        .run(episode_ref, session_ref, system_ref, pinned_version_ref, participation.record_ref, closure.record_ref, executed_at_ms, finished_at_ms);
      sql.prepare(`INSERT INTO jobs (id,scope_id,kind,dedupe_key,payload_json,schema_version,status,available_at,max_attempts,created_at)
        VALUES (?,?,'recap',?,?,1,'queued',?,3,?)`).run(randomUUID(), scope_ref, key, JSON.stringify(job), start, start);
    });
    return { session_ref, system_ref, scope_ref, episode_ref };
  }
  function queue_native_for_tests() {
    t.mock.timers.enable({ apis: ["Date"], now: start - 1000 });
    try {
      const { session_ref, scope_ref, ended } = close_episode_for_tests(sql, () => {
        t.mock.timers.tick(1);
        return Date.now();
      }, origin);
      return { session_ref, scope_ref, system_ref: ended.system_id, episode_ref: ended.id };
    } finally {
      t.mock.timers.reset();
    }
  }
  const { session_ref, scope_ref, system_ref, episode_ref } = with_trade ? queue_native_for_tests() : queue_legacy_for_tests();
  const key = `recap:${episode_ref}`;
  write(() => sql.prepare("UPDATE outbox_messages SET status='cancelled',finished_at=? WHERE status='queued'").run(start));
  const owner = randomUUID();
  const work = write(() => recap_operations.claim_recap_work.run(sql, owner));
  assert.ok(work);
  const request = build_recap_result(work);
  const receipt = write(() => recap_operations.submit_background_result.run(sql, { owner, request }));
  assert.ok(receipt);
  assert.deepEqual(write(() => recap_operations.submit_background_result.run(sql, { owner, request })), receipt);
  assert.equal(sql.prepare("SELECT count(*) n FROM outbox_messages WHERE dedupe_key=?").get(key)?.n, 1);
  return { path, sql, write, receipt, session_ref, scope_ref, system_ref, key, text: request.payload.content,
    read: () => post({ kind: "command", session_ref, command: session_command.parse({ kind: "read_recap", episode_ref }) }) };
}

test("the claimed recap needs the original bot, authorized Session owner, current Topic and committed context", async t => {
  const { sql, write, receipt, session_ref, system_ref, scope_ref, key } = await queue_recap_for_tests(t);
  const owner = randomUUID();
  const claim = write(() => outbox_operations.claim_outbox_message.run(sql, { owner, now: Date.now() }));
  assert.ok(claim);
  assert.equal(claim.id, receipt.message_ref);
  const authorized = { id: claim.id, owner, claim_generation: claim.claim_generation, source: origin.source, users: [origin.user_id] };
  const is_current = (auth = authorized) => outbox_operations.is_outbox_claim_current.run(sql, auth);
  assert.equal(sql.prepare("SELECT count(*) n FROM account_bindings WHERE session_id=?").get(session_ref)?.n, 0);
  assert.equal(is_current(), true);
  assert.equal(is_current({ ...authorized, source: "telegram:17" }), false);
  assert.equal(is_current({ ...authorized, users: ["18"] }), false);

  sql.exec("SAVEPOINT invalid_recap");
  sql.prepare("UPDATE trading_sessions SET route_json=json_set(route_json,'$.topic.topic_id','20') WHERE id=?").run(session_ref);
  assert.equal(is_current(), false);
  sql.exec("ROLLBACK TO invalid_recap");
  sql.prepare("UPDATE trading_systems SET status='archived' WHERE id=?").run(system_ref);
  assert.equal(is_current(), false);
  sql.exec("ROLLBACK TO invalid_recap; RELEASE invalid_recap");

  write(() => outbox_operations.record_outbox_outcome.run(sql, { ...authorized, outcome: { kind: "cancelled" }, now: Date.now() }));
  sql.prepare(`INSERT INTO outbox_messages (id,scope_id,dedupe_key,target_snapshot_json,content_json,schema_version,
    status,next_attempt_at,created_at) VALUES (?,?,?,?,?,1,'queued',?,?)`)
    .run(randomUUID(), scope_ref, `recap:${randomUUID()}`, JSON.stringify(origin.target), '{"text":"No committed recap"}', 0, 0);
  const orphan = write(() => outbox_operations.claim_outbox_message.run(sql, { owner, now: Date.now() }));
  assert.ok(orphan);
  assert.equal(is_current({ ...authorized, id: orphan.id, claim_generation: orphan.claim_generation }), false);
  assert.equal(sql.prepare("SELECT status FROM outbox_messages WHERE dedupe_key=?").get(key)?.status, "cancelled");
});

for (const kind of ["notice", "requested"] as const) {
  for (const revoked of [false, true]) {
    test(`Topic ${kind} recap detail ${revoked ? "stops after read revocation" : "retries with current authorization"}`, async t => {
      const { path, sql, write, receipt, read, text } = await queue_recap_for_tests(t, true);
      assert.match(text, /BTC 卖出增仓 0\.02，成交价 99\.01/u);
      assert.match(text, /BTC 买入减仓 0\.02，成交价 99\.01/u);
      let message_ref = receipt.message_ref;
      if (kind === "requested") {
        write(() => sql.prepare("UPDATE outbox_messages SET status='cancelled',finished_at=? WHERE id=?").run(Date.now(), receipt.message_ref));
        const result = read();
        assert.equal(result.text, text);
        message_ref = z.uuid().parse(sql.prepare("SELECT id FROM outbox_messages WHERE dedupe_key='telegram:reply:'||?").get(
          z.uuid().parse(result.input_ref))?.id);
      }
      const db = await open_database(path);
      const sent: unknown[] = [];
      const client: TelegramClient = {
        async request(method, params) {
          assert.equal(method, "sendMessage");
          sent.push(params);
          if (sent.length === 1) {
            if (revoked) write(() => sql.prepare(`UPDATE accounts SET read_authorization_json='{"account_facts":false,"revision":1}'
              WHERE id='demo-empty'`).run());
            return { kind: "rejected", retry_after_ms: 50 };
          }
          return { kind: "ok", value: { message_id: 42, chat: { id: -9 }, message_thread_id: 10 } };
        },
        async get_updates() { assert.fail("Outbox must not poll Telegram"); },
      };
      const stop = new AbortController();
      const delivery = run_outbox(db, client, access, stop.signal);
      const status = () => sql.prepare("SELECT status,attempts FROM outbox_messages WHERE id=?").get(message_ref);
      try {
        await wait_for_for_tests(() => ["sent", "cancelled"].includes(z.string().parse(status()?.status)), 3000);
        assert.deepEqual({ ...status() }, { status: revoked ? "cancelled" : "sent", attempts: 2 });
        assert.equal(sent.length, revoked ? 1 : 2);
        for (const params of sent) assert.deepEqual(params, { chat_id: "-9", message_thread_id: 10, text });
        assert.equal(outbox_operations.has_due_outbox_message.run(sql, Date.now() + 60_000), false);
      } finally {
        stop.abort();
        await delivery;
        await db.close();
      }
    });
  }
}

for (const destination of ["authorized", "revoked user", "revoked chat"] as const) {
  test(`recap delivery with ${destination} access keeps the original Session history`, async t => {
    const { path, sql, receipt, text, read } = await queue_recap_for_tests(t);
    const db = await open_database(path);
    try {
      const sent: unknown[] = [];
      const client: TelegramClient = {
        async request(method, params) {
          sent.push({ method, params });
          return { kind: "ok", value: { message_id: 42, chat: { id: -9 }, message_thread_id: 10 } };
        },
        async get_updates() { assert.fail("Outbox must not poll Telegram"); },
      };
      const current_access = destination === "authorized" ? access
        : destination === "revoked user" ? { ...access, users: new Set(["18"]) } : { ...access, chats: new Set(["-19"]) };
      const stop = new AbortController();
      const delivery = run_outbox(db, client, current_access, AbortSignal.any([stop.signal, AbortSignal.timeout(4000)]));
      const status = () => sql.prepare("SELECT status FROM outbox_messages WHERE id=?").get(receipt.message_ref)?.status;
      try {
        await wait_for_for_tests(() => ["sent", "cancelled", "dead_letter"].includes(z.string().parse(status())), 3000);
      } finally {
        stop.abort();
        await delivery;
      }
      assert.equal(status(), destination === "authorized" ? "sent" : destination === "revoked user" ? "cancelled" : "dead_letter");
      assert.deepEqual(sent, destination === "authorized"
        ? [{ method: "sendMessage", params: { chat_id: "-9", message_thread_id: 10, text } }] : []);
      const history = read();
      assert.equal(history.state, "recap_available");
      assert.equal(history.record_ref, receipt.record_ref);
      assert.equal(history.text, text);
    } finally {
      await db.close();
    }
  });
}

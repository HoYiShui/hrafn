import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { z } from "zod";
import { start_session_runtime, type SessionRuntime } from "../../src/bootstrap/session-runtime.js";
import { session_confirmation, type SessionCommand } from "../../src/contracts/session.js";
import { database_operations } from "../../src/store/db-operations.js";
import { session_operations } from "../../src/tool_runtime/session.js";
import { run_transaction } from "../../src/store/db-connection.js";
import { binding_identity } from "../../src/trading/bindings.js";
import { create_core_fixture_for_tests, wait_for_for_tests } from "./core-fixture.js";

function client_for_tests(runtime: SessionRuntime) {
  async function submit(operation: Parameters<SessionRuntime["record"]>[0]["operation"], request_id: string = randomUUID()) {
    const reply = await runtime.record({ origin: { channel: "http" }, operation, request_id, now: Date.now() });
    assert.equal(reply.kind, "receipt");
    return z.looseObject({ session_ref: z.uuid(), state: z.string() }).parse(JSON.parse(reply.json).result);
  }
  const create = async (name: string) => (await submit({ kind: "create", args: { name } })).session_ref;
  const send = (session_ref: string, command: SessionCommand, key?: string) => submit({ kind: "command", session_ref, command }, key);
  async function decide(session_ref: string, command: SessionCommand, key?: string) {
    const display = await send(session_ref, command);
    return send(session_ref, session_confirmation.parse(display.approve), key);
  }
  return { create, send, decide };
}

const empty = { kind: "account_bind", account_ref: "demo-empty" } as const;
const open = { kind: "account_bind", account_ref: "demo-open" } as const;

test("closing excludes both ends until the last registered execution and retry actually exit", { timeout: 12_000 }, async t => {
  const f = await create_core_fixture_for_tests(t);
  await using core = await start_session_runtime(f.db);
  using db = new DatabaseSync(f.db, { readOnly: true });
  for (const name of ["record_session_command", "release_binding", "admit_binding_work"]) {
    assert.equal(Object.hasOwn(database_operations, name), false);
  }
  const { create, decide, send } = client_for_tests(core);
  const a = await create("A");
  const b = await create("B");
  const c = await create("C");
  const active = await decide(a, empty);
  const identity = binding_identity.parse({ session_ref: a, account_ref: empty.account_ref,
    binding_ref: active.binding_ref, generation: active.generation });
  const old = { kind: "account_unbind", binding_ref: identity.binding_ref } as const;
  const late = session_confirmation.parse((await send(a, old)).approve);
  const shutdown = new AbortController();
  const sweep = core.run_unbindings(shutdown.signal);
  function hold() {
    const ready = Promise.withResolvers<void>();
    const cancelled = Promise.withResolvers<void>();
    const exit = Promise.withResolvers<void>();
    const done = core.run_binding_work(identity, async signal => {
      signal.addEventListener("abort", () => cancelled.resolve(), { once: true });
      ready.resolve();
      await exit.promise;
    });
    return { ready, cancelled, exit, done };
  }
  const work = hold();
  const retry = hold();
  const forbidden = async () => { assert.fail("closed generation admitted old work"); };
  const current = () => db.prepare("SELECT status,sender_stopped_record_id FROM account_bindings WHERE id=?").get(identity.binding_ref);
  try {
    await Promise.all([work.ready.promise, retry.ready.promise]);
    const display = session_confirmation.parse((await send(a, old)).approve);
    const closing = await send(a, display, "stop");
    assert.equal(closing.state, "closing");
    assert.equal(current()?.status, "closing");
    assert.equal(await core.run_binding_work(identity, forbidden), false);
    await Promise.all([work.cancelled.promise, retry.cancelled.promise]);
    assert.equal((await decide(b, empty)).reason, "account_occupied");
    assert.equal((await decide(a, open)).reason, "session_occupied");
    const waiting = session_confirmation.parse((await send(b, empty)).approve);
    assert.equal(current()?.sender_stopped_record_id, null);
    work.exit.resolve();
    await work.done;
    const other = await decide(c, open);
    assert.equal(other.state, "active");
    await decide(c, { kind: "account_unbind", binding_ref: z.uuid().parse(other.binding_ref) });
    await wait_for_for_tests(() => db.prepare("SELECT status FROM account_bindings WHERE session_id=?").get(c)?.status === "closed");
    assert.equal(current()?.status, "closing");
    assert.equal(current()?.sender_stopped_record_id, null);
    retry.exit.resolve();
    await retry.done;
    await wait_for_for_tests(() => current()?.status === "closed");
    assert.equal((await send(b, waiting)).reason, "account_changed");
    const rebound = await decide(b, empty);
    assert.equal(rebound.generation, 2);
    assert.equal(await core.run_binding_work(identity, forbidden), false);
    assert.equal((await send(a, late)).reason, "binding_changed");
    assert.deepEqual(await send(a, display, "stop"), closing);
    assert.equal((await core.history(b))?.bindings[0]?.status, "active");
    const evidence = db.prepare(`SELECT b.session_id, json_extract(s.content_json,'$.exited') exited,
      json_extract(s.content_json,'$.basis') basis, json_extract(s.scope_json,'$.binding_ref') binding_ref
      FROM account_bindings b JOIN context_records s ON s.id=b.sender_stopped_record_id
      JOIN context_records r ON r.id=b.release_record_id AND r.parent_id=s.id WHERE b.status='closed'`)
      .all();
    assert.equal(evidence.length, 2);
    assert.equal(evidence.find(row => row.session_id === a)?.exited, 2);
    assert.equal(evidence.find(row => row.session_id === a)?.binding_ref, identity.binding_ref);
    assert.equal(evidence.find(row => row.session_id === c)?.exited, 0);
    assert.ok(evidence.every(row => row.basis === "exclusive_core_lock"));
  } finally {
    work.exit.resolve();
    retry.exit.resolve();
    shutdown.abort();
    await Promise.allSettled([work.done, retry.done, sweep]);
  }
});

test("work behind a closing writer cannot enter from the previous WAL snapshot", async t => {
  const f = await create_core_fixture_for_tests(t);
  await using core = await start_session_runtime(f.db);
  const { create, decide, send } = client_for_tests(core);
  const session_ref = await create("race");
  const active = await decide(session_ref, open);
  const identity = binding_identity.parse({ session_ref, account_ref: open.account_ref,
    binding_ref: active.binding_ref, generation: active.generation });
  const draft = await send(session_ref, { kind: "account_unbind", binding_ref: identity.binding_ref });
  using writer = new DatabaseSync(f.db);
  writer.exec("PRAGMA foreign_keys=ON; PRAGMA recursive_triggers=ON; BEGIN IMMEDIATE");
  session_operations.record_session_command.run(writer, { origin: { channel: "http" }, request_id: "close", now: Date.now(),
    operation: { kind: "command", session_ref, command: session_confirmation.parse(draft.approve) } });
  assert.equal(writer.prepare("SELECT status FROM account_bindings").get()?.status, "closing");
  let calls = 0;
  const admitted = core.run_binding_work(identity, async () => { calls++; });
  await setTimeout(80);
  writer.exec("COMMIT");
  assert.equal(await admitted, false);
  assert.equal(calls, 0);
});

test("a paused core prevents takeover and SIGKILL preserves the closing job and receipt", async t => {
  const f = await create_core_fixture_for_tests(t);
  const original = f.launch({}, "src/bootstrap/role-process.ts");
  await wait_for_for_tests(() => original.stdout.includes('"kind":"core_ready"'));
  using db = new DatabaseSync(f.db, { timeout: 1000 });
  db.exec("PRAGMA foreign_keys=ON; PRAGMA recursive_triggers=ON");
  const post = async (path: string, body: object, id: string = randomUUID()) => {
    const reply = await f.api(path, { method: "POST", id, body });
    assert.equal(reply.status, 200);
    return z.looseObject({}).parse(await reply.json());
  };
  const session_ref = z.uuid().parse((await post("/v1/sessions", { name: "recover" })).session_ref);
  const path = `/v1/sessions/${session_ref}`;
  const active = await post(path, session_confirmation.parse((await post(path, open)).approve));
  const unbind = await post(path, { kind: "account_unbind", binding_ref: active.binding_ref });
  const command = session_confirmation.parse(unbind.approve);
  const request_id = "interrupted";
  assert.ok(original.child.kill("SIGSTOP"));
  try {
    run_transaction(db, "write", 1, undefined, () => session_operations.record_session_command.run(db, {
      origin: { channel: "http" }, request_id, now: Date.now(), operation: { kind: "command", session_ref, command },
    }));
    const duplicate = f.launch();
    assert.notEqual((await duplicate.finished).status, 0);
    assert.equal(db.prepare("SELECT status FROM account_bindings").get()?.status, "closing");
    assert.equal(db.prepare("SELECT count(*) n FROM context_records WHERE kind='sender_stopped'").get()?.n, 0);
  } finally {
    original.child.kill("SIGKILL");
    assert.equal((await original.finished).signal, "SIGKILL");
  }
  await f.start();
  await wait_for_for_tests(() => db.prepare("SELECT status FROM account_bindings WHERE session_id=?").get(session_ref)?.status === "closed");
  assert.equal((await post(path, command, request_id)).state, "closing");
  assert.equal(db.prepare("SELECT count(*) n FROM context_records WHERE kind='sender_stopped'").get()?.n, 1);
  assert.equal(db.prepare("SELECT count(*) n FROM jobs WHERE status='succeeded' AND kind='unbind_account'").get()?.n, 1);
});

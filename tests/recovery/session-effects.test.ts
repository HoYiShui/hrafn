import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { z } from "zod";
import { api_principal } from "../../src/adapters/http/protocol.js";
import { parse_session_reply, session_request, type SessionTool } from "../../src/contracts/conversation.js";
import { run_transaction } from "../../src/store/db-connection.js";
import { database_operations } from "../../src/store/db-operations.js";
import { session_operations } from "../../src/tool_runtime/session.js";
import { create_core_fixture_for_tests, reserve_port_for_tests, run_entry_for_tests, wait_for_for_tests } from "../scenarios/core-fixture.js";

const model = "synthetic-session-effects";
const reply = "已取消观察";
const done = { kind: "done", basis: "收到观察取消回执", outcome: { kind: "reply", reply: { content: reply } } };
const tool = (name: string, id: string, input: object) => ({ type: "tool_use", id, name, input });
const text = (text: string) => ({ type: "text", text });
const watch_row = z.object({ status: z.string(), revision: z.int() });
const model_request = z.object({ messages: z.array(z.object({ role: z.string(), content: z.unknown() })) });
const tool_results = z.array(z.object({ type: z.literal("tool_result"), tool_use_id: z.string(), content: z.string(),
  is_error: z.literal(true).optional() }));
const rejection = JSON.stringify({ kind: "rejected", reason: "invalid_reference" });

function answer_for_tests(res: ServerResponse, content: (ReturnType<typeof tool> | ReturnType<typeof text>)[]) {
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify({ id: randomUUID(), type: "message", role: "assistant", model, content,
    stop_reason: content.some(block => block.type === "tool_use") ? "tool_use" : "end_turn",
    usage: { input_tokens: 42, output_tokens: 12 } }));
}

async function setup_for_tests(t: TestContext) {
  const app = await create_core_fixture_for_tests(t);
  const requests: { body: z.infer<typeof model_request>; response: ServerResponse }[] = [];
  const errors: unknown[] = [];
  const server = createServer(async (req, res) => {
    try {
      assert.equal(req.url, "/v1/messages");
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      requests.push({ body: model_request.parse(JSON.parse(Buffer.concat(chunks).toString())), response: res });
    } catch (error) {
      errors.push(error);
      res.destroy();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  t.after(async () => {
    const closed = new Promise<void>(resolve => server.close(() => resolve()));
    server.closeAllConnections();
    await closed;
    assert.deepEqual(errors, []);
  });
  const tools = { TOOL_RUNTIME_PORT: String(await reserve_port_for_tests()), TOOL_RUNTIME_TOKEN: randomUUID() };
  await app.start(tools);
  const db = new DatabaseSync(app.db, { timeout: 1000 });
  t.after(() => db.close());
  const post = async (path: string, body: object, id: string = randomUUID()) => {
    const res = await app.api(path, { method: "POST", body, id });
    assert.equal(res.status, 200);
    return z.looseObject({}).parse(await res.json());
  };
  const session = z.uuid().parse((await post("/v1/sessions", { name: "观察与待确认绑定" })).session_ref);
  const path = `/v1/sessions/${session}`;
  const send = (body: object, id?: string) => post(path, body, id);
  const system = await send({ kind: "system_version", content: { trading_logic: "观察趋势",
    entry_exit_conditions: "确认前低", position_management: "分批讨论" } });
  const system_version_ref = z.uuid().parse((await send(z.looseObject({}).parse(system.approve))).version_ref);
  const registered = await send({ kind: "register_watch", args: { kind: "create", draft: { kind: "observation",
    scope: { kind: "session", session_ref: session }, system_version_ref, purpose: "复查", condition: "前低",
    trigger: { kind: "review", due_at_ms: Date.now() + 60_000 } } } });
  const watch_ref = z.uuid().parse(registered.watch_ref);
  const watch = () => watch_row.parse(db.prepare("SELECT status,revision FROM watches WHERE id=?").get(watch_ref));
  await wait_for_for_tests(() => watch().status === "active");
  const draft = await send({ kind: "account_bind", account_ref: "demo-empty" });
  const approve = z.looseObject({}).parse(draft.approve);
  const id = "cancel-observation";
  const message = await app.api(`/v1/messages?scope=session:${session}`, { method: "POST", id, body: { text: "请先取消观察" } });
  assert.equal(message.status, 201);
  const { event_ref } = z.object({ event_ref: z.uuid() }).parse(await message.json());
  const agent = run_entry_for_tests("src/bootstrap/main.ts", ["--roles=agent"], { ...tools, HRAFN_DB_PATH: app.db,
    ANTHROPIC_API_KEY: randomUUID(), LLM_MODEL: model, ANTHROPIC_BASE_URL: `http://127.0.0.1:${address.port}`, LLM_TIMEOUT_MS: "4000" });
  t.after(async () => { agent.child.kill("SIGTERM"); await agent.finished; });
  const get_request = async (index: number) => {
    await wait_for_for_tests(() => requests.length > index);
    const request = requests[index];
    assert.ok(request);
    return request;
  };
  const result = async () => {
    const res = await app.api(`/v1/results/${id}?scope=session:${session}`);
    assert.equal(res.status, 200);
    return z.looseObject({ state: z.string() }).parse(await res.json());
  };
  const calls = () => db.prepare(`SELECT t.id,t.tool_name,t.status,t.idempotency_key,t.canonical_call_id
    FROM tool_calls t JOIN agent_steps s ON s.id=t.step_id JOIN json_each(s.tool_call_refs_json) j
      ON json_extract(j.value,'$.tool_call_ref')=t.id
    WHERE t.input_id=? ORDER BY s.step_index,j.key`).all(event_ref);
  return { db, approve, send, get_request, result, watch, watch_ref, event_ref, calls };
}

test("Session refuses a premature completion before cancellation and returns both results in order", async t => {
  const app = await setup_for_tests(t);
  const first = await app.get_request(0);
  const { revision } = app.watch();
  assert.equal(app.db.prepare("UPDATE watches SET revision=revision+1 WHERE id=? AND revision=?")
    .run(app.watch_ref, revision).changes, 1);
  const cancel = { kind: "observation", watch_ref: app.watch_ref, expected_revision: revision, reason: "用户要求取消" };
  answer_for_tests(first.response, [tool("record_input_processing", "early", done), tool("cancel_watch", "stale", cancel)]);
  const next = await app.get_request(1);
  const results = tool_results.parse(next.body.messages.at(-1)?.content);
  assert.deepEqual(results.map(result => result.tool_use_id), ["early", "stale"]);
  assert.deepEqual(results.map(result => result.is_error), [true, true]);
  assert.deepEqual(app.calls().map(call => call.status), ["failed", "failed"]);
  assert.deepEqual(app.watch(), { status: "active", revision: revision + 1 });
  assert.equal((await app.result()).state, "pending");
  const replies = () => app.db.prepare("SELECT content_json FROM outbox_messages WHERE dedupe_key=?")
    .all(`http:reply:${app.event_ref}`);
  assert.equal(replies().length, 0);
  const refused = await app.send(app.approve, "before-cancellation");
  assert.equal(refused.reason, "pending_text");
  assert.equal(app.db.prepare("SELECT count(*) n FROM account_bindings").get()?.n, 0);
  const explanation = "观察版本已变化，本次未取消。";
  answer_for_tests(next.response, [text(explanation)]);
  await wait_for_for_tests(() => replies().length === 1);
  assert.equal((await app.result()).text, explanation);
  assert.deepEqual(await app.send(app.approve, "before-cancellation"), refused);
});

for (const explicit of [true, false]) {
  test(`Session stale cancellation preserves the approval barrier before ${explicit ? "explicit" : "implicit"} completion`, async t => {
    const app = await setup_for_tests(t);
    const first = await app.get_request(0);
    const basis = z.object({ context: z.object({ watches: z.array(watch_row.extend({ watch_ref: z.uuid() })) }) })
      .parse(JSON.parse(z.string().parse(first.body.messages[0]?.content)));
    const observed = basis.context.watches.find(w => w.watch_ref === app.watch_ref);
    assert.ok(observed);
    // Advance the synthetic observation while the model is running, without introducing another input.
    assert.equal(app.db.prepare("UPDATE watches SET revision=revision+1 WHERE id=? AND revision=?")
      .run(app.watch_ref, observed.revision).changes, 1);
    const cancel = { kind: "observation", watch_ref: app.watch_ref, expected_revision: observed.revision, reason: "用户要求取消" };
    answer_for_tests(first.response, [tool("cancel_watch", "stale", cancel),
      explicit ? tool("record_input_processing", "early-done", done) : text(reply), tool("build_session_context", "read", {})]);
    await wait_for_for_tests(() => app.calls().length === (explicit ? 3 : 2)
      && app.calls().every(call => call.status === "failed" || call.status === "succeeded"));
    const pending = await app.result();
    const refusal = await app.send(app.approve, "early-approval");
    t.diagnostic(JSON.stringify({ state: pending.state, approval: refusal.reason ?? refusal.state,
      tools: app.calls().map(call => [call.tool_name, call.status]) }));
    assert.equal(pending.state, "pending");
    assert.equal(refusal.reason, "pending_text");
    assert.equal(app.db.prepare("SELECT count(*) n FROM account_bindings").get()?.n, 0);

    const next = await app.get_request(1);
    const results = tool_results.parse(next.body.messages.at(-1)?.content);
    assert.deepEqual(results.map(result => result.tool_use_id), explicit ? ["stale", "early-done", "read"] : ["stale", "read"]);
    assert.deepEqual(app.watch(), { status: "active", revision: observed.revision + 1 });

    if (explicit) {
      assert.equal(results[1]?.is_error, true);
      assert.equal(results[1]?.content, rejection);
      answer_for_tests(next.response, [tool("cancel_watch", "retry-stale", cancel), tool("cancel_watch", "retry-again", cancel)]);
      const retry = await app.get_request(2);
      assert.deepEqual(tool_results.parse(retry.body.messages.at(-1)?.content), ["retry-stale", "retry-again"].map(tool_use_id => ({
        type: "tool_result", tool_use_id, content: rejection, is_error: true,
      })));
      const current = { ...cancel, expected_revision: observed.revision + 1 };
      answer_for_tests(retry.response, [tool("cancel_watch", "current", current), tool("cancel_watch", "duplicate", current),
        tool("record_input_processing", "recovered-done", done)]);
    } else {
      const failure_visible = results[0]?.is_error === true;
      answer_for_tests(next.response, [text(failure_visible ? "观察版本已变化，本次未取消。" : reply)]);
    }
    await wait_for_for_tests(() => app.db.prepare("SELECT semantic_status FROM inbox_events WHERE id=?")
      .get(app.event_ref)?.semantic_status === "processed");
    assert.equal((await app.result()).text, explicit ? reply : "观察版本已变化，本次未取消。");
    assert.deepEqual(app.watch(), { status: explicit ? "cancelled" : "active", revision: observed.revision + (explicit ? 2 : 1) });
    const cancels = app.calls().filter(call => call.tool_name === "cancel_watch");
    assert.deepEqual(cancels.map(call => call.status), explicit
      ? ["failed", "failed", "failed", "succeeded", "succeeded"] : ["failed"]);
    if (explicit) {
      assert.equal(cancels[4]?.canonical_call_id, cancels[3]?.id);
      const finishes = app.calls().filter(call => call.tool_name === "record_input_processing");
      assert.deepEqual(finishes.map(call => [call.status, call.idempotency_key]), [
        ["failed", `session:${app.event_ref}`], ["succeeded", `session:${app.event_ref}:retry`],
      ]);
    }
    assert.equal(results[0]?.is_error, true);
    assert.equal(results[0]?.content, rejection);
    assert.equal(results.at(-1)?.is_error, undefined);
    assert.match(results.at(-1)?.content ?? "", /"context_json"/);
    assert.equal(app.db.prepare("SELECT count(*) n FROM outbox_messages WHERE dedupe_key=?").get(`http:reply:${app.event_ref}`)?.n, 1);
    assert.deepEqual(await app.send(app.approve, "early-approval"), refusal);
    assert.equal((await app.send(app.approve, "new-approval")).state, "active");
  });
}

function setup_registration_for_tests(t: TestContext, content: ReturnType<typeof tool>[]) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(readFileSync(new URL("../../src/store/schema.sql", import.meta.url), "utf8"));
  const operations = { ...database_operations, ...session_operations };
  function execute<R>(operation: { mode: "read" | "write"; run(db: DatabaseSync, args: unknown): R }, args: unknown) {
    return run_transaction(db, operation.mode, 1, undefined, () => operation.run(db, args));
  }
  const session = execute(operations.record_session_command, { operation: { kind: "create", args: { name: "Tool recovery" } },
    origin: { channel: "http" }, request_id: randomUUID(), now: Date.now() });
  assert.equal(session.kind, "receipt");
  const session_ref = z.uuid().parse(JSON.parse(session.json).result.session_ref);
  const scope_ref = z.uuid().parse(db.prepare("SELECT id FROM conversation_scopes WHERE session_id=?").get(session_ref)?.id);
  const event = execute(operations.record_inbound_event, { received_at: Date.now(),
    authorization: { scope_ref, source: "http", principal: api_principal }, event: { kind: "user_message",
      source_event_id: randomUUID(), payload_json: JSON.stringify({ text: "Save discussion background" }) } });
  assert.equal(event.kind, "accepted");
  const input_ref = event.event_ref;
  function claim_for_tests() {
    const claim = execute(operations.claim_scope_work, { scope_ref, lease_owner: randomUUID(), lease_ms: 60_000 });
    assert.ok(claim);
    return claim;
  }
  let claim = claim_for_tests();
  let core = { core_instance: randomUUID(), api_enabled: true, telegram: null };
  const work = () => ({ scope: claim.scope, run_ref: claim.run_ref, claim_generation: claim.claim_generation });
  const access = () => execute(operations.get_session_access, { ...core, work: work() });
  const step = execute(operations.prepare_run_step, { claim, model: { provider: "anthropic", model, access: access() } });
  assert.equal(step.kind, "model");
  const response_json = JSON.stringify({ model, role: "assistant", type: "message", id: randomUUID(),
    usage: { input_tokens: 42, output_tokens: 12 }, stop_reason: "tool_use", content });
  const batch = execute(operations.record_model_reply, { claim, model_call_ref: step.model_call_ref,
    reply: { response_json, tools: parse_session_reply(response_json).tools } });
  assert.ok(batch);
  const { tools, step_ref, model_call_ref } = batch;
  function request_for_tests(index: number) {
    const call = tools[index];
    assert.ok(call);
    const request = session_request.parse({ kind: "session_tool", tool_name: call.tool_name, args: JSON.parse(call.args_json),
      host: { ...work(), core_instance: core.core_instance, input_ref, tool_call_ref: call.tool_call_ref, model_call_ref } });
    return { ...core, request };
  }
  function seed_call_for_tests(index: number, key: string, status: "running" | "failed", error: object | null = null) {
    const { tool_name, args, host } = request_for_tests(index).request;
    const json = JSON.stringify(args);
    const now = Date.now();
    db.prepare(`INSERT INTO tool_calls (id,step_id,model_call_id,input_id,host_call_id,tool_name,args_digest,args_json,
      idempotency_key,status,claim_generation,schema_version,created_at,finished_at,error_json)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,1,?,?,?)`).run(host.tool_call_ref, step_ref, host.model_call_ref, input_ref,
        host.tool_call_ref, tool_name, createHash("sha256").update(json).digest("hex"), json, key, status,
        host.claim_generation, now, status === "failed" ? now : null, error ? JSON.stringify(error) : null);
  }
  function reclaim_for_tests() {
    db.prepare("UPDATE agent_runs SET lease_expires_at=? WHERE id=?").run(Date.now(), claim.run_ref);
    claim = claim_for_tests();
    core = { ...core, core_instance: randomUUID() };
  }
  return { db, session_ref, input_ref, access, request: request_for_tests, seed: seed_call_for_tests, reclaim: reclaim_for_tests,
    register: (index: number) => execute(operations.register_session_tool, request_for_tests(index)),
    commit: (index: number) => execute(operations.commit_session_tool, request_for_tests(index)),
    row: (index: number) => db.prepare("SELECT * FROM tool_calls WHERE id=?").get(request_for_tests(index).request.host.tool_call_ref),
  };
}

function tool_receipt_for_tests(request: SessionTool, outcome: object) {
  return { schema_version: 1, kind: "session_tool", tool_name: request.tool_name, tool_call_ref: request.host.tool_call_ref,
    input_ref: request.host.input_ref, outcome };
}

test("Session commit rejects a saved retry with no failed business call", t => {
  const app = setup_registration_for_tests(t, [tool("record_input_processing", "finish", done)]);
  app.seed(0, `session:${app.input_ref}:retry`, "running");
  const original = app.row(0);
  assert.throws(() => app.register(0), /Invalid saved Session call/);
  assert.throws(() => app.commit(0), /Invalid saved Session call/);
  assert.deepEqual(app.row(0), original);
  assert.equal(app.db.prepare("SELECT semantic_status FROM inbox_events WHERE id=?").get(app.input_ref)?.semantic_status, "pending");
});

for (const legacy of [false, true]) {
  test(`Session commit resumes ${legacy ? "legacy" : "new"} registration and replays the original result`, t => {
    const app = setup_registration_for_tests(t, [tool("record_input_processing", "finish", done)]);
    const key = `session:${app.input_ref}`;
    if (legacy) {
      app.seed(0, key, "running");
    } else {
      assert.throws(() => app.commit(0), /Invalid saved Session call/);
      assert.equal(app.row(0), undefined);
      assert.equal(app.db.prepare("SELECT semantic_status FROM inbox_events WHERE id=?").get(app.input_ref)?.semantic_status, "pending");
      app.register(0);
    }
    const running = app.row(0);
    assert.equal(running?.status, "running");
    assert.equal(running.idempotency_key, key);
    assert.equal(running.finished_at, null);
    assert.equal(running.result_json, null);
    app.reclaim();
    app.register(0);
    assert.deepEqual(app.row(0), running);
    const accepted = app.commit(0);
    assert.equal(accepted.outcome.kind, "accepted");
    const message_ref = z.uuid().parse(app.db.prepare("SELECT id FROM outbox_messages WHERE dedupe_key=?")
      .get(`http:reply:${app.input_ref}`)?.id);
    assert.deepEqual(accepted, tool_receipt_for_tests(app.request(0).request, { kind: "accepted",
      value: { kind: "done", input_ref: app.input_ref, message_refs: [message_ref] } }));
    const finished = app.row(0);
    assert.equal(finished?.idempotency_key, key);
    assert.equal(finished?.claim_generation, app.request(0).request.host.claim_generation);
    assert.equal(finished?.created_at, running.created_at);
    app.reclaim();
    app.register(0);
    assert.deepEqual(app.commit(0), accepted);
    assert.deepEqual(app.access().receipts, [accepted]);
    assert.deepEqual(app.row(0), finished);
    assert.equal(app.db.prepare("SELECT count(*) n FROM outbox_messages WHERE dedupe_key=?").get(`http:reply:${app.input_ref}`)?.n, 1);
  });
}

for (const legacy of [false, true]) {
  test(`Session retries failed ${legacy ? "legacy and new" : "new"} effects and aliases the first success`, t => {
    const source = randomUUID();
    const args = { target: { kind: "create" }, sources: [{ record_ref: source, revision: 1 }], content: "Keep this background" };
    const failure_count = legacy ? 5 : 3;
    const success_index = failure_count;
    const alias_index = success_index + 1;
    const calls = Array.from({ length: failure_count + 2 }, (_, index) => tool("record_memory", `memory-${index}`, args));
    const app = setup_registration_for_tests(t, [...calls, tool("build_session_context", "first-read", {}),
      tool("build_session_context", "second-read", {})]);
    const key = `session:${app.input_ref}:${createHash("sha256").update(JSON.stringify(args)).digest("hex")}`;
    const rejected = { kind: "rejected", reason: "invalid_reference" };
    const old_failures = legacy ? [key, `${key}:retry`, `${key}:failed:${app.request(2).request.host.tool_call_ref}`] : [];
    for (const [index, old_key] of old_failures.entries()) app.seed(index, old_key, "failed", rejected);
    const receipts = [];
    for (let index = 0; index < failure_count; index++) {
      app.register(index);
      const stored = app.row(index);
      assert.equal(stored?.status, index < old_failures.length ? "failed" : "running");
      assert.equal(typeof stored?.idempotency_key, "string");
      app.register(index);
      assert.deepEqual(app.row(index), stored);
      const result = app.commit(index);
      assert.deepEqual(result, tool_receipt_for_tests(app.request(index).request, rejected));
      assert.equal(app.row(index)?.idempotency_key, stored?.idempotency_key);
      receipts.push(result);
    }
    assert.equal(app.db.prepare("SELECT count(*) n FROM context_records WHERE kind='memory'").get()?.n, 0);
    app.db.prepare(`INSERT INTO context_records (id,kind,session_id,scope_json,source,revision,content_json,schema_version,created_at)
      VALUES (?,'summary',?,'{}','synthetic',1,'{}',1,?)`).run(source, app.session_ref, Date.now());
    app.register(success_index);
    const accepted = app.commit(success_index);
    const record_ref = z.uuid().parse(app.db.prepare("SELECT id FROM context_records WHERE kind='memory'").get()?.id);
    assert.deepEqual(accepted, tool_receipt_for_tests(app.request(success_index).request,
      { kind: "accepted", value: { record_ref, revision: 1 } }));
    assert.deepEqual(app.commit(0), receipts[0]);
    assert.deepEqual(app.commit(failure_count - 1), receipts.at(-1));
    assert.deepEqual(app.commit(success_index), accepted);
    const canonical = app.row(success_index);
    const successful_key = z.string().parse(canonical?.idempotency_key);
    assert.throws(() => app.seed(alias_index, successful_key, "running"),
      /UNIQUE constraint failed: tool_calls.tool_name, tool_calls.idempotency_key/);
    app.register(alias_index);
    const alias = app.row(alias_index);
    assert.equal(alias?.status, "running");
    assert.equal(alias.idempotency_key, null);
    assert.equal(alias.canonical_call_id, accepted.tool_call_ref);
    assert.equal(alias.result_json, null);
    assert.deepEqual(app.access().receipts, [...receipts, accepted]);
    app.reclaim();
    app.register(alias_index);
    assert.deepEqual(app.row(alias_index), alias);
    const duplicate = app.commit(alias_index);
    assert.deepEqual(duplicate, tool_receipt_for_tests(app.request(alias_index).request,
      { kind: "duplicate", canonical_tool_call_ref: accepted.tool_call_ref, result: accepted.outcome }));
    const finished = app.row(alias_index);
    assert.equal(finished?.status, "succeeded");
    assert.deepEqual(app.commit(alias_index), duplicate);
    assert.deepEqual(app.row(alias_index), finished);
    assert.deepEqual(app.row(success_index), canonical);
    receipts.push(accepted, duplicate);
    for (const index of [alias_index + 1, alias_index + 2]) {
      app.register(index);
      assert.equal(app.row(index)?.status, "running");
      assert.equal(app.row(index)?.idempotency_key, null);
      assert.equal(app.row(index)?.canonical_call_id, null);
      const result = app.commit(index);
      assert.equal(result.outcome.kind, "accepted");
      receipts.push(result);
    }
    assert.deepEqual(app.access().receipts, receipts);
    assert.equal(app.db.prepare("SELECT count(*) n FROM context_records WHERE kind='memory'").get()?.n, 1);
    assert.equal(app.db.prepare("SELECT count(*) n FROM context_links WHERE relation='derived_from' AND target_record_id=?").get(source)?.n, 1);
    assert.equal(app.db.prepare("SELECT count(DISTINCT idempotency_key) n FROM tool_calls WHERE tool_name='record_memory'").get()?.n,
      failure_count + 1);
  });
}

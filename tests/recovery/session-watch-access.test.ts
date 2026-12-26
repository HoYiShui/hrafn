import { seed_model_for_tests } from "../scenarios/model-fixture.js";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempDisposableSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { z } from "zod";
import { api_principal } from "../../src/adapters/http/protocol.js";
import { start_agent } from "../../src/bootstrap/agent.js";
import { start_core_instance } from "../../src/bootstrap/core-lock.js";
import { parse_session_reply, session_request } from "../../src/contracts/conversation.js";
import type { RunClaim } from "../../src/runtime/run_lifecycle.js";
import { initialize_connection, run_transaction } from "../../src/store/db-connection.js";
import { database_operations } from "../../src/store/db-operations.js";
import { session_operations } from "../../src/tool_runtime/session.js";
import { wait_for_for_tests } from "../scenarios/core-fixture.js";

const read = { type: "tool_use", id: "read", name: "build_session_context", input: {} };
const model = "synthetic-watch";
const reply = (content: object[], stop_reason = "tool_use") => ({ model, role: "assistant", type: "message", id: randomUUID(),
  usage: { input_tokens: 5, output_tokens: 8 }, stop_reason, content });
const operations = { ...database_operations, ...session_operations };

async function setup_watch_for_tests(t: TestContext, channel: "http" | "telegram" = "http") {
  const directory = mkdtempDisposableSync(join(realpathSync(tmpdir()), "watch-access-"));
  const path = join(directory.path, "isolated.sqlite");
  let db = new DatabaseSync(path);
  let shutdown = new AbortController();
  t.after(() => { shutdown.abort(); db.close(); directory.remove(); });
  await initialize_connection(db, 1000);
  const telegram = { source: "telegram:123", users: ["42"], chats: ["-321"] };
  const topic = { channel: "telegram", source: telegram.source, user_id: "42", raw: "/session review",
    target: { channel: "telegram", chat_id: "-321", topic: { kind: "topic", topic_id: "7" } } };
  const core = { api_enabled: true, telegram, core_instance: start_core_instance(path, shutdown.signal) };
  async function restart() {
    shutdown.abort();
    db.close();
    db = new DatabaseSync(path);
    await initialize_connection(db, 1000);
    shutdown = new AbortController();
    core.core_instance = start_core_instance(path, shutdown.signal);
  }
  function execute<R>(operation: { mode: "read" | "write"; run(db: DatabaseSync, args: unknown): R }, args?: unknown) {
    return run_transaction(db, operation.mode, 1, undefined, () => operation.run(db, args));
  }
  function command(operation: object, now = Date.now(), origin: object = { channel: "http" }) {
    const receipt = execute(operations.record_session_command, { operation, origin, request_id: randomUUID(), now });
    assert.equal(receipt.kind, "receipt");
    return z.looseObject({ state: z.string() }).parse(JSON.parse(receipt.json).result);
  }
  const session_ref = z.uuid().parse(command({ kind: "create", args: { name: "Periodic review" } }, Date.now(),
    channel === "telegram" ? topic : { channel }).session_ref);
  const scope_ref = z.uuid().parse(db.prepare("SELECT id FROM conversation_scopes WHERE session_id=?").get(session_ref)?.id);
  const post = (body: unknown, now?: number) => command({ kind: "command", session_ref, command: body }, now);
  const version = post({ kind: "system_version", content: { trading_logic: "Review", entry_exit_conditions: "Discuss",
    position_management: "Observe" } });
  const system_version_ref = post(version.approve).version_ref;
  const due_at_ms = Date.now();
  const { watch_ref } = post({ kind: "register_watch", args: { kind: "create", draft: { kind: "observation",
    system_version_ref, scope: { kind: "session", session_ref }, purpose: "Review", condition: "Observe",
    trigger: { kind: "review", due_at_ms, interval_ms: 60_000 } } } }, due_at_ms);
  const [ticket] = execute(operations.list_pending_watches);
  assert.ok(ticket);
  assert.ok(execute(operations.record_registration, { ...ticket, now: Date.now() }));
  execute(operations.advance_watches);
  const input_ref = z.uuid().parse(db.prepare("SELECT id FROM inbox_events WHERE kind='watch'").get()?.id);
  function cancel() {
    assert.equal(post({ kind: "cancel_watch", args: { kind: "observation", watch_ref, expected_revision: 3,
      reason: "Cancel review" } }).state, "cancelled");
  }
  function send() {
    const event = execute(operations.record_inbound_event, { received_at: Date.now(),
      authorization: { scope_ref, source: "http", principal: api_principal }, event: { kind: "user_message",
        source_event_id: randomUUID(), payload_json: JSON.stringify({ text: "Fresh question" }) } });
    assert.equal(event.kind, "accepted");
    return event.event_ref;
  }
  function results() {
    return db.prepare(`SELECT c.state_json FROM checkpoints c JOIN inbox_events e ON e.run_id=c.run_id
      WHERE e.id=? AND json_extract(c.state_json,'$.kind')='tool_result' ORDER BY c.sequence`).all(input_ref)
      .map(row => JSON.parse(String(row.state_json)).completed_tool_result);
  }
  return { get db() { return db; }, path, core, execute, cancel, send, scope_ref, input_ref, restart, results };
}

async function prepare_watch_batch_for_tests(t: TestContext, content: object[], channel: "http" | "telegram" = "telegram") {
  const app = await setup_watch_for_tests(t, channel);
  const { execute, core, scope_ref, input_ref } = app;
  function claim_work() {
    const claim = execute(operations.claim_scope_work, { scope_ref, lease_owner: randomUUID(), lease_ms: 90_000 });
    assert.ok(claim);
    return claim;
  }
  const work = ({ scope, run_ref, claim_generation }: RunClaim) => ({ scope, run_ref, claim_generation });
  const access = (claim: RunClaim) => execute(operations.get_session_access, { ...core, work: work(claim) });
  const prepare = (claim: RunClaim) => execute(operations.prepare_run_step,
    { claim, model: { provider: "anthropic", model, access: access(claim) } });
  const claim = claim_work();
  const step = prepare(claim);
  assert.equal(step.kind, "model");
  assert.equal(step.input.active_input_ref, input_ref);
  const response_json = JSON.stringify(reply(content));
  const batch = execute(operations.record_model_reply, { claim, model_call_ref: step.model_call_ref,
    reply: { response_json, tools: parse_session_reply(response_json).tools } });
  assert.ok(batch);
  const calls = batch.tools.map(call => ({ ...core, request: session_request.parse({ kind: "session_tool",
    tool_name: call.tool_name, args: JSON.parse(call.args_json), host: { ...work(claim), input_ref,
      core_instance: core.core_instance, tool_call_ref: call.tool_call_ref, model_call_ref: batch.model_call_ref } }) }));
  const complete = (claim: RunClaim) => execute(operations.record_step_completion, { claim, model_call_ref: batch.model_call_ref });
  return { app, claim_work, access, prepare, claim, calls, complete };
}

test("Session agent closes a periodic Watch cancelled between tool registration and commit", async t => {
  const { db, path, core, execute, cancel, send, scope_ref, input_ref, results } = await setup_watch_for_tests(t);
  const messages = db.prepare("SELECT * FROM outbox_messages WHERE dedupe_key LIKE 'follow:%'");
  const original = messages.all();
  assert.deepEqual(original.map(row => row.status), ["sent"]);
  const visible: string[][] = [];
  let fresh: string | undefined;
  t.mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => {
    const body = JSON.parse(String(options.body));
    switch (new URL(url).pathname) {
      case "/v1/session/access": return Response.json({ ...execute(operations.get_session_access, { ...core, work: body }),
        core_instance: core.core_instance });
      case "/v1/model/invoke": {
        const call = db.prepare("SELECT request_json FROM model_calls WHERE id=?").get(body.model_call_ref);
        const { inputs } = JSON.parse(JSON.parse(String(call?.request_json)).messages[0].content);
        visible.push(inputs.map((input: { input_ref: string }) => input.input_ref));
        const response_json = JSON.stringify(visible.length === 1 ? reply([read]) : reply([{ type: "text", text: "Fresh answer" }], "end_turn"));
        return Response.json({ kind: "reply", reply: { response_json, tools: parse_session_reply(response_json).tools } });
      }
      case "/v1/tools": {
        const request = session_request.parse(body);
        const args = { ...core, request };
        execute(operations.register_session_tool, args);
        if (request.host.input_ref === input_ref) {
          cancel();
          fresh = send();
        }
        try { return Response.json(execute(operations.commit_session_tool, args)); }
        catch (error) {
          if (!(error instanceof Error) || error.message !== "Ineligible Session input") throw error;
          return new Response(null, { status: 403 });
        }
      }
      default: throw new Error("Unexpected request");
    }
  });
  const mask = process.umask();
  seed_model_for_tests(path, { TEST_MODEL: model, TEST_MODEL_URL: "http://127.0.0.1:8112", TEST_MODEL_KEY: randomUUID() });
  const agent = start_agent({ kind: "agent", HRAFN_DB_PATH: path, TOOL_RUNTIME_PORT: 8111, TOOL_RUNTIME_TOKEN: randomUUID() });
  try {
    await wait_for_for_tests(() => !!fresh && !db.prepare("SELECT 1 FROM inbox_events WHERE semantic_status='pending' AND id=?").get(fresh)
      && !db.prepare("SELECT 1 FROM agent_runs WHERE status='running'").get());
  } finally {
    process.emit("disconnect");
    await agent;
    process.umask(mask);
  }
  assert.deepEqual(visible, [[input_ref], [fresh]]);
  assert.partialDeepStrictEqual(execute(operations.get_client_result, { scope_ref, event_ref: fresh }),
    { state: "reply", text: "Fresh answer" });
  assert.deepEqual(messages.all(), original);
  const outcome = db.prepare(`SELECT r.status run,j.status driver,e.semantic_status input,t.status tool,
    json_extract(e.processing_json,'$.kind') disposition,json_extract(t.error_json,'$.reason') reason,t.id
    FROM inbox_events e JOIN agent_runs r ON r.id=e.run_id JOIN jobs j ON j.run_id=r.id AND j.kind='session_driver'
    JOIN tool_calls t ON t.input_id=e.id WHERE e.id=?`).get(input_ref);
  assert.ok(outcome);
  const { id, ...state } = outcome;
  assert.deepEqual(state, { run: "failed", driver: "dead_letter", input: "processed", tool: "failed",
    disposition: "inapplicable", reason: "input_not_eligible" });
  assert.deepEqual(results(), [[{ tool_call_ref: id, tool_use_id: "read", status: "failed" }]]);
});

for (const timing of ["cancel before max_tokens", "cancel after max_tokens", "restart after max_tokens", "next period"]) {
  test(`Core retires a stale Watch input on a failed Run: ${timing}`, async t => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const { app, claim, calls, complete, prepare } = await prepare_watch_batch_for_tests(t, [read], "http");
    const { execute, input_ref } = app;
    execute(operations.register_session_tool, calls[0]);
    assert.equal(execute(operations.commit_session_tool, calls[0]).outcome.kind, "accepted");
    assert.equal(complete(claim), "completed");
    const step = prepare(claim);
    assert.equal(step.kind, "model");
    assert.equal(step.input.active_input_ref, input_ref);
    const event = () => app.db.prepare(`SELECT run_id,incorporated_checkpoint_id,semantic_status,processing_json
      FROM inbox_events WHERE id=?`).get(input_ref);
    const reminder = () => app.db.prepare("SELECT * FROM outbox_messages WHERE dedupe_key=?").get(`follow:${input_ref}`);
    const tools = () => app.db.prepare("SELECT * FROM tool_calls").all();
    const original = event(), sent = reminder(), receipts = tools(), results = app.results();
    assert.equal(sent?.status, "sent");
    assert.equal(original?.run_id, claim.run_ref);
    assert.equal(original?.semantic_status, "pending");
    if (timing === "cancel before max_tokens" || timing === "restart after max_tokens") app.cancel();
    assert.equal(execute(operations.has_watch_work, Date.now()), false);
    assert.deepEqual(event(), original);
    assert.equal(execute(operations.record_model_failure, { claim, model_call_ref: step.model_call_ref, status: "max_tokens" }), false);
    const run = () => app.db.prepare("SELECT * FROM agent_runs WHERE id=?").get(claim.run_ref);
    const failed = run();
    assert.equal(failed?.status, "failed");
    assert.equal(JSON.parse(String(failed.error_json)).kind, "model_failure");
    if (timing === "restart after max_tokens") {
      await app.restart();
      assert.deepEqual(event(), original);
      execute(operations.recover_watch_work);
    } else if (timing === "cancel after max_tokens") {
      assert.equal(execute(operations.has_watch_work, Date.now()), false);
      app.cancel();
    } else {
      if (timing === "next period") t.mock.timers.tick(60_000);
      if (execute(operations.has_watch_work, Date.now())) execute(operations.advance_watches);
    }
    assert.deepEqual({ ...event() }, { ...original, semantic_status: "processed", processing_json: '{"kind":"inapplicable"}' });
    assert.equal(execute(operations.has_watch_work, Date.now()), false);
    assert.deepEqual(run(), failed);
    assert.deepEqual(reminder(), sent);
    assert.deepEqual(tools(), receipts);
    assert.deepEqual(app.results(), results);
    const pending = app.db.prepare(`SELECT json_extract(payload_json,'$.trigger_generation') generation FROM inbox_events
      WHERE kind='watch' AND semantic_status='pending'`).all();
    assert.deepEqual(pending.map(row => row.generation), timing === "next period" ? [2] : []);
  });
}

test("A lost Watch denial survives restart and preserves the first result and the next period", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { app, claim_work, access, claim, calls, complete } = await prepare_watch_batch_for_tests(t, [read, { ...read, id: "late" }]);
  const { execute, input_ref } = app;
  const [first, late] = calls;
  assert.ok(first && late);
  execute(operations.register_session_tool, first);
  assert.equal(execute(operations.commit_session_tool, first).outcome.kind, "accepted");
  const original = app.db.prepare("SELECT * FROM tool_calls").get();
  execute(operations.register_session_tool, late);
  t.mock.timers.tick(60_000);
  assert.throws(() => execute(operations.commit_session_tool, late), /Ineligible Session input/);
  execute(operations.advance_watches);
  assert.equal(access(claim).allowed, false);
  await app.restart();
  t.mock.timers.tick(30_001);
  const resumed = claim_work();
  assert.equal(resumed.run_ref, claim.run_ref);
  assert.equal(resumed.claim_generation, claim.claim_generation + 1);
  assert.throws(() => complete(claim), /Invalid or expired Run claim/);
  assert.throws(() => execute(operations.commit_session_tool, late), /Invalid or expired Run claim/);
  // No second access check or denied flag. Completion must use the refusal committed before the restart.
  assert.equal(complete(resumed), "unfinished");
  assert.deepEqual(app.db.prepare("SELECT * FROM tool_calls WHERE id=?").get(first.request.host.tool_call_ref), original);
  assert.deepEqual(app.results(), [[{ tool_call_ref: first.request.host.tool_call_ref, tool_use_id: "read", status: "succeeded" },
    { tool_call_ref: late.request.host.tool_call_ref, tool_use_id: "late", status: "failed" }]]);
  const reminders = app.db.prepare(`SELECT e.id,e.semantic_status,m.status,m.attempts FROM inbox_events e JOIN outbox_messages m
    ON m.dedupe_key='follow:'||e.id ORDER BY e.seq`).all();
  assert.deepEqual(reminders.map(row => [row.semantic_status, row.status, row.attempts]),
    [["processed", "cancelled", 0], ["pending", "queued", 0]]);
  assert.equal(reminders[0]?.id, input_ref);
  const next = access(claim_work());
  assert.equal(next.allowed, true);
  assert.deepEqual(next.visible_input_refs, [reminders[1]?.id]);
});

for (const status of ["running", "response_lost"]) {
  test(`Restart after Watch cancellation preserves an unregistered tail behind a ${status} call`, async t => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const { app, claim, calls, prepare, claim_work, access } = await prepare_watch_batch_for_tests(t, [read, { ...read, id: "unattempted" }]);
    const { execute } = app;
    assert.throws(() => execute(operations.commit_session_tool, calls[0]), /Invalid saved Session call/);
    assert.equal(app.db.prepare("SELECT count(*) n FROM tool_calls").get()?.n, 0);
    execute(operations.register_session_tool, calls[0]);
    if (status === "response_lost") app.db.exec("UPDATE tool_calls SET status='response_lost',finished_at=created_at");
    app.db.exec(`UPDATE outbox_messages SET status='response_lost',delivery_result_json='{"kind":"response_lost"}'
      WHERE dedupe_key LIKE 'follow:%'`);
    const reminders = () => app.db.prepare("SELECT * FROM outbox_messages WHERE dedupe_key LIKE 'follow:%'").all();
    const tools = () => app.db.prepare("SELECT * FROM tool_calls").all();
    const before = reminders();
    const registered = tools();
    app.cancel();
    await app.restart();
    t.mock.timers.tick(90_001);
    assert.throws(() => access(claim), /Invalid or expired Run claim/);
    assert.deepEqual(tools(), registered);
    assert.equal(prepare(claim_work()).kind, "blocked");
    if (status === "response_lost") assert.deepEqual(tools(), registered);
    else assert.deepEqual(tools().map(row => [row.id, row.status]), [[registered[0]?.id, "failed"]]);
    assert.deepEqual(reminders(), before);
    assert.deepEqual(app.results(), []);
  });
}

test("A fixed notification only offers silent completion and keeps its one queued notice", async t => {
  const done = { type: "tool_use", id: "fixed-done", name: "record_input_processing", input: {
    kind: "done", basis: "Core queued the reminder", outcome: { kind: "no_reply", reason: "already_addressed", explanation: "Fixed review" },
  } };
  const { app, claim, calls, complete } = await prepare_watch_batch_for_tests(t, [done], "http");
  const request = JSON.parse(String(app.db.prepare("SELECT request_json FROM model_calls").get()?.request_json));
  assert.deepEqual(request.tools.map((tool: { name: string }) => tool.name), ["record_input_processing"]);
  assert.match(request.system, /already queued the fixed notification/);
  assert.doesNotMatch(request.system, /market event|draw_chart|build_session_context|get_account_facts|record_order_confirmation/);
  const { input_schema } = request.tools[0];
  assert.equal(input_schema.properties.kind.const, "done");
  assert.equal(input_schema.properties.outcome.properties.kind.const, "no_reply");
  assert.equal(input_schema.properties.outcome.properties.reason.const, "already_addressed");
  assert.doesNotMatch(JSON.stringify(input_schema), /blocking_clarification|memory_failure_acknowledged|no_action_required|"reply"/);
  app.execute(operations.register_session_tool, calls[0]);
  const result = app.execute(operations.commit_session_tool, calls[0]);
  assert.deepEqual(result.outcome, { kind: "accepted", value: { kind: "done", input_ref: app.input_ref, message_refs: [] } });
  assert.equal(complete(claim), "completed");
  assert.equal(app.db.prepare("SELECT count(*) n FROM outbox_messages WHERE dedupe_key='follow:'||?").get(app.input_ref)?.n, 1);
  assert.equal(app.db.prepare("SELECT count(*) n FROM outbox_messages WHERE dedupe_key='http:reply:'||?").get(app.input_ref)?.n, 0);
});

test("A missing context source remains a business rejection on a current Watch", async t => {
  const { app, access, prepare, claim, calls, complete } = await prepare_watch_batch_for_tests(t,
    [{ ...read, input: { source: { record_ref: randomUUID(), revision: 1 } } }]);
  app.execute(operations.register_session_tool, calls[0]);
  const receipt = app.execute(operations.commit_session_tool, calls[0]);
  assert.deepEqual(receipt.outcome, { kind: "rejected", reason: "invalid_reference" });
  const grant = access(claim);
  assert.equal(grant.allowed, true);
  assert.deepEqual(grant.receipts, [receipt]);
  assert.equal(complete(claim), "completed");
  const next = prepare(claim);
  assert.equal(next.kind, "model");
  assert.equal(next.input.active_input_ref, app.input_ref);
  assert.equal(app.db.prepare("SELECT error_json FROM agent_runs").get()?.error_json, null);
});

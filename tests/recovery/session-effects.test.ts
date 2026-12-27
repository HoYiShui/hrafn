import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { z } from "zod";
import { api_principal, discussion_input_prefix } from "../../src/adapters/http/protocol.js";
import { parse_session_reply, session_request, type SessionTool } from "../../src/contracts/conversation.js";
import { get_input_memory_failure, get_readable_record } from "../../src/context/conversation.js";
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

async function setup_for_tests(t: TestContext, { input = "请先取消观察", second_watch = false } = {}) {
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
  const watch = (ref: string) => watch_row.parse(db.prepare("SELECT status,revision FROM watches WHERE id=?").get(ref));
  async function register_watch_for_tests(purpose: string) {
    const registered = await send({ kind: "register_watch", args: { kind: "create", draft: { kind: "observation",
      scope: { kind: "session", session_ref: session }, system_version_ref, purpose, condition: "前低",
      trigger: { kind: "review", due_at_ms: Date.now() + 60_000 } } } });
    const ref = z.uuid().parse(registered.watch_ref);
    await wait_for_for_tests(() => watch(ref).status === "active");
    return ref;
  }
  const watch_ref = await register_watch_for_tests("复查");
  const other_watch_ref = second_watch ? await register_watch_for_tests("独立复查") : undefined;
  const draft = await send({ kind: "account_bind", account_ref: "demo-empty" });
  const approve = z.looseObject({}).parse(draft.approve);
  const id = "cancel-observation";
  const message = await app.api(`/v1/messages?scope=session:${session}`, { method: "POST", id, body: { text: input } });
  assert.equal(message.status, 201);
  const { event_ref } = z.object({ event_ref: z.uuid() }).parse(await message.json());
  const agent = run_entry_for_tests("src/bootstrap/main.ts", ["--roles=agent"], { ...tools, HRAFN_DB_PATH: app.db,
    TEST_MODEL_KEY: randomUUID(), TEST_MODEL: model, TEST_MODEL_URL: `http://127.0.0.1:${address.port}`, TEST_MODEL_TIMEOUT: "4000" });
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
  return { db, approve, send, get_request, result, watch: () => watch(watch_ref), watch_ref, other_watch_ref, event_ref, calls };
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

for (const independent of [false, true]) {
  test(`Session Watch feedback revision retry ${independent ? "preserves independent failures" : "clears the recovered failure"}`, async t => {
    const quote = "盘中刺穿少提醒，收盘没收回再提醒。";
    const app = await setup_for_tests(t, { input: quote, second_watch: independent });
    const first = await app.get_request(0);
    const { revision } = app.watch();
    const args = { target: { kind: "create" }, sources: [{ kind: "current_input" }], quote, content: "减少重复刺穿提醒",
      watch_feedback: { watch_ref: app.watch_ref, expected_revision: revision, quote } };
    assert.equal(app.db.prepare("UPDATE watches SET revision=revision+1 WHERE id=? AND revision=?")
      .run(app.watch_ref, revision).changes, 1);
    const other_attempts = independent ? [
      tool("record_memory", "other-watch", { ...args, watch_feedback: { ...args.watch_feedback, watch_ref: app.other_watch_ref, expected_revision: 1 } }),
      tool("record_memory", "other-content", { ...args, content: "另一个提醒要求" }),
      tool("record_memory", "other-excerpt", { ...args, watch_feedback: { ...args.watch_feedback, quote: "收盘没收回再提醒" } }),
    ] : [];
    answer_for_tests(first.response, [tool("record_memory", "stale", args), ...other_attempts, tool("list_watches", "refresh", {})]);
    const retry = await app.get_request(1);
    const results = tool_results.parse(retry.body.messages.at(-1)?.content);
    assert.deepEqual(results.slice(0, -1).map(({ is_error, content }) => [is_error, content]),
      Array.from({ length: 1 + other_attempts.length }, () => [true, rejection]));
    const { context_json } = z.object({ context_json: z.string() }).parse(JSON.parse(z.string().parse(results.at(-1)?.content)));
    const current = z.object({ watches: z.array(watch_row.extend({ watch_ref: z.uuid() })) })
      .parse(JSON.parse(context_json)).watches.find(w => w.watch_ref === app.watch_ref);
    assert.ok(current);
    assert.equal(current.revision, revision + 1);
    const corrected = { ...args, watch_feedback: { ...args.watch_feedback, expected_revision: current.revision } };
    answer_for_tests(retry.response, [tool("record_memory", "corrected", corrected), tool("record_memory", "repeat", corrected)]);
    const finish = await app.get_request(2);
    const failure = get_input_memory_failure(app.db, app.event_ref);
    const context = JSON.parse(z.string().parse(finish.body.messages[0]?.content)).context;
    const completion = { ...done, basis: "已核对观察反馈回执",
      outcome: { kind: "reply", reply: { content: "已保存这条观察的反馈。" } } };
    answer_for_tests(finish.response, [tool("record_input_processing", "finish", completion)]);
    await wait_for_for_tests(() => app.db.prepare("SELECT semantic_status FROM inbox_events WHERE id=?")
      .get(app.event_ref)?.semantic_status === "processed");
    const memories = app.calls().filter(call => call.tool_name === "record_memory");
    assert.deepEqual(memories.map(call => call.status), [...Array(1 + other_attempts.length).fill("failed"), "succeeded", "succeeded"]);
    assert.equal(memories.at(-1)?.canonical_call_id, memories.at(-2)?.id);
    assert.equal(app.db.prepare("SELECT count(*) n FROM context_records WHERE kind='memory'").get()?.n, 1);
    const result = await app.result();
    if (independent) {
      assert.deepEqual(failure, { saved: 1, failed: other_attempts.length, unavailable: 0 });
      assert.equal(context.memory_save_failed, true);
      assert.match(z.string().parse(result.text), /已保存 1 项记忆。 3 项记忆本次保存未成功。/);
    } else {
      assert.equal(failure, undefined);
      assert.equal(context.memory_save_failed, undefined);
      assert.equal(result.text, completion.outcome.reply.content);
    }
    assert.deepEqual(app.watch(), { status: "active", revision: revision + 1 });
  });
}

const attribution_tool = "record_fact_attribution";
const reject_attribution = { kind: "rejected", reason: "invalid_reference" };

function seed_attribution_fill_for_tests(db: DatabaseSync, fill_ref: string, executed_at: number, account = "demo-empty",
  observed_fill_id = "native-fill") {
  const source = randomUUID();
  const content = { order_id: 1, fills: [{ fill_id: observed_fill_id, price: "10.25", quantity: "0.2", executed_at_ms: executed_at }] };
  db.prepare(`INSERT INTO context_records (id,kind,account_id,scope_json,source,revision,content_json,schema_version,observed_at,created_at)
    VALUES (?,'observation',?,'{}','simulator:fill_events',1,?,1,?,?)`).run(source, account, JSON.stringify(content), executed_at, executed_at);
  db.prepare(`INSERT INTO fills (id,account_id,exchange_namespace,exchange_fill_id,attribution_source,price,quantity,observation_id,executed_at,recorded_at)
    VALUES (?,?,'BTC','native-fill','exchange','10.25','0.2',?,?,?)`).run(fill_ref, account, source, executed_at, executed_at);
}

test("current user attribution creates an Episode once and commits its receipt with the fact revision", (t) => {
  const fill_ref = randomUUID();
  let started_at_ms = 0;
  const fact = { kind: "fill", fill_ref };
  const app = setup_registration_for_tests(t, version_ref => {
    started_at_ms = Date.now();
    const args = { fact, target: { kind: "new_episode", system_version_ref: version_ref,
      start: { fact, started_at_ms }, previous: { kind: "first_episode" } }, basis: "这笔外部成交开启新一轮", expected_revision: 1 };
    return { text: `/attribute ${JSON.stringify(args)}`, content: [tool(attribution_tool, "first", args),
      tool(attribution_tool, "duplicate", args), tool(attribution_tool, "changed", { ...args, basis: "另一段理由" })] };
  });
  seed_attribution_fill_for_tests(app.db, fill_ref, started_at_ms);
  assert.throws(() => app.commit(0), /Invalid saved Session call/);
  app.register(0);
  const authorized = app.request(0);
  assert.throws(() => app.run_commit({ ...authorized, core_instance: randomUUID() }), /Expired core instance/);
  assert.throws(() => app.run_commit({ ...authorized, request: { ...authorized.request,
    host: { ...authorized.request.host, input_ref: randomUUID() } } }), /Unbound Session tool/);
  assert.throws(() => app.run_commit({ ...authorized, request: { ...authorized.request,
    args: { ...authorized.request.args, expected_revision: 7 } } }), /Unbound Session tool/);
  app.db.exec(`CREATE TEMP TRIGGER reject_attribution_receipt BEFORE UPDATE ON tool_calls WHEN NEW.status='succeeded'
    BEGIN SELECT RAISE(ABORT, 'receipt cut'); END;`);
  assert.throws(() => app.commit(0), /receipt cut/);
  assert.equal(app.db.prepare("SELECT count(*) n FROM trading_episodes").get()?.n, 0);
  assert.equal(app.db.prepare("SELECT count(*) n FROM context_records WHERE kind='attribution'").get()?.n, 0);
  assert.equal(app.db.prepare("SELECT revision FROM fills WHERE id=?").get(fill_ref)?.revision, 1);
  app.db.exec("DROP TRIGGER reject_attribution_receipt");
  const accepted = app.commit(0).outcome;
  assert.equal(accepted.kind, "accepted");
  const saved = z.object({ revision: z.literal(2), input_ref: z.literal(app.input_ref), attribution_record_ref: z.uuid(),
    target: z.object({ kind: z.literal("episode"), disposition: z.literal("created"), episode_ref: z.uuid() }) }).parse(accepted.value);
  assert.deepEqual(accepted.value, { ...saved, fact });
  assert.deepEqual(JSON.parse(z.string().parse(app.row(0)?.result_json)), accepted.value);
  assert.deepEqual({ ...app.db.prepare(`SELECT origin_session_id,episode_id,attribution_source,exchange_fill_id,quantity,revision
    FROM fills WHERE id=?`).get(fill_ref) }, { origin_session_id: app.session_ref, episode_id: saved.target.episode_ref,
    attribution_source: "user", exchange_fill_id: "native-fill", quantity: "0.2", revision: 2 });
  app.reclaim();
  assert.throws(() => app.run_commit(authorized), /Invalid or expired Run claim/);
  assert.equal(app.access().receipts[0]?.outcome.kind, "accepted");
  app.register(1);
  assert.deepEqual(app.commit(1).outcome, { kind: "duplicate", canonical_tool_call_ref: authorized.request.host.tool_call_ref,
    result: accepted });
  app.register(2);
  assert.deepEqual(app.commit(2).outcome, reject_attribution);
  assert.equal(app.db.prepare("SELECT count(*) n FROM trading_episodes").get()?.n, 1);
  assert.equal(app.db.prepare("SELECT count(*) n FROM context_records WHERE kind='attribution'").get()?.n, 1);
});

for (const scenario of ["unrelated text", "revoked account", "another account", "stale revision", "mismatched native fill",
  "superseding input"] as const) {
  test(`manual attribution rejects ${scenario}`, (t) => {
    const fill_ref = randomUUID();
    const args = { fact: { kind: "fill", fill_ref }, target: { kind: "unresolved" }, basis: "请保留待定",
      expected_revision: scenario === "stale revision" ? 2 : 1 };
    const app = setup_registration_for_tests(t, () => ({ text: scenario === "unrelated text" ? "请勿改变归属"
      : `/attribute ${JSON.stringify(args)}`, content: [tool(attribution_tool, "attempt", args)] }));
    seed_attribution_fill_for_tests(app.db, fill_ref, Date.now() - 100, scenario === "another account" ? "demo-open" : "demo-empty",
      scenario === "mismatched native fill" ? "different-fill" : "native-fill");
    if (scenario === "superseding input") app.receive_text("请撤销之前的界定");
    if (scenario === "revoked account") {
      app.db.exec(`UPDATE accounts SET read_authorization_json='{"account_facts":false,"revision":1}' WHERE id='demo-empty'`);
    }
    app.register(0);
    assert.deepEqual(app.commit(0).outcome, reject_attribution);
    assert.equal(app.db.prepare("SELECT count(*) n FROM context_records WHERE kind='attribution'").get()?.n, 0);
    assert.equal(app.db.prepare("SELECT revision FROM fills WHERE id=?").get(fill_ref)?.revision, 1);
  });
}

for (const scenario of ["ended", "wrong closure revision", "still ongoing", "existing episode", "unresolved"] as const) {
  test(`manual attribution checks Episode evidence for ${scenario}`, t => {
    const fact = { kind: "fill", fill_ref: randomUUID() };
    const episode_ref = randomUUID();
    const closure_ref = randomUUID();
    let version = "";
    let start = 0;
    const app = setup_registration_for_tests(t, version_ref => {
      version = version_ref;
      start = Date.now();
      const target = scenario === "existing episode" ? { kind: "episode", episode_ref }
        : scenario === "unresolved" ? { kind: "unresolved" }
        : { kind: "new_episode", system_version_ref: version_ref, start: { fact, started_at_ms: start },
          previous: { kind: "ended_episode", episode_ref, closure: { record_ref: closure_ref,
            revision: scenario === "wrong closure revision" ? 2 : 1 } } };
      const args = { fact, target, expected_revision: scenario === "unresolved" ? 2 : 1, basis: "Current user attribution" };
      return { text: `/attribute ${JSON.stringify(args)}`, content: [tool(attribution_tool, "attribute", args)] };
    });
    seed_attribution_fill_for_tests(app.db, fact.fill_ref, start);
    app.db.prepare(`INSERT INTO context_records (id,kind,session_id,scope_json,source,revision,content_json,schema_version,created_at)
      VALUES (?,'observation',?,'{}','core',1,'{}',1,?)`).run(closure_ref, app.session_ref, start - 1);
    const ongoing = scenario === "still ongoing" || scenario === "existing episode" || scenario === "unresolved";
    app.db.prepare(`INSERT INTO trading_episodes (id,session_id,system_id,pinned_version_id,status,attribution_record_id,
      closure_record_id,started_at,finished_at) SELECT ?,id,system_id,?,?,?,?,?,? FROM trading_sessions WHERE id=?`)
      .run(episode_ref, version, ongoing ? "ongoing" : "ended", closure_ref, ongoing ? null : closure_ref,
        start - 2, ongoing ? null : start - 1, app.session_ref);
    if (scenario === "unresolved") {
      app.db.prepare(`UPDATE fills SET origin_session_id=?,episode_id=?,attribution_record_id=?,revision=revision+1 WHERE id=?`)
        .run(app.session_ref, episode_ref, closure_ref, fact.fill_ref);
    }
    app.register(0);
    const outcome = app.commit(0).outcome;
    if (scenario === "wrong closure revision" || scenario === "still ongoing") {
      assert.deepEqual(outcome, reject_attribution);
      assert.equal(app.db.prepare("SELECT revision FROM fills WHERE id=?").get(fact.fill_ref)?.revision, 1);
    } else {
      assert.equal(outcome.kind, "accepted");
      assert.ok("attribution_record_ref" in outcome.value);
      const { target, revision } = outcome.value;
      assert.equal(revision, scenario === "unresolved" ? 3 : 2);
      const updated = app.db.prepare("SELECT origin_session_id,episode_id FROM fills WHERE id=?").get(fact.fill_ref);
      assert.equal(updated?.origin_session_id, app.session_ref);
      if (scenario === "ended") {
        assert.equal(target.kind, "episode");
        assert.equal(target.disposition, "created");
        assert.notEqual(target.episode_ref, episode_ref);
        assert.equal(updated?.episode_id, target.episode_ref);
        assert.equal(app.db.prepare("SELECT status FROM trading_episodes WHERE id=?").get(episode_ref)?.status, "ended");
      } else if (scenario === "existing episode") {
        assert.deepEqual(target, { kind: "episode", disposition: "existing", episode_ref });
        assert.equal(updated?.episode_id, episode_ref);
      } else {
        assert.deepEqual(target, { kind: "unresolved" });
        assert.equal(updated?.episode_id, null);
      }
    }
    assert.equal(app.db.prepare("SELECT count(*) n FROM trading_episodes").get()?.n, scenario === "ended" ? 2 : 1);
  });
}

type AttributionFixture = (version_ref: string) => { content: ReturnType<typeof tool>[]; text: string };

function setup_registration_for_tests(t: TestContext, fixture: ReturnType<typeof tool>[] | AttributionFixture) {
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
  function confirm_for_tests(command: object) {
    const send = (operation: object) => execute(operations.record_session_command, { operation,
      origin: { channel: "http" }, request_id: randomUUID(), now: Date.now() });
    const draft = send({ kind: "command", session_ref, command });
    assert.equal(draft.kind, "receipt");
    const { approve } = JSON.parse(draft.json).result;
    const confirmed = send({ kind: "command", session_ref, command: approve });
    assert.equal(confirmed.kind, "receipt");
    return JSON.parse(confirmed.json).result;
  }
  const { content, text } = typeof fixture === "function" ? (() => {
    const version = confirm_for_tests({ kind: "system_version", content: { trading_logic: "synthetic",
      entry_exit_conditions: "synthetic", position_management: "synthetic" } });
    assert.equal(confirm_for_tests({ kind: "account_bind", account_ref: "demo-empty" }).state, "active");
    return fixture(z.uuid().parse(version.version_ref));
  })() : { content: fixture, text: "Save discussion background" };
  function receive_text_for_tests(text: string) {
    const event = execute(operations.record_inbound_event, { received_at: Date.now(),
      authorization: { scope_ref, source: "http", principal: api_principal }, event: { kind: "user_message",
        source_event_id: randomUUID(), payload_json: JSON.stringify({ text }) } });
    assert.equal(event.kind, "accepted");
    return event.event_ref;
  }
  const input_ref = receive_text_for_tests(text);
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
    receive_text: receive_text_for_tests,
    register: (index: number) => execute(operations.register_session_tool, request_for_tests(index)),
    commit: (index: number) => execute(operations.commit_session_tool, request_for_tests(index)),
    run_commit: (request: unknown) => execute(operations.commit_session_tool, request),
    row: (index: number) => db.prepare("SELECT * FROM tool_calls WHERE id=?").get(request_for_tests(index).request.host.tool_call_ref),
  };
}

test("Core refuses an account read when the HTTP discussion did not offer it", t => {
  const app = setup_registration_for_tests(t, () => ({
    text: discussion_input_prefix + JSON.stringify({ text: "解释图表" }), content: [tool("get_account_facts", "unoffered", {})],
  }));
  assert.throws(() => app.register(0), /Tool unavailable for this input/);
  assert.equal(app.row(0), undefined);
});

test("Core admits an independent public read ahead of its sibling and enforces a write boundary", t => {
  const app = setup_registration_for_tests(t, [
    tool("web_search", "first", { source: "fed" }), tool("web_search", "second", { source: "coinbase" }),
    tool("record_memory", "write", { target: { kind: "create" }, sources: [{ kind: "current_input" }],
      quote: "Save discussion background", content: "Synthetic memory" }),
    tool("web_search", "after-write", { source: "kraken" }),
  ]);
  assert.equal(app.register(1), null);
  assert.equal(app.row(0), undefined);
  assert.equal(app.row(1)?.status, "running");
  assert.throws(() => app.register(2), /Unbound Session tool/);
  assert.throws(() => app.register(3), /Unbound Session tool/);
  assert.equal(app.row(2), undefined);
  assert.equal(app.row(3), undefined);
});

test("Core saves two memories from one exact input excerpt and recovers a lost receipt", t => {
  const quote = "收回就观察新区间，再破低点就重评趋势。";
  const args = { target: { kind: "create" }, sources: [{ kind: "current_input" }], quote, content: "强势收回后观察新区间" };
  const other = { ...args, content: "再破低点后重评趋势" };
  const app = setup_registration_for_tests(t, () => ({ text: discussion_input_prefix + JSON.stringify({ text: quote }),
    content: [tool("record_memory", "metadata", { ...args, quote: "text" }),
      tool("record_memory", "unauthorized-watch", { ...args, watch_feedback: { watch_ref: randomUUID(), expected_revision: 1, quote } }),
      tool("record_memory", "first", args), tool("record_memory", "second", other), tool("record_memory", "duplicate", other)] }));
  const count = () => app.db.prepare(`SELECT kind,count(*) n FROM context_records
    WHERE session_id=? AND content_json->>'$.input_ref'=? GROUP BY kind ORDER BY kind`).all(app.session_ref, app.input_ref);
  for (const index of [0, 1]) {
    app.register(index);
    assert.deepEqual(app.commit(index).outcome, { kind: "rejected", reason: "invalid_reference" });
  }
  assert.deepEqual(count(), []);
  app.register(2);
  const first = app.commit(2);
  assert.equal(first.outcome.kind, "accepted");
  app.reclaim();
  assert.ok(app.access().allowed);
  app.register(2);
  assert.deepEqual(app.commit(2), first);
  app.register(3);
  const second = app.commit(3);
  assert.equal(second.outcome.kind, "accepted");
  app.register(4);
  assert.deepEqual(app.commit(4).outcome, { kind: "duplicate", canonical_tool_call_ref: second.tool_call_ref, result: second.outcome });
  assert.deepEqual(count().map(row => ({ ...row })), [{ kind: "evidence", n: 1 }, { kind: "memory", n: 2 }]);
  const reference = z.object({ record_ref: z.uuid(), revision: z.literal(1) });
  for (const [receipt, content] of [[first, args.content], [second, other.content]] as const) {
    assert.equal(receipt.outcome.kind, "accepted");
    const ref = reference.parse(receipt.outcome.value);
    const record = get_readable_record(app.db, app.session_ref, ref, app.input_ref);
    const saved = z.object({ quote: z.string(), content: z.string(), input_ref: z.uuid(), sources: z.tuple([reference]) })
      .parse(JSON.parse(z.string().parse(record?.content_json)));
    assert.deepEqual({ ...saved, sources: undefined }, { quote, content, input_ref: app.input_ref, sources: undefined });
    const [source] = saved.sources;
    const excerpt = get_readable_record(app.db, app.session_ref, source, app.input_ref);
    assert.deepEqual(JSON.parse(z.string().parse(excerpt?.content_json)).original, quote);
    assert.equal(get_readable_record(app.db, app.session_ref, source, randomUUID()), undefined);
    assert.equal(get_readable_record(app.db, app.session_ref, { ...source, revision: 2 }, app.input_ref), undefined);
  }
});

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

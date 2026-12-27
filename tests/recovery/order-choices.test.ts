import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { z } from "zod";
import { api_principal } from "../../src/adapters/http/protocol.js";
import { parse_session_reply, session_request } from "../../src/contracts/conversation.js";
import { run_transaction } from "../../src/store/db-connection.js";
import { database_operations } from "../../src/store/db-operations.js";
import { session_operations } from "../../src/tool_runtime/session.js";
import { create_core_fixture_for_tests, reserve_port_for_tests, run_entry_for_tests, wait_for_for_tests } from "../scenarios/core-fixture.js";
import { chat_id, create_telegram_fixture_for_tests, telegram_message_for_tests, topic_id } from "../scenarios/telegram-fixture.js";
import { build_topic_callback_for_tests, seed_topic_session_for_tests } from "../scenarios/topic-confirmation-fixture.js";

const model = "synthetic-order-choices";
const system = { kind: "system_version", content: { trading_logic: "合成", entry_exit_conditions: "合成", position_management: "合成" } };
const bind = { kind: "account_bind", account_ref: "demo-open" };
const display = z.object({ proposal_ref: z.uuid(), approve: z.object({ args: z.object({
  view_ref: z.uuid(), item_refs: z.tuple([z.uuid(), z.uuid(), z.uuid()]),
}) }) });
const tool = (input: object, name = "record_order_confirmation") => ({ type: "tool_use", name, input, id: randomUUID() });
const reply = (content: object[]) => JSON.stringify({ model, role: "assistant", type: "message", id: randomUUID(),
  usage: { input_tokens: 42, output_tokens: 12 }, stop_reason: "tool_use", content });
const choice = (view_ref: string, decision: string, ...item_refs: string[]) => ({ view_ref, item_refs, decision });

function build_orders_for_tests(version: unknown, binding: unknown) {
  return { kind: "order", items: ["BTC", "ETH", "SOL"].map(market => ({ action: "place", account_ref: "demo-open",
    binding_ref: binding, system_version_ref: version, market, side: "buy", position_effect: "reduce",
    quantity: { kind: "absolute", quantity: "0.125", unit: market }, method: { kind: "market" }, protections: [], account_impact: "未知" })) };
}

function create_session_for_tests(t: TestContext) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(readFileSync(new URL("../../src/store/schema.sql", import.meta.url), "utf8"));
  const operations = { ...database_operations, ...session_operations };
  function execute<R>(operation: { mode: "read" | "write"; run(db: DatabaseSync, args: unknown): R }, args: unknown) {
    return run_transaction(db, operation.mode, 1, undefined, () => operation.run(db, args));
  }
  function post(operation: object) {
    const receipt = execute(operations.record_session_command, { origin: { channel: "http" }, operation,
      request_id: randomUUID(), now: Date.now() });
    assert.equal(receipt.kind, "receipt");
    return z.looseObject({}).parse(JSON.parse(receipt.json).result);
  }
  const session_ref = z.uuid().parse(post({ kind: "create", args: { name: "Synthetic choices" } }).session_ref);
  const scope_ref = z.uuid().parse(db.prepare("SELECT id FROM conversation_scopes WHERE session_id=?").get(session_ref)?.id);
  const command = (command: unknown) => post({ kind: "command", session_ref, command });
  const version = command(command(system).approve);
  const binding = command(command(bind).approve);
  const orders = build_orders_for_tests(version.version_ref, binding.binding_ref);
  const present = () => display.parse(command(orders)).approve.args;
  const { view_ref, item_refs: [first, second, third] } = present();
  function send(text: string) {
    const event = execute(operations.record_inbound_event, { received_at: Date.now(),
      authorization: { scope_ref, source: "http", principal: api_principal }, event: { kind: "user_message",
        source_event_id: randomUUID(), payload_json: JSON.stringify({ text }) } });
    assert.equal(event.kind, "accepted");
    return event.event_ref;
  }
  function prepare(text: string, content: object[]) {
    const input_ref = send(text);
    const claim = execute(operations.claim_scope_work, { scope_ref, lease_owner: randomUUID(), lease_ms: 60_000 });
    assert.ok(claim);
    const core = { core_instance: randomUUID(), api_enabled: true, telegram: null };
    const work = { scope: claim.scope, run_ref: claim.run_ref, claim_generation: claim.claim_generation };
    const access = () => execute(operations.get_session_access, { ...core, work });
    const step = execute(operations.prepare_run_step, { claim, model: { provider: "anthropic", model, access: access() } });
    assert.equal(step.kind, "model");
    const response_json = reply(content);
    const batch = execute(operations.record_model_reply, { claim, model_call_ref: step.model_call_ref,
      reply: { response_json, tools: parse_session_reply(response_json).tools } });
    assert.ok(batch);
    const { tools, model_call_ref } = batch;
    function invoke(index = 0) {
      const call = tools[index];
      assert.ok(call);
      const request = session_request.parse({ kind: "session_tool", tool_name: call.tool_name, args: JSON.parse(call.args_json),
        host: { ...work, core_instance: core.core_instance, input_ref, tool_call_ref: call.tool_call_ref, model_call_ref } });
      execute(operations.register_session_tool, { ...core, request });
      return execute(operations.commit_session_tool, { ...core, request });
    }
    return { invoke, input_ref, access };
  }
  const states = () => db.prepare("SELECT status FROM proposal_items WHERE kind='order' ORDER BY rowid").all().map(row => row.status);
  const jobs = () => db.prepare("SELECT item_id FROM jobs WHERE kind='submit_order' ORDER BY rowid").all().map(row => row.item_id);
  return { db, present, command, send, prepare, states, jobs, view_ref, first, second, third };
}

test("a legacy single choice keeps its arguments and fails outside the final tool position", t => {
  const app = create_session_for_tests(t);
  const { view_ref, first } = app;
  const one = choice(view_ref, "approve", first);
  assert.equal(parse_session_reply(reply([tool(one)])).tools[0]?.args_json, JSON.stringify(one));
  const call = app.prepare(`展示 ${view_ref} 批准第一项`, [tool(one), tool({ view_ref }, "get_proposal_view")]);
  assert.equal(call.invoke().outcome.kind, "rejected");
  assert.deepEqual(app.jobs(), []);
});

test("one input records every disjoint decision across displays and replays the same receipt", t => {
  const app = create_session_for_tests(t);
  const { db, view_ref, first, second, third } = app;
  const next = app.present();
  const [a, , c] = next.item_refs;
  const choices = [choice(view_ref, "approve", first), choice(view_ref, "reject", second), choice(view_ref, "defer", third),
    choice(next.view_ref, "approve", c, a)];
  const call = app.prepare(`展示 ${view_ref} 第一项批准、第二项拒绝、第三项暂缓。展示 ${next.view_ref} 批准第一和第三项`, [tool({ choices })]);
  const receipt = call.invoke();
  assert.equal(receipt.outcome.kind, "accepted");
  assert.deepEqual(call.invoke(), receipt);
  assert.deepEqual(call.access().receipts, [receipt]);
  assert.deepEqual(app.states(), ["approved", "rejected", "deferred", "approved", "proposed", "approved"]);
  assert.deepEqual(app.jobs(), [first, a, c]);
  const decisions = db.prepare(`SELECT d.request_id,d.view_id,d.action,d.outcome,d.principal_json,
    json_group_array(m.item_id ORDER BY m.ordinal) selected FROM proposal_decisions d JOIN proposal_decision_items m ON m.decision_id=d.id
    WHERE d.input_id=? GROUP BY d.id ORDER BY d.rowid`).all(call.input_ref);
  assert.equal(new Set(decisions.map(row => row.request_id)).size, 4);
  assert.deepEqual(decisions.map(row => [row.view_id, row.action, row.outcome, JSON.parse(String(row.selected))]), [
    [view_ref, "approve", "accepted", [first]], [view_ref, "reject", "accepted", [second]], [view_ref, "defer", "accepted", [third]],
    [next.view_ref, "approve", "accepted", [a, c]],
  ]);
  for (const row of decisions) assert.deepEqual(JSON.parse(String(row.principal_json)), api_principal);
  const replies = db.prepare(`SELECT json_extract(m.content_json,'$.text') text FROM inbox_events e JOIN outbox_messages m
    ON m.id=json_extract(e.processing_json,'$.message_ref') WHERE e.id=? AND e.semantic_status='processed'`).all(call.input_ref);
  assert.equal(replies.length, 1);
  for (const word of ["批准", "拒绝", "暂缓"]) assert.ok(String(replies[0]?.text).includes(word));
  assert.equal(db.prepare("SELECT count(*) n FROM order_attempts").get()?.n, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM watches").get()?.n, 0);
});

test("an explicit deferral only affects the named second item and starts no timer", t => {
  const app = create_session_for_tests(t);
  const { view_ref, second } = app;
  const call = app.prepare(`展示 ${view_ref} 等收盘确认后，第二项再说，先别执行`, [tool({ choices: [choice(view_ref, "defer", second)] })]);
  assert.equal(call.invoke().outcome.kind, "accepted");
  assert.deepEqual(app.states(), ["proposed", "deferred", "proposed"]);
  assert.deepEqual(app.jobs(), []);
  assert.equal(app.db.prepare("SELECT count(*) n FROM watches").get()?.n, 0);
});

test("unclear scope can be clarified without recording any choice", t => {
  const app = create_session_for_tests(t);
  const { db, view_ref, second } = app;
  const call = app.prepare(`展示 ${view_ref} 等收盘确认后，第二项再说，先别执行`, [tool({ kind: "blocking_clarification",
    targets: [{ kind: "item", item_ref: second }], question: { content: "你想只暂缓第二项，还是还有其他项要调整？" },
  }, "record_input_processing")]);
  assert.equal(call.invoke().outcome.kind, "accepted");
  assert.equal(db.prepare("SELECT semantic_status FROM inbox_events WHERE id=?").get(call.input_ref)?.semantic_status, "needs_clarification");
  assert.equal(db.prepare("SELECT 1 FROM proposal_decisions WHERE input_id=?").get(call.input_ref), undefined);
  assert.deepEqual(app.states(), ["proposed", "proposed", "proposed"]);
});

test("losing the tool receipt rolls back the choices, progress and outbox before a retry", t => {
  const app = create_session_for_tests(t);
  const { db, view_ref, first, second } = app;
  const choices = [choice(view_ref, "approve", first), choice(view_ref, "reject", second)];
  const call = app.prepare(`展示 ${view_ref} 第一项批准、第二项拒绝`, [tool({ choices })]);
  db.exec(`CREATE TEMP TRIGGER interrupt_receipt BEFORE UPDATE OF status ON tool_calls WHEN NEW.status='succeeded'
    BEGIN SELECT RAISE(ABORT,'interrupted receipt'); END`);
  assert.throws(() => call.invoke(), /interrupted receipt/u);
  assert.deepEqual(app.states(), ["proposed", "proposed", "proposed"]);
  assert.deepEqual(app.jobs(), []);
  assert.equal(db.prepare("SELECT semantic_status FROM inbox_events WHERE id=?").get(call.input_ref)?.semantic_status, "pending");
  assert.equal(db.prepare("SELECT 1 FROM outbox_messages WHERE dedupe_key=?").get(`http:reply:${call.input_ref}`), undefined);
  assert.equal(db.prepare("SELECT 1 FROM proposal_decisions WHERE input_id=?").get(call.input_ref), undefined);
  db.exec("DROP TRIGGER interrupt_receipt");
  assert.equal(call.invoke().outcome.kind, "accepted");
  assert.deepEqual(app.states(), ["approved", "rejected", "proposed"]);
  assert.deepEqual(app.jobs(), [first]);
});

for (const scenario of ["wrong member", "missing reference", "already decided", "later text", "nonterminal"]) {
  test(`a group with ${scenario} cannot partially approve or change a different item`, t => {
    const app = create_session_for_tests(t);
    const { db, view_ref, first, second } = app;
    const other = app.present();
    const last = other.item_refs[2];
    if (scenario === "already decided") app.command({ kind: "record_order_confirmation", args: choice(other.view_ref, "reject", last) });
    const before = app.states();
    const choices = [choice(view_ref, "approve", first), choice(view_ref, "defer", second),
      choice(other.view_ref, "reject", scenario === "wrong member" ? app.third : last)];
    const text = `展示 ${view_ref} 确认第一项、暂缓第二项` + (scenario === "missing reference" ? "" : `，展示 ${other.view_ref} 拒绝第三项`);
    const content = [tool({ choices })];
    if (scenario === "nonterminal") content.push(tool({ view_ref }, "get_proposal_view"));
    const call = app.prepare(text, content);
    if (scenario === "later text") app.send("撤回之前的决定");
    const receipt = call.invoke();
    assert.deepEqual(call.invoke(), receipt);
    assert.deepEqual(app.states(), before);
    assert.deepEqual(app.jobs(), []);
    assert.equal(db.prepare("SELECT count(*) n FROM proposal_decisions WHERE input_id=? AND outcome='accepted'").get(call.input_ref)?.n, 0);
    if (scenario === "later text") {
      assert.equal(db.prepare("SELECT count(*) n FROM proposal_decisions WHERE input_id=? AND outcome='rejected'").get(call.input_ref)?.n, 3);
    }
  });
}

test("the model cannot mix single and grouped choices, overlap members or supply the actor", () => {
  const one = choice(randomUUID(), "approve", randomUUID());
  const two = choice(one.view_ref, "reject", randomUUID());
  const parse = (args: object) => parse_session_reply(reply([tool(args)]));
  assert.equal(parse({ choices: [one, two] }).tools.length, 1);
  for (const args of [{ choices: [] }, { ...one, choices: [two] }, { choices: [one, one] },
    { choices: [one, { ...two, item_refs: one.item_refs }] }, { choices: [one, { ...two, actor: "other" }] },
    { choices: [one, two], input_ref: randomUUID() }]) assert.throws(() => parse(args), z.ZodError);
});

test("an HTTP edit returns to its Topic and only displayed buttons commit choices across displays", { timeout: 30_000 }, async t => {
  const tg = await create_telegram_fixture_for_tests(t);
  const app = await create_core_fixture_for_tests(t);
  const tools = { TOOL_RUNTIME_PORT: String(await reserve_port_for_tests()), TOOL_RUNTIME_TOKEN: randomUUID() };
  const owner = 73501891;
  const other = 73501892;
  await app.start({ ...tg.env_for_database(app.db), ...tools, TELEGRAM_ALLOWED_USER_IDS: `${owner},${other}` });
  const db = new DatabaseSync(app.db, { readOnly: true, timeout: 1000 });
  t.after(() => db.close());
  const topic = (id: number, text: string, user = owner) => telegram_message_for_tests(id, text, { user, thread: topic_id });
  const session = seed_topic_session_for_tests(app.db, "order-choices", topic_id, owner);
  async function post(body: unknown) {
    const response = await app.api(`/v1/sessions/${session}`, { method: "POST", body: z.looseObject({}).parse(body), id: randomUUID() });
    assert.equal(response.status, 200);
    return z.looseObject({}).parse(await response.json());
  }
  const version = await post((await post(system)).approve);
  const binding = await post((await post(bind)).approve);
  const orders = build_orders_for_tests(version.version_ref, binding.binding_ref);
  const initial = display.parse(await post(orders));
  const next = display.parse(await post(orders)).approve.args;
  const { view_ref, item_refs: [first, second, third] } = initial.approve.args;
  const update = `展示 ${view_ref} 保留前两项，移除第三项`;
  const state = (id: string) => db.prepare("SELECT semantic_status FROM inbox_events WHERE source_event_id=?").get(id)?.semantic_status;
  tg.updates.push(topic(2, "先看看"), topic(3, "我也看看", other), topic(4, "给我解释一下"));
  await wait_for_for_tests(() => state("4") === "pending");
  const scope = `?scope=session:${session}`;
  assert.equal((await app.api(`/v1/messages${scope}`, { method: "POST", body: { text: update }, id: "edit" })).status, 201);

  const done = tool({ kind: "done", basis: "已读", outcome: { kind: "reply", reply: { content: "仍待确认" } } }, "record_input_processing");
  const responses = [done, done, done, tool({ expected_view_ref: view_ref, proposal_ref: initial.proposal_ref,
    retained_item_refs: [first, second], replacements: [{ kind: "remove", old_item_refs: [third] }] }, "replace_proposal_items")];
  const requests: string[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push(Buffer.concat(chunks).toString());
    res.setHeader("content-type", "application/json");
    res.end(reply([responses.shift() ?? done]));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const agent = run_entry_for_tests("src/bootstrap/main.ts", ["--roles=agent"], { ...tools, HRAFN_DB_PATH: app.db,
    TEST_MODEL_URL: `http://127.0.0.1:${address.port}`, TEST_MODEL_KEY: randomUUID(), TEST_MODEL: model });
  t.after(async () => {
    agent.child.kill("SIGTERM");
    server.close();
    server.closeAllConnections();
    await agent.finished;
  });
  await wait_for_for_tests(() => state("edit") === "processed", 10_000);
  const read_update = () => db.prepare(`SELECT v.id,m.result_remote_message_id remote,m.target_snapshot_json target
    FROM proposal_views v JOIN outbox_messages m ON m.view_id=v.id WHERE v.proposal_id=? AND v.revision=2`).get(initial.proposal_ref);
  const revised = read_update();
  assert.ok(revised);
  const model_request = z.object({ messages: z.tuple([z.object({ content: z.string() })]).rest(z.unknown()) });
  const model_inputs = z.object({ inputs: z.array(z.object({ active: z.boolean(), text: z.string(),
    actor: z.string(), channel: z.enum(["telegram", "http"]) })) });
  // The HTTP input can join after the first Run boundary. Check the speaker on each active turn.
  const inputs = requests.flatMap(raw => {
    const { messages: [first_message] } = model_request.parse(JSON.parse(raw));
    return model_inputs.parse(JSON.parse(first_message.content)).inputs.filter(input => input.active);
  });
  assert.deepEqual(inputs.map(row => row.text), ["先看看", "我也看看", "给我解释一下", update]);
  assert.deepEqual({ target: JSON.parse(String(revised.target)), channels: inputs.map(row => row.channel) }, {
    target: { channel: "telegram", chat_id: String(chat_id), topic: { kind: "topic", topic_id: String(topic_id) } },
    channels: ["telegram", "telegram", "telegram", "http"],
  });
  const [owner_first, other_speaker, owner_again, http_speaker] = inputs;
  assert.ok(owner_first?.actor && other_speaker && owner_again && http_speaker);
  assert.equal(owner_first.actor, owner_again.actor);
  assert.notEqual(owner_first.actor, other_speaker.actor);
  assert.notEqual(owner_first.actor, http_speaker.actor);
  assert.doesNotMatch(requests.join(""), /73501891|73501892|api-operator|telegram:781|chat_id|topic_id/u);
  await wait_for_for_tests(() => !!read_update()?.remote);
  const remote = Number(read_update()?.remote);
  const updated_view = z.uuid().parse(revised.id);
  const delivered = tg.messages.get(remote);
  assert.equal(delivered?.message_thread_id, topic_id);
  const result = await app.api(`/v1/results/edit${scope}`);
  assert.equal(result.status, 200);
  assert.partialDeepStrictEqual(await result.json(), { state: "reply", text: delivered?.text });
  const native = topic(5, `这个展示第一项批准、第二项拒绝，另一个展示 ${next.view_ref} 只暂缓第二项`, other);
  responses.push(tool({ choices: [choice(updated_view, "approve", first), choice(updated_view, "reject", second),
    choice(next.view_ref, "defer", next.item_refs[1])] }));
  const message = { ...native.message, reply_to_message: { ...native.message, message_id: remote, from: { id: 781, is_bot: true } } };
  const packet = { ...native, message };
  tg.updates.push(packet);
  await wait_for_for_tests(() => state("5") === "processed");
  assert.equal(db.prepare(`SELECT t.status FROM tool_calls t JOIN inbox_events e ON e.id=t.input_id
    WHERE e.source_event_id='5' AND t.tool_name='record_order_confirmation'`).get()?.status, "failed");
  assert.equal(db.prepare("SELECT count(*) n FROM jobs WHERE kind='submit_order'").get()?.n, 0);
  const next_remote = Number(db.prepare("SELECT result_remote_message_id remote FROM outbox_messages WHERE view_id=? AND status='sent'")
    .get(next.view_ref)?.remote);
  tg.updates.push(build_topic_callback_for_tests(tg, 6, remote, `session:approve:${updated_view}:1`, other),
    build_topic_callback_for_tests(tg, 7, remote, `session:reject:${updated_view}:2`, other),
    build_topic_callback_for_tests(tg, 8, next_remote, `session:defer:${next.view_ref}:2`, other));
  await wait_for_for_tests(() => state("8") === "processed");
  const decisions = db.prepare(`SELECT d.action,d.first_selected_item_id item,json_extract(d.principal_json,'$.id') actor
    FROM proposal_decisions d JOIN inbox_events e ON e.id=d.input_id WHERE e.source_event_id IN ('5','6','7','8') ORDER BY d.rowid`).all();
  assert.deepEqual(decisions.map(row => [row.action, row.item, row.actor]), [
    ["approve", first, String(other)], ["reject", second, String(other)], ["defer", next.item_refs[1], String(other)],
  ]);
  for (const expected of [/第 1 项.*已批准/su, /第 2 项.*已拒绝/su, /第 2 项.*已暂缓/su]) {
    await wait_for_for_tests(() => [...tg.messages.values()].some(value => value.message_thread_id === topic_id && expected.test(String(value.text))));
  }
  assert.deepEqual(db.prepare("SELECT item_id FROM jobs WHERE kind='submit_order'").all().map(row => row.item_id), [first]);
  assert.equal(db.prepare("SELECT count(*) n FROM order_attempts").get()?.n, 0);
});

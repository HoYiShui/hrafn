import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { z } from "zod";
import { order_publication, type OrderSelection } from "../../src/contracts/order-proposals.js";
import { create_core_fixture_for_tests, reserve_port_for_tests, run_entry_for_tests, wait_for_for_tests } from "../scenarios/core-fixture.js";
import { create_telegram_fixture_for_tests, telegram_callback_for_tests, telegram_message_for_tests,
  topic_id, user_id } from "../scenarios/telegram-fixture.js";

const model = "synthetic-order-feedback";
const object = z.looseObject({});
const snapshot = z.object({ inputs: z.array(z.object({ input_ref: z.uuid(), active: z.boolean() })) });
const model_request = z.object({ messages: z.tuple([z.object({ content: z.string() })]).rest(z.unknown()) });
const model_tool = (name: string, input: object) => ({ type: "tool_use", id: randomUUID(), name, input });

async function create_feedback_fixture_for_tests(t: TestContext) {
  const app = await create_core_fixture_for_tests(t);
  const tg = await create_telegram_fixture_for_tests(t);
  const tools = { TOOL_RUNTIME_PORT: String(await reserve_port_for_tests()), TOOL_RUNTIME_TOKEN: randomUUID() };
  const requests: { response: ServerResponse; inputs: z.infer<typeof snapshot>["inputs"] }[] = [];
  const errors: unknown[] = [];
  const server = createServer(async (req, response) => {
    try {
      assert.equal(req.url, "/v1/messages");
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const { messages } = model_request.parse(JSON.parse(Buffer.concat(chunks).toString()));
      const { inputs } = snapshot.parse(JSON.parse(messages[0].content));
      requests.push({ response, inputs });
    } catch (error) { errors.push(error); response.destroy(); }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const model_url = `http://127.0.0.1:${address.port}`;
  t.after(async () => {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
    assert.deepEqual(errors, []);
  });
  await app.start({ ...tg.env_for_database(app.db), ...tools });
  const db = new DatabaseSync(app.db, { readOnly: true, timeout: 1000 });
  t.after(() => {
    assert.equal(db.prepare("SELECT count(*) count FROM orders").get()?.count, 0);
    assert.equal(db.prepare("SELECT count(*) count FROM order_attempts").get()?.count, 0);
    db.close();
  });
  tg.updates.push(telegram_message_for_tests(1, "/session order feedback", { thread: topic_id }));
  await wait_for_for_tests(() => !!db.prepare("SELECT id FROM trading_sessions").get());
  const session = z.uuid().parse(db.prepare("SELECT id FROM trading_sessions").get()?.id);
  const scope = `?scope=session:${session}`;
  async function command(body: object, id = randomUUID().toString()) {
    const response = await app.api(`/v1/sessions/${session}`, { method: "POST", body, id });
    assert.equal(response.status, 200);
    return object.parse(await response.json());
  }
  const system = await command({ kind: "system_version", content: { trading_logic: "synthetic",
    entry_exit_conditions: "synthetic", position_management: "synthetic" } });
  const version = z.uuid().parse((await command(object.parse(system.approve))).version_ref);
  const binding = await command({ kind: "account_bind", account_ref: "demo-open" });
  const binding_ref = z.uuid().parse((await command(object.parse(binding.approve))).binding_ref);
  const display = order_publication.strip().parse(await command({ kind: "order", items: ["BTC", "ETH"].map(market => ({
    action: "place", market, account_ref: "demo-open", binding_ref, system_version_ref: version, side: "buy",
    position_effect: "reduce", quantity: { kind: "absolute", quantity: "1", unit: "base" },
    method: { kind: "market" }, protections: [], account_impact: "未知",
  })) }));
  const { view_ref } = display.approve.args;
  const [btc, eth] = z.tuple([z.uuid(), z.uuid()]).parse(display.approve.args.item_refs);
  const selection = (decision: OrderSelection["decision"], item_refs = [btc]) => ({ view_ref, item_refs, decision });
  const confirmation = (decision: OrderSelection["decision"], item_refs = [btc]) => ({
    kind: "record_order_confirmation", args: selection(decision, item_refs),
  });
  const delivered = db.prepare("SELECT result_remote_message_id remote FROM outbox_messages WHERE view_id=? AND status='sent'");
  await wait_for_for_tests(() => !!delivered.get(view_ref)?.remote);
  const remote = z.coerce.number().int().positive().parse(delivered.get(view_ref)?.remote);

  async function start_agent() {
    const agent = run_entry_for_tests("src/bootstrap/main.ts", ["--roles=agent"], { ...tools, HRAFN_DB_PATH: app.db,
      TEST_MODEL_URL: model_url, TEST_MODEL_KEY: randomUUID(),
      TEST_MODEL: model, TEST_MODEL_TIMEOUT: "12000" });
    t.after(async () => { agent.child.kill("SIGTERM"); await agent.finished; });
    await wait_for_for_tests(() => agent.stdout.includes("agent_ready"), 8000);
  }
  async function send(text: string) {
    const response = await app.api(`/v1/messages${scope}`, { method: "POST", id: randomUUID(), body: { text } });
    assert.equal(response.status, 201);
    return z.object({ event_ref: z.uuid() }).parse(await response.json()).event_ref;
  }
  async function next_request(input_ref: string) {
    await wait_for_for_tests(() => requests.length > 0);
    const request = requests.shift();
    assert.ok(request);
    assert.equal(request.inputs.find(input => input.active)?.input_ref, input_ref);
    return { visible: request.inputs.map(input => input.input_ref), answer(tool?: ReturnType<typeof model_tool>) {
      request.response.setHeader("content-type", "application/json");
      request.response.end(JSON.stringify({ model, role: "assistant", type: "message", id: randomUUID(),
        stop_reason: tool ? "tool_use" : "end_turn", content: [tool ?? { type: "text", text: "收到。" }],
        usage: { input_tokens: 42, output_tokens: 12 } }));
    } };
  }
  function native_feedback(source: "choose" | "button", update: number, action: string, ordinal: number) {
    if (source === "choose") {
      const choose = telegram_message_for_tests(update, `/choose ${action} ${ordinal}`, { thread: topic_id });
      const reply = { ...choose, message: { ...choose.message, reply_to_message: {
        chat: choose.message.chat, message_id: remote, is_topic_message: true, message_thread_id: topic_id,
        from: { id: 781, is_bot: true }, date: 1, text: "已展示订单",
      } } };
      tg.updates.push(reply);
    } else {
      const callback = telegram_callback_for_tests(update, user_id);
      callback.callback_query.data = `session:${action}:${view_ref}:${ordinal}`;
      callback.callback_query.message.message_id = remote;
      tg.updates.push(callback);
    }
  }
  const native_row = db.prepare("SELECT semantic_status,processing_json FROM inbox_events WHERE source LIKE 'telegram:%' AND source_event_id=?");
  const progress = db.prepare("SELECT semantic_status,run_id,resolved_by_event_id,resolution_json FROM inbox_events WHERE id=?");
  const completed_tool = db.prepare("SELECT status FROM tool_calls WHERE input_id=? AND tool_name=? AND status IN ('succeeded','failed')");
  const decide = db.prepare(`SELECT d.action, d.outcome, json_extract(d.result_json,'$.reason') reason, m.item_id FROM proposal_decisions d
    JOIN proposal_decision_items m ON m.decision_id=d.id WHERE d.input_id=?`);
  const decided = (input_ref: string) => wait_for_for_tests(() => !!decide.get(input_ref));
  const jobs = () => db.prepare("SELECT item_id,status FROM jobs WHERE kind='submit_order' ORDER BY rowid").all();
  const status = (item_ref: string) => db.prepare("SELECT status FROM proposal_items WHERE id=?").get(item_ref)?.status;
  return { display, view_ref, btc, eth, command, confirmation, selection, send, start_agent, next_request,
    native_feedback, native_row, progress, completed_tool, decide, decided, jobs, status };
}

test("later defer blocks the entire grouped choice including an approval in second position", async t => {
  const f = await create_feedback_fixture_for_tests(t);
  const input = await f.send(`展示 ${f.view_ref}，暂缓 ETH，批准 BTC。`);
  await f.start_agent();
  const held = await f.next_request(input);
  const stop = f.confirmation("defer", [f.btc]);
  const receipt = await f.command(stop, "later-defer");
  assert.equal(receipt.reason, "pending_text");
  held.answer(model_tool("record_order_confirmation", { choices: [f.selection("defer", [f.eth]), f.selection("approve")] }));
  await f.decided(input);
  const decisions = f.decide.all(input);
  assert.deepEqual(decisions.map(row => row.item_id).sort(), [f.btc, f.eth].sort());
  assert.ok(decisions.every(row => row.outcome === "rejected" && row.reason === "pending_text"));
  assert.deepEqual([f.status(f.btc), f.status(f.eth)], ["proposed", "proposed"]);
  assert.deepEqual(f.jobs(), []);
  assert.deepEqual(await f.command(stop, "later-defer"), receipt);
});

const structured_cases = [
  { source: "choose", action: "defer", matches: true },
  { source: "choose", action: "reject", matches: true },
  { source: "button", action: "reject", matches: true },
  { source: "http", action: "defer", matches: true },
  { source: "http", action: "reject", matches: true },
  { source: "http", action: "reject", matches: false },
  { source: "button", action: "approve", matches: true },
  { source: "choose", action: "approve", matches: true },
] as const;

for (const { source, action, matches } of structured_cases) {
  const blocks = matches && action !== "approve";
  test(`late ${source} ${action} of ${matches ? "BTC" : "ETH"} ${blocks ? "blocks" : "allows"} the held BTC approval`, async t => {
    const f = await create_feedback_fixture_for_tests(t);
    const approval = await f.send(`批准 ${f.view_ref} 中的 BTC。`);
    await f.start_agent();
    const held = await f.next_request(approval);
    assert.deepEqual(held.visible, [approval]);
    const id = "2";
    const selection = f.confirmation(action, [matches ? f.btc : f.eth]);
    let refused: Record<string, unknown>;
    let native_before: ReturnType<typeof f.native_row.get>;
    if (source === "http") {
      refused = await f.command(selection, id);
    } else {
      f.native_feedback(source, Number(id), action, matches ? 1 : 2);
      await wait_for_for_tests(() => !!f.native_row.get(id)?.processing_json);
      native_before = f.native_row.get(id);
      assert.equal(native_before?.semantic_status, "processed");
      refused = object.parse(JSON.parse(z.string().parse(native_before?.processing_json)).result);
    }
    assert.equal(refused.state, "refused");
    assert.equal(refused.reason, "pending_text");
    const refused_input = z.uuid().parse(refused.input_ref);
    assert.equal(f.progress.get(refused_input)?.semantic_status, "processed");
    assert.deepEqual({ ...f.decide.get(refused_input) }, { action, outcome: "rejected", reason: "pending_text",
      item_id: matches ? f.btc : f.eth });
    held.answer(model_tool("record_order_confirmation", f.selection("approve")));
    await f.decided(approval);
    assert.deepEqual({ ...f.decide.get(approval) }, { action: "approve", outcome: blocks ? "rejected" : "accepted",
      reason: blocks ? "pending_text" : null, item_id: f.btc });
    assert.deepEqual(f.jobs().map(row => ({ ...row })), blocks ? [] : [{ item_id: f.btc, status: "queued" }]);
    assert.equal(f.status(f.btc), blocks ? "proposed" : "approved");
    assert.equal(f.status(f.eth), "proposed");
    if (source === "http") assert.deepEqual(await f.command(selection, id), refused);
    else assert.deepEqual(f.native_row.get(id), native_before);
    if (source === "http" && blocks) {
      assert.equal((await f.command(f.confirmation("approve"))).state, "approved");
      assert.deepEqual(f.jobs().map(row => ({ ...row })), [{ item_id: f.btc, status: "queued" }]);
    }
  });
}

for (const action of ["reject", "defer"] as const) {
  test(`explicit text ${action} cancels an approved unsent BTC even with newer unrelated text`, async t => {
    const f = await create_feedback_fixture_for_tests(t);
    assert.equal((await f.command(f.confirmation("approve"))).state, "approved");
    assert.equal(f.jobs()[0]?.status, "queued");
    const withdrawal = await f.send(`${action === "reject" ? "取消" : "暂缓"} ${f.view_ref} 中的 BTC，别发。`);
    await f.start_agent();
    const held = await f.next_request(withdrawal);
    const unrelated = await f.send("谢谢。顺便问下会话名称？");
    assert.deepEqual(held.visible, [withdrawal]);
    assert.equal(f.progress.get(unrelated)?.run_id, null);
    held.answer(model_tool("record_order_confirmation", f.selection(action)));
    await f.decided(withdrawal);
    assert.deepEqual({ ...f.decide.get(withdrawal) }, { action, outcome: "accepted", reason: null, item_id: f.btc });
    assert.equal(f.progress.get(withdrawal)?.semantic_status, "processed");
    assert.equal(f.status(f.btc), action === "reject" ? "rejected" : "deferred");
    assert.deepEqual(f.jobs().map(row => ({ ...row })), [{ item_id: f.btc, status: "cancelled" }]);
    const follow_up = await f.next_request(unrelated);
    assert.equal(f.progress.get(unrelated)?.semantic_status, "pending");
    follow_up.answer();
    await wait_for_for_tests(() => f.progress.get(unrelated)?.semantic_status === "processed");
  });
}

for (const arrival of ["same batch", "unread"] as const) {
  test(`an approval still refuses ${arrival} later user text`, async t => {
    const f = await create_feedback_fixture_for_tests(t);
    const approval = await f.send(`批准 ${f.view_ref} 中的 BTC。`);
    const later = () => f.send("我收回刚才的 BTC 批准。");
    const batched = arrival === "same batch" ? await later() : null;
    await f.start_agent();
    const held = await f.next_request(approval);
    const withdrawal = batched ?? await later();
    assert.deepEqual(held.visible, batched ? [approval, withdrawal] : [approval]);
    if (!batched) assert.equal(f.progress.get(withdrawal)?.run_id, null);
    held.answer(model_tool("record_order_confirmation", f.selection("approve")));
    await f.decided(approval);
    assert.equal(f.decide.get(approval)?.reason, "pending_text");
    assert.deepEqual(f.jobs(), []);
    (await f.next_request(withdrawal)).answer();
  });
}

test("a blocking question about approved unsent BTC remains open until committed removal cancels its Job", async t => {
  const f = await create_feedback_fixture_for_tests(t);
  assert.equal((await f.command(f.confirmation("approve"))).state, "approved");
  const ambiguous = await f.send(`关于 ${f.view_ref}，BTC 那项要不要先改一下？`);
  await f.start_agent();
  (await f.next_request(ambiguous)).answer(model_tool("record_input_processing", { kind: "blocking_clarification",
    targets: [{ kind: "item", item_ref: f.btc }], question: { content: "确定要从展示中移除 BTC 吗？" } }));
  await wait_for_for_tests(() => !!f.completed_tool.get(ambiguous, "record_input_processing"));
  assert.equal(f.progress.get(ambiguous)?.semantic_status, "needs_clarification");
  const withdrawal = await f.send(`先明确拒绝 ${f.view_ref} 中 BTC。`);
  (await f.next_request(withdrawal)).answer(model_tool("record_order_confirmation", f.selection("reject")));
  await f.decided(withdrawal);
  assert.equal(f.decide.get(withdrawal)?.reason, "pending_text");
  assert.equal(f.jobs()[0]?.status, "queued");
  const removal = await f.send(`明确移除 ${f.view_ref} 的 BTC，保留 ETH。`);
  (await f.next_request(removal)).answer(model_tool("replace_proposal_items", {
    proposal_ref: f.display.proposal_ref, expected_view_ref: f.view_ref, retained_item_refs: [f.eth],
    replacements: [{ kind: "remove", old_item_refs: [f.btc] }], resolves_clarification_refs: [ambiguous],
  }));
  await wait_for_for_tests(() => !!f.completed_tool.get(removal, "replace_proposal_items"));
  const resolved = f.progress.get(ambiguous);
  assert.equal(resolved?.semantic_status, "resolved");
  assert.equal(resolved?.resolved_by_event_id, removal);
  assert.deepEqual(JSON.parse(z.string().parse(resolved?.resolution_json)).affected_item_refs, [f.btc]);
  assert.equal(f.status(f.btc), "superseded");
  assert.equal(f.status(f.eth), "proposed");
  assert.deepEqual(f.jobs().map(row => ({ ...row })), [{ item_id: f.btc, status: "cancelled" }]);
});

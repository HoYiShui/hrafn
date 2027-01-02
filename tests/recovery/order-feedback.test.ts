import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { ServerResponse } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { z } from "zod";
import { order_publication, type OrderSelection } from "../../src/contracts/order-proposals.js";
import { create_core_fixture_for_tests, reserve_port_for_tests, start_agent_for_tests, wait_for_for_tests } from "../scenarios/core-fixture.js";
import { start_http_fixture_for_tests } from "../scenarios/http-fixture.js";
import { create_telegram_fixture_for_tests } from "../scenarios/telegram-fixture.js";
import { build_topic_callback_for_tests, seed_topic_session_for_tests } from "../scenarios/topic-confirmation-fixture.js";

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
  const port = await start_http_fixture_for_tests(t, (body, req, response) => {
    assert.equal(req.url, "/v1/messages");
    const { messages } = model_request.parse(JSON.parse(body));
    const { inputs } = snapshot.parse(JSON.parse(messages[0].content));
    requests.push({ response, inputs });
  });
  const model_url = `http://127.0.0.1:${port}`;
  const core_env = { ...tg.env_for_database(app.db), ...tools };
  let core = await app.start(core_env);
  async function restart_core() {
    core.child.kill("SIGTERM");
    const result = await core.finished;
    assert.equal(result.status, 0, result.stderr);
    core = await app.start(core_env);
  }
  const db = new DatabaseSync(app.db, { readOnly: true, timeout: 1000 });
  t.after(() => {
    assert.equal(db.prepare("SELECT count(*) count FROM orders").get()?.count, 0);
    assert.equal(db.prepare("SELECT count(*) count FROM order_attempts").get()?.count, 0);
    db.close();
  });
  const session = seed_topic_session_for_tests(app.db, "order-feedback");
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
    await start_agent_for_tests(t, { ...tools, HRAFN_DB_PATH: app.db,
      TEST_MODEL_URL: model_url, TEST_MODEL_KEY: randomUUID(),
      TEST_MODEL: model, TEST_MODEL_TIMEOUT: "12000" }, 8000);
  }
  async function send(text: string, id = randomUUID().toString(), steer_event_ref?: string) {
    const response = await app.api(`/v1/messages${scope}`, { method: "POST", id, body: { text, steer_event_ref } });
    assert.equal(response.status, 201);
    return z.object({ event_ref: z.uuid() }).parse(await response.json()).event_ref;
  }
  async function read_result(id: string, progress = true) {
    const response = await app.api(`/v1/results/${id}${scope}${progress ? "&progress=1" : ""}`);
    assert.equal(response.status, 200);
    return object.parse(await response.json());
  }
  async function stop_generation(request_id: string, event_ref: string) {
    const response = await app.api(`/v1/sessions/${session}/messages/stop`, { method: "POST", body: { request_id, event_ref } });
    assert.equal(response.status, 200);
    return object.parse(await response.json());
  }
  function restore_order_snapshot_for_tests(input_ref: string, { legacy = true, text }: { legacy?: boolean; text?: string } = {}) {
    // Recreate the persisted shape from before Core projected actor and channel.
    using writer = new DatabaseSync(app.db, { timeout: 1000 });
    const row = writer.prepare(`SELECT m.id,m.request_json FROM model_calls m JOIN checkpoints c ON c.id=m.input_checkpoint_id
      WHERE m.status='running' AND c.state_json->>'$.active_input_ref'=?`).get(input_ref);
    const request = z.looseObject({ messages: z.tuple([z.looseObject({ content: z.string() })]).rest(z.unknown()) })
      .parse(JSON.parse(z.string().parse(row?.request_json)));
    const snapshot = z.looseObject({ inputs: z.tuple([z.looseObject({ input_ref: z.uuid(), active: z.literal(true),
      actor: z.string(), channel: z.literal("http"), text: z.string() })]), context: z.record(z.string(), z.unknown()) })
      .parse(JSON.parse(request.messages[0].content));
    const [{ actor: _actor, channel: _channel, ...original }] = snapshot.inputs;
    if (legacy) delete snapshot.context.history_projection;
    request.messages[0].content = JSON.stringify({ ...snapshot, inputs: [{ ...original, ...(text !== undefined && { text }) }] });
    const trigger = z.string().parse(writer.prepare("SELECT sql FROM sqlite_schema WHERE name='model_calls_identity_immutable'").get()?.sql);
    writer.exec("BEGIN IMMEDIATE");
    writer.exec("DROP TRIGGER model_calls_identity_immutable");
    assert.equal(writer.prepare("UPDATE model_calls SET request_json=? WHERE id=? AND status='running'")
      .run(JSON.stringify(request), z.uuid().parse(row?.id)).changes, 1);
    writer.exec(trigger);
    writer.exec("COMMIT");
  }
  async function next_request(input_ref: string) {
    await wait_for_for_tests(() => requests.length > 0);
    const request = requests.shift();
    assert.ok(request);
    assert.equal(request.inputs.find(input => input.active)?.input_ref, input_ref);
    return { response: request.response, visible: request.inputs.map(input => input.input_ref), answer(tool?: ReturnType<typeof model_tool>) {
      request.response.setHeader("content-type", "application/json");
      request.response.end(JSON.stringify({ model, role: "assistant", type: "message", id: randomUUID(),
        stop_reason: tool ? "tool_use" : "end_turn", content: [tool ?? { type: "text", text: "收到。" }],
        usage: { input_tokens: 42, output_tokens: 12 } }));
    } };
  }
  function native_feedback(update: number, action: string, ordinal: number) {
    tg.updates.push(build_topic_callback_for_tests(tg, update, remote, `session:${action}:${view_ref}:${ordinal}`));
  }
  const native_row = db.prepare("SELECT semantic_status,processing_json FROM inbox_events WHERE source LIKE 'telegram:%' AND source_event_id=?");
  const progress = db.prepare("SELECT semantic_status,run_id,resolved_by_event_id,resolution_json FROM inbox_events WHERE id=?");
  const completed_tool = db.prepare(`SELECT status,args_json,result_json,error_json FROM tool_calls
    WHERE input_id=? AND tool_name=? AND status IN ('succeeded','failed')`);
  const decide = db.prepare(`SELECT d.action, d.outcome, json_extract(d.result_json,'$.reason') reason, m.item_id FROM proposal_decisions d
    JOIN proposal_decision_items m ON m.decision_id=d.id WHERE d.input_id=?`);
  const decided = (input_ref: string) => wait_for_for_tests(() => !!decide.get(input_ref));
  const jobs = () => db.prepare("SELECT item_id,status FROM jobs WHERE kind='submit_order' ORDER BY rowid").all();
  const status = (item_ref: string) => db.prepare("SELECT status FROM proposal_items WHERE id=?").get(item_ref)?.status;
  async function read_messages() {
    const response = await app.api(`/v1/sessions/${session}/messages?limit=50`);
    assert.equal(response.status, 200);
    return z.object({ messages: z.array(z.object({ event_ref: z.uuid(), result: object })) }).parse(await response.json()).messages;
  }
  const evidence = (input_ref: string) => db.prepare(`SELECT id FROM context_records
    WHERE kind='evidence' AND content_json->>'$.input_ref'=? ORDER BY rowid`).all(input_ref).map(row => row.id);
  function add_evidence_without_receipt_for_tests(record_ref: string) {
    using writer = new DatabaseSync(app.db, { timeout: 1000 });
    const ref = randomUUID();
    assert.equal(writer.prepare(`INSERT INTO context_records
      (id,kind,session_id,scope_json,source,revision,content_json,schema_version,created_at)
      SELECT ?,kind,session_id,scope_json,source,revision,content_json,schema_version,created_at FROM context_records WHERE id=?`)
      .run(ref, record_ref).changes, 1);
    return ref;
  }
  return { db, display, view_ref, btc, eth, binding_ref, version, command, confirmation, selection, send, start_agent, next_request, restart_core,
    read_result, stop_generation, read_messages, evidence, add_evidence_without_receipt_for_tests, restore_order_snapshot_for_tests,
    native_feedback, native_row, progress, completed_tool, decide, decided, jobs, status };
}

test("Session steering grants no approval even for the current view and exact item", async t => {
  const f = await create_feedback_fixture_for_tests(t);
  await f.start_agent();
  const old = await f.send(`说明展示 ${f.view_ref} 的 BTC 项。`);
  const held = await f.next_request(old);
  const next = await f.send(`同意展示 ${f.view_ref} 的 BTC 项。`, randomUUID(), old);
  const approve = model_tool("record_order_confirmation", f.selection("approve"));
  held.answer(approve);
  (await f.next_request(next)).answer(approve);
  (await f.next_request(next)).answer();
  await wait_for_for_tests(() => f.progress.get(next)?.semantic_status === "processed");
  assert.equal(f.completed_tool.get(old, approve.name), undefined);
  assert.equal(f.completed_tool.get(next, approve.name)?.status, "failed");
  assert.deepEqual(f.decide.all(old), []);
  assert.deepEqual(f.decide.all(next), []);
  assert.deepEqual(f.jobs(), []);
});

test("a legacy HTTP order batch keeps its saved terms and still checks the exact view and input", { timeout: 40_000 }, async t => {
  const f = await create_feedback_fixture_for_tests(t);
  const { view_ref, btc, eth } = f;
  const replace = "replace_proposal_items";
  const confirm = "record_order_confirmation";
  const intent = { action: "place", account_ref: "demo-open", binding_ref: f.binding_ref, system_version_ref: f.version,
    market: "BTC", side: "buy", position_effect: "reduce", quantity: { kind: "absolute", quantity: "0.25", unit: "base" },
    method: { kind: "market" }, protections: [], account_impact: "未知" };
  const replacement = { proposal_ref: f.display.proposal_ref, expected_view_ref: view_ref,
    replacements: [{ kind: "replace", old_item_refs: [btc], new_items: [{ kind: "order", intent }] }], retained_item_refs: [eth] };
  await f.start_agent();
  const edit = await f.send(`展示 ${view_ref} 的 BTC 改减 0.25，保留 ETH。`);
  let held = await f.next_request(edit);
  f.restore_order_snapshot_for_tests(edit);
  held.answer(model_tool(replace, replacement));
  await wait_for_for_tests(() => !!f.completed_tool.get(edit, replace));
  const edit_receipt = f.completed_tool.get(edit, replace);
  assert.equal(edit_receipt?.status, "succeeded");
  assert.equal(edit_receipt.args_json, JSON.stringify(replacement));
  const revised = order_publication.strip().parse(JSON.parse(z.string().parse(edit_receipt.result_json)));
  const { view_ref: current_view } = revised.approve.args;
  assert.equal(revised.proposal_ref, f.display.proposal_ref);
  assert.equal(revised.revision, 2);
  assert.equal(revised.approve.args.item_refs[1], eth);
  assert.notEqual(revised.approve.args.item_refs[0], btc);
  assert.equal(f.status(btc), "superseded");

  async function refuse_tool(event_ref: string, name: string, args: object,
    snapshot?: Parameters<typeof f.restore_order_snapshot_for_tests>[1]) {
    const request = await f.next_request(event_ref);
    if (snapshot) f.restore_order_snapshot_for_tests(event_ref, snapshot);
    request.answer(model_tool(name, args));
    await wait_for_for_tests(() => !!f.completed_tool.get(event_ref, name));
    const refusal = f.completed_tool.get(event_ref, name);
    assert.equal(refusal?.status, "failed");
    assert.deepEqual(JSON.parse(z.string().parse(refusal.error_json)), { kind: "rejected", reason: "invalid_reference" });
    assert.deepEqual(f.decide.all(event_ref), []);
    (await f.next_request(event_ref)).answer();
    await wait_for_for_tests(() => f.progress.get(event_ref)?.semantic_status === "processed");
  }

  const wrong = await f.send(`展示 ${view_ref} 的 ETH 批准。`);
  const approve = { view_ref: current_view, item_refs: [eth], decision: "approve" };
  await refuse_tool(wrong, confirm, approve);
  const stale_edit = await f.send(`再次修改展示 ${view_ref} 的 BTC。`);
  await refuse_tool(stale_edit, replace, replacement);
  const wrong_binding = await f.send(`展示 ${current_view} 的 BTC 改减 0.5，保留 ETH。`);
  await refuse_tool(wrong_binding, replace, { ...replacement, expected_view_ref: current_view,
    replacements: [{ kind: "replace", old_item_refs: [revised.approve.args.item_refs[0]], new_items: [{ kind: "order",
      intent: { ...intent, binding_ref: randomUUID() } }] }] });

  const stale = await f.send(`批准旧展示 ${view_ref} 里的 ETH。`, "legacy-stale");
  held = await f.next_request(stale);
  f.restore_order_snapshot_for_tests(stale);
  const stale_args = f.selection("approve", [eth]);
  held.answer(model_tool(confirm, stale_args));
  await f.decided(stale);
  assert.equal(f.completed_tool.get(stale, confirm)?.args_json, JSON.stringify({ view_ref, item_refs: [eth], decision: "approve" }));
  assert.deepEqual(f.decide.all(stale).map(row => ({ ...row })), [{ action: "approve", outcome: "rejected", reason: "stale_view", item_id: eth }]);
  assert.deepEqual(f.jobs(), []);
  const refused = await f.read_result("legacy-stale");
  assert.match(String(refused.text), /原展示已替换/);

  const text = `批准当前展示 ${current_view} 里的 ETH。`;
  await refuse_tool(await f.send(text), confirm, approve, { legacy: false });
  await refuse_tool(await f.send(`继续讨论 ${current_view} 里的 ETH。`), confirm, approve, { text });
  const current = await f.send(text, "legacy-current");
  held = await f.next_request(current);
  f.restore_order_snapshot_for_tests(current);
  held.answer(model_tool(confirm, approve));
  await f.decided(current);
  assert.deepEqual(f.decide.all(current).map(row => ({ ...row })), [{ action: "approve", outcome: "accepted", reason: null, item_id: eth }]);
  const accepted = f.completed_tool.get(current, confirm);
  assert.equal(accepted?.args_json, JSON.stringify(approve));
  assert.partialDeepStrictEqual(JSON.parse(z.string().parse(accepted?.result_json)), { view_ref: current_view, item_refs: [eth] });
  const jobs = f.db.prepare("SELECT id,item_id,status FROM jobs WHERE kind='submit_order'");
  const queued = jobs.all();
  assert.deepEqual(queued.map(({ id, ...job }) => job), [{ item_id: eth, status: "queued" }]);
  const feedback = f.db.prepare(`SELECT d.view_id,d.input_id,m.id message_ref,m.target_snapshot_json target
    FROM proposal_decisions d JOIN inbox_events e ON e.id=d.input_id
    JOIN outbox_messages m ON m.id=e.processing_json->>'$.message_ref' AND m.scope_id=e.scope_id
    WHERE d.input_id IN (?,?) ORDER BY e.seq`);
  const expected_feedback = feedback.all(stale, current);
  assert.deepEqual(expected_feedback.map(row => [row.view_id, row.input_id, JSON.parse(String(row.target))]), [
    [view_ref, stale, { channel: "http" }], [current_view, current, { channel: "http" }],
  ]);
  const reply = await f.read_result("legacy-current");
  await f.restart_core();
  assert.equal(await f.send(text, "legacy-current"), current);
  assert.deepEqual(await f.read_result("legacy-current"), reply);
  assert.deepEqual(await f.read_result("legacy-stale"), refused);
  assert.deepEqual(feedback.all(stale, current), expected_feedback);
  assert.deepEqual(jobs.all(), queued);
  assert.equal(f.db.prepare("SELECT count(*) n FROM proposal_views WHERE proposal_id=?").get(revised.proposal_ref)?.n, 2);
});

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

for (const effect of ["none", "verified", "unverified"] as const) {
  const kind = effect === "none" ? "withdraw_text" : "finish_text";
  test(`a stopped earlier message blocks the original display until ${kind} (saved effects: ${effect})`, async t => {
    const f = await create_feedback_fixture_for_tests(t);
    const id = "stop-before-approval";
    const stopped = await f.send("先别下单。", id);
    await f.start_agent();
    let held = await f.next_request(stopped);
    let evidence: string | undefined;
    if (kind === "finish_text") {
      const unknown = { kind: "unknown", reason: "未提供" };
      held.answer(model_tool("record_evidence", { kind: "evidence", content: {
        claim: "用户要求先别下单", sources: [{ kind: "current_input" }], event_time: unknown,
        published_time: unknown, acquired_time: unknown, market: { kind: "not_applicable", reason: "无报价" },
        verification: { kind: "unverified", limitations: "只有当前陈述" }, assessments: [], dependents: [],
      } }));
      held = await f.next_request(stopped);
      evidence = z.uuid().parse(f.evidence(stopped)[0]);
    }
    const closed = once(held.response, "close");
    const stop = await f.stop_generation(id, stopped);
    assert.equal(stop.state, "stopped");
    await closed;
    assert.equal(held.response.writableFinished, false);
    const unverified = effect === "unverified" && f.add_evidence_without_receipt_for_tests(z.uuid().parse(evidence));

    const approve = f.confirmation("approve");
    const refused = await f.command(approve, "refused-after-stop");
    assert.equal(refused.reason, "pending_text");
    assert.match(String(refused.text), new RegExp(kind));
    assert.match(String(refused.text), new RegExp(stopped));
    assert.equal(f.status(f.btc), "proposed");
    assert.deepEqual(f.jobs(), []);

    const ordinary_id = "ordinary-after-stop";
    const ordinary = await f.send("这是什么会话？", ordinary_id);
    const next = await f.next_request(ordinary);
    assert.deepEqual(next.visible, [ordinary]);
    next.answer();
    await wait_for_for_tests(() => f.progress.get(ordinary)?.semantic_status === "processed");
    assert.equal((await f.read_result(ordinary_id)).state, "reply");

    await f.restart_core();
    assert.deepEqual(await f.stop_generation(id, stopped), stop);
    assert.equal((await f.command(approve, "refused-after-restart")).reason, "pending_text");
    assert.deepEqual(f.jobs(), []);
    const recovery = { kind, input_ref: stopped };
    const read_stopped = async () => [await f.read_result(id), await f.read_result(id, false),
      (await f.read_messages()).find(row => row.event_ref === stopped)?.result];
    for (const result of await read_stopped()) {
      assert.equal(result?.state, "stopped");
      assert.deepEqual(result.text_recovery, recovery);
      assert.match(String(result.notice), new RegExp(kind));
    }
    if (evidence) {
      assert.equal((await f.command({ kind: "withdraw_text", input_ref: stopped })).reason, "not_withdrawable");
      assert.deepEqual(f.jobs(), []);
    }
    const resolution = await f.command(recovery);
    assert.equal(resolution.state, evidence ? "finished" : "withdrawn");
    if (unverified) {
      assert.deepEqual(resolution.retained_refs, []);
      assert.match(String(resolution.text), /当前无法完整核对记录/);
      assert.deepEqual(f.evidence(stopped), [evidence, unverified]);
    } else if (evidence) {
      assert.deepEqual(resolution.retained_refs, [evidence]);
      assert.deepEqual(f.evidence(stopped), [evidence]);
    }
    for (const result of await read_stopped()) {
      assert.equal(result?.state, "stopped");
      assert.equal(result.text_recovery, undefined);
      assert.equal(result.notice, undefined);
    }
    assert.deepEqual(await f.stop_generation(id, stopped), stop);
    assert.deepEqual(await f.command(approve, "refused-after-stop"), refused);
    assert.deepEqual(f.jobs(), []);
    assert.equal((await f.command(approve, "fresh-approval")).state, "approved");
    assert.deepEqual(f.jobs().map(row => ({ ...row })), [{ item_id: f.btc, status: "queued" }]);
  });
}

const structured_cases = [
  { source: "button", action: "defer", matches: true },
  { source: "button", action: "reject", matches: false },
  { source: "button", action: "reject", matches: true },
  { source: "http", action: "defer", matches: true },
  { source: "http", action: "reject", matches: true },
  { source: "http", action: "reject", matches: false },
  { source: "button", action: "approve", matches: true },
  { source: "button", action: "approve", matches: false },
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
      f.native_feedback(Number(id), action, matches ? 1 : 2);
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

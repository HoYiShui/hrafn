import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { z } from "zod";
import { restore_user_message } from "../../src/adapters/http/protocol.js";
import { parse_role_config } from "../../src/bootstrap/config.js";
import { start_core } from "../../src/bootstrap/core.js";
import { chart_context_result, chart_drawing_result } from "../../src/contracts/chart.js";
import { parse_session_reply, session_access_response, session_receipt } from "../../src/contracts/conversation.js";
import { run_transaction } from "../../src/store/db-connection.js";
import { database_operations } from "../../src/store/db-operations.js";
import { create_core_fixture_for_tests, reserve_port_for_tests, wait_for_for_tests } from "./core-fixture.js";
import { chat_id, create_telegram_fixture_for_tests, telegram_message_for_tests, topic_id, user_id } from "./telegram-fixture.js";
import { start_model_for_tests, tool } from "./watch-model-fixture.js";

const as_of_ms = 1762026300000;
const start_ms = 1762025400000;
const from_ms = 1762024500000;
const chart_context = { instrument: "BTC", interval: "15m", as_of_ms, visible_from_ms: from_ms, visible_to_ms: as_of_ms };
const chart = { venue: "hyperliquid", network: "MAINNET", instrument_type: "perpetual", instrument: "BTC", interval: "15m", as_of_ms };
const original_line = { kind: "horizontal_line", start_ms, price: "110244" };
const revised_line = { ...original_line, price: "110296" };
const rectangle = { kind: "rectangle", start_ms: from_ms, end_ms: as_of_ms, start_price: "110232", end_price: "110351" };
const revised_quote = "我把线拖到这根 K 线的实体下沿，前面这根针不算。";
const watch_quote = `${revised_quote}先帮我看着。`;
const revised_text = `${watch_quote}请核对这条线的价位和位置。`;
const clarification = "你把水平线从下影线低点 110244 上移 52 点到实体下沿 110296，锚点是 19:30 UTC。你希望首次触线就提醒，还是等 15 分钟收盘跌破再提醒？";
const memory_contents = ["本次 Hyperliquid 主网 BTC 永续 15 分钟支撑讨论，用户选用 2025-11-01 19:30 UTC 这根 K 线的实体下沿 110296，排除前面的针。希望后续观察，触线或收盘条件待确认。",
  "用户本次以拖动后水平线所在的 K 线实体下沿为准，前面这根针不算。"];
const chart_args = { instrument: "BTC", interval: "15m", as_of_ms, limit: 2 };
const private_revision = /110296|前面这根针不算|排除前面的针/;
const object = z.looseObject({});
const turn_snapshot = z.object({ context: object, inputs: z.array(z.object({ active: z.boolean(), input_ref: z.uuid(), text: z.string() })) });

type ModelStep = Awaited<ReturnType<Awaited<ReturnType<typeof start_model_for_tests>>["next"]>>;

function get_tool_result_for_tests(step: ModelStep, tool_use_id: string) {
  const schema = z.object({ type: z.literal("tool_result"), tool_use_id: z.string(), content: z.string(), is_error: z.boolean().optional() });
  const result = step.body.messages.flatMap(({ content }) => Array.isArray(content) ? content : [])
    .map(block => schema.safeParse(block).data).find(block => block?.tool_use_id === tool_use_id);
  assert.ok(result, `missing tool result for ${tool_use_id}`);
  return { error: result.is_error ?? false, value: JSON.parse(result.content) as unknown };
}

function answer_for_tests(step: ModelStep, text: string) {
  step.send([{ type: "text", text }], "end_turn");
}

test("paired Topic saves the two current-input memories before delivering chart clarification", { timeout: 45_000 }, async t => {
  const bars = ([[from_ms, "110250", "110323", "110249", "110295"], [start_ms, "110296", "110310", "110244", "110309"]] as const)
    .map(([t, o, h, l, c]) => ({ s: "BTC", i: "15m", t, T: t + 900_000 - 1, o, h, l, c, v: "10" }));
  const fetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.protocol === "http:" && url.hostname === "127.0.0.1") return fetch(input, init);
    assert.equal(url.href, "https://api.hyperliquid.xyz/info");
    assert.equal(init?.method, "POST");
    assert.deepEqual(JSON.parse(z.string().parse(init?.body)), { type: "candleSnapshot",
      req: { coin: "BTC", interval: "15m", startTime: from_ms, endTime: as_of_ms - 1 } });
    return Response.json(bars);
  });
  const app = await create_core_fixture_for_tests(t);
  const tg = await create_telegram_fixture_for_tests(t);
  const model = await start_model_for_tests(t);
  const tools = { TOOL_RUNTIME_PORT: String(await reserve_port_for_tests()), TOOL_RUNTIME_TOKEN: randomUUID() };
  const local = { ...tools, ...tg.env_for_database(app.db), HRAFN_DB_PATH: app.db, HRAFN_MARKET: "hyperliquid",
    API_PORT: String(app.port), API_AUTH_TOKEN: app.token };
  let core: Promise<void> | undefined;
  async function stop_core() {
    if (!core) return;
    process.emit("disconnect");
    await core;
    core = undefined;
  }
  t.after(stop_core);
  async function start_core_for_tests(user?: number) {
    const config = parse_role_config("core", { ...local, ...(user !== undefined && { HRAFN_PERSONAL_TELEGRAM: `781:${chat_id}:${user}` }) });
    assert.ok(config.kind === "ok" && config.value.kind === "core");
    const polls = tg.calls.length;
    core = start_core(config.value, { accounts: [] });
    await Promise.race([wait_for_for_tests(() => tg.calls.slice(polls).some(call => call.method === "getUpdates"), 8000),
      core.then(() => assert.fail("Core stopped before polling Telegram"))]);
  }
  await start_core_for_tests(user_id);
  const agent = app.launch({ ...tools, ...model.env }, "src/bootstrap/role-process.ts", "agent");
  await wait_for_for_tests(() => agent.stdout.includes("agent_ready"), 8000);
  using db = new DatabaseSync(app.db, { readOnly: true, timeout: 2000 });
  const inbound = db.prepare(`SELECT e.id event_ref,c.session_id,o.status FROM inbox_events e
    JOIN conversation_scopes c ON c.id=e.scope_id LEFT JOIN outbox_messages o ON o.id=e.processing_json->>'message_ref'
    WHERE e.source=? AND e.source_event_id=?`);
  let model_index = 0;
  async function next_model(input_ref: string) {
    const step = await model.next(model_index++);
    const snapshot = turn_snapshot.parse(JSON.parse(z.string().parse(step.body.messages[0]?.content)));
    const active = snapshot.inputs.find(input => input.active);
    assert.equal(active?.input_ref, input_ref);
    return { step, active, context: snapshot.context };
  }
  async function forum_turn(id: number, text: string, user = user_id) {
    const key = String(id);
    tg.updates.push(telegram_message_for_tests(id, text, { thread: topic_id, user }));
    await wait_for_for_tests(() => !!inbound.get("telegram:781", key), 8000);
    const row = z.object({ event_ref: z.uuid(), session_id: z.uuid() }).parse(inbound.get("telegram:781", key));
    const turn = await next_model(row.event_ref);
    assert.doesNotMatch(JSON.stringify(turn.step.body), private_revision);
    answer_for_tests(turn.step, `Forum reply ${id}`);
    await wait_for_for_tests(() => inbound.get("telegram:781", key)?.status === "sent", 8000);
    assert.doesNotMatch(JSON.stringify([...tg.messages.values()]), private_revision);
    return row;
  }
  const opening = await forum_turn(601, "Paired forum opening");
  const scope = `session:${opening.session_id}`;
  async function submit(id: string, body: object) {
    const response = await app.api(`/v1/messages?scope=${scope}`, { method: "POST", id, body });
    const result = await response.json();
    assert.equal(response.status, 201, JSON.stringify(result));
    return z.object({ event_ref: z.uuid() }).parse(result).event_ref;
  }
  async function result(id: string) {
    await wait_for_for_tests(() => inbound.get("http", id)?.status === "sent", 8000);
    const response = await app.api(`/v1/results/${id}?scope=${scope}&progress=1`);
    assert.equal(response.status, 200);
    return z.object({ state: z.literal("reply"), text: z.string() }).parse(await response.json());
  }
  const original_ref = await submit("original-line", { text: "请标出这根 K 线的影线低点。", chart_context,
    discussion: { ...chart, annotations: [rectangle] } });
  const original = await next_model(original_ref);
  assert.partialDeepStrictEqual(original.context.paired_history, [{ event_ref: opening.event_ref, origin: "telegram", audience: "forum" }]);
  original.step.send([tool("original-chart", "get_chart_context", chart_args)]);
  const source = await next_model(original_ref);
  const original_chart = chart_context_result.parse(get_tool_result_for_tests(source.step, "original-chart").value);
  assert.equal(original_chart.candles.status, "current");
  source.step.send([tool("draw-original", "draw_chart", { context_ref: original_chart.context_ref,
    drawings: [{ annotation: original_line, label: "影线低点" }] })]);
  const drawn = await next_model(original_ref);
  const [drawing] = chart_drawing_result.parse(get_tool_result_for_tests(drawn.step, "draw-original").value).chart_drawings;
  assert.ok(drawing);
  answer_for_tests(drawn.step, "原线在 110244，取影线低点。");
  assert.equal((await result("original-line")).text, "原线在 110244，取影线低点。");

  const discussion = { ...chart, annotations: [rectangle, revised_line],
    adjustments: [{ annotation_index: 1, drawing_ref: drawing.drawing_ref, revision: drawing.revision }] };
  const revised_ref = await submit("revised-clarify", { text: revised_text, discussion, chart_context });
  const revised = await next_model(revised_ref);
  assert.deepEqual(restore_user_message(revised.active.text), { text: revised_text, discussion });
  assert.partialDeepStrictEqual(revised.context.verified_adjustments, [{ original: drawing, adjusted: revised_line, price_delta: { price: "52" } }]);
  revised.step.send([tool("revised-chart", "get_chart_context", chart_args)]);
  let continuation = await next_model(revised_ref);
  const revised_chart = chart_context_result.parse(get_tool_result_for_tests(continuation.step, "revised-chart").value);
  assert.equal(revised_chart.candles.status, "current");
  assert.ok(revised_chart.candles.candles.some(bar => bar.open_time_ms === start_ms && bar.open === revised_line.price && bar.low === original_line.price));
  for (const [index, quote] of [watch_quote, revised_quote].entries()) {
    continuation.step.send([tool(`remember-${index + 1}`, "record_memory", { target: { kind: "create" },
      sources: [{ kind: "current_input" }], quote, content: memory_contents[index] })]);
    continuation = await next_model(revised_ref);
  }
  const model_receipts = [1, 2].map(n => get_tool_result_for_tests(continuation.step, `remember-${n}`));
  answer_for_tests(continuation.step, clarification);
  const delivered = await result("revised-clarify");
  const stored_receipts = db.prepare(`SELECT t.status,t.error_json->>'$.reason' reason,t.result_json->>'$.record_ref' record_ref,
    t.args_json->>'$.quote' quote,t.args_json->>'$.sources[0].kind' source FROM tool_calls t
    WHERE t.input_id=? AND t.tool_name='record_memory' ORDER BY t.rowid`).all(revised_ref);
  t.diagnostic(JSON.stringify({ model_receipts, stored_receipts, delivered: delivered.text }));
  assert.equal(delivered.text, clarification);
  assert.equal(continuation.context.memory_save_failed, undefined);
  assert.deepEqual(model_receipts.map(receipt => receipt.error), [false, false]);
  assert.deepEqual(stored_receipts.map(({ status, reason, quote, source }) => ({ status, reason, quote, source })),
    [watch_quote, revised_quote].map(quote => ({ status: "succeeded", reason: null, quote, source: "current_input" })));
  const records = db.prepare(`SELECT m.content_json->>'$.content' content,e.content_json->>'$.original' quote
    FROM context_records m JOIN context_links l ON l.source_record_id=m.id AND l.relation='derived_from'
    JOIN context_records e ON e.id=l.target_record_id AND e.source='user' AND e.kind='evidence'
    WHERE m.kind='memory' AND m.content_json->>'$.input_ref'=? AND e.content_json->>'$.input_ref'=? ORDER BY m.rowid`).all(revised_ref, revised_ref);
  assert.deepEqual(records.map(({ content, quote }) => ({ content, quote })), memory_contents.map((content, index) => ({ content,
    quote: [watch_quote, revised_quote][index] })));

  const saved_refs = stored_receipts.map(row => z.uuid().parse(row.record_ref));
  const visible_memories = (context: Record<string, unknown>) => z.array(z.object({ record_ref: z.uuid() })).parse(context.records)
    .map(record => record.record_ref).filter(ref => saved_refs.includes(ref)).sort();
  const original_source = { record_ref: z.uuid().parse(saved_refs[0]), revision: 1 };
  const derived = { target: { kind: "create" }, sources: [original_source], content: "110296 改线后的提醒口径仍待确认。" };
  const follow_ref = await submit("same-person", { text: "上次讨论还有什么需要确认？" });
  const follow = await next_model(follow_ref);
  assert.deepEqual(visible_memories(follow.context), [...saved_refs].sort());
  follow.step.send([tool("derive", "record_memory", derived)]);
  const derived_turn = await next_model(follow_ref);
  const first_save = get_tool_result_for_tests(derived_turn.step, "derive");
  assert.equal(first_save.error, false);
  const derived_ref = z.object({ record_ref: z.uuid() }).parse(first_save.value).record_ref;
  derived_turn.step.send([tool("repeat", "record_memory", derived)]);
  const repeated = await next_model(follow_ref);
  assert.deepEqual(get_tool_result_for_tests(repeated.step, "repeat"), first_save);
  answer_for_tests(repeated.step, "已核对上次讨论。");
  assert.equal((await result("same-person")).text, "已核对上次讨论。");
  saved_refs.push(derived_ref);
  await forum_turn(602, "Resume from the forum");

  for (const [key, binding_user] of [["changed-person", 43], ["revoked", undefined]] as const) {
    await stop_core();
    await start_core_for_tests(binding_user);
    const prior_reply = (await result("revised-clarify")).text;
    assert.doesNotMatch(prior_reply, private_revision);
    const ref = await submit(key, { text: "上次讨论有什么可用的记忆？" });
    const turn = await next_model(ref);
    const memories = visible_memories(turn.context);
    assert.deepEqual(memories, []);
    assert.ok(memory_contents.every(content => !JSON.stringify(turn.context).includes(content)));
    assert.ok(!JSON.stringify(turn.context).includes(clarification));
    turn.step.send([tool("stale-read", "build_session_context", { source: original_source }),
      tool("stale-source", "record_memory", { ...derived, content: "重新保存引用。" })]);
    const rejected = await next_model(ref);
    const rejection = get_tool_result_for_tests(rejected.step, "stale-source");
    assert.deepEqual(rejection, { error: true, value: { kind: "rejected", reason: "invalid_reference" } });
    assert.deepEqual(get_tool_result_for_tests(rejected.step, "stale-read"), rejection);
    assert.equal(rejected.context.memory_save_failed, true);
    answer_for_tests(rejected.step, "已核对引用。");
    const failure_notice = (await result(key)).text;
    t.diagnostic(JSON.stringify({ binding_case: key, prior_reply, memories, rejection, failure_notice }));
    assert.equal(failure_notice, "这次保存记忆未成功。请先核对已有记忆，只补充缺失的内容。");
  }
  await forum_turn(603, "Forum after revocation", 43);

  // Drive the saved batch without the Agent completing the step before Core restarts.
  agent.child.kill("SIGTERM");
  await agent.finished;
  await stop_core();
  await start_core_for_tests(user_id);
  const read_ref = await submit("same-person-read", { text: "请查出改线依据的原始版本。" });
  using store = new DatabaseSync(app.db, { timeout: 2000 });
  function execute_for_tests<R>(operation: { mode: "read" | "write"; run(db: DatabaseSync, args: unknown): R }, args: unknown) {
    return run_transaction(store, operation.mode, 1, undefined, () => operation.run(store, args));
  }
  async function post_to_tools_for_tests(path: string, body: object) {
    const response = await fetch(`http://127.0.0.1:${tools.TOOL_RUNTIME_PORT}${path}`, { method: "POST",
      headers: { authorization: `Bearer ${tools.TOOL_RUNTIME_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify(body), signal: AbortSignal.timeout(5000) });
    const value: unknown = await response.json();
    assert.equal(response.status, 200, JSON.stringify(value));
    return value;
  }
  const scope_ref = z.uuid().parse(db.prepare("SELECT scope_id FROM inbox_events WHERE id=?").get(read_ref)?.scope_id);
  const claim = execute_for_tests(database_operations.claim_scope_work, { scope_ref, lease_owner: randomUUID(), lease_ms: 60_000 });
  assert.ok(claim);
  const { scope: run_scope, run_ref, claim_generation } = claim;
  const work = { scope: run_scope, run_ref, claim_generation };
  const access_for_tests = async () => session_access_response.parse(await post_to_tools_for_tests("/v1/session/access", work));
  const { core_instance, ...initial } = await access_for_tests();
  assert.equal(initial.input_ref, read_ref);
  assert.equal(initial.allowed, true);
  const step = execute_for_tests(database_operations.prepare_run_step,
    { claim, model: { provider: "anthropic", model: model.env.TEST_MODEL, access: initial } });
  assert.equal(step.kind, "model");
  const snapshot = turn_snapshot.parse(JSON.parse(z.string().parse(JSON.parse(step.model.request_json).messages[0]?.content)));
  assert.ok(visible_memories(snapshot.context).includes(original_source.record_ref));
  const response_json = JSON.stringify({ id: randomUUID(), type: "message", role: "assistant", model: model.env.TEST_MODEL,
    stop_reason: "tool_use", usage: { input_tokens: 10, output_tokens: 8 }, content: [
      tool("read-version", "build_session_context", { source: original_source }),
      tool("read-context", "build_session_context", {}),
    ] });
  const batch = execute_for_tests(database_operations.record_model_reply, { claim, model_call_ref: step.model_call_ref,
    reply: { response_json, tools: parse_session_reply(response_json).tools } });
  assert.ok(batch);
  const receipts: z.infer<typeof session_receipt>[] = [];
  for (const call of batch.tools) {
    const host = { ...work, core_instance, model_call_ref: batch.model_call_ref, input_ref: read_ref, tool_call_ref: call.tool_call_ref };
    receipts.push(session_receipt.parse(await post_to_tools_for_tests("/v1/tools", { kind: "session_tool", host,
      tool_name: call.tool_name, args: JSON.parse(call.args_json) })));
  }
  const [exact, full] = receipts;
  const context_json = z.object({ context_json: z.string() });
  await t.test("reads the original record at revision 1 under the same pairing", () => {
    assert.equal(exact?.outcome.kind, "accepted", JSON.stringify(exact?.outcome));
    const record = JSON.parse(context_json.parse(exact.outcome.value).context_json);
    assert.partialDeepStrictEqual(record, original_source);
    assert.equal(JSON.parse(z.string().parse(record.content_json)).content, memory_contents[0]);
  });
  assert.equal(full?.outcome.kind, "accepted");
  assert.deepEqual(visible_memories(object.parse(JSON.parse(context_json.parse(full.outcome.value).context_json))), [...saved_refs].sort());
  const stored = db.prepare("SELECT status,result_json FROM tool_calls WHERE id=?").get(full.tool_call_ref);
  assert.equal(stored?.status, "succeeded");
  assert.equal(stored.result_json, JSON.stringify(full.outcome.value));

  await stop_core();
  await start_core_for_tests(user_id);
  const recovered = await access_for_tests();
  assert.notEqual(recovered.core_instance, core_instance);
  assert.equal(recovered.allowed, true);
  await t.test("recovers the persisted context read after reconnecting under the same pairing", () => {
    const saved = recovered.receipts.find(receipt => receipt.tool_call_ref === full.tool_call_ref);
    assert.equal(saved?.outcome.kind, "accepted", JSON.stringify(saved?.outcome));
    assert.deepEqual(saved, full);
    assert.deepEqual(recovered.receipts, receipts);
  });
  for (const [key, binding_user] of [["changed-person", 43], ["revoked", undefined]] as const) {
    await stop_core();
    await start_core_for_tests(binding_user);
    const denied = await access_for_tests();
    assert.equal(denied.input_ref, read_ref);
    assert.equal(denied.allowed, false, key);
    assert.deepEqual(denied.receipts, [], key);
    assert.doesNotMatch(JSON.stringify(denied), private_revision);
    for (const ref of saved_refs) assert.ok(!JSON.stringify(denied).includes(ref));
    t.diagnostic(JSON.stringify({ recovery_binding: key, allowed: denied.allowed, receipts: denied.receipts }));
  }
});

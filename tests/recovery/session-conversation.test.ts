import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { ServerResponse } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { z } from "zod";
import { discussion_input_prefix } from "../../src/adapters/http/protocol.js";
import { account_facts, source_version } from "../../src/contracts/facts.js";
import { execution_operations } from "../../src/trading/execution.js";
import { is_model_session_context_current } from "../../src/context/conversation.js";
import { list_input_watch_registrations } from "../../src/context/session-search.js";
import { parse_session_reply, session_account_facts_result } from "../../src/contracts/conversation.js";
import { account_directory, account_directory_path, exchange_path, exchange_preview, exchange_receipt } from "../../src/contracts/exchange-connections.js";
import { create_core_fixture_for_tests, reserve_port_for_tests, start_agent_for_tests, wait_for_for_tests } from "../scenarios/core-fixture.js";
import { start_http_fixture_for_tests } from "../scenarios/http-fixture.js";
import { start_session } from "../../src/runtime/start-session.js";
import { run_transaction } from "../../src/store/db-connection.js";
import { record_topic_intent_for_tests } from "../scenarios/telegram-intent-fixture.js";
import { seed_topic_session_for_tests } from "../scenarios/topic-confirmation-fixture.js";
import { chat_id, create_telegram_fixture_for_tests, telegram_callback_for_tests, telegram_message_for_tests,
  topic_id, user_id } from "../scenarios/telegram-fixture.js";

function click_button_for_tests(id: number, message_id: number, data: string, user = user_id, thread = topic_id) {
  const { callback_query } = telegram_callback_for_tests(id, user);
  return { update_id: id, callback_query: { ...callback_query, data,
    message: { ...callback_query.message, message_id, message_thread_id: thread, from: { id: 781, is_bot: true } } } };
}

function get_recovery_button_for_tests(message: Record<string, unknown>, action: "withdraw_text" | "finish_text", ref: string) {
  const button = z.object({ text: z.string(), callback_data: z.literal(`recover:${action}:${ref}`) });
  const markup = z.object({ inline_keyboard: z.tuple([z.tuple([button])]) }).parse(message.reply_markup);
  const [[control]] = markup.inline_keyboard;
  assert.match(control.text, action === "withdraw_text" ? /放弃/u : /保留.*结束/u);
  assert.doesNotMatch(String(message.text), /\/(withdraw|finish)|[0-9a-f]{8}-[0-9a-f]{4}-/u);
  assert.equal(message.message_thread_id, topic_id);
  assert.equal(String(message.chat_id), String(chat_id));
  return control.callback_data;
}

const unknown = { kind: "unknown", reason: "未提供" };
const evidence = { kind: "evidence", content: { claim: "现货承接尚未核实", sources: [{ kind: "current_input" }],
  event_time: unknown, published_time: unknown, acquired_time: unknown, market: { kind: "not_applicable", reason: "无报价" },
  verification: { kind: "unverified", limitations: "只有当前陈述" }, assessments: [], dependents: [] } };
const model = "synthetic-session";
const usage = { input_tokens: 42, output_tokens: 12 };
const text = (text: string) => ({ type: "text", text });
const tool = (name: string, input: object, id: string = randomUUID()) => ({ type: "tool_use", name, input, id });
function answer(res: ServerResponse, content: object[], stop_reason = content.some(block => "id" in block) ? "tool_use" : "end_turn") {
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify({ model, role: "assistant", type: "message", id: randomUUID(), usage, content, stop_reason }));
}

function get_dispatched_requests_for_tests(db: DatabaseSync) {
  return db.prepare(`SELECT m.request_json,m.response_json, (SELECT count(*) FROM checkpoints c
    WHERE c.run_id=s.run_id AND c.step_id=m.step_id AND c.state_json->>'$.model_call_ref'=m.id
      AND c.state_json->>'$.kind'='model_stream_dispatch' AND c.sequence>coalesce((SELECT max(r.sequence)
        FROM checkpoints r WHERE r.run_id=s.run_id AND r.step_id=m.step_id AND r.state_json->>'$.model_call_ref'=m.id
          AND r.state_json->>'$.kind'='model_retry_dispatch'),0)) AS streamed
    FROM model_calls m JOIN agent_steps s ON s.id=m.step_id ORDER BY m.rowid`).all().map(row => {
    const saved = JSON.parse(z.string().parse(row.request_json));
    assert.equal(saved.stream, false);
    assert.ok(row.streamed === 0 || row.streamed === 1);
    return { request_json: row.request_json, response_json: row.response_json, dispatched: { ...saved, stream: row.streamed === 1 } };
  });
}

function assert_truncation_for_tests(db: DatabaseSync, input_ref: string, reason: "length" | "missing_results") {
  const feedback = db.prepare(`SELECT state_json->>'$.reason' reason FROM checkpoints
    WHERE state_json->>'$.kind'='model_feedback' AND state_json->>'$.input_ref'=? ORDER BY sequence`).all(input_ref);
  assert.deepEqual(feedback.map(row => row.reason), Array(10).fill(reason));
  const last = db.prepare(`SELECT m.status,m.error_json FROM model_calls m JOIN checkpoints c ON c.id=m.input_checkpoint_id
    WHERE c.state_json->>'$.active_input_ref'=? ORDER BY c.sequence DESC LIMIT 1`).get(input_ref);
  assert.deepEqual({ ...last }, { status: "failed", error_json: '{"kind":"max_tokens"}' });
}

function assert_empty_continuation_for_tests({ db, requests }: { db: DatabaseSync; requests: string[] }) {
  assert.deepEqual(requests.slice(1), Array(3).fill(requests[1]));
  assert.deepEqual(db.prepare(`SELECT state_json->>'$.attempt' attempt, state_json->>'$.retry_at_ms' IS NULL stopped
    FROM checkpoints WHERE state_json->>'$.kind'='model_retry' AND state_json->>'$.layer'='empty_stream'
    ORDER BY sequence`).all().map(row => [row.attempt, row.stopped]), [[1, 0], [2, 0], [3, 1]]);
  assert.deepEqual(get_dispatched_requests_for_tests(db).map(row => row.dispatched), requests.slice(0, 2).map(body => JSON.parse(body)));
}

function reject_request_for_tests(res: ServerResponse) {
  res.writeHead(400, { "content-type": "application/json" });
  res.end('{"type":"error","error":{"type":"invalid_request_error","message":"synthetic rejection"}}');
}

test("Session evidence parses legacy input and exact record assessments without dependent selection", () => {
  const parse = (fields: object) => parse_session_reply(JSON.stringify({ model, role: "assistant", type: "message",
    id: "message", usage, stop_reason: "tool_use", content: [tool("record_evidence", { ...evidence,
      content: { ...evidence.content, ...fields } })] }));
  const [legacy] = parse({}).tools;
  assert.equal(legacy?.args_json, JSON.stringify(evidence));
  const against = { kind: "record", source: { record_ref: randomUUID(), revision: 1 } };
  const another = { ...against, source: { ...against.source, record_ref: randomUUID() } };
  assert.equal(parse({ sources: [...evidence.content.sources, another],
    assessments: [{ relation: "contradicts", target: against, reason: "报出的收盘未收回原价位" }] }).tools.length, 1);
  for (const fields of [{ sources: [] }, { sources: [...evidence.content.sources, ...evidence.content.sources] },
    { sources: [{ kind: "current_input", input_ref: randomUUID() }] },
    { assessments: [{ relation: "supports", target: against }] },
    { assessments: [{ relation: "supports", target: { kind: "watch", watch_ref: randomUUID() }, reason: "对照观察" }] },
    { dependents: [{ kind: "watch", watch_ref: randomUUID() }] }]) {
    assert.throws(() => parse(fields), z.ZodError);
  }
});

async function setup_for_tests(t: TestContext, respond: (body: string, res: ServerResponse) => void,
  telegram?: Awaited<ReturnType<typeof create_telegram_fixture_for_tests>>, fixture?: { core_entry?: string; env: NodeJS.ProcessEnv }) {
  const app = await create_core_fixture_for_tests(t);
  const requests: string[] = [];
  const port = await start_http_fixture_for_tests(t, async (body, { url: path = "" }, res) => {
    assert.equal(path, "/v1/messages");
    for (const value of [app.token, env.TOOL_RUNTIME_TOKEN, env.TEST_MODEL_KEY]) assert.ok(!body.includes(value));
    requests.push(body);
    respond(body, res);
  });
  const tools = { TOOL_RUNTIME_PORT: String(await reserve_port_for_tests()), TOOL_RUNTIME_TOKEN: randomUUID() };
  const env = { ...tools, HRAFN_DB_PATH: app.db, TEST_MODEL_KEY: randomUUID(), TEST_MODEL: model,
    TEST_MODEL_URL: `http://127.0.0.1:${port}`, TEST_MODEL_TIMEOUT: "2000" };
  const core = await app.start({ ...tools, ...telegram?.env_for_database(app.db), ...fixture?.env }, fixture?.core_entry);
  const db = new DatabaseSync(app.db, { timeout: 1000 });
  t.after(() => db.close());
  async function start_agent(options: NodeJS.ProcessEnv = {}) {
    return start_agent_for_tests(t, { ...env, ...options }, 8000);
  }
  async function post(session: string, body: object, id: string = randomUUID()) {
    const res = await app.api(`/v1/sessions${session && `/${session}`}`, { method: "POST", id, body });
    assert.equal(res.status, 200);
    return z.looseObject({}).parse(await res.json());
  }
  const create = async (name: string) => z.uuid().parse((await post("", { name })).session_ref);
  async function send(session: string, id: string, text = id) {
    const response = await app.api(`/v1/messages${session && `?scope=session:${session}`}`, { method: "POST", id, body: { text } });
    assert.equal(response.status, 201);
    return z.object({ event_ref: z.uuid(), scope_ref: z.uuid() }).parse(await response.json());
  }
  async function result(session: string, id: string) {
    const response = await app.api(`/v1/results/${id}${session && `?scope=session:${session}`}`);
    assert.equal(response.status, 200);
    return z.looseObject({ state: z.string(), event_ref: z.uuid() }).parse(await response.json());
  }
  const state = (id: string) => db.prepare("SELECT semantic_status FROM inbox_events WHERE source_event_id=?").get(id)?.semantic_status;
  return { ...app, database: app.db, db, core, tools, requests, start_agent, create, post, send, result, state };
}

test("Telegram Session refreshes only the bound account through the model and persists read receipts", async t => {
  const telegram = await create_telegram_fixture_for_tests(t);
  const master = `0x${"31".repeat(20)}`;
  const subaccount = `0x${"32".repeat(20)}`;
  const management_token = randomUUID();
  const calls: string[] = [];
  let quantity = "-0.125";
  const port = await start_http_fixture_for_tests(t, async (body, { url: path = "" }, res) => {
    assert.equal(path, "/info");
    const { type, user } = JSON.parse(body);
    const send = (value: unknown) => res.end(JSON.stringify(value));
    if (type === "userRole" || type === "subAccounts") {
      assert.equal(user, master);
      return void send(type === "userRole" ? { role: "user" }
        : [{ master, subAccountUser: subaccount, name: "Synthetic subaccount" }]);
    }
    assert.equal(user, subaccount);
    calls.push(type);
    switch (type) {
      case "clearinghouseState": return void send({ user, time: Date.now(), assetPositions: [{ position: { coin: "BTC", szi: quantity } }],
        marginSummary: { accountValue: "12.5", totalMarginUsed: "1.2" } });
      case "openOrders": return void send([{ oid: 71, coin: "BTC", side: "A", sz: "0.1", limitPx: "99000" }]);
      case "userAbstraction": return void send("unifiedAccount");
      case "spotClearinghouseState": return void send({ time: Date.now(), user, balances: [{ coin: "USDC", token: 0, total: "12.5", hold: "1.2" }],
        tokenToAvailableAfterMaintenance: [[0, "11.3"]] });
      default: assert.fail(`Unexpected query ${type}`);
    }
  });
  const name = "get_account_facts";
  const account_receipt = z.strictObject({ session_data: z.strictObject({ account: session_account_facts_result.shape.account }) });
  const returned: (z.infer<typeof account_receipt> & { request: string })[] = [];
  const app = await setup_for_tests(t, (body, res) => {
    const { tools, messages, system } = JSON.parse(body);
    assert.deepEqual(tools.find((entry: { name: string }) => entry.name === name)?.input_schema,
      { type: "object", properties: {}, additionalProperties: false });
    assert.match(system, /call get_account_facts with \{\}/iu);
    if (messages.length === 1) return answer(res, [tool(name, {}, "account-read")]);
    assert.deepEqual(messages[1].content, [tool(name, {}, "account-read")]);
    const [result] = messages[2].content;
    assert.equal(result.tool_use_id, "account-read");
    assert.equal(result.is_error, undefined);
    assert.doesNotMatch(body, /credential_config_ref|external_account_id|read_authorization_json|account_value/u);
    for (const private_value of [telegram.token, management_token, master, subaccount]) assert.ok(!body.includes(private_value));
    returned.push({ ...account_receipt.parse(JSON.parse(result.content)), request: body });
    return answer(res, [tool("record_input_processing", { kind: "done", basis: "Read collected by the test",
      outcome: { kind: "no_reply", reason: "already_addressed", explanation: "Synthetic query" } })]);
  }, telegram, { core_entry: "tests/scenarios/exchange-connection-core.ts", env: { C2_MAINNET_PORT: port,
    C2_TESTNET_PORT: String(await reserve_port_for_tests()), CONFIG_AUTH_TOKEN: management_token } });
  async function configure_for_tests(path: string, body?: object) {
    const response = await fetch(`http://127.0.0.1:${app.port}${path}`, {
      headers: { authorization: `Bearer ${management_token}`, ...(path === exchange_path && { "Idempotency-Key": randomUUID() }),
        ...(body && { "content-type": "application/json" }) },
      ...(body && { method: "POST", body: JSON.stringify(body) }), signal: AbortSignal.timeout(6000),
    });
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
  }
  const versioned = { schema_version: z.literal(1) };
  async function apply_exchange_change_for_tests(edit: object) {
    const preview = await configure_for_tests(`${exchange_path}/preview`, edit);
    const { expected_version, preview_id } = exchange_preview.extend(versioned).parse(preview);
    const connected = exchange_receipt.extend(versioned).parse(await configure_for_tests(exchange_path,
      { edit, expected_version, preview_id, confirmed: true }));
    assert.equal(connected.apply_state, "applied");
    return connected.connection_ref;
  }
  const connection_ref = await apply_exchange_change_for_tests({ action: "connect", target: {
    exchange: "hyperliquid", network: "MAINNET", master_address: master,
  } });
  await apply_exchange_change_for_tests({ action: "sync", connection_ref });
  const { accounts } = account_directory.extend(versioned).parse(await configure_for_tests(account_directory_path));
  const selected = accounts.find(account => account.address === subaccount);
  assert.ok(selected);
  assert.equal(selected.role, "sub");
  const { account_ref } = selected;
  const session = seed_topic_session_for_tests(app.database, "account read");
  await app.start_agent();
  async function query_for_tests(id: number) {
    telegram.updates.push(telegram_message_for_tests(id, "查询本会话持仓、挂单和保证金", { thread: topic_id }));
    await wait_for_for_tests(() => app.state(String(id)) === "processed");
    const row = app.db.prepare(`SELECT t.result_json,t.idempotency_key,t.canonical_call_id,e.id input_ref FROM tool_calls t
      JOIN inbox_events e ON e.id=t.input_id WHERE e.source_event_id=? AND t.tool_name=? AND t.status='succeeded'`).get(String(id), name);
    assert.ok(row);
    assert.equal(row.idempotency_key, null);
    assert.equal(row.canonical_call_id, null);
    assert.equal(app.db.prepare("SELECT 1 FROM outbox_messages WHERE dedupe_key=?").get(`telegram:reply:${row.input_ref}`), undefined);
    const last = returned.at(-1);
    assert.ok(last);
    const { request, ...value } = last;
    assert.deepEqual(JSON.parse(String(row.result_json)), value);
    return { account: value.session_data.account, request, input_ref: String(row.input_ref) };
  }
  async function change_grant_for_tests(action: "grant" | "revoke", expected_revision: number) {
    const response = await app.api(`/v1/accounts/${account_ref}/read-authorization`, { method: "POST",
      body: { action, expected_revision, confirmed: true } });
    assert.equal(response.status, 200);
    assert.equal(z.object({ account_facts: z.boolean() }).parse(await response.json()).account_facts, action === "grant");
  }
  assert.deepEqual((await query_for_tests(2)).account, { status: "unknown", reason: "no_active_binding" });
  assert.deepEqual(calls, []);
  await change_grant_for_tests("grant", 0);
  const draft = await app.post(session, { kind: "account_bind", account_ref });
  const binding = await app.post(session, z.looseObject({}).parse(draft.approve));
  assert.equal(binding.state, "active");
  const first = await query_for_tests(3);
  assert.partialDeepStrictEqual(first.account, { account_ref, binding_ref: binding.binding_ref, status: "current", network: "MAINNET",
    positions: { kind: "known", value: [{ market: "BTC", side: "short", quantity: "0.125" }] },
    open_orders: { kind: "known", value: [{ exchange_order_id: "71", market: "BTC", side: "sell", remaining_quantity: "0.1" }] },
    balances: { kind: "known", value: [{ asset: "USDC", total: "12.5", available: "11.3" }] } });
  quantity = "-0.250";
  const second = await query_for_tests(4);
  assert.partialDeepStrictEqual(second.account, { status: "current", positions: { kind: "known", value: [{ quantity: "0.250" }] } });
  assert.deepEqual(calls.sort(), ["clearinghouseState", "clearinghouseState", "openOrders", "openOrders",
    "spotClearinghouseState", "spotClearinghouseState", "userAbstraction", "userAbstraction"]);
  for (const observation of [first.account, second.account]) {
    assert.ok("source" in observation);
    assert.partialDeepStrictEqual({ ...app.db.prepare("SELECT session_id,account_id,source FROM context_records WHERE id=?")
      .get(observation.source.record_ref) }, { session_id: session, account_id: account_ref, source: "hyperliquid:MAINNET:account" });
  }
  assert.ok("margin" in second.account);
  const cached = await app.api(`/v1/sessions/${session}/facts`);
  assert.equal(cached.status, 200);
  const cached_account = session_account_facts_result.shape.account.parse(z.object({ account: z.unknown() }).parse(await cached.json()).account);
  assert.ok("margin" in cached_account);
  assert.deepEqual(second.account.margin, cached_account.margin);
  const current = () => is_model_session_context_current(app.db, session, second.input_ref, second.request);
  assert.equal(current(), true);
  assert.equal(is_model_session_context_current(app.db, randomUUID(), second.input_ref, second.request), false);
  await change_grant_for_tests("revoke", 1);
  assert.equal(current(), false);
  assert.deepEqual((await query_for_tests(5)).account, { status: "unknown", reason: "no_read_authorization" });
  assert.equal(calls.length, 8);
  assert.equal(app.db.prepare("SELECT count(*) n FROM outbox_messages WHERE dedupe_key LIKE 'position-review:%'").get()?.n, 0);
  assert.equal(app.db.prepare("SELECT count(*) n FROM proposal_items WHERE kind='order'").get()?.n, 0);
  assert.equal(app.db.prepare("SELECT count(*) n FROM order_attempts").get()?.n, 0);
});

const memory_request = z.object({ messages: z.array(z.object({ role: z.string(), content: z.unknown() })) });

test("HTTP Session uses its stored simulated positions for one independently approvable reduction display", async t => {
  const positions = [
    { market: "BTC", side: "short", quantity: "0.012" },
    { market: "ETH", side: "short", quantity: "0.76" },
    { market: "SOL", side: "short", quantity: "18.4" },
  ];
  const branches = ["如果走强，等新区间形成再考虑平掉剩余仓位", "如果再破低点，重新评估是否继续持有"];
  const request = `BTC、ETH、SOL 空仓各减四成。${branches.join("。")}。请出订单。`;
  const missing_reply = "当前已绑定模拟账户，但未观测到可用于三笔减仓的当前仓位快照。已保存两条后续判断。尚无观察在运行，未生成提案或提交订单。";
  const tool_results = z.array(z.object({ tool_use_id: z.string(), content: z.string(), is_error: z.boolean().optional() }));
  const model_request = z.object({ tools: z.array(z.object({ name: z.string() })), messages: memory_request.shape.messages });
  const snapshot = z.object({ inputs: z.array(z.object({ active: z.boolean(), text: z.string().optional() })), context: z.object({
    order_binding: z.object({ binding_ref: z.uuid() }).optional(), records: z.array(z.object({ record_ref: z.uuid(),
      source: z.string(), revision: z.int(), content_json: z.string() })),
  }) });
  let version_ref: string, binding_ref: string, replay_ref: string;
  const proposal = (basis: { record_ref: string; revision: number }) => tool("create_proposal", { items: positions.map(({ market }) => ({
    kind: "order", intent: { action: "place", market, system_version_ref: version_ref, side: "buy", position_effect: "reduce",
      quantity: { kind: "proportion", ratio: "0.4", basis, basis_description: "当前空仓", rounding_policy: "按交易场所数量规则" },
      method: { kind: "market" }, protections: [], account_impact: "降低名义空头敞口" },
  })) }, "proposal");
  const app = await setup_for_tests(t, (body, res) => {
    const { messages, tools } = model_request.parse(JSON.parse(body));
    assert.ok(tools.some(({ name }) => name === "get_account_facts"));
    const { inputs, context } = snapshot.parse(JSON.parse(z.string().parse(messages[0]?.content)));
    const tail = messages.length > 1 ? tool_results.parse(messages.at(-1)?.content) : [];
    if (inputs.find(input => input.active)?.text === "另一个未绑定会话的当前仓位？") {
      assert.equal(context.order_binding, undefined);
      if (!tail.length) return answer(res, [tool("get_account_facts", {}, "account")]);
      assert.deepEqual(JSON.parse(tail[0]!.content), { session_data: { account: { status: "unknown", reason: "no_active_binding" } } });
      return answer(res, [text("当前会话没有绑定账户。")]);
    }
    assert.equal(context.order_binding?.binding_ref, binding_ref);
    const replay = context.records.find(record => record.source === "mark_replay");
    assert.equal(replay?.record_ref, replay_ref);
    assert.deepEqual(JSON.parse(replay!.content_json).net, { BTC: "-1", ETH: "-2", SOL: "-3" });
    if (inputs.find(input => input.active)?.text === "用回放仓位作为减仓依据") {
      if (!tail.length) return answer(res, [proposal({ record_ref: replay_ref, revision: 1 })]);
      assert.deepEqual(JSON.parse(tail[0]!.content), { kind: "rejected", reason: "invalid_reference" });
      return answer(res, [text(missing_reply)]);
    }
    const saved_branches = context.records.filter(record => branches.includes(JSON.parse(record.content_json).content));
    if (!tail.length && !saved_branches.length) return answer(res, branches.map((quote, i) => tool("record_memory", {
      sources: [{ kind: "current_input" }], quote, content: quote, target: { kind: "create" },
    }, i === 0 ? "strong" : "weak")));
    assert.equal(saved_branches.length, 2);
    if (!tail.length || tail[0]?.tool_use_id === "strong") return answer(res, [tool("get_account_facts", {}, "account")]);
    const returned = JSON.parse(tail[0]!.content).session_data.account;
    if (returned.status === "unknown") {
      assert.deepEqual(returned, { status: "unknown", reason: "not_observed" });
      return answer(res, [text(missing_reply)]);
    }
    const facts = account_facts.parse(returned);
    assert.equal(facts.status, "current");
    assert.equal(facts.binding_ref, binding_ref);
    assert.deepEqual(facts.positions.kind === "known" && facts.positions.value.map(({ market, side, quantity }) => ({ market, side, quantity })), positions);
    assert.deepEqual(facts.reducible, { kind: "known", value: positions });
    assert.notEqual(facts.source.record_ref, replay_ref);
    return answer(res, [proposal(facts.source)]);
  });
  const session = await app.create("Position-relative proposals");
  const other_session = await app.create("Unbound account read");
  version_ref = z.uuid().parse((await app.post(session, (await app.post(session, { kind: "system_version", content: {
    trading_logic: "合成测试", entry_exit_conditions: "退出时降低敞口", position_management: "按用户比例" },
  })).approve as object)).version_ref);
  const bound = await app.post(session, (await app.post(session, { kind: "account_bind", account_ref: "demo-open" })).approve as object);
  binding_ref = z.uuid().parse(bound.binding_ref);
  const cutoff = Date.UTC(2025, 0, 1, 1);
  const replay = await app.post(session, { kind: "replay_mark", as_of_ms: cutoff,
    fills: positions.map(({ market }, i) => ({ market, trade_id: String(i), delta: `-${i + 1}`, event_at_ms: cutoff - 1, acquired_at_ms: cutoff - 1 })),
    text: JSON.stringify({ exchange: "backpack", price_type: "Mark", source: "synthetic", bars: [{ symbol: "BTC_USDC_PERP", interval: "1h",
      open_at_ms: cutoff - 3_600_000, observed_at_ms: cutoff, open: "60000", high: "61000", low: "59000", close: "60500" }] }) });
  replay_ref = z.uuid().parse(replay.record_ref);
  const send = async (id: string, message: string, target = session) => {
    const input = await app.send(target, id, message);
    await wait_for_for_tests(() => app.state(id) === "processed");
    return { ...input, result: await app.result(target, id) };
  };
  const submit_count = () => app.db.prepare("SELECT count(*) n FROM jobs WHERE kind='submit_order'").get()?.n;
  await app.start_agent();
  const missing = await send("ratio-missing-account", request);
  assert.equal(missing.result.text, missing_reply);
  const forged = await send("ratio-replay-reference", "用回放仓位作为减仓依据");
  assert.equal(app.db.prepare("SELECT status FROM tool_calls WHERE input_id=? AND tool_name='create_proposal'").get(forged.event_ref)?.status, "failed");
  assert.equal(app.db.prepare("SELECT count(*) n FROM proposal_items WHERE kind='order'").get()?.n, 0);
  assert.equal(submit_count(), 0);
  assert.equal(app.db.prepare("SELECT count(*) n FROM watches WHERE status='active'").get()?.n, 0);

  const record = execution_operations.record_simulated_account;
  assert.ok(run_transaction(app.db, record.mode, 1, undefined, () => record.run(app.db, {
    binding: { session_ref: session, binding_ref, generation: bound.generation, account_ref: "demo-open" },
    account: { account_id: "sim-demo-open", observed_at_ms: Date.now(), positions, open_orders: [],
      margin: { kind: "known", value: { asset: "USDC", available: "2000" } },
      execution: { frozen: false, combination: "independent", reducible: positions, accounted_attempt_refs: [] } },
  })));
  await send("ratio-unbound-session", "另一个未绑定会话的当前仓位？", other_session);
  const shown = await send("ratio-current-account", request);
  assert.equal(shown.result.state, "reply");
  assert.match(String(shown.result.text), /BTC.*买入减仓[\s\S]*ETH.*买入减仓[\s\S]*SOL.*买入减仓/u);
  const calls = app.db.prepare("SELECT tool_name,status,result_json FROM tool_calls WHERE input_id=? ORDER BY rowid").all(shown.event_ref);
  assert.deepEqual(calls.map(({ tool_name, status }) => [tool_name, status]), [["get_account_facts", "succeeded"], ["create_proposal", "succeeded"]]);
  const receipt = z.object({ state: z.literal("presented"), approve: z.object({ kind: z.literal("record_order_confirmation"),
    args: z.object({ view_ref: z.uuid(), item_refs: z.tuple([z.uuid(), z.uuid(), z.uuid()]), decision: z.literal("approve") }) }),
  }).parse(JSON.parse(String(calls[1]?.result_json)));
  const basis = source_version.parse(JSON.parse(String(calls[0]?.result_json)).session_data.account.source);
  const items = app.db.prepare(`SELECT i.status,i.intent_json FROM proposal_view_items m JOIN proposal_items i ON i.id=m.item_id
    WHERE m.view_id=? ORDER BY m.ordinal`).all(receipt.approve.args.view_ref);
  assert.deepEqual(items.map(({ status, intent_json }) => {
    const { market, side, position_effect, method, quantity } = JSON.parse(String(intent_json));
    return { status, market, side, position_effect, method, ratio: quantity.ratio, basis: quantity.basis };
  }), positions.map(({ market }) => ({ status: "proposed", market, side: "buy", position_effect: "reduce",
    method: { kind: "market" }, ratio: "0.4", basis })));
  assert.equal(submit_count(), 0);
  assert.equal(app.db.prepare("SELECT count(*) n FROM order_attempts").get()?.n, 0);
  const [selected, ...remaining] = receipt.approve.args.item_refs;
  const approved = await app.post(session, { ...receipt.approve, args: { ...receipt.approve.args, item_refs: [selected] } });
  assert.equal(approved.state, "approved");
  assert.deepEqual(app.db.prepare("SELECT item_id FROM jobs WHERE kind='submit_order'").all().map(row => row.item_id), [selected]);
  assert.deepEqual(remaining.map(id => app.db.prepare("SELECT status FROM proposal_items WHERE id=?").get(id)?.status), ["proposed", "proposed"]);
  assert.equal(app.db.prepare("SELECT count(*) n FROM order_attempts").get()?.n, 0);
});

const ema_preference = "这次临时看 EMA20，帮我记住这个偏好。";
const memory_notice = /这次保存记忆未成功/;

for (const draw of [false, true]) {
  test(`Session can withdraw a failed reply after ${draw ? "an unpublished chart edit" : "a chart read"}`, async t => {
    let withdrawn_input = false;
    const app = await setup_for_tests(t, (_, res) => {
      if (withdrawn_input) return answer(res, [text("已继续对话。")]);
      if (app.requests.length === 1) return answer(res, [tool("get_chart_context", {}, "read")]);
      if (draw && app.requests.length === 2) {
        const call = app.db.prepare("SELECT id FROM tool_calls WHERE tool_name='get_chart_context' AND status='succeeded'").get();
        return answer(res, [tool("draw_chart", { context_ref: call?.id, drawings: [{ label: "测试支撑",
          annotation: { kind: "horizontal_line", price: "49000", start_ms: Math.floor(Date.now() / 3600000) * 3600000 - 3600000 } }] })]);
      }
      return answer(res, [], "end_turn");
    });
    const session = await app.create("Chart recovery");
    const { event_ref: input_ref } = await app.send(session, "chart-failure", "分析并画图");
    await app.start_agent();
    await wait_for_for_tests(() => !!app.db.prepare("SELECT 1 FROM agent_runs WHERE status='failed'").get(), 10000);
    const completed = app.db.prepare("SELECT tool_name FROM tool_calls WHERE input_id=? AND status='succeeded' ORDER BY rowid")
      .all(input_ref).map(row => row.tool_name);
    assert.deepEqual(completed, draw ? ["get_chart_context", "draw_chart"] : ["get_chart_context"]);
    const failure = await app.result(session, "chart-failure");
    assert.equal(failure.state, "failed");
    assert.equal(failure.chart_drawings, undefined);
    assert.match(String(failure.notice), /withdraw_text/);
    assert.equal((await app.post(session, { kind: "withdraw_text", input_ref })).state, "withdrawn");
    const withdrawn = await app.result(session, "chart-failure");
    assert.equal(withdrawn.state, "no_reply");
    assert.equal(app.state("chart-failure"), "processed");
    assert.equal(withdrawn.chart_drawings, undefined);
    const { progress } = z.object({ progress: z.object({ stage: z.string() }) }).parse(await (
      await app.api(`/v1/results/chart-failure?scope=session:${session}&progress=1`)).json());
    assert.equal(progress.stage, "withdrawn");
    withdrawn_input = true;
    await app.send(session, "after-chart-failure", "继续对话。");
    await wait_for_for_tests(() => app.state("after-chart-failure") === "processed");
    const next = await app.result(session, "after-chart-failure");
    assert.equal(next.state, "reply");
    assert.equal(next.text, "已继续对话。");
    assert.equal(next.chart_drawings, undefined);
  });
}

for (const ending of ["text", "done", "no_reply", "retry", "mixed", "withdraw_text", "finish_text"] as const) {
  test(`Session makes a rejected EMA20 memory visible through ${ending}`, async t => {
    const claim = "已记住这次用 EMA20。";
    const independent_reply = "查询结果仍然有效。".padEnd(3900, "。 ");
    const saved_evidence = ending === "finish_text" || ending === "retry";
    const terminal_failure = ending === "withdraw_text" || ending === "finish_text";
    let input_ref: string;
    const memory_args = () => ({ target: { kind: "create" }, sources: [{ record_ref: input_ref, revision: 1 }],
      content: "本次临时看 EMA20" });
    const app = await setup_for_tests(t, (_, res) => {
      if (app.requests.length === 1) return answer(res, [tool("record_memory", memory_args(), "save-ema"),
        ...(saved_evidence ? [tool("record_evidence", { ...evidence, content: { ...evidence.content, claim: ema_preference } }, "source")] : []),
        ...(ending === "mixed" ? [tool("build_session_context", {}, "query")] : [])]);
      if (ending === "mixed" && app.requests.length === 2) return answer(res, [tool("register_watch", { kind: "create",
        draft: { kind: "observation", purpose: "复查", condition: "前低",
          trigger: { kind: "review", due_at_ms: Date.now() + 60_000 } } }, "watch")]);
      if (terminal_failure && app.state("ema") === "pending") return answer(res, [], "end_turn");
      if (ending === "retry" && app.requests.length === 2) {
        const { messages } = memory_request.parse(JSON.parse(z.string().parse(app.requests[1])));
        const results = z.array(z.object({ tool_use_id: z.string(), content: z.string() })).parse(messages[2]?.content);
        const source = z.object({ record_ref: z.uuid(), revision: z.int() }).parse(JSON.parse(results[1]!.content));
        return answer(res, [tool("record_memory", { ...memory_args(), sources: [source] }, "retry-ema")]);
      }
      if (terminal_failure || app.requests.length > (ending === "retry" || ending === "mixed" ? 3 : 2)) return answer(res, [text("新输入已读。")]);
      if (ending === "text" || ending === "retry") return answer(res, [text(claim)]);
      const outcome = ending === "no_reply" ? { kind: "no_reply", reason: "already_addressed", explanation: "已处理" }
        : { kind: "reply", reply: { content: ending === "mixed" ? independent_reply : claim } };
      return answer(res, [tool("record_input_processing", { kind: "done", basis: "讨论完毕", outcome,
        ...(ending === "mixed" && { memory_failure_acknowledged: true }) }, "finish-ema")]);
    });
    const session = await app.create("Synthetic EMA preference");
    if (ending === "mixed") await confirm_system_for_tests(app, session);
    ({ event_ref: input_ref } = await app.send(session, "ema", ema_preference));
    await app.start_agent();
    await (terminal_failure ? wait_for_for_tests(() => !!app.db.prepare("SELECT 1 FROM agent_runs WHERE status='failed'").get(), 8000)
      : wait_for_for_tests(() => app.state("ema") === "processed"));

    const requests = app.requests.map(body => memory_request.parse(JSON.parse(body)));
    const snapshot = JSON.parse(z.string().parse(requests[0]?.messages[0]?.content));
    assert.deepEqual(snapshot.inputs.map(({ input_ref, text, active }: { input_ref: string; text: string; active: boolean }) =>
      ({ input_ref, text, active })), [{ input_ref, text: ema_preference, active: true }]);
    assert.deepEqual(requests[1]?.messages[1]?.content instanceof Array && requests[1].messages[1].content[0],
      tool("record_memory", memory_args(), "save-ema"));
    const rejected = { kind: "rejected", reason: "invalid_reference" };
    const continuation = JSON.parse(z.string().parse(requests[1]?.messages[0]?.content));
    assert.equal(continuation.context.memory_save_failed, true);
    const results = z.array(z.unknown()).parse(requests[1]?.messages[2]?.content);
    assert.deepEqual(results[0], { type: "tool_result", tool_use_id: "save-ema", is_error: true, content: JSON.stringify(rejected) });
    const calls = app.db.prepare(`SELECT tool_name,status,error_json FROM tool_calls WHERE input_id=? ORDER BY rowid`).all(input_ref);
    assert.deepEqual({ ...calls[0] }, { tool_name: "record_memory", status: "failed", error_json: JSON.stringify(rejected) });
    const memory_count = app.db.prepare("SELECT count(*) n FROM context_records WHERE kind='memory'").get()?.n;
    assert.equal(memory_count, ending === "retry" ? 1 : 0);
    const result = await app.result(session, "ema");
    t.diagnostic(JSON.stringify({ memory: rejected, memory_count, state: result.state,
      text: typeof result.text === "string" ? result.text.slice(0, 140) : undefined, notice: result.notice }));
    if (terminal_failure) {
      assert_empty_continuation_for_tests(app);
      assert.equal(result.state, "failed");
      assert.match(String(result.notice), new RegExp(ending));
      assert.match(String(result.notice), memory_notice);
      const closed = await app.post(session, { kind: ending, input_ref });
      assert.equal(closed.state, ending === "finish_text" ? "finished" : "withdrawn");
      assert.match(String(closed.text), memory_notice);
      if (saved_evidence) {
        assert.deepEqual(closed.retained_refs, app.db.prepare("SELECT id FROM context_records WHERE kind='evidence'").all().map(row => row.id));
      }
    } else {
      assert.equal(calls.at(-1)?.status, "succeeded");
      assert.equal(result.state, "reply");
      if (ending === "retry") assert.equal(result.text, claim);
      else {
        assert.match(String(result.text), memory_notice);
        if (ending === "text") assert.equal(result.text, "这次保存记忆未成功。请先核对已有记忆，只补充缺失的内容。");
        assert.ok(!String(result.text).includes(claim));
        if (ending === "mixed") {
          assert.deepEqual(calls.filter(call => call.status !== "succeeded").map(call => call.tool_name), ["record_memory"]);
          assert.ok(calls.some(call => call.tool_name === "register_watch" && call.status === "succeeded"), JSON.stringify(calls));
          assert.match(String(result.text), /已保存 1 项观察登记/);
          assert.match(String(result.text), /请先核对已有记忆，只补充缺失的内容/);
          assert.doesNotMatch(String(result.text), /其他请求|上下文记录|invalid_reference/);
          assert.ok(!String(result.text).includes(independent_reply));
          assert.ok(String(result.text).length <= 4096);
          assert.equal(app.db.prepare("SELECT count(*) n FROM watches").get()?.n, 1);
        }
      }
    }
    await app.send(session, "next-ema", "请继续讨论其他内容。");
    await wait_for_for_tests(() => app.state("next-ema") === "processed");
    assert.equal((await app.result(session, "next-ema")).text, "新输入已读。");
    const next = memory_request.parse(JSON.parse(z.string().parse(app.requests.at(-1))));
    assert.equal(next.messages.length, 1);
    assert.equal(JSON.parse(z.string().parse(next.messages[0]?.content)).context.memory_save_failed, undefined);
  });
}

test("Session parses a selected order from active text and blocks approval if later text has arrived", async t => {
  let candidate: { view_ref: string; item_refs: string[]; decision: "approve" } | undefined;
  let held: ServerResponse | undefined;
  let hold = true;
  const app = await setup_for_tests(t, (body, res) => {
    const request = JSON.parse(body);
    const inputs = z.array(z.object({ active: z.boolean(), text: z.string(), seq: z.int() }))
      .parse(JSON.parse(request.messages[0].content).inputs);
    const active = inputs.find(input => input.active);
    assert.ok(active);
    assert.ok(request.tools.some((entry: { name: string }) => entry.name === "record_order_confirmation"));
    assert.ok(!request.tools.some((entry: { name: string }) => /submit|send_order/u.test(entry.name)));
    if (active.text.includes("同批选择") && request.messages.length === 1) {
      assert.deepEqual(inputs.map(input => input.text), [active.text, "这个确认撤回"]);
      assert.ok(Number(inputs[0]?.seq) < Number(inputs[1]?.seq));
      answer(res, [tool("record_order_confirmation", candidate ?? {})]);
      return;
    }
    if (active.text.includes("这次只确认第二项")) {
      answer(res, [text("来不及解析")], "max_tokens");
      return;
    }
    if (active.text.includes("先登记第一项") && request.messages.length === 1) {
      assert.ok(candidate);
      answer(res, [tool("record_order_confirmation", candidate), tool("get_proposal_view", { view_ref: candidate.view_ref }, "two")]);
      return;
    }
    if (active.text.includes("只批准第一项") && request.messages.length === 1) {
      if (hold) { held = res; hold = false; return; }
      answer(res, [tool("record_order_confirmation", candidate ?? {})]);
      return;
    }
    answer(res, [text("保留原展示，请按明确选择继续。")]);
  });
  const session = await app.create("Synthetic order discussion");
  const version_draft = await app.post(session, { kind: "system_version", content: {
    trading_logic: "合成", entry_exit_conditions: "合成", position_management: "合成",
  } });
  const version = await app.post(session, z.looseObject({}).parse(version_draft.approve));
  const binding_draft = await app.post(session, { kind: "account_bind", account_ref: "demo-open" });
  const binding = await app.post(session, z.looseObject({}).parse(binding_draft.approve));
  const order = { action: "place", account_ref: "demo-open", binding_ref: binding.binding_ref,
    system_version_ref: version.version_ref, market: "BTC", side: "buy", position_effect: "reduce",
    quantity: { kind: "absolute", quantity: "0.125", unit: "BTC" }, method: { kind: "market" },
    protections: [], account_impact: "未知" };
  const proposal = await app.post(session, { kind: "order", items: [order, { ...order, market: "ETH" }] });
  const { args } = z.object({ args: z.object({ view_ref: z.uuid(), item_refs: z.tuple([z.uuid(), z.uuid()]) }) }).parse(proposal.approve);
  candidate = { view_ref: args.view_ref, item_refs: [args.item_refs[0]], decision: "approve" };
  const first = `展示 ${args.view_ref} 只批准第一项`;
  async function send(id: string, text: string) {
    const response = await app.api(`/v1/messages?scope=session:${session}`, { method: "POST", id, body: { text } });
    assert.equal(response.status, 201);
  }
  await send("same-batch", `展示 ${args.view_ref} 同批选择第一项`);
  await send("same-batch-withdrawal", "这个确认撤回");
  await app.start_agent();
  await wait_for_for_tests(() => app.state("same-batch-withdrawal") === "processed");
  assert.equal(app.db.prepare("SELECT count(*) n FROM jobs WHERE kind='submit_order'").get()?.n, 0);
  await send("approval", first);
  await wait_for_for_tests(() => held !== undefined);
  await send("withdrawal", "先等等撤回刚才的确认");
  assert.ok(held);
  answer(held, [tool("record_order_confirmation", candidate)]);
  await wait_for_for_tests(() => app.state("withdrawal") === "processed");
  assert.equal(app.db.prepare("SELECT count(*) n FROM jobs WHERE kind='submit_order'").get()?.n, 0);
  await send("nonterminal-confirmation", `展示 ${args.view_ref} 先登记第一项`);
  await wait_for_for_tests(() => app.state("nonterminal-confirmation") === "processed");
  assert.equal(app.db.prepare("SELECT count(*) n FROM jobs WHERE kind='submit_order'").get()?.n, 0);
  await send("missing-view-ref", "只批准第一项");
  await wait_for_for_tests(() => app.state("missing-view-ref") === "processed");
  assert.equal(app.db.prepare(`SELECT t.status FROM tool_calls t JOIN inbox_events e ON e.id=t.input_id
    WHERE e.source_event_id='missing-view-ref' AND t.tool_name='record_order_confirmation'`).get()?.status, "failed");
  assert.equal(app.db.prepare("SELECT count(*) n FROM jobs WHERE kind='submit_order'").get()?.n, 0);
  const replayable = () => app.api(`/v1/messages?scope=session:${session}`, { method: "POST", id: "explicit-again", body: { text: first } });
  const next = await replayable();
  assert.equal(next.status, 201);
  const { workspace_epoch, ...original_receipt } = z.looseObject({ workspace_epoch: z.uuidv4() }).parse(await next.json());
  assert.ok(workspace_epoch);
  await wait_for_for_tests(() => app.state("explicit-again") === "processed");
  const replay = await replayable();
  assert.equal(replay.status, 201);
  assert.deepEqual(await replay.json(), original_receipt);
  assert.deepEqual(app.db.prepare("SELECT item_id FROM jobs WHERE kind='submit_order'").all().map(row => row.item_id), [args.item_refs[0]]);
  assert.equal(app.db.prepare(`SELECT count(*) n FROM proposal_decisions d JOIN inbox_events e ON e.id=d.input_id
    WHERE e.source_event_id='explicit-again'`).get()?.n, 1);
  assert.equal(app.db.prepare("SELECT count(*) n FROM order_attempts").get()?.n, 0);

  await send("unparsed-approval", `展示 ${args.view_ref} 这次只确认第二项`);
  const failure = app.db.prepare(`SELECT 1 FROM inbox_events e JOIN agent_runs r ON r.id=e.run_id
    WHERE e.source_event_id='unparsed-approval' AND r.status='failed'`);
  await wait_for_for_tests(() => !!failure.get());
  const second = { kind: "record_order_confirmation", args: { view_ref: args.view_ref,
    item_refs: [args.item_refs[1]], decision: "approve" } };
  const refused = await app.post(session, second, "while-model-failed");
  assert.equal(refused.reason, "pending_text");
  const failed = await app.result(session, "unparsed-approval");
  assert.equal(failed.state, "failed");
  assert.equal((await app.post(session, { kind: "withdraw_text", input_ref: failed.event_ref })).state, "withdrawn");
  assert.deepEqual(await app.post(session, second, "while-model-failed"), refused);
  assert.equal(app.db.prepare("SELECT count(*) n FROM jobs WHERE kind='submit_order'").get()?.n, 1);
  assert.equal((await app.post(session, second)).state, "approved");
});

test("Session discusses and recalls the exact mixed chart snapshot while Core rejects its order writes", async t => {
  const start_ms = 1_800_000_000_000;
  const end_ms = 1_800_003_600_000;
  const long = { direction: "long", start_ms, end_ms, entry: "98000", take_profit: "100010", stop_loss: "96000" };
  const support = { kind: "horizontal_line", start_ms, price: "9007199254740993123456789" };
  const trend = { kind: "trend_line", start_ms, end_ms, start_price: "96000", end_price: "97500" };
  const rectangle = { kind: "rectangle", start_ms, end_ms, start_price: "99999", end_price: "98001" };
  const short = { direction: "short", start_ms, end_ms, entry: "98000", take_profit: "96000", stop_loss: "100000" };
  const discussion = { venue: "hyperliquid", network: "MAINNET", instrument: "BTC", instrument_type: "perpetual",
    interval: "4h", as_of_ms: end_ms, annotations: [long, support, trend, short, rectangle] };
  const order_tools = ["create_proposal", "replace_proposal_items", "record_order_confirmation"] as const;
  const discussion_calls: object[] = [];
  const follow_up = "上一轮图里的支撑线价格是多少？它来自哪里？";
  const separate_session = "这个 Session 有可核实的支撑线吗？";
  const line_question = "只讨论这条支撑线。";
  const low_support = { ...support, price: "0.0001" };
  const line_only = { ...discussion, instrument: "SOL", interval: "1d", annotations: [low_support] };
  const chart_context = { instrument: "BTC", interval: discussion.interval, as_of_ms: discussion.as_of_ms,
    visible_from_ms: support.start_ms, visible_to_ms: discussion.as_of_ms };
  const line_context = { ...chart_context, instrument: line_only.instrument, interval: line_only.interval };
  let question: string;
  let approval: { view_ref: string; item_refs: string[]; decision: "approve" };
  let prior: { input_ref: string; seq: number; received_at_ms: number };
  let discussion_round = 0;
  const app = await setup_for_tests(t, (body, res) => {
    const request = JSON.parse(body);
    const snapshot = JSON.parse(request.messages[0].content);
    const active = snapshot.inputs.find((input: { active: boolean }) => input.active);
    const names = request.tools.map((entry: { name: string }) => entry.name);
    if (active.text.startsWith(discussion_input_prefix)) {
      const attached = JSON.parse(active.text.slice(discussion_input_prefix.length));
      assert.match(request.system, /user annotations for discussion only/u);
      assert.ok(names.includes("get_candles"));
      assert.ok(names.includes("get_proposal_view"));
      assert.ok(order_tools.every(name => !names.includes(name)));
      if (attached.text === line_question) {
        assert.equal(snapshot.context.position_metrics, undefined);
        assert.deepEqual(attached, { text: line_question, discussion: line_only });
        assert.deepEqual(active.chart_context, line_context);
        return answer(res, [text("可以讨论这条支撑线。")]);
      }
      assert.deepEqual(attached, { text: question, discussion });
      assert.deepEqual(snapshot.context.position_metrics, [
        { annotation_index: 0, risk_per_unit: "2000", reward_per_unit: "2010", reward_to_risk: "1.01" },
        { annotation_index: 3, risk_per_unit: "2000", reward_per_unit: "2000", reward_to_risk: "1.00" },
      ]);
      const call = discussion_calls[discussion_round++];
      return answer(res, call ? [call] : [text("可以讨论图上的五个标注。")]);
    }
    assert.ok(order_tools.every(name => names.includes(name)));
    if (active.text === follow_up) {
      assert.equal(active.discussion, undefined);
      assert.match(request.system, /cite the user's drawing, instrument, interval and cutoff/u);
      const expected = { ...prior, text: question, discussion, reply: "可以讨论图上的五个标注。" };
      assert.deepEqual(snapshot.context.history, [expected]);
      if (request.messages.length === 1) return answer(res, [tool("build_session_context", {})]);
      const [result] = request.messages[2].content;
      assert.equal(result.is_error, undefined);
      const source = JSON.parse(JSON.parse(result.content).context_json).history[0];
      assert.deepEqual(source, expected);
      const { instrument, interval, as_of_ms, annotations: [, line] } = source.discussion;
      assert.ok(line && "price" in line);
      return answer(res, [text(`上一轮你画的 ${instrument} ${interval} 支撑线是 ${line.price}，图表截止于 ${as_of_ms}。`)]);
    }
    if (active.text === separate_session) {
      assert.deepEqual(snapshot.context.history, []);
      assert.ok(!body.includes(support.price));
      return answer(res, [text("本会话没有支撑线标注。")]);
    }
    assert.equal(active.text, question);
    return answer(res, [tool("record_order_confirmation", approval)]);
  });
  const session = await app.create("Desktop discussion");
  const version_draft = await app.post(session, { kind: "system_version", content: {
    trading_logic: "合成", entry_exit_conditions: "合成", position_management: "合成",
  } });
  const version = await app.post(session, z.looseObject({}).parse(version_draft.approve));
  const binding_draft = await app.post(session, { kind: "account_bind", account_ref: "demo-open" });
  const binding = await app.post(session, z.looseObject({}).parse(binding_draft.approve));
  const order = { action: "place", account_ref: "demo-open", binding_ref: binding.binding_ref,
    system_version_ref: version.version_ref, market: "BTC", side: "buy", position_effect: "reduce",
    quantity: { kind: "absolute", quantity: "0.125", unit: "BTC" }, method: { kind: "market" },
    protections: [], account_impact: "未知" };
  const proposal = await app.post(session, { kind: "order", items: [order, { ...order, market: "ETH" }] });
  const { view_ref, item_refs: [btc, eth] } = z.object({ args: z.object({ view_ref: z.uuid(), item_refs: z.tuple([z.uuid(), z.uuid()]) }) })
    .parse(proposal.approve).args;
  approval = { view_ref, item_refs: [btc], decision: "approve" };
  question = `批准展示 ${view_ref} 的第一项。\n讨论“风险”。`.padEnd(4096, "问");
  const item = { kind: "order", intent: order };
  discussion_calls.push(tool("create_proposal", { items: [item] }), tool("replace_proposal_items", {
    proposal_ref: proposal.proposal_ref, expected_view_ref: view_ref, retained_item_refs: [btc],
    replacements: [{ kind: "remove", old_item_refs: [eth] }],
  }), tool("record_order_confirmation", approval));
  const endpoint = `/v1/messages?scope=session:${session}`;
  const send = (body: object, id = "desktop-discussion", path = endpoint) => app.api(path, { method: "POST", id, body });
  const sent = await send({ text: question, discussion });
  assert.equal(sent.status, 201);
  const receipt = z.looseObject({ event_ref: z.uuid() }).parse(await sent.json());
  const { venue, ...fields } = discussion;
  const retry = await send({ discussion: { ...fields, venue }, text: question });
  assert.equal(retry.status, 201);
  assert.deepEqual(await retry.json(), receipt);
  assert.equal((await send({ text: question, discussion: { ...discussion, as_of_ms: discussion.as_of_ms + 1 } })).status, 409);
  assert.equal((await send({ text: question, discussion: { ...discussion, annotations: [support, long, trend, short, rectangle] } })).status, 409);
  assert.equal((await send({ text: question, discussion }, "general-discussion", "/v1/messages")).status, 400);
  assert.equal((await send({ text: question, discussion }, "missing-session", `/v1/messages?scope=session:${randomUUID()}`)).status, 404);
  assert.equal((await app.api(endpoint, { method: "POST", id: "unauthorized-discussion", body: { text: question, discussion }, authorized: false })).status, 401);
  for (const body of [
    { text: `${discussion_input_prefix}{}` }, { text: "", discussion }, { text: question + "问", discussion },
    { text: question, discussion, extra: true }, { text: question, discussion: { ...discussion, network: "TESTNET" } },
    { text: question, discussion: { ...discussion, as_of_ms: Number.MAX_SAFE_INTEGER + 1 } },
    { text: question, discussion: { ...discussion, annotations: [] } },
    { text: question, discussion: { ...discussion, annotations: Array.from({ length: 9 }, () => long) } },
    ...[{ label: "extra" }, { entry: 98000 }, { entry: "098000" }, { stop_loss: "0" }, { take_profit: "9999" },
      { direction: "short" }, { start_ms: long.end_ms }].map(annotation => ({ text: question,
      discussion: { ...discussion, annotations: [{ ...long, ...annotation }] } })),
  ]) {
    const invalid = await send(body, "invalid-discussion");
    assert.equal(invalid.status, 400);
    assert.deepEqual(await invalid.json(), { schema_version: 1, error: { code: "INVALID_MESSAGE" } });
  }
  assert.equal((await app.api(`/v1/receipts/invalid-discussion?scope=session:${session}`)).status, 404);

  const stored = app.db.prepare(`SELECT payload_json,seq,received_at received_at_ms FROM inbox_events WHERE id=?`).get(receipt.event_ref);
  assert.ok(stored);
  assert.deepEqual(JSON.parse(z.string().parse(stored.payload_json)), {
    text: discussion_input_prefix + JSON.stringify({ text: question, discussion }),
  });
  prior = { input_ref: receipt.event_ref, ...z.object({ seq: z.int(), received_at_ms: z.int() }).parse(stored) };

  await app.start_agent();
  await wait_for_for_tests(() => app.state("desktop-discussion") === "processed");
  assert.equal((await app.result(session, "desktop-discussion")).text, "可以讨论图上的五个标注。");
  const calls = app.db.prepare("SELECT tool_name,status,error_json FROM tool_calls WHERE input_id=? ORDER BY rowid").all(receipt.event_ref);
  const order_calls = calls.filter(row => order_tools.some(name => name === row.tool_name));
  assert.deepEqual(order_calls.map(({ tool_name, status, error_json }) => [tool_name, status, error_json]), order_tools.map(tool_name => [
    tool_name, "failed", JSON.stringify({ kind: "rejected", reason: "invalid_reference" }),
  ]));
  assert.equal(app.db.prepare("SELECT count(*) n FROM proposal_views WHERE display_json->>'$.approve.kind'='record_order_confirmation'").get()?.n, 1);
  assert.equal(app.db.prepare("SELECT count(*) n FROM proposal_decisions WHERE input_id=?").get(receipt.event_ref)?.n, 0);
  assert.equal(app.db.prepare("SELECT count(*) n FROM jobs WHERE kind='submit_order'").get()?.n, 0);

  const insert_other_origin = app.db.prepare(`INSERT INTO inbox_events (id,scope_id,source,source_event_id,kind,seq,
    payload_json,principal_json,schema_version,received_at,semantic_status,processed_at,processing_json)
    SELECT ?,scope_id,?,?,kind,seq+?,payload_json,coalesce(?,principal_json),schema_version,received_at,
    'processed',processed_at,'{"kind":"session"}' FROM inbox_events WHERE id=?`);
  insert_other_origin.run(randomUUID(), "http", "other-principal-drawing", 1,
    JSON.stringify({ kind: "user", id: "other-user" }), receipt.event_ref);
  insert_other_origin.run(randomUUID(), "telegram:fixture", "other-channel-drawing", 2, null, receipt.event_ref);
  const history = await app.api(`/v1/sessions/${session}/messages?limit=50`);
  assert.equal(history.status, 200);
  assert.deepEqual(z.object({ messages: z.array(z.object({ event_ref: z.uuid(), text: z.string(), discussion: z.unknown() })) })
    .parse(await history.json()).messages, [{ event_ref: prior.input_ref, text: question, discussion }]);

  await app.send(session, "recall-drawing", follow_up);
  await wait_for_for_tests(() => app.state("recall-drawing") === "processed");
  assert.equal((await app.result(session, "recall-drawing")).text,
    `上一轮你画的 BTC 4h 支撑线是 ${support.price}，图表截止于 ${discussion.as_of_ms}。`);
  const other_session = await app.create("Isolated discussion");
  await app.send(other_session, "isolated-drawing", separate_session);
  await wait_for_for_tests(() => app.state("isolated-drawing") === "processed");
  assert.equal((await app.result(other_session, "isolated-drawing")).text, "本会话没有支撑线标注。");
  const other_endpoint = `/v1/messages?scope=session:${other_session}`;
  const line_body = { text: line_question, discussion: line_only, chart_context: line_context };
  for (const chart_context of [{ ...line_context, instrument: "ETH" }, { ...line_context, interval: "4h" }]) {
    const mismatch = await send({ ...line_body, chart_context }, "mismatched-chart", other_endpoint);
    assert.equal(mismatch.status, 400);
    assert.deepEqual(await mismatch.json(), { schema_version: 1, error: { code: "INVALID_MESSAGE" } });
  }
  const excess_precision = { ...low_support, price: "10.1234" };
  assert.equal((await send({ ...line_body, discussion: { ...line_only, annotations: [low_support, excess_precision] } },
    "excess-significant-digits", other_endpoint)).status, 400);
  const eth_attachment = { ...line_only, instrument: "ETH" };
  assert.equal((await send({ ...line_body, discussion: eth_attachment, chart_context: { ...line_context, instrument: "ETH" } },
    "invalid-eth-price", other_endpoint)).status, 400);
  const line_post = await send({ ...line_body, discussion: { ...line_only, annotations: [{ ...low_support, price: "0.00010000" }] } },
    "line-only", other_endpoint);
  assert.equal(line_post.status, 201);
  const line_retry = await send(line_body, "line-only", other_endpoint);
  assert.equal(line_retry.status, 201);
  assert.deepEqual(await line_retry.json(), await line_post.json());
  await wait_for_for_tests(() => app.state("line-only") === "processed");
  assert.equal((await app.result(other_session, "line-only")).text, "可以讨论这条支撑线。");
  const low_history = await app.api(`/v1/sessions/${other_session}/messages?limit=50`);
  assert.equal(low_history.status, 200);
  assert.deepEqual(z.object({ messages: z.array(z.object({ text: z.string(), discussion: z.unknown() })) })
    .parse(await low_history.json()).messages.at(-1), { text: line_question, discussion: line_only });
  assert.equal(app.db.prepare("SELECT count(*) n FROM jobs WHERE kind='submit_order'").get()?.n, 0);

  assert.equal((await send({ text: question, chart_context }, "general-chart-context", "/v1/messages")).status, 400);
  assert.equal((await send({ text: question, chart_context }, "ordinary-confirmation")).status, 201);
  await wait_for_for_tests(() => app.state("ordinary-confirmation") === "processed");
  assert.equal(app.db.prepare("SELECT item_id FROM jobs WHERE kind='submit_order'").get()?.item_id, btc);
});

test("a native reply keeps its original order display and closes a change question with a real replacement", { timeout: 30_000 }, async t => {
  const tg = await create_telegram_fixture_for_tests(t);
  const initial = "准备合成 BTC 和 ETH 的市价减仓提案";
  const quote = "如果下周走强就考虑第二项，这是引用，我现在没有确认";
  const unclear = "第二项得改改";
  const change = "去掉第二项，保留第一项";
  const approve = "第一项按展示的市价减仓，我确认";
  const mixed = "请准备相同提案并记住临时偏好";
  let mixed_turn = 0;
  let intents: object[] = [];
  let view = "";
  let proposal = "";
  let btc = "";
  let eth = "";
  let question = "";
  const app = await setup_for_tests(t, (body, res) => {
    const request = JSON.parse(body);
    const active = JSON.parse(request.messages[0].content).inputs.find((input: { active: boolean }) => input.active);
    const proposal_tool = () => tool("create_proposal", { items: intents.map(intent => ({ kind: "order", intent })) });
    if (active.text === mixed) {
      mixed_turn++;
      if (mixed_turn === 1) return answer(res, [tool("record_memory", { target: { kind: "create" },
        sources: [{ record_ref: active.input_ref, revision: 1 }], content: "临时偏好" }), proposal_tool()]);
      if (mixed_turn === 2) return answer(res, [proposal_tool()]);
      return answer(res, [text("提案处理说明。")]);
    }
    if (active.text === initial) return answer(res, [proposal_tool()]);
    if (active.text === quote) {
      assert.equal(active.proposal_reply.view_ref, view);
      assert.match(active.proposal_reply.original.text, /BTC.*买入减仓/u);
      assert.ok(!active.proposal_reply.original.text.includes("伪造父消息正文"));
      return answer(res, [text("需要你本次明确确认。")]);
    }
    if (active.text === unclear) {
      return answer(res, [tool("record_input_processing", { kind: "blocking_clarification", targets: [{ kind: "item", item_ref: eth }],
        question: { content: "第二项要移除还是更改参数？" } })]);
    }
    if (active.text === change) {
      return answer(res, [tool("replace_proposal_items", { proposal_ref: proposal, expected_view_ref: view, retained_item_refs: [btc],
        replacements: [{ kind: "remove", old_item_refs: [eth] }], resolves_clarification_refs: [question] })]);
    }
    assert.equal(active.text, approve);
    assert.equal(active.proposal_reply.view_ref, view);
    assert.ok(!request.tools.some((item: { name: string }) => item.name === "record_order_confirmation"));
    return answer(res, [text("请点新卡上的第一项确认。")]);
  }, tg);
  record_topic_intent_for_tests(app.database, 1, "开始讨论", { kind: "create", args: { name: "original display" } });
  await wait_for_for_tests(() => !!app.db.prepare("SELECT 1 FROM trading_sessions").get());
  const session = z.uuid().parse(app.db.prepare("SELECT id FROM trading_sessions").get()?.id);
  const draft = await app.post(session, { kind: "system_version", content: { trading_logic: "合成", entry_exit_conditions: "合成",
    position_management: "合成" } });
  const version = await app.post(session, z.looseObject({}).parse(draft.approve));
  const bind = await app.post(session, { kind: "account_bind", account_ref: "demo-open" });
  const binding = await app.post(session, z.looseObject({}).parse(bind.approve));
  intents = ["BTC", "ETH"].map(market => ({ action: "place", account_ref: "demo-open", binding_ref: binding.binding_ref,
    system_version_ref: version.version_ref, market, side: "buy", position_effect: "reduce", method: { kind: "market" },
    protections: [], quantity: { kind: "absolute", quantity: "0.125", unit: market }, account_impact: "未知" }));
  await app.start_agent();
  tg.updates.push({ ...telegram_message_for_tests(20, mixed, { thread: topic_id }), update_id: 2 });
  await wait_for_for_tests(() => app.state("2") === "processed");
  const mixed_id = app.db.prepare("SELECT id FROM inbox_events WHERE source_event_id='2'").get()?.id;
  assert.deepEqual(app.db.prepare("SELECT status FROM tool_calls WHERE input_id=? AND tool_name='create_proposal' ORDER BY rowid")
    .all(mixed_id ?? null).map(row => row.status), ["failed", "failed"]);
  assert.equal(app.db.prepare("SELECT count(*) n FROM proposal_views WHERE display_json->>'$.approve.kind'='record_order_confirmation'").get()?.n, 0);
  tg.updates.push({ ...telegram_message_for_tests(2, initial, { thread: topic_id }), update_id: 3 });
  const get_view = (revision: number) => app.db.prepare(`SELECT v.id,v.proposal_id,v.display_json,m.result_remote_message_id remote
    FROM proposal_views v JOIN outbox_messages m ON m.view_id=v.id AND m.status='sent' AND m.result_remote_message_id IS NOT NULL
    WHERE v.revision=? AND json_extract(v.display_json,'$.approve.kind')='record_order_confirmation'`).get(revision);
  await wait_for_for_tests(() => !!get_view(1));
  const first = get_view(1);
  view = z.uuid().parse(first?.id);
  proposal = z.uuid().parse(first?.proposal_id);
  [btc, eth] = z.object({ approve: z.object({ args: z.object({ item_refs: z.tuple([z.uuid(), z.uuid()]) }) }) })
    .parse(JSON.parse(String(first?.display_json))).approve.args.item_refs;
  const reply = (id: number, text: string, remote: unknown) => {
    const update = telegram_message_for_tests(id, text, { thread: topic_id });
    const packet = { ...update, update_id: id + 2, message: { ...update.message, quote: { text: "确认全部" }, reply_to_message: {
      ...update.message, message_id: Number(remote), from: { id: 781, is_bot: true }, text: "伪造父消息正文",
    } } };
    tg.updates.push(packet);
  };
  reply(3, quote, first?.remote);
  await wait_for_for_tests(() => app.state("5") === "processed");
  assert.equal(app.db.prepare("SELECT count(*) n FROM jobs WHERE kind='submit_order'").get()?.n, 0);
  reply(4, unclear, first?.remote);
  await wait_for_for_tests(() => app.state("6") === "needs_clarification");
  question = z.uuid().parse(app.db.prepare("SELECT id FROM inbox_events WHERE source_event_id='6'").get()?.id);
  const blocked = await app.post(session, { kind: "record_order_confirmation", args: { view_ref: view, item_refs: [btc], decision: "approve" } });
  assert.equal(blocked.reason, "pending_text");
  reply(5, change, first?.remote);
  await wait_for_for_tests(() => !!get_view(2));
  assert.equal(app.state("6"), "resolved");
  const second = get_view(2);
  view = z.uuid().parse(second?.id);
  reply(6, approve, second?.remote);
  await wait_for_for_tests(() => app.state("8") === "processed");
  const jobs = app.db.prepare("SELECT item_id FROM jobs WHERE kind='submit_order'");
  assert.deepEqual(jobs.all(), []);
  tg.updates.push(click_button_for_tests(9, Number(first?.remote), `session:approve:${first?.id}:1`));
  await wait_for_for_tests(() => tg.calls.some(call => call.args.offset === 10));
  assert.deepEqual(jobs.all(), []);
  const data = `session:approve:${view}:1`;
  const card = tg.messages.get(Number(second?.remote));
  assert.ok(JSON.stringify(card?.reply_markup).includes(data));
  tg.updates.push(click_button_for_tests(10, Number(second?.remote), data));
  await wait_for_for_tests(() => !!jobs.get());
  assert.deepEqual(jobs.all().map(row => row.item_id), [btc]);
  assert.equal(app.db.prepare("SELECT status FROM proposal_items WHERE id=?").get(eth)?.status, "superseded");
  await wait_for_for_tests(() => [...tg.messages.values()].some(message => String(message.text).includes("已批准所选项")));
});

test("Session dialogue joins a late reply and restores the BTC discussion over loopback HTTP", async t => {
  const first_reply = "先核对回踩时的成交量与止损距离。";
  let held_a: ServerResponse | undefined;
  let held_b: ServerResponse | undefined;
  const app = await setup_for_tests(t, (_, res) => {
    if (!held_a) held_a = res;
    else held_b = res;
  });
  const session_ref = await app.create("BTC 回撤观察");
  const scope = `session:${session_ref}`;
  const message_path = `/v1/sessions/${session_ref}/messages?limit=50`;
  const discussion = { venue: "hyperliquid", network: "MAINNET", instrument: "BTC", instrument_type: "perpetual",
    interval: "1h", as_of_ms: 1798192800000, annotations: [{ direction: "long", start_ms: 1798185600000,
      end_ms: 1798189200000, entry: "90000", take_profit: "93000", stop_loss: "89000" }] };
  const question = "如果回踩入场价，这个标注的风险是什么？";
  const sent_a = await app.api(`/v1/messages?scope=${scope}`, { method: "POST", id: "discussion-a", body: { text: question, discussion } });
  assert.equal(sent_a.status, 201);
  const receipt_schema = z.object({ event_ref: z.uuid(), seq: z.int() });
  const receipt_a = receipt_schema.parse(await sent_a.json());
  const sent_b = await app.api(`/v1/messages?scope=${scope}`, { method: "POST", id: "discussion-b", body: { text: "下次复查时记录什么？" } });
  assert.equal(sent_b.status, 201);
  const receipt_b = receipt_schema.parse(await sent_b.json());
  const cli_receipt = await app.cli(["receipt", "--scope", scope, "--request-id", "discussion-a"]);
  assert.equal(cli_receipt.status, 0, cli_receipt.stderr);
  assert.deepEqual(receipt_schema.parse(JSON.parse(cli_receipt.stdout)), receipt_a);
  const result_path = (id: string) => `/v1/results/${id}?scope=${scope}`;
  assert.equal((await app.api(result_path("discussion-a"))).status, 404);
  const unauthorized = await fetch(`http://127.0.0.1:${app.port}${message_path}`);
  assert.equal(unauthorized.status, 401);
  assert.deepEqual(await unauthorized.json(), { schema_version: 1, error: { code: "UNAUTHORIZED" } });
  async function read() {
    const response = await app.api(message_path);
    assert.equal(response.status, 200);
    return z.object({ schema_version: z.literal(1), session_ref: z.uuid(), name: z.string(), next_before: z.null(),
      messages: z.array(receipt_schema.extend({ session_ref: z.uuid(), request_id: z.string(), received_at_ms: z.int().positive(),
        text: z.string(), discussion: z.unknown(), result: z.looseObject({ state: z.string() }) })) }).parse(await response.json());
  }
  const received = await read();
  assert.equal(received.name, "BTC 回撤观察");
  assert.equal(received.session_ref, session_ref);
  assert.deepEqual(received.messages.map(({ event_ref, seq, request_id, result }) => ({ event_ref, seq, request_id, result })), [
    { ...receipt_a, request_id: "discussion-a", result: { state: "received" } },
    { ...receipt_b, request_id: "discussion-b", result: { state: "received" } },
  ]);
  assert.partialDeepStrictEqual(received.messages[0], { session_ref, text: question, discussion });
  assert.partialDeepStrictEqual(received.messages[1], { session_ref, discussion: null });

  await app.start_agent();
  await wait_for_for_tests(() => !!held_a);
  assert.equal((await read()).messages[0]?.result.state, "pending");
  assert.ok(held_a);
  answer(held_a, [text(first_reply)]);
  await wait_for_for_tests(() => !!held_b && app.state("discussion-a") === "processed");
  const late = await read();
  const result_response = await app.api(result_path("discussion-a"));
  assert.equal(result_response.status, 200);
  const { schema_version: _schema, kind: _kind, event_ref, ...result_a } = z.looseObject({
    schema_version: z.literal(1), kind: z.literal("result"), event_ref: z.uuid(),
  }).parse(await result_response.json());
  assert.equal(event_ref, receipt_a.event_ref);
  assert.deepEqual(late.messages[0], { ...received.messages[0], result: result_a });
  assert.partialDeepStrictEqual(result_a, { state: "reply", text: first_reply, delivery: { status: "available" } });
  assert.deepEqual(late.messages[1], { ...received.messages[1], result: { state: "pending" } });
  assert.ok(held_b);
  answer(held_b, [tool("record_input_processing", { kind: "done", basis: "讨论完毕",
    outcome: { kind: "no_reply", reason: "already_addressed", explanation: "已处理" } })]);
  await wait_for_for_tests(() => app.state("discussion-b") === "processed");
  assert.deepEqual((await read()).messages[1]?.result, { state: "no_reply" });
  const cli_result = await app.cli(["result", "--scope", scope, "--request-id", "discussion-a"]);
  assert.equal(cli_result.status, 0, cli_result.stderr);
  assert.partialDeepStrictEqual(JSON.parse(cli_result.stdout), { ...result_a, event_ref });
  t.diagnostic(JSON.stringify({ session_ref, receipt_a, receipt_b, before_agent: received.messages.map(row => row.result.state),
    after_late_reply: late.messages.map(row => ({ request_id: row.request_id, result: row.result })),
    discussion: late.messages[0]?.discussion, unauthorized_status: unauthorized.status, cli_receipt: cli_receipt.status, cli_result: cli_result.status }));
});

test("Session history roundtrips only the viewport submitted with the matching HTTP chart attachment", async t => {
  const app = await setup_for_tests(t, () => assert.fail("Unexpected model call"));
  const session = await app.create("选区对照");
  const other_session = await app.create("另一会话");
  const hour = 3_600_000;
  const start = Date.UTC(2026, 11, 26, 15);
  const identity = { instrument: "BTC", interval: "1h", as_of_ms: Date.UTC(2026, 11, 28, 21) };
  const discussion = { venue: "hyperliquid", network: "MAINNET", instrument_type: "perpetual", ...identity,
    annotations: [{ kind: "rectangle", start_ms: start, end_ms: start + 6 * hour, start_price: "47000", end_price: "51000" }] };
  const viewport = { ...identity, visible_from_ms: start - 2 * hour, visible_to_ms: start + 9 * hour };
  const endpoint = `/v1/messages?scope=session:${session}`;
  const receipt = z.object({ event_ref: z.uuid(), seq: z.int() });
  const submit = async (id: string, fields: object) => {
    const response = await app.api(endpoint, { method: "POST", id, body: { text: id, ...fields } });
    assert.equal(response.status, 201);
    return receipt.parse(await response.json());
  };
  const matching = await submit("matching", { discussion, chart_context: viewport });
  const legacy = await submit("legacy", { discussion });
  const other_cutoff = await submit("other-cutoff", { discussion, chart_context: { ...viewport, as_of_ms: identity.as_of_ms + hour } });
  const text_only = await submit("text-only", { chart_context: viewport });
  const rejected = await app.api(endpoint, { method: "POST", id: "other-market",
    body: { text: "other-market", discussion, chart_context: { ...viewport, instrument: "ETH" } } });
  assert.equal(rejected.status, 400);

  const history = (session_ref: string) => `/v1/sessions/${session_ref}/messages?limit=50`;
  const get = async (session_ref: string) => {
    const response = await app.api(history(session_ref));
    assert.equal(response.status, 200);
    return z.object({ schema_version: z.literal(1), messages: z.array(receipt.extend({
      discussion: z.unknown(), chart_context: z.unknown().optional(),
    })) }).parse(await response.json()).messages;
  };
  assert.deepEqual(await get(session), [
    { ...matching, discussion, chart_context: viewport },
    { ...legacy, discussion },
    { ...other_cutoff, discussion },
    { ...text_only, discussion: null },
  ]);
  assert.deepEqual(await get(other_session), []);
  assert.equal((await fetch(`http://127.0.0.1:${app.port}${history(session)}`)).status, 401);
});

test("Session and General progress independently and preserve the first confirmation refusal", async t => {
  let held: ServerResponse | undefined;
  const app = await setup_for_tests(t, (body, res) => {
    if (body.includes("slow-one") && !held) { held = res; return; }
    answer(res, [text(body.includes("fast-other") ? "B" : body.includes("general-only") ? "General" : "A2")]);
  });
  const a = await app.create("Alpha");
  const b = await app.create("Beta");
  const draft = await app.post(a, { kind: "account_bind", account_ref: "demo-empty" });
  const approval = z.looseObject({}).parse(draft.approve);
  const first = await app.send(a, "slow-one");
  assert.equal((await app.api(`/v1/results/slow-one?scope=session:${a}`)).status, 404);
  await app.start_agent();
  const start = performance.now();
  const other = await app.send(b, "fast-other");
  await app.send("", "general-only");
  await wait_for_for_tests(() => app.state("general-only") === "processed");
  const refusal = await app.post(a, approval, "early");
  assert.equal(refusal.reason, "pending_text");
  t.diagnostic(JSON.stringify({ general: app.state("general-only"), a: app.state("slow-one"), b: app.state("fast-other"),
    result: (await app.api(`/v1/results/slow-one?scope=session:${a}`)).status, calls: app.requests.length, barrier: refusal.reason }));
  await wait_for_for_tests(() => !!held && app.state("fast-other") === "processed", 1500);
  const elapsed = Math.round(performance.now() - start);
  assert.equal((await app.result(a, "slow-one")).state, "pending");
  assert.equal((await app.result(b, "fast-other")).event_ref, other.event_ref);
  assert.equal((await app.result(b, "fast-other")).text, "B");
  assert.equal((await app.result("", "general-only")).text, "General");
  const second = await app.send(a, "second-one");
  assert.ok(held);
  answer(held, [text("A1")]);
  await wait_for_for_tests(() => app.state("second-one") === "processed");
  const result = await app.result(a, "slow-one");
  assert.equal(result.event_ref, first.event_ref);
  assert.equal(result.text, "A1");
  assert.equal((await app.result(a, "second-one")).text, "A2");
  assert.equal((await app.api(`/v1/results/slow-one?scope=session:${b}`)).status, 404);
  assert.deepEqual(await app.post(a, approval, "early"), refusal);
  assert.equal(app.db.prepare("SELECT count(*) n FROM account_bindings").get()?.n, 0);
  // The second message arrived after the first model request had bound its inputs.
  const runs = app.db.prepare(`SELECT r.id,e.id input_ref FROM agent_runs r LEFT JOIN inbox_events e ON e.run_id=r.id
    WHERE r.scope_id=? ORDER BY r.rowid`).all(first.scope_ref);
  assert.deepEqual(runs.map(row => row.input_ref), [first.event_ref, second.event_ref]);
  assert.notEqual(runs[0]?.id, runs[1]?.id);
  const history = JSON.parse(JSON.parse(z.string().parse(app.requests[3])).messages[0].content).context.history;
  // A1 was delivered after the second input's history cutoff.
  assert.deepEqual(history, [{ input_ref: first.event_ref, text: "slow-one", reply: null,
    ...app.db.prepare("SELECT seq,received_at received_at_ms FROM inbox_events WHERE id=?").get(first.event_ref) }]);
  assert.equal(app.requests.length, 4);
  for (const body of app.requests) assert.equal(["slow-one", "fast-other", "general-only"].filter(s => body.includes(s)).length, 1);
  assert.equal((await app.post(a, approval, "fresh")).state, "active");
  t.diagnostic(`independent_replies=2 calls=4 replies=4 elapsed_ms=${elapsed}`);
});

async function confirm_system_for_tests(app: Awaited<ReturnType<typeof setup_for_tests>>, session: string) {
  const draft = await app.post(session, { kind: "system_version", content: { trading_logic: "趋势讨论",
    entry_exit_conditions: "确认前低", position_management: "分批讨论" } });
  return z.uuid().parse((await app.post(session, z.looseObject({}).parse(draft.approve))).version_ref);
}

test("Session sends the current 15m registration receipt to the model after a stale Watch list", async t => {
  let version_ref: string;
  const draft = { kind: "observation", purpose: "观察收盘", condition: "是否收回前低",
    trigger: { kind: "candle_close", instrument: "BTC", interval: "15m" } };
  const app = await setup_for_tests(t, (_body, res) => {
    if (app.requests.length === 1) {
      answer(res, [tool("list_watches", {}, "older-page"),
        tool("register_watch", { kind: "create", draft: { ...draft, basis: [{ record_ref: version_ref, revision: 1 }] } }, "wrong-basis")]);
    } else if (app.requests.length === 2) {
      answer(res, [text("discard this draft"), tool("list_watches", {}, "sibling-page"),
        tool("register_watch", { kind: "create", draft }, "saved-watch")]);
    } else answer(res, [text("已收到。")]);
  });
  const session = await app.create("Synthetic 15m Watch");
  version_ref = await confirm_system_for_tests(app, session);
  const sent = await app.api(`/v1/messages?scope=session:${session}`, {
    method: "POST", id: "observe-15m", body: { text: "只观察 BTC 15m 收盘" },
  });
  assert.equal(sent.status, 201);
  const input = z.object({ event_ref: z.uuid() }).parse(await sent.json());
  await app.start_agent();
  await wait_for_for_tests(() => app.state("observe-15m") === "processed");
  assert.equal(app.requests.length, 3);
  const request = z.string().parse(app.requests[2]);
  assert.doesNotMatch(request, /older-page|wrong-basis|sibling-page|saved-watch|discard this draft/u);
  const { messages } = JSON.parse(request);
  assert.equal(messages.length, 1);
  const { inputs, context } = JSON.parse(messages[0].content);
  assert.equal(inputs.find((row: { active: boolean }) => row.active).input_ref, input.event_ref);
  const receipts = app.db.prepare(`SELECT status,result_json,error_json FROM tool_calls
    WHERE input_id=? AND tool_name='register_watch' ORDER BY rowid`).all(input.event_ref);
  assert.deepEqual(receipts.map(row => row.status), ["failed", "succeeded"]);
  assert.deepEqual(JSON.parse(String(receipts[0]?.error_json)), { kind: "rejected", reason: "invalid_reference" });
  assert.deepEqual(context.watch_registrations, [JSON.parse(String(receipts[1]?.result_json))]);
  assert.equal(app.db.prepare("SELECT count(*) n FROM watches WHERE session_id=?").get(session)?.n, 1);
});

for (const origin of ["reply", "memory"] as const) {
  test(`Session cancels both Watches from prior registration ${origin}${origin === "memory" ? " after agent restart" : ""}`, async t => {
    const restart = origin === "memory";
    const confirmation = "Both registration requests were saved.";
    const memory_text = "Both fixed reviews were requested.";
    const cancelled_text = "Both observations were cancelled.";
    const receipt = z.object({ watch_ref: z.uuid(), revision: z.int(), registration: z.literal("pending") });
    const cancellation = z.object({ watch_ref: z.uuid(), revision: z.int() });
    let source: { record_ref: string; revision: number };
    let registrations: z.infer<typeof receipt>[] = [];
    let watches: z.infer<typeof cancellation>[] = [];
    const due_at_ms = Date.now() + 3_600_000;
    const app = await setup_for_tests(t, (body, res) => {
      const { messages } = JSON.parse(body);
      const { inputs, context } = JSON.parse(messages[0].content);
      const active = inputs.find((input: { active: boolean }) => input.active);
      if (active.text === "register-pair") {
        if (!context.watch_registrations) {
          answer(res, ["A", "B"].map(label => tool("register_watch", { kind: "create", draft: { kind: "observation",
            purpose: `Fixed review ${label}`, condition: `Review ${label}`, trigger: { kind: "review", due_at_ms },
          } }, `register-${label}`)));
          return;
        }
        registrations = z.array(receipt).length(2).parse(context.watch_registrations);
        if (origin === "reply") answer(res, [text(confirmation)]);
        else if (!body.includes('"name":"record_memory","input":')) {
          answer(res, [tool("record_memory", { target: { kind: "create" }, sources: [source], content: memory_text }, "save-memory")]);
        } else {
          answer(res, [tool("record_input_processing", { kind: "done", basis: "Registration requests saved",
            outcome: { kind: "no_reply", reason: "no_action_required", explanation: "Memory saved" } }, "save-processing")]);
        }
        return;
      }
      assert.equal(active.text, "cancel-pair");
      if (messages.length === 1 && !app.db.prepare("SELECT 1 FROM watches WHERE status='cancelled'").get()) {
        answer(res, watches.map(({ watch_ref, revision }, index) => tool("cancel_watch", { kind: "observation", watch_ref,
          expected_revision: revision, reason: "User requested cancellation" }, `cancel-${index}`)));
      } else answer(res, [text(cancelled_text)]);
    });
    const session = await app.create("Cross-input Watch cancellations");
    await confirm_system_for_tests(app, session);
    source = z.object({ record_ref: z.uuid(), revision: z.int() }).parse(await app.post(session, { kind: "record_evidence", args: evidence }));
    const prior = await app.send(session, "register-pair");
    const resumed_access: unknown[] = [];
    let paused = false;
    const proxy = restart ? await start_http_fixture_for_tests(t, async (body, { url: path = "" }, res) => {
      const response = await fetch(`http://127.0.0.1:${app.tools.TOOL_RUNTIME_PORT}${path}`, { method: "POST",
        headers: { authorization: `Bearer ${app.tools.TOOL_RUNTIME_TOKEN}`, "content-type": "application/json" }, body });
      const result = await response.text();
      if (!paused && path === "/v1/tools" && JSON.parse(body).tool_name === "cancel_watch") {
        assert.equal(JSON.parse(result).outcome.kind, "accepted");
        paused = true;
        return;
      }
      if (paused && path === "/v1/session/access" && response.ok) resumed_access.push(JSON.parse(result));
      res.writeHead(response.status, { "content-type": "application/json" });
      res.end(result);
    }) : undefined;
    const agent = await app.start_agent(proxy ? { TOOL_RUNTIME_PORT: proxy } : {});
    await wait_for_for_tests(() => app.state("register-pair") === "processed");
    const requests_before_cancel = app.requests.length;
    assert.equal((await app.result(session, "register-pair")).text, restart ? undefined : confirmation);
    const watch = app.db.prepare("SELECT id watch_ref,revision,status FROM watches WHERE id=?");
    await wait_for_for_tests(() => registrations.every(({ watch_ref }) => watch.get(watch_ref)?.status === "active"));
    watches = registrations.map(({ watch_ref }) => cancellation.parse(watch.get(watch_ref)));
    const { event_ref } = await app.send(session, "cancel-pair");
    const calls = () => app.db.prepare(`SELECT status,result_json,error_json,claim_generation FROM tool_calls
      WHERE input_id=? AND tool_name='cancel_watch' ORDER BY rowid`).all(event_ref);
    if (restart) {
      await wait_for_for_tests(() => paused);
      agent.child.kill("SIGKILL");
      await agent.finished;
      assert.deepEqual(calls().map(call => call.status), ["succeeded"]);
      app.db.prepare("UPDATE agent_runs SET lease_expires_at=? WHERE id=(SELECT run_id FROM inbox_events WHERE id=?)")
        .run(Date.now(), event_ref);
      await app.start_agent({ TOOL_RUNTIME_PORT: proxy });
    }
    const run = () => app.db.prepare(`SELECT r.status,r.error_json FROM inbox_events e JOIN agent_runs r ON r.id=e.run_id WHERE e.id=?`).get(event_ref);
    await wait_for_for_tests(() => app.state("cancel-pair") === "processed" || run()?.status === "failed");
    const cancel_requests = app.requests.slice(requests_before_cancel).map(body => JSON.parse(body));
    const first_context = JSON.parse(cancel_requests[0].messages[0].content).context;
    assert.equal(first_context.history.length, 1);
    assert.partialDeepStrictEqual(first_context.history[0], { input_ref: prior.event_ref, reply: restart ? null : confirmation });
    if (restart) assert.ok(first_context.records.some((record: { content_json: string }) => record.content_json.includes(memory_text)));
    t.diagnostic(JSON.stringify({ calls: calls().map(call => [call.status, call.error_json]), run: run(),
      resumed_access: resumed_access.map(value => z.object({ allowed: z.boolean() }).parse(value).allowed) }));
    assert.deepEqual(calls().map(call => [call.status, call.error_json]), [["succeeded", null], ["succeeded", null]]);
    if (restart) {
      const access = z.object({ allowed: z.literal(true), receipts: z.array(z.object({ tool_name: z.string(),
        outcome: z.object({ kind: z.literal("accepted"), value: cancellation }) })) }).parse(resumed_access[0]);
      assert.deepEqual(access.receipts, [{ tool_name: "cancel_watch", outcome: { kind: "accepted",
        value: { watch_ref: watches[0]?.watch_ref, revision: (watches[0]?.revision ?? 0) + 1 } } }]);
      assert.ok(Number(calls()[1]?.claim_generation) > Number(calls()[0]?.claim_generation));
    }
    assert.equal(cancel_requests.length, 2);
    const final_request = cancel_requests[1];
    const final_context = JSON.parse(final_request.messages[0].content).context;
    assert.equal(final_context.history[0].reply, null);
    assert.ok(!JSON.stringify(final_context.records).includes(memory_text));
    assert.equal(final_request.messages.length, 3);
    assert.deepEqual(final_request.messages[2].content.map((result: { tool_use_id: string; content: string }) =>
      [result.tool_use_id, JSON.parse(result.content)]), calls().map((call, index) => [`cancel-${index}`, JSON.parse(String(call.result_json))]));
    assert.deepEqual(watches.map(({ watch_ref, revision }) => ({ ...watch.get(watch_ref), expected: revision + 1 })),
      watches.map(({ watch_ref, revision }) => ({ watch_ref, status: "cancelled", revision: revision + 1, expected: revision + 1 })));
    const models = app.db.prepare(`SELECT m.id,m.request_json FROM model_calls m JOIN checkpoints c ON c.id=m.input_checkpoint_id
      WHERE c.state_json->>'$.active_input_ref'=? ORDER BY c.sequence`).all(event_ref);
    const original = z.object({ id: z.uuid(), request_json: z.string() }).parse(models[0]);
    const final_model = z.object({ id: z.uuid() }).parse(models[1]);
    const current = (model_call_ref?: string) => is_model_session_context_current(app.db, session, event_ref, original.request_json,
      model_call_ref ? { model_call_ref, include_watch_cancellations: true } : undefined);
    assert.equal(current(original.id), true);
    assert.equal(current(final_model.id), false);
    assert.equal(current(), false);
    assert.deepEqual(list_input_watch_registrations(app.db, session, prior.event_ref,
      { input_ref: prior.event_ref, model_call_ref: original.id }), []);
    assert.equal((await app.result(session, "cancel-pair")).text, cancelled_text);
  });
}

test("Session retries a rejected Watch registration after the agent restarts and reclaims the mixed batch", async t => {
  const confirmation = "Observations A and B were requested.";
  const finish = "Observations A and B were cancelled. The request for C was saved.";
  const due_at_ms = Date.now() + 3_600_000;
  const register = (label: string, id = `register-${label}`) => tool("register_watch", { kind: "create", draft: {
    kind: "observation", purpose: `Fixed review ${label}`, condition: `Review ${label}`, trigger: { kind: "review", due_at_ms },
  } }, id);
  const watch_revision = z.object({ watch_ref: z.uuid(), revision: z.int() });
  let watches: z.infer<typeof watch_revision>[] = [];
  let mixed_requests = 0;
  const app = await setup_for_tests(t, (body, res) => {
    const { messages } = JSON.parse(body);
    const { inputs, context } = JSON.parse(messages[0].content);
    const active = inputs.find((input: { active: boolean }) => input.active);
    if (active.text === "register-pair") {
      answer(res, context.watch_registrations ? [text(confirmation)] : [register("A"), register("B")]);
      return;
    }
    assert.equal(active.text, "cancel-pair-register-c");
    if (++mixed_requests === 1) {
      assert.equal(context.history[0].reply, confirmation);
      answer(res, [...watches.map(({ watch_ref, revision }, index) => tool("cancel_watch", { kind: "observation", watch_ref,
        expected_revision: revision, reason: "User requested cancellation" }, `cancel-${index}`)), register("C")]);
    } else if (mixed_requests === 2) {
      assert.equal(context.history[0].reply, null);
      assert.deepEqual(context.watch_registration_failures, [{ tool_use_id: "register-C", reason: "item_not_applicable" }]);
      assert.deepEqual(messages[2].content.map((result: { tool_use_id: string }) => result.tool_use_id), ["cancel-0", "cancel-1"]);
      assert.doesNotMatch(body, /Fixed review C|"tool_use_id":"watch-list"/u);
      answer(res, [register("C", "retry-register-C")]);
    } else {
      assert.equal(mixed_requests, 3);
      assert.equal(context.watch_registrations.length, 1);
      answer(res, [text(finish)]);
    }
  });
  const session = await app.create("Mixed Watch batch recovery");
  await confirm_system_for_tests(app, session);
  let paused = false;
  const recovered: string[] = [];
  const proxy = await start_http_fixture_for_tests(t, async (body, { url: path = "" }, res) => {
    const response = await fetch(`http://127.0.0.1:${app.tools.TOOL_RUNTIME_PORT}${path}`, { method: "POST",
      headers: { authorization: `Bearer ${app.tools.TOOL_RUNTIME_TOKEN}`, "content-type": "application/json" }, body });
    const result = await response.text();
    if (!paused && path === "/v1/tools" && JSON.parse(result).outcome?.reason === "item_not_applicable") {
      assert.equal(JSON.parse(body).tool_name, "register_watch");
      paused = true;
      return;
    }
    if (paused && path === "/v1/session/access" && response.ok) recovered.push(result);
    res.writeHead(response.status, { "content-type": "application/json" });
    res.end(result);
  });
  const agent = await app.start_agent({ TOOL_RUNTIME_PORT: proxy });
  await app.send(session, "register-pair");
  await wait_for_for_tests(() => app.state("register-pair") === "processed");
  assert.equal((await app.result(session, "register-pair")).text, confirmation);
  const watch_rows = () => app.db.prepare(`SELECT id watch_ref,revision,status,intent_json->>'$.purpose' purpose
    FROM watches WHERE session_id=? ORDER BY rowid`).all(session);
  await wait_for_for_tests(() => watch_rows().filter(row => row.status === "active").length === 2);
  watches = z.array(watch_revision).length(2).parse(watch_rows());
  const mixed = await app.send(session, "cancel-pair-register-c");
  await wait_for_for_tests(() => paused);
  agent.child.kill("SIGKILL");
  assert.equal((await agent.finished).signal, "SIGKILL");
  const run = z.object({ id: z.uuid(), claim_generation: z.int() }).parse(app.db.prepare(`SELECT r.id,r.claim_generation
    FROM inbox_events e JOIN agent_runs r ON r.id=e.run_id WHERE e.id=?`).get(mixed.event_ref));
  app.db.prepare("UPDATE agent_runs SET lease_expires_at=? WHERE id=?").run(Date.now(), run.id);
  await app.start_agent({ TOOL_RUNTIME_PORT: proxy });
  await wait_for_for_tests(() => app.state("cancel-pair-register-c") === "processed");
  const access = JSON.parse(z.string().parse(recovered[0]));
  assert.equal(access.run_ref, run.id);
  assert.equal(access.claim_generation, run.claim_generation + 1);
  assert.equal(access.allowed, true);
  const receipts = z.array(z.object({ tool_name: z.string(), outcome: z.object({ kind: z.string(), reason: z.string().optional() }) }))
    .parse(access.receipts);
  assert.deepEqual(receipts, [{ tool_name: "cancel_watch", outcome: { kind: "accepted" } },
    { tool_name: "cancel_watch", outcome: { kind: "accepted" } },
    { tool_name: "register_watch", outcome: { kind: "rejected", reason: "item_not_applicable" } }]);
  assert.deepEqual(watch_rows().map(row => [row.purpose, row.status]).slice(0, 2),
    [["Fixed review A", "cancelled"], ["Fixed review B", "cancelled"]]);
  assert.deepEqual(watch_rows().map(row => row.purpose), ["Fixed review A", "Fixed review B", "Fixed review C"]);
  assert.equal((await app.result(session, "cancel-pair-register-c")).text, finish);
});

for (const [stop_reason, max_tokens] of [["tool_use"], ["max_tokens"], ["tool_use", 7351]] as const) {
  test(`General, Session and fixed Watch send the configured max_tokens shape (${stop_reason}, ${max_tokens})`, async t => {
    const tg = await create_telegram_fixture_for_tests(t, 781);
    const finish = tool("record_input_processing", { kind: "done", basis: "review complete",
      outcome: { kind: "no_reply", reason: "already_addressed", explanation: "fixed reminder already sent" } }, "finish-watch");
    const read = tool("list_watches", {}, "watch-read");
    const app = await setup_for_tests(t, (body, res) => {
      const { messages, tools } = JSON.parse(body);
      if (tools.length === 1 && tools[0].name === "record_input_processing") return answer(res, [finish], stop_reason);
      if (body.includes("ordinary-session") && messages.length === 1) return answer(res, [read]);
      answer(res, [text("ordinary reply")]);
    }, tg);
    record_topic_intent_for_tests(app.database, 1, "开始讨论", { kind: "create", args: { name: "fixed review" } });
    await wait_for_for_tests(() => tg.messages.size === 1);
    const session = z.uuid().parse(app.db.prepare("SELECT id FROM trading_sessions").get()?.id);
    const system_version_ref = await confirm_system_for_tests(app, session);
    const registered = await app.post(session, { kind: "register_watch", args: { kind: "create", draft: { kind: "observation",
      scope: { kind: "session", session_ref: session }, system_version_ref, purpose: "固定复查", condition: "复查前低",
      trigger: { kind: "review", due_at_ms: Date.now() + 500 } } } });
    assert.equal(registered.state, "registered");
    const reminder = app.db.prepare(`SELECT e.id input_ref,o.status,o.attempts,o.result_remote_message_id remote,
      json_extract(o.content_json,'$.text') text FROM inbox_events e JOIN outbox_messages o ON o.dedupe_key='follow:'||e.id
      WHERE e.kind='watch' AND e.source='core:follow'`);
    await wait_for_for_tests(() => reminder.get()?.status === "sent");
    const sent = z.object({ input_ref: z.uuid(), remote: z.string(), text: z.string() }).parse(reminder.get());
    assert.partialDeepStrictEqual(tg.messages.get(Number(sent.remote)), { text: sent.text, message_thread_id: topic_id });
    assert.equal(app.requests.length, 0);

    await app.start_agent({ TEST_MODEL_MAX: max_tokens?.toString() });
    const run = app.db.prepare("SELECT r.status FROM inbox_events e JOIN agent_runs r ON r.id=e.run_id WHERE e.id=?");
    const truncated = stop_reason === "max_tokens";
    await wait_for_for_tests(() => run.get(sent.input_ref)?.status === (truncated ? "failed" : "succeeded"));
    const watch_count = truncated ? 11 : 1;
    assert.equal(app.requests.length, watch_count);
    for (const body of app.requests) {
      const request = JSON.parse(body);
      const active = JSON.parse(request.messages[0].content).inputs.find((input: { active: boolean }) => input.active);
      assert.equal(active.kind, "watch");
      assert.equal(active.input_ref, sent.input_ref);
      assert.deepEqual(request.tools.map((entry: { name: string }) => entry.name), ["record_input_processing"]);
    }
    const calls = app.db.prepare(`SELECT tool_name,status FROM tool_calls WHERE input_id=? ORDER BY rowid`).all(sent.input_ref);
    assert.deepEqual(calls.map(row => ({ ...row })), truncated ? [] : [{ tool_name: "record_input_processing", status: "succeeded" }]);
    const models = () => app.db.prepare(`SELECT m.status,m.error_json FROM model_calls m
      JOIN checkpoints c ON c.id=m.input_checkpoint_id WHERE c.state_json->>'$.active_input_ref'=? ORDER BY c.sequence`)
      .all(sent.input_ref).map(row => ({ ...row }));
    const success = { status: "succeeded", error_json: null };
    assert.deepEqual(models(), truncated ? [...Array(10).fill(success), { status: "failed", error_json: '{"kind":"max_tokens"}' }] : [success]);
    if (truncated) assert_truncation_for_tests(app.db, sent.input_ref, "missing_results");
    else {
      const input = app.db.prepare("SELECT processing_json FROM inbox_events WHERE id=?").get(sent.input_ref);
      assert.equal(JSON.parse(String(input?.processing_json)).outcome.kind, "no_reply");
    }
    assert.partialDeepStrictEqual(reminder.get(), { status: "sent", attempts: 1, remote: sent.remote });
    assert.equal(tg.messages.size, 2);
    assert.equal(app.db.prepare(`SELECT count(*) n FROM outbox_messages WHERE dedupe_key LIKE ?`).get(`%:${sent.input_ref}`)?.n, 1);

    // Only the ordinary Session offers list_watches. Check the read and its paired receipt there.
    const ordinary = await app.send(session, "ordinary-session");
    await wait_for_for_tests(() => app.state("ordinary-session") === "processed");
    await app.send("", "ordinary-general");
    await wait_for_for_tests(() => app.state("ordinary-general") === "processed");
    assert.equal(models().length, watch_count);
    const sent_requests = app.requests.map(body => JSON.parse(body));
    assert.equal(sent_requests.length, watch_count + 3);
    const receipt = app.db.prepare(`SELECT result_json FROM tool_calls WHERE input_id=? AND tool_name='list_watches'
      AND status='succeeded'`).get(ordinary.event_ref);
    assert.deepEqual(sent_requests[watch_count + 1].messages.slice(1), [
      { role: "assistant", content: [read] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: read.id, content: z.string().parse(receipt?.result_json) }] },
    ]);
    assert.deepEqual(sent_requests.map(request => request.tools.some((entry: { name: string }) => entry.name === "get_account_facts")),
      [...Array(watch_count).fill(false), true, true, false]);
    assert.deepEqual(sent_requests.map(request => request.stream), [...Array(watch_count).fill(false), true, true, true]);
    for (const request of sent_requests) {
      assert.equal(Object.hasOwn(request, "max_tokens"), max_tokens !== undefined);
      assert.equal(request.max_tokens, max_tokens);
    }
    assert.deepEqual(get_dispatched_requests_for_tests(app.db).map(row => row.dispatched), sent_requests);
  });
}

test("Session model reply text keeps the 4096-character limit", () => {
  const parse = (length: number) => parse_session_reply(JSON.stringify({ model, role: "assistant", type: "message",
    id: "text-limit", usage, stop_reason: "end_turn", content: [text("观".repeat(length))] }));
  assert.equal(parse(4096).tools[0]?.tool_name, "record_input_processing");
  assert.throws(() => parse(4097), z.ZodError);
});

async function verify_telegram_reminder_reply_for_tests(t: TestContext, agent_start: "before_question" | "after_notice") {
  const tg = await create_telegram_fixture_for_tests(t, 781);
  const app = await setup_for_tests(t, (body, res) => answer(res, [text(body.includes("native-question") ? "native-answer" : "silent-watch")]), tg);
  const topic = (id: number, text: string) => telegram_message_for_tests(id, text, { thread: topic_id });
  record_topic_intent_for_tests(app.database, 1, "开始讨论", { kind: "create", args: { name: "native" } });
  await wait_for_for_tests(() => tg.messages.size === 1);
  const session = z.uuid().parse(app.db.prepare("SELECT id FROM trading_sessions").get()?.id);
  record_topic_intent_for_tests(app.database, 2, "另一个话题", { kind: "create", args: { name: "other topic" } }, topic_id + 1);
  run_transaction(app.db, "write", 1, undefined, () => start_session(app.db, "other chat", {
    channel: "telegram", chat_id: "-222", topic: { kind: "topic", topic_id: String(topic_id) },
  }, Date.now()));
  await wait_for_for_tests(() => tg.messages.size === 2);
  const system_version_ref = await confirm_system_for_tests(app, session);
  await app.post(session, { kind: "register_watch", args: { kind: "create", draft: { kind: "observation",
    scope: { kind: "session", session_ref: session }, system_version_ref, purpose: "复查", condition: "前低",
    trigger: { kind: "review", due_at_ms: Date.now() + 500 } } } });
  const delivered = app.db.prepare(`SELECT result_remote_message_id remote,json_extract(content_json,'$.text') text
    FROM outbox_messages WHERE dedupe_key LIKE 'follow:%' AND status='sent'`);
  await wait_for_for_tests(() => !!delivered.get());
  const reminder = z.object({ remote: z.string(), text: z.string() }).parse(delivered.get());
  const parent = { message_id: Number(reminder.remote), date: 1, chat: { id: chat_id }, is_topic_message: true,
    message_thread_id: topic_id, from: { id: 781, is_bot: true }, text: "untrusted-parent-text" };
  const question_id = 30;
  const reply = (id: number, change: object = {}, route = { thread: topic_id, chat: chat_id }) => {
    const update = telegram_message_for_tests(id, id === question_id ? "native-question" : "bad-reference", route);
    return { ...update, message: { ...update.message, reply_to_message: { ...parent, ...change },
      quote: { text: "untrusted-quote", position: 0 } } };
  };
  const external = topic(28, "bad-reference");
  const external_reply = { ...external, message: { ...external.message,
    external_reply: { message_id: parent.message_id, chat: { id: -222 } } } };
  const processed_watch = app.db.prepare(`SELECT 1 FROM inbox_events e JOIN outbox_messages m
    ON m.scope_id=e.scope_id AND m.dedupe_key='follow:'||e.id
    WHERE e.source='core:follow' AND e.kind='watch' AND e.semantic_status='processed' AND m.result_remote_message_id=?`);
  if (agent_start === "before_question") {
    await app.start_agent();
    await wait_for_for_tests(() => !!processed_watch.get(reminder.remote));
  }
  tg.updates.push(reply(20, { from: { id: 782, is_bot: true } }), reply(21, { message_thread_id: topic_id + 1 }),
    reply(22, { chat: { id: -222 } }), reply(23, { from: { id: 781, is_bot: false } }), reply(24, { message_id: 999 }),
    reply(25, { message_id: 701 }), reply(26, { message_thread_id: topic_id + 1 }, { thread: topic_id + 1, chat: chat_id }),
    reply(27, { chat: { id: -222 } }, { thread: topic_id, chat: -222 }), external_reply, reply(question_id));
  await wait_for_for_tests(() => tg.calls.some(c => c.args.offset === question_id + 1));
  const recorded = app.db.prepare(`SELECT id,source_event_id,payload_json,run_id FROM inbox_events WHERE source='telegram:781'
    AND CAST(source_event_id AS INTEGER)>=20`).all();
  assert.deepEqual(recorded.map(row => row.source_event_id), [String(question_id)]);
  assert.equal(JSON.parse(String(recorded[0]?.payload_json)).reply_to, reminder.remote);
  const event_ref = z.uuid().parse(recorded[0]?.id);
  const outbox = app.db.prepare(`SELECT status,created_at,finished_at,result_remote_message_id remote,
    json_extract(content_json,'$.text') text FROM outbox_messages WHERE dedupe_key=?`);
  const pending_key = `telegram:pending:${event_ref}`;
  if (agent_start === "after_notice") {
    assert.equal(recorded[0]?.run_id, null);
    const query = `/v1/results/${chat_id}:${question_id}?scope=session:${session}&telegram_user_id=${user_id}`;
    assert.equal((await app.api(query)).status, 404);
    await wait_for_for_tests(() => outbox.get(pending_key)?.status === "sent");
    const notice = z.object({ created_at: z.int(), finished_at: z.int(), remote: z.string(), text: z.string() })
      .parse(outbox.get(pending_key));
    const elapsed_ms = notice.finished_at - notice.created_at;
    assert.ok(elapsed_ms >= 2000);
    const message = tg.messages.get(Number(notice.remote));
    assert.partialDeepStrictEqual(message, { text: notice.text, message_thread_id: topic_id });
    assert.equal(String(message?.chat_id), String(chat_id));
    assert.equal(tg.messages.size, 4);
    assert.equal(app.requests.length, 0);
    t.diagnostic(`pending notice delivered after ${elapsed_ms} ms, before agent startup`);
    await app.start_agent();
  }
  await wait_for_for_tests(() => app.state(String(question_id)) === "processed");
  await wait_for_for_tests(() => outbox.get(`telegram:reply:${event_ref}`)?.status === "sent");
  await wait_for_for_tests(() => outbox.get(pending_key)?.finished_at != null);
  // The queued question can finish before the reminder's own model turn.
  if (agent_start === "after_notice") await wait_for_for_tests(() => !!processed_watch.get(reminder.remote));
  assert.equal(outbox.get(pending_key)?.status, agent_start === "before_question" ? "cancelled" : "sent");
  assert.equal(tg.messages.size, agent_start === "before_question" ? 4 : 5);
  const replies = [...tg.messages.values()].filter(message => message.text === "native-answer");
  assert.equal(replies.length, 1);
  assert.equal(replies[0]?.message_thread_id, topic_id);
  assert.equal(String(replies[0]?.chat_id), String(chat_id));
  assert.equal(app.requests.length, 2);
  const request = JSON.parse(String(app.requests.find(body => body.includes("native-question"))));
  const input = JSON.parse(request.messages[0].content).inputs.find((item: { active: boolean }) => item.active);
  assert.equal(input.reminder.text, reminder.text);
  assert.doesNotMatch(JSON.stringify(request), /untrusted-parent-text|untrusted-quote|bad-reference/);
  const args = [`--request-id=${chat_id}:${question_id}`, "--scope", `session:${session}`, "--telegram-user", String(user_id)];
  const cli = await app.cli(["result", ...args]);
  assert.equal(cli.status, 0, cli.stderr);
  assert.partialDeepStrictEqual(JSON.parse(cli.stdout), { state: "reply", text: "native-answer", delivery: { status: "sent" } });
  assert.equal((await app.cli(["receipt", ...args])).status, 0);
  assert.equal((await app.cli(["result", ...args.slice(0, -1), "43"])).status, 9);

  const next_bot = await create_telegram_fixture_for_tests(t, 782);
  app.core.child.kill("SIGTERM");
  assert.equal((await app.core.finished).status, 0);
  await app.start({ ...app.tools, ...next_bot.env_for_database(app.database) });
  next_bot.updates.push(reply(31, { from: { id: 782, is_bot: true } }));
  await wait_for_for_tests(() => next_bot.calls.some(call => call.args.offset === 32));
  assert.equal(app.state("31"), undefined);
  assert.equal(next_bot.calls.filter(call => call.method === "sendMessage").length, 0);
}

test("Telegram Session accepts only a delivered reminder from this bot and Topic and sends one reply with a warm agent", t =>
  verify_telegram_reminder_reply_for_tests(t, "before_question"));

test("Telegram Session accepts only a delivered reminder from this bot and Topic and sends one reply after a pending notice", t =>
  verify_telegram_reminder_reply_for_tests(t, "after_notice"));

test("Telegram Session reports model and delivery failures and rechecks a retry after revocation", async t => {
  const tg = await create_telegram_fixture_for_tests(t);
  const cases = [
    { name: "truncated", delivery: "sent", thread: topic_id },
    { name: "rejected", delivery: "dead_letter", thread: topic_id + 1 },
    { name: "lost", delivery: "response_lost", thread: topic_id + 2 },
    { name: "revoked", delivery: "queued", thread: topic_id + 3 },
  ];
  const app = await setup_for_tests(t, (body, res) => {
    const active = cases.find(item => body.includes(`request-${item.name}`));
    assert.ok(active);
    answer(res, [text(`answer-${active.name}`)], active.name === "truncated" ? "max_tokens" : "end_turn");
  }, tg);
  await app.start_agent();
  const result = app.db.prepare(`SELECT e.id,o.status,o.attempts,c.session_id FROM inbox_events e
    JOIN conversation_scopes c ON c.id=e.scope_id JOIN outbox_messages o ON o.scope_id=e.scope_id AND
      o.dedupe_key IN ('telegram:reply:'||e.id,'telegram:failed:'||e.id) WHERE e.source_event_id=?`);
  tg.hooks.set("sendMessage", ({ args }, res) => {
    switch (args.text) {
      case "answer-rejected":
        res.writeHead(400).end(JSON.stringify({ ok: false, error_code: 400 }));
        return true;
      case "answer-lost":
        tg.messages.set(990, args);
        res.destroy();
        return true;
      case "answer-revoked":
        res.writeHead(429).end(JSON.stringify({ ok: false, error_code: 429, parameters: { retry_after: 2 } }));
        return true;
      default:
        return false;
    }
  });
  tg.updates.push(...cases.map(({ name, thread }, index) => telegram_message_for_tests(10 + index, `request-${name}`,
    { thread, user: name === "revoked" ? 43 : user_id })));
  await wait_for_for_tests(() => cases.every((item, index) => {
    const row = result.get(String(10 + index));
    return row?.status === item.delivery && row.attempts === 1;
  }));
  const delivered = [...tg.messages.values()];
  assert.equal(delivered.length, 2);
  const failure = delivered.find(message => message.message_thread_id === topic_id);
  assert.ok(failure);
  assert.match(String(failure.text), /没处理完.*放弃.*重发/u);
  get_recovery_button_for_tests(failure, "withdraw_text", z.uuid().parse(result.get("10")?.id));
  assert.equal(delivered.find(message => message.message_thread_id === topic_id + 2)?.text, "answer-lost");
  assert.equal(app.db.prepare("SELECT count(*) n FROM outbox_messages WHERE dedupe_key LIKE 'telegram:pending:%' AND status='sent'")
    .get()?.n, 0);
  for (const [index, item] of cases.entries()) {
    const id = 10 + index;
    const session = z.uuid().parse(result.get(String(id))?.session_id);
    const user = item.name === "revoked" ? 43 : user_id;
    const response = await app.api(`/v1/results/${chat_id}:${id}?scope=session:${session}&telegram_user_id=${user}`);
    assert.equal(response.status, 200);
    const body: unknown = await response.json();
    if (item.name === "truncated") assert.partialDeepStrictEqual(body, { state: "failed", notice: failure?.text });
    else assert.partialDeepStrictEqual(body, { state: "reply", delivery: { status: item.delivery } });
  }
  app.core.child.kill("SIGTERM");
  assert.equal((await app.core.finished).status, 0);
  const calls_before_restart = tg.calls.length;
  await app.start({ ...app.tools, ...tg.env_for_database(app.database), TELEGRAM_ALLOWED_USER_IDS: String(user_id) });
  await wait_for_for_tests(() => result.get("13")?.status === "cancelled");
  assert.equal(result.get("12")?.status, "response_lost");
  assert.equal(result.get("12")?.attempts, 1);
  assert.equal(tg.calls.slice(calls_before_restart).filter(call => call.method === "sendMessage").length, 0);
  assert.equal(app.requests.length, cases.length + 10);
  for (const item of cases) {
    const attempts = app.requests.filter(body => body.includes(`request-${item.name}`));
    assert.equal(attempts.length, item.name === "truncated" ? 11 : 1);
  }
  assert_truncation_for_tests(app.db, z.uuid().parse(result.get("10")?.id), "length");
});

test("Telegram Topic reports only the failed input of a paused Session Run across restart", async t => {
  const tg = await create_telegram_fixture_for_tests(t);
  const input_batch = z.object({ inputs: z.array(z.object({ text: z.string(), active: z.boolean() })) });
  const request = z.object({ messages: z.tuple([z.object({ content: z.string() })]).rest(z.unknown()) });
  const batches: string[][] = [];
  const app = await setup_for_tests(t, (body, res) => {
    const { content } = request.parse(JSON.parse(body)).messages[0];
    const { inputs } = input_batch.parse(JSON.parse(content));
    batches.push(inputs.map(input => input.text));
    if (inputs.find(input => input.active)?.text === "first Topic text") {
      if (batches.length === 1) {
        res.writeHead(503, { "content-type": "application/json" });
        res.end('{"type":"error","error":{"type":"overloaded_error","message":"synthetic failure"}}');
        return;
      }
      return reject_request_for_tests(res);
    }
    answer(res, [text("follow-up reply")]);
  }, tg);
  const publish = (id: number, text: string) => tg.updates.push(telegram_message_for_tests(id, text, { thread: topic_id }));
  publish(2, "first Topic text");
  publish(3, "second Topic text");
  await wait_for_for_tests(() => app.state("2") === "pending" && app.state("3") === "pending");
  const session = z.uuid().parse(app.db.prepare("SELECT id FROM trading_sessions").get()?.id);
  const read_result = async (id: number) => {
    const res = await app.api(`/v1/results/${chat_id}:${id}?scope=session:${session}&telegram_user_id=${user_id}`);
    assert.equal(res.status, 200);
    return z.looseObject({ state: z.string(), event_ref: z.uuid() }).parse(await res.json());
  };
  assert.equal(app.db.prepare("SELECT seq FROM inbox_events WHERE source_event_id='2'").get()?.seq, 1);
  await app.start_agent();
  const paused = app.db.prepare(`SELECT r.status FROM agent_runs r JOIN inbox_events e ON e.run_id=r.id
    WHERE e.source_event_id='2' AND EXISTS (SELECT 1 FROM checkpoints f WHERE f.run_id=r.id
      AND json_extract(f.state_json,'$.kind')='session_input_failed')`);
  await wait_for_for_tests(() => paused.get()?.status === "queued", 8000);
  const failure = await read_result(2);
  assert.equal(failure.state, "failed");
  assert.match(String(failure.notice), /放弃.*重发/u);
  assert.equal((await read_result(3)).state, "pending");
  assert.deepEqual(batches, Array(2).fill(["first Topic text", "second Topic text"]));
  assert.equal(app.requests[1], app.requests[0]);
  assert.deepEqual(app.db.prepare(`SELECT state_json->>'$.layer' layer FROM checkpoints
    WHERE state_json->>'$.kind'='model_retry'`).all().map(row => row.layer), ["request"]);
  const notices = () => tg.calls.filter(call => call.method === "sendMessage"
    && /没处理完|回复中断|处理失败|回复失败/u.test(String(call.args.text)));
  const failed = app.db.prepare(`SELECT dedupe_key,result_remote_message_id remote FROM outbox_messages
    WHERE dedupe_key LIKE 'telegram:failed:%' AND status='sent'`);
  await wait_for_for_tests(() => !!failed.get());
  assert.deepEqual(failed.all().map(row => row.dedupe_key), [`telegram:failed:${failure.event_ref}`]);
  assert.deepEqual(notices().map(call => [call.args.text, call.args.message_thread_id]), [[failure.notice, topic_id]]);

  app.core.child.kill("SIGTERM");
  assert.equal((await app.core.finished).status, 0);
  await app.start({ ...app.tools, ...tg.env_for_database(app.database) });
  assert.equal((await read_result(3)).state, "pending");
  const sent = [...tg.messages].find(([, message]) => message.text === failure.notice);
  assert.ok(sent);
  const [remote, card] = sent;
  const data = get_recovery_button_for_tests(card, "withdraw_text", failure.event_ref);
  tg.updates.push(click_button_for_tests(4, remote, data, 43), click_button_for_tests(5, remote + 100, data));
  await wait_for_for_tests(() => tg.calls.some(call => call.args.offset === 6));
  const refusals = app.db.prepare(`SELECT processing_json->>'$.result.reason' reason FROM inbox_events
    WHERE source='telegram:781' AND source_event_id IN ('4','5') ORDER BY seq`).all();
  assert.deepEqual(refusals.map(row => row.reason), ["not_withdrawable", "invalid_display"]);
  assert.equal((await read_result(2)).state, "failed");
  assert.equal((await read_result(3)).state, "pending");
  tg.updates.push(click_button_for_tests(6, remote, data));
  const replies = () => tg.calls.filter(call => call.method === "sendMessage" && call.args.text === "follow-up reply");
  await wait_for_for_tests(() => replies().length > 0, 8000);
  assert.equal((await read_result(2)).state, "no_reply");
  assert.equal((await read_result(3)).state, "reply");
  assert.deepEqual(replies().map(call => call.args.message_thread_id), [topic_id]);
  assert.equal(notices().length, 1);
  assert.deepEqual(batches.slice(2), [["second Topic text"]]);
});

test("Telegram keeps saved evidence and only the sender can finish from the delivered failure card", async t => {
  const tg = await create_telegram_fixture_for_tests(t);
  const app = await setup_for_tests(t, (body, res) => {
    const request = JSON.parse(body);
    const active = JSON.parse(request.messages[0].content).inputs.find((input: { active: boolean }) => input.active);
    assert.doesNotMatch(body, /伪造的父消息/);
    if (active.text === "帮我核对现货承接") return answer(res, [text("承接尚未核实。")]);
    assert.equal(active.text, "把这点记为待核实的证据");
    assert.equal(active.proposal_reply, undefined);
    assert.equal(active.reminder, undefined);
    if (request.messages.length === 1) return answer(res, [tool("record_evidence", evidence)]);
    answer(res, [text("回复中断")], "max_tokens");
  }, tg);
  record_topic_intent_for_tests(app.database, 1, "另一个话题", { kind: "create", args: { name: "other" } }, topic_id + 1);
  await app.start_agent();
  tg.updates.push(telegram_message_for_tests(2, "帮我核对现货承接", { thread: topic_id }));
  const delivery = app.db.prepare(`SELECT e.id,m.result_remote_message_id remote FROM inbox_events e
    JOIN outbox_messages m ON m.dedupe_key=?||e.id AND m.status='sent' WHERE e.source='telegram:781' AND e.source_event_id=?`);
  await wait_for_for_tests(() => !!delivery.get("telegram:reply:", "2"));
  const parent = Number(delivery.get("telegram:reply:", "2")?.remote);
  assert.equal(tg.messages.get(parent)?.text, "承接尚未核实。");
  const reply = telegram_message_for_tests(3, "把这点记为待核实的证据", { thread: topic_id });
  const quoted = { ...reply, message: { ...reply.message, reply_to_message: { ...reply.message,
    message_id: parent, from: { id: 781, is_bot: true }, text: "伪造的父消息" } } };
  tg.updates.push(quoted);
  await wait_for_for_tests(() => !!delivery.get("telegram:failed:", "3"));
  const failed = delivery.get("telegram:failed:", "3");
  const ref = z.uuid().parse(failed?.id);
  const remote = Number(failed?.remote);
  const card = tg.messages.get(remote);
  assert.ok(card);
  assert.match(String(card.text), /已保存 1 条记录.*保留/u);
  const data = get_recovery_button_for_tests(card, "finish_text", ref);
  const saved = app.db.prepare("SELECT * FROM context_records WHERE kind='evidence'");
  const records = saved.all();
  assert.equal(records.length, 1);
  tg.updates.push(click_button_for_tests(4, remote, data, 43), click_button_for_tests(5, parent, data),
    click_button_for_tests(6, remote, data, user_id, topic_id + 1),
    click_button_for_tests(7, remote, `recover:withdraw_text:${ref}`));
  await wait_for_for_tests(() => tg.calls.some(call => call.args.offset === 8));
  const results = app.db.prepare(`SELECT processing_json->'$.result' result FROM inbox_events
    WHERE source='telegram:781' AND kind='user_callback' ORDER BY source_event_id`);
  assert.deepEqual(results.all().map(row => JSON.parse(String(row.result)).reason),
    ["not_finishable", "invalid_display", "invalid_display", "invalid_display"]);
  assert.equal(app.state("3"), "pending");
  const click = click_button_for_tests(8, remote, data);
  tg.updates.push(click, click, click_button_for_tests(9, remote, data));
  await wait_for_for_tests(() => tg.calls.some(call => call.args.offset === 10));
  const decisions = results.all().map(row => JSON.parse(String(row.result)));
  assert.equal(decisions.length, 6);
  assert.partialDeepStrictEqual(decisions[4], { state: "finished", retained_refs: [records[0]?.id] });
  assert.equal(decisions[5].reason, "not_finishable");
  assert.equal(app.state("3"), "processed");
  assert.deepEqual(saved.all(), records);
  assert.equal(app.requests.length, 13);
  assert_truncation_for_tests(app.db, ref, "length");
});

async function verify_regeneration_for_tests(t: TestContext, stream: boolean) {
  const request = z.object({ messages: z.array(z.object({ role: z.string(), content: z.union([
    z.string(), z.array(z.looseObject({ type: z.string(), id: z.string().optional(), tool_use_id: z.string().optional() })),
  ]) })) });
  const snapshot = z.object({ basis: z.object({ evidence_ref: z.uuid().nullable() }),
    context: z.object({ records: z.array(z.object({ record_ref: z.uuid(), content_json: z.string() })) }) });
  const signed = { type: "thinking", thinking: "checking the original input", signature: " +abc==\n" };
  const redacted = { type: "redacted_thinking", data: " +xyz==\n" };
  const explicit = [signed, redacted, tool("record_evidence", evidence, "save-evidence"),
    tool("build_session_context", { source: { record_ref: randomUUID(), revision: 1 } }, "missing-source"),
    tool("record_input_processing", { kind: "done", basis: "Reviewed the original input",
      outcome: { kind: "reply", reply: { content: "已复核原始输入。" } } }, "final_reply")];
  const stale_reply = "没有更新的材料。";
  const stale_signature = "stale-draft-signature";
  const new_claim = "补充材料称买盘回升";
  const current_reply = "补充材料称买盘回升，目前尚未核实。";
  const protocol_errors: string[][] = [];
  let pending_stale: ServerResponse | undefined;
  let pending_regeneration: ServerResponse | undefined;
  const app = await setup_for_tests(t, (body, res) => {
    const { messages } = request.parse(JSON.parse(body));
    const unpaired = messages.flatMap(({ role, content }, index) => {
      if (role !== "user" || typeof content === "string") return [];
      const prior = messages[index - 1];
      const calls = prior?.role === "assistant" && Array.isArray(prior.content) ? prior.content : [];
      return content.filter(result => result.type === "tool_result"
        && !calls.some(call => call.type === "tool_use" && call.id === result.tool_use_id))
        .map(result => String(result.tool_use_id));
    });
    if (unpaired.length) {
      protocol_errors.push(unpaired);
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error",
        message: `tool_result has no preceding tool_use: ${unpaired.join(", ")}` } }));
      return;
    }
    if (app.requests.length === 1) return answer(res, explicit);
    if (app.requests.length === 2) { pending_stale = res; return; }
    if (app.requests.length === 3) { pending_regeneration = res; return; }
    answer(res, [text(current_reply)]);
  }, undefined, stream ? undefined : { env: { HRAFN_SESSION_MESSAGES_STREAM: "false" } });
  const session = await app.create("Current evidence");
  const input = "review-current-evidence";
  const { event_ref, scope_ref } = await app.send(session, input);
  const agent = await app.start_agent();
  await wait_for_for_tests(() => !!pending_stale);
  const saved_requests = () => get_dispatched_requests_for_tests(app.db);
  const read_snapshot = (body: string) => snapshot.parse(JSON.parse(z.string().parse(request.parse(JSON.parse(body)).messages[0]?.content)));
  const previous = read_snapshot(z.string().parse(app.requests[1]));
  const prior_evidence = z.uuid().parse(previous.basis.evidence_ref);
  const saved = await app.post(session, { kind: "record_evidence", args: { ...evidence, content: { ...evidence.content, claim: new_claim } } });
  assert.equal(saved.state, "recorded");
  assert.ok(pending_stale);
  answer(pending_stale, [{ ...signed, signature: stale_signature }, text(stale_reply)], "end_turn");

  await wait_for_for_tests(() => app.requests.length >= 3);
  const stored = saved_requests();
  assert.deepEqual(stored.map(row => row.dispatched), app.requests.map(body => JSON.parse(body)));
  assert.deepEqual(stored.map(row => row.dispatched.stream), [stream, stream, stream]);
  assert.ok(String(stored[1]?.response_json).includes(stale_signature));
  const receipts = () => app.db.prepare(`SELECT t.id,t.tool_name,t.status,t.result_json,t.error_json
    FROM tool_calls t JOIN agent_steps s ON s.id=t.step_id WHERE t.input_id=? ORDER BY s.step_index,t.rowid`).all(event_ref);
  const original = receipts();
  assert.deepEqual(original.map(row => [row.tool_name, row.status]), [
    ["record_evidence", "succeeded"], ["build_session_context", "failed"],
    ["record_input_processing", "failed"], ["record_input_processing", "failed"],
  ]);
  assert.deepEqual(JSON.parse(z.string().parse(original[2]?.error_json)), { kind: "rejected", reason: "invalid_reference" });
  assert.deepEqual(JSON.parse(z.string().parse(original[3]?.error_json)), { kind: "rejected", reason: "item_not_applicable" });
  if (protocol_errors.length) await wait_for_for_tests(() => !!app.db.prepare("SELECT 1 FROM agent_runs WHERE status='failed'").get());
  assert.deepEqual(protocol_errors, [], "local upstream rejected unpaired tool results");
  assert.equal((await app.result(session, input)).state, "pending");
  const replies = () => app.db.prepare(`SELECT json_extract(content_json,'$.text') text FROM outbox_messages
    WHERE scope_id=? AND dedupe_key=?`).all(scope_ref, `http:reply:${event_ref}`).map(row => row.text);
  assert.deepEqual(replies(), []);

  const regenerated = z.string().parse(app.requests[2]);
  const current = read_snapshot(regenerated);
  assert.notEqual(current.basis.evidence_ref, prior_evidence);
  assert.equal(current.basis.evidence_ref, saved.record_ref);
  assert.equal(current.context.records.find(record => record.record_ref === saved.record_ref)?.content_json.includes(new_claim), true);
  assert.ok(!regenerated.includes(stale_reply) && !regenerated.includes(stale_signature));
  assert.deepEqual(request.parse(JSON.parse(regenerated)).messages.slice(1), [
    { role: "assistant", content: explicit },
    { role: "user", content: [
      { type: "tool_result", tool_use_id: "save-evidence", content: original[0]?.result_json },
      { type: "tool_result", tool_use_id: "missing-source", content: original[1]?.error_json, is_error: true },
      { type: "tool_result", tool_use_id: "final_reply", content: original[2]?.error_json, is_error: true },
    ] },
  ]);

  assert.ok(pending_regeneration);
  if (stream) {
    // A streamed dispatch needs explicit retry authorization before another agent can send it.
    pending_regeneration.writeHead(503, { "retry-after": "2" }).end("{}");
    await wait_for_for_tests(() => !!app.db.prepare(`SELECT 1 FROM checkpoints WHERE state_json->>'$.kind'='model_retry'
      AND state_json->>'$.layer'='request' AND state_json->>'$.model_call_ref'=(SELECT id FROM model_calls ORDER BY rowid DESC LIMIT 1)`).get());
  }
  agent.child.kill("SIGTERM");
  assert.equal((await agent.finished).status, 0);
  assert.equal(app.requests.length, 3);
  await app.start_agent();
  await wait_for_for_tests(() => app.state(input) === "processed", 12000);
  assert.deepEqual(app.requests.slice(2), [regenerated, regenerated]);
  const resumed = saved_requests();
  assert.deepEqual(resumed.map(row => row.request_json), stored.map(row => row.request_json));
  assert.deepEqual(resumed.map(row => row.dispatched), stored.map(row => row.dispatched));
  assert.deepEqual(receipts().slice(0, original.length), original);
  assert.equal((await app.result(session, input)).text, current_reply);
  assert.deepEqual(replies(), [current_reply]);
}

for (const stream of [true, false]) {
  test(`Session regenerates a rejected text reply with current evidence and paired tool results (stream=${stream})`,
    t => verify_regeneration_for_tests(t, stream));
}

for (const truncated of [true, false]) {
  test(`Session ${truncated ? "truncation runs no tools" : "keeps evidence after a failed continuation"} and accepts later text`, async t => {
    const signed = { type: "thinking", thinking: "", signature: " +abc==\n" };
    const app = await setup_for_tests(t, (body, res) => {
      if (body.includes("later-user")) return answer(res, [text("new reply")]);
      if (body.includes('"tool_result"')) return answer(res, [], "end_turn");
      answer(res, [signed, tool("record_evidence", evidence, "first"), tool("record_evidence", evidence, "again")],
        truncated ? "max_tokens" : "tool_use");
    });
    const session = await app.create("Repair");
    const draft = await app.post(session, { kind: "account_bind", account_ref: "demo-empty" });
    const approve = z.looseObject({}).parse(draft.approve);
    const { event_ref: input_ref } = await app.send(session, "reported");
    const refusal = await app.post(session, approve, "blocked");
    const finish = { kind: "finish_text", input_ref };
    assert.equal((await app.post(session, finish, "premature")).reason, "not_finishable");
    await app.start_agent();
    await wait_for_for_tests(() => !!app.db.prepare("SELECT 1 FROM agent_runs WHERE status='failed'").get(), 7000);
    assert.equal(app.requests.length, truncated ? 11 : 4);
    if (truncated) assert_truncation_for_tests(app.db, input_ref, "missing_results");
    else assert_empty_continuation_for_tests(app);
    assert.equal(app.db.prepare("SELECT count(*) n FROM tool_calls").get()?.n, truncated ? 0 : 2);
    assert.equal(app.db.prepare("SELECT count(*) n FROM context_records WHERE kind='evidence'").get()?.n, truncated ? 0 : 1);
    const failure = await app.result(session, "reported");
    assert.equal(failure.state, "failed");
    await app.send(session, "later-user");
    await wait_for_for_tests(() => app.state("later-user") === "processed");
    assert.equal((await app.result(session, "later-user")).text, "new reply");
    assert.equal((await app.post(session, approve)).reason, "pending_text");
    const withdrawn = await app.post(session, { kind: "withdraw_text", input_ref });
    if (truncated) {
      assert.equal(withdrawn.state, "withdrawn");
    } else {
      const record = app.db.prepare(`SELECT id,json_extract(content_json,'$.original') original,
        json_extract(content_json,'$.input_ref') origin FROM context_records WHERE kind='evidence'`).get();
      assert.equal(record?.origin, input_ref);
      assert.equal(record?.original, "reported");
      const continuation = z.object({ messages: z.array(z.object({ content: z.unknown() })) }).parse(JSON.parse(String(app.requests[1])));
      assert.deepEqual(z.array(z.unknown()).parse(continuation.messages[1]?.content)[0], signed);
      const results = z.array(z.object({ tool_use_id: z.string(), content: z.string() })).parse(continuation.messages[2]?.content);
      assert.deepEqual(results.map(r => r.tool_use_id), ["first", "again"]);
      for (const call of results) assert.equal(JSON.parse(call.content).record_ref, record?.id);
      assert.equal(withdrawn.reason, "not_withdrawable");
      assert.equal(app.state("reported"), "pending");
      assert.match(String(failure.notice), /已保存 1 条记录/);
      assert.ok(String(failure.notice).endsWith(`POST /v1/sessions/<session_ref>\n${JSON.stringify({ kind: "finish_text", input_ref })}`));
      assert.equal((await app.post(session, finish, "premature")).reason, "not_finishable");
      assert.equal((await app.post(await app.create("Other"), finish)).reason, "not_finishable");
      assert.equal(app.state("reported"), "pending");
      const saved = await app.post(session, finish, "finish");
      assert.equal(saved.state, "finished");
      assert.deepEqual(saved.retained_refs, [record?.id]);
      assert.equal(saved.finished_input_ref, input_ref);
      assert.deepEqual(await app.post(session, finish, "finish"), saved);
      assert.equal((await app.post(session, finish)).state, "refused");
      assert.equal(app.db.prepare("SELECT count(*) n FROM context_records WHERE kind='evidence'").get()?.n, 1);
    }
    assert.equal((await app.result(session, "reported")).state, "no_reply");
    assert.deepEqual(await app.post(session, approve, "blocked"), refusal);
    assert.equal(app.db.prepare("SELECT count(*) n FROM account_bindings").get()?.n, 0);
    assert.equal((await app.post(session, approve, "fresh")).state, "active");
  });
}

import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { z } from "zod";
import { parse_role_config } from "../../src/bootstrap/config.js";
import { start_core } from "../../src/bootstrap/core.js";
import { session_tools } from "../../src/contracts/conversation.js";
import { candle_interval_ms } from "../../src/contracts/market.js";
import { market_watch_reply, market_watch_source } from "../../src/contracts/watch.js";
import { create_core_fixture_for_tests, reserve_port_for_tests, run_entry_for_tests, wait_for_for_tests } from "./core-fixture.js";
import { create_telegram_fixture_for_tests, telegram_message_for_tests, topic_id, user_id } from "./telegram-fixture.js";
import { silence, start_model_for_tests, tool } from "./watch-model-fixture.js";

const hour = 3_600_000;
const day = hour * 24;
const candle_request = z.strictObject({ type: z.literal("candleSnapshot"), req: z.strictObject({
  coin: z.literal("BTC"), interval: z.enum(["15m", "1h", "4h", "1d"]), startTime: z.int(), endTime: z.int(),
}) });

async function create_topic_watch_fixture_for_tests(t: TestContext, setting: "hyperliquid" | "hyperliquid-testnet" | undefined) {
  const close = Date.UTC(2026, 4, 1);
  t.mock.timers.enable({ apis: ["Date"], now: close - 20_000 });
  const tg = await create_telegram_fixture_for_tests(t);
  const env = await create_core_fixture_for_tests(t);
  const llm = await start_model_for_tests(t);
  const tools = { TOOL_RUNTIME_PORT: String(await reserve_port_for_tests()), TOOL_RUNTIME_TOKEN: randomUUID() };
  const config = parse_role_config("core", { ...tools, ...tg.env_for_database(env.db), HRAFN_DB_PATH: env.db,
    API_PORT: String(env.port), API_AUTH_TOKEN: env.token, ...(setting && { HRAFN_MARKET: setting }) });
  assert.equal(config.kind, "ok");
  assert.equal(config.value.kind, "core");
  const core_config = config.value;
  const requested: z.infer<typeof candle_request>["req"][] = [];
  const fetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.protocol === "http:" && url.hostname === "127.0.0.1") return fetch(input, init);
    assert.equal(url.href, "https://api.hyperliquid.xyz/info");
    assert.equal(init?.method, "POST");
    assert.equal(init.credentials, "omit");
    assert.deepEqual(init.headers, { "content-type": "application/json" });
    const { req } = candle_request.parse(JSON.parse(z.string().parse(init.body)));
    requested.push(req);
    const duration = candle_interval_ms[req.interval];
    const bar = { s: req.coin, i: req.interval, t: req.endTime + 1 - duration, T: req.endTime,
      o: "100.0000000000000000001", h: "102", l: "99", c: "101.0000000000000000001", v: "2.3" };
    const previous = { ...bar, t: bar.t - duration, T: bar.T - duration };
    const forming = { ...bar, t: bar.t + duration, T: bar.T + duration, c: "102" };
    return Response.json(req.interval === "15m" ? [previous, bar, previous, forming] : [bar]);
  });
  let core: Promise<void> | undefined;
  let agent: ReturnType<typeof run_entry_for_tests> | undefined;
  async function stop_roles() {
    agent?.child.kill("SIGTERM");
    process.emit("disconnect");
    await agent?.finished;
    await core;
    agent = core = undefined;
  }
  t.after(stop_roles);
  function start_core_for_tests(config = core_config) {
    core = start_core(config);
    void core.catch(() => {});
  }
  function start_agent_for_tests() {
    agent = run_entry_for_tests("src/bootstrap/main.ts", ["--roles=agent"], { ...tools, ...llm.env, HRAFN_DB_PATH: env.db });
  }
  start_core_for_tests();
  const message = (id: number, text: string, user = user_id) =>
    tg.updates.push(telegram_message_for_tests(id, text, { thread: topic_id, user }));
  message(1, "/session 观察趋势");
  await wait_for_for_tests(() => tg.messages.size === 1, 7000);
  const db = new DatabaseSync(env.db, { readOnly: true, timeout: 1000 });
  t.after(() => db.close());
  const session = z.uuid().parse(db.prepare("SELECT id FROM trading_sessions").get()?.id);
  async function post(body: object) {
    const res = await env.api(`/v1/sessions/${session}`, { method: "POST", id: randomUUID(), body });
    assert.equal(res.status, 200);
    return z.looseObject({}).parse(await res.json());
  }
  const system = await post({ kind: "system_version", content: { trading_logic: "观察支持位", entry_exit_conditions: "核对趋势",
    position_management: "分批讨论" } });
  assert.equal((await post(z.looseObject({}).parse(system.approve))).state, "confirmed");
  return { close, db, env, llm, message, post, requested, session, start_agent_for_tests, start_core_for_tests, stop_roles, tg, tools };
}

async function run_watch_dialogue_for_tests(t: TestContext, setting: "hyperliquid" | "hyperliquid-testnet" | undefined) {
  const enabled = setting === "hyperliquid";
  const { close, db, env, llm, message, post, requested, session, start_agent_for_tests, start_core_for_tests, stop_roles, tg, tools } =
    await create_topic_watch_fixture_for_tests(t, setting);
  message(2, "跟踪 BTC 收盘对行情判断的影响");
  start_agent_for_tests();
  const first = await llm.next(0);
  assert.ok(first.body.tools.some(({ name }) => name === "register_watch"));
  first.send(["1h", "4h", "1d", "1h"].map((interval, index) => tool(`register-${index}`, "register_watch", { kind: "create",
    draft: { kind: "observation", purpose: `复查趋势 ${index}`, condition: "是否收回支撑位", trigger: { kind: "candle_close",
      instrument: "BTC", interval } } })).concat(silence));
  const count = (sql: string) => db.prepare(sql).get()?.n;
  const status = enabled ? "active" : "interrupted";
  await wait_for_for_tests(() => db.prepare("SELECT count(*) n FROM watches WHERE status=?").get(status)?.n === 4);
  assert.equal(count(`SELECT count(*) n FROM inbox_events WHERE source='${market_watch_source}'`), 0);
  const messages = () => db.prepare("SELECT id,source_event_id,principal_json,kind,payload_json,processing_json FROM inbox_events WHERE source=? ORDER BY seq")
    .all(market_watch_source);
  t.mock.timers.setTime(close + 11_000);
  if (!enabled) {
    await wait_for_for_tests(() => count("SELECT count(*) n FROM inbox_events WHERE semantic_status='pending'") === 0);
    assert.equal(count("SELECT count(*) n FROM watches WHERE capability_status='unavailable'"), 4);
    assert.equal(messages().length, 0);
    assert.equal(requested.length, 0);
    return;
  }
  const merged = await llm.next(1);
  assert.deepEqual(merged.body.tools.map(({ name }) => name), ["build_session_context", "get_proposal_view", "record_input_processing"]);
  assert.equal(messages().length, 1);
  const [event] = messages();
  assert.ok(event);
  assert.equal(event.source_event_id, `${session}:${close}`);
  assert.equal(event.kind, "watch");
  assert.equal(event.principal_json, null);
  assert.equal(count(`SELECT count(*) n FROM outbox_messages WHERE dedupe_key LIKE '${market_watch_reply}%' OR dedupe_key LIKE 'follow:%'`), 0);
  const { inputs } = JSON.parse(z.string().parse(merged.body.messages[0]?.content));
  assert.equal(inputs.length, 1);
  assert.equal(inputs[0].kind, "watch");
  assert.equal(inputs[0].active, true);
  assert.equal(inputs[0].event.target, undefined);
  assert.equal(inputs[0].event.checks.length, 4);
  for (const { sample } of inputs[0].event.checks) {
    assert.equal(sample.network, "MAINNET");
    assert.equal(sample.source_time_ms, close);
    assert.equal(sample.observed_at_ms, close + 11_000);
    assert.equal(sample.candles[0].close, "101.0000000000000000001");
  }
  assert.deepEqual(requested.map(q => q.interval).sort(), ["1d", "1h", "4h"]);
  for (const query of requested) {
    assert.equal(query.startTime, close - 3 * candle_interval_ms[query.interval]);
    assert.equal(query.endTime, close - 1);
  }
  merged.send([silence]);
  await wait_for_for_tests(() => messages()[0]?.processing_json !== null);
  assert.equal(JSON.parse(z.string().parse(messages()[0]?.processing_json)).outcome.kind, "no_reply");
  assert.equal(count(`SELECT count(*) n FROM outbox_messages WHERE dedupe_key LIKE '${market_watch_reply}%' OR dedupe_key LIKE 'follow:%'`), 0);
  const pending = await post({ kind: "account_bind", account_ref: "demo-empty" });
  assert.equal(pending.state, "presented");
  const proposal_ref = z.uuid().parse(db.prepare("SELECT proposal_id FROM proposal_items WHERE session_id=? AND kind='account_bind'")
    .get(session)?.proposal_id);
  const original = "先核对合成绑定提案的原始请求";
  const question = "合成追问：要修改这条绑定提案吗？";
  message(3, original, user_id + 1);
  const clarification = await llm.next(2);
  clarification.send([tool("clarify", "record_input_processing", { kind: "blocking_clarification",
    targets: [{ kind: "proposal", proposal_ref }], question: { content: question } })]);
  const get_clarification = db.prepare(`SELECT id,principal_json,semantic_status,clarification_json FROM inbox_events
    WHERE source='telegram:781' AND source_event_id='3' AND kind='user_message'`);
  await wait_for_for_tests(() => get_clarification.get()?.semantic_status === "needs_clarification");
  const opened = get_clarification.get();
  assert.equal(JSON.parse(z.string().parse(opened?.principal_json)).id, String(user_id + 1));
  assert.equal(JSON.parse(z.string().parse(opened?.clarification_json)).question.content, question);

  const restarted = parse_role_config("core", { ...tools, ...tg.env_for_database(env.db), HRAFN_DB_PATH: env.db, HRAFN_MARKET: "hyperliquid",
    API_PORT: String(env.port), API_AUTH_TOKEN: env.token, TELEGRAM_ALLOWED_USER_IDS: String(user_id) });
  assert.equal(restarted.kind, "ok");
  assert.equal(restarted.value.kind, "core");
  // The clarification is visible before Agent finishes its Run and releases the lease.
  await wait_for_for_tests(() => db.prepare(`SELECT r.status FROM inbox_events e JOIN agent_runs r ON r.id=e.run_id
    WHERE e.source='telegram:781' AND e.source_event_id='3'`).get()?.status === "succeeded");
  await stop_roles();
  const polls = () => tg.calls.filter(call => call.method === "getUpdates").length;
  const before_restart = polls();
  start_core_for_tests(restarted.value);
  start_agent_for_tests();
  await wait_for_for_tests(() => polls() > before_restart);
  t.mock.timers.setTime(close + hour + 11_000);
  const second = await llm.next(3);
  assert.deepEqual(requested.slice(3), [{ coin: "BTC", interval: "1h", startTime: close - 2 * hour, endTime: close + hour - 1 }]);
  assert.equal(messages()[1]?.principal_json, null);
  assert.deepEqual(get_clarification.get(), opened);
  const snapshot = z.string().parse(second.body.messages[0]?.content);
  assert.deepEqual(JSON.parse(snapshot).context.clarifications, []);
  assert.ok(!snapshot.includes(original) && !snapshot.includes(question));
  const observed_close_ms = JSON.parse(snapshot).inputs[0].event.checks[0].sample.candles[0].close_time_ms;
  assert.equal(observed_close_ms, Date.UTC(2026, 4, 1, 1));
  second.send([tool("read-context", "build_session_context", {}), tool("read-context-again", "build_session_context", {})]);
  const continued = await llm.next(4);
  const result = z.array(z.object({ type: z.literal("tool_result"), tool_use_id: z.string(), content: z.string() }))
    .parse(continued.body.messages[2]?.content);
  assert.deepEqual(result.map(row => row.tool_use_id), ["read-context", "read-context-again"]);
  for (const { content } of result) {
    const { context_json } = z.object({ context_json: z.string() }).parse(JSON.parse(content));
    assert.deepEqual(JSON.parse(context_json).clarifications, []);
    assert.ok(!context_json.includes(original) && !context_json.includes(question));
  }
  // Resume the real delivery clock used by the database worker for Outbox scheduling.
  t.mock.timers.reset();
  const previous_day = new Date(observed_close_ms - day).toISOString();
  const notification = `BTC 一小时收盘 ${previous_day} 已回到观察价位。合成历史对比 2026-04-29 与 2026-04-30。`;
  continued.send([{ type: "text", text: notification }], "end_turn");
  const deliveries = () => [...tg.messages.values()].filter(message => typeof message.text === "string" && message.text.endsWith(notification));
  await wait_for_for_tests(() => deliveries().length > 0).catch(error => {
    const reply = db.prepare("SELECT status,attempts,delivery_result_json FROM outbox_messages WHERE dedupe_key LIKE 'watch-reply:%'").get();
    throw new Error(JSON.stringify(reply), { cause: error });
  });
  assert.deepEqual(messages().map(row => row.source_event_id), [`${session}:${close}`, `${session}:${close + hour}`]);
  const [delivered] = deliveries();
  assert.equal(deliveries().length, 1);
  assert.ok(delivered);
  t.diagnostic(JSON.stringify({ observed_close_ms, model_text: notification, delivered_text: delivered.text }));
  assert.equal(delivered.text, `Core 已验收盘（UTC）2026-05-01T01:00:00.000Z · BTC 1h\n\n模型分析\n${notification}`);
  assert.equal(delivered.message_thread_id, topic_id);
  assert.equal(delivered.reply_markup, undefined);
  await wait_for_for_tests(() => count(`SELECT count(*) n FROM outbox_messages WHERE dedupe_key LIKE '${market_watch_reply}%' AND status='sent'`) === 1);
  for (const query of ["", "?limit=100"]) {
    const response = await env.api(`/v1/sessions/${session}${query}`);
    assert.equal(response.status, 200);
    assert.deepEqual(z.object({ follow_up: z.array(z.unknown()) }).parse(await response.json()).follow_up, []);
  }
  assert.equal(count("SELECT count(*) n FROM order_attempts"), 0);
  assert.equal(count("SELECT count(*) n FROM jobs WHERE kind='submit_order'"), 0);
}

async function create_http_watch_fixture_for_tests(t: TestContext, account_ref?: string) {
  const close = Math.floor(Date.now() / day) * day - day;
  t.mock.timers.enable({ apis: ["Date"], now: close - 20_000 });
  const f = await create_core_fixture_for_tests(t);
  const llm = await start_model_for_tests(t);
  const tools = { TOOL_RUNTIME_PORT: String(await reserve_port_for_tests()), TOOL_RUNTIME_TOKEN: randomUUID() };
  const config = parse_role_config("core", { ...tools, HRAFN_DB_PATH: f.db, HRAFN_CONFIG_DIR: f.db + ".config",
    HRAFN_MARKET: "hyperliquid",
    ...(account_ref && { HRAFN_HL_READ_REF: account_ref, HYPERLIQUID_ACCOUNT_ADDRESS: `0x${"ab".repeat(20)}` }),
    API_PORT: String(f.port), API_AUTH_TOKEN: f.token });
  assert.equal(config.kind, "ok");
  assert.equal(config.value.kind, "core");
  const fetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.protocol === "http:" && url.hostname === "127.0.0.1") return fetch(input, init);
    assert.equal(url.href, "https://api.hyperliquid.xyz/info");
    const { req } = candle_request.parse(JSON.parse(z.string().parse(init?.body)));
    return Response.json([{ s: req.coin, i: req.interval, t: req.endTime + 1 - candle_interval_ms[req.interval], T: req.endTime,
      o: "100", h: "102", l: "99", c: "101", v: "2.3" }]);
  });
  const core = start_core(config.value);
  void core.catch(() => {});
  t.after(async () => { process.emit("disconnect"); await core; });
  const started = performance.now();
  while (!(await f.api("/v1/health").catch(() => null))?.ok) {
    assert.ok(performance.now() - started < 7000, "core did not open the API");
    await new Promise<void>(resolve => setTimeout(resolve, 20));
  }
  async function post_for_tests(path: string, body: object) {
    const res = await f.api(path, { method: "POST", id: randomUUID(), body });
    const result = z.looseObject({}).parse(await res.json());
    assert.equal(res.status, 200, JSON.stringify(result));
    return result;
  }
  const db = new DatabaseSync(f.db, { timeout: 1000 });
  t.after(() => db.close());
  function start_agent_for_tests() {
    const agent = run_entry_for_tests("src/bootstrap/main.ts", ["--roles=agent"], { ...tools, ...llm.env, HRAFN_DB_PATH: f.db });
    t.after(async () => { agent.child.kill("SIGTERM"); await agent.finished; });
  }
  const create_for_tests = async (name: string) => z.uuid().parse((await post_for_tests("/v1/sessions", { name })).session_ref);
  return { close, f, llm, db, start_agent_for_tests, post_for_tests, create_for_tests };
}

const http_follow_up = z.looseObject({ input_ref: z.uuid(), seq: z.int(), message_ref: z.uuid(), text: z.string(), delivery: z.string(),
  event: z.looseObject({ kind: z.string() }) });
const http_history = z.object({ follow_up: z.array(http_follow_up), next_cursor: z.string().nullable().optional() });

test("HTTP Session history shows completed market Watch replies", { timeout: 30_000 }, async t => {
  const account_ref = randomUUID();
  const { close, f, llm, db, start_agent_for_tests, post_for_tests, create_for_tests } = await create_http_watch_fixture_for_tests(t, account_ref);
  const session_ref = await create_for_tests("Synthetic HTTP Watch");
  const other_ref = await create_for_tests("Other HTTP Session");
  const path = `/v1/sessions/${session_ref}`;
  const other_path = `/v1/sessions/${other_ref}`;
  const command_for_tests = (body: object) => post_for_tests(path, body);
  const approve_for_tests = (draft: Record<string, unknown>) => command_for_tests(z.looseObject({}).parse(draft.approve));
  async function read_for_tests(url = path) {
    const response = await f.api(url);
    assert.equal(response.status, 200);
    return http_history.parse(await response.json());
  }
  async function read_cli_for_tests(cursor?: string) {
    const cli = await f.cli(["session", session_ref, "--limit", "100", ...(cursor ? ["--cursor", cursor] : [])]);
    assert.equal(cli.status, 0, cli.stderr);
    return http_history.parse(JSON.parse(cli.stdout));
  }
  const continue_for_tests = (cursor: string, limit: number) => `${path}?${new URLSearchParams({ limit: String(limit), cursor })}`;
  async function read_all_follow_up_for_tests() {
    let page = await read_for_tests(`${path}?limit=1`);
    const items = [...page.follow_up];
    for (let n = 0; page.next_cursor; n++) {
      assert.ok(n < 40);
      page = await read_for_tests(continue_for_tests(page.next_cursor, 1));
      items.push(...page.follow_up);
    }
    return items;
  }
  const scope_ref = z.uuid().parse(db.prepare("SELECT id FROM conversation_scopes WHERE session_id=?").get(session_ref)?.id);
  const proposal = await command_for_tests({ kind: "system_version", content: { trading_logic: "Synthetic logic",
    entry_exit_conditions: "Synthetic conditions", position_management: "Synthetic management" } });
  const version_ref = z.uuid().parse((await approve_for_tests(proposal)).version_ref);
  async function register_for_tests(purpose: string, trigger: object, condition?: string) {
    return z.uuid().parse((await command_for_tests({ kind: "register_watch", args: { kind: "create", draft: {
      kind: "observation", system_version_ref: version_ref, scope: { kind: "session", session_ref }, purpose, trigger, condition,
    } } })).watch_ref);
  }
  const candle = { kind: "candle_close", instrument: "BTC", interval: "1h" };
  const primary = await register_for_tests("Synthetic BTC close", candle);
  const sibling = await register_for_tests("Synthetic sibling close", candle);
  const status_for_tests = (ref: string) => db.prepare("SELECT status FROM watches WHERE id=?").get(ref)?.status;
  await wait_for_for_tests(() => [primary, sibling].every(ref => status_for_tests(ref) === "active"));
  async function cancel_for_tests(watch_ref: string) {
    const expected_revision = z.int().parse(db.prepare("SELECT revision FROM watches WHERE id=?").get(watch_ref)?.revision);
    const result = await command_for_tests({ kind: "cancel_watch", args: { kind: "observation", watch_ref,
      expected_revision, reason: "Synthetic cancellation" } });
    assert.equal(result.state, "cancelled");
  }

  start_agent_for_tests();
  const send_text = (step: Awaited<ReturnType<typeof llm.next>>, text: string) => step.send([{ type: "text", text }], "end_turn");
  const scope_query = `?scope=session:${session_ref}`;
  const ordinary = await f.api(`/v1/messages${scope_query}`, { method: "POST", id: "ordinary-watch-question",
    body: { text: "Synthetic ordinary question" } });
  assert.equal(ordinary.status, 201);
  const { event_ref: ordinary_ref } = z.object({ event_ref: z.uuid() }).parse(await ordinary.json());
  const ordinary_text = "Synthetic ordinary reply";
  send_text(await llm.next(0), ordinary_text);
  await wait_for_for_tests(() => db.prepare("SELECT status FROM outbox_messages WHERE dedupe_key=?").get(`http:reply:${ordinary_ref}`)?.status === "sent");
  async function assert_ordinary_reply_for_tests() {
    const result = await f.api(`/v1/results/ordinary-watch-question${scope_query}`);
    assert.equal(result.status, 200);
    const reply = z.object({ state: z.string(), text: z.string(), delivery: z.object({ status: z.string() }) }).parse(await result.json());
    assert.equal(reply.state, "reply");
    assert.equal(reply.text, ordinary_text);
    assert.equal(reply.delivery.status, "available");
  }
  await assert_ordinary_reply_for_tests();

  t.mock.timers.setTime(close + 11_000);
  const silent = await llm.next(1);
  assert.deepEqual((await read_for_tests()).follow_up, []);
  silent.send([silence]);
  const event_for_tests = (key: string) => db.prepare(`SELECT id,processing_json FROM inbox_events
    WHERE scope_id=? AND source=? AND source_event_id=?`).get(scope_ref, market_watch_source, key);
  const silent_key = `${session_ref}:${close}`;
  await wait_for_for_tests(() => typeof event_for_tests(silent_key)?.processing_json === "string");
  assert.equal(JSON.parse(z.string().parse(event_for_tests(silent_key)?.processing_json)).outcome.kind, "no_reply");
  assert.deepEqual((await read_for_tests()).follow_up, []);

  const delivery_for_tests = (text: string) => db.prepare(`SELECT id,status,delivery_result_json->>'kind' kind FROM outbox_messages
    WHERE scope_id=? AND dedupe_key GLOB ? AND content_json->>'text'=?`).get(scope_ref, `${market_watch_reply}*`, text);
  const close_reply_for_tests = (slot: number, text: string) =>
    `Core 已验收盘（UTC）${new Date(slot).toISOString()} · BTC 1h\n\n模型分析\n${text}`;
  async function publish_for_tests(step: Awaited<ReturnType<typeof llm.next>>, text: string, slot: number) {
    send_text(step, text);
    const annotated = close_reply_for_tests(slot, text);
    await wait_for_for_tests(() => delivery_for_tests(annotated)?.status === "sent");
    const delivery = delivery_for_tests(annotated);
    assert.equal(delivery?.kind, "api_available");
    return z.uuid().parse(delivery?.id);
  }
  const mixed_text = "Synthetic mixed BTC Watch reply";
  t.mock.timers.setTime(close + hour + 11_000);
  const mixed = await llm.next(2);
  assert.match(z.string().parse(mixed.body.messages[0]?.content), new RegExp(sibling));
  const mixed_ref = await publish_for_tests(mixed, mixed_text, close + hour);
  const visible = (await read_for_tests()).follow_up;
  assert.deepEqual(visible.map(row => [row.message_ref, row.text, row.delivery, row.event.kind]),
    [[mixed_ref, close_reply_for_tests(close + hour, mixed_text), "sent", "market_observation"]]);
  assert.deepEqual(await read_all_follow_up_for_tests(), visible);
  t.diagnostic(JSON.stringify({ outbox: { status: "sent", kind: "api_available" }, http_status: 200,
    follow_up: visible.map(row => row.text) }));
  assert.deepEqual((await read_for_tests(other_path)).follow_up, []);
  for (const query of ["", "?limit=100"]) {
    assert.equal((await f.api(path + query, { authorized: false })).status, 401);
  }
  const frozen = (await read_for_tests(`${path}?limit=1`)).next_cursor;
  assert.ok(frozen);
  assert.equal((await f.api(`${other_path}?${new URLSearchParams({ limit: "1", cursor: frozen })}`)).status, 400);

  const mixed_input = z.uuid().parse(visible[0]?.input_ref);
  const original = z.string().parse(event_for_tests(`${session_ref}:${close + hour}`)?.processing_json);
  const update_processing = db.prepare("UPDATE inbox_events SET processing_json=? WHERE id=?");
  const update_route = db.prepare("UPDATE trading_sessions SET route_json=? WHERE id=?");
  try {
    for (const [key, bad] of Object.entries({ "$.message_ref": randomUUID(), "$.result.session_ref": other_ref,
      "$.tool_call_ref": randomUUID(), "$.outcome.kind": "no_reply" })) {
      const changed = z.string().parse(db.prepare("SELECT json_set(?,?,?) value").get(original, key, bad)?.value);
      update_processing.run(changed, mixed_input);
      assert.deepEqual((await read_for_tests()).follow_up, []);
    }
    update_processing.run(original, mixed_input);
    update_route.run('{"channel":"http","unexpected":true}', session_ref);
    assert.deepEqual((await read_for_tests()).follow_up, []);
  } finally {
    update_processing.run(original, mixed_input);
    update_route.run('{"channel":"http"}', session_ref);
  }
  assert.deepEqual((await read_for_tests()).follow_up, visible);
  await cancel_for_tests(sibling);
  assert.equal(delivery_for_tests(close_reply_for_tests(close + hour, mixed_text))?.status, "sent");
  assert.deepEqual((await read_for_tests()).follow_up, []);
  assert.deepEqual((await read_for_tests(continue_for_tests(frozen, 100))).follow_up, []);
  assert.deepEqual((await read_cli_for_tests(frozen)).follow_up, []);

  const grant_path = `/v1/accounts/${account_ref}/read-authorization`;
  const grant = await post_for_tests(grant_path, { action: "grant", expected_revision: 0, confirmed: true });
  assert.equal(grant.account_facts, true);
  assert.equal(grant.revision, 1);
  const binding = await approve_for_tests(await command_for_tests({ kind: "account_bind", account_ref }));
  assert.equal(binding.state, "active");
  const observation = randomUUID();
  const order = randomUUID();
  const now = Date.now();
  db.prepare(`INSERT INTO context_records (id,kind,session_id,account_id,scope_json,source,revision,content_json,
    schema_version,observed_at,created_at) VALUES (?,'observation',?,?,?,'synthetic',1,'{}',1,?,?)`)
    .run(observation, session_ref, account_ref, JSON.stringify({ binding_ref: binding.binding_ref, read_grant_revision: 1 }), now, now);
  db.prepare(`INSERT INTO orders (id,account_id,exchange_namespace,exchange_order_id,origin_session_id,attribution_source,
    status,quantity,last_observation_id,schema_version,recorded_at) VALUES (?,?,'test',?,?,'user','open','1',?,1,?)`)
    .run(order, account_ref, order, session_ref, observation, now);
  const later_sibling = await register_for_tests("Synthetic later sibling", candle);
  await wait_for_for_tests(() => status_for_tests(later_sibling) === "active");
  const recheck_at = close + 2 * hour;
  t.mock.timers.setTime(recheck_at + 11_000);
  const pending = await llm.next(3);
  assert.match(z.string().parse(pending.body.messages[0]?.content), new RegExp(later_sibling));
  await cancel_for_tests(later_sibling);
  send_text(pending, "Synthetic rejected mixed draft");
  const rechecked = await llm.next(4);
  const request = z.string().parse(rechecked.body.messages[0]?.content);
  assert.doesNotMatch(request, /Synthetic rejected mixed draft/);
  assert.match(request, new RegExp(order));
  const checks = z.object({ watch_ref: z.uuid() }).array();
  const active_watch = z.object({ inputs: z.array(z.object({ active: z.boolean(), event: z.object({ slot_ms: z.int(), checks }) })) });
  assert.deepEqual(active_watch.parse(JSON.parse(request)).inputs.find(input => input.active)?.event,
    { slot_ms: recheck_at, checks: [{ watch_ref: primary }] });
  assert.equal(delivery_for_tests("Synthetic rejected mixed draft"), undefined);
  const private_text = "Synthetic alert from rechecked batch with account observation";
  const rechecked_ref = await publish_for_tests(rechecked, private_text, recheck_at);
  assert.deepEqual((await read_all_follow_up_for_tests()).map(row => row.message_ref), [rechecked_ref]);
  const before_revoke = (await read_for_tests(`${path}?limit=1`)).next_cursor;
  assert.ok(before_revoke);
  assert.deepEqual((await read_for_tests(continue_for_tests(before_revoke, 100))).follow_up.map(row => row.text),
    [close_reply_for_tests(recheck_at, private_text)]);
  const revoked = await post_for_tests(grant_path, { action: "revoke", expected_revision: 1, confirmed: true });
  assert.equal(revoked.account_facts, false);
  assert.equal(revoked.revision, 2);
  assert.equal(delivery_for_tests(close_reply_for_tests(recheck_at, private_text))?.status, "sent");
  assert.deepEqual((await read_for_tests()).follow_up, []);
  assert.deepEqual((await read_for_tests(continue_for_tests(before_revoke, 100))).follow_up, []);
  assert.deepEqual((await read_cli_for_tests(before_revoke)).follow_up, []);

  t.mock.timers.setTime(close + 3 * hour + 11_000);
  const public_text = "Synthetic HTTP BTC close alert";
  const public_ref = await publish_for_tests(await llm.next(5), public_text, close + 3 * hour);
  const fixed = await register_for_tests("Synthetic fixed review", { kind: "review", due_at_ms: Date.now() + 1000 }, "Review the close");
  await wait_for_for_tests(() => status_for_tests(fixed) === "active");
  t.mock.timers.setTime(Date.now() + 2000);
  await wait_for_for_tests(() => status_for_tests(fixed) === "completed");
  const last = (await read_for_tests()).follow_up;
  assert.equal(last.length, 2);
  assert.deepEqual(last.map(row => row.event.kind), ["market_observation", "observation"]);
  assert.equal(last[0]?.message_ref, public_ref);
  assert.match(last[1]?.text ?? "", /计划复查.*当前缺少新行情/);
  assert.deepEqual(await read_all_follow_up_for_tests(), last);
  assert.deepEqual((await read_cli_for_tests()).follow_up, last);
  assert.deepEqual((await read_for_tests(continue_for_tests(before_revoke, 100))).follow_up, []);
  await assert_ordinary_reply_for_tests();
});

test("Session history keeps its first page's publication boundary", { timeout: 20_000 }, async t => {
  const { close, f, llm, db, start_agent_for_tests, post_for_tests, create_for_tests } = await create_http_watch_fixture_for_tests(t);
  const session_ref = await create_for_tests("Synthetic history publication window");
  const path = `/v1/sessions/${session_ref}`;
  const proposal = await post_for_tests(path, { kind: "system_version", content: { trading_logic: "Synthetic logic",
    entry_exit_conditions: "Synthetic conditions", position_management: "Synthetic management" } });
  const { version_ref } = await post_for_tests(path, z.looseObject({}).parse(proposal.approve));
  const drafts = [
    { purpose: "Synthetic market close", trigger: { kind: "candle_close", instrument: "BTC", interval: "1h" } },
    { purpose: "Synthetic fixed review", condition: "Review the close", trigger: { kind: "review", due_at_ms: close + 12_000 } },
  ];
  for (const draft of drafts) {
    const registered = await post_for_tests(path, { kind: "register_watch", args: { kind: "create", draft: {
      ...draft, kind: "observation", system_version_ref: version_ref, scope: { kind: "session", session_ref },
    } } });
    assert.equal(registered.state, "registered");
  }
  const active_watches = db.prepare("SELECT count(*) n FROM watches WHERE session_id=? AND status='active'");
  await wait_for_for_tests(() => active_watches.get(session_ref)?.n === 2);
  start_agent_for_tests();
  t.mock.timers.setTime(close + 11_000);
  const delayed = await llm.next(0);

  async function read_for_tests(limit: number, cursor?: string) {
    const query = new URLSearchParams({ limit: String(limit), ...(cursor && { cursor }) });
    const response = await f.api(`${path}?${query}`);
    assert.equal(response.status, 200);
    return http_history.loose().parse(await response.json());
  }
  async function assert_cli_page_for_tests(expected: Awaited<ReturnType<typeof read_for_tests>>, cursor?: string) {
    const cli = await f.cli(["session", session_ref, "--limit", "100", ...(cursor ? ["--cursor", cursor] : [])]);
    assert.equal(cli.status, 0, cli.stderr);
    assert.deepEqual(JSON.parse(cli.stdout), expected);
  }

  const empty = await read_for_tests(1);
  const empty_cursor = z.string().parse(empty.next_cursor);
  assert.deepEqual((await read_for_tests(100, empty_cursor)).follow_up, []);
  t.mock.timers.setTime(close + 13_000);
  const fixed = db.prepare(`SELECT 1 FROM inbox_events e JOIN outbox_messages m ON m.dedupe_key='follow:'||e.id
    JOIN conversation_scopes c ON c.id=e.scope_id WHERE c.session_id=? AND e.seq=7 AND m.status='sent'`);
  await wait_for_for_tests(() => !!fixed.get(session_ref));
  const cursor = z.string().parse((await read_for_tests(1)).next_cursor);
  const before = await read_for_tests(100, cursor);
  assert.deepEqual(before.follow_up.map(row => [row.seq, row.event.kind]), [[7, "observation"]]);
  assert.match(before.follow_up[0]?.text ?? "", /计划复查/);
  const middle_cursor = z.string().parse((await read_for_tests(1, cursor)).next_cursor);

  const raw_cursor = JSON.parse(Buffer.from(cursor.split(".")[0] ?? "", "base64url").toString("utf8"));
  const legacy = z.object({ version: z.literal(1), session_ref: z.uuid(), through: z.looseObject({ follow_up: z.literal(7) }),
    collection: z.string(), after: z.int() }).parse(raw_cursor);
  const payload = Buffer.from(JSON.stringify(legacy)).toString("base64url");
  const signature = createHmac("sha256", f.token).update("hrafn:session-history:").update(payload).digest("base64url");
  const legacy_cursor = `${payload}.${signature}`;
  assert.deepEqual((await read_for_tests(100, legacy_cursor)).follow_up, before.follow_up);
  const legacy_middle = z.string().parse((await read_for_tests(1, legacy_cursor)).next_cursor);

  delayed.send([{ type: "text", text: "Synthetic delayed BTC close reply" }], "end_turn");
  const published = db.prepare(`SELECT 1 FROM inbox_events e JOIN outbox_messages m ON m.dedupe_key=?||e.id
    JOIN conversation_scopes c ON c.id=e.scope_id WHERE c.session_id=? AND e.seq=6 AND m.status='sent'`);
  await wait_for_for_tests(() => !!published.get(market_watch_reply, session_ref));
  const after = await read_for_tests(100, cursor);
  t.diagnostic(JSON.stringify({ same_cursor_before: before.follow_up.map(row => row.seq), same_cursor_after: after.follow_up.map(row => row.seq) }));
  assert.deepEqual(after.follow_up, before.follow_up);
  assert.deepEqual((await read_for_tests(100, middle_cursor)).follow_up, before.follow_up);
  const empty_tail = await read_for_tests(100, empty_cursor);
  assert.deepEqual(empty_tail.follow_up, []);
  await assert_cli_page_for_tests(empty_tail, empty_cursor);
  await assert_cli_page_for_tests(after, cursor);

  const fresh = await read_for_tests(100);
  assert.deepEqual(fresh.follow_up.map(row => [row.seq, row.event.kind]), [[6, "market_observation"], [7, "observation"]]);
  assert.equal(fresh.follow_up[0]?.text,
    `Core 已验收盘（UTC）${new Date(close).toISOString()} · BTC 1h\n\n模型分析\nSynthetic delayed BTC close reply`);
  await assert_cli_page_for_tests(fresh);
  for (const old_cursor of [legacy_cursor, legacy_middle]) {
    const old_tail = await read_for_tests(100, old_cursor);
    assert.deepEqual(old_tail.follow_up, fresh.follow_up);
    await assert_cli_page_for_tests(old_tail, old_cursor);
  }
});

test("register_watch advertises 15m closes and preserves the existing instruments and periods", () => {
  const registration = session_tools.find(({ name }) => name === "register_watch");
  assert.ok(registration);
  const draft = z.object({ properties: z.object({ draft: z.object({ anyOf: z.array(z.unknown()) }) }) })
    .parse(registration.input_schema).properties.draft;
  const trigger = z.object({ properties: z.object({ trigger: z.object({ oneOf: z.array(z.unknown()) }) }) })
    .parse(draft.anyOf[1]).properties.trigger;
  const candle = z.object({ properties: z.object({ kind: z.object({ const: z.literal("candle_close") }),
    instrument: z.object({ enum: z.array(z.string()) }), interval: z.object({ enum: z.array(z.string()) }) }) })
    .parse(trigger.oneOf[0]).properties;
  assert.deepEqual(candle.instrument.enum, ["BTC", "ETH", "SOL"]);
  assert.deepEqual(candle.interval.enum, ["15m", "1h", "4h", "1d"]);
  assert.match(registration.description, /\b15m\b/);
});

test("Topic 15m Watch merges at the hour, stays silent and resumes at the next fresh close", async t => {
  const { close, db, llm, message, requested, session, start_agent_for_tests, start_core_for_tests, stop_roles } =
    await create_topic_watch_fixture_for_tests(t, "hyperliquid");
  const quarter = 15 * 60_000;
  const intervals = ["15m", "1h", "4h", "1d"];
  message(2, "跟踪 BTC 15m EMA 趋势做多逻辑，收盘后检查原判断是否仍成立");
  start_agent_for_tests();
  const setup = await llm.next(0);
  assert.ok(setup.body.tools.some(({ name }) => name === "register_watch"));
  setup.send(intervals.map(interval => tool(`register-${interval}`, "register_watch", { kind: "create",
    draft: { kind: "observation", purpose: `复查 BTC ${interval} 趋势`, condition: "收盘后原判断是否仍成立",
      trigger: { kind: "candle_close", instrument: "BTC", interval } } })).concat(silence));
  const input = db.prepare("SELECT semantic_status FROM inbox_events WHERE source='telegram:781' AND source_event_id='2'");
  const model_failure = db.prepare("SELECT error_json FROM model_calls WHERE status='failed' LIMIT 1");
  await wait_for_for_tests(() => input.get()?.semantic_status === "processed" || !!model_failure.get());
  assert.equal(model_failure.get(), undefined, String(model_failure.get()?.error_json));
  assert.deepEqual(db.prepare("SELECT intent_json->>'$.trigger.interval' AS interval FROM watches ORDER BY interval")
    .all().map(row => row.interval), [...intervals].sort());
  await wait_for_for_tests(() => db.prepare("SELECT count(*) n FROM watches WHERE status='active'").get()?.n === intervals.length);

  const events = () => db.prepare("SELECT id,source_event_id,processing_json FROM inbox_events WHERE source=? ORDER BY seq").all(market_watch_source);
  async function evaluate_silently_for_tests(index: number, slot: number, expected: string[]) {
    const review = await llm.next(index);
    assert.equal(Object.hasOwn(review.body, "max_tokens"), false);
    const { inputs } = JSON.parse(z.string().parse(review.body.messages[0]?.content));
    assert.equal(inputs.length, 1);
    const checks = inputs[0].event.checks;
    assert.equal(inputs[0].event.kind, "market_observation");
    assert.deepEqual(checks.map(({ query }: { query: { interval: string } }) => query.interval).sort(), expected);
    for (const { query, sample } of checks) {
      assert.equal(query.as_of_ms, slot);
      assert.equal(sample.source_time_ms, slot);
      assert.equal(sample.candles.length, 1);
      assert.equal(sample.candles[0].close_time_ms, slot);
      assert.equal(sample.candles[0].close, "101.0000000000000000001");
    }
    const quarter_bar = checks.find(({ query }: { query: { interval: string } }) => query.interval === "15m").sample.candles[0];
    assert.equal(quarter_bar.open_time_ms, slot - quarter);
    assert.ok(requested.some(req => req.interval === "15m" && req.startTime === slot - 3 * quarter && req.endTime === slot - 1));
    review.send([silence]);
    const key = `${session}:${slot}`;
    // A silent receipt can be visible before the Agent finishes its Run and releases the lease.
    const run = db.prepare(`SELECT r.status FROM inbox_events e JOIN agent_runs r ON r.id=e.run_id
      WHERE e.source=? AND e.source_event_id=?`);
    await wait_for_for_tests(() => typeof events().find(event => event.source_event_id === key)?.processing_json === "string"
      && run.get(market_watch_source, key)?.status === "succeeded");
    const event = events().find(row => row.source_event_id === key);
    const input_ref = z.uuid().parse(event?.id);
    assert.equal(JSON.parse(z.string().parse(event?.processing_json)).outcome.kind, "no_reply");
    assert.deepEqual(db.prepare(`SELECT id FROM outbox_messages WHERE dedupe_key GLOB ? OR dedupe_key IN (?,?,?)`)
      .all(`${market_watch_reply}*`, `follow:${input_ref}`, `telegram:reply:${input_ref}`, `http:reply:${input_ref}`), []);
  }

  assert.deepEqual(events(), []);
  assert.equal(requested.length, 0);
  t.mock.timers.setTime(close + 11_000);
  await evaluate_silently_for_tests(1, close, [...intervals].sort());
  assert.deepEqual(requested.map(req => req.interval).sort(), [...intervals].sort());
  assert.deepEqual(events().map(event => event.source_event_id), [`${session}:${close}`]);

  await stop_roles();
  const missed = close + 2 * quarter;
  t.mock.timers.setTime(missed + 60_000 + 11_000);
  start_core_for_tests();
  start_agent_for_tests();
  const missed_receipt = db.prepare("SELECT content_json FROM context_records WHERE source=? AND source_revision=?");
  await wait_for_for_tests(() => !!missed_receipt.get(market_watch_source, String(missed)));
  assert.partialDeepStrictEqual(JSON.parse(z.string().parse(missed_receipt.get(market_watch_source, String(missed))?.content_json)), {
    query: { interval: "15m", as_of_ms: missed }, skipped_slots: 1, disposition: "unknown", sample: { reason: "missed_slot" },
  });
  assert.equal(requested.length, 4);
  assert.deepEqual(events().map(event => event.source_event_id), [`${session}:${close}`]);

  const next = missed + quarter;
  t.mock.timers.setTime(next + 11_000);
  await evaluate_silently_for_tests(2, next, ["15m"]);
  assert.deepEqual(requested.slice(4), [{ coin: "BTC", interval: "15m", startTime: next - 3 * quarter, endTime: next - 1 }]);
  assert.deepEqual(events().map(event => event.source_event_id), [`${session}:${close}`, `${session}:${next}`]);

  await stop_roles();
  const resumed = close + 4 * hour + quarter;
  t.mock.timers.setTime(resumed + 11_000);
  start_core_for_tests();
  start_agent_for_tests();
  const mixed = await llm.next(3);
  const { inputs } = JSON.parse(z.string().parse(mixed.body.messages[0]?.content));
  assert.equal(inputs.length, 1);
  const checks = inputs[0].event.checks;
  assert.equal(checks.length, 3);
  assert.partialDeepStrictEqual(checks.find(({ query }: { query: { interval: string } }) => query.interval === "15m"), {
    query: { as_of_ms: resumed }, disposition: "triggered", sample: { status: "current", source_time_ms: resumed,
      candles: [{ close_time_ms: resumed, close_time_utc: "2026-05-01T04:15:00.000Z" }] },
  });
  for (const interval of ["1h", "4h"]) {
    const check = checks.find(({ query }: { query: { interval: string } }) => query.interval === interval);
    assert.partialDeepStrictEqual(check, { query: { as_of_ms: resumed - quarter }, disposition: "unknown" });
    assert.deepEqual(check.sample, { status: "unknown", reason: "missed_slot" });
  }
  assert.deepEqual(requested.slice(5), [{ coin: "BTC", interval: "15m", startTime: resumed - 3 * quarter, endTime: resumed - 1 }]);
  assert.deepEqual(mixed.body.tools.map(({ name }) => name), ["build_session_context", "get_proposal_view", "record_input_processing"]);
  assert.match(mixed.body.system, /with sample\.status "current".*ending at that check's query\.as_of_ms/);
  assert.match(mixed.body.system, /"unknown", including missed_slot, provides no close evidence/);
  mixed.send([silence]);
  await wait_for_for_tests(() => typeof events().find(event => event.source_event_id === `${session}:${resumed}`)?.processing_json === "string");
});

test("Topic Watch uses public mainnet closes, stays silent or reaches the original Topic", t => run_watch_dialogue_for_tests(t, "hyperliquid"));
for (const setting of [undefined, "hyperliquid-testnet"] as const) {
  test(`Topic Watch leaves public reads disabled with HRAFN_MARKET=${setting ?? "unset"}`, t => run_watch_dialogue_for_tests(t, setting));
}

import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { restore_user_message } from "../../src/adapters/http/protocol.js";
import { load_chart_watch_archive_for_tests, type ChartWatchArchive } from "./chart-watch-archive.js";
import { get_chart_pixel_for_tests, start_chart_watch_window_for_tests, verify_chart_watch_gap_for_tests } from "./chart-watch-desktop.js";
import { HyperliquidLiveMarket } from "../../src/adapters/exchanges/hyperliquid/public-live.js";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { Decimal } from "decimal.js";
import { z } from "zod";
import { parse_role_config } from "../../src/bootstrap/config.js";
import { start_core } from "../../src/bootstrap/core.js";
import { chart_context_result, chart_drawing, chart_drawing_result } from "../../src/contracts/chart.js";
import { session_tools } from "../../src/contracts/conversation.js";
import { candle_interval_ms, candles_result } from "../../src/contracts/market.js";
import { cross_interval_close_trigger, market_watch_reply, market_watch_source } from "../../src/contracts/watch.js";
import { create_core_fixture_for_tests, reserve_port_for_tests, run_entry_for_tests, wait_for_for_tests } from "./core-fixture.js";
import { create_telegram_fixture_for_tests, telegram_message_for_tests, topic_id, user_id } from "./telegram-fixture.js";
import { record_topic_intent_for_tests } from "./telegram-intent-fixture.js";
import { build_topic_callback_for_tests } from "./topic-confirmation-fixture.js";
import { silence, start_model_for_tests, tool } from "./watch-model-fixture.js";
import { assert_watch_close_frame_for_tests, start_watch_control_replay_for_tests } from "./watch-control-replay.js";
import { start_watch_today_native_for_tests, type NativeTodayState } from "./watch-today-native.js";

const hour = 3_600_000;
const day = hour * 24;
const candle_request = z.strictObject({ type: z.literal("candleSnapshot"), req: z.strictObject({
  coin: z.enum(["BTC", "ETH"]), interval: z.enum(["15m", "1h", "4h", "1d"]), startTime: z.int(), endTime: z.int(),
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
    core = start_core(config, undefined, undefined, undefined, "minute");
    void core.catch(error => t.diagnostic(`Topic Watch Core exited: ${String(error)}`));
    return core;
  }
  function start_agent_for_tests() {
    agent = run_entry_for_tests("src/bootstrap/main.ts", ["--roles=agent"], { ...tools, ...llm.env, HRAFN_DB_PATH: env.db });
  }
  start_core_for_tests();
  const message = (id: number, text: string, user = user_id) =>
    tg.updates.push(telegram_message_for_tests(id, text, { thread: topic_id, user }));
  await wait_for_for_tests(() => tg.calls.some(call => call.method === "getUpdates"), 7000);
  record_topic_intent_for_tests(env.db, 1, "观察趋势", { kind: "create", args: { name: "观察趋势" } });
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
  async function confirm_watches_for_tests(intervals: string[], condition: string) {
    const card = db.prepare(`SELECT m.id,m.result_remote_message_id remote FROM outbox_messages m
      JOIN inbox_events e ON m.dedupe_key='telegram:reply:'||e.id
      WHERE e.source='telegram:781' AND e.source_event_id=? AND m.status='sent'`);
    const count = () => db.prepare("SELECT count(*) n FROM watches").get()?.n;
    for (const [index, interval] of intervals.entries()) {
      const update = 2 + 2 * index;
      const purpose = `复查 BTC ${interval} 趋势 ${index + 1}`;
      message(update, `跟踪 BTC ${interval} 收盘，${condition}，${purpose}`);
      if (index === 0) start_agent_for_tests();
      const request = await llm.next(index);
      assert.ok(request.body.tools.some(({ name }) => name === "present_session_proposal"));
      assert.ok(!request.body.tools.some(({ name }) => name === "register_watch"));
      request.send([tool(`register-${index}`, "present_session_proposal", { draft: { kind: "register_watch",
        draft: { kind: "observation", purpose, condition, trigger: { kind: "candle_close", instrument: "BTC", interval } } } })]);
      // The tool worker uses wall time. Schedule only this card's first attempt on the simulated market clock.
      const key = db.prepare(`SELECT 'telegram:reply:'||id AS key FROM inbox_events WHERE source='telegram:781' AND source_event_id=?`)
        .get(String(update))?.key;
      assert.equal(typeof key, "string");
      await wait_for_for_tests(() => !!db.prepare("SELECT 1 FROM outbox_messages WHERE dedupe_key=?").get(String(key)));
      using writer = new DatabaseSync(env.db, { timeout: 1000 });
      writer.prepare(`UPDATE outbox_messages SET next_attempt_at=? WHERE dedupe_key=? AND status='queued' AND attempts=0`)
        .run(Date.now(), String(key));
      await wait_for_for_tests(() => !!card.get(String(update)));
      const row = card.get(String(update));
      assert.ok(String(tg.messages.get(Number(row?.remote))?.text).includes(purpose));
      assert.equal(count(), index);
      tg.updates.push(build_topic_callback_for_tests(tg, update + 1, Number(row?.remote), `session:approve:${row?.id}`));
      await wait_for_for_tests(() => count() === index + 1);
    }
  }
  return { close, db, env, llm, message, post, requested, session, start_agent_for_tests, start_core_for_tests, stop_roles, tg, tools,
    confirm_watches_for_tests };
}

async function run_watch_dialogue_for_tests(t: TestContext, setting: "hyperliquid" | "hyperliquid-testnet" | undefined) {
  const enabled = setting === "hyperliquid";
  const { close, db, env, llm, message, post, requested, session, start_agent_for_tests, start_core_for_tests, stop_roles, tg, tools,
    confirm_watches_for_tests } = await create_topic_watch_fixture_for_tests(t, setting);
  await confirm_watches_for_tests(["1h", "4h", "1d", "1h"], "是否收回支撑位");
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
  const merged = await llm.next(4);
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
  message(10, original, user_id + 1);
  const clarification = await llm.next(5);
  clarification.send([tool("clarify", "record_input_processing", { kind: "blocking_clarification",
    targets: [{ kind: "proposal", proposal_ref }], question: { content: question } })]);
  const get_clarification = db.prepare(`SELECT id,principal_json,semantic_status,clarification_json FROM inbox_events
    WHERE source='telegram:781' AND source_event_id='10' AND kind='user_message'`);
  await wait_for_for_tests(() => get_clarification.get()?.semantic_status === "needs_clarification");
  const opened = get_clarification.get();
  assert.equal(JSON.parse(z.string().parse(opened?.principal_json)).id, String(user_id + 1));
  assert.equal(JSON.parse(z.string().parse(opened?.clarification_json)).question.content, question);

  const restarted = parse_role_config("core", { ...tools, ...tg.env_for_database(env.db), HRAFN_DB_PATH: env.db, HRAFN_MARKET: "hyperliquid",
    API_PORT: String(env.port), API_AUTH_TOKEN: env.token, TELEGRAM_ALLOWED_USER_IDS: String(user_id) });
  assert.equal(restarted.kind, "ok");
  assert.equal(restarted.value.kind, "core");
  // The clarification receipt precedes run finalization. Killing its owner in
  // that gap leaves a live lease on the worker clock after the test restarts.
  await wait_for_for_tests(() => db.prepare(`SELECT r.status FROM inbox_events e JOIN agent_runs r ON r.id=e.run_id
    WHERE e.source='telegram:781' AND e.source_event_id='10'`).get()?.status === "succeeded");
  await stop_roles();
  const polls = () => tg.calls.filter(call => call.method === "getUpdates").length;
  const before_restart = polls();
  // Match initial startup: Core must recover this database and poll with the
  // narrowed access list before Agent opens it or the simulated clock advances.
  const restarted_core = start_core_for_tests(restarted.value);
  await Promise.race([wait_for_for_tests(() => polls() > before_restart),
    restarted_core.then(() => assert.fail("Core stopped before polling the original Topic"))]);
  start_agent_for_tests();
  t.mock.timers.setTime(close + hour + 11_000);
  const second = await llm.next(6).catch(error => {
    t.diagnostic(JSON.stringify({ queries: requested.length, polls: polls() - before_restart,
      inputs: db.prepare("SELECT seq,kind,semantic_status FROM inbox_events ORDER BY rowid DESC LIMIT 4").all(),
      runs: db.prepare("SELECT status,error_json->>'kind' reason FROM agent_runs ORDER BY rowid DESC LIMIT 3").all(),
      watches: db.prepare("SELECT status,capability_status FROM watches").all() }));
    throw error;
  });
  assert.deepEqual(requested.slice(3), [{ coin: "BTC", interval: "1h", startTime: close - 2 * hour, endTime: close + hour - 1 }]);
  assert.equal(messages()[1]?.principal_json, null);
  assert.deepEqual(get_clarification.get(), opened);
  const snapshot = z.string().parse(second.body.messages[0]?.content);
  assert.deepEqual(JSON.parse(snapshot).context.clarifications, []);
  assert.ok(!snapshot.includes(original) && !snapshot.includes(question));
  const observed_close_ms = JSON.parse(snapshot).inputs[0].event.checks[0].sample.candles[0].close_time_ms;
  assert.equal(observed_close_ms, Date.UTC(2026, 4, 1, 1));
  second.send([tool("read-context", "build_session_context", {}), tool("read-context-again", "build_session_context", {})]);
  const continued = await llm.next(7);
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

async function create_http_watch_fixture_for_tests(t: TestContext, options: { account_ref?: string;
  start_before_ms?: number;
  close_at_ms?: number;
  public_candles?: boolean;
  chart_history?: boolean;
  missing_at?: (close: number) => boolean;
  candles_at?: (req: z.infer<typeof candle_request>["req"]) => object[];
  best_bid_at?: (now: number) => { time: number; price: string; size?: string; ask?: string; ask_size?: string };
  replay_only?: boolean;
  core_ready_ms?: number } = {}) {
  const { account_ref, best_bid_at, core_ready_ms = 7000 } = options;
  if (options.replay_only) {
    const disabled = new HyperliquidLiveMarket(false);
    t.mock.method(HyperliquidLiveMarket.prototype, "read_live_candle", disabled.read_live_candle.bind(disabled));
  }
  const close = options.close_at_ms ?? Math.floor(Date.now() / day) * day - day;
  t.mock.timers.enable({ apis: ["Date"], now: close - (options.start_before_ms ?? 20_000) });
  const f = await create_core_fixture_for_tests(t);
  const llm = await start_model_for_tests(t);
  const tools = { TOOL_RUNTIME_PORT: String(await reserve_port_for_tests()), TOOL_RUNTIME_TOKEN: randomUUID() };
  const config_token = randomUUID();
  const config = parse_role_config("core", { ...tools, HRAFN_DB_PATH: f.db, HRAFN_CONFIG_DIR: f.db + ".config",
    HRAFN_MARKET: "hyperliquid", CONFIG_AUTH_TOKEN: config_token,
    ...(account_ref && { HRAFN_HL_READ_REF: account_ref, HYPERLIQUID_ACCOUNT_ADDRESS: `0x${"ab".repeat(20)}` }),
    API_PORT: String(f.port), API_AUTH_TOKEN: f.token });
  assert.equal(config.kind, "ok");
  assert.equal(config.value.kind, "core");
  const fetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.protocol === "http:" && url.hostname === "127.0.0.1") return fetch(input, init);
    assert.equal(url.href, "https://api.hyperliquid.xyz/info");
    assert.equal(init?.method, "POST");
    assert.equal(init.credentials, "omit");
    const query: unknown = JSON.parse(z.string().parse(init.body));
    if (best_bid_at && z.strictObject({ type: z.literal("metaAndAssetCtxs") }).safeParse(query).success) {
      return Response.json([{ universe: [{ name: "BTC" }] }, [options.replay_only ? {} : { markPx: "103" }]]);
    }
    if (best_bid_at && z.strictObject({ type: z.literal("l2Book"), coin: z.literal("BTC") }).safeParse(query).success) {
      const { time, price, size = "1", ask = Decimal.max("104", new Decimal(price).plus(1)).toFixed(), ask_size = "1" } = best_bid_at(Date.now());
      return Response.json({ coin: "BTC", time, levels: [[{ px: price, sz: size }], [{ px: ask, sz: ask_size }]] });
    }
    const { req } = candle_request.parse(query);
    if (options.public_candles) return fetch(input, init);
    if (options.candles_at) return Response.json(options.candles_at(req));
    if (options.missing_at?.(req.endTime + 1)) return Response.json([]);
    const duration = candle_interval_ms[req.interval];
    const count = options.chart_history ? Math.ceil((req.endTime + 1 - req.startTime) / duration) : 1;
    return Response.json(Array.from({ length: count }, (_, i) => {
      const end = req.endTime - (count - i - 1) * duration;
      return { s: req.coin, i: req.interval, t: end + 1 - duration, T: end, o: "100", h: "102", l: "99", c: "101", v: "2.3" };
    }));
  });
  const core_config = config.value;
  let startup_error: unknown;
  let core = start_core(core_config, undefined, undefined, undefined, "minute");
  void core.catch(error => { startup_error = error; });
  t.after(async () => { process.emit("disconnect"); await core; });
  async function restart_core_for_tests(now: number, { wait_for_today = true } = {}) {
    process.emit("disconnect");
    await core;
    t.mock.timers.setTime(now);
    core = start_core(core_config, undefined, undefined, undefined, "minute");
    void core.catch(() => {});
    const started = performance.now();
    // Observe the startup heartbeat before any POST can cause its own schedule check.
    for (;;) {
      const response = await f.api(wait_for_today ? "/v1/personal/today" : "/v1/health").catch(() => null);
      if (response?.ok && (!wait_for_today || z.object({ checked_at_ms: z.int().nullable() }).parse(await response.json()).checked_at_ms === now)) break;
      assert.ok(performance.now() - started < core_ready_ms, "Core did not become ready after restart");
      await new Promise<void>(resolve => setTimeout(resolve, 20));
    }
  }
  const started = performance.now();
  while (!(await f.api("/v1/health").catch(() => null))?.ok) {
    if (startup_error) throw startup_error;
    assert.ok(performance.now() - started < core_ready_ms, "core did not open the API");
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
    return agent;
  }
  const create_for_tests = async (name: string) => z.uuid().parse((await post_for_tests("/v1/sessions", { name })).session_ref);
  return { close, f, llm, db, start_agent_for_tests, post_for_tests, create_for_tests, config_token, restart_core_for_tests };
}

const http_follow_up = z.looseObject({ input_ref: z.uuid(), seq: z.int(), message_ref: z.uuid(), text: z.string(), delivery: z.string(),
  event: z.looseObject({ kind: z.string() }), chart_drawings: z.array(chart_drawing).optional() });
const http_history = z.object({ follow_up: z.array(http_follow_up), next_cursor: z.string().nullable().optional() });

type WatchModelStep = Awaited<ReturnType<Awaited<ReturnType<typeof start_model_for_tests>>["next"]>>;
const watch_input = z.object({ input_ref: z.uuid(), active: z.boolean(), event: z.object({ kind: z.literal("market_observation"),
  checks: z.array(z.object({ record_ref: z.uuid(), watch_ref: z.uuid(), sample: z.unknown() })) }) });
const sampled_candle = z.object({ kind: z.literal("candles"), status: z.literal("current"),
  candles: z.tuple([z.object({ open_time_ms: z.int(), close: z.string() })]) });

async function create_chart_watch_session_for_tests(fixture: Awaited<ReturnType<typeof create_http_watch_fixture_for_tests>>,
  name = "Synthetic HTTP Watch chart") {
  const { db, f, post_for_tests, create_for_tests } = fixture;
  const session_ref = await create_for_tests(name);
  const path = `/v1/sessions/${session_ref}`;
  const proposal = await post_for_tests(path, { kind: "system_version", content: { trading_logic: "Synthetic logic",
    entry_exit_conditions: "Synthetic conditions", position_management: "Synthetic management" } });
  const { version_ref } = await post_for_tests(path, z.looseObject({}).parse(proposal.approve));
  async function register_watch_for_tests(purpose: string, trigger: object, condition?: string) {
    const registered = await post_for_tests(path, { kind: "register_watch", args: { kind: "create", draft: {
      kind: "observation", system_version_ref: version_ref, scope: { kind: "session", session_ref }, purpose, trigger, ...(condition && { condition }),
    } } });
    assert.equal(registered.state, "registered");
    const watch_ref = z.uuid().parse(registered.watch_ref);
    const active = db.prepare("SELECT status FROM watches WHERE id=?");
    await wait_for_for_tests(() => active.get(watch_ref)?.status === "active");
    return watch_ref;
  }
  async function get_follow_up_for_tests() {
    const response = await f.api(`${path}?limit=100`);
    assert.equal(response.status, 200);
    return http_history.parse(await response.json()).follow_up;
  }
  const outbox = db.prepare(`SELECT id,status,finished_at,delivery_result_json->>'kind' kind,delivery_result_json->>'reason' reason
    FROM outbox_messages WHERE dedupe_key=?`);
  const get_delivery_for_tests = (input_ref: string) => outbox.get(`${market_watch_reply}${input_ref}`);
  return { session_ref, path, version_ref, register_watch_for_tests, get_follow_up_for_tests, get_delivery_for_tests };
}

function get_watch_input_for_tests(step: WatchModelStep, has_chart_evidence = true) {
  const { inputs } = z.object({ inputs: z.array(z.object({ active: z.boolean() }).loose()) })
    .parse(JSON.parse(z.string().parse(step.body.messages[0]?.content)));
  const tools = step.body.tools.map(({ name }) => name);
  assert.equal(tools.includes("draw_chart"), has_chart_evidence, "Watch chart tool availability must follow its chart evidence");
  for (const forbidden of ["create_proposal", "replace_proposal_items", "record_order_confirmation", "trading.submit_approved_item"]) {
    assert.ok(!tools.includes(forbidden), `Market Watch must not offer ${forbidden}`);
  }
  return watch_input.parse(inputs.find(input => input.active));
}

function get_tool_result_for_tests(step: WatchModelStep, id: string) {
  const schema = z.object({ type: z.literal("tool_result"), tool_use_id: z.string(), content: z.string(), is_error: z.boolean().optional() });
  const result = step.body.messages.flatMap(({ content }) => Array.isArray(content) ? content : [])
    .map(block => schema.safeParse(block).data).find(block => block?.tool_use_id === id);
  assert.ok(result, `Model must receive the ${id} result`);
  return { value: JSON.parse(result.content) as unknown, error: result.is_error ?? false };
}

function build_watch_drawing_for_tests(start_ms: number, price: string, label: string) {
  return { annotation: { kind: "horizontal_line", start_ms, price }, label };
}

function get_accepted_drawings_for_tests(step: WatchModelStep, id: string) {
  const { value, error } = get_tool_result_for_tests(step, id);
  assert.equal(error, false, JSON.stringify(value));
  return chart_drawing_result.parse(value).chart_drawings;
}

test("Core Today invalidates account risk references on read revocation and regrant", { timeout: 20000 }, async t => {
  const account_ref = randomUUID();
  const fixture = await create_http_watch_fixture_for_tests(t, { account_ref });
  const { f, post_for_tests, db, restart_core_for_tests } = fixture;
  const { path } = await create_chart_watch_session_for_tests(fixture);
  const today = "/v1/personal/today";
  const settings = { enabled: true, updates: true, system: false, morning: "08:30", evening: "20:30",
    weekly_day: 7, quiet_start: "23:00", quiet_end: "07:00", utc_offset: 480 };
  await post_for_tests(today, { action: "configure", revision: 0, settings });
  const access = `/v1/accounts/${account_ref}/read-authorization`;
  await post_for_tests(access, { action: "grant", expected_revision: 0, confirmed: true });
  const proposal = await post_for_tests(path, { kind: "account_bind", account_ref });
  await post_for_tests(path, z.looseObject({}).parse(proposal.approve));
  const result = await post_for_tests(today, { action: "configure", revision: 1, settings });
  assert.partialDeepStrictEqual(result.notices, [{ important: true, source_index: 0 }]);
  assert.match(JSON.stringify(result.notices), /尚无有效持仓观察/);
  await post_for_tests(access, { action: "revoke", expected_revision: 1, confirmed: true });
  for (const regrant of [false, true]) {
    if (regrant) await post_for_tests(access, { action: "grant", expected_revision: 2, confirmed: true });
    await restart_core_for_tests(Date.now() + 1000);
    const response = await f.api(today);
    assert.equal(response.status, 200);
    const data = z.object({ items: z.array(z.unknown()), notices: z.array(z.looseObject({ id: z.int(), summary: z.string() })) }).parse(await response.json());
    assert.equal(data.items.length, regrant ? 1 : 0);
    const old = data.notices.find(n => n.id === 1)!;
    assert.match(old.summary, /无法复核/);
    assert.equal(old.source_index, undefined);
    assert.equal(data.notices.length, regrant ? 2 : 1);
    if (regrant) assert.partialDeepStrictEqual(data.notices[0], { id: 2, important: true, source_index: 0 });
    assert.equal((await f.api(today, { method: "POST", body: { action: "feedback", id: old.id, feedback: "irrelevant" } })).status, 409);
  }
  assert.equal(db.prepare("SELECT count(*) n FROM order_attempts").get()?.n, 0);
});

test("Core Today groups actual Watch hits, keeps approvals separate and applies feedback across restart", { timeout: 35000 },
  t => run_grouped_watch_today_for_tests(t));

const native_today_frames = process.env.HRAFN_NATIVE_TODAY_FRAMES;
if (native_today_frames) {
  test("Native Today opens and revalidates actual grouped Watch hits", { timeout: 100000 },
    t => run_grouped_watch_today_for_tests(t, native_today_frames));
}

async function run_grouped_watch_today_for_tests(t: TestContext, native_frames?: string) {
  const fixture = await create_http_watch_fixture_for_tests(t);
  const { close, f, db, post_for_tests, create_for_tests, restart_core_for_tests } = fixture;
  const { register_watch_for_tests, path, session_ref } = await create_chart_watch_session_for_tests(fixture);
  const trigger = { kind: "candle_close", instrument: "BTC", interval: "15m" };
  const purposes = ["First close", "Second close"] as const;
  const watch_conditions = ["Review the close above 100", "Review the close below 102"] as const;
  const refs = [
    await register_watch_for_tests(purposes[0], trigger, native_frames ? watch_conditions[0] : undefined),
    await register_watch_for_tests(purposes[1], trigger, native_frames ? watch_conditions[1] : undefined),
  ];
  const conditions = () => db.prepare("SELECT id,intent_json,pinned_version_id FROM watches ORDER BY id").all();
  const original = conditions();
  const today = "/v1/personal/today";
  const inbox = z.object({ items: z.array(z.object({ watch_ref: z.uuid().optional(), session_ref: z.uuid(), detail: z.string() })),
    notices: z.array(z.object({ id: z.int(), kind: z.string(), summary: z.string(), important: z.boolean().optional(),
      source_indices: z.array(z.int()).optional() })) });
  const settings = { enabled: true, updates: true, system: false, morning: "00:16", evening: "00:31",
    weekly_day: new Date(close).getUTCDay() || 7, quiet_start: "23:00", quiet_end: "00:01", utc_offset: 0 };
  let revision = 0;
  const check = async () => inbox.parse(await post_for_tests(today, { action: "configure", settings, revision: revision++ }));
  async function advance(minutes: number) {
    const slot = close + minutes * 60000;
    t.mock.timers.setTime(slot + 11000);
    await wait_for_for_tests(() => db.prepare("SELECT count(*) n FROM market_watch_state WHERE checked_slot_ms=?").get(slot)?.n === 2);
  }
  assert.deepEqual((await check()).notices, []);
  const pending = await create_for_tests("Pending review");
  await post_for_tests(`/v1/sessions/${pending}`, { kind: "system_version", content: { trading_logic: "Synthetic logic",
    entry_exit_conditions: "Synthetic conditions", position_management: "Synthetic management" } });
  await advance(0);
  assert.deepEqual((await check()).notices, []);
  await restart_core_for_tests(close + 60000);
  const released = await check();
  assert.deepEqual(released.notices.map(n => n.important ?? false), [true, false]);
  const [approval, group] = released.notices;
  assert.match(approval!.summary, /待确认/);
  assert.match(group!.summary, /本次新增 2 条/);
  assert.deepEqual(new Set(group!.source_indices!.map(i => released.items[i]?.watch_ref)), new Set(refs));
  const history = await f.api(`${path}?desktop=1&limit=100`);
  const watches = z.object({ watches: z.array(z.object({ watch_ref: z.uuid() })) }).parse(await history.json()).watches;
  for (const i of group!.source_indices!) {
    assert.equal(released.items[i]?.session_ref, session_ref);
    assert.ok(watches.some(w => w.watch_ref === released.items[i]?.watch_ref));
    assert.match(released.items[i]!.detail, /研究待办：回看触发样本与原条件.*\d{4}-\d{2}-\d{2}T/u);
  }
  const feedback = { action: "feedback", id: group!.id, feedback: "irrelevant" };
  const native: ReturnType<typeof start_watch_today_native_for_tests> | undefined = native_frames
    ? start_watch_today_native_for_tests(t, f, native_frames) : undefined;
  if (native) {
    const [first, second] = group!.source_indices!;
    const controls = [`today-check-${group!.id}`, `today-check-${group!.id}-${second}`];
    for (const [position, source] of [first!, second!].entries()) {
      const state = await native.open_today();
      assert.deepEqual(state.today.notices?.find(([id]) => id === group!.id)?.[2], group!.source_indices);
      const control = controls[position]!;
      if (position === 0) await native.inspect("shot,00-today-open");
      await native.show_controls(control);
      if (position === 0) await native.inspect("shot,01-grouped-today");
      await native.inspect(`button,${control}`);
      const landed: NativeTodayState = await native.until(s => s.active_scope === `session:${session_ref}` && s.watch_open, "Original Watch session");
      const watch = landed.watch_today_source;
      const watch_ref = released.items[source]!.watch_ref;
      assert.equal(watch?.watch_ref, watch_ref);
      const index = refs.indexOf(watch_ref!);
      assert.equal(watch?.purpose, purposes[index]);
      assert.equal(watch?.condition, watch_conditions[index]);
      assert.equal(watch?.checked_slot_ms, close);
      assert.deepEqual(watch?.sample, { as_of_ms: close, price: "101" });
      await native.inspect(`shot,0${position + 2}-watch-source`);
      t.diagnostic(JSON.stringify({ source: source + 1, session_ref, watch }));
    }
    await native.open_today();
    const irrelevant = `today-irrelevant-${group!.id}`;
    await native.show_controls(irrelevant);
    await native.inspect(`button,${irrelevant}`);
    await native.until(s => s.today.notices?.some(([id, value]) => id === group!.id && value === "irrelevant") === true, "Native feedback saved");
    await native.inspect("shot,04-feedback-saved");
  } else {
    await post_for_tests(today, feedback);
  }
  await restart_core_for_tests(close + 120000);
  if (native) {
    await native.restart();
    const restarted = await native.open_today();
    assert.equal(restarted.today.notices?.find(([id]) => id === group!.id)?.[1], "irrelevant");
    const id = group!.id;
    const undo = `today-undo-feedback-${id}`;
    const irrelevant = `today-irrelevant-${id}`;
    const saved_sources = restarted.today.notices?.find(([notice]) => notice === id)?.[2];
    await native.show_controls(undo);
    await native.inspect("shot,05-feedback-after-restart");

    await post_for_tests(today, { ...feedback, feedback: "useful" });
    await native.inspect(`button,${undo}`);
    const refreshed = await native.until(s => s.today.message?.includes("反馈已变化") === true &&
      s.today.notices?.some(([notice, value]) => notice === id && value === "useful") === true, "Stale undo refreshed to newer feedback");
    assert.deepEqual(refreshed.today.notices?.find(([notice]) => notice === id)?.[2], saved_sources);
    await native.show_controls(undo);
    await native.inspect("shot,05a-undo-conflict", `button,${undo}`);
    const undone = await native.until(s => s.today.message === "已撤销反馈" &&
      s.today.notices?.some(([notice, value]) => notice === id && value === null) === true, "Native undo saved");
    assert.deepEqual(undone.today.notices?.find(([notice]) => notice === id)?.[2], saved_sources);
    await native.show_controls(irrelevant);
    await native.inspect(`no-button,${undo}`, "shot,05b-undone");

    await restart_core_for_tests(close + 180000);
    await native.restart("after-undo-restart");
    const after_undo = await native.open_today();
    assert.deepEqual(after_undo.today.notices?.find(([notice]) => notice === id), [id, null, saved_sources]);
    await native.show_controls(irrelevant);
    await native.inspect(`no-button,${undo}`, "shot,05c-undo-after-restart", `button,today-check-${id}`);
    const original_source = await native.until(s => s.active_scope === `session:${session_ref}` && s.watch_open, "Original source after undo and restart");
    assert.equal(original_source.watch_today_source?.watch_ref, released.items[saved_sources![0]!]!.watch_ref);
    assert.deepEqual(original_source.watch_today_source?.sample, { as_of_ms: close, price: "101" });
    await native.inspect("shot,05d-original-source-after-undo");
    await native.open_today();
    await native.show_controls(irrelevant);
    await native.inspect(`button,${irrelevant}`);
    await native.until(s => s.today.notices?.some(([notice, value]) => notice === id && value === "irrelevant") === true, "Feedback saved for reduction check");
    t.diagnostic(JSON.stringify({ stale_undo: 409, automatic_refresh: "useful", undo: 200, restart_feedback: null,
      original_watch: original_source.watch_today_source?.watch_ref, sample: original_source.watch_today_source?.sample }));
  }
  await advance(15);
  const reduced = await check();
  assert.equal(reduced.notices.length, 2);
  assert.equal(reduced.items.filter(i => i.detail.includes("已触发")).length, 2);
  assert.deepEqual(conditions(), original);
  t.mock.timers.setTime(close + 16 * 60000);
  assert.match((await check()).notices[0]!.summary, /观察 2/);
  await advance(30);
  t.mock.timers.setTime(close + 31 * 60000);
  assert.deepEqual((await check()).notices.map(n => n.kind), ["weekly", "evening", "morning", "update", "update"]);
  await advance(1440 + 15);
  const expired = await check();
  assert.match(expired.notices[0]!.summary, /本次新增 2 条/);
  const next = { ...feedback, id: expired.notices[0]!.id };
  await post_for_tests(today, next);
  await post_for_tests(today, { ...next, feedback: "useful" });
  await advance(1440 + 30);
  const restored = await check();
  assert.match(restored.notices[0]!.summary, /本次新增 2 条/);
  assert.equal(restored.notices[0]!.id, next.id + 2); // morning and one grouped update
  assert.deepEqual(conditions(), original);
  const latest = restored.notices[0]!;
  const primary = restored.items[latest.source_indices![0]!]!.watch_ref!;
  const stale = `today-check-${latest.id}`;
  if (native) {
    await post_for_tests(today, { ...feedback, id: latest.id });
    await native.open_today();
    await native.show_controls(stale);
    await native.inspect("shot,06-before-withdrawal");
  }
  for (const watch_ref of native ? [primary, refs.find(ref => ref !== primary)!] : refs) {
    const expected_revision = db.prepare("SELECT revision FROM watches WHERE id=?").get(watch_ref)?.revision;
    await post_for_tests(path, { kind: "cancel_watch", args: { kind: "observation", watch_ref, expected_revision, reason: "Withdraw source" } });
    if (native && watch_ref === primary) {
      await native.inspect(`button,${stale}`);
      const refused = await native.until(s => s.today.message?.includes("来源已变化") === true, "Stale source refused");
      assert.equal(refused.active_scope, "general");
      assert.equal(refused.watch_open, false);
      await native.inspect("shot,07-stale-source-refused", "button,today-refresh");
      const refreshed = await native.until(s => s.today.notices !== null, "Remaining source");
      assert.equal(refreshed.today.notices?.find(([id]) => id === latest.id)?.[2].length, 1);
      await native.show_controls(stale);
      await native.inspect(`no-button,today-irrelevant-${latest.id}`, "shot,08-remaining-source", `button,${stale}`);
      const survivor = await native.until(s => s.active_scope === `session:${session_ref}` && s.watch_open, "Explicitly reopened surviving source");
      assert.equal(survivor.watch_today_source?.watch_ref, refs.find(ref => ref !== primary));
      t.diagnostic(JSON.stringify({ withdrawn: primary, stale_click_stayed: refused.active_scope, surviving: survivor.watch_today_source?.watch_ref }));
    }
  }
  assert.equal((await f.api(today, { method: "POST", body: feedback })).status, 409);
  const revoked = await check();
  assert.doesNotMatch(JSON.stringify(revoked), /已触发|First close|Second close/);
  assert.equal(revoked.notices.find(n => n.id === group!.id)?.source_indices, undefined);
  if (native) {
    const undo = `today-undo-feedback-${latest.id}`;
    await native.open_today();
    await native.show_controls(undo);
    await native.inspect(`no-button,${stale}`, `no-button,today-irrelevant-${latest.id}`, "shot,09-withdrawn-source-undo", `button,${undo}`);
    const undone = await native.until(s => s.today.message === "已撤销反馈" &&
      s.today.notices?.some(([id, value, sources]) => id === latest.id && value === null && sources.length === 0) === true,
    "Undo after withdrawal keeps the original source hidden");
    assert.equal(undone.active_scope, "general");
    await native.inspect(`no-button,${undo}`, `no-button,${stale}`, "shot,10-withdrawn-source-after-undo");
  }
  await restart_core_for_tests(close + 3 * day + hour);
  const recovered = await check();
  assert.deepEqual(recovered.notices.map(n => n.kind), ["catchup", ...revoked.notices.map(n => n.kind)]);
  assert.deepEqual((await check()).notices, recovered.notices);
  assert.equal(db.prepare("SELECT count(*) n FROM order_attempts").get()?.n, 0);
  if (native) await native.stop();
}

test("Core Today restores a cross-week quiet backlog, drops a late revoked source and preserves unread", { timeout: 30000 }, async t => {
  const close = Date.UTC(2026, 4, 4); // Monday UTC
  const late_reads: number[] = [];
  const fixture = await create_http_watch_fixture_for_tests(t, { close_at_ms: close, start_before_ms: 65 * 60000,
    candles_at: ({ coin, interval, endTime }) => {
      if (coin === "ETH" && late_reads.push(endTime + 1) === 1) return [];
      return [{ s: coin, i: interval, t: endTime + 1 - day, T: endTime, o: "100", h: "102", l: "99", c: "101", v: "1" }];
    } });
  const { db, f, create_for_tests, post_for_tests, restart_core_for_tests } = fixture;
  const { path, register_watch_for_tests } = await create_chart_watch_session_for_tests(fixture);
  const btc = await register_watch_for_tests("Keep this source", { kind: "candle_close", instrument: "BTC", interval: "1d" });
  const eth = await register_watch_for_tests("Withdraw this source", { kind: "candle_close", instrument: "ETH", interval: "1d" });
  const today = "/v1/personal/today";
  const shape = z.object({ through: z.int(), checked_at_ms: z.int(), items: z.array(z.looseObject({ watch_ref: z.uuid().optional() })),
    notices: z.array(z.object({ id: z.int(), kind: z.string(), summary: z.string(), important: z.boolean().optional(),
      source_indices: z.array(z.int()).optional() })) });
  const get = async () => {
    const res = await f.api(today);
    assert.equal(res.status, 200);
    return shape.parse(await res.json());
  };
  const settings = { enabled: true, updates: true, system: false, morning: "00:10", evening: "23:30",
    weekly_day: 7, quiet_start: "23:00", quiet_end: "00:31", utc_offset: 0 };
  let revision = 0;
  const check = async () => shape.parse(await post_for_tests(today, { action: "configure", settings, revision: revision++ }));
  const cancel = (watch_ref: string) => post_for_tests(path, { kind: "cancel_watch", args: { kind: "observation", watch_ref,
    expected_revision: db.prepare("SELECT revision FROM watches WHERE id=?").get(watch_ref)?.revision, reason: "Withdraw source" } });
  assert.deepEqual((await check()).notices, []);
  t.mock.timers.setTime(close + 11000);
  await wait_for_for_tests(() => late_reads.length === 1);
  assert.deepEqual((await check()).notices, []);
  await wait_for_for_tests(() => db.prepare("SELECT count(*) n FROM market_watch_state WHERE checked_slot_ms=?").get(close)?.n === 2, 7000);
  assert.deepEqual(late_reads, [close, close]);
  const quiet = await check();
  assert.deepEqual(quiet.notices, []);
  assert.equal(quiet.items.filter(row => String(row.detail).includes("最近采样已触发")).length, 2);
  await cancel(eth);
  await restart_core_for_tests(close + 20 * 60000);
  assert.deepEqual((await get()).notices, []);
  await restart_core_for_tests(close + 31 * 60000);
  const released = await get();
  assert.equal(released.through, 0);
  assert.deepEqual(released.notices.map(n => n.kind).sort(), ["evening", "morning", "update", "weekly"]);
  const update = released.notices.find(n => n.kind === "update")!;
  assert.deepEqual(update.source_indices?.map(i => released.items[i]?.watch_ref), [btc]);
  assert.doesNotMatch(JSON.stringify(released), /ETH|Withdraw this source/);
  const read_through = released.notices[0]!.id - 1;
  await post_for_tests(today, { action: "read", through: read_through });
  await cancel(btc);
  const pending = await create_for_tests("Pending during sleep");
  await post_for_tests(`/v1/sessions/${pending}`, { kind: "system_version", content: { trading_logic: "Synthetic logic",
    entry_exit_conditions: "Synthetic conditions", position_management: "Synthetic management" } });
  const wake = close + 8 * day;
  for (const minutes of [20, 25]) {
    await restart_core_for_tests(wake + minutes * 60000);
    const restored = await get();
    assert.equal(restored.through, read_through);
    assert.deepEqual(restored.notices.map(n => n.id), released.notices.map(n => n.id));
    assert.equal(restored.notices.find(n => n.id === update.id)?.source_indices, undefined);
    assert.doesNotMatch(JSON.stringify(restored), /BTC|ETH|最近采样已触发/);
  }
  assert.equal((await f.api(today, { method: "POST", body: { action: "feedback", id: update.id, feedback: "irrelevant" } })).status, 409);
  await restart_core_for_tests(wake + 31 * 60000);
  const recovered = await get();
  const new_notices = recovered.notices.filter(n => n.id > released.notices[0]!.id);
  const backlog = new_notices.find(n => n.kind === "catchup");
  assert.ok(backlog, "a recovery briefing must survive even when the only current source is a separate important change");
  assert.match(backlog.summary, /早间简报 8 次 · 晚间回顾 8 次 · 周复盘 1 次/);
  assert.deepEqual(new_notices.map(n => [n.kind, n.important]), [["update", true], ["catchup", undefined]]);
  assert.match(new_notices[0]!.summary, /Pending during sleep · 待确认/);
  await restart_core_for_tests(wake + 32 * 60000);
  assert.deepEqual((await get()).notices, recovered.notices);
  assert.equal((await get()).through, read_through);
  assert.equal(db.prepare("SELECT count(*) n FROM order_attempts").get()?.n, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM outbox_messages WHERE target_snapshot_json<>'{\"channel\":\"http\"}'").get()?.n, 0);
  t.diagnostic(JSON.stringify({ late_reads: late_reads.length, quiet_notices: 0, released: released.notices.length,
    read_through, revoked_feedback: 409, new_notices: new_notices.map(n => [n.kind, n.important ?? false]), backlog: backlog.summary }));
});

test("Core Today merges only new conclusions into a cross-week recovery", { timeout: 35000 }, async t => {
  const archive_path = process.env.HRAFN_TODAY_WATCH_HISTORY;
  const archive = archive_path ? await load_chart_watch_archive_for_tests(archive_path) : undefined;
  const close = Date.UTC(2025, 10, 1, 20);
  const minute = 60000;
  const fixture = await create_http_watch_fixture_for_tests(t, { close_at_ms: close, start_before_ms: 8 * day + 20000,
    ...(archive && { candles_at: archive.get_candles_for_tests }) });
  const { db, f, post_for_tests, create_for_tests, restart_core_for_tests } = fixture;
  const today = "/v1/personal/today";
  const sample = z.object({ as_of_ms: z.int(), price: z.string() });
  const shape = z.object({ revision: z.int(), through: z.int(), items: z.array(z.object({ kind: z.string(),
    session_ref: z.uuid(), watch_ref: z.uuid().optional(), watch_purpose: z.string().optional(), watch_sample: sample.optional() })),
    notices: z.array(z.object({ id: z.int(), kind: z.string(), summary: z.string(), important: z.boolean().optional(),
      source_indices: z.array(z.int()).optional(), feedback: z.string().optional() })) });
  const get = async () => {
    const response = await f.api(today);
    assert.equal(response.status, 200);
    return shape.parse(await response.json());
  };
  const settings = { enabled: true, proactive: true, updates: true, quiet_important: true, system: false,
    morning: "20:17", evening: "21:01", weekly_day: 6, quiet_start: "19:30", quiet_end: "20:16", utc_offset: 0 };
  const check = async () => shape.parse(await post_for_tests(today, { action: "configure", revision: (await get()).revision, settings }));
  const propose = async (name: string) => {
    const ref = await create_for_tests(name);
    await post_for_tests(`/v1/sessions/${ref}`, { kind: "system_version", content: { trading_logic: "Synthetic logic",
      entry_exit_conditions: "Synthetic conditions", position_management: "Synthetic management" } });
    return ref;
  };
  const backup = await propose("Before outage");
  const before = await check();
  assert.equal(before.notices.length, 1);
  assert.equal(before.items[before.notices[0]!.source_indices![0]!]?.session_ref, backup);
  const read_through = before.notices[0]!.id;
  await post_for_tests(today, { action: "read", through: read_through });
  await restart_core_for_tests(close - 20000);
  assert.deepEqual((await get()).notices, before.notices);

  const origin = await create_chart_watch_session_for_tests(fixture, "BTC closing evidence");
  const trigger = { kind: "candle_close", instrument: "BTC", interval: "15m" };
  const condition = "Review the original 15m close";
  const register = (purpose: string) => origin.register_watch_for_tests(purpose, trigger, condition);
  const refs = await Promise.all([register("First evidence"), register("Second evidence"), register("Withdrawn evidence")]);
  const waiting = await origin.register_watch_for_tests("Waiting for the day close", { ...trigger, interval: "1d" });
  const approval = await propose("Approval while quiet");
  const sampled = db.prepare("SELECT checked_slot_ms FROM market_watch_state WHERE watch_id=?");
  const intent = db.prepare("SELECT intent_json,pinned_version_id FROM watches WHERE id=?");
  const original_intents = [...refs, waiting].map(ref => intent.get(ref));
  const advance = async (minutes: number, watches: string[]) => {
    const slot = close + minutes * minute;
    t.mock.timers.setTime(slot + 11000);
    await wait_for_for_tests(() => watches.every(ref => sampled.get(ref)?.checked_slot_ms === slot));
    return check();
  };
  const cancel = (watch_ref: string) => post_for_tests(origin.path, { kind: "cancel_watch", args: { kind: "observation", watch_ref,
    expected_revision: db.prepare("SELECT revision FROM watches WHERE id=?").get(watch_ref)?.revision, reason: "Withdraw source" } });
  const quiet = await advance(0, refs);
  assert.deepEqual(quiet.notices.map(n => n.important), [true, true]);
  assert.equal(quiet.items[quiet.notices[0]!.source_indices![0]!]?.session_ref, approval);
  await advance(15, refs);
  await cancel(refs[2]!);
  await restart_core_for_tests(close + 16 * minute);
  const recovered = await get();
  assert.equal(recovered.through, read_through);
  const [catchup] = recovered.notices;
  assert.ok(catchup);
  assert.deepEqual(recovered.notices.map(n => n.kind), ["catchup", "update", "update"]);
  assert.match(catchup.summary, /早间简报 8 次 · 晚间回顾 8 次 · 周复盘 1 次/);
  const sources = catchup.source_indices!.map(index => recovered.items[index]!);
  assert.deepEqual(new Set(sources.map(row => row.watch_ref)), new Set(refs.slice(0, 2)));
  assert.ok(recovered.items.some(row => row.watch_ref === waiting));
  const history = await f.api(`${origin.path}?desktop=1&limit=100`);
  assert.equal(history.status, 200);
  const { watches } = z.object({ watches: z.array(z.object({ watch_ref: z.uuid(), checked_slot_ms: z.int().nullable(),
    purpose: z.string(), condition: z.string().nullable() })) }).parse(await history.json());
  const as_of_ms = close + 15 * minute;
  const price = archive ? archive.data.bars["15m"].find(bar => bar.T + 1 === as_of_ms)?.c : "101";
  assert.ok(price);
  for (const row of sources) {
    assert.equal(row.session_ref, origin.session_ref);
    assert.deepEqual(row.watch_sample, { as_of_ms, price });
    assert.partialDeepStrictEqual(watches.find(w => w.watch_ref === row.watch_ref), {
      checked_slot_ms: as_of_ms, purpose: row.watch_purpose, condition,
    });
  }
  await restart_core_for_tests(close + 16 * minute + 1000);
  assert.deepEqual((await get()).notices, recovered.notices);
  await cancel(refs[0]!);
  const one_left = await get();
  assert.deepEqual(one_left.notices[0]?.source_indices?.map(i => one_left.items[i]?.watch_ref), [refs[1]]);
  await cancel(refs[1]!);
  const historical = await get();
  assert.equal(historical.notices[0]?.source_indices, undefined);
  assert.match(historical.notices[0]!.summary, /原始来源无法复核/);

  const lead = await register("Ordinary update before feedback");
  const with_update = await advance(30, [lead]);
  const ordinary = with_update.notices[0]!;
  assert.equal(ordinary.kind, "update");
  assert.equal(with_update.items[ordinary.source_indices![0]!]?.watch_ref, lead);
  await post_for_tests(today, { action: "feedback", id: ordinary.id, feedback: "irrelevant" });
  Object.assign(settings, { morning: "20:32", evening: "20:34", quiet_start: "20:31", quiet_end: "20:46" });
  const before_second_stop = await check();
  const reduced = await register("New evidence in the reduced scope");
  const reduced_intent = intent.get(reduced);
  await restart_core_for_tests(close + 44 * minute);
  assert.deepEqual((await advance(45, [lead, reduced])).notices.map(n => n.id), before_second_stop.notices.map(n => n.id));
  await restart_core_for_tests(close + 46 * minute);
  const empty = await get();
  assert.equal(empty.notices.length, with_update.notices.length + 1);
  assert.equal(empty.notices[0]?.kind, "catchup");
  assert.match(empty.notices[0]!.summary, /早间简报 1 次 · 晚间回顾 1 次 · 周复盘 1 次.*\n补报没有额外可核对的来源/);
  assert.equal(empty.notices[0]?.source_indices, undefined);
  assert.equal(empty.notices[1]?.feedback, "irrelevant");
  assert.ok(empty.items.find(row => row.watch_ref === reduced)?.watch_sample);
  assert.equal(empty.through, read_through);
  await restart_core_for_tests(close + 47 * minute);
  assert.deepEqual(await get(), empty);
  assert.deepEqual([...refs, waiting].map(ref => intent.get(ref)), original_intents);
  assert.deepEqual(intent.get(reduced), reduced_intent);
  assert.equal(db.prepare("SELECT count(*) n FROM order_attempts").get()?.n, 0);
  assert.equal(db.prepare(`SELECT count(*) n FROM outbox_messages WHERE target_snapshot_json<>'{"channel":"http"}'`).get()?.n, 0);
  t.diagnostic(JSON.stringify({ clock: "controlled Core Date", archives: archive?.data.archives ?? "synthetic candles",
    recovered: catchup.summary, source_samples: sources.map(row => row.watch_sample), after_revocation: historical.notices[0]!.summary,
    reduced: empty.notices[0]!.summary, important: quiet.notices.length, read_through, latest: empty.notices[0]!.id,
    order_attempts: 0, non_http_outbox: 0 }));
});

test("Core Today restores a merged notice's original Watch receipts after later closes", { timeout: 60000 }, async t => {
  const interval = candle_interval_ms["15m"];
  const fixture = await create_http_watch_fixture_for_tests(t, { close_at_ms: Date.UTC(2026, 4, 4), candles_at: req => [{
    s: req.coin, i: req.interval, t: req.endTime + 1 - candle_interval_ms[req.interval], T: req.endTime,
    o: "100", h: "104", l: "99", c: req.endTime + 1 === fixture.close ? "101" : "102", v: "2.3",
  }] });
  const { close, db, f, post_for_tests, restart_core_for_tests } = fixture;
  const { path, session_ref, version_ref, register_watch_for_tests } = await create_chart_watch_session_for_tests(fixture);
  const trigger = { kind: "candle_close", instrument: "BTC", interval: "15m" };
  const purpose = "Original BTC close";
  const condition = "Review the original thesis";
  const refs = [await register_watch_for_tests(purpose, trigger, condition),
    await register_watch_for_tests("Independent BTC close", trigger, "Review the independent thesis")];
  const today = "/v1/personal/today";
  const shape = z.looseObject({ revision: z.int(), more: z.boolean(), items: z.array(z.looseObject({ kind: z.string(), title: z.string(),
    detail: z.string(), session_ref: z.uuid(), stage: z.string().optional(), watch_ref: z.uuid().optional(), record_ref: z.uuid().optional(),
    watch_sample: z.object({ as_of_ms: z.int(), price: z.string() }).optional() })),
  notices: z.array(z.looseObject({ id: z.int(), kind: z.string(), summary: z.string(), feedback_available: z.boolean().optional(),
    source_indices: z.array(z.int()).optional() })) });
  type Today = z.infer<typeof shape>;
  const get = async () => {
    const res = await f.api(today);
    assert.equal(res.status, 200);
    return shape.parse(await res.json());
  };
  const settings = { enabled: true, updates: true, system: false, morning: "08:30", evening: "20:30", weekly_day: 7,
    quiet_start: "23:00", quiet_end: "00:01", utc_offset: 0 };
  const check = async () => shape.parse(await post_for_tests(today, { action: "configure", revision: (await get()).revision, settings }));
  const sampled = db.prepare("SELECT checked_slot_ms FROM market_watch_state WHERE watch_id=?");
  const advance = async (slot: number) => {
    t.mock.timers.setTime(slot + 11000);
    await wait_for_for_tests(() => refs.every(ref => sampled.get(ref)?.checked_slot_ms === slot));
    return check();
  };
  assert.deepEqual((await check()).notices, []);
  assert.deepEqual((await advance(close)).notices, []);
  await restart_core_for_tests(close + 60000);
  const published = await get();
  const [notice] = published.notices;
  assert.ok(notice);
  assert.equal(notice.kind, "update");
  assert.match(notice.summary, /本次新增 2 条可复核进展/);
  const sources = (view: Today, id = notice.id) => view.notices.find(n => n.id === id)?.source_indices?.map(i => view.items[i]!);
  const original = new Map(z.array(z.object({ id: z.uuid(), watch_ref: z.uuid(), price: z.string(), as_of_ms: z.int() })).parse(db.prepare(`
    SELECT id, scope_json->>'watch_ref' watch_ref, content_json->>'$.sample.candles[0].close' price,
      content_json->>'$.query.as_of_ms' as_of_ms FROM context_records WHERE source=? AND source_revision=?
      AND scope_json->>'system_version_ref'=? AND content_json->>'disposition'='triggered'`)
    .all(market_watch_source, String(close), String(version_ref))).map(row => [row.watch_ref, row]));
  assert.deepEqual(new Set(original.keys()), new Set(refs));
  for (const row of original.values()) assert.deepEqual([row.as_of_ms, row.price], [close, "101"]);
  assert.deepEqual(new Set(sources(published)?.map(row => row.watch_ref)), new Set(refs));

  const next_slot = close + interval;
  const later = await advance(next_slot);
  assert.deepEqual(later.notices.map(n => n.id), [notice.id + 1, notice.id]);
  assert.match(later.notices[0]!.summary, /本次新增 2 条可复核进展/);
  assert.deepEqual(sources(later, notice.id + 1)?.map(row => row.watch_sample), Array(2).fill({ as_of_ms: next_slot, price: "102" }));
  const expect_history = (view: Today, expected: string[]) => {
    const rows = sources(view) ?? [];
    assert.deepEqual(new Set(rows.map(row => row.watch_ref)), new Set(expected), view.notices.find(n => n.id === notice.id)?.summary);
    assert.equal(rows.length, expected.length);
    for (const row of rows) {
      const receipt = original.get(row.watch_ref!)!;
      assert.partialDeepStrictEqual(row, { session_ref, kind: "watch", record_ref: receipt.id,
        watch_sample: { as_of_ms: receipt.as_of_ms, price: receipt.price } });
      assert.equal(row.stage, undefined);
      assert.equal(row.watch_revision, undefined);
      assert.match(row.title, /历史观察/);
      assert.match(row.detail, /2026-05-04T00:00:00\.000Z/);
    }
  };
  expect_history(later, refs);
  assert.match(later.notices[1]!.summary, /历史通知/);
  assert.equal(later.notices[1]!.feedback_available, false);
  assert.ok(later.items.slice(0, 2).every(row => row.watch_sample?.as_of_ms === next_slot));
  assert.equal(later.items.length, 4);
  assert.equal(later.more, false);
  assert.equal(later.watch_samples, undefined);
  assert.equal(later.historical_watches, undefined);
  assert.equal(later.notices[1]!.watches, undefined);
  const saved_state = z.object({ notices: z.array(z.object({ id: z.int(), watches: z.array(z.object({ key: z.hash("sha256"),
    source: z.strictObject({ watch_ref: z.uuid(), record_ref: z.uuid(), as_of_ms: z.int(), registration: z.hash("sha256") }),
  })).optional() })) }).parse(JSON.parse(await readFile(`${f.db}.briefings.json`, "utf8")));
  assert.deepEqual(new Set(saved_state.notices.find(n => n.id === notice.id)?.watches?.map(({ source }) => source.record_ref)),
    new Set([...original.values()].map(row => row.id)));
  await restart_core_for_tests(next_slot + 12000);
  const restored = await get();
  expect_history(restored, refs);
  assert.deepEqual(restored.notices, later.notices);
  const feedback = { action: "feedback", id: notice.id, feedback: "irrelevant" };
  assert.equal((await f.api(today, { method: "POST", body: feedback })).status, 409);
  assert.equal((await f.api(today, { authorized: false })).status, 401);
  assert.equal((await f.api(today, { method: "POST", body: feedback, authorized: false })).status, 401);

  const first = sources(later, notice.id + 1)?.[0]?.watch_ref;
  assert.ok(first);
  const sibling = refs.find(ref => ref !== first)!;
  const invalidated = saved_state.notices.find(n => n.id === notice.id + 1)?.watches?.find(({ source }) => source.watch_ref === first)?.source;
  assert.ok(invalidated);
  assert.equal(db.prepare(`INSERT INTO context_records (id,kind,session_id,supersedes_id,scope_json,source,revision,
    content_json,schema_version,created_at) SELECT ?,'correction',session_id,id,scope_json,'test',revision+1,'{}',1,?
    FROM context_records WHERE id=?`).run(randomUUID(), Date.now(), invalidated.record_ref).changes, 1);
  const corrected = await get();
  expect_history(corrected, refs);
  assert.deepEqual(sources(corrected, notice.id + 1)?.map(row => [row.watch_ref, row.watch_sample]),
    [[sibling, { as_of_ms: next_slot, price: "102" }]]);
  assert.equal(corrected.notices.find(n => n.id === notice.id + 1)?.feedback_available, false);
  assert.equal((await f.api(today, { method: "POST", body: { ...feedback, id: notice.id + 1 } })).status, 409);

  const control = (kind: string, watch_ref: string) => post_for_tests(path, { kind, args: { kind: "observation", watch_ref,
    expected_revision: db.prepare("SELECT revision FROM watches WHERE id=?").get(watch_ref)?.revision,
    reason: "Verify source withdrawal" } });
  assert.equal((await control("cancel_watch", first)).state, "cancelled");
  const replacement = first === refs[0] ? await register_watch_for_tests(purpose, trigger, condition)
    : await register_watch_for_tests("Independent BTC close", trigger, "Review the independent thesis");
  const remaining = await get();
  expect_history(remaining, [sibling]);
  assert.match(remaining.notices.find(n => n.id === notice.id)!.summary, /仅部分来源可复核/);
  assert.ok(remaining.items.some(row => row.watch_ref === replacement));
  assert.equal((await control("pause_watch", sibling)).state, "paused");
  expect_history(await get(), []);
  assert.equal((await control("resume_watch", sibling)).state, "resumed");
  expect_history(await get(), []);
  assert.equal(db.prepare("SELECT count(*) n FROM order_attempts").get()?.n, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM outbox_messages WHERE target_snapshot_json<>'{\"channel\":\"http\"}'").get()?.n, 0);
  t.diagnostic(JSON.stringify({ original: [...original.values()], history_after_restart: 2, history_after_cancel: 1,
    history_after_resume: 0, stale_feedback: 409, order_attempts: 0, non_http_outbox: 0 }));
});

test("Core Today does not substitute a lookalike Watch in a recovered briefing", { timeout: 60000 }, async t => {
  const fixture = await create_http_watch_fixture_for_tests(t, { close_at_ms: Date.UTC(2026, 4, 4, 20),
    start_before_ms: 20 * 60000, core_ready_ms: 20000 });
  const { close, db, f, post_for_tests, restart_core_for_tests } = fixture;
  const { path, register_watch_for_tests } = await create_chart_watch_session_for_tests(fixture);
  const today = "/v1/personal/today";
  const history = async () => {
    const res = await f.api(`${path}?desktop=1&limit=100`);
    assert.equal(res.status, 200);
    return z.object({ watches: z.array(z.object({ watch_ref: z.uuid(), purpose: z.string(), condition: z.string() })) })
      .parse(await res.json()).watches;
  };
  const shape = z.object({ through: z.int(), items: z.array(z.object({ watch_ref: z.uuid(), title: z.string(), detail: z.string() })),
    notices: z.array(z.object({ id: z.int(), kind: z.string(), summary: z.string(), source_indices: z.array(z.int()).optional(),
      feedback: z.string().optional() })) });
  const get = async () => {
    const res = await f.api(today);
    assert.equal(res.status, 200);
    return shape.parse(await res.json());
  };
  const sources = (inbox: z.infer<typeof shape>) => inbox.notices[0]?.source_indices?.map(i => inbox.items[i]!.watch_ref);
  const settings = { enabled: true, proactive: true, updates: true, system: false, quiet_important: true,
    morning: "19:46", evening: "20:30", weekly_day: 7, quiet_start: "19:45", quiet_end: "19:50", utc_offset: 0 };
  const trigger = { kind: "candle_close", instrument: "BTC", interval: "1d" };
  const first = await register_watch_for_tests("Original daily close", trigger, "Review the original thesis");
  const sibling = await register_watch_for_tests("Second daily close", trigger, "Review an independent thesis");
  assert.deepEqual(shape.parse(await post_for_tests(today, { action: "configure", settings, revision: 0 })).notices, []);
  await restart_core_for_tests(close - 13 * 60000);
  assert.deepEqual((await get()).notices, []);
  await restart_core_for_tests(close - 10 * 60000);
  const released = await get();
  assert.deepEqual(released.notices.map(({ id, kind }) => [id, kind]), [[1, "morning"]]);
  assert.deepEqual(new Set(sources(released)), new Set([first, sibling]));
  const [a, b] = released.items;
  assert.deepEqual([a?.title, a?.detail], [b?.title, b?.detail]);
  await post_for_tests(today, { action: "feedback", id: 1, feedback: "useful" });
  await post_for_tests(today, { action: "read", through: 1 });
  await post_for_tests(path, { kind: "cancel_watch", args: { kind: "observation", watch_ref: first,
    expected_revision: db.prepare("SELECT revision FROM watches WHERE id=?").get(first)?.revision, reason: "Source withdrawn" } });
  const replacement = await register_watch_for_tests("Replacement daily close", trigger, "Review a new thesis");
  await restart_core_for_tests(close - 9 * 60000);
  const restored = await get();
  assert.deepEqual(new Set(restored.items.map(row => row.watch_ref)), new Set([sibling, replacement]));
  const original = (await history()).find(row => row.watch_ref === sibling);
  assert.deepEqual(original, { watch_ref: sibling, purpose: "Second daily close", condition: "Review an independent thesis" });
  t.diagnostic(JSON.stringify({ clock: "controlled Core Date", original_sources: sources(released), withdrawn: first, sibling,
    replacement, restored_sources: sources(restored), original, notices: restored.notices, through: restored.through,
    order_attempts: db.prepare("SELECT count(*) n FROM order_attempts").get()?.n,
    non_http_outbox: db.prepare(`SELECT count(*) n FROM outbox_messages WHERE target_snapshot_json<>'{"channel":"http"}'`).get()?.n }));
  assert.deepEqual(sources(restored), [sibling]);
  assert.match(restored.notices[0]!.summary, /仅部分来源可复核/);
  assert.deepEqual(restored.notices.map(({ id, kind, feedback }) => [id, kind, feedback]), [[1, "morning", "useful"]]);
  assert.equal(restored.through, 1);
  assert.equal(db.prepare("SELECT count(*) n FROM order_attempts").get()?.n, 0);
  assert.equal(db.prepare(`SELECT count(*) n FROM outbox_messages WHERE target_snapshot_json<>'{"channel":"http"}'`).get()?.n, 0);
});

test("Core Today widens repeated feedback across restart while keeping important and scheduled changes visible", { timeout: 30000 }, async t => {
  const fixture = await create_http_watch_fixture_for_tests(t, { close_at_ms: Date.UTC(2026, 4, 4) });
  const { close, db, f, create_for_tests, post_for_tests, restart_core_for_tests } = fixture;
  const { register_watch_for_tests } = await create_chart_watch_session_for_tests(fixture);
  const watch = await register_watch_for_tests("Daily close", { kind: "candle_close", instrument: "BTC", interval: "1d" });
  const read_watch = db.prepare("SELECT intent_json,pinned_version_id FROM watches WHERE id=?");
  const original = read_watch.get(watch);
  const today = "/v1/personal/today";
  const shape = z.object({ items: z.array(z.looseObject({ watch_ref: z.uuid().optional() })), notices: z.array(z.object({
    id: z.int(), kind: z.string(), summary: z.string(), important: z.boolean().optional() })) });
  const settings = { enabled: true, updates: true, quiet_important: true, system: false, morning: "00:01", evening: "20:30",
    weekly_day: 7, quiet_start: "23:00", quiet_end: "00:00", utc_offset: 0 };
  let revision = 0;
  const check = async () => shape.parse(await post_for_tests(today, { action: "configure", settings, revision: revision++ }));
  const ordinary = (result: z.infer<typeof shape>) => result.notices.filter(n => n.kind === "update" && !n.important);
  const feedback = (id: number, value = "irrelevant") => post_for_tests(today, { action: "feedback", id, feedback: value });
  const sampled = db.prepare("SELECT checked_slot_ms FROM market_watch_state WHERE watch_id=?");
  async function advance(days: number) {
    const slot = close + days * day;
    const now = Date.now();
    const morning = Math.floor(now / day) * day + 60000;
    if (now <= morning && morning < slot - 20000) {
      // Run the morning check before jumping ahead when Core stayed online.
      t.mock.timers.setTime(morning);
      await check();
    }
    t.mock.timers.setTime(slot - 20000);
    await check();
    t.mock.timers.setTime(slot + 11000);
    await wait_for_for_tests(() => sampled.get(watch)?.checked_slot_ms === slot);
    return check();
  }
  assert.deepEqual(ordinary(await check()), []);
  const [first] = ordinary(await advance(0));
  assert.ok(first);
  await feedback(first.id);
  t.mock.timers.setTime(close + 60000);
  await feedback(first.id); // retrying the same choice must neither extend nor increase it
  const second_day = ordinary(await advance(1));
  assert.equal(second_day.length, 2);
  const second = second_day[0]!;
  await feedback(second.id);
  await restart_core_for_tests(close + day + 60000);
  const pending = await create_for_tests("Important while quiet");
  await post_for_tests(`/v1/sessions/${pending}`, { kind: "system_version", content: { trading_logic: "Synthetic logic",
    entry_exit_conditions: "Synthetic conditions", position_management: "Synthetic management" } });
  t.mock.timers.setTime(close + 2 * day - 20000);
  const quiet = await check();
  const important = quiet.notices.filter(n => n.important);
  assert.equal(important.length, 1);
  assert.match(important[0]!.summary, /Important while quiet · 待确认/);
  const reduced = await advance(2);
  assert.deepEqual(ordinary(reduced).map(n => n.id), second_day.map(n => n.id));
  assert.equal(reduced.items.filter(row => row.watch_ref === watch && String(row.detail).includes("最近采样已触发")).length, 1);
  t.mock.timers.setTime(close + 2 * day + 60000);
  const scheduled = await check();
  assert.match(scheduled.notices[0]!.summary, /观察 1/);
  assert.deepEqual(scheduled.notices.filter(n => n.important), important);
  assert.equal((await f.api(today, { method: "POST", body: { action: "feedback", id: second.id, feedback: "useful" } })).status, 409);
  const third = ordinary(await advance(3));
  assert.equal(third.length, 3);
  await feedback(third[0]!.id);
  await restart_core_for_tests(close + 3 * day + 60000);
  for (const days of [4, 6]) {
    assert.deepEqual(ordinary(await advance(days)).map(n => n.id), third.map(n => n.id));
  }
  await restart_core_for_tests(close + 9 * day - 20000);
  const after_outage = await advance(9);
  assert.deepEqual(ordinary(after_outage).map(n => n.id), third.map(n => n.id));
  assert.equal(after_outage.notices[0]?.kind, "catchup");
  assert.match(after_outage.notices[0]!.summary, /早间简报 3 次 · 晚间回顾 3 次 · 周复盘 1 次/);
  const fourth = ordinary(await advance(10));
  assert.equal(fourth.length, 4);
  await feedback(fourth[0]!.id);
  await feedback(fourth[0]!.id, "useful");
  const restored = ordinary(await advance(11));
  assert.equal(restored.length, 5);
  assert.deepEqual(read_watch.get(watch), original);
  assert.equal(db.prepare("SELECT count(*) n FROM order_attempts").get()?.n, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM outbox_messages WHERE target_snapshot_json<>'{\"channel\":\"http\"}'").get()?.n, 0);
  t.diagnostic(JSON.stringify({ ordinary_totals: [1, second_day.length, ordinary(reduced).length, third.length,
    ordinary(after_outage).length, fourth.length, restored.length], seven_day_reduction_checks: [4, 6, 9],
    missed_while_offline: [3, 3, 1], important_while_quiet: important.length, scheduled_observations: 1, old_feedback: 409 }));
});

test("Core Today follows new conclusions without enabling scheduled briefings", { timeout: 30000 }, async t => {
  const close = Date.UTC(2026, 4, 4);
  const fixture = await create_http_watch_fixture_for_tests(t, { close_at_ms: close, candles_at: ({ coin, interval, endTime }) => [{
    s: coin, i: interval, t: endTime + 1 - candle_interval_ms[interval], T: endTime, o: "100", h: "103", l: "99",
    c: endTime < close + hour - 1 ? "101" : "102", v: "1",
  }] });
  const { db, f, post_for_tests, create_for_tests, restart_core_for_tests } = fixture;
  const { path, register_watch_for_tests } = await create_chart_watch_session_for_tests(fixture);
  const today = "/v1/personal/today";
  const shape = z.object({ revision: z.int(), checked_at_ms: z.int().nullable(),
    settings: z.looseObject({ enabled: z.literal(false), proactive: z.boolean().optional() }),
    items: z.array(z.looseObject({ kind: z.string(), watch_ref: z.uuid().optional() })),
    notices: z.array(z.object({ id: z.int(), kind: z.literal("update"), summary: z.string(), important: z.boolean().optional(),
      feedback_available: z.boolean(), source_indices: z.array(z.int()).optional() })) });
  const get = async () => {
    const response = await f.api(today);
    assert.equal(response.status, 200);
    return shape.parse(await response.json());
  };
  const settings = { enabled: false, proactive: true, updates: true, system: false, morning: "00:05", evening: "00:40",
    weekly_day: 1, quiet_start: "23:00", quiet_end: "00:01", utc_offset: 0, quiet_important: false };
  const check = async () => shape.parse(await post_for_tests(today, { action: "configure", settings, revision: (await get()).revision }));
  const feedback = async (id: number, value: string) => shape.parse(await post_for_tests(today, { action: "feedback", id, feedback: value }));
  const sampled = db.prepare("SELECT checked_slot_ms FROM market_watch_state WHERE watch_id=?");
  const unchanged_intent = db.prepare("SELECT intent_json,pinned_version_id FROM watches WHERE id=?");
  const move_to_sample = async (minutes: number, refs: string[]) => {
    const slot = close + minutes * 60000;
    t.mock.timers.setTime(slot + 11000);
    await wait_for_for_tests(() => refs.every(ref => sampled.get(ref)?.checked_slot_ms === slot));
    return check();
  };
  const sources = (result: z.infer<typeof shape>, notice: z.infer<typeof shape>["notices"][number]) =>
    notice.source_indices?.map(index => result.items[index]);
  const btc = await register_watch_for_tests("Original BTC evidence", { kind: "candle_close", instrument: "BTC", interval: "1h" });
  const original = unchanged_intent.get(btc);
  assert.deepEqual((await check()).notices, []);
  assert.deepEqual((await move_to_sample(0, [btc])).notices, []);
  await restart_core_for_tests(close + 60000);
  const released = await get();
  assert.equal(released.notices.length, 1);
  const [first] = released.notices;
  assert.ok(first?.feedback_available);
  assert.deepEqual(sources(released, first)?.map(row => row?.watch_ref), [btc]);
  assert.match((await feedback(first.id, "irrelevant")).notices[0]!.summary, /降频至 .* UTC/);

  const btc2 = await register_watch_for_tests("Reduced BTC conclusion", { kind: "candle_close", instrument: "BTC", interval: "15m" });
  const eth = await register_watch_for_tests("Unrelated ETH conclusion", { kind: "candle_close", instrument: "ETH", interval: "15m" });
  const reduced = await move_to_sample(15, [btc2, eth]);
  assert.equal(reduced.notices.length, 2);
  const [unrelated] = reduced.notices;
  assert.ok(unrelated);
  assert.deepEqual(sources(reduced, unrelated)?.map(row => row?.watch_ref), [eth]);
  assert.equal(unrelated.feedback_available, true);
  await post_for_tests(path, { kind: "cancel_watch", args: { kind: "observation", watch_ref: eth, reason: "Withdraw ETH evidence",
    expected_revision: db.prepare("SELECT revision FROM watches WHERE id=?").get(eth)?.revision } });
  const revoked = await get();
  assert.doesNotMatch(JSON.stringify(revoked), /ETH/);
  assert.equal(revoked.notices.find(n => n.id === unrelated.id)?.feedback_available, false);
  assert.equal((await f.api(today, { method: "POST", body: { action: "feedback", id: unrelated.id, feedback: "irrelevant" } })).status, 409);
  assert.match(String(reduced.items.find(row => row.watch_ref === btc2)?.detail), /最近采样已触发/);
  assert.match((await feedback(first.id, "useful")).notices.find(n => n.id === first.id)!.summary, /首次 24 小时/);
  const btc3 = await register_watch_for_tests("Restored BTC conclusion", { kind: "candle_close", instrument: "BTC", interval: "15m" });
  const restored = await move_to_sample(30, [btc2, btc3]);
  assert.equal(restored.notices.length, 3);
  assert.deepEqual(sources(restored, restored.notices[0]!)?.map(row => row?.watch_ref), [btc3]);
  const same_conclusion = await move_to_sample(60, [btc, btc2, btc3]);
  assert.equal(same_conclusion.notices.length, 3);
  assert.match(String(same_conclusion.items.find(row => row.watch_ref === btc)?.detail), /最近采样已触发 · 102 · .*T01:00:00/);
  await restart_core_for_tests(close + 61 * 60000);
  assert.deepEqual((await get()).notices.map(n => n.id), same_conclusion.notices.map(n => n.id));


  Object.assign(settings, { updates: false, quiet_important: true, quiet_start: "01:02", quiet_end: "02:00" });
  await check();
  const approval = await create_for_tests("Approval while ordinary updates are off");
  await post_for_tests(`/v1/sessions/${approval}`, { kind: "system_version", content: { trading_logic: "Synthetic logic",
    entry_exit_conditions: "Synthetic conditions", position_management: "Synthetic management" } });
  await restart_core_for_tests(close + 63 * 60000);
  const important = await get();
  assert.equal(important.notices.length, 4);
  assert.equal(important.notices[0]?.important, true);
  assert.deepEqual(sources(important, important.notices[0]!)?.map(row => row?.kind), ["approval"]);
  assert.match((await feedback(important.notices[0]!.id, "irrelevant")).notices[0]!.summary, /重要变化仍按静默设置提醒/);
  settings.proactive = false;
  const stopped = await check();
  assert.equal(stopped.checked_at_ms, null);
  await restart_core_for_tests(close + 62 * hour, { wait_for_today: false });
  assert.deepEqual((await get()).notices.map(n => n.id), stopped.notices.map(n => n.id));
  assert.equal((await get()).checked_at_ms, null);
  assert.deepEqual(unchanged_intent.get(btc), original);
  assert.equal(db.prepare("SELECT count(*) n FROM order_attempts").get()?.n, 0);
  assert.equal(db.prepare(`SELECT count(*) n FROM outbox_messages WHERE target_snapshot_json<>'{"channel":"http"}'`).get()?.n, 0);
  t.diagnostic(JSON.stringify({ quiet: 0, released: 1, other_topic: 1, reduced_btc: 0, restored_btc: 1,
    repeated_conclusions: 0, revoked_feedback: 409, important_approval: 1, scheduled: 0, stopped: true }));
});

test("Core Today undoes persisted feedback without reviving its source or suppressing important changes", { timeout: 30000 }, async t => {
  const fixture = await create_http_watch_fixture_for_tests(t);
  const { close, db, f, post_for_tests, restart_core_for_tests } = fixture;
  const first = await create_chart_watch_session_for_tests(fixture, "First feedback source");
  const second = await create_chart_watch_session_for_tests(fixture, "Second feedback source");
  const trigger = { kind: "candle_close", instrument: "BTC", interval: "15m" };
  const first_watch = await first.register_watch_for_tests("First BTC close", trigger);
  const today = "/v1/personal/today";
  const shape = z.object({ items: z.array(z.object({ session_ref: z.uuid(), kind: z.string(), watch_ref: z.uuid().optional(),
    view_ref: z.uuid().optional(), watch_sample: z.object({ as_of_ms: z.int() }).optional() })),
  notices: z.array(z.object({ id: z.int(), kind: z.string(), important: z.boolean().optional(), feedback: z.string().optional(),
    feedback_revision: z.int().optional(), feedback_available: z.boolean().optional(), source_indices: z.array(z.int()).optional() })) });
  const settings = { enabled: true, updates: true, system: false, quiet_important: true, morning: "08:30", evening: "20:30",
    weekly_day: 7, quiet_start: "00:20", quiet_end: "00:25", utc_offset: 0 };
  let revision = 0;
  const post = async (body: object) => shape.parse(await post_for_tests(today, body));
  const check = () => post({ action: "configure", settings, revision: revision++ });
  const feedback = (id: number) => post({ action: "feedback", id, feedback: "irrelevant" });
  const source = (result: z.infer<typeof shape>, id: number) => result.notices.find(n => n.id === id)?.source_indices
    ?.map(i => result.items[i]);
  const ordinary = (result: z.infer<typeof shape>) => result.notices.filter(n => n.kind === "update" && !n.important);
  const sampled = db.prepare("SELECT count(*) n FROM market_watch_state WHERE checked_slot_ms=?");
  async function advance(minutes: number, count: number) {
    const slot = close + minutes * 60000;
    t.mock.timers.setTime(slot + 11000);
    await wait_for_for_tests(() => sampled.get(slot)?.n === count);
    return check();
  }
  const get = async () => {
    const response = await f.api(today);
    assert.equal(response.status, 200);
    return shape.parse(await response.json());
  };
  assert.deepEqual((await check()).notices, []);
  const initial = await advance(0, 1);
  const [first_notice] = ordinary(initial);
  assert.ok(first_notice);
  assert.deepEqual(source(initial, first_notice.id)?.map(item => item?.watch_ref), [first_watch]);
  const saved = await feedback(first_notice.id);
  assert.partialDeepStrictEqual(saved.notices[0], { id: first_notice.id, feedback: "irrelevant", feedback_revision: 1 });
  const second_watch = await second.register_watch_for_tests("Second BTC close", trigger);
  const intents = () => db.prepare("SELECT id, intent_json, pinned_version_id FROM watches ORDER BY id").all();
  const original_intents = intents();
  await restart_core_for_tests(close + 60000);
  const reloaded = await get();
  assert.equal(reloaded.notices.length, 1);
  assert.partialDeepStrictEqual(reloaded.notices[0], { id: first_notice.id, feedback: "irrelevant", feedback_revision: 1 });
  assert.deepEqual(source(reloaded, first_notice.id), source(saved, first_notice.id));

  const reduced = await advance(15, 2);
  const [second_notice, historical] = ordinary(reduced);
  assert.ok(second_notice && historical);
  assert.equal(historical.id, first_notice.id);
  assert.equal(historical.feedback_available, false);
  assert.equal(source(reduced, first_notice.id), undefined);
  assert.deepEqual(source(reduced, second_notice.id)?.map(item => [item?.session_ref, item?.watch_ref]), [[second.session_ref, second_watch]]);
  assert.equal(reduced.items.find(item => item.watch_ref === first_watch)?.watch_sample?.as_of_ms, close + 15 * 60000);
  await feedback(second_notice.id);
  const stale_edit = { action: "feedback", id: first_notice.id, feedback: "useful" };
  assert.equal((await f.api(today, { method: "POST", body: stale_edit })).status, 409);

  settings.updates = false;
  await check();
  t.mock.timers.setTime(close + 21 * 60000);
  const pending = z.object({ approve: z.object({ args: z.object({ view_ref: z.uuid() }) }) }).parse(await post_for_tests(first.path, {
    kind: "arrangement", arrangement: { judgment: "Pending review", capital: "No capital", risk: "No order" },
  }));
  await restart_core_for_tests(close + 22 * 60000);
  const quiet = await get();
  const important = quiet.notices.filter(n => n.important);
  assert.equal(important.length, 1);
  assert.deepEqual(source(quiet, important[0]!.id)?.map(item => [item?.session_ref, item?.kind, item?.view_ref]),
    [[first.session_ref, "approval", pending.approve.args.view_ref]]);
  const before_undo_ids = quiet.notices.map(n => n.id);
  const undo = { action: "undo_feedback", id: first_notice.id, feedback_revision: saved.notices[0]!.feedback_revision };
  assert.equal((await f.api(today, { method: "POST", body: undo, authorized: false })).status, 401);
  const undone = await post(undo);
  assert.deepEqual(undone.notices.map(n => n.id), before_undo_ids);
  assert.equal(undone.notices.find(n => n.id === first_notice.id)?.feedback, undefined);
  assert.equal(source(undone, first_notice.id), undefined);
  assert.equal(undone.notices.find(n => n.id === second_notice.id)?.feedback, "irrelevant");
  assert.equal((await f.api(today, { method: "POST", body: undo })).status, 409);
  settings.updates = true;
  await check();
  await restart_core_for_tests(close + 26 * 60000);
  assert.deepEqual((await get()).notices, undone.notices);

  const restored = await advance(30, 2);
  assert.deepEqual(ordinary(restored).slice(1).map(n => n.id), [second_notice.id, first_notice.id]);
  const [latest] = ordinary(restored);
  assert.ok(latest && latest.id > important[0]!.id);
  assert.deepEqual(source(restored, latest.id)?.map(item => [item?.session_ref, item?.watch_ref]), [[first.session_ref, first_watch]]);
  assert.equal(restored.items.find(item => item.watch_ref === second_watch)?.watch_sample?.as_of_ms, close + 30 * 60000);
  for (const [origin, watch_ref] of [[first, first_watch], [second, second_watch]] as const) {
    const history = await f.api(`${origin.path}?desktop=1&limit=100`);
    assert.equal(history.status, 200);
    const { watches } = z.object({ watches: z.array(z.object({ watch_ref: z.uuid() })) }).parse(await history.json());
    assert.deepEqual(watches.map(w => w.watch_ref), [watch_ref]);
  }
  assert.deepEqual(intents(), original_intents);
  assert.equal(db.prepare("SELECT count(*) n FROM model_calls").get()?.n, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM order_attempts").get()?.n, 0);
  assert.equal(db.prepare(`SELECT count(*) n FROM outbox_messages WHERE target_snapshot_json<>'{"channel":"http"}'`).get()?.n, 0);
  t.diagnostic(JSON.stringify({ clock: "simulated Date", scope: { first: first.session_ref, second: second.session_ref },
    new_ordinary_by_close: ["first", "second", "first"], important_in_quiet_with_ordinary_off: important.length,
    stale_new_feedback: 409, undo: 200, stale_undo: 409, model_calls: 0, order_attempts: 0, non_http_outbox: 0 }));
});

const combo_interval = candle_interval_ms["15m"];
const combo_trigger = { kind: "candle_close_all", interval: "15m", conditions: {
  BTC: { operator: "gt", price: "100" }, ETH: { operator: "lte", price: "10" },
} };

// The reference request stays independent of Core. Retry only a reset before a response,
// keeping the same public query, cutoff and five-second deadline across both attempts.
async function reference_candles_for_tests(req: { coin: string; interval: string; startTime: number; endTime: number }) {
  const signal = AbortSignal.timeout(5000);
  const body = JSON.stringify({ type: "candleSnapshot", req });
  const read = () => fetch("https://api.hyperliquid.xyz/info", { method: "POST", credentials: "omit", redirect: "error",
    headers: { "content-type": "application/json" }, signal, body });
  try {
    return await read();
  } catch (error) {
    if (signal.aborted || !(error instanceof TypeError) || !(error.cause instanceof Error)
      || !("code" in error.cause) || error.cause.code !== "ECONNRESET") throw error;
    return read();
  }
}

for (const live of [false, true]) test(`BTC/ETH same-close Watch through HTTP and Core (${live ? "public candles" : "simulated closes"})`,
  { timeout: 45_000, skip: live && !process.env.HRAFN_VERIFY_PUBLIC_WATCH }, async t => {
  const public_cutoff = Math.floor(Date.now() / combo_interval) * combo_interval - combo_interval;
  const reads: [string, number][] = [];
  const fixture = await create_http_watch_fixture_for_tests(t, live ? { public_candles: true, close_at_ms: public_cutoff }
    : { candles_at: ({ coin, interval, endTime }) => {
      const cutoff = endTime + 1;
      reads.push([coin, cutoff]);
      const index = (cutoff - close) / combo_interval;
      const bar = (end: number, price: string) => ({ s: coin, i: interval, t: end - combo_interval, T: end - 1,
        o: price, h: price, l: price, c: price, v: "1" });
      const matching = coin === "BTC" ? "100.0000000000000000001" : "10";
      const previous = bar(cutoff - combo_interval, coin === "ETH" && index === 2 ? "10" : matching);
      const forming = bar(cutoff + combo_interval, matching);
      if (coin === "ETH" && index === 2) return [previous, forming];
      return [previous, bar(cutoff, coin === "BTC" && index === 1 ? "100" : coin === "ETH" && index === 0 ? "11" : matching), forming];
    } });
  const { close, db, f, llm, post_for_tests, start_agent_for_tests, restart_core_for_tests } = fixture;
  const { path, session_ref, version_ref, get_follow_up_for_tests, get_delivery_for_tests } = await create_chart_watch_session_for_tests(fixture);
  const prices = live ? await Promise.all((["BTC", "ETH"] as const).map(async coin => {
    const response = await reference_candles_for_tests({ coin, interval: "15m", startTime: close - combo_interval, endTime: close - 1 });
    assert.equal(response.status, 200);
    const bars = z.array(z.object({ s: z.literal(coin), i: z.literal("15m"), t: z.int(), T: z.int(), c: z.string() })).parse(await response.json());
    const bar = bars.find(bar => bar.t === close - combo_interval && bar.T === close - 1);
    assert.ok(bar, `${coin} is missing public cutoff ${close}`);
    return bar.c;
  })) : ["100.0000000000000000001", "10"];
  const [btc, eth] = prices;
  assert.ok(btc && eth);
  const trigger = live ? { ...combo_trigger, conditions: { BTC: { operator: "gte", price: btc }, ETH: { operator: "lte", price: eth } } } : combo_trigger;
  const draft = { kind: "observation", purpose: "BTC 与 ETH 同一根 15 分钟 K 线同时满足才提醒", trigger };
  const text = `请观察 BTC 和 ETH，只有同一个已收盘的 15 分钟周期里，BTC 收盘${live ? "不低于" : "高于"} ${live ? btc : "100"}，且 ETH 收盘不高于 ${eth} 时才叫我。`;
  const input = await f.api(`/v1/messages?scope=session:${session_ref}`, { method: "POST", id: randomUUID(), body: { text } });
  assert.equal(input.status, 201);
  const { event_ref } = z.object({ event_ref: z.uuid() }).parse(await input.json());
  start_agent_for_tests();
  const start = await llm.next(0);
  assert.match(JSON.stringify(start.body.messages), /同一个已收盘/);
  assert.ok(start.body.tools.some(tool => tool.name === "register_watch"));
  assert.match(JSON.stringify(session_tools.find(tool => tool.name === "register_watch")), /candle_close_all/);
  const args = { kind: "create", draft };
  start.send([tool("combo", "register_watch", args), tool("combo-retry", "register_watch", args)]);
  const saved = await llm.next(1);
  const receipt = get_tool_result_for_tests(saved, "combo");
  assert.equal(receipt.error, false);
  assert.deepEqual(get_tool_result_for_tests(saved, "combo-retry"), receipt);
  const { watch_ref } = z.object({ watch_ref: z.uuid(), registration: z.literal("pending") }).parse(receipt.value);
  saved.send([{ type: "text", text: "组合观察已提交注册。" }], "end_turn");
  const state = (ref = watch_ref) => db.prepare(`SELECT status,revision,trigger_generation,registration_json->>'$.input_ref' source
    FROM watches WHERE id=?`).get(ref);
  await wait_for_for_tests(() => state()?.status === "active"
    && db.prepare("SELECT semantic_status FROM inbox_events WHERE id=?").get(event_ref)?.semantic_status === "processed");
  assert.equal(state()?.source, event_ref);
  assert.equal(db.prepare("SELECT count(*) n FROM watches").get()?.n, 1);
  const checks = (ref = watch_ref) => db.prepare(`SELECT id,observed_at,content_json->>'disposition' disposition,content_json
    FROM context_records WHERE source=? AND scope_json->>'watch_ref'=? ORDER BY created_at`).all(market_watch_source, ref);
  const events = () => db.prepare("SELECT count(*) n FROM inbox_events WHERE source=?").get(market_watch_source)?.n;
  const sample_at = (slot: number) => t.mock.timers.setTime(slot + 11_000);
  let hit = close;
  if (!live) {
    for (const [index, expected] of ["not_matched", "not_matched", "unknown"].entries()) {
      sample_at(close + index * combo_interval);
      await wait_for_for_tests(() => checks().length === index + 1, 7000);
      assert.equal(checks().at(-1)?.disposition, expected);
      assert.equal(events(), 0);
    }
    const missing = JSON.parse(String(checks().at(-1)?.content_json));
    assert.equal(missing.sample.legs[1].sample.status, "unknown");
    const missing_slot = close + 2 * combo_interval;
    assert.deepEqual(reads.filter(([, slot]) => slot === missing_slot).map(([coin]) => coin), ["BTC", "ETH", "ETH"]);
    hit += 3 * combo_interval;
  }
  sample_at(hit);
  const review = await llm.next(2);
  assert.match(review.body.system, /candle_close_all/);
  const { inputs } = JSON.parse(z.string().parse(review.body.messages[0]?.content));
  const { input_ref, event } = z.array(watch_input).parse(inputs.filter((input: { active: boolean }) => input.active))[0]!;
  assert.equal(event.checks.length, 1);
  const check = event.checks[0];
  assert.equal(check?.watch_ref, watch_ref);
  assert.equal(check?.record_ref, checks().at(-1)?.id);
  assert.deepEqual(z.object({ legs: z.array(z.object({ sample: z.object({ instrument: z.string(), network: z.string(),
    candles: z.array(z.object({ close: z.string(), close_time_utc: z.string() })) }) })) }).parse(check?.sample).legs,
  ["BTC", "ETH"].map((instrument, index) => ({ sample: { instrument, network: "MAINNET", candles: [
    { close: prices[index], close_time_utc: new Date(hit).toISOString() },
  ] } })));
  review.send([{ type: "text", text: "BTC 与 ETH 同一收盘满足观察条件。" }], "end_turn");
  await wait_for_for_tests(() => get_delivery_for_tests(input_ref)?.kind === "api_available");
  const follow_up = await get_follow_up_for_tests();
  assert.equal(follow_up.length, 1);
  assert.match(follow_up[0]!.text, /Core 已验同一收盘/);
  assert.partialDeepStrictEqual(follow_up[0]?.event, { checks: [{ watch_ref, record_ref: check?.record_ref,
    query: { kind: "candle_close_all", as_of_ms: hit } }] });
  const desktop = http_history.parse(await (await f.api(`${path}?limit=100&desktop=1`)).json());
  assert.partialDeepStrictEqual(desktop.follow_up[0]?.event, { sources: [{ event_ref }], checks: [{ watch_ref, record_ref: check?.record_ref,
    sample: { kind: "candle_close_all", source_time_ms: hit, legs: [{ instrument: "BTC", close: btc }, { instrument: "ETH", close: eth }] } }] });
  assert.equal(state()?.trigger_generation, 1);
  t.diagnostic(JSON.stringify({ source: live ? "Hyperliquid MAINNET public candles" : "simulated", cutoff: new Date(hit).toISOString(),
    BTC: btc, ETH: eth, origin_ref: event_ref, watch_ref, record_ref: check?.record_ref, input_ref, delivery: "isolated HTTP api_available" }));
  if (!live) {
    await restart_core_for_tests(hit + 12_000, { wait_for_today: false });
    assert.equal(events(), 1);
    assert.equal(checks().length, 4);
    const control = (kind: string, ref = watch_ref, extra = {}) => post_for_tests(path, { kind, args: { kind: "observation", watch_ref: ref,
      expected_revision: state(ref)?.revision, reason: "Synthetic control", ...extra } });
    assert.equal((await control("pause_watch")).state, "paused");
    await restart_core_for_tests(hit + combo_interval + 11_000, { wait_for_today: false });
    await new Promise<void>(resolve => setTimeout(resolve, 1100));
    assert.ok(reads.every(([, slot]) => slot < hit + combo_interval));
    assert.equal(checks().length, 4);
    assert.equal((await control("resume_watch")).state, "resumed");
    const replacement = await control("replace_watch", watch_ref, { draft: { ...draft,
      scope: { kind: "session", session_ref }, system_version_ref: version_ref } });
    const replacement_ref = z.uuid().parse(replacement.watch_ref);
    await wait_for_for_tests(() => state(replacement_ref)?.status === "active");
    assert.equal(state()?.status, "superseded");
    // Revoke the version in the isolated fixture without manufacturing a closed trading episode.
    assert.equal(db.prepare("UPDATE trading_sessions SET default_version_id=NULL WHERE id=?").run(session_ref).changes, 1);
    await restart_core_for_tests(hit + 2 * combo_interval + 11_000, { wait_for_today: false });
    await new Promise<void>(resolve => setTimeout(resolve, 1100));
    assert.ok(reads.every(([, slot]) => slot < hit + 2 * combo_interval));
    assert.equal(checks(replacement_ref).length, 0);
    assert.equal(events(), 1);
    assert.equal(llm.requests.length, 3);
  }
  assert.equal(db.prepare("SELECT count(*) n FROM order_attempts").get()?.n, 0);
});

const cross_frames = process.env.HRAFN_CROSS_INTERVAL_FRAMES;
for (const public_candles of [false, true]) test(`Cross-interval close Watch through HTTP and Core (${public_candles ? "public candles" : "controlled closes"})`,
  { timeout: public_candles && cross_frames ? 100_000 : 45_000, skip: public_candles && !process.env.HRAFN_VERIFY_PUBLIC_WATCH }, async t => {
  const intervals = ["1h", "15m"] as const;
  const first = Math.floor(Date.now() / hour) * hour - 5 * hour;
  const hit = first + (public_candles ? 1 : 2) * hour;
  const observed = new Map<string, string>();
  const public_ohlc = new Map<string, [string, string, string, string]>();
  if (public_candles) await Promise.all(intervals.map(async interval => {
    const duration = candle_interval_ms[interval];
    const response = await reference_candles_for_tests({ coin: "BTC", interval, startTime: first - duration, endTime: hit - 1 });
    assert.equal(response.status, 200);
    const bars = z.array(z.object({ s: z.literal("BTC"), i: z.literal(interval), t: z.int(), T: z.int(),
      o: z.string(), h: z.string(), l: z.string(), c: z.string() })).parse(await response.json());
    for (const cutoff of [first, hit]) {
      const bar = bars.find(bar => bar.t === cutoff - duration && bar.T === cutoff - 1);
      assert.ok(bar, `Missing public ${interval} bar ending ${new Date(cutoff).toISOString()}`);
      observed.set(`${interval}:${cutoff}`, bar.c);
      if (cutoff === hit) public_ohlc.set(interval, [bar.o, bar.h, bar.l, bar.c]);
    }
  }));
  const prices = intervals.map(interval => public_candles ? z.string().parse(observed.get(`${interval}:${hit}`))
    : interval === "1h" ? "100.0000000000000000001" : "98");
  if (public_candles) assert.ok(intervals.some((interval, index) => !new Decimal(prices[index]!).eq(observed.get(`${interval}:${first}`)!)));
  const trigger = { kind: "cross_interval_close", instrument: "BTC", conditions: [
    { interval: "1h", operator: public_candles ? "eq" : "gt", price: public_candles ? prices[0] : "100" },
    { interval: "15m", operator: public_candles ? "eq" : "lte", price: prices[1] },
  ] };
  const reads: [string, number][] = [];
  const fixture = await create_http_watch_fixture_for_tests(t, { close_at_ms: first, public_candles, start_before_ms: 20 * 60_000,
    candles_at: ({ coin, interval, endTime }) => {
      assert.equal(coin, "BTC");
      const cutoff = endTime + 1;
      reads.push([interval, cutoff]);
      const duration = candle_interval_ms[interval];
      const bar = (end: number, price: string) => ({ s: coin, i: interval, t: end - duration, T: end - 1,
        o: price, h: price, l: price, c: price, v: "1" });
      const price = interval === "1h" ? prices[0]! : prices[1]!;
      const previous = bar(cutoff - duration, price);
      const forming = bar(cutoff + duration, price);
      if (interval === "15m" && cutoff === first + hour) return [previous, forming];
      return [previous, bar(cutoff, interval === "1h" && cutoff === first ? "100" : price), forming];
    } });
  const { db, f, llm, start_agent_for_tests, restart_core_for_tests } = fixture;
  const { path, session_ref, version_ref, get_follow_up_for_tests, get_delivery_for_tests } = await create_chart_watch_session_for_tests(fixture);
  const text = `观察 BTC 永续，只在同一 UTC 时点的 1 小时和 15 分钟 K 线都已收盘，且 1 小时收盘${public_candles
    ? `等于 ${prices[0]}` : "严格高于 100"}、15 分钟收盘${public_candles ? "等于" : "不高于"} ${prices[1]} 时提醒。复评我等待大周期确认的判断，仅讨论。`;
  const post_message = (text: string) => f.api(`/v1/messages?scope=session:${session_ref}`, { method: "POST", id: randomUUID(), body: { text } });
  const input = await post_message(text);
  assert.equal(input.status, 201);
  const { event_ref } = z.object({ event_ref: z.uuid() }).parse(await input.json());
  start_agent_for_tests();
  const registration = await llm.next(0);
  assert.match(registration.body.system, /cross_interval_close/);
  assert.match(JSON.stringify(registration.body.messages), /等待大周期确认/);
  assert.match(JSON.stringify(registration.body.tools.find(tool => tool.name === "register_watch")), /cross_interval_close/);
  const draft = { kind: "observation", purpose: "复评我等待大周期确认的判断", condition: "只在同一 UTC 时点两根 K 线均已收盘时判断", trigger };
  assert.equal(cross_interval_close_trigger.safeParse({ ...trigger, conditions: [trigger.conditions[0], trigger.conditions[0]] }).success, false);
  registration.send([tool("cross", "register_watch", { kind: "create", draft })]);
  const saved = await llm.next(1);
  const receipt = get_tool_result_for_tests(saved, "cross");
  assert.equal(receipt.error, false);
  const { watch_ref } = z.object({ watch_ref: z.uuid(), registration: z.literal("pending") }).parse(receipt.value);
  saved.send([{ type: "text", text: "已提交跨周期观察。" }], "end_turn");
  const state = () => db.prepare(`SELECT status,pinned_version_id,trigger_generation,capability_status,registration_json->>'$.input_ref' origin_ref
    FROM watches WHERE id=?`).get(watch_ref);
  await wait_for_for_tests(() => state()?.status === "active"
    && db.prepare("SELECT semantic_status FROM inbox_events WHERE id=?").get(event_ref)?.semantic_status === "processed");
  assert.partialDeepStrictEqual(state(), { origin_ref: event_ref, pinned_version_id: version_ref, trigger_generation: 0 });
  assert.equal(db.prepare("SELECT count(*) n FROM watches").get()?.n, 1);
  const checks = () => db.prepare(`SELECT id,observed_at,content_json->>'disposition' disposition,content_json
    FROM context_records WHERE source=? AND scope_json->>'watch_ref'=? ORDER BY created_at`).all(market_watch_source, watch_ref);
  const wakes = () => db.prepare("SELECT count(*) n FROM inbox_events WHERE source=?").get(market_watch_source)?.n;
  const advance = (cutoff: number) => t.mock.timers.setTime(cutoff + 11_000);
  if (!public_candles) {
    advance(first - candle_interval_ms["15m"]);
    await new Promise<void>(resolve => setTimeout(resolve, 1100));
    assert.deepEqual(reads, []);
    assert.deepEqual(checks(), []);
  }
  advance(first);
  await wait_for_for_tests(() => checks().length === 1, 7000);
  const no_match = checks()[0]!;
  assert.equal(no_match.disposition, "not_matched");
  assert.equal(wakes(), 0);
  const first_prices = intervals.map(interval => public_candles ? observed.get(`${interval}:${first}`) : interval === "1h" ? "100" : "98");
  assert.partialDeepStrictEqual(JSON.parse(String(no_match.content_json)).sample, { status: "current",
    legs: intervals.map((interval, index) => ({ sample: { interval, candles: [{ close: first_prices[index], close_time_ms: first }] } })) });
  if (!public_candles) {
    const gap = first + hour;
    advance(gap);
    await wait_for_for_tests(() => checks().length === 2, 8000);
    const missing = checks()[1]!;
    assert.equal(missing.disposition, "unknown");
    assert.equal(missing.observed_at, null);
    assert.equal(state()?.capability_status, "degraded");
    assert.partialDeepStrictEqual(JSON.parse(String(missing.content_json)).sample, { status: "unknown", legs: [
      { sample: { status: "current", interval: "1h" } }, { sample: { status: "unknown", reason: "no_fresh_data" } },
    ] });
    assert.deepEqual(reads.filter(([, cutoff]) => cutoff === gap), [["1h", gap], ["15m", gap], ["15m", gap]]);
    await restart_core_for_tests(gap + 12_000, { wait_for_today: false });
    assert.equal(checks().length, 2);
    assert.equal(wakes(), 0);
  }
  advance(hit);
  const review = await llm.next(2);
  assert.match(review.body.system, /For cross_interval_close report both verified interval closes/);
  const { input_ref, event } = get_watch_input_for_tests(review, false);
  const match = checks().at(-1)!;
  assert.equal(match.disposition, "triggered");
  assert.equal(event.checks.length, 1);
  assert.partialDeepStrictEqual(event.checks[0], { watch_ref, record_ref: match.id, sample: { kind: "cross_interval_close", status: "current",
    legs: intervals.map((interval, index) => ({ sample: { instrument: "BTC", interval, network: "MAINNET", basis: "perpetual_trade_ohlcv",
      candles: [{ close: prices[index], close_time_utc: new Date(hit).toISOString() }] } })) } });
  review.send([{ type: "text", text: "这次两根已收盘 K 线满足你要求的跨周期确认，支持重新评估原判断。" }], "end_turn");
  await wait_for_for_tests(() => get_delivery_for_tests(input_ref)?.kind === "api_available");
  const follow_up = await get_follow_up_for_tests();
  assert.equal(follow_up.length, 1);
  assert.match(follow_up[0]!.text, /Core 已验跨周期收盘/);
  assert.partialDeepStrictEqual(follow_up[0]!.event, { checks: [{ watch_ref, record_ref: match.id, system_version_ref: version_ref,
    query: { instrument: "BTC", as_of_ms: hit } }] });
  const desktop = http_history.parse(await (await f.api(`${path}?limit=100&desktop=1`)).json());
  assert.partialDeepStrictEqual(desktop.follow_up[0]?.event, { sources: [{ event_ref }], checks: [{ watch_ref, record_ref: match.id,
    sample: { kind: "cross_interval_close", source_time_ms: hit, interval: intervals[0], close: prices[0],
      legs: intervals.map((interval, index) => ({ interval, close: prices[index] })) } }] });
  assert.equal(wakes(), 1);
  assert.partialDeepStrictEqual(state(), { trigger_generation: 1, capability_status: "available" });

  assert.equal((await post_message("复盘刚才 BTC 的跨周期观察。为什么之前没提醒，哪次才确认？对应原请求和系统版本是什么？")).status, 201);
  const recap = await llm.next(3);
  assert.match(recap.body.system, /reviewing a cross_interval_close decision/);
  recap.send([tool("recall-checks", "list_watches", {})]);
  const answer = await llm.next(4);
  const recalled = get_tool_result_for_tests(answer, "recall-checks");
  assert.equal(recalled.error, false);
  const { context_json } = z.object({ context_json: z.string() }).parse(recalled.value);
  const expected_checks = [match, ...(!public_candles ? [checks()[1]!] : []), no_match];
  assert.partialDeepStrictEqual(JSON.parse(context_json), { watches: [{ watch_ref, origin_ref: event_ref, version_ref,
    trigger_details: trigger, condition: draft.condition, recent_checks: expected_checks.map(({ id, disposition, content_json }) => ({
      record_ref: id, disposition, as_of_ms: JSON.parse(String(content_json)).query.as_of_ms,
    })) }] });
  answer.send([{ type: "text", text: `先前未满足${public_candles ? "" : "，下一次缺少 15 分钟收盘"}。两条件同刻确认见 ${match.id}，归属于 ${event_ref} 中的原请求及系统版本 ${version_ref}。` }], "end_turn");
  await wait_for_for_tests(() => db.prepare(`SELECT count(*) n FROM outbox_messages WHERE content_json LIKE ? AND status='sent'`).get(`%${match.id}%`)?.n === 1);
  await restart_core_for_tests(hit + 13_000, { wait_for_today: false });
  assert.equal(wakes(), 1);
  assert.equal(checks().length, public_candles ? 2 : 3);
  if (public_candles && cross_frames) {
    const other = await fixture.create_for_tests("Independent chart session");
    const replay = await start_watch_control_replay_for_tests(t, f, [session_ref, other], cross_frames, hit);
    const baseline = await replay.until(s => s.ready && s.chart !== null, "original Session and chart ready after Core restart");
    if (process.platform === "darwin") t.diagnostic(await replay.probe_computer_use());
    await replay.inspect("button,toggle-watch");
    await replay.until(s => s.watch_controls.includes("watch-observations"), "cross-interval reminders loaded");
    await replay.inspect("shot,01-reminders", "button,watch-observations");
    const link = "watch-source-" + watch_ref;
    await replay.until(s => s.watch_controls.includes(link), "cross-interval source control available");
    await replay.inspect("shot,02-watch", "button," + link);
    const message = follow_up[0]!.message_ref;
    const open = "watch-close-charts-" + message;
    const retry = "watch-close-retry-" + message;
    const original = await replay.until(s => s.dialogue_target === event_ref && s.watch_controls.includes(open),
      "original source link returns to the exact request and its Watch card");
    assert.equal(original.history, false);
    assert.equal(original.watch_close_charts, undefined);
    await replay.inspect("shot,03-original", "button," + open);
    await replay.until(s => !!s.watch_close_charts && s.watch_controls.includes("watch-close-return-source"),
      "one mouse click on the Watch card paints the two historical charts");
    const paired = await replay.inspect("shot,04-cross-interval-close");
    assert.ok(paired.history && paired.watch_close_charts);
    assert.notDeepEqual(public_ohlc.get("1h"), public_ohlc.get("15m"));
    const { active: first, companion: second } = paired.watch_close_charts;
    for (const [index, chart] of [first, second].entries()) {
      const interval = intervals[index]!;
      const duration = candle_interval_ms[interval];
      const ohlc = public_ohlc.get(interval)!;
      assert.partialDeepStrictEqual(chart, { instrument: "BTC", interval_ms: duration, as_of_ms: hit,
        last_closed_ms: hit, located_ms: hit, forming: false, editable: false, linked_notice: null,
        cursor: { time_ms: hit, candle_ms: hit - duration, ohlc: ohlc.map(Number) } });
      assert.ok(chart.axes.time[0] < hit && hit < chart.axes.time[1]);
      const request = replay.candle_reads.find(read => new URLSearchParams(read.path.split("?")[1]).get("interval") === interval);
      assert.ok(request);
      assert.deepEqual(Object.fromEntries(new URLSearchParams(request.path.split("?")[1])), {
        instrument: "BTC", interval, limit: "100", as_of_ms: String(hit),
      });
      const [open, high, low, close] = ohlc;
      assert.partialDeepStrictEqual(request, { status: "current", last: { open_time_ms: hit - duration, close_time_ms: hit, open, high, low, close } });
    }
    assert.equal(replay.candle_reads.length, 2);
    assert.ok(Math.max(...first.axes.y) < Math.min(...second.axes.y), "separate native candlestick panels");
    await assert_watch_close_frame_for_tests(cross_frames, "04-cross-interval-close", paired);
    await replay.inspect("button,watch-close-return-chart");
    assert.deepEqual((await replay.until(s => !s.history && s.watch_controls.includes(open), "restore the original single chart")).chart, baseline.chart);

    replay.set_candle_failure("missing");
    await replay.inspect("button," + open);
    const missing = await replay.until(s => s.watch_controls.includes(retry), "older 15m candles cannot substitute for the exact close");
    assert.deepEqual(missing.chart, baseline.chart);
    assert.ok(!missing.history && !missing.watch_close_charts && missing.watch_controls.includes("watch-open-" + message));
    assert.ok(replay.candle_reads.some(read => read.status === "stale" && read.last!.close_time_ms < hit));
    await replay.inspect("shot,05-missing-leg");
    replay.set_candle_failure("failed");
    await replay.inspect("button," + retry);
    const failed = await replay.until(s => s.watch_controls.includes(retry) && replay.candle_reads.some(read => read.status === "failed"),
      "failed 15m fetch keeps the single chart");
    assert.deepEqual(failed.chart, baseline.chart);
    assert.ok(!failed.history && !failed.watch_close_charts);
    await replay.inspect("shot,06-failed-leg");

    replay.set_candle_failure();
    await replay.inspect("button," + retry);
    await replay.until(s => !!s.watch_close_charts && s.watch_controls.includes("watch-close-return-source"), "retry restores both verified closes");
    await replay.inspect("button,watch-close-return-source");
    const returned = await replay.until(s => s.dialogue_target === event_ref && !s.history && s.watch_controls.includes(open),
      "return from the two charts to the original request");
    assert.deepEqual(returned.chart, baseline.chart);
    await replay.inspect("shot,07-return-original", "button," + open);
    await replay.until(s => !!s.watch_close_charts, "open chart pair before switching Session");
    await replay.inspect("button,session-open-1");
    const switched = await replay.until(s => s.index === 1 && s.ready, "independent Session ready");
    assert.ok(!switched.history && !switched.watch_close_charts && !switched.watch_controls.includes(open));
    await replay.inspect("shot,08-other-session", "button,session-open-0");
    const restored = await replay.until(s => s.index === 0 && s.ready && !!s.chart, "original Session restored without the temporary pair");
    assert.ok(!restored.history && !restored.watch_close_charts);
    assert.deepEqual(restored.chart, baseline.chart);
    assert.deepEqual(replay.requests, []);
    await replay.finish();
  }
  if (!public_candles) {
    const missed = hit + 2 * hour;
    await restart_core_for_tests(missed + 71_000, { wait_for_today: false });
    await wait_for_for_tests(() => checks().length === 4);
    assert.ok(reads.every(([, cutoff]) => cutoff <= hit));
    assert.equal(wakes(), 1);
    assert.partialDeepStrictEqual(JSON.parse(String(checks()[3]!.content_json)), { query: { as_of_ms: missed },
      disposition: "unknown", skipped_slots: 1, sample: { status: "unknown", legs: intervals.map(interval => ({
        query: { interval }, sample: { status: "unknown", reason: "missed_slot" },
      })) } });
  }
  assert.equal(db.prepare("SELECT count(*) n FROM orders").get()?.n, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM order_attempts").get()?.n, 0);
  assert.equal(db.prepare(`SELECT count(*) n FROM outbox_messages WHERE target_snapshot_json<>'{"channel":"http"}'`).get()?.n, 0);
  t.diagnostic(JSON.stringify({ source: public_candles ? "Hyperliquid MAINNET public perpetual trade OHLCV" : "controlled candles",
    session_ref, watch_ref, version_ref, origin_ref: event_ref, input_ref, delivery: "isolated HTTP api_available",
    checks: expected_checks.map(({ id, disposition, content_json }) => {
      const { query, sample } = JSON.parse(String(content_json));
      return { record_ref: id, disposition, cutoff: new Date(query.as_of_ms).toISOString(), legs: sample.legs.map(({ query, sample }: {
        query: { interval: string }; sample: { reason?: string; candles?: { close: string }[] };
      }) => ({ interval: query.interval, close: sample.candles?.[0]?.close, reason: sample.reason })) };
    }) }));
});

const streak_frames = process.env.HRAFN_NATIVE_STREAK_FRAMES;
for (const live of [false, true]) test(`Consecutive close Watch through HTTP and Core (${live ? "public candles" : "controlled closes"})`,
  { timeout: 95_000, skip: live && !process.env.HRAFN_VERIFY_PUBLIC_WATCH }, async t => {
  const interval = "15m";
  const duration = candle_interval_ms[interval];
  const direction = live ? "down" : "up";
  const count = 3;
  // Core uses a controlled clock. Keep every test slot before the Agent worker's real clock.
  const start = Math.floor(Date.now() / duration) * duration - (live ? 4 : 22) * duration;
  const public_prices = new Map<number, string>();
  if (live) {
    const response = await reference_candles_for_tests({ coin: "BTC", interval, startTime: start - duration, endTime: start + 2 * duration - 1 });
    assert.equal(response.status, 200);
    const bars = z.array(z.object({ s: z.literal("BTC"), i: z.literal(interval), t: z.int(), T: z.int(), c: z.string() })).parse(await response.json());
    for (const bar of bars) if (bar.t + duration === bar.T + 1 && bar.t >= start - duration && bar.T < start + 2 * duration) {
      public_prices.set(bar.T + 1, bar.c);
    }
    assert.equal(public_prices.size, count);
  }
  const price = live ? Decimal.max(...public_prices.values()).ceil().plus(1).toFixed(0) : "100";
  const strict_close = "100.0000000000000000001";
  const close_price_at = (index: number) => [3, 15].includes(index) ? "100" : index === 11 ? "99"
    : index === 8 || index === 13 ? "100.5" : index === 9 || index === 14 ? "101" : strict_close;
  const fixture = await create_http_watch_fixture_for_tests(t, { close_at_ms: start, public_candles: live,
    candles_at: ({ coin, interval, endTime }) => {
      const cutoff = endTime + 1;
      const index = (cutoff - start) / duration;
      const bar = (end: number, close: string) => ({ s: coin, i: interval, t: end - duration, T: end - 1,
        o: "100", h: "102", l: "98", c: close, v: "1" });
      const previous = bar(cutoff - duration, strict_close);
      const forming = bar(cutoff + duration, strict_close);
      const current = bar(cutoff, close_price_at(index));
      if (index === 1) return [previous, forming];
      if (index === 4) return [previous, current, { ...current, c: "99" }, forming];
      return [previous, current, forming];
    } });
  const { db, f, llm, post_for_tests, start_agent_for_tests, restart_core_for_tests, create_for_tests } = fixture;
  const { path, session_ref, version_ref, get_follow_up_for_tests, get_delivery_for_tests } = await create_chart_watch_session_for_tests(fixture);
  const other = await create_for_tests("Unrelated Watch Session");
  const trigger = { kind: "candle_close_streak", instrument: "BTC", interval, price, direction, count };
  const draft = { kind: "observation", trigger, purpose: "达到连续收盘条件后提醒并重评突破判断" };
  const text = `请观察 BTC 永续 15 分钟 K 线，连续 3 根已收盘 K 线都严格${direction === "up" ? "高于" : "低于"} ${price} 才提醒，并重评我的突破判断。仅讨论。`;
  const response = await f.api(`/v1/messages?scope=session:${session_ref}`, { method: "POST", id: randomUUID(), body: { text } });
  assert.equal(response.status, 201);
  const { event_ref } = z.object({ event_ref: z.uuid() }).parse(await response.json());
  start_agent_for_tests();
  const input = await llm.next(0);
  assert.match(input.body.system, /candle_close_streak/);
  input.send([tool("streak", "register_watch", { kind: "create", draft }), tool("retry", "register_watch", { kind: "create", draft })]);
  const saved = await llm.next(1);
  const receipt = get_tool_result_for_tests(saved, "streak");
  assert.equal(receipt.error, false);
  assert.deepEqual(get_tool_result_for_tests(saved, "retry"), receipt);
  const { watch_ref } = z.object({ watch_ref: z.uuid(), registration: z.literal("pending") }).parse(receipt.value);
  saved.send([{ type: "text", text: "已提交连续收盘观察。" }], "end_turn");
  const state = (ref = watch_ref) => db.prepare(`SELECT status,revision,trigger_generation,registration_json->>'$.input_ref' source FROM watches WHERE id=?`).get(ref);
  const checks = (ref = watch_ref) => db.prepare(`SELECT id,source_revision,content_json FROM context_records
    WHERE source=? AND scope_json->>'watch_ref'=? ORDER BY rowid`).all(market_watch_source, ref);
  const wakes = () => db.prepare("SELECT count(*) n FROM inbox_events WHERE source=?").get(market_watch_source)?.n;
  const read_check = (row: ReturnType<typeof checks>[number] | undefined) => JSON.parse(String(row?.content_json));
  const cutoff_at = (index: number) => start + index * duration;
  const expected_price_at = (index: number) => public_prices.get(cutoff_at(index)) ?? close_price_at(index);
  async function sample_close_for_tests(index: number, disposition: string, streak_count: number | null, ref = watch_ref) {
    const cutoff = cutoff_at(index);
    t.mock.timers.setTime(cutoff + 11_000);
    await wait_for_for_tests(() => checks(ref).at(-1)?.source_revision === String(cutoff), 8000);
    const check = read_check(checks(ref).at(-1));
    assert.equal(check.disposition, disposition);
    assert.equal(check.streak?.count ?? null, streak_count);
    return check;
  }
  async function assert_streak_reply_for_tests(model_step: number, first_index: number, final_index: number, draw: boolean) {
    const review = await llm.next(model_step).catch((error: unknown) => {
      t.diagnostic(JSON.stringify({ events: db.prepare("SELECT source,seq,received_at,semantic_status FROM inbox_events").all(),
        jobs: db.prepare("SELECT kind,status,available_at FROM jobs").all(),
        requests: llm.requests.length }));
      throw error;
    });
    assert.match(review.body.system, /For candle_close_streak report/);
    const { input_ref, event } = get_watch_input_for_tests(review);
    const check = event.checks[0]!;
    const first = cutoff_at(first_index);
    const cutoff = cutoff_at(final_index);
    const rows = checks();
    const chain = rows.slice(-count);
    const [first_row, ...rest] = chain;
    assert.equal(check.watch_ref, watch_ref);
    assert.equal(check.record_ref, rows.at(-1)?.id);
    for (const [index, row] of chain.entries()) {
      const end = first + index * duration;
      assert.equal(row.source_revision, String(end));
      assert.partialDeepStrictEqual(read_check(row), { trigger, streak: { count: index + 1, first_close_time_ms: first,
        first_record_ref: first_row?.id, previous_record_ref: index === 0 ? null : chain[index - 1]?.id },
      sample: { venue: "hyperliquid", network: "MAINNET", basis: "perpetual_trade_ohlcv", source_time_ms: end,
        candles: [{ close_time_ms: end, close: expected_price_at(first_index + index) }] } });
    }
    assert.equal(rest.length, count - 1);
    assert.partialDeepStrictEqual(check.sample, { source_time_ms: cutoff, candles: [
      { close: expected_price_at(final_index), close_time_utc: new Date(cutoff).toISOString() },
    ] });
    const model_view = JSON.parse(z.string().parse(review.body.messages[0]?.content));
    const expected_closes = [{ check_ref: check.record_ref, closes: chain.map((row, index) => ({ record_ref: row.id, revision: 1,
      close_time_utc: new Date(cutoff_at(first_index + index)).toISOString(), close: expected_price_at(first_index + index) })) }];
    assert.deepEqual(model_view.context.watch_streak_closes, expected_closes);
    assert.equal(JSON.parse(z.string().parse(db.prepare("SELECT payload_json FROM inbox_events WHERE id=?")
      .get(input_ref)?.payload_json)).checks[0].sample.previous_candles, undefined);
    assert.equal(model_view.inputs.find((entry: { active: boolean }) => entry.active).event.checks[0].streak.first_close_time_utc,
      new Date(first).toISOString());
    let reply_step = review;
    if (draw) {
      const { candles: [bar] } = sampled_candle.parse(check.sample);
      const drawing = build_watch_drawing_for_tests(bar.open_time_ms, bar.close, "连续收盘的末根已收盘样本");
      review.send([tool("streak-mark", "draw_chart", { context_ref: check.record_ref, drawings: [drawing] })]);
      reply_step = await llm.next(model_step + 1);
      assert.deepEqual(JSON.parse(z.string().parse(reply_step.body.messages[0]?.content)).context.watch_streak_closes, expected_closes);
      assert.partialDeepStrictEqual(get_accepted_drawings_for_tests(reply_step, "streak-mark"), [
        { ...drawing, annotation: { ...drawing.annotation, price: new Decimal(bar.close).toFixed() },
          instrument: "BTC", interval, as_of_ms: cutoff },
      ]);
    }
    const reanalysis = "连续收盘支持重新评估突破判断，后续能否维持仍待观察。";
    reply_step.send([{ type: "text", text: reanalysis }], "end_turn");
    await wait_for_for_tests(() => get_delivery_for_tests(input_ref)?.kind === "api_available");
    const published = (await get_follow_up_for_tests()).at(-1);
    assert.equal(published?.input_ref, input_ref);
    assert.match(published?.text ?? "", /Core 已验连续收盘/);
    assert.ok(published?.text.includes(reanalysis));
    if (draw) assert.equal(published?.chart_drawings?.length, 1);
    const desktop = http_history.parse(await (await f.api(`${path}?limit=100&desktop=1`)).json());
    assert.partialDeepStrictEqual(desktop.follow_up.at(-1)?.event, { sources: [{ event_ref }], checks: [{ watch_ref,
      record_ref: check.record_ref, sample: { kind: "candle_close_streak", count, source_time_ms: cutoff } }] });
    const unrelated = http_history.parse(await (await f.api(`/v1/sessions/${other}`)).json());
    assert.deepEqual(unrelated.follow_up, []);
    t.diagnostic(JSON.stringify({ source: live ? "Hyperliquid MAINNET public candles" : "controlled Hyperliquid response",
      session_ref, event_ref, watch_ref, record_ref: check.record_ref, input_ref, message_ref: published?.message_ref, trigger,
      samples: chain.map(row => ({ record_ref: row.id, source_time_ms: Number(row.source_revision), close: read_check(row).sample.candles[0].close })),
      delivery: "isolated HTTP api_available" }));
  }
  await wait_for_for_tests(() => state()?.status === "active"
    && db.prepare("SELECT semantic_status FROM inbox_events WHERE id=?").get(event_ref)?.semantic_status === "processed"
    && !db.prepare("SELECT 1 FROM agent_runs WHERE status='running'").get());
  assert.equal(state()?.source, event_ref);
  assert.equal(db.prepare("SELECT count(*) n FROM watches").get()?.n, 1);
  await sample_close_for_tests(0, "counting", 1);
  assert.equal(wakes(), 0);
  if (live) {
    await sample_close_for_tests(1, "counting", 2);
    assert.equal(wakes(), 0);
    await sample_close_for_tests(2, "triggered", 3);
    await assert_streak_reply_for_tests(2, 0, 2, true);
  } else {
    for (const [index, disposition, progress] of [[1, "unknown", null], [2, "counting", 1], [3, "not_met", null],
      [4, "unknown", null], [5, "counting", 1], [7, "counting", 1], [8, "counting", 2]] as const) {
      const check = await sample_close_for_tests(index, disposition, progress);
      if (index === 7) assert.equal(check.skipped_slots, 1);
      assert.equal(wakes(), 0);
    }
    await restart_core_for_tests(cutoff_at(8) + 12_000, { wait_for_today: false });
    await sample_close_for_tests(9, "triggered", 3);
    await assert_streak_reply_for_tests(2, 7, 9, true);
    await wait_for_for_tests(() => !db.prepare("SELECT 1 FROM agent_runs WHERE status='running'").get());
    await restart_core_for_tests(cutoff_at(9) + 12_000, { wait_for_today: false });
    await sample_close_for_tests(10, "already_triggered", 4);
    assert.equal(wakes(), 1);
    assert.equal(checks().filter(row => row.source_revision === String(cutoff_at(9))).length, 1);
    for (const [index, disposition, progress] of [[11, "not_met", null], [12, "counting", 1], [13, "counting", 2]] as const) {
      await sample_close_for_tests(index, disposition, progress);
      assert.equal(wakes(), 1);
    }
    await sample_close_for_tests(14, "triggered", 3);
    await assert_streak_reply_for_tests(4, 12, 14, false);
    await sample_close_for_tests(15, "not_met", null);
    await sample_close_for_tests(16, "counting", 1);
    const control = (kind: string, extra = {}) => post_for_tests(path, { kind, args: { kind: "observation", watch_ref,
      expected_revision: state()?.revision, reason: "核对计数重置", ...extra } });
    if (streak_frames) {
      const replay = await start_watch_control_replay_for_tests(t, f, [session_ref, other], streak_frames);
      await replay.until(s => s.ready, "original session connected");
      await replay.inspect("button,toggle-watch");
      await replay.until(s => s.watch_controls.includes("watch-observations"), "Watch loaded");
      await replay.inspect("shot,01-reminders", "button,watch-observations");
      const pause = "watch-pause-" + watch_ref;
      const resume = "watch-resume-" + watch_ref;
      await replay.until(s => s.watch_controls.includes(pause), "streak card controls available");
      await replay.inspect("shot,02-progress", "button," + pause);
      await replay.until(s => s.watch_controls.includes(resume), "streak card paused");
      await replay.inspect("shot,03-paused", "button," + resume);
      await replay.until(s => s.watch_controls.includes(pause), "streak card resumed");
      await replay.inspect("shot,04-resumed", "button,watch-source-" + watch_ref);
      await replay.until(s => s.index === 0 && s.dialogue_target === event_ref, "original Watch request selected");
      await replay.inspect("shot,05-original-request");
      assert.deepEqual(replay.requests.map(row => [row.body.kind, row.body.args.watch_ref]), [["pause_watch", watch_ref], ["resume_watch", watch_ref]]);
      await replay.finish();
    } else {
      assert.equal((await control("pause_watch")).state, "paused");
      assert.equal((await control("resume_watch")).state, "resumed");
    }
    await sample_close_for_tests(17, "counting", 1);
    await sample_close_for_tests(18, "counting", 2);
    const replacement = await control("replace_watch", { draft: { ...draft, trigger: { ...trigger, price: "99" },
      system_version_ref: version_ref, scope: { kind: "session", session_ref } } });
    const replacement_ref = z.uuid().parse(replacement.watch_ref);
    await wait_for_for_tests(() => state(replacement_ref)?.status === "active");
    assert.equal(state()?.status, "superseded");
    await sample_close_for_tests(19, "counting", 1, replacement_ref);
    assert.equal(wakes(), 2);
  }
  assert.equal(state()?.trigger_generation, live ? 1 : 2);
  assert.equal(llm.requests.length, live ? 4 : 5);
  for (const table of ["orders", "order_attempts"]) assert.equal(db.prepare(`SELECT count(*) n FROM ${table}`).get()?.n, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM jobs WHERE kind='submit_order'").get()?.n, 0);
});

test("Consecutive close Watch omits unreadable receipts from actual model requests", { timeout: 40_000 }, async t => {
  const fixture = await create_http_watch_fixture_for_tests(t);
  const { close, db, llm, post_for_tests, start_agent_for_tests } = fixture;
  const duration = candle_interval_ms["15m"];
  const trigger = { kind: "candle_close_streak", instrument: "BTC", interval: "15m", price: "100", direction: "up", count: 3 };
  const watches: (Awaited<ReturnType<typeof create_chart_watch_session_for_tests>> & { watch_ref: string })[] = [];
  for (const reason of ["missing", "different session", "superseded", "inactive"]) {
    const session = await create_chart_watch_session_for_tests(fixture);
    const watch_ref = await session.register_watch_for_tests(`Review the closes (${reason})`, trigger);
    watches.push({ ...session, watch_ref });
  }
  const [missing, foreign, superseded, inactive] = watches;
  assert.ok(missing && foreign && superseded && inactive);
  const receipt_at = db.prepare(`SELECT id FROM context_records WHERE session_id=? AND source=? AND source_revision=?
    AND scope_json->>'$.watch_ref'=?`);
  const sample_at = async (slot: number) => {
    t.mock.timers.setTime(slot + 11_000);
    await wait_for_for_tests(() => watches.every(({ session_ref, watch_ref }) =>
      receipt_at.get(session_ref, market_watch_source, String(slot), watch_ref)));
  };
  await sample_at(close);
  const second = close + duration;
  await sample_at(second);
  const get_second_ref = ({ session_ref, watch_ref }: typeof missing) =>
    z.uuid().parse(receipt_at.get(session_ref, market_watch_source, String(second), watch_ref)?.id);
  const set_previous = db.prepare("UPDATE market_watch_state SET baseline_json=json_set(baseline_json,'$.last_record_ref',?) WHERE watch_id=?");
  set_previous.run(randomUUID(), missing.watch_ref);
  const foreign_ref = randomUUID();
  assert.equal(db.prepare(`INSERT INTO context_records (id,kind,session_id,scope_json,source,source_revision,revision,content_json,
      schema_version,observed_at,created_at) SELECT ?,kind,?,scope_json,source,source_revision,revision,content_json,
      schema_version,observed_at,created_at FROM context_records WHERE id=?`)
    .run(foreign_ref, missing.session_ref, get_second_ref(foreign)).changes, 1);
  set_previous.run(foreign_ref, foreign.watch_ref);
  assert.equal(db.prepare(`INSERT INTO context_records (id,kind,session_id,scope_json,source,source_revision,revision,content_json,
      schema_version,observed_at,created_at,supersedes_id) SELECT ?,'correction',session_id,scope_json,source,source_revision,revision+1,
      content_json,schema_version,observed_at,?,id FROM context_records WHERE id=?`)
    .run(randomUUID(), second + 11_000, get_second_ref(superseded)).changes, 1);

  const final = second + duration;
  await sample_at(final);
  const { revision } = z.object({ revision: z.int() }).parse(db.prepare("SELECT revision FROM watches WHERE id=?").get(inactive.watch_ref));
  assert.equal((await post_for_tests(inactive.path, { kind: "pause_watch", args: { kind: "observation", watch_ref: inactive.watch_ref,
    expected_revision: revision, reason: "Stop the observation" } })).state, "paused");
  start_agent_for_tests();
  const eligible = new Map([missing, foreign, superseded].map(session => [session.watch_ref, session]));
  for (let index = 0; eligible.size; index++) {
    const review = await llm.next(index);
    const { input_ref, event } = get_watch_input_for_tests(review);
    const check = event.checks[0]!;
    const session = eligible.get(check.watch_ref);
    assert.ok(session);
    assert.equal(check.record_ref, receipt_at.get(session.session_ref, market_watch_source, String(final), check.watch_ref)?.id);
    const input = JSON.parse(z.string().parse(review.body.messages[0]?.content));
    assert.equal(input.context.watch_streak_closes, undefined);
    assert.partialDeepStrictEqual(check.sample, { candles: [{ close: "101", close_time_utc: new Date(final).toISOString() }] });
    assert.ok(!JSON.stringify(input).includes(foreign_ref));
    review.send([{ type: "text", text: "末根收盘 101。前两根收盘价无法核验。" }], "end_turn");
    await wait_for_for_tests(() => session.get_delivery_for_tests(input_ref)?.kind === "api_available");
    eligible.delete(check.watch_ref);
  }
  assert.deepEqual(await inactive.get_follow_up_for_tests(), []);
  assert.equal(llm.requests.length, 3);
});

test("Core retries a late 15m candle at the original cutoff and publishes a single Watch reply", { timeout: 20_000 }, async t => {
  const reads: number[] = [];
  const fixture = await create_http_watch_fixture_for_tests(t, { missing_at: close => reads.push(close) === 1 });
  const { close, llm, db, start_agent_for_tests } = fixture;
  const { register_watch_for_tests, get_follow_up_for_tests, get_delivery_for_tests } = await create_chart_watch_session_for_tests(fixture);
  const watch_ref = await register_watch_for_tests("Tell me each close", { kind: "candle_close", instrument: "BTC", interval: "15m" });
  start_agent_for_tests();
  t.mock.timers.setTime(close + 11_000);
  await wait_for_for_tests(() => reads.length > 0);
  assert.equal(llm.requests.length, 0);
  assert.deepEqual(await get_follow_up_for_tests(), []);
  const review = await llm.next(0);
  const { input_ref, event: { checks } } = get_watch_input_for_tests(review);
  assert.deepEqual(reads, [close, close]);
  assert.equal(checks.length, 1);
  assert.partialDeepStrictEqual(checks[0], { watch_ref, sample: { status: "current", candles: [{ close: "101" }] } });
  review.send([{ type: "text", text: "BTC closed at 101." }], "end_turn");
  await wait_for_for_tests(() => get_delivery_for_tests(input_ref)?.status === "sent");
  assert.equal((await get_follow_up_for_tests()).length, 1);
  assert.equal(db.prepare("SELECT count(*) n FROM context_records WHERE source=?").get(market_watch_source)?.n, 1);
  assert.equal(db.prepare("SELECT count(*) n FROM order_attempts").get()?.n, 0);
});

test("HTTP market Watch publishes one chart after repeating the same draw in consecutive model batches", { timeout: 25_000 }, async t => {
  const fixture = await create_http_watch_fixture_for_tests(t);
  const { close, f, llm, db, start_agent_for_tests, post_for_tests, config_token } = fixture;
  const { path, session_ref, register_watch_for_tests, get_follow_up_for_tests, get_delivery_for_tests } =
    await create_chart_watch_session_for_tests(fixture);
  const primary = await register_watch_for_tests("Mark the synthetic hourly close", { kind: "candle_close", instrument: "BTC", interval: "1h" });
  const sibling = await register_watch_for_tests("Review the synthetic four-hour close", { kind: "candle_close", instrument: "BTC", interval: "4h" });
  start_agent_for_tests();
  t.mock.timers.setTime(close + 11_000);

  const review = await llm.next(0);
  const { input_ref, event: { checks } } = get_watch_input_for_tests(review);
  assert.deepEqual(checks.map(check => check.watch_ref).sort(), [primary, sibling].sort());
  assert.equal(new Set(checks.map(check => check.record_ref)).size, 2);
  const check = checks.find(check => check.watch_ref === primary);
  assert.ok(check);
  const { candles: [bar] } = sampled_candle.parse(check.sample);
  assert.deepEqual(bar, { open_time_ms: close - hour, close: "101" });
  const drawing = build_watch_drawing_for_tests(bar.open_time_ms, bar.close, "Sampled BTC close");
  const args = { context_ref: check.record_ref, drawings: [drawing] };
  review.send([tool("watch-close-drawing", "draw_chart", args)]);

  const retry = await llm.next(1);
  const original = get_tool_result_for_tests(retry, "watch-close-drawing");
  const chart_drawings = get_accepted_drawings_for_tests(retry, "watch-close-drawing");
  assert.deepEqual(chart_drawings, [{ ...drawing, drawing_ref: chart_drawings[0]?.drawing_ref, instrument: "BTC", interval: "1h",
    as_of_ms: close, revision: 1, removed: false }]);
  retry.send([tool("watch-close-drawing-retry", "draw_chart", args)]);

  const reply = await llm.next(2);
  assert.deepEqual(get_tool_result_for_tests(reply, "watch-close-drawing-retry"), original);
  assert.deepEqual(await get_follow_up_for_tests(), []);
  const text = "Synthetic Watch discussion with the sampled BTC close marked";
  reply.send([{ type: "text", text }], "end_turn");
  await wait_for_for_tests(() => get_delivery_for_tests(input_ref)?.status === "sent");
  const sent = get_delivery_for_tests(input_ref);
  assert.equal(sent?.kind, "api_available");
  const history = await get_follow_up_for_tests();
  assert.equal(history.length, 1);
  assert.partialDeepStrictEqual(history[0], { input_ref, message_ref: sent?.id, delivery: "sent", event: { kind: "market_observation" },
    text: `Core 已验收盘（UTC）${new Date(close).toISOString()} · BTC 1h、BTC 4h\n\n模型分析\n${text}` });
  assert.deepEqual(history[0]?.chart_drawings, chart_drawings);
  t.diagnostic(JSON.stringify({ input_ref, message_ref: sent?.id, delivery: sent?.kind, chart_drawings: history[0]?.chart_drawings }));

  t.mock.timers.setTime(close + hour + 11_000);
  const silent = await llm.next(3);
  const { input_ref: silent_ref, event: { checks: [silent_check] } } = get_watch_input_for_tests(silent);
  assert.ok(silent_check);
  assert.equal(silent_check.watch_ref, primary);
  const { candles: [silent_bar] } = sampled_candle.parse(silent_check.sample);
  silent.send([tool("draw-silent", "draw_chart", { context_ref: silent_check.record_ref,
    drawings: [build_watch_drawing_for_tests(silent_bar.open_time_ms, silent_bar.close, "Silent observation")] })]);
  const silence_reply = await llm.next(4);
  assert.equal(get_accepted_drawings_for_tests(silence_reply, "draw-silent").length, 1);
  silence_reply.send([silence]);
  const outcome = db.prepare("SELECT processing_json->>'$.outcome.kind' kind FROM inbox_events WHERE id=?");
  await wait_for_for_tests(() => outcome.get(silent_ref)?.kind === "no_reply");
  assert.equal(get_delivery_for_tests(silent_ref), undefined);
  assert.deepEqual(await get_follow_up_for_tests(), history);

  const mute = await fetch(`http://127.0.0.1:${f.port}/v1/preferences/session/${session_ref}`, { method: "POST",
    headers: { Authorization: `Bearer ${config_token}`, "Content-Type": "application/json", "Idempotency-Key": randomUUID() },
    body: JSON.stringify({ action: "set", key: "ordinary_reminders", value: false, expected_version: 0, confirmed: true }),
  });
  assert.equal(mute.status, 200);
  t.mock.timers.setTime(close + 2 * hour + 11_000);
  const muted = await llm.next(5);
  const { input_ref: muted_ref, event: { checks: [muted_check] } } = get_watch_input_for_tests(muted);
  assert.ok(muted_check);
  const { candles: [muted_bar] } = sampled_candle.parse(muted_check.sample);
  muted.send([tool("draw-muted", "draw_chart", { context_ref: muted_check.record_ref,
    drawings: [build_watch_drawing_for_tests(muted_bar.open_time_ms, muted_bar.close, "Muted observation")] })]);
  const muted_reply = await llm.next(6);
  assert.equal(get_accepted_drawings_for_tests(muted_reply, "draw-muted").length, 1);
  muted_reply.send([{ type: "text", text: "Synthetic muted discussion" }], "end_turn");
  await wait_for_for_tests(() => get_delivery_for_tests(muted_ref)?.status === "cancelled");
  assert.equal(get_delivery_for_tests(muted_ref)?.reason, "ordinary_reminders_muted");
  assert.deepEqual(await get_follow_up_for_tests(), history);

  const revision = z.int().parse(db.prepare("SELECT revision FROM watches WHERE id=?").get(sibling)?.revision);
  const cancelled = await post_for_tests(path, { kind: "cancel_watch", args: { kind: "observation", watch_ref: sibling,
    expected_revision: revision, reason: "Synthetic sibling cancellation" } });
  assert.equal(cancelled.state, "cancelled");
  assert.equal(get_delivery_for_tests(input_ref)?.status, "sent");
  assert.deepEqual(await get_follow_up_for_tests(), []);
  assert.equal(db.prepare("SELECT count(*) n FROM order_attempts").get()?.n, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM jobs WHERE kind='submit_order'").get()?.n, 0);
});

test("HTTP chart retest with simulated market data links each stage to the submitted line and exact receipt", { timeout: 30_000 }, async t => {
  const minute = 60_000;
  const fixture = await create_http_watch_fixture_for_tests(t, { start_before_ms: 2 * minute + 20_000,
    best_bid_at: now => ({ time: now - 7000, price: "100" }) });
  const { close, db, f, post_for_tests, llm, start_agent_for_tests } = fixture;
  const { path, session_ref, register_watch_for_tests, get_delivery_for_tests } = await create_chart_watch_session_for_tests(fixture);
  const mark = { kind: "horizontal_line", start_ms: close - hour, price: "100" };
  const discussion = { instrument: "BTC", instrument_type: "perpetual", venue: "hyperliquid", network: "MAINNET",
    interval: "1h", as_of_ms: Date.now(), annotations: [{ ...mark, price: "99" }, mark] };
  const sent = await f.api(`/v1/messages?scope=session:${session_ref}`, { method: "POST", id: randomUUID(),
    body: { text: "模拟行情，核对第二条线", discussion } });
  assert.equal(sent.status, 201);
  const { event_ref } = z.object({ event_ref: z.uuid() }).parse(await sent.json());
  const trigger = { kind: "chart_retest", instrument: "BTC", interval: "15m", direction: "up", price: "100",
    line: { event_ref, annotation_index: 1 } };
  const watch = await register_watch_for_tests("模拟回踩", trigger);
  const sibling = await register_watch_for_tests("独立观察", trigger);
  const paused = await register_watch_for_tests("暂停恢复", trigger);
  const gap = await register_watch_for_tests("缺口", { ...trigger, price: "102", line: undefined });
  async function history() {
    const response = await f.api(`${path}?limit=100&desktop=1`);
    assert.equal(response.status, 200);
    return z.object({ watches: z.array(z.looseObject({ watch_ref: z.uuid(), revision: z.int() })),
      follow_up: z.array(http_follow_up) }).parse(await response.json());
  }
  async function row(ref = watch) {
    const value = (await history()).watches.find(w => w.watch_ref === ref);
    assert.ok(value);
    return value;
  }
  async function today() {
    const response = await f.api("/v1/personal/today");
    assert.equal(response.status, 200);
    const items = z.object({ items: z.array(z.looseObject({ kind: z.string(), title: z.string(), detail: z.string() })) })
      .parse(await response.json()).items.filter(item => item.kind === "watch");
    const desktop = await history();
    for (const item of items) {
      const source = desktop.watches.find(w => w.watch_ref === item.watch_ref);
      assert.ok(source);
      for (const key of ["stage", "record_ref", "touch_ref", "close_ref", "interruption_ref"]) assert.equal(item[key], source[key]);
    }
    return items.map(item => item.title).join(" ");
  }
  async function advance(index: number, ref = watch) {
    const slot = close + index * minute;
    t.mock.timers.setTime(slot + 11_000);
    await wait_for_for_tests(() => db.prepare("SELECT checked_slot_ms FROM market_watch_state WHERE watch_id=?").get(ref)?.checked_slot_ms === slot);
  }
  assert.partialDeepStrictEqual(await row(), { stage: "unsampled", checked_slot_ms: null, origin: { event_ref },
    chart_line: { annotation_index: 1, interval: "1h", price: "100", start_ms: mark.start_ms, as_of_ms: discussion.as_of_ms } });
  assert.doesNotMatch(await today(), /触发|已触碰|已确认/);
  await advance(-2);
  const touched = await row();
  assert.equal(touched.stage, "touched");
  assert.equal(touched.touch_ref, z.uuid().parse(touched.record_ref));
  assert.match(await today(), /已触碰，待收盘/);
  for (const kind of ["pause_watch", "resume_watch", "pause_watch"]) {
    const expected_revision = (await row(paused)).revision;
    await post_for_tests(path, { kind, args: { kind: "observation", watch_ref: paused, expected_revision, reason: "模拟暂停恢复" } });
    assert.partialDeepStrictEqual(await row(paused), { stage: kind === "pause_watch" ? "paused" : "unsampled", checked_slot_ms: null });
    assert.equal((await row(paused)).last_check, undefined);
  }
  await advance(-1);
  const expiring = await register_watch_for_tests("到期", { ...trigger, expires_at_ms: close });
  await advance(0);
  const confirmed = await row();
  assert.partialDeepStrictEqual(confirmed, { stage: "confirmed", touch_ref: touched.record_ref, close_ref: confirmed.record_ref,
    last_check: { kind: "close", price: "101", disposition: "baseline" } });
  assert.match(await today(), /收盘已确认，待回踩/);
  await wait_for_for_tests(() => db.prepare("SELECT status FROM watches WHERE id=?").get(expiring)?.status === "completed");
  assert.equal((await row(expiring)).stage, "expired");
  assert.equal(db.prepare("SELECT count(*) n FROM inbox_events WHERE source=?").get(market_watch_source)?.n, 0);
  await advance(1);
  const hit = await row();
  assert.partialDeepStrictEqual(hit, { stage: "retested", trigger_generation: 1, touch_ref: touched.record_ref, close_ref: confirmed.record_ref });
  assert.notEqual(hit.record_ref, (await row(sibling)).record_ref);
  assert.equal((await today()).match(/已回踩触发/g)?.length, 2);
  start_agent_for_tests();
  const first = await llm.next(0);
  first.send([{ type: "text", text: "模拟行情原图" }], "end_turn");
  const review = await llm.next(1);
  const { input_ref } = get_watch_input_for_tests(review);
  const original = build_watch_drawing_for_tests(mark.start_ms, "100", "用户已提交的观察线");
  const sampled = build_watch_drawing_for_tests(close, "100", "模拟行情回踩");
  review.send([
    tool("retest", "draw_chart", { context_ref: hit.record_ref, drawings: [sampled] }),
    tool("original", "draw_chart", { context_ref: hit.record_ref, drawings: [original] }),
    tool("wrong-line", "draw_chart", { context_ref: hit.record_ref,
      drawings: [build_watch_drawing_for_tests(mark.start_ms, "99", "未触发的另一条线")] }),
    tool("mixed", "draw_chart", { context_ref: hit.record_ref, drawings: [sampled, original] }),
  ]);
  const reply = await llm.next(2);
  assert.equal(get_accepted_drawings_for_tests(reply, "retest")[0]?.interval, "15m");
  assert.partialDeepStrictEqual(get_accepted_drawings_for_tests(reply, "original")[0], { interval: "1h", annotation: mark });
  for (const id of ["wrong-line", "mixed"]) {
    assert.deepEqual(get_tool_result_for_tests(reply, id), { error: true, value: { kind: "rejected", reason: "invalid_reference" } });
  }
  reply.send([{ type: "text", text: "模拟行情回踩" }], "end_turn");
  await wait_for_for_tests(() => get_delivery_for_tests(input_ref)?.status === "sent");
  const published = (await history()).follow_up;
  assert.equal(published.length, 1);
  const checks = z.array(z.looseObject({ disposition: z.string() })).parse(published[0]?.event.checks);
  assert.deepEqual(new Set(checks.filter(c => c.disposition === "triggered").map(c => c.record_ref)),
    new Set([hit.record_ref, (await row(sibling)).record_ref]));
  await advance(3, gap);
  assert.partialDeepStrictEqual(await row(gap), { stage: "interrupted", last_check: { kind: "unknown", reason: "missed_slot" } });
  assert.match(await today(), /采样中断，条件未知/);
  const revoked = await post_for_tests(path, { kind: "cancel_watch", args: { kind: "observation", watch_ref: gap,
    expected_revision: (await row(gap)).revision, reason: "撤回同批观察" } });
  assert.equal(revoked.state, "cancelled");
  assert.deepEqual((await history()).follow_up, []);
  assert.doesNotMatch(await today(), /采样中断/);
  assert.equal(db.prepare("SELECT count(*) n FROM order_attempts").get()?.n, 0);
});

const native_watch_evidence = process.env.HRAFN_NATIVE_WATCH_EVIDENCE;
test("native Watch card controls one exact HTTP chart observation", { skip: !native_watch_evidence, timeout: 70_000 }, async t => {
  const minute = 60_000;
  let bid = "99";
  const fixture = await create_http_watch_fixture_for_tests(t, { chart_history: true, start_before_ms: 3 * minute + 20_000,
    best_bid_at: now => ({ time: now - 7000, price: bid }) });
  const { f, db, close, create_for_tests, post_for_tests } = fixture;
  const { session_ref, path, register_watch_for_tests } = await create_chart_watch_session_for_tests(fixture);
  const other = await create_for_tests("Independent chart session");
  const mark = { kind: "horizontal_line", start_ms: close - 2 * hour, price: "100" };
  const source = await f.api("/v1/messages?scope=session:" + session_ref, { method: "POST", id: randomUUID(), body: {
    text: "观察第二条线，收盘后再看回踩", discussion: { instrument: "BTC", instrument_type: "perpetual",
      venue: "hyperliquid", network: "MAINNET", interval: "1h", as_of_ms: close - hour,
      annotations: [{ ...mark, price: "97" }, mark] },
  } });
  assert.equal(source.status, 201);
  const { event_ref } = z.object({ event_ref: z.uuid() }).parse(await source.json());
  const trigger = { kind: "chart_retest", instrument: "BTC", interval: "15m", direction: "up" };
  const ref = await register_watch_for_tests("原图第二条线 · 观察回踩", { ...trigger, price: "100", line: { event_ref, annotation_index: 1 } });
  const sibling = await register_watch_for_tests("独立观察线", { ...trigger, price: "110" });
  const expiring = await register_watch_for_tests("即将到期的观察", { ...trigger, price: "111", expires_at_ms: close - minute });
  const review = await register_watch_for_tests("计划复查", { kind: "review", due_at_ms: close + hour }, "核对公开行情");
  async function read_watch(watch_ref: string) {
    const { watches } = z.object({ watches: z.array(z.looseObject({ watch_ref: z.uuid(), revision: z.int() })) })
      .parse(await (await f.api(path + "?desktop=1&limit=100")).json());
    return watches.find(watch => watch.watch_ref === watch_ref)!;
  }
  const count_checks = () => db.prepare("SELECT count(*) n FROM context_records WHERE source=? AND scope_json->>'$.watch_ref'=?")
    .get(market_watch_source, ref)?.n;
  async function advance(offset: number, watch = ref) {
    const slot = close + offset * minute;
    t.mock.timers.setTime(slot + 11000);
    await wait_for_for_tests(() => db.prepare("SELECT checked_slot_ms FROM market_watch_state WHERE watch_id=?").get(watch)?.checked_slot_ms === slot);
  }
  await advance(-3);
  const original = await read_watch(ref);
  assert.equal(original.control, "pause");
  assert.equal((await read_watch(review)).control, undefined);
  const checks = count_checks();
  const r = await start_watch_control_replay_for_tests(t, f, [session_ref, other], native_watch_evidence!);
  const pause = "watch-pause-" + ref;
  const resume = "watch-resume-" + ref;
  const painted = (id: string) => (s: { watch_controls: string[] }) => s.watch_controls.includes(id);
  async function show_control(id: string) {
    let state = await r.inspect();
    for (let i = 0; i < 5 && !painted(id)(state); i++) state = await r.inspect("scroll,960,360,-125");
    assert.ok(painted(id)(state), JSON.stringify(state));
  }
  await r.until(s => s.index === 0 && s.ready, "connected to chart session");
  await r.inspect("button,toggle-watch");
  await r.until(painted("watch-observations"), "observations section loaded");
  await r.inspect("button,watch-observations");
  await show_control(pause);
  await r.inspect("shot,01-active");
  const release_pause = r.hold_response();
  await r.inspect("button," + pause, "no-button," + pause, "no-button," + resume, "shot,02-submitting");
  await wait_for_for_tests(() => r.requests.length === 1);
  assert.deepEqual(r.requests[0]?.body.args, { kind: "observation", watch_ref: ref, expected_revision: original.revision, reason: "用户从桌面暂停观察" });
  release_pause();
  await r.until(painted(resume), "paused card became resumable");
  const paused = await read_watch(ref);
  assert.partialDeepStrictEqual(paused, { control: "resume", stage: "paused", origin: original.origin, chart_line: original.chart_line });
  await r.inspect("shot,03-user-paused", "button,watch-line-" + ref);
  const history = await r.until(s => s.history && !!s.chart?.history_mark, "original plotted line");
  assert.equal(history.dialogue_target, event_ref);
  assert.deepEqual(history.chart?.history_mark, mark);
  await r.inspect("shot,04-original-line", "button,restore");
  bid = "101";
  await advance(-1, sibling);
  assert.equal(count_checks(), checks);
  assert.partialDeepStrictEqual(await read_watch(expiring), { stage: "expired" });
  assert.equal((await read_watch(expiring)).control, undefined);
  await r.inspect("button,toggle-watch");
  await r.until(painted("watch-observations"), "observations section loaded");
  await r.inspect("button,watch-observations");
  await show_control(resume);
  const release_resume = r.hold_response();
  await r.inspect("button," + resume, "no-button," + resume);
  await wait_for_for_tests(() => r.requests.length === 2);
  assert.equal(r.requests[1]?.body.args.expected_revision, paused.revision);
  await r.inspect("button,session-open-1");
  await r.until(s => s.index === 1 && s.ready, "another session before receipt");
  await r.inspect("button,toggle-watch");
  release_resume();
  const empty = await r.inspect("wait,350", "shot,05-other-session");
  assert.equal(empty.watch_control_notice, null);
  assert.ok(!painted(pause)(empty) && !painted(resume)(empty));
  await r.inspect("button,session-open-0");
  await r.until(s => s.index === 0 && s.ready, "back to original session");
  await r.inspect("button,toggle-watch");
  await r.until(painted("watch-observations"), "observations section loaded");
  await r.inspect("button,watch-observations");
  await show_control(pause);
  assert.partialDeepStrictEqual(await read_watch(ref), { stage: "unsampled", checked_slot_ms: null, chart_line: original.chart_line });
  await r.inspect("shot,06-waiting-for-baseline");
  await advance(0);
  assert.equal((await read_watch(ref)).stage, "waiting");
  await advance(2);
  assert.equal((await read_watch(ref)).stage, "interrupted");
  // The button was painted before the missed slot changed the watch revision.
  await r.inspect("button," + pause);
  await r.until(s => s.watch_control_notice?.[1] === true && painted(pause)(s), "stale request was refused and refreshed");
  assert.partialDeepStrictEqual(r.requests[2]?.receipt, { state: "refused", reason: "invalid_watch" });
  await r.inspect("shot,07-data-interruption-and-stale-version");
  const release_before_revoke = r.hold_response();
  await r.inspect("button," + pause);
  await wait_for_for_tests(() => r.requests.length === 4);
  r.revoke();
  await r.inspect("button,refresh-watch");
  await r.until(s => !s.ready && !painted(pause)(s) && !painted(resume)(s), "watch access removed");
  release_before_revoke();
  const revoked = await r.inspect("wait,350", "shot,08-revoked");
  assert.equal(revoked.watch_control_notice, null);
  assert.equal(new Set(r.requests.map(request => request.request_id)).size, 4);
  for (const table of ["orders", "order_attempts"]) assert.equal(db.prepare("SELECT count(*) n FROM " + table).get()?.n, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM jobs WHERE kind='submit_order'").get()?.n, 0);
  await r.finish();
});

test("Core restarts a paused source-backed Watch and replaces a stale batched wake exactly once", { timeout: 35_000 }, async t => {
  const minute = 60_000;
  let bid = "99";
  const fixture = await create_http_watch_fixture_for_tests(t, { start_before_ms: 2 * minute + 20_000,
    best_bid_at: now => ({ time: now - 7000, price: bid }) });
  const { close, f, db, llm, post_for_tests, restart_core_for_tests, start_agent_for_tests } = fixture;
  const { session_ref, path, register_watch_for_tests, get_follow_up_for_tests, get_delivery_for_tests } =
    await create_chart_watch_session_for_tests(fixture);
  const annotation = (price: string) => ({ kind: "horizontal_line", start_ms: close - hour, price });
  const source = await f.api(`/v1/messages?scope=session:${session_ref}`, { method: "POST", id: randomUUID(), body: {
    text: "Synthetic source with two different lines", discussion: { instrument: "BTC", instrument_type: "perpetual",
      venue: "hyperliquid", network: "MAINNET", interval: "1h", as_of_ms: Date.now(), annotations: [annotation("100"), annotation("105")] },
  } });
  assert.equal(source.status, 201);
  const { event_ref } = z.object({ event_ref: z.uuid() }).parse(await source.json());
  const chart = { kind: "chart_retest", instrument: "BTC", interval: "15m", direction: "up" };
  const controlled = await register_watch_for_tests("Paused original line", { ...chart, price: "100", line: { event_ref, annotation_index: 0 } });
  const revised = await register_watch_for_tests("Original line to revise", { ...chart, price: "105", line: { event_ref, annotation_index: 1 } });
  const closing = await register_watch_for_tests("Independent close", { kind: "candle_close", instrument: "BTC", interval: "15m" });
  const expired = await register_watch_for_tests("Paused until expiry", { ...chart, price: "108", expires_at_ms: close });
  await register_watch_for_tests("Independent high line", { ...chart, price: "109" });
  await register_watch_for_tests("Independent higher line", { ...chart, price: "110" });
  const state = (ref: string) => db.prepare(`SELECT w.revision,w.status,w.trigger_generation,w.intent_json,w.registration_json,
    s.checked_slot_ms,s.baseline_json->>'$.stage' stage FROM watches w LEFT JOIN market_watch_state s ON s.watch_id=w.id WHERE w.id=?`).get(ref);
  const target = (watch_ref: string) => ({ kind: "observation", watch_ref, expected_revision: state(watch_ref)?.revision, reason: "Synthetic user request" });
  const count_checks = (ref: string) => db.prepare(`SELECT count(*) n FROM context_records WHERE source=? AND scope_json->>'$.watch_ref'=?`)
    .get(market_watch_source, ref)?.n;
  async function advance(index: number, ref: string) {
    const slot = close + index * minute;
    t.mock.timers.setTime(slot + 11000);
    await wait_for_for_tests(() => state(ref)?.checked_slot_ms === slot);
  }
  async function history() {
    return z.object({ watches: z.array(z.looseObject({ watch_ref: z.uuid() })) })
      .parse(await (await f.api(`${path}?desktop=1&limit=100`)).json()).watches;
  }
  start_agent_for_tests();
  (await llm.next(0)).send([{ type: "text", text: "Synthetic chart sources received" }], "end_turn");
  await advance(-2, controlled);
  const original = state(controlled);
  const pause = { kind: "pause_watch", args: target(controlled) };
  const key = randomUUID();
  async function send_pause() {
    const response = await f.api(path, { method: "POST", body: pause, id: key });
    assert.equal(response.status, 200);
    return z.looseObject({ state: z.string() }).parse(await response.json());
  }
  const paused = await send_pause();
  assert.partialDeepStrictEqual(paused, { state: "paused", watch_ref: controlled, revision: Number(original?.revision) + 1 });
  assert.deepEqual(await send_pause(), paused);
  assert.equal((await post_for_tests(path, pause)).state, "refused");
  await post_for_tests(path, { kind: "pause_watch", args: target(expired) });
  bid = "101";
  await advance(-1, revised);
  assert.equal(count_checks(controlled), 1);
  await restart_core_for_tests(close + 11_000, { wait_for_today: false });
  const mixed = await llm.next(1);
  const original_wake = get_watch_input_for_tests(mixed);
  assert.ok(original_wake.event.checks.some(check => check.watch_ref === revised));
  assert.equal(count_checks(controlled), 1);
  assert.partialDeepStrictEqual((await history()).find(row => row.watch_ref === controlled), { stage: "paused", origin: { event_ref } });
  assert.partialDeepStrictEqual((await history()).find(row => row.watch_ref === expired), { stage: "expired" });
  assert.match(String((await post_for_tests(path, { kind: "list_watches" })).text), new RegExp(`${expired} v\\d+ expired`));
  assert.equal((await post_for_tests(path, { kind: "resume_watch", args: target(expired) })).state, "refused");
  const old_intent = JSON.parse(z.string().parse(state(revised)?.intent_json));
  const replacement = await post_for_tests(path, { kind: "replace_watch", args: { ...target(revised),
    draft: { ...old_intent, purpose: "Revised line", trigger: { ...chart, price: "106" } },
  } });
  const replacement_ref = z.uuid().parse(replacement.watch_ref);
  assert.equal(state(revised)?.status, "superseded");
  mixed.send([{ type: "text", text: "Stale mixed wake must not publish" }], "end_turn");
  const recheck = await llm.next(2);
  const corrected = get_watch_input_for_tests(recheck);
  assert.notEqual(corrected.input_ref, original_wake.input_ref);
  assert.ok(corrected.event.checks.every(check => check.watch_ref !== revised && check.watch_ref !== replacement_ref));
  assert.deepEqual(corrected.event.checks.find(check => check.watch_ref === closing), original_wake.event.checks.find(check => check.watch_ref === closing));
  recheck.send([{ type: "text", text: "Current sibling close" }], "end_turn");
  await wait_for_for_tests(() => get_delivery_for_tests(corrected.input_ref)?.status === "sent");
  assert.equal(get_delivery_for_tests(original_wake.input_ref), undefined);
  assert.deepEqual((await get_follow_up_for_tests()).map(row => row.input_ref), [corrected.input_ref]);
  await restart_core_for_tests(close + 11_000, { wait_for_today: false });
  assert.equal(db.prepare("SELECT count(*) n FROM inbox_events WHERE source=?").get(market_watch_source)?.n, 2);
  const resume = await post_for_tests(path, { kind: "resume_watch", args: target(controlled) });
  assert.equal(resume.state, "resumed");
  assert.equal(state(controlled)?.intent_json, original?.intent_json);
  assert.equal(JSON.parse(z.string().parse(state(controlled)?.registration_json)).input_ref,
    JSON.parse(z.string().parse(original?.registration_json)).input_ref);
  assert.equal(count_checks(controlled), 1);
  await advance(1, controlled);
  assert.equal(state(controlled)?.stage, "waiting");
  assert.equal(state(controlled)?.trigger_generation, 0);
  bid = "99";
  await advance(3, controlled);
  assert.equal(state(controlled)?.stage, "interrupted");
  bid = "101";
  await advance(4, controlled);
  assert.equal(state(controlled)?.stage, "touched");
  assert.equal(state(controlled)?.trigger_generation, 0);
  const episode = randomUUID();
  const opening = randomUUID();
  const closure = randomUUID();
  for (const id of [opening, closure]) db.prepare(`INSERT INTO context_records
    (id,kind,session_id,scope_json,source,source_revision,revision,content_json,schema_version,created_at)
    VALUES (?,'evidence',?,'{}','synthetic','1',1,'{}',1,?)`).run(id, session_ref, close);
  db.prepare(`INSERT INTO trading_episodes (id,session_id,system_id,pinned_version_id,status,attribution_record_id,
    closure_record_id,started_at,finished_at) SELECT ?,id,system_id,default_version_id,'ended',?,?,?,? FROM trading_sessions WHERE id=?`)
    .run(episode, opening, closure, close, Date.now(), session_ref);
  const next = await post_for_tests(path, { kind: "system_version", completed_episode_refs: [episode], content: { trading_logic: "Revised synthetic logic",
    entry_exit_conditions: "Synthetic observations", position_management: "Synthetic management" } });
  assert.equal(next.state, "presented", JSON.stringify(next));
  assert.equal((await post_for_tests(path, z.looseObject({}).parse(next.approve))).state, "confirmed");
  await wait_for_for_tests(() => state(controlled)?.status === "cancelled");
  assert.deepEqual(await get_follow_up_for_tests(), []);
  for (const table of ["orders", "order_attempts"]) assert.equal(db.prepare(`SELECT count(*) n FROM ${table}`).get()?.n, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM jobs WHERE kind='submit_order'").get()?.n, 0);
});

test("HTTP Agent pauses and resumes one Watch with canonical retries and lists expired Watches", { timeout: 25_000 }, async t => {
  const fixture = await create_http_watch_fixture_for_tests(t, { best_bid_at: now => ({ time: now - 7000, price: "101" }) });
  const { close, f, db, llm, start_agent_for_tests } = fixture;
  const { session_ref, register_watch_for_tests } = await create_chart_watch_session_for_tests(fixture);
  const trigger = { kind: "chart_retest", instrument: "BTC", interval: "15m", direction: "up", price: "100" };
  const watch_ref = await register_watch_for_tests("Chosen line", trigger);
  const sibling = await register_watch_for_tests("Separate line", { ...trigger, price: "105" });
  const expired = await register_watch_for_tests("Past deadline", { ...trigger, expires_at_ms: close });
  const state = (ref: string) => db.prepare(`SELECT revision,status,registration_json->>'$.input_ref' source,
    registration_json->>'$.control_input_ref' control FROM watches WHERE id=?`).get(ref);
  t.mock.timers.setTime(close);
  await wait_for_for_tests(() => state(expired)?.status === "completed");
  start_agent_for_tests();
  async function send_text(text: string) {
    const response = await f.api(`/v1/messages?scope=session:${session_ref}`, { method: "POST", id: randomUUID(), body: { text } });
    assert.equal(response.status, 201);
    return z.object({ event_ref: z.uuid() }).parse(await response.json()).event_ref;
  }
  const list_rows = (step: WatchModelStep, id: string) => {
    const result = get_tool_result_for_tests(step, id);
    assert.equal(result.error, false);
    return z.object({ watches: z.array(z.looseObject({ watch_ref: z.uuid(), status: z.string(), revision: z.int() })) })
      .parse(JSON.parse(z.object({ context_json: z.string() }).parse(result.value).context_json)).watches;
  };
  const is_processed = (ref: string) => db.prepare("SELECT semantic_status FROM inbox_events WHERE id=?").get(ref)?.semantic_status === "processed";
  const original_source = state(watch_ref)?.source;
  const independent = state(sibling);
  const pause_input = await send_text("Pause the Chosen line, and list expired observations.");
  const pause_list = await llm.next(0);
  for (const name of ["pause_watch", "resume_watch", "list_watches"]) assert.ok(pause_list.body.tools.some(tool => tool.name === name));
  pause_list.send([tool("find-active", "list_watches", { status: "active" }), tool("find-expired", "list_watches", { status: "expired" })]);
  const pause = await llm.next(1);
  const chosen = list_rows(pause, "find-active").find(row => row.watch_ref === watch_ref);
  assert.partialDeepStrictEqual(chosen, { purpose: "Chosen line", price: "100" });
  assert.deepEqual(list_rows(pause, "find-expired").map(row => [row.watch_ref, row.status]), [[expired, "expired"]]);
  const pause_args = { kind: "observation", watch_ref, expected_revision: chosen?.revision, reason: "The user paused this line" };
  pause.send([tool("pause", "pause_watch", pause_args), tool("pause-retry", "pause_watch", pause_args)]);
  const paused = await llm.next(2);
  assert.partialDeepStrictEqual(state(watch_ref), { status: "interrupted", source: original_source, control: pause_input });
  const controls = (step: WatchModelStep) => JSON.parse(z.string().parse(step.body.messages[0]?.content)).context.watch_controls;
  assert.deepEqual(controls(paused), [{ watch_ref, revision: (chosen?.revision ?? 0) + 1, status: "paused" }]);
  const effects = (name: string) => db.prepare(`SELECT id,canonical_call_id,status FROM tool_calls WHERE tool_name=? ORDER BY rowid`).all(name);
  assert.equal(effects("pause_watch").length, 2);
  assert.equal(effects("pause_watch")[1]?.canonical_call_id, effects("pause_watch")[0]?.id);
  paused.send([{ type: "text", text: "The Chosen line is paused." }], "end_turn");
  await wait_for_for_tests(() => is_processed(pause_input));
  const resume_input = await send_text("Resume the Chosen line.");
  (await llm.next(3)).send([tool("find-paused", "list_watches", { status: "paused" })]);
  const resume = await llm.next(4);
  const paused_rows = list_rows(resume, "find-paused");
  assert.deepEqual(paused_rows.map(row => [row.watch_ref, row.status]), [[watch_ref, "paused"]]);
  const resume_args = { kind: "observation", watch_ref, expected_revision: paused_rows[0]?.revision, reason: "The user resumed this line" };
  resume.send([tool("resume", "resume_watch", resume_args), tool("resume-retry", "resume_watch", resume_args)]);
  const resumed = await llm.next(5);
  assert.deepEqual(controls(resumed), [{ watch_ref, revision: (paused_rows[0]?.revision ?? 0) + 1, status: "resumed" }]);
  assert.partialDeepStrictEqual(state(watch_ref), { status: "active", source: original_source, control: resume_input });
  assert.deepEqual(state(sibling), independent);
  assert.equal(effects("resume_watch").length, 2);
  assert.equal(effects("resume_watch")[1]?.canonical_call_id, effects("resume_watch")[0]?.id);
  resumed.send([{ type: "text", text: "The Chosen line is active and awaiting fresh data." }], "end_turn");
  await wait_for_for_tests(() => is_processed(resume_input));
  assert.equal(db.prepare("SELECT count(*) n FROM order_attempts").get()?.n, 0);
});

test("HTTP price-cross Watch draws the sampled best bid in its source-time 15m bar", { timeout: 20_000 }, async t => {
  const quarter = candle_interval_ms["15m"];
  const minute = 60_000;
  let bid = "99";
  const fixture = await create_http_watch_fixture_for_tests(t, { best_bid_at: now => ({ time: now - 7000, price: bid }) });
  const { close, f, llm, db, start_agent_for_tests } = fixture;
  const { session_ref, register_watch_for_tests, get_follow_up_for_tests, get_delivery_for_tests } =
    await create_chart_watch_session_for_tests(fixture);
  const watch_ref = await register_watch_for_tests("Mark the synthetic BTC bid crossing", {
    kind: "price_cross", instrument: "BTC", direction: "up", price: "100", cooldown_ms: 0,
  });
  start_agent_for_tests();

  const baseline_slot = close + quarter;
  t.mock.timers.setTime(baseline_slot + 11_000);
  const receipt = db.prepare(`SELECT id,content_json->>'$.disposition' disposition FROM context_records
    WHERE source=? AND source_revision=? AND scope_json->>'$.watch_ref'=?`);
  const baseline_for_tests = () => receipt.get(market_watch_source, String(baseline_slot), watch_ref);
  await wait_for_for_tests(() => baseline_for_tests()?.disposition === "baseline");
  const baseline_ref = z.uuid().parse(baseline_for_tests()?.id);
  assert.equal(llm.requests.length, 0);
  assert.deepEqual(await get_follow_up_for_tests(), []);

  const cross_slot = baseline_slot + minute;
  const source_time_ms = cross_slot + 4000;
  bid = "102.3";
  t.mock.timers.setTime(cross_slot + 11_000);
  const review = await llm.next(0);
  const { input_ref, event: { checks } } = get_watch_input_for_tests(review);
  assert.equal(checks.length, 1);
  const [check] = checks;
  assert.ok(check);
  assert.equal(check.watch_ref, watch_ref);
  assert.partialDeepStrictEqual(check.sample, { kind: "best_bid", status: "current", source_time_ms, price: bid });
  const sample = z.object({ source_time_ms: z.int(), price: z.string() }).parse(check.sample);
  const start_ms = sample.source_time_ms - sample.source_time_ms % quarter;
  const drawing = build_watch_drawing_for_tests(start_ms, sample.price, "Sampled BTC bid");
  const args = { context_ref: check.record_ref, drawings: [drawing] };
  review.send([
    tool("reuse-baseline-receipt", "draw_chart", { context_ref: baseline_ref, drawings: [drawing] }),
    tool("draw-trigger-threshold", "draw_chart", { context_ref: check.record_ref,
      drawings: [build_watch_drawing_for_tests(start_ms, "100", "Trigger threshold")] }),
    tool("draw-best-bid", "draw_chart", args),
  ]);
  const reply = await llm.next(1);
  for (const id of ["reuse-baseline-receipt", "draw-trigger-threshold"]) {
    assert.deepEqual(get_tool_result_for_tests(reply, id), { error: true, value: { kind: "rejected", reason: "invalid_reference" } });
  }
  const drawings = get_accepted_drawings_for_tests(reply, "draw-best-bid");
  assert.deepEqual(drawings, [{ ...drawing, annotation: { kind: "horizontal_line", start_ms: baseline_slot, price: "102.3" },
    drawing_ref: drawings[0]?.drawing_ref, instrument: "BTC", interval: "15m", as_of_ms: source_time_ms, revision: 1, removed: false }]);
  const text = "Synthetic BTC bid crossed above its observation threshold";
  reply.send([{ type: "text", text }], "end_turn");
  await wait_for_for_tests(() => get_delivery_for_tests(input_ref)?.status === "sent");
  const history = await get_follow_up_for_tests();
  assert.equal(history.length, 1);
  assert.partialDeepStrictEqual(history[0], { input_ref, text, delivery: "sent", event: { kind: "market_observation" }, chart_drawings: drawings });

  // A later check can be silent. The next question still refers to the published chart.
  bid = "99";
  t.mock.timers.setTime(cross_slot + minute + 11_000);
  await wait_for_for_tests(() => receipt.get(market_watch_source, String(cross_slot + minute), watch_ref)?.disposition === "no_crossing");
  bid = "101";
  t.mock.timers.setTime(cross_slot + 2 * minute + 11_000);
  const silent = await llm.next(2);
  const { input_ref: silent_ref } = get_watch_input_for_tests(silent);
  silent.send([silence]);
  await wait_for_for_tests(() => db.prepare("SELECT processing_json->>'$.outcome.kind' kind FROM inbox_events WHERE id=?")
    .get(silent_ref)?.kind === "no_reply");
  assert.deepEqual(await get_follow_up_for_tests(), history);

  // Align HTTP ingress with the database worker's publication clock after the synthetic crossings.
  const sent = get_delivery_for_tests(input_ref);
  const published_at = z.int().parse(sent?.finished_at);
  t.mock.timers.setTime(Math.max(Date.now(), published_at));
  const scope_query = `?scope=session:${session_ref}`;
  const question = await f.api(`/v1/messages${scope_query}`, { method: "POST", id: "watch-chart-question",
    body: { text: "What would invalidate that observation?" } });
  assert.equal(question.status, 201);
  const { event_ref: question_ref } = z.object({ event_ref: z.uuid() }).parse(await question.json());
  const timing = db.prepare(`SELECT m.finished_at,a.received_at,a.seq AS question_seq,e.seq AS watch_seq,
    a.principal_json->>'$.kind' AS principal_kind FROM inbox_events a JOIN inbox_events e ON e.id=?
    JOIN outbox_messages m ON m.id=? WHERE a.id=?`).get(input_ref, z.uuid().parse(sent?.id), question_ref);
  t.diagnostic(JSON.stringify(timing));
  assert.partialDeepStrictEqual(timing, { finished_at: published_at, received_at: Date.now(),
    watch_seq: history[0]?.seq, principal_kind: "user" });
  assert.equal(timing?.question_seq, z.int().parse(timing?.watch_seq) + 2);

  const follow_up = await llm.next(3);
  const previous = z.object({ context: z.object({ previous_watch_chart: z.strictObject({ seq: z.int(), text: z.string(),
    chart_drawings: z.array(chart_drawing) }) }) }).parse(JSON.parse(z.string().parse(follow_up.body.messages[0]?.content)));
  assert.deepEqual(previous.context.previous_watch_chart, { seq: history[0]?.seq, text, chart_drawings: drawings });
  assert.ok(follow_up.body.tools.some(({ name }) => name === "record_order_confirmation"));
  follow_up.send([tool("borrow-watch-receipt", "draw_chart", args)]);
  const follow_up_reply = await llm.next(4);
  assert.deepEqual(get_tool_result_for_tests(follow_up_reply, "borrow-watch-receipt"), {
    error: true, value: { kind: "rejected", reason: "invalid_reference" },
  });
  const answer = "A subsequent drop below the marked level would invalidate it.";
  follow_up_reply.send([{ type: "text", text: answer }], "end_turn");
  const ordinary_delivery = db.prepare("SELECT status FROM outbox_messages WHERE dedupe_key=?");
  await wait_for_for_tests(() => ordinary_delivery.get(`http:reply:${question_ref}`)?.status === "sent");
  const ordinary_result = await f.api(`/v1/results/watch-chart-question${scope_query}`);
  assert.equal(ordinary_result.status, 200);
  const ordinary = z.object({ state: z.string(), text: z.string(), delivery: z.object({ status: z.string() }),
    chart_drawings: z.array(chart_drawing).optional() }).parse(await ordinary_result.json());
  assert.deepEqual(ordinary, { state: "reply", text: answer, delivery: { status: "available" } });
  assert.deepEqual(await get_follow_up_for_tests(), history);
  assert.equal(db.prepare("SELECT count(*) n FROM inbox_events WHERE source=?").get(market_watch_source)?.n, 2);
  const viewport = { instrument: "BTC", interval: "15m", as_of_ms: Date.now(), visible_from_ms: baseline_slot, visible_to_ms: Date.now() };
  const layer = { message_ref: sent?.id, drawing_refs: [drawings[0]!.drawing_ref] };
  const ask = (id: string, extra: object) => f.api(`/v1/messages${scope_query}`, { method: "POST", id,
    body: { text: "What is the line on this chart?", ...extra } });
  assert.equal((await ask("without-chart", { watch_layer: layer })).status, 400);
  assert.equal((await ask("duplicate-layer", { chart_context: viewport, watch_layer: { ...layer,
    drawing_refs: [...layer.drawing_refs, ...layer.drawing_refs] } })).status, 400);
  const next = await ask("watch-chart-later", { chart_context: viewport, watch_layer: layer });
  assert.equal(next.status, 201);
  const later = await llm.next(5);
  const later_context = JSON.parse(z.string().parse(later.body.messages[0]?.content)).context;
  assert.equal(later_context.previous_watch_chart, undefined);
  assert.deepEqual(later_context.reported_watch_layer, { seq: history[0]?.seq, drawings });
  later.send([{ type: "text", text: "Done" }], "end_turn");
  const { event_ref } = z.object({ event_ref: z.uuid() }).parse(await next.json());
  await wait_for_for_tests(() => ordinary_delivery.get(`http:reply:${event_ref}`)?.status === "sent");
  const rejected = [{ chart_context: viewport }, { chart_context: { ...viewport, instrument: "ETH" }, watch_layer: layer },
    { chart_context: viewport, watch_layer: { ...layer, message_ref: randomUUID() } },
    { chart_context: viewport, watch_layer: { ...layer, drawing_refs: [randomUUID()] } },
    { chart_context: { ...viewport, as_of_ms: source_time_ms - 1 }, watch_layer: layer }];
  for (const [index, extra] of rejected.entries()) {
    const response = await ask(`watch-layer-${index}`, extra);
    assert.equal(response.status, 201);
    const turn = await llm.next(6 + index);
    assert.equal(JSON.parse(z.string().parse(turn.body.messages[0]?.content)).context.reported_watch_layer, undefined);
    turn.send([{ type: "text", text: "No active layer supplied." }], "end_turn");
    const ref = z.object({ event_ref: z.uuid() }).parse(await response.json()).event_ref;
    await wait_for_for_tests(() => ordinary_delivery.get(`http:reply:${ref}`)?.status === "sent");
  }
});

const chart_watch_frames = process.env.HRAFN_NATIVE_CHART_WATCH_FRAMES;
if (chart_watch_frames) {
  const archive_path = process.env.HRAFN_NATIVE_CHART_WATCH_HISTORY;
  const name = archive_path ? "Native chart Watch compares archived Hyperliquid quotes after a user drags the Agent line"
    : "Native chart Watch compares the same return after a user drags the Agent line";
  test(name, { timeout: 100_000 }, async t => run_native_chart_watch_for_tests(t, chart_watch_frames,
    archive_path ? await load_chart_watch_archive_for_tests(archive_path) : undefined));
}

async function run_native_chart_watch_for_tests(t: TestContext, directory: string, archive?: ChartWatchArchive) {
  const output = resolve(directory);
  await mkdir(dirname(output), { recursive: true });
  await mkdir(output);
  const evidence: Record<string, unknown> = {};
  t.after(() => writeFile(resolve(output, "evidence.json"), JSON.stringify(evidence, null, 2)));
  const quarter = candle_interval_ms["15m"];
  const minute = 60_000;
  // The Agent uses its real process clock. Keep the entire Core replay in its past.
  const now = archive?.data.cutoff_ms ?? Date.now() - 3 * quarter;
  const anchor = archive?.data.anchor_ms ?? now - now % quarter - 4 * quarter;
  const replay_bar = archive?.hit_bar.t ?? now - now % quarter + quarter;
  const wick = archive?.wick ?? "49660";
  const body = archive?.body ?? "49762";
  let bid: string | undefined;
  const fixture = await create_http_watch_fixture_for_tests(t, {
    close_at_ms: now, start_before_ms: 0, replay_only: true,
    best_bid_at: archive?.get_book_for_tests ?? (time => ({ time: bid ? time - 7000 : time - 120_000, price: bid ?? "49782" })),
    candles_at: archive?.get_candles_for_tests ?? (req => {
      const step = candle_interval_ms[req.interval];
      const first = Math.ceil(req.startTime / step) * step;
      return Array.from({ length: Math.max(0, Math.floor((req.endTime + 1 - first) / step)) }, (_, index) => {
        const t = first + index * step;
        const selected = req.interval === "15m" && t === anchor;
        if (req.interval === "15m" && t === replay_bar) {
          return { s: req.coin, i: req.interval, t, T: t + step - 1, o: "49800", h: "49805", l: body, c: "49775", v: "12" };
        }
        const close = 49_850 + 2 * (Math.floor(t / step) % 23);
        return { s: req.coin, i: req.interval, t, T: t + step - 1, o: selected ? body : String(close - 8),
          h: String(close + 22), l: selected ? wick : String(close - 30), c: String(close), v: "12" };
      });
    }),
  });
  if (archive) {
    evidence.archive = archive.data;
    evidence.clock = "Isolated Core replay at original UTC timestamps, advanced by the harness";
    evidence.model = "Local scripted Messages endpoint, production Agent and tools";
  }
  const { f, llm, db, start_agent_for_tests, restart_core_for_tests } = fixture;
  const name = archive ? "Hyperliquid BTC 15m · Historical Watch" : undefined;
  const scenarios = await Promise.all([create_chart_watch_session_for_tests(fixture, name), create_chart_watch_session_for_tests(fixture, name)]);
  const sessions = scenarios.map(scenario => scenario.session_ref);
  const initial_agent = start_agent_for_tests();
  const desktop = await start_chart_watch_window_for_tests(t, f, sessions, output, "desktop");
  let turn = 0;
  const next = () => llm.next(turn++);
  const model_input = (step: WatchModelStep) => JSON.parse(z.string().parse(step.body.messages[0]?.content));
  const get_active = (step: WatchModelStep) => {
    const { inputs } = z.object({ inputs: z.array(z.object({ active: z.boolean(), input_ref: z.uuid(), text: z.string().optional() })) }).parse(model_input(step));
    const active = inputs.find(input => input.active);
    assert.ok(active);
    return active;
  };
  const text = (step: WatchModelStep, answer: string) => step.send([{ type: "text", text: answer }], "end_turn");
  const send = (question: string) => desktop.inspect("key,cmd-l", `commit,${question}`, "key,enter");
  const latest = await desktop.until(s => s.ready && !!s.chart?.bars, "first chart open");
  assert.equal(latest.index, 0);
  await desktop.inspect("resize,1350,860");
  const sources: Array<{ session_ref: string; first: ReturnType<typeof get_active>; revision: ReturnType<typeof get_active>;
    confirmation: ReturnType<typeof get_active>; selection: ReturnType<typeof restore_user_message>["discussion"] | undefined;
    original: z.infer<typeof chart_drawing>; mark: { kind: string; start_ms: number; price: string };
    reason: string; trigger: object; watch_ref: string; receipt: ReturnType<typeof get_tool_result_for_tests> }> = [];
  let control_line_ref: string | undefined;
  for (const [index, scenario] of scenarios.entries()) {
    if (index) await desktop.inspect(`button,session-open-${index}`);
    await desktop.until(s => s.index === index && s.ready && !!s.chart?.bars, "scenario open");
    await desktop.inspect("button,chart-interval-trigger", "button,chart-interval-15m");
    const initial = await desktop.until(s => s.chart?.interval_ms === quarter && s.chart.bars > 20, "BTC 15m chart loaded");
    const axes = initial.chart!.axes;
    const a = get_chart_pixel_for_tests(axes, anchor - quarter, archive?.selected.h ?? "49900");
    const b = get_chart_pixel_for_tests(axes, archive ? anchor : anchor + quarter, wick);
    const selected = await desktop.inspect("button,矩形 · 拖动标记区间", `down,${a}`, `drag,${b}`, `up,${b}`, `shot,${index}-01-selection`);
    const selection = selected.chart?.discussion;
    assert.equal(selection?.annotations[0] && "kind" in selection.annotations[0] && selection.annotations[0].kind, "rectangle");
    await send("这个区间下破后收回，你怎么看这里？请标出你采用的支撑和依据。");
    const question = await next();
    const first = get_active(question);
    assert.deepEqual(restore_user_message(first.text!).discussion, selection);
    question.send([tool("chart", "get_chart_context", { instrument: "BTC", interval: "15m" })]);
    const chart_step = await next();
    const chart = chart_context_result.parse(get_tool_result_for_tests(chart_step, "chart").value);
    assert.equal(chart.candles.status, "current");
    assert.partialDeepStrictEqual(chart.candles.candles.find(bar => bar.open_time_ms === anchor), { low: wick, open: body });
    if (archive) {
      assert.equal(selection?.as_of_ms, archive.data.cutoff_ms);
      assert.ok(chart.candles.candles.every(bar => bar.close_time_ms <= archive.data.cutoff_ms));
      assert.partialDeepStrictEqual(chart.candles.candles.find(bar => bar.open_time_ms === anchor), {
        open: archive.selected.o, high: archive.selected.h, low: wick, close: archive.selected.c, volume: archive.selected.v,
      });
    }
    chart_step.send([tool("draw", "draw_chart", { context_ref: chart.context_ref,
      drawings: [build_watch_drawing_for_tests(anchor, wick, "选区下影线最低点 · 支撑依据")] })]);
    const draw_step = await next();
    const [original] = get_accepted_drawings_for_tests(draw_step, "draw");
    assert.ok(original);
    text(draw_step, archive
      ? `选区下探 ${wick} 后收于 ${archive.selected.c}，先以影线低点 ${wick} 为支撑，观察下一次从上方回落。`
      : "先以选区下影线最低点 49660 为支撑，15 分钟收回实体后仍需观察下一次回落。");
    await desktop.until(s => s.pending_results === 0 && s.chart?.agent_marks.some(mark => mark[0] === original.drawing_ref) === true, "Agent line is painted");
    const live = await desktop.inspect(`shot,${index}-02-agent-line`);
    if (index) {
      const drag_line = (axes: NonNullable<typeof live.chart>["axes"]) => {
        // Begin away from badges and rectangle handles, then snap to the candle body.
        const from = get_chart_pixel_for_tests(axes, anchor - 12 * quarter, wick);
        const to = get_chart_pixel_for_tests(axes, anchor, body);
        return desktop.inspect(`down,${from}`, `drag,${to}`, `up,${to}`);
      };
      const dragged = await drag_line(live.chart!.axes);
      if (archive) {
        const revised = { kind: "horizontal_line", start_ms: anchor, price: body };
        assert.deepEqual(dragged.chart?.discussion?.annotations, [revised]);
        await desktop.inspect("shot,1-02a-dragged");
        const undone = await desktop.inspect("stroke,cmd-z", "shot,1-02b-undone");
        assert.deepEqual(undone.chart?.discussion, live.chart?.discussion);
        assert.deepEqual(undone.chart?.agent_annotations, live.chart?.agent_annotations);
        assert.equal(undone.chart?.can_redo, true);
        const redragged = await drag_line(undone.chart!.axes);
        assert.deepEqual(redragged.chart?.discussion?.annotations, [revised]);
      }
    } else {
      await desktop.inspect(`button,agent-locate-BTC-15m-${original.drawing_ref}`, "button,agent-adopt");
    }
    const submitted = await desktop.inspect(`shot,${index}-03-submitted-line`);
    const discussion = submitted.chart?.discussion;
    const mark = { kind: "horizontal_line", start_ms: anchor, price: index ? body : wick };
    assert.deepEqual(discussion?.annotations, [mark]);
    assert.deepEqual(discussion?.adjustments, index ? [{ annotation_index: 0, drawing_ref: original.drawing_ref, revision: original.revision }] : undefined);
    await send("用我提交的这条支撑线先帮我看着。你怎么看影线和实体的差别？");
    const compare = await next();
    const revision = get_active(compare);
    const comparison = model_input(compare);
    assert.deepEqual(restore_user_message(revision.text!).discussion, discussion);
    if (index) assert.deepEqual(comparison.context.verified_adjustments, [{ annotation_index: 0, original_author: "agent", original,
      adjusted_author: "user", adjusted: mark, price_delta: { price: new Decimal(body).minus(wick).toFixed() } }]);
    const market = archive ? "Hyperliquid BTC 永续历史回放" : "Hyperliquid 主网 BTC 永续";
    const reason = `影线支撑为 ${wick}，实体下沿是 ${body}。这条 BTC 15m 线是 ${mark.price}。要按 ${market}采样买一从上方首次触及提醒，还是等 15m 收盘确认？`;
    text(compare, reason);
    await desktop.until(s => s.pending_results === 0, "touch versus close clarification is readable");
    assert.equal(db.prepare("SELECT count(*) n FROM watches WHERE session_id=?").get(scenario.session_ref)?.n, 0);
    await desktop.inspect(`shot,${index}-04-clarification`);
    await send(`确认 ${market}采样买一，从上方首次触及这条线就提醒一次。先不等 15 分钟收盘。`);
    const confirm = await next();
    const confirmation = get_active(confirm);
    assert.notEqual(confirmation.input_ref, revision.input_ref);
    assert.equal(restore_user_message(confirmation.text!).discussion, null);
    const confirm_context = model_input(confirm);
    assert.ok(JSON.stringify(confirm_context).includes(revision.input_ref), "confirmation must retain the submitted line reference");
    const line = { event_ref: revision.input_ref, annotation_index: 0 };
    const trigger = { kind: "price_cross", instrument: "BTC", price: mark.price, direction: "down", cooldown_ms: 0, once: true, line };
    const register = (id: string, value: object) => tool(id, "register_watch", { kind: "create", draft: {
      kind: "observation", condition: `BTC 15m 下方支撑 ${mark.price} · 买一从上方首次触及 · 无需等收盘`,
      purpose: "观察已提交的 BTC 15 分钟支撑", trigger: value,
    } });
    confirm.send(archive ? [register("confirm-watch", trigger)] : [register("wrong-price", { ...trigger, price: "49500" }),
      ...(control_line_ref ? [register("foreign-line", { ...trigger, price: wick, line: { ...line, event_ref: control_line_ref } })] : []),
      register("confirm-watch", trigger)]);
    const result = await next();
    if (!archive) {
      assert.equal(get_tool_result_for_tests(result, "wrong-price").error, true);
      if (index) assert.equal(get_tool_result_for_tests(result, "foreign-line").error, true);
    }
    const receipt = get_tool_result_for_tests(result, "confirm-watch");
    assert.equal(receipt.error, false, JSON.stringify(receipt));
    const watch_ref = z.object({ watch_ref: z.uuid() }).parse(receipt.value).watch_ref;
    text(result, `已提交观察 ${mark.price}，只等采样买一首次向下触及，收盘再另行判断。`);
    await wait_for_for_tests(() => db.prepare("SELECT status FROM watches WHERE id=?").get(watch_ref)?.status === "active");
    await desktop.until(s => s.pending_results === 0, "user reads confirmation");
    await desktop.inspect("button,toggle-watch");
    await desktop.until(s => s.watch_controls.includes("watch-observations"), "Watch list loaded");
    await desktop.inspect("button,watch-observations", `shot,${index}-05-active`, "button,toggle-watch");
    control_line_ref ??= revision.input_ref;
    sources.push({ session_ref: scenario.session_ref, first, revision, confirmation, selection, original, mark, reason, trigger, watch_ref, receipt });
    evidence.sources = sources;
  }
  if (archive) {
    const [control, adjusted] = sources;
    assert.ok(control && adjusted);
    assert.deepEqual(control.selection, adjusted.selection);
    assert.deepEqual(control.original.annotation, adjusted.original.annotation);
    assert.equal(control.confirmation.text, adjusted.confirmation.text);
    assert.deepEqual({ ...control.trigger, line: null, price: null }, { ...adjusted.trigger, line: null, price: null });
  }
  await desktop.finish();
  initial_agent.child.kill("SIGTERM");
  await initial_agent.finished;
  const first_hit = archive?.first_hit ?? 1;
  const market_timeline = archive?.data.observations.map(({ slot_ms: slot, quote }) => ({
    slot, price: quote.bid_price, source_time_ms: Math.floor(quote.source_us / 1000),
  })) ?? ["49782", "49761", "49780", "49762"].map((price, index) => {
    const slot = replay_bar + (index + 1) * minute;
    return { slot, price, source_time_ms: slot + 4_000 };
  });
  const check = db.prepare(`SELECT id,content_json FROM context_records WHERE source=? AND source_revision=? ORDER BY session_id`);
  const timeline = [];
  for (const [index, { slot, price, source_time_ms }] of market_timeline.entries()) {
    bid = price;
    t.mock.timers.setTime(slot + 11_000);
    await wait_for_for_tests(() => check.all(market_watch_source, String(slot)).length === (index <= first_hit ? 2 : 1));
    const checks = check.all(market_watch_source, String(slot)).map(row => ({ record_ref: row.id, ...JSON.parse(z.string().parse(row.content_json)) }));
    timeline.push({ slot, checks });
    evidence.timeline = timeline;
    assert.ok(checks.every(receipt => (!archive || receipt.skipped_slots === 0) && typeof receipt.sample.price === "string"
      && new Decimal(receipt.sample.price).eq(price) && receipt.sample.source_time_ms === source_time_ms), JSON.stringify(checks));
    if (checks.length === 2) assert.deepEqual(checks[0]!.sample, checks[1]!.sample);
    assert.equal(checks.filter(receipt => receipt.disposition === "triggered").length, index === first_hit ? 1 : 0);
  }
  const events = db.prepare("SELECT id,payload_json FROM inbox_events WHERE source=?").all(market_watch_source);
  assert.equal(events.length, 1, "Core creates exactly one event while Desktop and Agent are offline");
  assert.equal(llm.requests.length, turn);
  const hit = timeline[first_hit]!.checks.find(receipt => receipt.disposition === "triggered");
  assert.equal(hit.watch_ref, sources[1]!.watch_ref);
  const statuses = db.prepare("SELECT id,status,trigger_generation FROM watches WHERE id IN (?,?)").all(...sources.map(source => source.watch_ref));
  assert.partialDeepStrictEqual(statuses.find(row => row.id === sources[0]!.watch_ref), { status: "active", trigger_generation: 0 });
  assert.partialDeepStrictEqual(statuses.find(row => row.id === sources[1]!.watch_ref), { status: "completed", trigger_generation: 1 });
  evidence.statuses = statuses;
  evidence.offline_events = events;
  start_agent_for_tests();
  const observe = await next();
  const watch_input_ref = get_watch_input_for_tests(observe).input_ref;
  assert.equal(watch_input_ref, events[0]!.id);
  const adjusted = sources[1]!;
  const observation = model_input(observe);
  assert.partialDeepStrictEqual(observation.inputs.find((input: { active: boolean }) => input.active)?.chart_evidence[0]?.submitted_line, {
    instrument: "BTC", interval: "15m", start_ms: anchor, price: body,
  });
  const hit_bar = hit.sample.source_time_ms - hit.sample.source_time_ms % quarter;
  observe.send([tool("submitted-line", "draw_chart", { context_ref: hit.record_ref,
    drawings: [build_watch_drawing_for_tests(anchor, body, "已确认实体下沿")] }),
  tool("sampled-bid", "draw_chart", { context_ref: hit.record_ref,
    drawings: [build_watch_drawing_for_tests(hit_bar, hit.sample.price, "触线样本所在的 15m K 线")] })]);
  const notice = await next();
  const [drawn] = get_accepted_drawings_for_tests(notice, "submitted-line");
  const [triggered] = get_accepted_drawings_for_tests(notice, "sampled-bid");
  text(notice, `碰到你改到实体下沿的 ${body}。采样买一从 ${market_timeline[first_hit - 1]!.price} 到 ${hit.sample.price}，仍高于下影 ${wick}，当时的 15 分钟 K 线尚未收盘。`);
  await wait_for_for_tests(() => scenarios[1]!.get_delivery_for_tests(watch_input_ref)?.status === "sent");
  assert.deepEqual(await scenarios[0]!.get_follow_up_for_tests(), []);
  const [delivery, ...duplicates] = await scenarios[1]!.get_follow_up_for_tests();
  assert.ok(delivery);
  assert.deepEqual(duplicates, []);
  assert.ok(triggered);
  assert.deepEqual(delivery.chart_drawings, [drawn, triggered]);
  const delivery_receipt = scenarios[1]!.get_delivery_for_tests(watch_input_ref);
  assert.partialDeepStrictEqual(delivery_receipt, { id: delivery.message_ref, kind: "api_available", status: "sent" });
  evidence.delivery = delivery;
  evidence.delivery_receipt = delivery_receipt;
  evidence.model_requests = llm.requests.map(request => request.body);
  await restart_core_for_tests(Math.max(Date.now(), hit_bar + quarter + minute), { wait_for_today: false });
  assert.deepEqual(await scenarios[0]!.get_follow_up_for_tests(), []);
  assert.deepEqual(await scenarios[1]!.get_follow_up_for_tests(), [delivery]);
  const reopened = await start_chart_watch_window_for_tests(t, f, sessions, output, "restart");
  await reopened.until(s => s.ready, "restarted Desktop connected");
  const active = await reopened.inspect("resize,1350,860");
  if (active.index !== 1) await reopened.inspect("button,session-open-1");
  await reopened.until(s => s.index === 1 && s.ready, "restarted Desktop opens adjusted Session");
  await reopened.inspect("button,toggle-watch");
  const open = `reminder-line-${delivery.message_ref}-${adjusted.watch_ref}`;
  await reopened.inspect("wait,700", "shot,06-restarted-reminder", `button,${open}`);
  const restored = await reopened.until(s => s.history && !!s.chart?.history_mark, "returned to revised chart from reminder");
  assert.equal(restored.dialogue_target, adjusted.revision.input_ref);
  assert.deepEqual(restored.chart?.history_mark, adjusted.mark);
  assert.deepEqual(restored.chart?.history_original, adjusted.original.annotation);
  assert.equal(restored.chart?.as_of_ms, adjusted.selection?.as_of_ms);
  if (archive) {
    const page = await f.api(`${scenarios[1]!.path}/messages?limit=50`);
    assert.equal(page.status, 200);
    const discussion = z.object({ messages: z.array(z.object({ event_ref: z.uuid(), result: z.unknown() })) }).parse(await page.json());
    const reason = discussion.messages.find(message => message.event_ref === restored.dialogue_target);
    assert.partialDeepStrictEqual(reason?.result, { state: "reply", text: adjusted.reason });
    evidence.restored_reason = reason;
  }
  await reopened.inspect("shot,07-original-and-revision", "button,version-chart");
  const original = await reopened.until(s => s.history && !!s.chart?.history_mark && "price" in s.chart.history_mark
    && s.chart.history_mark.price === wick, "Agent original is readable after restart");
  assert.deepEqual(original.chart?.history_mark, adjusted.original.annotation);
  await reopened.inspect("shot,08-agent-original", "button,version-message", "shot,09-source-dialogue", "button,restore");
  await reopened.inspect("button,toggle-watch", "wait,700", `button,watch-locate-${delivery.message_ref}-BTC-15m-${triggered.drawing_ref}`);
  const trigger_chart = await reopened.until(s => !!s.chart && !s.history && s.chart.agent_marks.some(mark => mark[0] === triggered.drawing_ref && mark[2])
    && !!s.chart.last_ms && s.chart.last_ms >= hit_bar && s.chart.visible[0] <= hit_bar && s.chart.visible[1] >= hit_bar,
  "trigger sample selects the later candle on the live chart");
  assert.ok(hit.sample.source_time_ms < hit_bar + quarter);
  const candle_response = await f.api(`/v1/market/candles?instrument=BTC&interval=15m&as_of_ms=${hit_bar + quarter}&limit=1`);
  assert.equal(candle_response.status, 200);
  const candle = candles_result.parse(await candle_response.json());
  assert.equal(candle.status, "current");
  assert.deepEqual(candle.candles.map(({ open_time_ms, low, close }) => [open_time_ms, low, close]),
    [[hit_bar, archive?.hit_bar.l ?? body, archive?.hit_bar.c ?? "49775"]]);
  if (archive) assert.partialDeepStrictEqual(candle.candles[0], {
    open: archive.hit_bar.o, high: archive.hit_bar.h, low: archive.hit_bar.l, close: archive.hit_bar.c, volume: archive.hit_bar.v,
  });
  await reopened.inspect("shot,10-trigger-candle-closed");
  evidence.restored = { revised: restored, original, trigger_chart, candle };
  await reopened.finish();
  if (archive) {
    evidence.gap = await verify_chart_watch_gap_for_tests(t, f, sessions, output, archive, restart_core_for_tests);
    assert.deepEqual(await scenarios[0]!.get_follow_up_for_tests(), []);
    assert.deepEqual(await scenarios[1]!.get_follow_up_for_tests(), [delivery]);
  }
  for (const table of ["orders", "order_attempts"]) assert.equal(db.prepare(`SELECT count(*) n FROM ${table}`).get()?.n, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM jobs WHERE kind='submit_order'").get()?.n, 0);
}

test("HTTP Session history shows completed market Watch replies", { timeout: 30_000 }, async t => {
  const account_ref = randomUUID();
  const { close, f, llm, db, start_agent_for_tests, post_for_tests, create_for_tests } = await create_http_watch_fixture_for_tests(t, { account_ref });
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
  const variants = z.array(z.object({ properties: z.looseObject({ kind: z.object({ const: z.string() }) }) }))
    .parse(trigger.oneOf);
  for (const kind of ["candle_close", "channel_close"]) {
    const matches = variants.filter(v => v.properties.kind.const === kind);
    assert.equal(matches.length, 1, `expected one ${kind} schema`);
    const properties = matches[0]!.properties;
    const enumeration = z.object({ enum: z.array(z.string()) });
    assert.deepEqual(enumeration.parse(properties.instrument).enum, ["BTC", "ETH", "SOL"]);
    assert.deepEqual(enumeration.parse(properties.interval).enum, ["15m", "1h", "4h", "1d"]);
    if (kind === "channel_close") {
      assert.deepEqual(enumeration.parse(properties.rail).enum, ["upper", "lower"]);
      assert.deepEqual(enumeration.parse(properties.direction).enum, ["up", "down"]);
    }
  }
  assert.match(registration.description, /\b15m\b/);
});

test("Topic 15m Watch merges at the hour, stays silent and resumes at the next fresh close", async t => {
  const { close, db, llm, confirm_watches_for_tests, requested, session, start_agent_for_tests, start_core_for_tests, stop_roles } =
    await create_topic_watch_fixture_for_tests(t, "hyperliquid");
  const quarter = 15 * 60_000;
  const intervals = ["15m", "1h", "4h", "1d"];
  await confirm_watches_for_tests(intervals, "收盘后原判断是否仍成立");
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
  await evaluate_silently_for_tests(4, close, [...intervals].sort());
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
  await evaluate_silently_for_tests(5, next, ["15m"]);
  assert.deepEqual(requested.slice(4), [{ coin: "BTC", interval: "15m", startTime: next - 3 * quarter, endTime: next - 1 }]);
  assert.deepEqual(events().map(event => event.source_event_id), [`${session}:${close}`, `${session}:${next}`]);

  await stop_roles();
  const resumed = close + 4 * hour + quarter;
  t.mock.timers.setTime(resumed + 11_000);
  start_core_for_tests();
  start_agent_for_tests();
  const mixed = await llm.next(6);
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

const trend_line_cases = {
  pause_watch: "sampled page expires after pause_watch",
  cancel_watch: "sampled page expires after cancel_watch",
  replace_watch: "sampled page expires after replace_watch",
  retest: "registers in chat, runs without a client and returns one traced retest",
  invalidated: "keeps the original reply after natural invalidation at close",
  recover: "keeps the original reply across a Core sample interruption and recovery",
} as const;
for (const action of Object.keys(trend_line_cases) as (keyof typeof trend_line_cases)[]) {
  test(`BTC trend-line Watch ${trend_line_cases[action]}`, { timeout: 60_000 }, t => exercise_trend_line_for_tests(t, action));
}

async function exercise_trend_line_for_tests(t: TestContext, action: keyof typeof trend_line_cases) {
  const minute = candle_interval_ms["15m"] / 15;
  const bids = new Map([[-4, "96"], [-3, "98"], [-2, "99"], [-1, "100"], [1, "101"]]);
  const cutoff = Math.floor(Date.now() / day) * day - day;
  const fixture = await create_http_watch_fixture_for_tests(t, { close_at_ms: cutoff, start_before_ms: 4 * minute + 1000,
    replay_only: true, best_bid_at: now => {
      const offset = Math.floor((now - cutoff) / minute);
      return { time: now - (action === "recover" && offset === 1 ? minute : 5000), price: bids.get(offset) ?? "90" };
    }, ...(action === "invalidated" && { candles_at: req => [{ s: req.coin, i: req.interval,
      t: req.endTime + 1 - candle_interval_ms[req.interval], T: req.endTime, o: "100", h: "102", l: "98", c: "99", v: "2.3" }] }) });
  const { f, db, close, llm, start_agent_for_tests, restart_core_for_tests, create_for_tests } = fixture;
  const { session_ref, path, version_ref, get_follow_up_for_tests, get_delivery_for_tests } = await create_chart_watch_session_for_tests(fixture);
  const other = await create_for_tests("Separate HTTP session");
  const mark = { kind: "trend_line", start_ms: close - 15 * minute, start_price: "85", end_ms: close - 5 * minute, end_price: "95" };
  const posted = await f.api(`/v1/messages?scope=session:${session_ref}`, { method: "POST", id: randomUUID(), body: {
    text: "这是我的 BTC 突破假设。观察第二条趋势线，向上触线后等 15 分钟收盘确认，再回踩时提醒我并回看原线。",
    discussion: { instrument: "BTC", instrument_type: "perpetual", venue: "hyperliquid", network: "MAINNET", interval: "1h",
      as_of_ms: close - 5 * minute, annotations: [{ kind: "horizontal_line", start_ms: mark.start_ms, price: "95" }, mark] },
  } });
  assert.equal(posted.status, 201);
  const { event_ref } = z.object({ event_ref: z.uuid() }).parse(await posted.json());
  start_agent_for_tests();
  const registration = await llm.next(0);
  assert.match(JSON.stringify(registration.body.tools.find(tool => tool.name === "register_watch")), /Core projects both anchors/);
  registration.send([tool("trend", "register_watch", { kind: "create", draft: { kind: "observation", purpose: "复评 BTC 突破假设",
    trigger: { kind: "chart_retest", instrument: "BTC", interval: "15m", direction: "up", line: { event_ref, annotation_index: 1 } },
  } })]);
  const registered = await llm.next(1);
  const registration_result = get_tool_result_for_tests(registered, "trend");
  assert.equal(registration_result.error, false);
  const { watch_ref } = z.object({ watch_ref: z.uuid(), registration: z.literal("pending") }).parse(registration_result.value);
  const state = () => db.prepare(`SELECT status,pinned_version_id,trigger_generation,revision,registration_json->>'$.input_ref' origin_ref
    FROM watches WHERE id=?`).get(watch_ref);
  await wait_for_for_tests(() => state()?.status === "active");
  assert.partialDeepStrictEqual(state(), { origin_ref: event_ref, pinned_version_id: version_ref });
  const checks = () => db.prepare(`SELECT id,content_json FROM context_records WHERE source=? AND scope_json->>'$.watch_ref'=? ORDER BY rowid`)
    .all(market_watch_source, watch_ref).map(row => ({ record_ref: row.id, ...JSON.parse(String(row.content_json)) }));
  const wakes = () => db.prepare("SELECT count(*) n FROM inbox_events WHERE source=?").get(market_watch_source)?.n;
  const time = (offset: number) => close + offset * minute + 11_000;
  async function sample(offset: number) {
    t.mock.timers.setTime(time(offset));
    await wait_for_for_tests(() => checks().at(-1)?.slot_ms === close + offset * minute);
  }
  // There is no client connection between registration and follow-up retrieval.
  const { get_session_history_result, is_session_history_snapshot_current } = await import("../../src/context/session-search.js");
  const reader = { read_record: () => undefined, is_reply_current: () => false };
  const page = () => get_session_history_result(db, session_ref, event_ref, { tool_name: "list_watches", args: { status: "active" } }, reader);
  const current = (saved: unknown) => is_session_history_snapshot_current(db, session_ref, saved, reader);
  const historical = (saved: unknown) => is_session_history_snapshot_current(db, session_ref, saved, reader,
    undefined, undefined, { kind: "reply" });
  const waiting = page();
  assert.ok(waiting && current(waiting));
  if (action !== "invalidated") {
    await sample(-4);
    assert.equal(current(waiting), false, "a first sample changes the user-visible sampling status");
  }
  registered.send([tool("list", "list_watches", { status: "active" }),
    tool("chart", "get_chart_context", { instrument: "BTC", interval: "1h", limit: 2 })]);
  const listed = await llm.next(2);
  const list_result = get_tool_result_for_tests(listed, "list");
  assert.equal(list_result.error, false);
  const sampled = z.looseObject({}).parse(JSON.parse(z.object({ context_json: z.string() }).parse(list_result.value).context_json));
  const { watches: [{ revision: sampled_revision }] } = z.object({ watches: z.tuple([z.object({ revision: z.int() })]) }).parse(sampled);
  assert.partialDeepStrictEqual(sampled, { input_ref: event_ref,
    watches: [{ watch_ref, revision: state()?.revision, status: "active",
      sampling_status: action === "invalidated" ? "awaiting_first_sample" : "sampled" }] });
  assert.ok(current(sampled));
  const chart = chart_context_result.parse(get_tool_result_for_tests(listed, "chart").value);
  listed.send([tool("draw", "draw_chart", { context_ref: chart.context_ref, drawings: [{ annotation: mark, label: "最初的 BTC 趋势线" }] })]);
  const original = await llm.next(3);
  const original_drawings = get_accepted_drawings_for_tests(original, "draw");
  const original_text = "已沿原图登记趋势线，收盘确认后等待回踩。";
  if (action !== "invalidated") {
    await sample(-3);
    assert.notDeepEqual(page(), sampled, "the projected price advanced the Watch revision");
    assert.ok(current(sampled), "continuous valid samples preserve the in-flight page when only the revision changes");
  }
  original.send([{ type: "text", text: original_text }], "end_turn");
  const messages_path = `${path}/messages?limit=20`;
  async function get_messages_for_tests(ref = path) {
    const response = await f.api(`${ref}/messages?limit=20`);
    assert.equal(response.status, 200);
    return z.object({ messages: z.array(z.looseObject({ event_ref: z.uuid() })) }).parse(await response.json()).messages;
  }
  async function get_original_for_tests() {
    return (await get_messages_for_tests()).find(message => message.event_ref === event_ref);
  }
  await wait_for_for_tests(() => db.prepare("SELECT status FROM outbox_messages WHERE dedupe_key=?").get(`http:reply:${event_ref}`)?.status === "sent");
  const original_message = await get_original_for_tests();
  assert.partialDeepStrictEqual(original_message, { result: { state: "reply", text: original_text, chart_drawings: original_drawings },
    discussion: { annotations: [{ kind: "horizontal_line", start_ms: mark.start_ms, price: "95" }, mark] } });
  assert.ok(z.object({ reply_ref: z.uuid() }).safeParse(original_message?.evidence).success);
  assert.equal((await f.api(messages_path, { authorized: false })).status, 401);
  assert.deepEqual(await get_messages_for_tests(`/v1/sessions/${other}`), []);
  const { get_reply_request, is_model_session_context_current, is_session_context_result_current } =
    await import("../../src/context/conversation.js");
  const reply_request = get_reply_request(db, event_ref);
  assert.ok(reply_request);
  const is_model_current = () => is_model_session_context_current(db, session_ref, event_ref, reply_request.request_json, reply_request);
  assert.ok(is_model_current());
  const foreign = { ...sampled, access_digest: "0".repeat(64) };
  assert.equal(historical(foreign), false);
  if (action === "pause_watch" || action === "cancel_watch" || action === "replace_watch") {
    const request = (kind: string) => ({ kind, args: { kind: "observation", watch_ref, reason: "Synthetic user control",
      expected_revision: db.prepare("SELECT revision FROM watches WHERE id=?").get(watch_ref)?.revision,
      ...(kind === "replace_watch" ? { draft: { kind: "observation", purpose: "Revised BTC line",
        system_version_ref: version_ref, scope: { kind: "session", session_ref },
        trigger: { kind: "chart_retest", instrument: "BTC", interval: "15m", direction: "down", line: { event_ref, annotation_index: 1 } },
      } } : {}) } });
    const before_control = page();
    if (action === "pause_watch") {
      const pause = request(action);
      const stale_pause = await fixture.post_for_tests(path, { ...pause, args: { ...pause.args, expected_revision: sampled_revision } });
      assert.partialDeepStrictEqual(stale_pause, { state: "refused", reason: "invalid_watch" });
      assert.deepEqual(page(), before_control);
    }
    const result = await fixture.post_for_tests(path, request(action));
    assert.equal(state()?.status, { pause_watch: "interrupted", cancel_watch: "cancelled", replace_watch: "superseded" }[action], JSON.stringify(result));
    if (action === "pause_watch") assert.equal(result.state, "paused");
    if (action === "replace_watch") assert.notEqual(z.uuid().parse(result.watch_ref), watch_ref);
    assert.equal(current(sampled), false);
    assert.equal(historical(before_control), false);
    assert.doesNotMatch(JSON.stringify(await get_original_for_tests()), new RegExp(original_text));
    if (action === "pause_watch") {
      assert.equal((await fixture.post_for_tests(path, request("resume_watch"))).state, "resumed");
      await sample(-2);
      assert.equal(state()?.status, "active");
      assert.equal(historical(before_control), false, "returning to active cannot erase a control change");
      assert.equal(historical(sampled), false);
      assert.doesNotMatch(JSON.stringify(await get_original_for_tests()), new RegExp(original_text));
    }
    assert.equal(wakes(), 0);
    assert.equal(db.prepare("SELECT count(*) n FROM order_attempts").get()?.n, 0);
    return;
  }
  function assert_old_page_stale_for_tests() {
    assert.equal(current(sampled), false);
    assert.equal(is_session_context_result_current(db, session_ref, event_ref, list_result.value, reply_request!.model_call_ref), false);
    assert.equal(is_model_current(), false);
  }
  async function silence_watch_for_tests() {
    const review = await llm.next(4);
    const event = db.prepare("SELECT id FROM inbox_events WHERE source=?").get(market_watch_source);
    assert.ok(event);
    review.send([silence]);
    await wait_for_for_tests(() => db.prepare("SELECT semantic_status FROM inbox_events WHERE id=?").get(event.id!)?.semantic_status === "processed");
  }
  if (action === "recover") {
    for (const offset of [-2, -1, 0]) await sample(offset);
    assert.partialDeepStrictEqual(checks().at(-1), { stage: "confirmed", sample: { kind: "candles", status: "current" } });
    await sample(1);
    assert.partialDeepStrictEqual(checks().at(-1), { stage: "interrupted", sample: { status: "unknown" } });
    assert.partialDeepStrictEqual(state(), { status: "active", trigger_generation: 0 });
    assert_old_page_stale_for_tests();
    assert.deepEqual(await get_original_for_tests(), original_message);
    await silence_watch_for_tests();
    await sample(2);
    assert.partialDeepStrictEqual(checks().at(-1), { stage: "waiting", sample: { status: "current" } });
    await restart_core_for_tests(time(2), { wait_for_today: false });
    assert_old_page_stale_for_tests();
    assert.deepEqual(await get_original_for_tests(), original_message);
    assert.deepEqual(await get_follow_up_for_tests(), []);
    return;
  }
  if (action === "invalidated") {
    await sample(-4);
    assert_old_page_stale_for_tests();
    assert.deepEqual(await get_original_for_tests(), original_message);
    for (const offset of [-3, -2, -1, 0]) await sample(offset);
    assert.partialDeepStrictEqual(checks().at(-1), { stage: "invalidated", disposition: "invalidated",
      sample: { kind: "candles", candles: [{ close: "99" }] } });
    assert.partialDeepStrictEqual(state(), { status: "completed", trigger_generation: 0 });
    await silence_watch_for_tests();
    await restart_core_for_tests(time(0), { wait_for_today: false });
    assert_old_page_stale_for_tests();
    assert.deepEqual(await get_original_for_tests(), original_message);
    assert.deepEqual(await get_follow_up_for_tests(), []);
    return;
  }
  for (const offset of [-2, -1, 0]) await sample(offset);
  assert.ok(current(sampled), "every revision between the sampled page and close has a current receipt");
  assert.equal(wakes(), 0);
  assert.equal(llm.requests.length, 4);
  const borrowed_text = "本轮只查询前一轮登记的观察。";
  const borrowed = await f.api(`/v1/messages?scope=session:${session_ref}`, { method: "POST", id: randomUUID(),
    body: { text: "请列出当前观察。" } });
  assert.equal(borrowed.status, 201);
  const { event_ref: borrowed_ref } = z.object({ event_ref: z.uuid() }).parse(await borrowed.json());
  (await llm.next(4)).send([tool("borrowed-list", "list_watches", { status: "active" })]);
  const borrowed_step = await llm.next(5);
  const borrowed_result = get_tool_result_for_tests(borrowed_step, "borrowed-list");
  assert.equal(borrowed_result.error, false);
  assert.partialDeepStrictEqual(JSON.parse(z.object({ context_json: z.string() }).parse(borrowed_result.value).context_json),
    { input_ref: borrowed_ref, watches: [{ watch_ref, status: "active" }] });
  borrowed_step.send([{ type: "text", text: borrowed_text }], "end_turn");
  await wait_for_for_tests(() => db.prepare("SELECT status FROM outbox_messages WHERE dedupe_key=?").get(`http:reply:${borrowed_ref}`)?.status === "sent");
  assert.partialDeepStrictEqual((await get_messages_for_tests()).find(message => message.event_ref === borrowed_ref), { result: { text: borrowed_text } });
  await restart_core_for_tests(time(0), { wait_for_today: false });
  await sample(1);
  assert_old_page_stale_for_tests();
  const review = await llm.next(6);
  const { input_ref } = get_watch_input_for_tests(review);
  const model_input = JSON.parse(String(review.body.messages[0]?.content)).inputs.find((input: { active: boolean }) => input.active);
  const rows = checks();
  assert.deepEqual(rows.map(row => [row.stage, row.projected_price]), [
    ["waiting", "96.1"], ["touched", "97.1"], ["touched", "98.1"], ["touched", "99.1"], ["confirmed", "100"], ["retested", "101.1"],
  ]);
  const touch = { record_ref: rows[1].record_ref, price: "98", projected_price: "97.1", source_time_ms: close - 3 * minute + 6000 };
  const confirmation = { record_ref: rows[4].record_ref, price: "101", projected_price: "100", source_time_ms: close };
  const trigger_proof = { record_ref: rows[5].record_ref, watch_ref, stage: "retested", projected_price: "101.1",
    trend_line: { event_ref, annotation_index: 1, annotation: mark }, prior: { touch, close: confirmation },
    sample: { kind: "best_bid", price: "101", source_time_ms: close + minute + 6000, venue: "hyperliquid", network: "MAINNET" } };
  assert.partialDeepStrictEqual(model_input.event.checks[0], trigger_proof);
  assert.partialDeepStrictEqual(rows[4].sample, { kind: "candles", basis: "perpetual_trade_ohlcv", candles: [{ close: "101", close_time_ms: close }] });
  assert.partialDeepStrictEqual(model_input.chart_evidence, [{ record_ref: rows[5].record_ref, submitted_trend_line: trigger_proof.trend_line }]);
  const drawing = { context_ref: rows[5].record_ref, drawings: [{ annotation: mark, label: "原 BTC 趋势线" }] };
  review.send([
    tool("altered", "draw_chart", { ...drawing, drawings: [{ annotation: { ...mark, end_price: "96" }, label: "错误线价" }] }),
    tool("original", "draw_chart", drawing),
  ]);
  const drawn = await llm.next(7);
  assert.equal(get_tool_result_for_tests(drawn, "altered").error, true);
  const chart_drawings = get_accepted_drawings_for_tests(drawn, "original");
  assert.partialDeepStrictEqual(chart_drawings, [{ annotation: mark, interval: "1h" }]);
  drawn.send([{ type: "text", text: "观察到回踩，回看原趋势线和触发凭证。" }], "end_turn");
  await wait_for_for_tests(() => get_delivery_for_tests(input_ref)?.kind === "api_available");
  const [reply] = await get_follow_up_for_tests();
  assert.match(reply!.text, /Core 已验趋势线回踩[\s\S]*买一 98 \/ 线价 97\.1[\s\S]*收 101 \/ 线价 100[\s\S]*买一 101 \/ 线价 101\.1/);
  assert.partialDeepStrictEqual(reply, { input_ref, delivery: "sent", chart_drawings, event: { checks: [trigger_proof] } });
  const desktop = z.looseObject({ follow_up: z.array(http_follow_up), watches: z.array(z.unknown()) })
    .parse(await (await f.api(`${path}?desktop=1&limit=100`)).json());
  assert.partialDeepStrictEqual(desktop.follow_up[0]!.event, { sources: [{ event_ref }], checks: [trigger_proof] });
  assert.partialDeepStrictEqual(desktop.watches[0], { origin: { event_ref }, trend_line: trigger_proof.trend_line, close_ref: confirmation.record_ref });
  assert.deepEqual(http_history.parse(await (await f.api(`/v1/sessions/${other}`)).json()).follow_up, []);
  await restart_core_for_tests(time(1), { wait_for_today: false });
  t.mock.timers.setTime(time(2));
  await new Promise<void>(resolve => setTimeout(resolve, 1100));
  assert.equal(wakes(), 1);
  assert.deepEqual(checks(), rows);
  assert.deepEqual(await get_follow_up_for_tests(), [reply]);
  assert.partialDeepStrictEqual(state(), { status: "completed", trigger_generation: 1 });
  assert.deepEqual(await get_original_for_tests(), original_message, "reopening returns the exact original reply, drawing and evidence");
  const borrowed_after = (await get_messages_for_tests()).find(message => message.event_ref === borrowed_ref);
  assert.partialDeepStrictEqual(borrowed_after, { result: { text: "当前无法查看这条回复。请重新查询。" } });
  assert.equal(borrowed_after?.evidence, undefined);
  assert.equal(is_session_history_snapshot_current(db, session_ref, sampled, reader,
    { input_ref: event_ref, model_call_ref: reply_request.model_call_ref }, undefined, { kind: "reply" }), false);

  db.exec("SAVEPOINT watch_history_proof");
  try {
    const supersede = db.prepare(`INSERT INTO context_records (id,kind,session_id,scope_json,source,source_revision,revision,
      content_json,schema_version,observed_at,created_at,supersedes_id)
      SELECT ?,'receipt',session_id,scope_json,'user',source_revision,revision+1,content_json,schema_version,observed_at,created_at,id
      FROM context_records WHERE id=?`);
    assert.equal(supersede.run(randomUUID(), confirmation.record_ref).changes, 1);
    assert.equal(historical(sampled), false, "an identical check from a non-Core source cannot fill a missing revision");
  } finally {
    db.exec("ROLLBACK TO watch_history_proof; RELEASE watch_history_proof");
  }
  assert.ok(historical(sampled));
  const episode = randomUUID();
  const opening = randomUUID();
  const closure = randomUUID();
  for (const id of [opening, closure]) db.prepare(`INSERT INTO context_records
    (id,kind,session_id,scope_json,source,revision,content_json,schema_version,created_at)
    VALUES (?,'evidence',?,'{}','synthetic',1,'{}',1,?)`).run(id, session_ref, close);
  db.prepare(`INSERT INTO trading_episodes (id,session_id,system_id,pinned_version_id,status,attribution_record_id,
    closure_record_id,started_at,finished_at) SELECT ?,id,system_id,default_version_id,'ended',?,?,?,? FROM trading_sessions WHERE id=?`)
    .run(episode, opening, closure, close, Date.now(), session_ref);
  const superseding_version = await fixture.post_for_tests(path, { kind: "system_version", completed_episode_refs: [episode],
    content: { trading_logic: "Revised strategy", entry_exit_conditions: "Revised entries", position_management: "Revised management" } });
  assert.equal(superseding_version.state, "presented", JSON.stringify(superseding_version));
  const approved = await fixture.post_for_tests(path, z.looseObject({}).parse(superseding_version.approve));
  assert.notEqual(z.uuid().parse(approved.version_ref), version_ref);
  assert.equal(historical(sampled), false, "losing the pinned version's applicability still hides history");
  const revoked_message = await get_original_for_tests();
  assert.partialDeepStrictEqual(revoked_message, { result: { text: "当前无法查看这条回复。请重新查询。" } });
  assert.equal(revoked_message?.evidence, undefined);
  assert.deepEqual(await get_follow_up_for_tests(), []);
  assert.equal(db.prepare("SELECT count(*) n FROM order_attempts").get()?.n, 0);
  t.diagnostic(JSON.stringify({ mode: "controlled_http_core", session_ref, event_ref, watch_ref, input_ref, message_ref: reply!.message_ref,
    stage_receipts: rows, chart_drawings, event_count_after_restart: wakes(), original_client_sources: desktop.follow_up[0]!.event.sources }));
}

const captured_trend_bbo = process.env.HRAFN_TREND_PUBLIC_BBO;
const captured_trend_candle = process.env.HRAFN_TREND_PUBLIC_CANDLE;
test("BTC trend-line Watch verifies public BTC samples at their original times", { skip: !captured_trend_bbo, timeout: 60_000 }, async t => {
  const cutoff = Date.parse("2026-12-28T14:30:00Z");
  const minute = 60_000;
  const schema = z.tuple([z.object({ s: z.literal("BTC"), i: z.literal("15m"), t: z.int(), T: z.int(),
    o: z.string(), h: z.string(), l: z.string(), c: z.string(), v: z.string() })]);
  const read = captured_trend_candle ? undefined : await reference_candles_for_tests({ coin: "BTC", interval: "15m",
    startTime: cutoff - 15 * minute, endTime: cutoff - 1 });
  if (read) assert.equal(read.status, 200);
  const [bar] = schema.parse(read ? await read.json() : JSON.parse(await readFile(captured_trend_candle!, "utf8")));
  assert.equal(bar.T, cutoff - 1);
  const quote = z.object({ observed_at_ms: z.int(), wire: z.object({ coin: z.literal("BTC"), time: z.int(),
    levels: z.tuple([z.tuple([z.object({ px: z.string(), sz: z.string() })]), z.tuple([z.object({ px: z.string(), sz: z.string() })])]) }) });
  const archive = (await readFile(captured_trend_bbo!, "utf8")).trim().split("\n").map(row => quote.safeParse(JSON.parse(row)).data);
  const slots = [cutoff - 2 * minute, cutoff - minute, cutoff + minute];
  const bids = slots.map(slot => {
    const bid = archive.find(row => row && Math.floor(row.wire.time / minute) * minute === slot);
    assert.ok(bid, `No public best bid at ${new Date(slot).toISOString()}`);
    assert.ok(bid.observed_at_ms >= bid.wire.time);
    return bid;
  });
  const fixture = await create_http_watch_fixture_for_tests(t, { close_at_ms: cutoff, start_before_ms: 2 * minute + 1000,
    public_candles: !captured_trend_candle, candles_at: () => [bar], replay_only: true, best_bid_at: now => {
      const bid = bids.find(row => Math.floor(row.wire.time / minute) === Math.floor(now / minute));
      assert.ok(bid);
      const [[buy], [sell]] = bid.wire.levels;
      return { time: bid.wire.time, price: buy.px, size: buy.sz, ask: sell.px, ask_size: sell.sz };
    } });
  const { f, db, llm, start_agent_for_tests, restart_core_for_tests } = fixture;
  const { session_ref, register_watch_for_tests, get_follow_up_for_tests, get_delivery_for_tests } = await create_chart_watch_session_for_tests(fixture);
  const mark = { kind: "trend_line", start_ms: cutoff - 15 * minute, start_price: "48406", end_ms: cutoff - 3 * minute, end_price: "48418" };
  const source = await f.api(`/v1/messages?scope=session:${session_ref}`, { method: "POST", id: randomUUID(), body: { text: "在这条 BTC 趋势线下方收盘后等回踩。",
    discussion: { instrument: "BTC", instrument_type: "perpetual", venue: "hyperliquid", network: "MAINNET", interval: "15m", as_of_ms: mark.end_ms, annotations: [mark] } } });
  assert.equal(source.status, 201);
  const { event_ref } = z.object({ event_ref: z.uuid() }).parse(await source.json());
  const watch_ref = await register_watch_for_tests("用公开样本复验原线", { kind: "chart_retest", instrument: "BTC", interval: "15m",
    direction: "down", line: { event_ref, annotation_index: 0 } });
  start_agent_for_tests();
  (await llm.next(0)).send([{ type: "text", text: "收到原图。" }], "end_turn");
  await wait_for_for_tests(() => db.prepare("SELECT semantic_status FROM inbox_events WHERE id=?").get(event_ref)?.semantic_status === "processed");
  const rows = () => db.prepare(`SELECT id,content_json FROM context_records WHERE source=? AND scope_json->>'$.watch_ref'=? ORDER BY rowid`)
    .all(market_watch_source, watch_ref).map(row => ({ record_ref: row.id, ...JSON.parse(String(row.content_json)) }));
  for (const slot of [slots[0]!, slots[1]!, cutoff, slots[2]!]) {
    t.mock.timers.setTime(slot + 13_000);
    await wait_for_for_tests(() => rows().at(-1)?.slot_ms === slot, 9000);
  }
  const receipts = rows();
  assert.deepEqual(receipts.map(row => row.stage), ["waiting", "touched", "confirmed", "retested"]);
  const [first, touch, confirmation, hit] = receipts;
  for (const [row, bid] of [[first, bids[0]!], [touch, bids[1]!], [hit, bids[2]!]] as const) {
    assert.equal(row.sample.source_time_ms, bid.wire.time);
    assert.equal(row.sample.price, bid.wire.levels[0][0].px);
  }
  assert.partialDeepStrictEqual(confirmation.sample, { source_time_ms: cutoff, basis: "perpetual_trade_ohlcv",
    candles: [{ open: bar.o, high: bar.h, low: bar.l, close: bar.c, volume: bar.v,
      open_time_ms: bar.t, close_time_ms: bar.T + 1 }] });
  const review = await llm.next(1);
  const { input_ref } = get_watch_input_for_tests(review);
  review.send([{ type: "text", text: "复验：BTC 收盘确认后，观察到买一回踩原趋势线。" }], "end_turn");
  await wait_for_for_tests(() => get_delivery_for_tests(input_ref)?.kind === "api_available");
  const before = await get_follow_up_for_tests();
  assert.equal(before.length, 1);
  assert.match(before[0]!.text, /Core 已验趋势线回踩/);
  assert.partialDeepStrictEqual(before[0]!.event, { checks: [{ record_ref: hit.record_ref, trend_line: { event_ref, annotation: mark },
    prior: { touch: { record_ref: touch.record_ref }, close: { record_ref: confirmation.record_ref } } }] });
  await restart_core_for_tests(slots[2]! + 13_000, { wait_for_today: false });
  assert.deepEqual(await get_follow_up_for_tests(), before);
  assert.equal(db.prepare("SELECT trigger_generation FROM watches WHERE id=?").get(watch_ref)?.trigger_generation, 1);
  assert.equal(db.prepare("SELECT count(*) n FROM inbox_events WHERE source=?").get(market_watch_source)?.n, 1);
  t.diagnostic(JSON.stringify({ mode: captured_trend_candle ? "captured_public_bids_and_candle_replay" : "captured_public_bids_with_public_http_candle",
    session_ref, event_ref, watch_ref, input_ref,
    message_ref: before[0]!.message_ref, independent_bar: bar, bids, receipts, follow_up: before[0], trigger_generation: 1 }));
});

test("Topic Watch uses public mainnet closes, stays silent or reaches the original Topic", t => run_watch_dialogue_for_tests(t, "hyperliquid"));
for (const setting of [undefined, "hyperliquid-testnet"] as const) {
  test(`Topic Watch leaves public reads disabled with HRAFN_MARKET=${setting ?? "unset"}`, t => run_watch_dialogue_for_tests(t, setting));
}

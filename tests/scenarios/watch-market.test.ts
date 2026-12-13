import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { z } from "zod";
import { parse_role_config } from "../../src/bootstrap/config.js";
import { start_core } from "../../src/bootstrap/core.js";
import { candle_interval_ms } from "../../src/contracts/market.js";
import { market_watch_reply, market_watch_source } from "../../src/contracts/watch.js";
import { create_core_fixture_for_tests, reserve_port_for_tests, run_entry_for_tests, wait_for_for_tests } from "./core-fixture.js";
import { create_telegram_fixture_for_tests, telegram_message_for_tests, topic_id } from "./telegram-fixture.js";

const model = "synthetic-market-watch";
const hour = 3_600_000;
const day = hour * 24;
const request_schema = z.object({ messages: z.array(z.object({ content: z.unknown() })),
  tools: z.array(z.object({ name: z.string() })) });
const candle_request = z.strictObject({ type: z.literal("candleSnapshot"), req: z.strictObject({
  coin: z.literal("BTC"), interval: z.enum(["1h", "4h", "1d"]), startTime: z.int(), endTime: z.int(),
}) });

async function start_model_for_tests(t: TestContext) {
  const requests: { body: z.infer<typeof request_schema>; response: ServerResponse }[] = [];
  const errors: unknown[] = [];
  const server = createServer(async (request, response) => {
    try {
      assert.equal(request.url, "/v1/messages");
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk);
      requests.push({ body: request_schema.parse(JSON.parse(Buffer.concat(chunks).toString())), response });
    } catch (error) {
      errors.push(error);
      response.destroy();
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
  return { requests, env: { ANTHROPIC_BASE_URL: `http://127.0.0.1:${address.port}`, ANTHROPIC_API_KEY: randomUUID(), LLM_MODEL: model,
    LLM_TIMEOUT_MS: "12000" }, async next(index: number) {
    await wait_for_for_tests(() => requests.length > index, 7000);
    const request = requests[index];
    assert.ok(request);
    return { body: request.body, send(content: object[], stop_reason = "tool_use") {
      request.response.setHeader("content-type", "application/json");
      request.response.end(JSON.stringify({ id: randomUUID(), type: "message", role: "assistant", model,
        content, stop_reason, usage: { input_tokens: 10, output_tokens: 8 } }));
    } };
  } };
}

const tool = (id: string, name: string, input: object) => ({ type: "tool_use", id, name, input });
const silence = tool("silent", "record_input_processing", { kind: "done", basis: "No new setup",
  outcome: { kind: "no_reply", reason: "no_action_required", explanation: "The close adds no new information." } });

async function run_watch_dialogue_for_tests(t: TestContext, setting: "hyperliquid" | "hyperliquid-testnet" | undefined) {
  const enabled = setting === "hyperliquid";
  const close = Math.floor(Date.now() / day) * day - day;
  t.mock.timers.enable({ apis: ["Date"], now: close - 20_000 });
  const tg = await create_telegram_fixture_for_tests(t);
  const env = await create_core_fixture_for_tests(t);
  const llm = await start_model_for_tests(t);
  const tools = { TOOL_RUNTIME_PORT: String(await reserve_port_for_tests()), TOOL_RUNTIME_TOKEN: randomUUID() };
  const config = parse_role_config("core", { ...tools, ...tg.env, HRAFN_DB_PATH: env.db,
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
    return Response.json([{ s: req.coin, i: req.interval, t: req.startTime, T: req.endTime,
      o: "100.0000000000000000001", h: "102", l: "99", c: "101.0000000000000000001", v: "2.3" }]);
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
  function start_core_for_tests() {
    core = start_core(core_config);
    void core.catch(() => {});
  }
  function start_agent_for_tests() {
    agent = run_entry_for_tests("src/bootstrap/main.ts", ["--roles=agent"], { ...tools, ...llm.env, HRAFN_DB_PATH: env.db });
  }
  start_core_for_tests();
  const message = (id: number, text: string) => tg.updates.push(telegram_message_for_tests(id, text, { thread: topic_id }));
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
    assert.equal(query.startTime, close - candle_interval_ms[query.interval]);
    assert.equal(query.endTime, close - 1);
  }
  merged.send([silence]);
  await wait_for_for_tests(() => messages()[0]?.processing_json !== null);
  assert.equal(JSON.parse(z.string().parse(messages()[0]?.processing_json)).outcome.kind, "no_reply");
  assert.equal(count(`SELECT count(*) n FROM outbox_messages WHERE dedupe_key LIKE '${market_watch_reply}%' OR dedupe_key LIKE 'follow:%'`), 0);
  await stop_roles();
  start_core_for_tests();
  start_agent_for_tests();
  await wait_for_for_tests(() => tg.calls.filter(call => call.method === "getUpdates").length > 3);
  t.mock.timers.setTime(close + hour + 11_000);
  const second = await llm.next(2);
  assert.deepEqual(requested.slice(3), [{ coin: "BTC", interval: "1h", startTime: close, endTime: close + hour - 1 }]);
  // Resume the real delivery clock used by the database worker for Outbox scheduling.
  t.mock.timers.reset();
  const notification = "BTC 一小时收盘已回到观察价位。";
  second.send([{ type: "text", text: notification }], "end_turn");
  await wait_for_for_tests(() => [...tg.messages.values()].some(message => message.text === notification)).catch(error => {
    const reply = db.prepare("SELECT status,attempts,delivery_result_json FROM outbox_messages WHERE dedupe_key LIKE 'watch-reply:%'").get();
    throw new Error(JSON.stringify(reply), { cause: error });
  });
  assert.deepEqual(messages().map(row => row.source_event_id), [`${session}:${close}`, `${session}:${close + hour}`]);
  const deliveries = [...tg.messages.values()].filter(message => message.text === notification);
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0]?.message_thread_id, topic_id);
  assert.equal(deliveries[0]?.reply_markup, undefined);
  await wait_for_for_tests(() => count(`SELECT count(*) n FROM outbox_messages WHERE dedupe_key LIKE '${market_watch_reply}%' AND status='sent'`) === 1);
  assert.equal(count("SELECT count(*) n FROM order_attempts"), 0);
  assert.equal(count("SELECT count(*) n FROM jobs WHERE kind='submit_order'"), 0);
}

test("Topic Watch uses public mainnet closes, stays silent or reaches the original Topic", t => run_watch_dialogue_for_tests(t, "hyperliquid"));
for (const setting of [undefined, "hyperliquid-testnet"] as const) {
  test(`Topic Watch leaves public reads disabled with HRAFN_MARKET=${setting ?? "unset"}`, t => run_watch_dialogue_for_tests(t, setting));
}

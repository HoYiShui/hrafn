import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { create_core_fixture_for_tests, reserve_port_for_tests, run_entry_for_tests } from "../scenarios/core-fixture.js";
import { silence, start_model_for_tests, tool } from "../scenarios/watch-model-fixture.js";

const snapshot = z.object({ schema_version: z.literal(1), kind: z.literal("result"), event_ref: z.uuid(),
  state: z.string(), text: z.string().optional(), progress: z.strictObject({ stage: z.string(),
    turn_ref: z.uuid().optional(), reply_ref: z.uuid().optional(),
    events: z.array(z.strictObject({ seq: z.int().positive(), kind: z.enum(["tool_started", "tool_finished"]), at_ms: z.int(),
      tool_call_ref: z.uuid(), tool_name: z.string(), status: z.string() })).optional(),
    can_stop: z.literal(true).optional(), tools: z.array(z.strictObject({
    tool_call_ref: z.uuid(), tool_name: z.string(), label: z.string(), status: z.string(),
    started_at_ms: z.int(), finished_at_ms: z.int().nullable(),
  })) }) });

test("HTTP Session progress follows the exact input, before admission through tools and reconnect", async t => {
  const app = await create_core_fixture_for_tests(t);
  const model = await start_model_for_tests(t);
  const market_called = Promise.withResolvers<void>();
  const release_market = Promise.withResolvers<void>();
  const market = createServer(async (req, res) => {
    for await (const _ of req) { /* drain local fixture request */ }
    market_called.resolve();
    await release_market.promise;
    res.writeHead(200, { "Content-Type": "application/json" }).end("[]");
  });
  market.listen(0, "127.0.0.1");
  await once(market, "listening");
  const address = market.address();
  assert.ok(address && typeof address !== "string");
  t.after(async () => {
    release_market.resolve();
    market.closeAllConnections();
    await new Promise<void>(resolve => market.close(() => resolve()));
  });
  const tools = { TOOL_RUNTIME_PORT: String(await reserve_port_for_tests()), TOOL_RUNTIME_TOKEN: randomUUID() };
  const core_env = { ...tools, HRAFN_MARKET: "hyperliquid", HL_MARKET_FIXTURE_PORT: String(address.port) };
  const core = await app.start(core_env, "tests/scenarios/hl-market-core.ts");
  const db = new DatabaseSync(app.db, { timeout: 1000 });
  t.after(() => db.close());
  async function create(name: string) {
    const res = await app.api("/v1/sessions", { method: "POST", id: randomUUID(), body: { name } });
    assert.equal(res.status, 200);
    return z.object({ session_ref: z.uuid() }).parse(await res.json()).session_ref;
  }
  const session = await create("Progress");
  const other = await create("Other scope");
  const scope = `scope=session:${session}`;
  async function send(id: string) {
    const response = await app.api(`/v1/messages?${scope}`, { method: "POST", id, body: { text: id } });
    assert.equal(response.status, 201);
    return z.object({ event_ref: z.uuid() }).parse(await response.json()).event_ref;
  }
  const first = await send("first");
  const second = await send("second");
  const withdrawn = await send("withdraw-me");
  const endpoint = (id: string) => `/v1/results/${id}?${scope}`;
  const read = async (id: string) => {
    const res = await app.api(endpoint(id) + "&progress=1");
    assert.equal(res.status, 200);
    return snapshot.parse(await res.json());
  };
  const pending = { stage: "received", tools: [] };
  assert.deepEqual((await read("first")).progress, pending);
  assert.equal((await app.api(endpoint("first"))).status, 404);
  assert.equal((await app.api(endpoint("first") + "&progress=1", { authorized: false })).status, 401);
  assert.equal((await app.api(`/v1/results/first?scope=session:${other}&progress=1`)).status, 404);
  assert.equal((await app.api(`/v1/results/${first}?${scope}&progress=1`)).status, 404);
  for (const path of ["/v1/results/first?progress=1", endpoint("first") + "&progress=1&telegram_user_id=2",
    endpoint("first") + "&progress=1&progress=1", endpoint("first") + "&progress=0"]) {
    assert.equal((await app.api(path)).status, 400);
  }
  const close = await app.api(`/v1/sessions/${session}`, { method: "POST", id: "withdraw-command",
    body: { kind: "withdraw_text", input_ref: withdrawn } });
  assert.equal(close.status, 200);
  assert.deepEqual((await read("withdraw-me")).progress, { stage: "withdrawn", tools: [] });

  const agent = run_entry_for_tests("src/bootstrap/main.ts", ["--roles=agent"], { ...tools, ...model.env, HRAFN_DB_PATH: app.db });
  t.after(async () => { agent.child.kill("SIGTERM"); await agent.finished; });
  const private_ref = randomUUID();
  (await model.next(0)).send([tool("candles", "get_candles", { instrument: "BTC", interval: "1h", as_of_ms: 123456789 }),
    tool("context", "build_session_context", { source: { record_ref: private_ref, revision: 1 } })]);
  await Promise.race([market_called.promise, delay(2500).then(() => assert.fail("fixture did not receive candle request"))]);
  const running = await read("first");
  assert.equal(running.event_ref, first);
  assert.equal(running.progress.stage, "processing");
  assert.equal(running.progress.can_stop, true);
  assert.equal(running.progress.tools.length, 1);
  assert.partialDeepStrictEqual(running.progress.tools[0], { tool_name: "get_candles", label: "查询 K 线", status: "running", finished_at_ms: null });
  const turn_ref = db.prepare("SELECT run_id FROM inbox_events WHERE id=?").get(first)?.run_id;
  assert.equal(running.progress.turn_ref, turn_ref);
  assert.equal(running.progress.reply_ref, first);
  assert.deepEqual(running.progress.events, [{ seq: 1, kind: "tool_started", at_ms: running.progress.tools[0]?.started_at_ms,
    tool_call_ref: running.progress.tools[0]?.tool_call_ref, tool_name: "get_candles", status: "running" }]);
  assert.deepEqual(await read("first"), running);
  const waiting = await read("second");
  assert.equal(waiting.progress.can_stop, undefined);
  assert.deepEqual(waiting.progress.tools, []);
  release_market.resolve();
  (await model.next(1)).send([{ type: "text", text: "查询完成。" }], "end_turn");
  (await model.next(2)).send([silence]);
  const before_restart = performance.now() + 5000;
  while ((await read("second")).state !== "no_reply") {
    assert.ok(performance.now() < before_restart);
    await delay(20);
  }
  assert.deepEqual(db.prepare("SELECT id,run_id FROM inbox_events WHERE id IN (?,?) ORDER BY seq").all(first, second).map(x => x.run_id),
    Array(2).fill(db.prepare("SELECT run_id FROM inbox_events WHERE id=?").get(first)?.run_id));
  const completed = await read("first");
  core.child.kill("SIGTERM");
  assert.equal((await core.finished).status, 0);
  await app.start(core_env, "tests/scenarios/hl-market-core.ts");
  const reconnect = await read("first");
  assert.deepEqual(reconnect.progress, completed.progress);
  assert.deepEqual(reconnect.progress.events?.slice(0, 1), running.progress.events);
  assert.deepEqual(reconnect.progress.events?.map(e => [e.seq, e.kind, e.tool_name, e.status]), [
    [1, "tool_started", "get_candles", "running"], [2, "tool_finished", "get_candles", "succeeded"],
    [3, "tool_started", "build_session_context", "running"], [4, "tool_finished", "build_session_context", "failed"],
  ]);
  assert.equal(reconnect.state, "reply");
  assert.equal(reconnect.text, "查询完成。");
  assert.equal(reconnect.progress.stage, "completed");
  assert.equal(reconnect.progress.can_stop, undefined);
  assert.deepEqual(reconnect.progress.tools.map(x => [x.tool_name, x.status]).sort(), [
    ["build_session_context", "failed"], ["get_candles", "succeeded"],
  ]);
  assert.equal(reconnect.progress.tools.find(x => x.tool_name === "get_candles")?.tool_call_ref, running.progress.tools[0]?.tool_call_ref);
  assert.ok(!JSON.stringify(reconnect).includes(private_ref));
  assert.deepEqual((await read("second")).progress, { stage: "completed", tools: [], turn_ref, reply_ref: second, events: [] });
  const legacy = await (await app.api(endpoint("first"))).json();
  const { delivery } = z.object({ delivery: z.object({ status: z.literal("available"), attempts: z.int(), finished_at: z.int().nullable() }) })
    .parse(legacy);
  assert.deepEqual(legacy, { schema_version: 1, kind: "result", event_ref: first, state: "reply", text: reconnect.text, delivery });
  assert.equal(model.requests.length, 3);

  db.prepare("UPDATE trading_sessions SET status='archived',archived_at=max(created_at,?) WHERE id=?").run(Date.now(), session);
  assert.equal((await app.api(endpoint("first") + "&progress=1")).status, 404);
});

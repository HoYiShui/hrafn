import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { Decimal } from "decimal.js";
import { z } from "zod";
import { public_market_result } from "../../src/contracts/public-market.js";
import { create_core_fixture_for_tests, reserve_port_for_tests, wait_for_for_tests } from "./core-fixture.js";
import { start_model_for_tests, tool } from "./watch-model-fixture.js";

const known_at_ms = Date.UTC(2026, 1, 6, 1);
const spot_tool = "get_spot_order_book";
const binance_depth = "https://data-api.binance.vision/api/v3/depth";
const results = z.array(z.object({ tool_use_id: z.string(), content: z.string().transform(text => JSON.parse(text)) }));
const discovered_methods = z.object({ matches: z.array(z.object({ name: z.string(), input_schema: z.looseObject({}), when_to_use: z.string().min(1) })) });

async function start_market_session_for_tests(t: TestContext, core_env: NodeJS.ProcessEnv = {}, agent_env: NodeJS.ProcessEnv = {},
  initial: { text: string; id?: ReturnType<typeof randomUUID> }[] = []) {
  const app = await create_core_fixture_for_tests(t);
  const llm = await start_model_for_tests(t);
  const runtime = { TOOL_RUNTIME_PORT: String(await reserve_port_for_tests()), TOOL_RUNTIME_TOKEN: randomUUID() };
  const start_core = () => app.start({ ...runtime, ...core_env }, core_env.NODE_OPTIONS ? "src/bootstrap/role-process.ts" : undefined);
  const core = await start_core();
  const created = await app.api("/v1/sessions", { method: "POST", id: randomUUID(), body: { name: "Public market" } });
  const { session_ref } = z.object({ session_ref: z.uuid() }).parse(await created.json());
  const launch_agent = () => app.launch({ ...runtime, ...llm.env, ...agent_env }, "src/bootstrap/role-process.ts", "agent");
  async function post(text: string, id = randomUUID()) {
    const response = await app.api(`/v1/messages?scope=session:${session_ref}`, { method: "POST", id, body: { text } });
    assert.equal(response.status, 201);
    return z.object({ event_ref: z.uuid() }).parse(await response.json()).event_ref;
  }
  const inputs: string[] = [];
  for (const message of initial) inputs.push(await post(message.text, message.id));
  return { app, core, start_core, agent: launch_agent(), launch_agent, llm, session_ref, post, inputs };
}

for (const live of [false, true]) {
  test(`Bitcoin research in a Session (${live ? "live" : "outage"})`, {
    skip: live && process.env.HRAFN_TEST_BITCOIN_LIVE !== "1", timeout: 30_000,
  }, async t => {
    const { app, llm, post, session_ref } = await start_market_session_for_tests(t, live ? {} : {
      NODE_OPTIONS: public_transport, HRAFN_TEST_RESEARCH_SOURCE: "bitcoin_offline",
    });
    const criterion = "我只把一块目标费率超过 5 sat/vB 算作贵。只研究，不授权交易。";
    const input_ref = await post(`${criterion} BTC 现在拥堵吗？查最近区块时间、交易笔数和费用，能证明 2026-02-06 01:00 UTC 时也如此吗？`);
    const first = await llm.next(0);
    assert.match(first.body.system, /Current samples cannot establish past congestion/);
    assert.match(first.body.system, /Research grants no trading authority/);
    first.send([tool("find", "tool_search", { query: "BTC 链上" })]);
    const found = await llm.next(1);
    const { matches } = discovered_methods.parse(results.parse(found.body.messages.at(-1)?.content)[0]?.content);
    const names = matches.map(method => method.name);
    assert.deepEqual(names.sort(), ["get_bitcoin_blocks", "get_bitcoin_fees", "get_bitcoin_mempool"]);
    found.send(names.map(name => tool(name, name, { known_at_ms })));
    await wait_for_for_tests(() => llm.requests.length > 2, 15_000);
    const received = await llm.next(2);
    assert.ok(JSON.stringify(received.body.messages).includes(criterion));
    const receipts = results.parse(received.body.messages.at(-1)?.content);
    assert.deepEqual(receipts.map(row => row.tool_use_id), names);
    using db = new DatabaseSync(app.db, { readOnly: true, timeout: 1000 });
    const saved = db.prepare("SELECT tool_name,result_json FROM tool_calls WHERE input_id=? ORDER BY tool_name").all(input_ref);
    assert.deepEqual(saved.map(row => row.tool_name), [...names, "tool_search"]);
    for (const [i, receipt] of receipts.entries()) {
      const result = public_market_result.parse(receipt.content);
      assert.equal(result.research_tool, names[i]);
      assert.deepEqual(JSON.parse(String(saved[i]?.result_json)), result);
      assert.equal(result.url, `https://blockstream.info/api/${["blocks", "fee-estimates", "mempool"][i]}`);
      if (!live) {
        assert.ok("error" in result && result.error === "source_unavailable");
        assert.deepEqual(Object.keys(result).sort(), ["attempted_at_ms", "error", "research_tool", "url"]);
        continue;
      }
      assert.ok(!("error" in result), JSON.stringify(result));
      assert.equal(result.source, "blockstream_bitcoin_mainnet");
      assert.equal(result.known_at_ms, known_at_ms);
      assert.ok(result.untrusted && result.observed_after_cutoff && result.retrieved_at_ms > known_at_ms);
      assert.equal(result.source_after_cutoff, null);
      t.diagnostic(`${result.url} ${new Date(result.retrieved_at_ms).toISOString()}`);
      if ("blocks" in result) t.diagnostic(JSON.stringify(result.blocks[0]));
      else if ("unconfirmed_transactions" in result) t.diagnostic(`${result.unconfirmed_transactions} tx, ${result.virtual_size_vbytes} vB, ${result.total_fee_sat} sat`);
      else if ("estimated_sat_per_vbyte_by_target_blocks" in result) t.diagnostic(JSON.stringify(result.estimated_sat_per_vbyte_by_target_blocks));
    }
    let answer = "区块、费率与积压均不可用，拥堵程度未知。";
    if (live) {
      const [blocks, fees, pool] = receipts.map(row => public_market_result.parse(row.content));
      assert.ok(blocks && "blocks" in blocks && fees && "estimated_sat_per_vbyte_by_target_blocks" in fees
        && pool && "unconfirmed_transactions" in pool);
      const block = blocks.blocks[0]!;
      const rate = fees.estimated_sat_per_vbyte_by_target_blocks["1"];
      const sources = [blocks, fees, pool].map(row => `${row.url} 观测于 ${new Date(row.retrieved_at_ms).toISOString()}`);
      answer = `区块 ${block.height} 的矿工时间为 ${new Date(block.header_time_ms).toISOString()}，含 ${block.transaction_count} 笔交易。`
        + `待确认 ${pool.unconfirmed_transactions} 笔，共 ${pool.virtual_size_vbytes} vB。一块目标估计 ${rate} sat/vB，`
        + `${new Decimal(rate).gt(5) ? "超过" : "未超过"}你设定的 5 sat/vB。当前样本无法核实历史时点。\n${sources.join("\n")}`;
    }
    received.send([{ type: "text", text: answer }], "end_turn");
    await wait_for_for_tests(() => !!db.prepare("SELECT 1 FROM outbox_messages WHERE status='sent' AND content_json->>'$.text'=?").get(answer));
    const path = `/v1/sessions/${session_ref}/messages?limit=10`;
    const history = await app.api(path);
    assert.equal(history.status, 200);
    const page = z.object({ messages: z.array(z.object({ text: z.string(), result: z.object({ state: z.literal("reply"), text: z.literal(answer) }), evidence: z.object({
      bitcoin_sources: z.array(z.object({ tool_name: z.string(), receipt: public_market_result })),
    }) })) }).parse(await history.json());
    assert.ok(page.messages[0]?.text.includes(criterion));
    const calls = page.messages[0]!.evidence.bitcoin_sources;
    assert.deepEqual(calls.map(call => call.tool_name), names);
    assert.deepEqual(calls.map(call => call.receipt), receipts.map(row => row.content));
    assert.equal((await app.api(path, { authorized: false })).status, 401);
    await post("刚才我判断费用贵的标准是什么？");
    const next = await llm.next(3);
    assert.ok(JSON.stringify(next.body.messages).includes(criterion));
    next.send([{ type: "text", text: criterion }], "end_turn");
    // Reproduce a revoked source batch only inside this disposable Session.
    using fixture = new DatabaseSync(app.db, { timeout: 1000 });
    const batch = db.prepare("SELECT model_call_id FROM tool_calls WHERE input_id=? AND tool_name=?").get(input_ref, names[0]!);
    fixture.prepare("UPDATE agent_runs SET error_json=? WHERE id=(SELECT run_id FROM inbox_events WHERE id=?)")
      .run(JSON.stringify({ kind: "access_denied", model_call_ref: batch!.model_call_id }), input_ref);
    const denied = await app.api(path);
    assert.equal(denied.status, 200);
    assert.doesNotMatch(await denied.text(), /bitcoin_sources|estimated_sat_per_vbyte_by_target_blocks|virtual_size_vbytes/);
  });
}

const candle_start = Date.UTC(2026, 1, 6);
const candle_tool = "get_spot_candles";
const fed_feed = "https://www.federalreserve.gov/feeds/press_monetary.xml";
const historical_trade = tool("candles", candle_tool, { symbol: "BTCUSDT", interval: "5m", start_time_ms: candle_start,
  known_at_ms: candle_start + 300_000 });
const news = tool("news", "web_search", { source: "fed" });
const public_transport = "--import=./tests/scenarios/public-research-transport.mjs";

function get_research_trace_for_tests(stdout: string) {
  return stdout.split("\n").filter(line => line.startsWith('{"kind":"research_fixture_')).map(line => {
    const { kind, url, at_ms } = z.object({ kind: z.string(), url: z.url(), at_ms: z.int() }).parse(JSON.parse(line));
    return { kind, endpoint: new URL(url).pathname, at_ms };
  });
}

for (const live of [false, true]) {
  test(`Session overlaps public research and replays ordered receipts (${live ? "live" : "controlled failure"})`, {
    skip: live && process.env.HRAFN_TEST_PARALLEL_RESEARCH_LIVE !== "1", timeout: 30_000,
  }, async t => {
    const { app, core, llm, post, session_ref } = await start_market_session_for_tests(t, {
      NODE_OPTIONS: public_transport, HRAFN_TEST_RESEARCH_SOURCE: live ? "parallel_live" : "parallel",
      HRAFN_TEST_RESEARCH_DELAY_MS: "2000", HRAFN_TEST_RESEARCH_CANDLE_FAILURE: "1",
    });
    const id = randomUUID();
    const input_ref = await post("同轮读取 Binance BTCUSDT 历史现货成交 K 线和独立的 Fed 公告。只做公开研究。", id);
    (await llm.next(0)).send([historical_trade, news]);
    await wait_for_for_tests(() => llm.requests.length > 1, 15_000);
    const turn = await llm.next(1);
    const receipts = results.parse(turn.body.messages.at(-1)?.content);
    const trace = get_research_trace_for_tests(core.stdout);
    t.diagnostic(`HTTPS ${JSON.stringify(trace)}`);
    t.diagnostic(`next model input ${JSON.stringify(receipts.map(({ tool_use_id, content }) => ({ tool_use_id,
      tool: content.research_tool, error: content.error, candles: content.candles?.length, news: content.items?.length })))}`);
    using db = new DatabaseSync(app.db, { readOnly: true, timeout: 1000 });
    const saved = db.prepare("SELECT tool_name,created_at,finished_at,status FROM tool_calls WHERE input_id=? ORDER BY created_at,tool_name")
      .all(input_ref);
    t.diagnostic(`persisted calls ${JSON.stringify(saved)}`);
    const candles = saved.find(row => row.tool_name === candle_tool);
    const search = saved.find(row => row.tool_name === "web_search");
    assert.ok(candles && search);
    assert.ok(Math.max(Number(candles.created_at), Number(search.created_at)) < Math.min(Number(candles.finished_at), Number(search.finished_at)));
    if (!live) {
      const event = (kind: string, endpoint: string) => trace.findIndex(entry => entry.kind === kind && entry.endpoint === endpoint);
      const first_done = event("research_fixture_read", "/api/v3/klines");
      const news_start = event("research_fixture_start", new URL(fed_feed).pathname);
      const news_done = event("research_fixture_read", new URL(fed_feed).pathname);
      assert.ok(news_start >= 0 && news_start < news_done && news_done < first_done);
      assert.ok(Number(search.finished_at) < Number(candles.finished_at));
    }
    assert.deepEqual(receipts.map(result => result.tool_use_id), ["candles", "news"]);
    const spot = public_market_result.parse(receipts[0]?.content);
    if (live) assert.ok("candles" in spot && spot.candles.length === 1, JSON.stringify(spot));
    else assert.partialDeepStrictEqual(spot, { research_tool: candle_tool, error: "source_unavailable" });
    assert.partialDeepStrictEqual(receipts[1]?.content, { research_tool: "web_search", source: "fed", feed_url: fed_feed });
    assert.ok(receipts[1]?.content.items.length > 0);
    assert.equal(saved.length, 2);
    if (!live) {
      const path = `/v1/results/${id}?scope=session:${session_ref}&progress=1`;
      const { progress } = z.object({ progress: z.object({ tools: z.array(z.looseObject({ tool_name: z.string() })),
        events: z.array(z.looseObject({ kind: z.string(), tool_name: z.string() })) }) }).parse(await (await app.api(path)).json());
      assert.equal(candles.status, "succeeded");
      for (const items of [progress.tools, progress.events.filter(event => event.kind === "tool_finished")]) {
        assert.partialDeepStrictEqual(items.find(tool => tool.tool_name === candle_tool),
          { status: "succeeded", result_code: "source_unavailable" });
        assert.equal(items.find(tool => tool.tool_name === "web_search")?.result_code, undefined);
      }
      assert.ok(progress.events.filter(event => event.kind === "tool_started").every(event => event.result_code === undefined));
      assert.doesNotMatch(JSON.stringify(progress), /https?:|result_json|error_json|attempted_at_ms|BTCUSDT/);
      assert.equal((await app.api(path, { authorized: false })).status, 401);
    }
    turn.send([{ type: "text", text: "已记录两项独立公开研究回执。" }], "end_turn");
    await wait_for_for_tests(() => db.prepare("SELECT semantic_status FROM inbox_events WHERE id=?").get(input_ref)?.semantic_status === "processed");
  });
}

test("Session reports an empty public search without a source failure or private receipt", async t => {
  const { app, llm, post, session_ref } = await start_market_session_for_tests(t, {
    NODE_OPTIONS: public_transport, HRAFN_TEST_RESEARCH_SOURCE: "parallel",
  });
  const id = randomUUID();
  const input = await post("检查公告是否有匹配项。", id);
  const query = "syntheticUnmatchedTerm";
  (await llm.next(0)).send([tool("empty", "web_search", { source: "fed", query })]);
  const turn = await llm.next(1);
  const [receipt] = results.parse(turn.body.messages.at(-1)?.content);
  assert.partialDeepStrictEqual(receipt, { tool_use_id: "empty", content: { research_tool: "web_search", items: [] } });
  assert.equal(receipt?.content.error, undefined);
  const path = `/v1/results/${id}?scope=session:${session_ref}&progress=1`;
  const { progress } = z.object({ progress: z.object({ tools: z.array(z.looseObject({ tool_name: z.string() })),
    events: z.array(z.looseObject({ kind: z.string() })) }) }).parse(await (await app.api(path)).json());
  for (const items of [progress.tools, progress.events.filter(event => event.kind === "tool_finished")]) {
    assert.equal(items.length, 1);
    assert.partialDeepStrictEqual(items[0], { tool_name: "web_search", status: "succeeded" });
    assert.equal(items[0]?.result_code, undefined);
  }
  assert.doesNotMatch(JSON.stringify(progress), /syntheticUnmatchedTerm|https?:|result_json|error_json|feed_url|attempted_at_ms/);
  assert.equal((await app.api(path, { authorized: false })).status, 401);
  turn.send([{ type: "text", text: "未找到匹配的公告。" }], "end_turn");
  using db = new DatabaseSync(app.db, { readOnly: true, timeout: 1000 });
  await wait_for_for_tests(() => db.prepare("SELECT semantic_status FROM inbox_events WHERE id=?").get(input)?.semantic_status === "processed");
});

const delayed_research = { NODE_OPTIONS: public_transport, HRAFN_TEST_RESEARCH_SOURCE: "parallel", HRAFN_TEST_RESEARCH_DELAY_MS: "2500" };

for (const phase of ["inference", "tools"] as const) {
  test(`Session steering during ${phase} preserves registered results and skips each unstarted call`, { timeout: 40_000 }, async t => {
    const id = randomUUID();
    const quote = "我会复核现货成交与独立的公开公告。";
    const text = "普通消息稍后处理。";
    const { app, core, llm, post, session_ref, inputs } = await start_market_session_for_tests(t, delayed_research, {},
      [{ text: `${quote} 保存这句话。`, id }, ...phase === "inference" ? [{ text }] : []]);
    using db = new DatabaseSync(app.db, { timeout: 1000 });
    const old = inputs[0]!;
    const model = await llm.next(0);
    const queued = inputs[1] ?? await post(text);
    const binding = () => db.prepare("SELECT seq,run_id,incorporated_checkpoint_id FROM inbox_events WHERE id=?").get(queued);
    const original = binding();
    assert.equal(!!original?.incorporated_checkpoint_id, phase === "inference");
    const tools = [historical_trade, news, tool("memory", "record_memory", { target: { kind: "create" },
      sources: [{ kind: "current_input" }], quote, content: quote }), tool("last", "web_search", { source: "fed", query: "FOMC" })];
    const calls = () => db.prepare(`SELECT id,tool_name,status,result_json FROM tool_calls WHERE input_id=? ORDER BY tool_name`).all(old);
    const starts = () => get_research_trace_for_tests(core.stdout).filter(entry => entry.kind === "research_fixture_start");
    if (phase === "tools") {
      model.send(tools);
      await wait_for_for_tests(() => calls()[0]?.status === "running" && calls()[1]?.status === "succeeded" && starts().length >= 2);
    }
    const fast = calls()[1];
    const key = randomUUID();
    const scope = `session:${session_ref}`;
    const body = { text: "现在只讨论风险。", steer_event_ref: old };
    const send = (payload: object, request_id = key, selector = scope) => app.api(`/v1/messages?scope=${selector}`,
      { method: "POST", id: request_id, body: payload });
    assert.equal((await send({ ...body, steer_event_ref: "invalid" })).status, 400);
    assert.equal((await send({ ...body, discussion_only: true })).status, 400);
    assert.equal((await send(body, key, "general")).status, 400);
    assert.equal((await send({ ...body, steer_event_ref: randomUUID() })).status, 404);
    assert.equal((await send({ ...body, steer_event_ref: queued })).status, 404);
    assert.equal((await send(body, id)).status, 409);
    const response = await send(body);
    assert.equal(response.status, 201);
    const receipt = z.object({ event_ref: z.uuid(), seq: z.int() });
    const accepted = receipt.parse(await response.json());
    const next = accepted.event_ref;
    assert.deepEqual(receipt.parse(await (await send(body)).json()), accepted);
    assert.equal((await send({ ...body, text: "改写" })).status, 409);
    assert.equal((await send(body, randomUUID())).status, 409);
    if (phase === "inference") model.send(tools);
    for (const [index, ref] of [next, queued].entries()) {
      const turn = await llm.next(index + 1);
      const snapshot = JSON.parse(z.string().parse(turn.body.messages[0]?.content));
      assert.deepEqual(z.array(z.object({ active: z.boolean(), input_ref: z.uuid() })).parse(snapshot.inputs)
        .filter(input => input.active).map(input => input.input_ref), [ref]);
      turn.send([{ type: "text", text: `完成 ${index}` }], "end_turn");
    }
    const run = z.uuid().parse(db.prepare("SELECT run_id FROM inbox_events WHERE id=?").get(old)?.run_id);
    await wait_for_for_tests(() => db.prepare("SELECT status FROM agent_runs WHERE id=?").get(run)?.status === "succeeded");
    assert.equal(db.prepare("SELECT run_id FROM inbox_events WHERE id=?").get(next)?.run_id, run);
    if (phase === "inference") {
      assert.equal(original?.run_id, run);
      assert.deepEqual(binding(), original);
    }
    assert.equal(llm.requests.length, 3);
    assert.deepEqual(starts().map(entry => entry.endpoint).sort(), phase === "tools"
      ? ["/api/v3/klines", "/api/v3/ticker/price", new URL(fed_feed).pathname] : []);
    if (phase === "tools") {
      assert.deepEqual(calls()[1], fast);
      assert.equal(calls()[0]?.status, "succeeded");
      assert.ok(calls()[0]?.result_json);
    }
    assert.equal(calls().length, phase === "tools" ? 2 : 0);
    const skipped = db.prepare(`SELECT state_json FROM checkpoints WHERE run_id=? AND state_json->>'$.kind'='tool_skipped'
      ORDER BY sequence`).all(run).map(row => JSON.parse(String(row.state_json)));
    const mapped = JSON.parse(String(db.prepare(`SELECT tool_call_refs_json FROM agent_steps WHERE run_id=? AND kind='model'
      ORDER BY step_index LIMIT 1`).get(run)?.tool_call_refs_json));
    assert.deepEqual(skipped.map(row => [row.reply_ref, row.tool_use_id, row.tool_call_ref, row.tool_name, row.status]),
      tools.slice(calls().length).map((tool, i) => [old, tool.id, mapped[i + calls().length].tool_call_ref, tool.name, "skipped"]));
    const progress = async (request_id: string) => z.object({ progress: z.object({ events: z.array(z.looseObject({ kind: z.string() })) }) })
      .parse(await (await app.api(`/v1/results/${request_id}?scope=${scope}&progress=1`)).json()).progress;
    assert.deepEqual((await progress(id)).events.filter(event => event.kind === "steered").map(row => row.next_reply_ref), [next]);
    assert.equal((await progress(key)).events.some(event => event.kind === "steered"), false);
    assert.deepEqual(receipt.parse(await (await send(body)).json()), accepted);
    db.prepare("UPDATE trading_sessions SET status='archived',archived_at=? WHERE id=?").run(Date.now(), session_ref);
    assert.equal((await send(body)).status, 404);
    assert.equal((await send(body, randomUUID())).status, 404);
  });
}

for (const role of ["Agent", "Core", "stopped input"] as const) {
  test(`Session preserves a completed research sibling across ${role}`, { timeout: 40_000 }, async t => {
    const { app, core, start_core, agent, launch_agent, llm, post, session_ref } = await start_market_session_for_tests(t, delayed_research);
    const request_id = randomUUID();
    const input_ref = await post("读取 Binance 历史成交 K 线和 Fed 公告。", request_id);
    using db = new DatabaseSync(app.db, { readOnly: true, timeout: 1000 });
    const rows = () => db.prepare(`SELECT id,tool_name,status,claim_generation,finished_at,result_json,error_json
      FROM tool_calls WHERE input_id=? AND tool_name IN (?,?) ORDER BY tool_name`).all(input_ref, candle_tool, "web_search");
    const input = () => db.prepare("SELECT semantic_status,processing_json FROM inbox_events WHERE id=?").get(input_ref);
    (await llm.next(0)).send([historical_trade, news]);
    await wait_for_for_tests(() => {
      const [slow, fast] = rows();
      return slow?.status === "running" && fast?.status === "succeeded"
        && get_research_trace_for_tests(core.stdout).some(entry => entry.endpoint === "/api/v3/klines");
    });
    const [slow, fast] = rows();
    assert.ok(slow && fast);
    assert.equal(llm.requests.length, 1);
    if (role === "stopped input") {
      const stopped = await app.api(`/v1/sessions/${session_ref}/messages/stop`, { method: "POST", body: { request_id, event_ref: input_ref } });
      assert.equal(stopped.status, 200);
      z.object({ state: z.literal("stopped") }).parse(await stopped.json());
      const saved = rows();
      assert.partialDeepStrictEqual(saved[0], { id: slow.id, status: "failed", result_json: null });
      assert.deepEqual(saved[1], fast);
      const later = await post("开始新的公开研究回合。");
      const next = await llm.next(1);
      assert.ok(!JSON.stringify(next.body.messages).includes('"tool_use_id":"candles"'));
      next.send([{ type: "text", text: "新的研究回合已完成。" }], "end_turn");
      await wait_for_for_tests(() => db.prepare("SELECT semantic_status FROM inbox_events WHERE id=?").get(later)?.semantic_status === "processed"
        && get_research_trace_for_tests(core.stdout).some(entry => entry.endpoint === "/api/v3/klines" && entry.kind === "research_fixture_read"));
      assert.deepEqual(rows(), saved);
      assert.equal(JSON.parse(String(input()?.processing_json)).kind, "generation_stopped");
      assert.equal(llm.requests.length, 2);
      t.diagnostic(`late response left stopped call ${saved[0]?.status} and its completed sibling ${saved[1]?.status}; model turns ${llm.requests.length}`);
      return;
    }
    const process = role === "Agent" ? agent : core;
    process.child.kill("SIGTERM");
    assert.equal((await process.finished).status, 0);
    const current_core = role === "Core" ? await start_core() : core;
    if (role === "Agent") launch_agent();
    // If Agent exhausted its access retries during the Core outage, it reclaims after the original lease expires.
    await wait_for_for_tests(() => llm.requests.length >= 2, 25_000).catch(cause => {
      const run = db.prepare(`SELECT status,claim_generation,lease_expires_at,error_json FROM agent_runs
        WHERE id=(SELECT run_id FROM inbox_events WHERE id=?)`).get(input_ref);
      throw new Error(`No model turn after ${role} restart: ${JSON.stringify(run)}`, { cause });
    });
    assert.equal(llm.requests.length, 2);
    const turn = await llm.next(1);
    const receipts = results.parse(turn.body.messages.at(-1)?.content);
    assert.deepEqual(receipts.map(result => result.tool_use_id), ["candles", "news"]);
    assert.ok("candles" in public_market_result.parse(receipts[0]?.content));
    const [resumed, retained] = rows();
    assert.equal(rows().length, 2);
    assert.partialDeepStrictEqual(resumed, { id: slow.id, status: "succeeded" });
    if (role === "Agent") assert.ok(Number(resumed?.claim_generation) > Number(slow.claim_generation));
    assert.deepEqual(retained, fast);
    const trace = get_research_trace_for_tests(current_core === core ? core.stdout : core.stdout + current_core.stdout);
    const starts = (endpoint: string) => trace.filter(entry => entry.endpoint === endpoint && entry.kind === "research_fixture_start").length;
    assert.equal(starts(new URL(fed_feed).pathname), 1);
    assert.equal(starts("/api/v3/klines"), 2);
    t.diagnostic(`${role} restart: ${JSON.stringify(trace)}; next model IDs ${receipts.map(result => result.tool_use_id).join(", ")}`);
    turn.send([{ type: "text", text: "已恢复缺少的回执。" }], "end_turn");
    await wait_for_for_tests(() => input()?.semantic_status === "processed");
  });
}

test("Session keeps a memory write between two groups of public reads", { timeout: 20_000 }, async t => {
  const { app, core, llm, post } = await start_market_session_for_tests(t, delayed_research);
  const quote = "我会复核现货成交与独立的公开公告。";
  const input_ref = await post(`${quote} 保存这句话。`);
  const memory = tool("memory", "record_memory", { target: { kind: "create" }, sources: [{ kind: "current_input" }], quote, content: quote });
  (await llm.next(0)).send([historical_trade, news, memory, tool("news-after-write", "web_search", { source: "fed", query: "FOMC" })]);
  const turn = await llm.next(1);
  const receipts = results.parse(turn.body.messages.at(-1)?.content);
  assert.deepEqual(receipts.map(result => result.tool_use_id), ["candles", "news", "memory", "news-after-write"]);
  assert.ok(receipts[2]?.content.record_ref);
  using db = new DatabaseSync(app.db, { readOnly: true, timeout: 1000 });
  const saved = db.prepare(`SELECT tool_name,status,created_at,finished_at,args_json FROM tool_calls WHERE input_id=?`).all(input_ref);
  const candle = saved.find(row => row.tool_name === candle_tool);
  const reads = saved.filter(row => row.tool_name === "web_search");
  const before = reads.find(row => !JSON.parse(String(row.args_json)).query);
  const after = reads.find(row => JSON.parse(String(row.args_json)).query === "FOMC");
  const write = saved.find(row => row.tool_name === "record_memory");
  assert.equal(saved.length, 4);
  assert.ok(saved.every(row => row.status === "succeeded"));
  assert.ok(before && candle && write && after);
  assert.ok(Number(before.finished_at) < Number(candle.finished_at));
  assert.ok(Number(candle.finished_at) <= Number(write.created_at));
  assert.ok(Number(write.finished_at) <= Number(after.created_at));
  assert.equal(db.prepare("SELECT count(*) n FROM context_records WHERE kind='memory'").get()?.n, 1);
  t.diagnostic(`write boundary ${JSON.stringify(saved)}; HTTPS ${JSON.stringify(get_research_trace_for_tests(core.stdout))}`);
  turn.send([{ type: "text", text: "研究和记忆已记录。" }], "end_turn");
  await wait_for_for_tests(() => db.prepare("SELECT semantic_status FROM inbox_events WHERE id=?").get(input_ref)?.semantic_status === "processed");
});

test("Session returns a five-second spot book within its public read budget exactly once", async t => {
  const { app, llm, post } = await start_market_session_for_tests(t, {
    NODE_OPTIONS: "--import=./tests/scenarios/public-research-transport.mjs", HRAFN_TEST_RESEARCH_SOURCE: "binance_spot",
    HRAFN_TEST_RESEARCH_DELAY_MS: "5000",
  });
  const ref = await post("查 Binance BTCUSDT 现货五档盘口，只读一次。");
  const first = await llm.next(0);
  const started = Date.now();
  first.send([tool("slow", spot_tool, { symbol: "BTCUSDT", known_at_ms })]);
  const turn = await llm.next(1);
  const replies = results.parse(turn.body.messages.at(-1)?.content);
  assert.deepEqual(replies.map(reply => reply.tool_use_id), ["slow"]);
  assert.partialDeepStrictEqual(public_market_result.parse(replies[0]?.content), {
    source: "binance_spot", last_update_id: 41, spread_quote: "0.01",
  });
  assert.ok(Date.now() - started >= 5000);
  using db = new DatabaseSync(app.db, { readOnly: true });
  const rows = db.prepare("SELECT status FROM tool_calls WHERE input_id=? AND tool_name=?").all(ref, spot_tool);
  assert.deepEqual(rows.map(row => row.status), ["succeeded"]);
  turn.send([{ type: "text", text: "已读取一次现货盘口。" }], "end_turn");
});

test("Session retains spot successes and failures as research receipts and recalls the user's attributed judgment", async t => {
  const { app, llm, post, session_ref } = await start_market_session_for_tests(t, {
    NODE_OPTIONS: "--import=./tests/scenarios/public-research-transport.mjs", HRAFN_TEST_RESEARCH_SOURCE: "binance_spot",
  });
  const quote = "我认为 Binance 现货六万美元附近可能有承接，暂时只是我的判断。";
  const input_ref = await post(`${quote} 请查 BTCUSDT、ETHBTC 盘口并区分北京时间 2026-02-06 09:00 截止和当前行情。`);
  const first = await llm.next(0);
  assert.match(first.body.system, /use get_order_book when offered/);
  assert.match(first.body.system, /Binance provides an update ID and leaves snapshot time unknown/);
  assert.match(first.body.system, /user report when the available book was retrieved later/);
  first.send([tool("find", "tool_search", { query: "Binance 现货 盘口深度" })]);
  const found = await llm.next(1);
  const { matches } = discovered_methods.parse(results.parse(found.body.messages.at(-1)?.content)[0]?.content);
  assert.deepEqual(matches.map(method => method.name), [spot_tool]);
  found.send([tool("read", spot_tool, { symbol: "BTCUSDT", known_at_ms }), tool("unavailable", spot_tool, { symbol: "ETHBTC", known_at_ms })]);
  const received = await llm.next(2);
  const receipts = results.parse(received.body.messages.at(-1)?.content);
  assert.deepEqual(receipts.map(receipt => receipt.tool_use_id), ["read", "unavailable"]);
  const [spot, failure] = receipts.map(receipt => public_market_result.parse(receipt.content));
  assert.partialDeepStrictEqual(spot, { research_tool: spot_tool, source: "binance_spot", known_at_ms,
    observed_after_cutoff: true, source_after_cutoff: null, generated_at_ms: null, spread_quote: "0.01" });
  assert.partialDeepStrictEqual(failure, { research_tool: spot_tool, error: "source_unavailable", url: `${binance_depth}?symbol=ETHBTC&limit=5` });
  assert.doesNotMatch(JSON.stringify(failure), /Controlled unavailable spot depth/);
  using db = new DatabaseSync(app.db, { readOnly: true, timeout: 1000 });
  const saved = db.prepare("SELECT result_json FROM tool_calls WHERE input_id=? AND tool_name=? ORDER BY rowid").all(input_ref, spot_tool);
  assert.deepEqual(saved.map(row => JSON.parse(String(row.result_json))), [spot, failure]);
  const memories = db.prepare("SELECT content_json FROM context_records WHERE session_id=? AND kind='memory' ORDER BY rowid");
  assert.deepEqual(memories.all(session_ref), []);
  const content = "用户关于 Binance BTCUSDT 现货六万美元附近可能有承接的判断仍未核实，决策截止为 2026-02-06 01:00 UTC。";
  received.send([tool("memory", "record_memory", { target: { kind: "create" }, sources: [{ kind: "current_input" }], quote, content })]);
  const saved_turn = await llm.next(3);
  const memory = z.object({ record_ref: z.uuid(), revision: z.literal(1) }).parse(results.parse(saved_turn.body.messages.at(-1)?.content)[0]?.content);
  const [record] = memories.all(session_ref);
  const stored = JSON.parse(String(record?.content_json));
  assert.partialDeepStrictEqual(stored, { content, quote, input_ref });
  const excerpt = db.prepare("SELECT source,content_json FROM context_records WHERE id=? AND revision=?")
    .get(stored.sources[0].record_ref, stored.sources[0].revision);
  assert.equal(excerpt?.source, "user");
  assert.partialDeepStrictEqual(JSON.parse(String(excerpt?.content_json)), { kind: "user_quote", input_ref, original: quote });
  saved_turn.send([{ type: "text", text: "当前读数已取得，历史承接仍未核实。" }], "end_turn");
  await wait_for_for_tests(() => db.prepare("SELECT semantic_status FROM inbox_events WHERE id=?").get(input_ref)?.semantic_status === "processed");
  await post("上次对 Binance 现货的判断是什么？");
  const follow_up = await llm.next(4);
  const { context } = JSON.parse(z.string().parse(follow_up.body.messages[0]?.content));
  const recalled = context.records.find((entry: { record_ref: string }) => entry.record_ref === memory.record_ref);
  assert.ok(recalled);
  assert.ok(JSON.stringify(recalled).includes(content));
  follow_up.send([{ type: "text", text: content }], "end_turn");
});

test("Session Agent receives live Binance closed candles and recalls the user's historical order claim", {
  skip: process.env.HRAFN_TEST_BINANCE_SPOT_CANDLES !== "1", timeout: 35_000,
}, async t => {
  const { app, llm, post, session_ref } = await start_market_session_for_tests(t);
  const candle_tool = "get_spot_candles";
  const quote = "倒是Binance的spot收在了60000整数价位，有人在六万挂了现货大单，然后没有击穿";
  const mark_reference = "Backpack BTC_USDC_PERP Mark 在 00:00–01:00 UTC 的低点是 59,917.3，小时收盘是 63,358.3。";
  const input_ref = await post(`${quote}。以 2026-02-06 01:00 UTC 为决策截止，查前一小时 Binance BTCUSDT 现货 5 分钟成交 K 线。另用以下独立 Mark 记录对照。${mark_reference}`);
  const first = await llm.next(0);
  assert.ok(first.body.tools.some(tool => tool.name === candle_tool));
  assert.match(first.body.system, /same decision cutoff/);
  assert.match(first.body.system, /Trade candles cannot establish a resting order/);
  assert.match(first.body.system, /quote and attribute it to the originating message/);
  first.send([tool("find", "tool_search", { query: "Binance 现货 历史 K线" })]);
  const found = await llm.next(1);
  const { matches } = discovered_methods.parse(results.parse(found.body.messages.at(-1)?.content)[0]?.content);
  assert.deepEqual(matches.map(method => method.name), [candle_tool]);
  assert.partialDeepStrictEqual(matches[0]?.input_schema, { required: ["interval", "start_time_ms", "known_at_ms", "symbol"] });
  const start_time_ms = known_at_ms - 3_600_000;
  const args = { interval: "5m", start_time_ms, end_time_ms: known_at_ms + 300_000, known_at_ms };
  found.send([tool("closed", candle_tool, { ...args, symbol: "BTCUSDT" }),
    tool("missing", candle_tool, { ...args, symbol: "UNLISTEDTESTUSDT" })]);
  await wait_for_for_tests(() => llm.requests.length >= 3, 18_000);
  const received = await llm.next(2);
  assert.ok(JSON.stringify(received.body.messages).includes(mark_reference));
  const receipts = results.parse(received.body.messages.at(-1)?.content);
  assert.deepEqual(receipts.map(receipt => receipt.tool_use_id), ["closed", "missing"]);
  const [spot, missing] = receipts.map(receipt => public_market_result.parse(receipt.content));
  assert.ok(spot && "candles" in spot, JSON.stringify(spot));
  assert.partialDeepStrictEqual(spot, { research_tool: candle_tool, source: "binance_spot", basis: "spot_trade_ohlcv",
    known_at_ms, observed_after_cutoff: true, source_after_cutoff: false,
    url: `https://data-api.binance.vision/api/v3/klines?symbol=BTCUSDT&interval=5m&startTime=${start_time_ms}&endTime=${known_at_ms - 1}&limit=12`,
    coverage: { start_time_ms, end_time_ms: known_at_ms, missing_open_times_ms: [], next_start_time_ms: null } });
  assert.ok(spot.retrieved_at_ms > known_at_ms);
  assert.deepEqual(spot.candles.map(bar => bar.close_time_ms), Array.from({ length: 12 }, (_, i) => start_time_ms + (i + 1) * 300_000));
  const touch = spot.candles.reduce((lowest, bar) => new Decimal(bar.low).lt(lowest.low) ? bar : lowest);
  assert.partialDeepStrictEqual(touch, { close_time_ms: start_time_ms + 1_200_000, low: "60000.00000000", close: "60081.74000000" });
  assert.equal(spot.candles.at(-1)?.close, "63509.39000000");
  assert.partialDeepStrictEqual(missing, { research_tool: candle_tool, source: "binance_spot", error: "symbol_unavailable",
    known_at_ms, url: "https://data-api.binance.vision/api/v3/ticker/price" });
  using db = new DatabaseSync(app.db, { readOnly: true, timeout: 1000 });
  const rows = db.prepare("SELECT result_json FROM tool_calls WHERE input_id=? AND tool_name=? ORDER BY rowid").all(input_ref, candle_tool);
  assert.deepEqual(rows.map(row => JSON.parse(String(row.result_json))), [spot, missing]);
  t.diagnostic(`Binance spot cutoff ${new Date(known_at_ms).toISOString()} retrieved ${new Date(spot.retrieved_at_ms).toISOString()}`);
  t.diagnostic(`12 closes delivered and saved; 00:20 UTC low ${touch.low}, close ${touch.close}; 01:00 UTC close ${spot.candles.at(-1)?.close}`);

  const content = "截至 2026-02-06 01:00 UTC，用户称 Binance BTCUSDT 现货在六万美元整价收盘且有历史大买单。历史挂单仍为用户报告。原话见关联消息；价格核对见现货成交 K 线回执。";
  received.send([tool("memory", "record_memory", { target: { kind: "create" }, sources: [{ kind: "current_input" }], quote, content })]);
  const saved_turn = await llm.next(3);
  const memory = z.object({ record_ref: z.uuid() }).parse(results.parse(saved_turn.body.messages.at(-1)?.content)[0]?.content);
  const stored = db.prepare("SELECT content_json FROM context_records WHERE id=? AND session_id=?").get(memory.record_ref, session_ref);
  const value = JSON.parse(String(stored?.content_json));
  assert.partialDeepStrictEqual(value, { quote, input_ref, content });
  const excerpt = db.prepare("SELECT source,content_json FROM context_records WHERE id=? AND revision=?")
    .get(value.sources[0].record_ref, value.sources[0].revision);
  assert.equal(excerpt?.source, "user");
  assert.partialDeepStrictEqual(JSON.parse(String(excerpt?.content_json)), { kind: "user_quote", input_ref, original: quote });
  saved_turn.send([{ type: "text", text: "已核对现货成交价格。历史挂单仍是用户报告。" }], "end_turn");
  await wait_for_for_tests(() => db.prepare("SELECT semantic_status FROM inbox_events WHERE id=?").get(input_ref)?.semantic_status === "processed");
  await post("刚才六万美元的说法哪些核实了？");
  const follow_up = await llm.next(4);
  const { context } = JSON.parse(z.string().parse(follow_up.body.messages[0]?.content));
  const recalled = context.records.find((entry: { record_ref: string }) => entry.record_ref === memory.record_ref);
  assert.ok(JSON.stringify(recalled)?.includes(content));
  follow_up.send([{ type: "text", text: content }], "end_turn");
});

test("isolated Core and Agent align live Backpack Mark and Binance spot candles", {
  skip: process.env.HRAFN_TEST_CROSS_VENUE_CANDLES !== "1", timeout: 55_000,
}, async t => {
  const audit = `import { subscribe } from 'node:diagnostics_channel';
    subscribe('http.client.response.finish', ({ request, response }) => {
      if (request.protocol === 'https:') console.log(JSON.stringify({ kind: 'market_https',
        url: 'https://' + request.host + request.path, method: request.method, status: response.statusCode,
        authorized: request.hasHeader('authorization') }));
    });`;
  const env = { NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(audit)}` };
  const { app, core, agent, llm, post } = await start_market_session_for_tests(t, env, env);
  const input_ref = await post("以 2026-02-06T01:00Z 为决策截止，分别从 Backpack 和 Binance 官方接口查询前一小时的 BTC_USDC_PERP Mark 与 BTCUSDT 现货成交 5 分钟 K 线。对齐时间后比较各自低点与收盘，区分 USDC 和 USDT，并说明历史挂单能否核实。");
  const mark_tool = "get_mark_candles";
  const candle_tool = "get_spot_candles";
  const first = await llm.next(0);
  assert.match(first.body.system, /Read it and the requested comparison source independently/);
  first.send([tool("find_mark", "tool_search", { query: "Backpack 永续 Mark 历史 K线" }),
    tool("find_spot", "tool_search", { query: "Binance 现货 历史 K线" })]);
  const found = await llm.next(1);
  const discoveries = results.parse(found.body.messages.at(-1)?.content);
  const methods = discoveries.map(reply => discovered_methods.parse(reply.content).matches);
  assert.deepEqual(methods.map(matches => matches.map(method => method.name)), [[mark_tool], [candle_tool]]);
  const start_time_ms = known_at_ms - 3_600_000;
  const args = { interval: "5m", start_time_ms, known_at_ms };
  found.send([tool("mark", mark_tool, { ...args, symbol: "BTC_USDC_PERP" }), tool("spot", candle_tool, { ...args, symbol: "BTCUSDT" }),
    tool("missing", mark_tool, { ...args, symbol: "UNLISTEDTEST_USDC_PERP" })]);
  await wait_for_for_tests(() => llm.requests.length >= 3, 29_000);
  const received = await llm.next(2);
  const receipts = results.parse(received.body.messages.at(-1)?.content);
  assert.deepEqual(receipts.map(receipt => receipt.tool_use_id), ["mark", "spot", "missing"]);
  const [mark, spot, missing] = receipts.map(receipt => public_market_result.parse(receipt.content));
  assert.ok(mark && "candles" in mark && mark.research_tool === mark_tool, JSON.stringify(mark));
  assert.ok(spot && "candles" in spot && spot.research_tool === candle_tool, JSON.stringify(spot));
  const mark_url = "https://api.backpack.exchange/api/v1/klines?symbol=BTC_USDC_PERP&interval=5m&startTime=1770336000&endTime=1770339600&priceType=Mark";
  const spot_url = "https://data-api.binance.vision/api/v3/klines?symbol=BTCUSDT&interval=5m&startTime=1770336000000&endTime=1770339599999&limit=12";
  const markets_url = "https://api.backpack.exchange/api/v1/markets";
  assert.partialDeepStrictEqual(mark, { url: mark_url, source: "backpack_perpetual", basis: "perpetual_mark_ohlc",
    symbol: "BTC_USDC_PERP", quote_asset: "USDC", base_asset: "BTC", volume_basis: "perpetual_trades" });
  assert.partialDeepStrictEqual(spot, { url: spot_url, source: "binance_spot", basis: "spot_trade_ohlcv", symbol: "BTCUSDT" });
  assert.partialDeepStrictEqual(missing, { error: "symbol_unavailable", url: markets_url, source: "backpack_perpetual", known_at_ms });
  for (const receipt of [mark, spot]) {
    assert.partialDeepStrictEqual(receipt, { known_at_ms, observed_after_cutoff: true, source_after_cutoff: false,
      coverage: { start_time_ms, end_time_ms: known_at_ms, missing_open_times_ms: [], next_start_time_ms: null } });
    assert.deepEqual(receipt.candles.map(bar => bar.close_time_ms), Array.from({ length: 12 }, (_, i) => start_time_ms + (i + 1) * 300_000));
  }
  using db = new DatabaseSync(app.db, { readOnly: true });
  const saved = db.prepare("SELECT result_json FROM tool_calls WHERE input_id=? AND tool_name IN (?,?) ORDER BY rowid")
    .all(input_ref, mark_tool, candle_tool);
  assert.deepEqual(saved.map(row => JSON.parse(String(row.result_json))), [mark, spot, missing]);
  const audit_rows = (stdout: string) => stdout.split("\n").filter(line => line.includes('"kind":"market_https"')).map(line => JSON.parse(line));
  const market_reads = audit_rows(core.stdout).filter(row => !row.url.startsWith("https://cloudflare-dns.com/"));
  const expected_urls = [markets_url, markets_url, mark_url, "https://data-api.binance.vision/api/v3/ticker/price", spot_url];
  assert.deepEqual(market_reads.map(row => row.url).sort(), expected_urls.sort());
  assert.ok(market_reads.every(row => row.method === "GET" && row.status === 200 && !row.authorized));
  assert.deepEqual(audit_rows(agent.stdout), []);
  received.send([{ type: "text", text: "已核对两家交易所的历史 K 线，历史挂单仍待独立证据。" }], "end_turn");

  const curl = promisify(execFile);
  const raw = async (url: string): Promise<unknown> => JSON.parse((await curl("curl", ["-fsS", "--retry", "2", "--retry-all-errors",
    "--max-time", "6", url])).stdout);
  const [raw_mark, raw_spot] = await Promise.all([raw(mark_url), raw(spot_url)]);
  const text = z.string();
  const timestamp = z.number();
  const utc = (value: string) => Date.parse(`${value.replace(" ", "T")}Z`);
  const mark_rows = z.array(z.object({ open: text, high: text, low: text, close: text, volume: text, start: text, end: text })).parse(raw_mark);
  const spot_rows = z.array(z.tuple([timestamp, text, text, text, text, text, timestamp], z.unknown())).parse(raw_spot);
  assert.deepEqual(mark.candles, mark_rows.map(({ start, end, ...values }) => ({ ...values, open_time_ms: utc(start), close_time_ms: utc(end) })));
  assert.deepEqual(spot.candles, spot_rows.map(([open_time_ms, open, high, low, close, volume, inclusive_end]) =>
    ({ open_time_ms, close_time_ms: inclusive_end + 1, open, high, low, close, volume })));
  const lowest = (candles: typeof mark.candles) => candles.reduce((best, bar) => new Decimal(bar.low).lt(best.low) ? bar : best);
  assert.partialDeepStrictEqual(lowest(mark.candles), { open_time_ms: start_time_ms + 1_200_000, low: "59917.3", close: "60870.5" });
  assert.partialDeepStrictEqual(lowest(spot.candles), { open_time_ms: start_time_ms + 900_000, low: "60000.00000000", close: "60081.74000000" });
  assert.equal(mark.candles.at(-1)?.close, "63358.3");
  assert.equal(spot.candles.at(-1)?.close, "63509.39000000");
  for (const receipt of [mark, spot]) {
    t.diagnostic(`${receipt.source}: 12 UTC closes matched independent raw HTTP and saved Agent receipts, retrieved ${new Date(receipt.retrieved_at_ms).toISOString()}`);
    t.diagnostic(`${receipt.url}`);
  }
});

test("Session Agent discovers public market tools and receives live Core observations", {
  skip: process.env.HRAFN_TEST_PUBLIC_MARKET !== "1",
}, async t => {
  const { app, llm, post } = await start_market_session_for_tests(t);
  const input_ref = await post("查公开永续合约跨币比较、Bybit BTCUSDT 永续与 Binance BTCUSDT 现货盘口、比特币链上统计，并标注相对北京时间 2026-02-06 09:00 的截止。");
  const first = await llm.next(0);
  first.send([tool("methods", "tool_search", {})]);
  let turn = await llm.next(1);
  const { matches } = discovered_methods.parse(results.parse(turn.body.messages.at(-1)?.content)[0]?.content);
  const missing = "UNLISTEDTESTUSDT";
  const calls = [
    [spot_tool, { symbol: "BTCUSDT" }], ["get_order_book", { symbol: "BTCUSDT" }],
    ["compare_perpetuals", { symbols: ["BTCUSDT", "ETHUSDT", "SOLUSDT", missing] }],
    ["get_bitcoin_blocks", {}], ["get_order_book", { symbol: missing }],
  ] as const;
  using db = new DatabaseSync(app.db, { readOnly: true, timeout: 1000 });
  const observations = [];
  for (const [i, [name, args]] of calls.entries()) {
    const method = matches.find(entry => entry.name === name);
    assert.ok(method, name);
    turn.send([tool(`read${i}`, method.name, { ...args, known_at_ms })]);
    await wait_for_for_tests(() => llm.requests.length > i + 2, 12_000).catch(cause => {
      const status = db.prepare("SELECT status,error_json FROM agent_runs WHERE id=(SELECT run_id FROM inbox_events WHERE id=?)").get(input_ref);
      throw new Error(`No model request after ${name}: ${JSON.stringify(status)}`, { cause });
    });
    turn = await llm.next(i + 2);
    const [receipt] = results.parse(turn.body.messages.at(-1)?.content);
    assert.equal(receipt?.tool_use_id, `read${i}`);
    const value = public_market_result.parse(receipt.content);
    assert.equal(value.research_tool, name);
    observations.push(value);
  }
  turn.send([{ type: "text", text: "公开数据已查询，缺口按来源标注。" }], "end_turn");
  const [spot, perpetual, comparison, chain, gap] = observations;
  assert.ok(spot && "source" in spot && spot.research_tool === spot_tool, JSON.stringify(spot));
  assert.ok(perpetual && "source" in perpetual && perpetual.research_tool === "get_order_book", JSON.stringify(perpetual));
  assert.equal(spot.source, "binance_spot");
  assert.equal(spot.url, `${binance_depth}?symbol=BTCUSDT&limit=5`);
  assert.equal(spot.generated_at_ms, null);
  assert.equal(spot.source_after_cutoff, null);
  assert.ok(spot.last_update_id > 0);
  assert.equal(perpetual.source, "bybit_linear");
  assert.equal(perpetual.url, "https://api.bybit.com/v5/market/orderbook?category=linear&symbol=BTCUSDT&limit=5");
  assert.ok(perpetual.generated_at_ms > known_at_ms && perpetual.source_after_cutoff);
  for (const book of [spot, perpetual]) {
    const { bids, asks, symbol, source, retrieved_at_ms, generated_at_ms } = book;
    assert.equal(symbol, "BTCUSDT");
    assert.equal(book.known_at_ms, known_at_ms);
    assert.ok(book.observed_after_cutoff && retrieved_at_ms > known_at_ms);
    assert.equal(bids.length, 5);
    assert.equal(asks.length, 5);
    assert.ok(bids.slice(1).every(([price], i) => new Decimal(price).lt(bids[i]![0])));
    assert.ok(asks.slice(1).every(([price], i) => new Decimal(price).gt(asks[i]![0])));
    const spread = new Decimal(asks[0]![0]).minus(bids[0]![0]);
    assert.ok(spread.gte(0));
    if (book.research_tool === spot_tool) assert.equal(book.spread_quote, spread.toFixed());
    t.diagnostic(`${source} ${symbol} best bid ${bids[0]!.join(" × ")} ask ${asks[0]!.join(" × ")} spread ${spread.toFixed()} USDT`);
    t.diagnostic(`${source} snapshot ${generated_at_ms} retrieved ${retrieved_at_ms} cutoff ${book.known_at_ms}`);
  }
  t.diagnostic(`Binance update ID ${spot.last_update_id}, Bybit matching engine ${perpetual.matching_engine_at_ms}`);
  assert.ok(comparison && "ranked_by_24h_change_desc" in comparison && comparison.observed_after_cutoff, JSON.stringify(comparison));
  assert.deepEqual(comparison.missing_symbols, [missing]);
  assert.equal(comparison.ranked_by_24h_change_desc.length, 3);
  assert.ok(comparison.ranked_by_24h_change_desc.every(row => row.funding_rate && row.open_interest_base && row.price_change_24h_fraction));
  assert.ok(chain && "blocks" in chain && chain.blocks.length && chain.observed_after_cutoff, JSON.stringify(chain));
  assert.ok(gap && "error" in gap && gap.error === "symbol_unavailable", JSON.stringify(gap));
  const stored = db.prepare("SELECT result_json FROM tool_calls WHERE input_id=? AND tool_name IN (?,?) ORDER BY rowid")
    .all(input_ref, spot_tool, "get_order_book");
  assert.deepEqual(stored.map(row => JSON.parse(String(row.result_json))), [spot, perpetual, gap]);
});

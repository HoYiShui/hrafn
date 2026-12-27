import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { Decimal } from "decimal.js";
import { z } from "zod";
import { public_market_result } from "../../src/contracts/public-market.js";
import { create_core_fixture_for_tests, reserve_port_for_tests, run_entry_for_tests, wait_for_for_tests } from "./core-fixture.js";
import { start_model_for_tests, tool } from "./watch-model-fixture.js";

const known_at_ms = Date.UTC(2026, 1, 6, 1);
const spot_tool = "get_spot_order_book";
const binance_depth = "https://data-api.binance.vision/api/v3/depth";
const results = z.array(z.object({ tool_use_id: z.string(), content: z.string().transform(text => JSON.parse(text)) }));
const discovered_methods = z.object({ matches: z.array(z.object({ name: z.string(), input_schema: z.object({}), when_to_use: z.string().min(1) })) });

async function start_market_session_for_tests(t: TestContext, core_env: NodeJS.ProcessEnv = {}) {
  const app = await create_core_fixture_for_tests(t);
  const llm = await start_model_for_tests(t);
  const runtime = { TOOL_RUNTIME_PORT: String(await reserve_port_for_tests()), TOOL_RUNTIME_TOKEN: randomUUID() };
  await app.start({ ...runtime, ...core_env }, core_env.NODE_OPTIONS ? "src/bootstrap/role-process.ts" : undefined);
  const created = await app.api("/v1/sessions", { method: "POST", id: randomUUID(), body: { name: "Public market" } });
  const { session_ref } = z.object({ session_ref: z.uuid() }).parse(await created.json());
  const agent = run_entry_for_tests("src/bootstrap/main.ts", ["--roles=agent"], { ...runtime, ...llm.env, HRAFN_DB_PATH: app.db });
  t.after(async () => { agent.child.kill("SIGTERM"); await agent.finished; });
  return { app, llm, session_ref, async post(text: string) {
    const response = await app.api(`/v1/messages?scope=session:${session_ref}`, { method: "POST", id: randomUUID(), body: { text } });
    assert.equal(response.status, 201);
    return z.object({ event_ref: z.uuid() }).parse(await response.json()).event_ref;
  } };
}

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
  first.send([tool("find", "tool_search", { query: "Binance 现货" })]);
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

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { z } from "zod";
import { public_market_result } from "../../src/contracts/public-market.js";
import { create_core_fixture_for_tests, reserve_port_for_tests, run_entry_for_tests, wait_for_for_tests } from "./core-fixture.js";
import { start_model_for_tests, tool } from "./watch-model-fixture.js";

test("Session Agent discovers public market tools and receives live Core observations", {
  skip: process.env.HRAFN_TEST_PUBLIC_MARKET !== "1",
}, async t => {
  const app = await create_core_fixture_for_tests(t);
  const llm = await start_model_for_tests(t);
  const runtime = { TOOL_RUNTIME_PORT: String(await reserve_port_for_tests()), TOOL_RUNTIME_TOKEN: randomUUID() };
  await app.start(runtime);
  const created = await app.api("/v1/sessions", { method: "POST", id: randomUUID(), body: { name: "Public market" } });
  const { session_ref } = z.object({ session_ref: z.uuid() }).parse(await created.json());
  const agent = run_entry_for_tests("src/bootstrap/main.ts", ["--roles=agent"], { ...runtime, ...llm.env, HRAFN_DB_PATH: app.db });
  t.after(async () => { agent.child.kill("SIGTERM"); await agent.finished; });
  const posted = await app.api(`/v1/messages?scope=session:${session_ref}`, { method: "POST", id: randomUUID(),
    body: { text: "查公开永续合约跨币比较、盘口深度和比特币链上统计。" } });
  assert.equal(posted.status, 201);
  const first = await llm.next(0);
  first.send([tool("methods", "tool_search", {})]);
  let turn = await llm.next(1);
  const results = z.array(z.object({ content: z.string().transform(text => JSON.parse(text)) }));
  const methods = results.parse(turn.body.messages.at(-1)?.content)[0]!.content.matches;
  const missing = "UNLISTEDTESTUSDT";
  const calls = [
    ["compare_perpetuals", { symbols: ["BTCUSDT", "ETHUSDT", "SOLUSDT", missing] }],
    ["get_order_book", { symbol: "BTCUSDT" }], ["get_bitcoin_blocks", {}], ["get_order_book", { symbol: missing }],
  ] as const;
  const observations = [];
  for (const [i, [name, args]] of calls.entries()) {
    const method = methods.find((entry: { name: string }) => entry.name === name);
    assert.ok(method?.input_schema && method.when_to_use);
    turn.send([tool(`read${i}`, method.name, { ...args, known_at_ms: Date.UTC(2020, 0, 1) })]);
    await wait_for_for_tests(() => llm.requests.length > i + 2, 12000);
    turn = await llm.next(i + 2);
    const value = public_market_result.parse(results.parse(turn.body.messages.at(-1)?.content)[0]!.content);
    t.diagnostic(JSON.stringify(value));
    observations.push(value);
  }
  turn.send([{ type: "text", text: "公开数据已查询，缺口按来源标注。" }], "end_turn");
  const [comparison, depth, chain, gap] = observations;
  for (const result of observations.slice(0, 3)) assert.ok("observed_after_cutoff" in result && result.observed_after_cutoff);
  assert.ok(comparison && "ranked_by_24h_change_desc" in comparison);
  assert.deepEqual(comparison.missing_symbols, [missing]);
  assert.equal(comparison.ranked_by_24h_change_desc.length, 3);
  assert.ok(comparison.ranked_by_24h_change_desc.every(row => row.funding_rate && row.open_interest_base && row.price_change_24h_fraction));
  assert.ok(depth && "bids" in depth && depth.symbol === "BTCUSDT" && depth.bids.length && depth.asks.length);
  assert.ok(chain && "blocks" in chain && chain.blocks.length);
  assert.ok(gap && "error" in gap && gap.error === "symbol_unavailable");
});

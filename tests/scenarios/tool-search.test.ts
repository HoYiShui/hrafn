import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { z } from "zod";
import { build_session_model_tools, build_tool_search_display } from "../../src/agent/prompt/session-tools.js";
import { get_session_tool_args_json, session_receipt } from "../../src/contracts/conversation.js";
import { search_research_tools } from "../../src/contracts/tool-search.js";
import { create_core_fixture_for_tests, reserve_port_for_tests, run_entry_for_tests, wait_for_for_tests } from "./core-fixture.js";
import { start_model_for_tests, tool } from "./watch-model-fixture.js";

test("Session Agent discovers schemas, calls the selected study reader and receives its result through Core", async t => {
  const app = await create_core_fixture_for_tests(t);
  const llm = await start_model_for_tests(t);
  const runtime = { TOOL_RUNTIME_PORT: String(await reserve_port_for_tests()), TOOL_RUNTIME_TOKEN: randomUUID() };
  await app.start(runtime);
  const created = await app.api("/v1/sessions", { method: "POST", id: randomUUID(), body: { name: "Discovery" } });
  assert.equal(created.status, 200);
  const { session_ref } = z.object({ session_ref: z.uuid() }).parse(await created.json());
  const agent = run_entry_for_tests("src/bootstrap/main.ts", ["--roles=agent"], { ...runtime, ...llm.env, HRAFN_DB_PATH: app.db });
  t.after(async () => { agent.child.kill("SIGTERM"); await agent.finished; });
  const posted = await app.api(`/v1/messages?scope=session:${session_ref}`, { method: "POST", id: randomUUID(),
    body: { text: "先找能查历史研究进度的方法和参数，再查本会话最近的结果。" } });
  assert.equal(posted.status, 201);
  const { event_ref } = z.object({ event_ref: z.uuid() }).parse(await posted.json());
  using db = new DatabaseSync(app.db, { readOnly: true, timeout: 1000 });
  const first = await llm.next(0);
  assert.match(first.body.system, /tool_search/);
  const names = first.body.tools.map(tool => tool.name);
  assert.ok(names.includes("tool_search") && names.includes("read_market_studies") && names.includes("get_candles"));
  assert.ok(!names.includes("start_market_study"));
  const { context } = JSON.parse(z.string().parse(first.body.messages[0]?.content));
  assert.ok(context.research_tools.includes("read_market_studies"));
  assert.ok(!context.research_tools.includes("create_proposal"));
  first.send([tool("find", "tool_search", { query: "进度" }), tool("missing", "tool_search", { query: "start_market_study" })]);

  const next = await llm.next(1);
  const results = z.array(z.strictObject({ type: z.literal("tool_result"), tool_use_id: z.string(), content: z.string() }));
  const hits = results.parse(next.body.messages.at(-1)?.content);
  assert.deepEqual(hits.map(hit => hit.tool_use_id), ["find", "missing"]);
  assert.deepEqual(JSON.parse(hits[1]!.content), { matches: [] });
  const { matches } = JSON.parse(hits[0]!.content);
  assert.equal(matches.length, 1);
  const [method] = matches;
  assert.equal(method.name, "read_market_studies");
  assert.match(method.when_to_use, /completed samples/);
  const original = JSON.parse(String(db.prepare("SELECT request_json FROM model_calls ORDER BY rowid LIMIT 1").get()?.request_json));
  assert.deepEqual(method.input_schema, original.tools.find((item: { name: string }) => item.name === method.name).input_schema);
  assert.equal(method.input_schema.properties.task_ref.format, "uuid");
  next.send([tool("read", method.name, {})]);
  const last = await llm.next(2);
  assert.deepEqual(last.body.messages.slice(1, 3), next.body.messages.slice(1, 3));
  const [read] = results.parse(last.body.messages.at(-1)?.content);
  assert.equal(read?.tool_use_id, "read");
  assert.deepEqual(JSON.parse(read.content), { studies: [] });
  last.send([{ type: "text", text: "本会话暂无研究结果。" }], "end_turn");
  await wait_for_for_tests(() => db.prepare("SELECT semantic_status FROM inbox_events WHERE id=?").get(event_ref)?.semantic_status === "processed");
  const calls = db.prepare("SELECT tool_name,status,idempotency_key FROM tool_calls WHERE input_id=? ORDER BY rowid").all(event_ref);
  assert.deepEqual(calls.map(call => call.tool_name), ["tool_search", "tool_search", "read_market_studies", "record_input_processing"]);
  assert.ok(calls.every(call => call.status === "succeeded"));
  assert.ok(calls.slice(0, 3).every(call => call.idempotency_key === null));

  const follow_up = await app.api(`/v1/messages?scope=session:${session_ref}`, { method: "POST", id: randomUUID(),
    body: { text: "直接再查一次研究结果。" } });
  assert.equal(follow_up.status, 201);
  const direct_ref = z.object({ event_ref: z.uuid() }).parse(await follow_up.json()).event_ref;
  const direct = await llm.next(3);
  direct.send([tool("direct", "read_market_studies", {})]);
  const answer = await llm.next(4);
  assert.deepEqual(results.parse(answer.body.messages.at(-1)?.content), [
    { type: "tool_result", tool_use_id: "direct", content: JSON.stringify({ studies: [] }) },
  ]);
  answer.send([{ type: "text", text: "仍无研究结果。" }], "end_turn");
  await wait_for_for_tests(() => db.prepare("SELECT semantic_status FROM inbox_events WHERE id=?").get(direct_ref)?.semantic_status === "processed");
  assert.deepEqual(db.prepare("SELECT tool_name FROM tool_calls WHERE input_id=? ORDER BY rowid").all(direct_ref).map(row => row.tool_name),
    ["read_market_studies", "record_input_processing"]);
});

test("search respects the bound catalog and recovery drops methods no longer offered", () => {
  const tools = build_session_model_tools("discussion", false, undefined, true);
  const request = JSON.stringify({ tools });
  const saved = search_research_tools(request, { query: "相似形态" });
  assert.deepEqual(saved, { matches: ["start_market_study"] });
  const receipt = session_receipt.parse({ schema_version: 1, kind: "session_tool", tool_name: "tool_search",
    tool_call_ref: randomUUID(), input_ref: randomUUID(), outcome: { kind: "accepted", value: saved } });
  assert.equal(receipt.outcome.kind, "accepted");
  const restored = JSON.parse(JSON.stringify(receipt.outcome.value));
  assert.deepEqual(build_tool_search_display(restored, build_session_model_tools("answer", false)), { matches: [] });
  const method = build_tool_search_display(restored, tools).matches[0]!;
  assert.match(method.description, /24 hours and 7 days/);
  assert.match(method.description, /last selected bar close/);
  assert.deepEqual(method.input_schema.required,
    ["annotation_index", "instruments", "lookback_days", "include_volume"]);
  const telegram = JSON.stringify({ tools: build_session_model_tools("telegram", false) });
  assert.deepEqual(search_research_tools(telegram, { query: "历史研究" }), { matches: [] });
  assert.deepEqual(search_research_tools(request, { query: "create_proposal" }), { matches: [] });
  for (const mode of ["attribute", "http_watch", "telegram_watch", "fixed_watch"] as const) {
    assert.equal(search_research_tools(JSON.stringify({ tools: build_session_model_tools(mode, true) }), {}), null);
  }
  assert.throws(() => get_session_tool_args_json("tool_search", { query: " " }));
  assert.throws(() => get_session_tool_args_json("tool_search", { tools }));
  assert.deepEqual(search_research_tools(request, { query: "lookback_days 量价" }), saved);
  assert.deepEqual(search_research_tools(request, { query: "task_ref" }), { matches: ["read_market_studies", "read_study_analysis"] });
  assert.deepEqual(search_research_tools(request, { query: "Python 统计" }), { matches: ["read_study_analysis"] });
  assert.deepEqual(search_research_tools(telegram, { query: "Python 统计" }), { matches: [] });
  const all = search_research_tools(request, {});
  assert.ok(all?.matches.includes("get_chart_context") && all.matches.includes("read_market_studies"));
  const ema = build_tool_search_display(search_research_tools(request, { query: "ema20" }), tools);
  assert.equal(ema.matches[0]?.name, "get_candles");
  assert.match(ema.matches[0]!.when_to_use, /limit 21/);
});

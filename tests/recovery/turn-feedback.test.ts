import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { z } from "zod";
import { create_core_fixture_for_tests, reserve_port_for_tests, start_agent_for_tests, wait_for_for_tests } from "../scenarios/core-fixture.js";
import { start_http_fixture_for_tests } from "../scenarios/http-fixture.js";
import { tool } from "../scenarios/watch-model-fixture.js";

type Output = { content: object[]; stop_reason: string };
const answer = (text: string) => ({ content: [{ type: "text", text }], stop_reason: "end_turn" });
const calls = (...content: object[]) => ({ content, stop_reason: "tool_use" });
const promise = answer("我先查一下。");
const read = tool("read", "build_session_context", {});
const finished = answer("已核对当前话题。");

async function run_turn_for_tests(t: TestContext, script: Output[], failure = false) {
  const app = await create_core_fixture_for_tests(t);
  const runtime = { TOOL_RUNTIME_PORT: String(await reserve_port_for_tests()), TOOL_RUNTIME_TOKEN: randomUUID() };
  const core = app.launch(runtime);
  await wait_for_for_tests(() => core.stdout.includes('"kind":"core_ready"') || core.child.exitCode !== null, 30_000);
  assert.ok(core.stdout.includes('"kind":"core_ready"'));
  const session = await app.api("/v1/sessions", { method: "POST", id: randomUUID(), body: { name: "Feedback" } });
  const { session_ref } = z.object({ session_ref: z.uuid() }).parse(await session.json());
  const scope = `?scope=session:${session_ref}`;
  const id = randomUUID();
  const input = await app.api(`/v1/messages${scope}`, { method: "POST", id, body: { text: "核对当前话题" } });
  assert.equal(input.status, 201);
  const { event_ref } = z.object({ event_ref: z.uuid() }).parse(await input.json());
  const db = new DatabaseSync(app.db, { readOnly: true, timeout: 1000 });
  t.after(() => db.close());
  const requests: { role: string; content: unknown }[][] = [];
  const model = "synthetic-turn-feedback";
  const port = await start_http_fixture_for_tests(t, (body, req, res) => {
    assert.equal(req.url, "/v1/messages");
    const output = script[requests.length] ?? finished;
    requests.push(JSON.parse(body).messages);
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ model, type: "message", role: "assistant", id: randomUUID(), ...output,
      usage: { input_tokens: 10, output_tokens: 8 } }));
  });
  await start_agent_for_tests(t, { ...runtime, HRAFN_DB_PATH: app.db, TEST_MODEL_KEY: randomUUID(), TEST_MODEL: model,
    TEST_MODEL_URL: `http://127.0.0.1:${port}`, TEST_MODEL_TIMEOUT: "12000" }, 30_000);
  const terminal = db.prepare(`SELECT r.id,r.status,r.error_json->>'$.kind' reason FROM agent_runs r
    JOIN inbox_events e ON e.run_id=r.id WHERE e.id=? AND r.status IN ('succeeded','failed','cancelled')`);
  await wait_for_for_tests(() => !!terminal.get(event_ref), 30_000);
  const run = terminal.get(event_ref)!;
  const feedback = db.prepare(`SELECT state_json->>'$.reason' reason FROM checkpoints WHERE run_id=?
    AND state_json->>'$.kind'='auto_continue' ORDER BY sequence`).all(run.id!).map(row => row.reason);
  const tools = db.prepare(`SELECT t.tool_name,t.status,t.args_json,t.error_json,m.response_json FROM tool_calls t
    LEFT JOIN model_calls m ON m.id=t.model_call_id WHERE t.input_id=? ORDER BY t.rowid`).all(event_ref);
  t.diagnostic(JSON.stringify({ requests: requests.length, feedback, tools: tools.map(row => [row.tool_name, row.status]), status: run.status }));
  assert.equal(requests.length, script.length);
  assert.equal(run.status, failure ? "failed" : "succeeded");
  if (failure) assert.equal(run.reason, "model_failure");
  else assert.partialDeepStrictEqual(await (await app.api(`/v1/results/${id}${scope}`)).json(),
    { state: "reply", text: z.object({ text: z.string() }).parse(script.at(-1)?.content[0]).text });
  return { requests, feedback, tools };
}

test("four promise reminders per streak, reset by a real tool result", async t => {
  const streak = Array<Output>(4).fill(promise);
  const { requests, feedback, tools } = await run_turn_for_tests(t, [...streak, calls(read), ...streak, promise]);
  assert.deepEqual(feedback, Array(8).fill("promise"));
  assert.equal(tools.filter(row => row.tool_name === read.name && row.status === "succeeded").length, 1);
  for (const index of [1, 2, 3, 4, 6, 7, 8, 9]) {
    assert.deepEqual(requests[index]?.at(-2), { role: "assistant", content: promise.content });
    assert.match(z.string().parse(requests[index]?.at(-1)?.content), /action|promise/i);
  }
  assert.partialDeepStrictEqual(requests[5]?.at(-1), { role: "user", content: [{ type: "tool_result", tool_use_id: read.id }] });
});

for (const text of ["先核对回踩时的成交量与止损距离。", "我先查了记录，结果是没有变化。", "我来查一下吗？", "I'll check if you want me to."]) {
  test(`deliver non-promises without a reminder: ${text}`, async t => {
    const { feedback } = await run_turn_for_tests(t, [answer(text)]);
    assert.deepEqual(feedback, []);
  });
}

test("a cut batch of complete calls has no results and replays only as feedback", async t => {
  const cut = { content: [read, { ...read, id: "second" }], stop_reason: "max_tokens" };
  const { requests, feedback, tools } = await run_turn_for_tests(t, [cut, calls(read), finished]);
  assert.deepEqual(feedback, ["missing_results"]);
  assert.deepEqual(requests[1]?.at(-2), { role: "assistant", content: cut.content.map(block => ({ type: "text", text: JSON.stringify(block) })) });
  assert.match(z.string().parse(requests[1]?.at(-1)?.content), /missing.*never resubmit/i);
  assert.deepEqual(tools.map(row => row.tool_name), [read.name, "record_input_processing"]);
  assert.partialDeepStrictEqual(requests[2]?.at(-1), { role: "user", content: [{ type: "tool_result", tool_use_id: read.id }] });
});

test("two truncated tool input continuations, no dispatch even for complete siblings", async t => {
  const cut = { content: [read, { ...read, id: "cut", input: '{"source":' }], stop_reason: "max_tokens" };
  const { requests, feedback, tools } = await run_turn_for_tests(t, [cut, cut, cut], true);
  assert.deepEqual(feedback, ["truncated_tool_input", "truncated_tool_input"]);
  assert.equal(tools.length, 0);
  for (const messages of requests.slice(1)) {
    assert.deepEqual(messages.at(-2), { role: "assistant", content: cut.content.map(block => ({ type: "text", text: JSON.stringify(block) })) });
    assert.match(z.string().parse(messages.at(-1)?.content), /truncated.*No tools ran/i);
  }
});

test("invalid batch stays inert, repaired input replays as an object and tool errors allow correction", async t => {
  const args = { source: { record_ref: randomUUID(), revision: 1 } };
  const missing = { ...read, id: "missing", input: args };
  const invalid = { ...read, id: "bad", input: "{" };
  const repaired = { ...missing, input: JSON.stringify(args).slice(0, -1) + ",}" };
  const { requests, tools } = await run_turn_for_tests(t, [calls(read, invalid), calls(repaired), calls(read), finished]);
  assert.match(z.string().parse(requests[1]?.at(-1)?.content), /bad.*No tools ran/i);
  const reads = tools.filter(row => row.tool_name === read.name);
  assert.deepEqual(reads.map(row => row.status), ["failed", "succeeded"]);
  const failed = reads[0]!;
  assert.deepEqual(JSON.parse(String(failed.args_json)), args);
  assert.deepEqual(JSON.parse(String(failed.response_json)).content, [missing]);
  assert.deepEqual(requests[2]?.slice(-2), [
    { role: "assistant", content: [missing] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: missing.id, content: failed.error_json, is_error: true }] },
  ]);
  assert.partialDeepStrictEqual(requests[3]?.at(-1), { role: "user", content: [{ type: "tool_result", tool_use_id: read.id }] });
});

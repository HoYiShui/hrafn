import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { z } from "zod";
import { create_core_fixture_for_tests, reserve_port_for_tests, start_agent_for_tests, wait_for_for_tests } from "../scenarios/core-fixture.js";
import { start_http_fixture_for_tests } from "../scenarios/http-fixture.js";

test("four Retry-After waits admit a fifth Session and never replay stopped or steered inputs", async t => {
  const app = await create_core_fixture_for_tests(t);
  const runtime = { TOOL_RUNTIME_PORT: String(await reserve_port_for_tests()), TOOL_RUNTIME_TOKEN: randomUUID() };
  const core = app.launch(runtime);
  await wait_for_for_tests(() => core.stdout.includes('"kind":"core_ready"') || core.child.exitCode !== null, 30_000);
  assert.ok(core.stdout.includes('"kind":"core_ready"'));
  const db = new DatabaseSync(app.db, { readOnly: true, timeout: 1000 });
  t.after(() => db.close());
  async function send_for_tests(text: string, target?: { session: string; event_ref: string }) {
    const session = target?.session ?? z.object({ session_ref: z.uuid() }).parse(await (await app.api("/v1/sessions",
      { method: "POST", id: randomUUID(), body: { name: text } })).json()).session_ref;
    const scope = `?scope=session:${session}`;
    const request_id = randomUUID();
    const response = await app.api(`/v1/messages${scope}`, { method: "POST", id: request_id,
      body: { text, steer_event_ref: target?.event_ref } });
    assert.equal(response.status, 201);
    const { event_ref } = z.object({ event_ref: z.uuid() }).parse(await response.json());
    return { session, request_id, event_ref, result: async () => (await app.api(`/v1/results/${request_id}${scope}`)).json() };
  }

  const waiting = ["wait-stop", "wait-steer", "wait-first", "wait-second"];
  const inputs = await Promise.all(waiting.map(text => send_for_tests(text)));
  const calls: string[] = [];
  const model = "synthetic-turn-wait";
  const port = await start_http_fixture_for_tests(t, (body, _req, res) => {
    // Steering can retain the original input in the conversation history.
    const messages = JSON.stringify(JSON.parse(body).messages);
    const text = ["new-direction", "fifth-input", ...waiting].find(marker => messages.includes(marker));
    assert.ok(text);
    const first = !calls.includes(text);
    calls.push(text);
    if (first && waiting.includes(text)) {
      res.writeHead(429, { "retry-after": "5" }).end();
      return;
    }
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
      model, type: "message", role: "assistant", id: randomUUID(), stop_reason: "end_turn",
      content: [{ type: "text", text: `Done ${text}.` }], usage: { input_tokens: 10, output_tokens: 8 } }));
  });
  await start_agent_for_tests(t, { ...runtime, HRAFN_DB_PATH: app.db, TEST_MODEL_KEY: randomUUID(), TEST_MODEL: model,
    TEST_MODEL_URL: `http://127.0.0.1:${port}`, TEST_MODEL_TIMEOUT: "12000" }, 30_000);
  const retries = db.prepare(`SELECT state_json->>'$.retry_at_ms' deadline FROM checkpoints
    WHERE state_json->>'$.kind'='model_retry'`);
  await wait_for_for_tests(() => retries.all().length === 4, 15_000);
  const deadlines = retries.all().map(row => Number(row.deadline));
  const earliest = Math.min(...deadlines);
  assert.ok(Date.now() < earliest);
  assert.deepEqual([...calls].sort(), [...waiting].sort());
  const completed = db.prepare(`SELECT 1 FROM inbox_events WHERE id=? AND semantic_status='processed'`);
  const fifth = await send_for_tests("fifth-input");
  await wait_for_for_tests(() => !!completed.get(fifth.event_ref) || calls.length > 5, 10_000);
  assert.partialDeepStrictEqual(await fifth.result(), { state: "reply", text: "Done fifth-input." });
  t.diagnostic(JSON.stringify({ calls, remaining_ms: earliest - Date.now() }));
  assert.deepEqual(calls.slice(4), ["fifth-input"]);

  const { session, request_id, event_ref } = inputs[0]!;
  const stop = await app.api(`/v1/sessions/${session}/messages/stop`, { method: "POST", body: { request_id, event_ref } });
  assert.partialDeepStrictEqual(await stop.json(), { state: "stopped" });
  const next = await send_for_tests("new-direction", inputs[1]!);
  assert.ok(Date.now() < earliest);
  await wait_for_for_tests(() => Date.now() >= Math.max(...deadlines) && [next, ...inputs.slice(2)]
    .every(input => completed.get(input.event_ref)), 15_000);
  t.diagnostic(JSON.stringify({ calls }));
  assert.deepEqual(calls.slice(5).sort(), ["new-direction", "wait-first", "wait-second"]);
  assert.partialDeepStrictEqual(await inputs[0]!.result(), { state: "stopped" });
  assert.partialDeepStrictEqual(await inputs[1]!.result(), { state: "no_reply" });
  assert.partialDeepStrictEqual(await next.result(), { state: "reply", text: "Done new-direction." });
});

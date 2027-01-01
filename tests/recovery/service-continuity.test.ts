import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { z } from "zod";
import { create_core_fixture_for_tests, reserve_port_for_tests, run_entry_for_tests, wait_for_for_tests } from "../scenarios/core-fixture.js";
import { start_http_fixture_for_tests } from "../scenarios/http-fixture.js";
import { chat_id, create_telegram_fixture_for_tests, telegram_message_for_tests, user_id } from "../scenarios/telegram-fixture.js";

const health = z.object({ core: z.literal("ready"), telegram: z.object({ connected: z.literal(true), last_poll_at: z.int() }) });
const result = z.object({ state: z.string(), event_ref: z.uuid(), notice: z.string().optional(), text: z.string().optional() });
const model_name = "synthetic-continuity";
const answer = "模型已恢复，已收到新的问题。";

// Six exhausted request batches have five mandatory Turn delays before the pause.
const backoff_ms = (1 + 2 + 4 + 8 + 16) * 1000;
const outage_requests = 6 * 3;
test("the loopback model pauses once, health stays fresh across client reconnect, and recovery replies once", { timeout: backoff_ms + 20_000 }, async t => {
  const requests: string[] = [];
  let offline = true;
  const model_port = await start_http_fixture_for_tests(t, (body, req, res) => {
    requests.push(body);
    if (req.method !== "POST" || req.url !== "/v1/messages") return void res.writeHead(404).end();
    res.setHeader("content-type", "application/json");
    if (offline) {
      res.writeHead(503).end(JSON.stringify({ type: "error", error: { type: "overloaded_error", message: "synthetic outage" } }));
      return;
    }
    res.end(JSON.stringify({ id: "synthetic-reply", type: "message", role: "assistant", model: model_name,
      usage: { input_tokens: 3, output_tokens: 5 }, stop_reason: "end_turn", content: [{ type: "text", text: answer }] }));
  });

  const tg = await create_telegram_fixture_for_tests(t);
  const f = await create_core_fixture_for_tests(t);
  const tools = { TOOL_RUNTIME_PORT: String(await reserve_port_for_tests()), TOOL_RUNTIME_TOKEN: randomUUID() };
  await f.start({ ...tg.env_for_database(f.db), ...tools });
  const agent = run_entry_for_tests("src/bootstrap/main.ts", ["--roles=agent"], {
    ...tools, HRAFN_DB_PATH: f.db, TEST_MODEL: model_name, TEST_MODEL_TIMEOUT: "2000",
    TEST_MODEL_URL: `http://127.0.0.1:${model_port}`, TEST_MODEL_KEY: randomUUID(),
  });
  t.after(async () => {
    if (agent.child.exitCode !== null || agent.child.signalCode !== null) return;
    agent.child.kill("SIGTERM");
    const kill = setTimeout(() => agent.child.kill("SIGKILL"), 4000);
    try { await agent.finished; } finally { clearTimeout(kill); }
  });
  await wait_for_for_tests(() => agent.stdout.includes('"kind":"agent_ready"'), 7000);
  await wait_for_for_tests(() => tg.calls.filter(call => call.method === "getUpdates").length >= 2);

  async function read_health_for_tests() {
    const client = await f.cli(["health"]);
    assert.equal(client.status, 0, client.stderr);
    return health.parse(JSON.parse(client.stdout));
  }
  async function read_result_for_tests(update: number) {
    const response = await f.api(`/v1/results/${chat_id}:${update}?telegram_user_id=${user_id}`);
    assert.equal(response.status, 200);
    return result.parse(await response.json());
  }

  const before = await read_health_for_tests();
  const disconnected_at = Date.now();
  tg.updates.push(telegram_message_for_tests(1, "检查合成观察"));
  using db = new DatabaseSync(f.db, { readOnly: true, timeout: 1000 });
  const input = db.prepare(`SELECT e.id, e.semantic_status, r.id run_ref, r.status FROM inbox_events e
    JOIN agent_runs r ON r.id=e.run_id WHERE e.source_event_id=? AND e.source LIKE 'telegram:%'`);
  await wait_for_for_tests(() => input.get("1")?.status === "failed", backoff_ms + 5000);
  assert.ok(Date.now() - disconnected_at >= backoff_ms);
  assert.equal(input.get("1")?.semantic_status, "pending");
  assert.equal(requests.length, outage_requests);
  assert.equal(new Set(requests).size, 1);
  assert.equal(JSON.parse(requests[0]!).stream, false);
  const failures = db.prepare(`SELECT r.error_json->>'$.kind' run_error, m.status, m.error_json->>'$.kind' call_error
    FROM agent_runs r JOIN agent_steps s ON s.run_id=r.id JOIN model_calls m ON m.step_id=s.id
    WHERE r.id=?`).all(z.uuid().parse(input.get("1")?.run_ref)).map(row => ({ ...row }));
  assert.deepEqual(failures, [{ run_error: "model_unavailable", status: "failed", call_error: "unavailable" }]);
  t.diagnostic(JSON.stringify({ fixture_http_status: 503, model_requests: requests.length, ...failures[0] }));

  const reconnected = await read_health_for_tests();
  assert.ok(reconnected.telegram.last_poll_at > before.telegram.last_poll_at);
  assert.ok(reconnected.telegram.last_poll_at >= disconnected_at && reconnected.telegram.last_poll_at <= Date.now());
  const paused = await read_result_for_tests(1);
  assert.equal(paused.state, "failed");
  assert.equal(paused.event_ref, input.get("1")?.id);
  assert.match(paused.notice ?? "", /模型分析已暂停.*重新发送问题/u);
  assert.doesNotMatch(paused.notice ?? "", /未触发|无事件/u);
  assert.equal(paused.text, undefined);
  assert.equal((await f.api(`/v1/results/${chat_id}:1?telegram_user_id=43`)).status, 404);
  const sent = db.prepare("SELECT count(*) AS n FROM outbox_messages WHERE status='sent'");
  const sends = () => tg.calls.filter(call => call.method === "sendMessage").map(call => call.args.text);
  await wait_for_for_tests(() => sent.get()?.n === 1);
  assert.deepEqual(sends(), [paused.notice]);

  offline = false;
  tg.updates.push(telegram_message_for_tests(2, "重新检查合成观察"));
  await wait_for_for_tests(() => input.get("2")?.status === "succeeded" && sent.get()?.n === 2, 8000);
  assert.notEqual(input.get("2")?.run_ref, input.get("1")?.run_ref);
  assert.equal(requests.length, outage_requests + 1);
  assert.match(requests[outage_requests] ?? "", /重新检查合成观察/u);
  assert.deepEqual(await read_result_for_tests(1), paused);
  const recovered = await read_result_for_tests(2);
  assert.equal(recovered.state, "reply");
  assert.equal(recovered.text, answer);
  assert.deepEqual(sends(), [paused.notice, answer]);
  assert.equal(db.prepare("SELECT count(*) AS n FROM order_attempts").get()?.n, 0);
});

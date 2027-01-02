import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { linkSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { read_messages_stream } from "../../src/adapters/llm/messages-stream.js";
import { step_operations } from "../../src/agent/loop.js";
import { acquire_core_lock, is_core_instance_unlocked, start_core_instance } from "../../src/bootstrap/core-lock.js";
import { release_model_claims_from_stopped_cores } from "../../src/bootstrap/model-recovery.js";
import { is_model_session_context_current } from "../../src/context/conversation.js";
import { personal_context_current } from "../../src/context/personal.js";
import { chart_context_result, chart_drawing, chart_drawing_result } from "../../src/contracts/chart.js";
import { get_session_tool_args_json, session_receipt } from "../../src/contracts/conversation.js";
import { personal_study_summary, study_analysis_read_result } from "../../src/contracts/study.js";
import { read_session_study_analysis } from "../../src/research/analysis-recall.js";
import { can_access_analysis_input, study_operations } from "../../src/research/tasks.js";
import { run_claim } from "../../src/runtime/run_lifecycle.js";
import { SessionPreviews, session_preview_binding } from "../../src/runtime/session-preview.js";
import { run_transaction } from "../../src/store/db-connection.js";
import { open_database } from "../../src/store/db.js";
import { create_core_fixture_for_tests, reserve_port_for_tests, run_entry_for_tests, wait_for_for_tests } from "../scenarios/core-fixture.js";
import { chat_id, create_telegram_fixture_for_tests, telegram_message_for_tests, user_id } from "../scenarios/telegram-fixture.js";

const model = "synthetic-messages-sse";
const direct_role_entry = "src/bootstrap/role-process.ts";
const reply = z.object({ state: z.string(), event_ref: z.uuid(), text: z.string().optional(), chart_drawings: z.array(chart_drawing).optional(),
  progress: z.object({ stage: z.string(), tools: z.array(z.unknown()), can_stop: z.boolean().optional(), preview: z.strictObject({
    attempt: z.uuid(), revision: z.int().positive(), text: z.string(),
  }).optional() }) });
type Snapshot = z.infer<typeof reply>;

for (const stream of [true, false]) {
  test(`stopping a current HTTP input aborts the provider and preserves the next input (stream=${stream})`, { timeout: 30_000 }, async t => {
    const fixture = await setup(t, stream, "src/bootstrap/role-process.ts");
    const { app, db, create, next, requests, restart } = fixture;
    const input = await create("Stop generation", "stop-current");
    const send_stop = (session = input.session_ref, event_ref = input.event_ref, request_id = "stop-current", authorized = true) =>
      app.api(`/v1/sessions/${session}/messages/stop`, { method: "POST", body: { request_id, event_ref }, authorized });
    const finish = (response: ServerResponse, text: string) => {
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        id: randomUUID(), type: "message", role: "assistant", model, content: [{ type: "text", text }],
        stop_reason: "end_turn", usage: { input_tokens: 8, output_tokens: 4 },
      }));
    };
    const first = await next(0);
    const other = await create("Other Session", "other-current");
    const other_response = await next(1);
    assert.equal((await send_stop(other.session_ref)).status, 404);
    assert.equal((await send_stop(input.session_ref, other.event_ref)).status, 404);
    assert.equal((await send_stop(input.session_ref, input.event_ref, "stop-current", false)).status, 401);
    if (stream) {
      first.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        id: randomUUID(), type: "message", role: "assistant", model, stop_reason: "tool_use",
        content: [{ type: "tool_use", id: "list-before-stop", name: "list_watches", input: {} }],
        usage: { input_tokens: 8, output_tokens: 4 },
      }));
    }
    const next_id = "stop-next";
    const next_input = await app.api(`/v1/messages?scope=${input.scope}`, { method: "POST", id: next_id, body: { text: "下一条问题" } });
    assert.equal(next_input.status, 201);
    const { event_ref: next_event } = z.object({ event_ref: z.uuid() }).parse(await next_input.json());
    const held = stream ? await next(2) : first;
    if (stream) {
      const member = db.prepare("SELECT run_id FROM inbox_events WHERE id=?");
      assert.equal(member.get(next_event)?.run_id, member.get(input.event_ref)?.run_id);
      begin(held);
      held.write(start_text() + text_delta(0, "预览即将停止。"));
      await wait_for_snapshot(input.read, snapshot => snapshot.progress.preview?.text === "预览即将停止。");
    }
    const snapshot = await input.read();
    assert.equal(snapshot.progress.can_stop, true);
    const prior = db.prepare(`SELECT r.id run_ref,r.scope_id scope_ref,r.lease_owner,r.lease_expires_at lease_expires_at_ms,
      r.claim_generation,m.id model_call_ref FROM inbox_events e JOIN agent_runs r ON r.id=e.run_id
      JOIN agent_steps s ON s.run_id=r.id JOIN model_calls m ON m.step_id=s.id
      JOIN checkpoints c ON c.id=m.input_checkpoint_id AND e.id=c.state_json->>'$.active_input_ref'
      WHERE e.id=? AND m.status='running'`).get(input.event_ref)!;
    const { scope_ref, model_call_ref, ...lease } = prior;
    const late_reply = step_operations.record_model_reply.input.parse({
      claim: run_claim.parse({ ...lease, scope: { kind: "session", scope_ref, session_ref: input.session_ref } }),
      model_call_ref, reply: { response_json: "{}", tools: [] },
    });
    const close = once(held, "close");
    assert.equal(z.object({ state: z.string() }).parse(await (await send_stop(input.session_ref, next_event, next_id)).json()).state, "inactive");
    assert.equal(held.destroyed, false);
    const accepted = await send_stop();
    assert.equal(accepted.status, 200);
    assert.equal(z.object({ state: z.string() }).parse(await accepted.json()).state, "stopped");
    await Promise.race([close, delay(2000).then(() => assert.fail("Model provider did not observe a closed connection"))]);
    assert.equal(held.writableFinished, false);
    assert.equal(other_response.destroyed, false);
    // Simulate a late provider completion after the host closed its stream.
    held.end(stream ? block_stop(0) + stop() : "late provider reply");
    const writer = await open_database(app.db);
    try {
      // The upstream reply can also race Stop before the HTTP connection closes.
      await assert.rejects(writer.execute("record_model_reply", late_reply), /Invalid or expired Run claim/);
    } finally { await writer.close(); }
    const final = await input.read();
    assert.equal(final.state, "stopped");
    assert.equal(final.progress.stage, "stopped");
    assert.equal(final.progress.preview, undefined);
    assert.equal(final.progress.tools.length, Number(stream));
    if (stream) assert.equal((final.progress.tools[0] as { status: string }).status, "succeeded");

    const next_response = await next(stream ? 3 : 2);
    assert.equal(z.object({ state: z.string() }).parse(await (await send_stop()).json()).state, "stopped");
    assert.equal(next_response.destroyed, false);
    finish(next_response, "下一条正常完成。");
    finish(other_response, "其他会话正常完成。");
    const next_path = `/v1/results/${next_id}?scope=${input.scope}&progress=1`;
    const following = await wait_for_snapshot(async () => reply.parse(await (await app.api(next_path)).json()), row => row.state === "reply");
    assert.equal(following.text, "下一条正常完成。");
    assert.equal((await wait_for_snapshot(other.read, row => row.state === "reply")).text, "其他会话正常完成。");
    const lines = () => fixture.core.stderr.split("\n").filter(line => line.startsWith('{"kind":"model_invocation_error",'));
    await wait_for_for_tests(() => lines().length > 0);
    assert.deepEqual(lines().map(line => JSON.parse(line)), [{ kind: "model_invocation_error", model_call_ref, scope: "session",
      reason: "cancelled", outcome: "response_lost", ...(stream ? { upstream_status: 200 } : {}) }]);
    assert.equal(z.object({ state: z.string() }).parse(await (await send_stop(input.session_ref, next_event, next_id)).json()).state, "inactive");
    assert.equal(requests.length, stream ? 4 : 3);
    assert.equal(db.prepare(`SELECT count(*) n FROM model_calls m JOIN checkpoints c ON c.id=m.input_checkpoint_id
      WHERE c.state_json->>'$.active_input_ref'=?`).get(input.event_ref)?.n, stream ? 2 : 1);
    assert.equal(db.prepare("SELECT count(*) n FROM order_attempts").get()?.n, 0);
    await restart();
    assert.equal(z.object({ state: z.string() }).parse(await (await app.api(input.legacy)).json()).state, "stopped");
    const page = z.object({ messages: z.array(z.object({ result: z.object({ state: z.string() }) })) })
      .parse(await (await app.api(`/v1/sessions/${input.session_ref}/messages?limit=50`)).json());
    assert.deepEqual(page.messages.map(message => message.result.state), ["stopped", "reply"]);
  });
}

function event(type: string, data: object = {}) {
  return `event: ${type}\r\ndata: ${JSON.stringify({ type, ...data })}\r\n\r\n`;
}
const message_start = () => event("message_start", { message: { type: "message", role: "assistant", id: randomUUID(),
  model, content: [], stop_reason: null, usage: { input_tokens: 42, output_tokens: 0 } } });
const block_start = (index: number, content_block: object) => event("content_block_start", { index, content_block });
const block_delta = (index: number, delta: object) => event("content_block_delta", { index, delta });
const block_stop = (index: number) => event("content_block_stop", { index });
const text_delta = (index: number, text: string) => block_delta(index, { type: "text_delta", text });
const stop = (reason = "end_turn") => event("message_delta", { delta: { stop_reason: reason, stop_sequence: null },
  usage: { output_tokens: 12 } }) + event("message_stop");
const start_text = () => message_start() + block_start(0, { type: "text", text: "" });

async function setup(t: TestContext, stream = true, entry: string | { core: string; agent: string } = "src/bootstrap/main.ts",
  core_overrides: NodeJS.ProcessEnv | ((db: string) => NodeJS.ProcessEnv) = {}, timeout_ms = 6500) {
  const core_entry = typeof entry === "string" ? entry : entry.core;
  const agent_entry = typeof entry === "string" ? entry : entry.agent;
  const app = await create_core_fixture_for_tests(t);
  const key = randomUUID();
  const requests: { response: ServerResponse; request: string; stream: unknown; received_at: number }[] = [];
  const errors: unknown[] = [];
  const server = createServer(async (req, response) => {
    try {
      assert.equal(req.url, "/v1/messages");
      assert.equal(req.headers["x-api-key"], key);
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const request = Buffer.concat(chunks).toString();
      assert.ok(!request.includes(key));
      const { stream } = z.object({ stream: z.unknown() }).parse(JSON.parse(request));
      requests.push({ response, request, stream, received_at: performance.now() });
    } catch (error) { errors.push(error); response.destroy(); }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    assert.deepEqual(errors, []);
  });
  const tools = { TOOL_RUNTIME_PORT: String(await reserve_port_for_tests()), TOOL_RUNTIME_TOKEN: randomUUID() };
  const core_env = { ...tools, ...(typeof core_overrides === "function" ? core_overrides(app.db) : core_overrides),
    HRAFN_SESSION_MESSAGES_STREAM: String(stream) };
  let core = await app.start(core_env, core_entry);
  const db = new DatabaseSync(app.db, { timeout: 1000 });
  t.after(() => db.close());
  const agent_env = { ...tools, HRAFN_DB_PATH: app.db, TEST_MODEL_KEY: key, TEST_MODEL: model,
    TEST_MODEL_URL: `http://127.0.0.1:${address.port}`, TEST_MODEL_TIMEOUT: String(timeout_ms) };
  function start_agent() {
    const agent = run_entry_for_tests(agent_entry, ["--roles=agent"], agent_env);
    t.after(async () => { agent.child.kill("SIGTERM"); await agent.finished; });
    return agent;
  }
  const agent = start_agent();
  async function next(index: number) {
    try { await wait_for_for_tests(() => requests.length > index, 10000); }
    catch (error) {
      const runs = db.prepare("SELECT status,error_json FROM agent_runs").all();
      const models = db.prepare("SELECT status,error_json FROM model_calls").all();
      const agent_status = agent.child.exitCode === null ? agent.stdout : (await agent.finished).stderr;
      throw new Error(`Provider request ${index} missing: ${JSON.stringify({ runs, models, agent_status })}`, { cause: error });
    }
    const request = requests[index]!;
    assert.equal(request.stream, stream);
    return request.response;
  }
  async function create(name: string, id: string, body: object = { text: `普通文本 ${id}` }) {
    const created = await app.api("/v1/sessions", { method: "POST", id: randomUUID(), body: { name } });
    assert.equal(created.status, 200);
    const { session_ref } = z.object({ session_ref: z.uuid() }).parse(await created.json());
    const scope = `session:${session_ref}`;
    const input = await app.api(`/v1/messages?scope=${scope}`, { method: "POST", id, body });
    assert.equal(input.status, 201);
    const { event_ref } = z.object({ event_ref: z.uuid() }).parse(await input.json());
    const legacy = `/v1/results/${id}?scope=${scope}`;
    const url = legacy + "&progress=1";
    async function read() {
      const response = await app.api(url);
      assert.equal(response.status, 200);
      const result = reply.parse(await response.json());
      assert.equal(result.event_ref, event_ref);
      return result;
    }
    return { session_ref, scope, event_ref, legacy, url, read };
  }
  async function restart(signal: NodeJS.Signals = "SIGKILL") {
    core.child.kill(signal);
    await core.finished;
    core = await app.start(core_env, core_entry);
  }
  return { app, db, key, create, next, requests, restart, agent, start_agent, server, get core() { return core; } };
}

async function wait_for_snapshot(read: () => Promise<Snapshot>, accept: (snapshot: Snapshot) => boolean, interval = 20) {
  const deadline = performance.now() + 12000;
  for (;;) {
    const snapshot = await read();
    if (accept(snapshot)) return snapshot;
    assert.ok(performance.now() < deadline, `snapshot did not reach the expected state: ${JSON.stringify(snapshot)}`);
    await delay(interval);
  }
}

function begin(response: ServerResponse) {
  response.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
}

for (const stream of [true, false]) {
  test(`Session review rejects oversize output and accepts a shorter follow-up (stream=${stream})`, async t => {
    const { app, create, next, requests } = await setup(t, stream, direct_role_entry);
    const input = await create("Review", "review", { text: "结合之前的研究和盯盘结果复盘。" });
    function respond(response: ServerResponse, text: string) {
      if (stream) {
        begin(response);
        response.end(start_text() + text_delta(0, text) + block_stop(0) + stop());
      } else {
        response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
          id: randomUUID(), type: "message", role: "assistant", model, content: [{ type: "text", text }],
          stop_reason: "end_turn", usage: { input_tokens: 8, output_tokens: 4 },
        }));
      }
    }
    respond(await next(0), "答".repeat(4097));
    const failed = await wait_for_snapshot(input.read, row => row.state === "failed");
    assert.equal(failed.text, undefined);
    assert.equal(failed.progress.preview, undefined);
    const { notice } = z.object({ notice: z.string() }).parse(await (await app.api(input.url)).json());
    assert.match(notice, /withdraw_text/);
    assert.equal(requests.length, 1);

    const text = "只根据已有记录简述复盘结论和证据缺口。";
    const sent = await app.api(`/v1/messages?scope=${input.scope}`, { method: "POST", id: "brief", body: { text } });
    assert.equal(sent.status, 201);
    const second = await next(1);
    assert.ok(requests[1]!.request.includes(text));
    const brief = "现有记录不足，无法确认触发条件。";
    respond(second, brief);
    const result = await wait_for_snapshot(async () => reply.parse(await (await app.api(
      `/v1/results/brief?scope=${input.scope}&progress=1`)).json()), row => row.state === "reply");
    assert.equal(result.text, brief);
    assert.equal((await input.read()).state, "failed");
    assert.equal(requests.length, 2);
    for (const { request } of requests) {
      const { system } = z.object({ system: z.string() }).parse(JSON.parse(request));
      assert.ok(system.includes("research and Watch reviews") && system.includes("aim for under 3500 characters"));
      assert.ok(system.includes("decisive evidence, material risks and gaps") && system.includes("Keep required citations"));
      assert.ok(system.includes("4096-character limit applies to outcome.reply.content"));
    }
  });
}

test("Core diagnoses streamed model failures without logging provider data", { timeout: 30_000 }, async t => {
  const fixture = await setup(t, true, "src/bootstrap/role-process.ts", {}, 3000);
  const private_text = "private-stream-reply";
  const private_url = "https://untrusted.example/stream";
  const untrusted_id = "untrusted-stream-id";
  const start = message_start() + block_start(0, { type: "text", text: "" });
  const partial = start + text_delta(0, private_text);
  const finish = (text: string) => start + text_delta(0, text) + block_stop(0) + stop();
  const valid = private_text.padEnd(4096, "答");
  const invalid = event("message_start", { message: { id: untrusted_id, type: private_url, content: private_text } });
  const oversize_tool = message_start() + block_start(0, { type: "tool_use", id: untrusted_id, name: "record_input_processing",
    input: { kind: "done", basis: private_text, outcome: { kind: "reply", reply: { content: valid + "答" } } } })
    + block_stop(0) + stop("tool_use");
  const cases = [
    { name: "boundary", body: finish(valid) },
    { name: "text-length", body: finish(valid + "答"), reason: "response_too_long", outcome: "failed" },
    { name: "tool-text-length", body: oversize_tool, reason: "response_too_long", outcome: "failed" },
    { name: "stream-limit", body: partial + (":" + "x".repeat(4094) + "\n").repeat(2048),
      reason: "response_too_long", outcome: "failed" },
    { name: "eof", body: partial, reason: "stream_interrupted", outcome: "response_lost" },
    { name: "encoding", body: Buffer.concat([Buffer.from(partial), Buffer.from([0xff])]),
      reason: "invalid_protocol", outcome: "response_lost" },
    { name: "protocol", body: invalid, reason: "invalid_protocol", outcome: "failed" },
    { name: "max-tokens", body: partial + block_stop(0) + stop("max_tokens"), reason: "max_tokens", outcome: "max_tokens" },
    { name: "socket", body: partial, hold: true, reason: "stream_interrupted", outcome: "response_lost" },
    { name: "timeout", body: partial, hold: true, reason: "timeout", outcome: "response_lost" },
  ];
  const diagnostics = [];
  const calls = fixture.db.prepare(`SELECT m.id AS model_call_ref, m.status, m.error_json FROM model_calls m
    JOIN checkpoints c ON c.id=m.input_checkpoint_id WHERE c.state_json->>'$.active_input_ref'=? ORDER BY c.sequence`);
  let cursor = 0;
  for (const sample of cases) {
    const input = await fixture.create("Model diagnostics", `private-input-${sample.name}`);
    const response = await fixture.next(cursor++);
    begin(response);
    if (sample.hold) {
      response.write(sample.body);
      await wait_for_snapshot(input.read, result => result.progress.preview?.text === private_text);
      if (sample.name === "socket") response.destroy();
    } else {
      response.end(sample.body);
    }
    const continuation = sample.reason === "max_tokens";
    const recoverable = continuation || sample.reason === "stream_interrupted" || sample.reason === "timeout";
    if (recoverable) {
      const retry = await fixture.next(cursor++);
      begin(retry);
      retry.end(finish("Recovered"));
    }
    const state = sample.reason && !recoverable ? "failed" : "reply";
    const result = await wait_for_snapshot(input.read, row => row.state === state);
    const [call, ...extra] = calls.all(input.event_ref);
    assert.ok(call);
    assert.equal(extra.length, Number(continuation));
    if (continuation) assert.equal(extra[0]?.status, "succeeded");
    if (sample.reason) diagnostics.push({ kind: "model_invocation_error", model_call_ref: call.model_call_ref, scope: "session",
      reason: sample.reason, outcome: sample.outcome, upstream_status: 200 });
    assert.equal(result.progress.preview, undefined);
    if (state === "failed") {
      assert.equal(result.text, undefined);
      assert.equal(call.status, sample.outcome === "response_lost" ? "response_lost" : "failed");
      assert.equal(call.error_json, JSON.stringify({ kind: sample.outcome }));
    } else {
      assert.equal(result.text, continuation ? private_text + "Recovered" : recoverable ? "Recovered" : valid);
      assert.equal(call.status, "succeeded");
      assert.equal(call.error_json, null);
    }
  }
  const lines = () => fixture.core.stderr.split("\n").filter(line => line.startsWith('{"kind":"model_invocation_error",'));
  await wait_for_for_tests(() => lines().length >= diagnostics.length);
  assert.deepEqual(lines().map(line => JSON.parse(line)), diagnostics);
  for (const value of [private_text, private_url, untrusted_id, "private-input-", fixture.key, model]) {
    assert.ok(!(fixture.core.stderr + fixture.core.stdout).includes(value));
  }
  t.diagnostic("SSE 4096 accepted; 4097, 8 MiB limit, EOF, invalid UTF-8/event, max_tokens, socket loss and timeout classified at HTTP 200");
});

test("Session chart tools through SSE persist scoped revisions and project readable snapshots", { timeout: 40_000 }, async t => {
  const fixture = await setup(t);
  const bar = 14_400_000;
  const cutoff = Math.floor(Date.now() / bar) * bar - bar;
  const viewport = { instrument: "SOL", interval: "4h", as_of_ms: cutoff,
    visible_from_ms: cutoff - 4 * bar, visible_to_ms: cutoff + bar };
  const text = "标出 SOL 场景";
  const id = "chart-create";
  const body = { text, chart_context: viewport };
  const input = await fixture.create("Chart tools", id, body);
  const start_ms = viewport.visible_from_ms;
  const end_ms = viewport.visible_to_ms;
  const line = { kind: "horizontal_line", start_ms, price: "0.1234" };
  const drawing_args = [{ annotation: line, label: "支撑" },
    { annotation: { kind: "trend_line", start_ms, end_ms, start_price: "0.1234", end_price: "1.2345" }, label: "趋势" },
    { annotation: { kind: "rectangle", start_ms, end_ms, start_price: "0.0001", end_price: "0.0002" }, label: "区间" },
    { annotation: { direction: "long", start_ms, end_ms, entry: "1.2345", take_profit: "1.2346", stop_loss: "0.1234" }, label: "多头设想" },
    { annotation: { direction: "short", start_ms, end_ms, entry: "1.2345", take_profit: "0.1234", stop_loss: "10.001" }, label: "空头设想" }];
  const command = (id: string, name: string, input: object) => ({ id, name, input });
  const model_request = z.object({ system: z.string(), messages: z.array(z.object({ content: z.unknown() })),
    tools: z.array(z.object({ name: z.string(), description: z.string() })) });
  const result_block = z.object({ type: z.literal("tool_result"), tool_use_id: z.string(), content: z.string(), is_error: z.boolean().optional() });
  let turn = 0;
  async function send_tools(...calls: ReturnType<typeof command>[]) {
    const response = await fixture.next(turn++);
    begin(response);
    response.end(message_start() + calls.map(({ id, name, input }, index) =>
      block_start(index, { type: "tool_use", id, name, input: {} })
      + block_delta(index, { type: "input_json_delta", partial_json: JSON.stringify(input) }) + block_stop(index)).join("") + stop("tool_use"));
  }
  async function get_receipt(id: string): Promise<unknown> {
    await fixture.next(turn);
    const request = model_request.parse(JSON.parse(fixture.requests[turn]!.request));
    const blocks = request.messages.flatMap(message => Array.isArray(message.content) ? message.content : []);
    const saved = blocks.map(block => result_block.safeParse(block).data).find(block => block?.tool_use_id === id);
    assert.ok(saved, `Missing tool result for ${id}`);
    return JSON.parse(saved.content);
  }
  async function finish() {
    const response = await fixture.next(turn++);
    begin(response);
    response.end(start_text() + text_delta(0, "已检查标注。") + block_stop(0) + stop());
  }
  const project = z.object({ state: z.string(), chart_drawings: z.array(chart_drawing).optional() });
  async function follow_up(id: string, body: object = { text: id }) {
    assert.equal((await fixture.app.api(`/v1/messages?scope=${input.scope}`, { method: "POST", id, body })).status, 201);
    const path = `/v1/results/${id}?scope=${input.scope}&progress=1`;
    return () => fixture.app.api(path).then(response => response.json()).then(value => reply.parse(value));
  }
  const invalid_reference = { kind: "rejected", reason: "invalid_reference" };
  await send_tools(command("context", "get_chart_context", {}));
  const initial_request = model_request.parse(JSON.parse(fixture.requests[0]!.request));
  assert.ok(initial_request.tools.some(tool => tool.name === "record_order_confirmation"));
  assert.match(initial_request.system, /one decimal place for BTC, two for ETH, or four for SOL/);
  for (const name of ["draw_chart", "update_drawing"]) {
    assert.match(initial_request.tools.find(tool => tool.name === name)?.description ?? "", /five significant digits/);
  }
  assert.deepEqual(JSON.parse(z.string().parse(initial_request.messages[0]?.content)).inputs[0].chart_context, viewport);
  const context = chart_context_result.parse(await get_receipt("context"));
  assert.deepEqual(context.chart_context, viewport);
  assert.equal(context.candles.as_of_ms, cutoff);
  assert.equal(context.candles.instrument, "SOL");
  assert.deepEqual(context.drawings, []);
  const receipt = { schema_version: 1, kind: "session_tool", tool_name: "get_chart_context", input_ref: input.event_ref,
    tool_call_ref: context.context_ref, outcome: { kind: "accepted", value: context } };
  assert.equal(session_receipt.safeParse(receipt).success, true);
  assert.equal(session_receipt.safeParse({ ...receipt, tool_call_ref: randomUUID() }).success, false);
  const batch = { context_ref: context.context_ref, drawings: drawing_args };
  await send_tools(command("out-of-bounds", "draw_chart", { ...batch, drawings: [...drawing_args,
    { annotation: { ...line, start_ms: start_ms - 1 }, label: "超界" }] }),
  command("create", "draw_chart", { ...batch, drawings: [{ annotation: { ...line, price: "0.123400" }, label: "支撑" },
    ...drawing_args.slice(1)] }), command("create-retry", "draw_chart", batch));
  assert.deepEqual(await get_receipt("out-of-bounds"), invalid_reference);
  const initial = chart_drawing_result.parse(await get_receipt("create")).chart_drawings;
  assert.deepEqual(await get_receipt("create-retry"), { chart_drawings: initial });
  assert.deepEqual(initial.map(({ annotation, label }) => ({ annotation, label })), drawing_args);
  await finish();
  const progress = await wait_for_snapshot(input.read, result => result.state === "reply");
  assert.deepEqual(progress.chart_drawings, initial);
  assert.deepEqual(project.parse(await (await fixture.app.api(input.legacy)).json()).chart_drawings, initial);
  const duplicate = await fixture.app.api(`/v1/messages?scope=${input.scope}`, { method: "POST", id, body });
  assert.equal(duplicate.status, 201);
  assert.equal(z.object({ event_ref: z.uuid() }).parse(await duplicate.json()).event_ref, input.event_ref);
  const first = initial[0]!;
  const target = { drawing_ref: first.drawing_ref, expected_revision: first.revision };

  const adjusted = { ...line, price: "0.1241", start_ms: start_ms + bar };
  const rectangle = { kind: "rectangle", start_ms, end_ms: cutoff, start_price: "0.125", end_price: "0.123" };
  const adjustment = { annotation_index: 1, drawing_ref: first.drawing_ref, revision: first.revision };
  const discussion = { venue: "hyperliquid", network: "MAINNET", instrument_type: "perpetual", instrument: "SOL",
    interval: viewport.interval, as_of_ms: cutoff, annotations: [rectangle, adjusted], adjustments: [adjustment] };
  const question = { text: "这里你怎么看", discussion };
  async function read_discussion_request() {
    await fixture.next(turn);
    const request = model_request.parse(JSON.parse(fixture.requests[turn]!.request));
    assert.match(request.system, /rectangle as the selection/);
    assert.match(request.system, /price_delta is adjusted minus original/);
    assert.match(request.system, /retest, confirmation or invalidation/);
    assert.match(request.system, /use draw_chart/);
    for (const name of ["get_chart_context", "get_candles", "draw_chart"]) assert.ok(request.tools.some(tool => tool.name === name));
    const content = z.string().parse(request.messages[0]?.content);
    return { content, verified: JSON.parse(content).context.verified_adjustments };
  }
  const other = await fixture.create("Another chart Session", "chart-other", question);
  const foreign = await read_discussion_request();
  assert.deepEqual(foreign.verified, []);
  assert.doesNotMatch(foreign.content, /支撑|0\.1234"/);
  await send_tools(command("other-context", "get_chart_context", { instrument: "SOL", interval: viewport.interval }));
  const other_context = chart_context_result.parse(await get_receipt("other-context"));
  assert.deepEqual(other_context.drawings, []);
  await send_tools(command("foreign", "remove_drawing", { ...target, context_ref: other_context.context_ref }));
  assert.deepEqual(await get_receipt("foreign"), invalid_reference);
  await finish();
  assert.equal((await wait_for_snapshot(other.read, result => result.state === "reply")).chart_drawings, undefined);

  for (const [id, mismatch] of [
    ["other-interval", { ...discussion, interval: "1h" }],
    ["other-instrument", { ...discussion, instrument: "BTC", annotations: [{ ...line, price: "90000" }],
      adjustments: [{ ...adjustment, annotation_index: 0 }] }],
    ["wrong-version", { ...discussion, adjustments: [{ ...adjustment, revision: 2 }] }],
    ["wrong-shape", { ...discussion, adjustments: [{ ...adjustment, annotation_index: 0 }] }],
  ] as const) {
    const read = await follow_up(id, { ...question, discussion: mismatch });
    assert.deepEqual((await read_discussion_request()).verified, [], id);
    await finish();
    await wait_for_snapshot(read, result => result.state === "reply");
  }
  const compare = await follow_up("chart-compare", { ...question, chart_context: viewport });
  const comparison = await read_discussion_request();
  assert.deepEqual(comparison.verified, [{ annotation_index: 1, original_author: "agent", original: first,
    adjusted_author: "user", adjusted, price_delta: { price: "0.0007" } }]);
  assert.ok(JSON.parse(comparison.content).inputs.find((value: { active: boolean }) => value.active).text.includes(JSON.stringify(rectangle)));
  await send_tools(command("selection", "get_chart_context", {}));
  const selection = chart_context_result.parse(await get_receipt("selection"));
  assert.deepEqual(selection.chart_context, viewport);
  assert.deepEqual(selection.drawings, initial);
  assert.equal(selection.candles.as_of_ms, cutoff);
  const protected_target = { ...target, context_ref: selection.context_ref };
  await send_tools(command("overwrite", "update_drawing", { ...protected_target, annotation: adjusted }),
    command("delete-source", "remove_drawing", protected_target));
  assert.deepEqual(await get_receipt("overwrite"), invalid_reference);
  assert.deepEqual(await get_receipt("delete-source"), invalid_reference);
  await send_tools(command("mark-selection", "draw_chart", { context_ref: selection.context_ref,
    drawings: [{ label: "回踩比较", annotation: { ...line, price: "0.1239" } }] }));
  const marks = chart_drawing_result.parse(await get_receipt("mark-selection")).chart_drawings;
  assert.equal(marks.length, 1);
  assert.notEqual(marks[0]?.drawing_ref, first.drawing_ref);
  await finish();
  const compared = await wait_for_snapshot(compare, result => result.state === "reply");
  assert.deepEqual(compared.chart_drawings, marks);
  // Isolate the source dependency from recent history and the get_chart_context receipt.
  const adjustment_only = JSON.stringify({ messages: [{ role: "user", content: JSON.stringify({
    context: { verified_adjustments: comparison.verified },
  }) }] });
  const is_source_current = () => is_model_session_context_current(fixture.db, input.session_ref, compared.event_ref, adjustment_only);
  assert.equal(is_source_current(), true);
  assert.equal(fixture.db.prepare("SELECT count(*) n FROM watches").get()?.n, 0);
  const edit = await follow_up("chart-edit", { text: "chart-edit", chart_context: viewport });
  await send_tools(command("edit-context", "get_chart_context", {}),
  command("eth-context", "get_chart_context", { instrument: "ETH", as_of_ms: cutoff }),
  command("hourly-context", "get_chart_context", { interval: "1h", as_of_ms: cutoff }),
  command("foreign-context", "draw_chart", batch));
  const edit_context = chart_context_result.parse(await get_receipt("edit-context"));
  const eth = chart_context_result.parse(await get_receipt("eth-context"));
  const hourly = chart_context_result.parse(await get_receipt("hourly-context"));
  assert.deepEqual(edit_context.drawings, [...marks, ...initial]);
  assert.equal(eth.chart_context.instrument, "ETH");
  assert.equal(eth.candles.instrument, "ETH");
  assert.equal(eth.chart_context.interval, viewport.interval);
  assert.notEqual(eth.chart_context.visible_from_ms, viewport.visible_from_ms);
  assert.equal(hourly.chart_context.instrument, "SOL");
  assert.deepEqual(eth.drawings, []);
  assert.deepEqual(hourly.drawings, []);
  assert.equal(chart_context_result.safeParse({ ...edit_context, candles: eth.candles }).success, false);
  assert.equal(chart_context_result.safeParse({ ...eth, drawings: initial }).success, false);
  assert.equal(chart_context_result.safeParse({ ...hourly, drawings: initial }).success, false);
  assert.deepEqual(await get_receipt("foreign-context"), invalid_reference);
  const revised_line = { ...line, price: "0.1235" };
  await send_tools(command("eth-price", "draw_chart", { context_ref: eth.context_ref, drawings: [{
    annotation: { ...line, start_ms: eth.chart_context.visible_from_ms }, label: "过细" }] }),
  command("wrong-market", "update_drawing", { ...target, context_ref: eth.context_ref, label: "错误" }),
  command("wrong-interval", "update_drawing", { ...target, context_ref: hourly.context_ref, label: "错误" }),
  command("wrong-market-removal", "remove_drawing", { ...target, context_ref: eth.context_ref }),
  command("stale", "remove_drawing", { ...target, expected_revision: 2, context_ref: edit_context.context_ref }),
  command("edit", "update_drawing", { ...target, context_ref: edit_context.context_ref, annotation: { ...revised_line, price: "0.123500" }, label: "支撑修订" }),
  command("remove", "remove_drawing", { ...target, expected_revision: 2, context_ref: edit_context.context_ref }));
  for (const id of ["eth-price", "wrong-market", "wrong-interval", "wrong-market-removal", "stale"]) {
    assert.deepEqual(await get_receipt(id), invalid_reference);
  }
  const revised = { ...first, annotation: revised_line, revision: 2, label: "支撑修订" };
  const removed = { ...revised, revision: 3, removed: true };
  assert.deepEqual(await get_receipt("edit"), { chart_drawings: [revised] });
  assert.deepEqual(await get_receipt("remove"), { chart_drawings: [removed] });
  await finish();
  assert.deepEqual((await wait_for_snapshot(edit, result => result.state === "reply")).chart_drawings, [revised, removed]);

  async function history() {
    const response = await fixture.app.api(`/v1/sessions/${input.session_ref}/messages?limit=20`);
    assert.equal(response.status, 200);
    return z.object({ messages: z.array(z.object({ request_id: z.string(), result: project })) }).parse(await response.json()).messages;
  }
  assert.deepEqual((await history()).flatMap(message => message.result.chart_drawings ?? []), [...initial, ...marks, revised, removed]);
  assert.equal(is_source_current(), true);
  assert.equal((await compare()).state, "reply");
  const stale = await follow_up("chart-stale", question);
  assert.deepEqual((await read_discussion_request()).verified, []);
  await finish();
  await wait_for_snapshot(stale, result => result.state === "reply");
  function revoke_reply(request_id: string) {
    const revoked = fixture.db.prepare(`SELECT e.run_id,t.model_call_id FROM inbox_events a JOIN inbox_events e ON e.scope_id=a.scope_id
      JOIN tool_calls t ON t.id=e.processing_json->>'$.tool_call_ref' WHERE a.id=? AND e.source_event_id=?`).get(input.event_ref, request_id);
    assert.ok(revoked);
    fixture.db.prepare("UPDATE agent_runs SET error_json=? WHERE id=?")
      .run(JSON.stringify({ kind: "access_denied", model_call_ref: revoked.model_call_id }), revoked.run_id ?? null);
  }
  revoke_reply("chart-edit");
  assert.deepEqual((await input.read()).chart_drawings, initial);
  assert.equal((await edit()).chart_drawings, undefined);
  const after_revocation = await follow_up("chart-after-revocation");
  await send_tools(command("revoked-context", "get_chart_context", { instrument: "SOL", interval: viewport.interval }));
  const revoked_context = chart_context_result.parse(await get_receipt("revoked-context"));
  assert.deepEqual(revoked_context.drawings, [...marks, ...initial.slice(1)]);
  await send_tools(command("revoked-edit", "update_drawing", { ...target, context_ref: revoked_context.context_ref, label: "回退" }));
  assert.deepEqual(await get_receipt("revoked-edit"), invalid_reference);
  await finish();
  assert.equal((await wait_for_snapshot(after_revocation, result => result.state === "reply")).chart_drawings, undefined);
  revoke_reply(id);
  assert.equal((await input.read()).chart_drawings, undefined);
  assert.equal(project.parse(await (await fixture.app.api(input.legacy)).json()).chart_drawings, undefined);
  const revoked_comparison = await follow_up("chart-revoked-comparison", question);
  const withheld = await read_discussion_request();
  assert.deepEqual(withheld.verified, []);
  assert.doesNotMatch(withheld.content, /支撑|回踩比较|0\.1234"/);
  await finish();
  await wait_for_snapshot(revoked_comparison, result => result.state === "reply");
  const messages = await history();
  assert.equal((await compare()).text, "当前无法查看这条回复。请重新查询。");
  assert.equal(is_source_current(), false);
  assert.equal(messages.length, 10);
  assert.ok(messages.every(message => message.result.chart_drawings === undefined));
  assert.equal(fixture.db.prepare("SELECT count(*) n FROM order_attempts").get()?.n, 0);
  assert.equal(fixture.db.prepare("SELECT count(*) n FROM proposal_decisions").get()?.n, 0);
  assert.equal(fixture.db.prepare("SELECT count(*) n FROM jobs WHERE kind='submit_order'").get()?.n, 0);
});

test("Session BTC 15m chart uses the discussion cutoff with a later viewport", { timeout: 30_000 }, async t => {
  const bar = 900_000;
  const cutoff = Date.UTC(2025, 5, 1);
  const later = cutoff + bar;
  const market = { instrument: "BTC", interval: "15m" };
  const candles = [cutoff, later].map(close => ({ s: market.instrument, i: market.interval, t: close - bar, T: close - 1,
    o: "50000", h: "50500", l: "49500", c: "50200", v: "1" }));
  const feed = createServer(async (req, res) => {
    for await (const _ of req) { /* drain local fixture request */ }
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(candles));
  });
  feed.listen(0, "127.0.0.1");
  await once(feed, "listening");
  t.after(async () => {
    feed.closeAllConnections();
    await new Promise<void>(resolve => feed.close(() => resolve()));
  });
  const address = feed.address();
  assert.ok(address && typeof address !== "string");
  const fixture = await setup(t, true, { core: "tests/scenarios/hl-market-core.ts", agent: direct_role_entry }, {
    HRAFN_MARKET: "hyperliquid", HL_MARKET_FIXTURE_PORT: String(address.port),
  });
  const discussion = { venue: "hyperliquid", network: "MAINNET", instrument_type: "perpetual", ...market, as_of_ms: cutoff,
    annotations: [{ kind: "rectangle", start_ms: cutoff - bar, end_ms: cutoff, start_price: "49500", end_price: "50500" }] };
  const viewport = { ...market, as_of_ms: later, visible_from_ms: cutoff - bar, visible_to_ms: later };
  const matching = { ...viewport, as_of_ms: cutoff };
  const request = z.object({ messages: z.array(z.object({ content: z.unknown() })) });
  const model_inputs = z.object({ inputs: z.array(z.object({ active: z.boolean(), input_ref: z.uuid(), chart_context: z.unknown().optional() })) });
  const tool_result = z.object({ type: z.literal("tool_result"), tool_use_id: z.string(), content: z.string() });
  let turn = 0;
  for (const [id, fields, expected_viewport, as_of_ms, close_times] of [
    ["later viewport", { discussion, chart_context: viewport }, undefined, cutoff, [cutoff]],
    ["matching viewport", { discussion, chart_context: matching }, matching, cutoff, [cutoff]],
    ["viewport only", { chart_context: viewport }, viewport, later, [cutoff, later]],
  ] as const) {
    await t.test(id, async () => {
      const input = await fixture.create(id, randomUUID(), { text: "查看 BTC 15m 图表", ...fields });
      const first = await fixture.next(turn);
      const initial = request.parse(JSON.parse(fixture.requests[turn++]!.request));
      const active = model_inputs.parse(JSON.parse(z.string().parse(initial.messages[0]?.content))).inputs.find(row => row.active);
      assert.equal(active?.input_ref, input.event_ref);
      const chart_call = (index: number, id: string, args: object) =>
        block_start(index, { type: "tool_use", id, name: "get_chart_context", input: {} })
        + block_delta(index, { type: "input_json_delta", partial_json: JSON.stringify(args) }) + block_stop(index);
      const explicit = id === "later viewport" ? chart_call(1, "explicit", { as_of_ms: later }) : "";
      begin(first);
      first.end(message_start() + chart_call(0, "default", {}) + explicit + stop("tool_use"));

      const second = await fixture.next(turn);
      const followup = request.parse(JSON.parse(fixture.requests[turn++]!.request));
      const blocks = followup.messages.flatMap(message => Array.isArray(message.content) ? message.content : []);
      const results = blocks.map(block => tool_result.safeParse(block).data);
      function get_chart_for_tests(id: string) {
        const result = results.find(block => block?.tool_use_id === id);
        assert.ok(result, `Missing chart result for ${id}`);
        return chart_context_result.parse(JSON.parse(result.content));
      }
      begin(second);
      second.end(start_text() + text_delta(0, "已核对图表。") + block_stop(0) + stop());
      await wait_for_snapshot(input.read, result => result.state === "reply");

      function chart_times_for_tests({ chart_context, candles }: ReturnType<typeof get_chart_for_tests>) {
        const { instrument, interval, as_of_ms } = chart_context;
        assert.equal(candles.status, "current");
        return { chart: { instrument, interval, as_of_ms }, candle_cutoff: candles.as_of_ms,
          close_times: candles.candles.map(candle => candle.close_time_ms) };
      }
      if (explicit) {
        const result = get_chart_for_tests("explicit");
        assert.deepEqual(result.chart_context, viewport);
        assert.deepEqual(chart_times_for_tests(result), {
          chart: { ...market, as_of_ms: later }, candle_cutoff: later, close_times: [cutoff, later],
        });
      }
      const chart = get_chart_for_tests("default");
      assert.deepEqual({ model_viewport: active.chart_context, ...chart_times_for_tests(chart) }, {
        model_viewport: expected_viewport, chart: { ...market, as_of_ms }, candle_cutoff: as_of_ms, close_times,
      });
      if (expected_viewport) assert.deepEqual(chart.chart_context, expected_viewport);
    });
  }
});

test("Agent chart annotations use exact positive prices, per-market precision and valid geometry", () => {
  const get_args = (annotation: object) => get_session_tool_args_json("draw_chart", {
    context_ref: randomUUID(), drawings: [{ annotation, label: "Example" }],
  });
  const line = { kind: "horizontal_line", start_ms: 1000 };
  const drawing = { drawing_ref: randomUUID(), revision: 1, interval: "1h", as_of_ms: 2000, removed: false, label: "Example" };
  for (const [instrument, valid, invalid] of [
    ["BTC", "9500.1", "0.01"], ["ETH", "999.99", "0.001"], ["SOL", "0.0001", "0.00001"],
  ] as const) {
    const read_price = (price: string) => chart_drawing.safeParse({ ...drawing, instrument, annotation: { ...line, price } });
    assert.equal(read_price(valid).success, true);
    assert.equal(read_price("9223372036854775807.00000").success, true);
    assert.equal(read_price(invalid).success, false);
  }
  assert.match(get_args({ ...line, price: "100.500000" }), /"price":"100.5"/);
  for (const price of ["9223372036854775808", "1".repeat(200), "10000.5", "123.456", "0.00000", "0.00001",
    "01.1", "1.", ".1", "+1.1", "-1.1", "1.1e-2", " 1.1", "1.1\n", 100]) {
    assert.throws(() => get_args({ ...line, price }), z.ZodError);
  }
  assert.throws(() => get_args({ ...line, price: "1", start_ms: Number.MAX_SAFE_INTEGER + 1 }), z.ZodError);
  assert.throws(() => get_args({ kind: "rectangle", start_ms: 1000, end_ms: 2000,
    start_price: "0.1200", end_price: "0.12" }), z.ZodError);
  assert.doesNotThrow(() => get_args({ kind: "trend_line", start_ms: 1000, end_ms: 2000,
    start_price: "0.1200", end_price: "0.12" }));
  const long = { direction: "long", start_ms: 1000, end_ms: 2000, entry: "999999999", stop_loss: "999999998" };
  assert.doesNotThrow(() => get_args({ ...long, take_profit: "1000000000" }));
  assert.throws(() => get_args({ ...long, take_profit: "1000000001" }), z.ZodError);
  assert.doesNotThrow(() => get_args({ ...long, entry: "9.9999", stop_loss: "1.0000", take_profit: "10.001" }));
  assert.throws(() => get_args({ ...long, entry: "9.9999", stop_loss: "1.0000", take_profit: "9.99990" }), z.ZodError);
});

test("Messages SSE rejects out-of-order and repeated boundaries and duplicate tool keys", async () => {
  const check = async (frames: string, error: RegExp) => {
    await assert.rejects(read_messages_stream(new Response(frames).body!, () => {}, () => {}), error);
  };
  await check(start_text() + text_delta(1, "错序"), /Unexpected Messages block delta/);
  await check(start_text() + block_stop(0) + block_stop(0), /Unexpected Messages block stop/);
  await check(message_start() + message_start(), /Repeated Messages start/);
  await check(message_start() + block_start(0, { type: "tool_use", id: "t", name: "get_candles", input: {} })
    + block_delta(0, { type: "input_json_delta", partial_json: '{"instrument":"BTC",' })
    + block_delta(0, { type: "input_json_delta", partial_json: '"instrument":"ETH"}' }) + block_stop(0), /duplicate/i);
});

test("a superseded attempt cannot change or clear the current preview", () => {
  const binding = session_preview_binding.parse({ model_call_ref: randomUUID(), claim: { run_ref: randomUUID(),
    scope: { kind: "session", session_ref: randomUUID(), scope_ref: randomUUID() }, lease_owner: randomUUID(),
    claim_generation: 1, lease_expires_at_ms: Date.now() + 1000 } });
  const input_ref = randomUUID();
  const previews = new SessionPreviews();
  const previous = previews.start(input_ref, binding);
  previous.publish("旧正文");
  const older = previews.get(input_ref)?.preview;
  const current = previews.start(input_ref, { ...binding, model_call_ref: randomUUID() });
  assert.equal(previews.get(input_ref), undefined);
  current.publish("新正文");
  const first = previews.get(input_ref)?.preview;
  current.publish("新正文");
  previous.publish("迟到的旧正文");
  previous.close();
  assert.notEqual(first?.attempt, older?.attempt);
  assert.deepEqual(previews.get(input_ref)?.preview, first);
  current.publish("新正文两段");
  assert.partialDeepStrictEqual(previews.get(input_ref)?.preview, { revision: 2, text: "新正文两段" });
  current.close();
  assert.equal(previews.get(input_ref), undefined);
});

for (const action of ["commit", "stop"] as const) {
  test(`length handoff keeps only the authorized prefix until ${action}`, async t => {
    const { agent, app, create, next, db } = await setup(t, true, direct_role_entry);
    const id = randomUUID();
    const input = await create("Continuation handoff", id);
    const response = await next(0);
    begin(response);
    const prefix = action === "commit" ? "已查询 Watch。当前 Session " : "已核对记录。";
    response.write(start_text() + text_delta(0, prefix));
    const live = await wait_for_snapshot(input.read, s => s.progress.preview?.text === prefix);
    assert.ok(agent.child.kill("SIGSTOP"));
    try {
      response.end(block_stop(0) + stop("max_tokens"));
      await delay(200);
      assert.deepEqual((await input.read()).progress.preview, live.progress.preview);
    } finally { agent.child.kill("SIGCONT"); }
    const second = await wait_for_snapshot(input.read, s => {
      assert.equal(s.state, "pending");
      assert.equal(s.progress.preview?.text, prefix);
      return s.progress.preview?.attempt !== live.progress.preview?.attempt;
    }, 1);
    const resumed = await next(1);
    assert.deepEqual((await input.read()).progress.preview, second.progress.preview);
    assert.equal(db.prepare("SELECT count(*) n FROM checkpoints WHERE state_json->>'$.reason'='length' AND state_json->>'$.kind'='auto_continue'").get()?.n, 1);
    if (action === "stop") {
      const result = await app.api(`/v1/sessions/${input.session_ref}/messages/stop`, {
        method: "POST", body: { request_id: id, event_ref: input.event_ref },
      });
      assert.equal(result.status, 200);
    } else {
      begin(resumed);
      resumed.write(start_text() + text_delta(0, "暂无更新。"));
      const more = await wait_for_snapshot(input.read, s => s.progress.preview?.text === prefix + "暂无更新。");
      assert.equal(more.progress.preview?.attempt, second.progress.preview?.attempt);
      resumed.end(block_stop(0) + stop());
    }
    const final = await wait_for_snapshot(input.read, s => s.state !== "pending");
    assert.equal(final.state, action === "commit" ? "reply" : "stopped");
    assert.equal(final.text, action === "commit" ? prefix + "暂无更新。" : undefined);
    assert.equal(final.progress.preview, undefined);
  });
}

for (const action of ["commit", "stop"] as const) {
  test(`Session keeps the same preview through a successful text handoff until ${action}`, async t => {
    const { agent, app, create, next, db } = await setup(t, true, direct_role_entry);
    const id = randomUUID();
    const input = await create("Text handoff", id);
    const response = await next(0);
    begin(response);
    response.write(start_text() + text_delta(0, "最后一段。"));
    const live = await wait_for_snapshot(input.read, s => !!s.progress.preview);
    // Hold the writer after Core has read the stream but before Agent can persist the reply.
    assert.ok(agent.child.kill("SIGSTOP"));
    try {
      response.end(block_stop(0) + stop());
      await delay(200);
      for (let i = 0; i < 2; i++) {
        const pending = await input.read();
        assert.equal(pending.state, "pending");
        assert.deepEqual(pending.progress.preview, live.progress.preview);
      }
      if (action === "stop") {
        const stopped = await app.api(`/v1/sessions/${input.session_ref}/messages/stop`, {
          method: "POST", body: { request_id: id, event_ref: input.event_ref },
        });
        assert.equal(stopped.status, 200);
        assert.equal((await input.read()).progress.preview, undefined);
      }
    } finally { agent.child.kill("SIGCONT"); }
    const final = await wait_for_snapshot(input.read, s => {
      if (s.state !== "pending") return true;
      assert.deepEqual(s.progress.preview, live.progress.preview);
      return false;
    }, 1);
    assert.equal(final.state, action === "commit" ? "reply" : "stopped");
    assert.equal(final.text, action === "commit" ? live.progress.preview?.text : undefined);
    assert.equal(final.progress.preview, undefined);
    assert.equal(db.prepare("SELECT count(*) n FROM model_calls").get()?.n, 1);
  });
}

test("ordinary Session text grows before the Messages stop and reconnects to one authorized reply", async t => {
  const { app, create, next, requests, db } = await setup(t);
  const input = await create("Streaming text", "stream-plain");
  const response = await next(0);
  begin(response);
  response.write(message_start() + event("ping") + block_start(0, { type: "thinking", thinking: "", signature: "" })
    + block_delta(0, { type: "thinking_delta", thinking: "INTERNAL TRACE" })
    + block_delta(0, { type: "signature_delta", signature: "synthetic-signature" }) + block_stop(0)
    + block_start(1, { type: "text", text: "" }));
  const first_delta = Buffer.from(text_delta(1, "行情🕯"));
  const split = first_delta.indexOf(Buffer.from("🕯")) + 1;
  assert.ok(split > 1);
  response.write(first_delta.subarray(0, split));
  assert.equal((await input.read()).progress.preview, undefined);
  response.write(first_delta.subarray(split));
  const first = await wait_for_snapshot(input.read, s => s.progress.preview?.text === "行情🕯");
  assert.equal(first.state, "pending");
  assert.deepEqual(await input.read(), first);
  assert.equal((await app.api(input.url, { authorized: false })).status, 401);
  const encoded = JSON.stringify(first);
  assert.ok(!encoded.includes("INTERNAL TRACE") && !encoded.includes("synthetic-signature"));
  const other = await create("Other scope", "other-stream");
  assert.equal((await app.api(input.url.replace(input.scope, other.scope))).status, 404);

  const connection = new AbortController();
  const disconnected = fetch(`http://127.0.0.1:${app.port}${input.url}`, {
    headers: { Authorization: `Bearer ${app.token}` }, signal: connection.signal,
  });
  connection.abort();
  await assert.rejects(disconnected, { name: "AbortError" });
  response.write(text_delta(1, "还有更多。"));
  const second = await wait_for_snapshot(input.read, s => s.progress.preview?.text === "行情🕯还有更多。");
  assert.ok(first.progress.preview && second.progress.preview);
  assert.equal(second.progress.preview.attempt, first.progress.preview.attempt);
  assert.ok(second.progress.preview.revision > first.progress.preview.revision);
  assert.ok(!response.writableEnded);
  assert.equal((await (await app.api(input.legacy)).json() as Record<string, unknown>).progress, undefined);
  response.end(block_stop(1) + stop());
  const final = await wait_for_snapshot(input.read, s => s.state === "reply");
  assert.equal(final.text, "行情🕯还有更多。");
  assert.deepEqual(final.progress, { stage: "completed", tools: [] });
  const cli = await app.cli(["result", "--request-id", "stream-plain", "--scope", input.scope]);
  assert.equal(cli.status, 0, cli.stderr);
  assert.equal(z.object({ text: z.string() }).parse(JSON.parse(cli.stdout)).text, final.text);
  assert.equal(db.prepare("SELECT count(*) n FROM tool_calls WHERE input_id=? AND tool_name='record_input_processing'").get(input.event_ref)?.n, 1);
  assert.equal(requests.filter(r => r.response === response).length, 1);
  (await next(1)).writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: randomUUID(), type: "message",
    role: "assistant", model, content: [{ type: "text", text: "正常 JSON 回复" }], stop_reason: "end_turn",
    usage: { input_tokens: 8, output_tokens: 4 } }));
  const json = await wait_for_snapshot(other.read, s => s.state === "reply");
  assert.equal(json.text, "正常 JSON 回复");
  assert.equal(json.progress.preview, undefined);
});

test("Agent SIGTERM releases a long Personal lease without replaying the interrupted stream or tool", { timeout: 35000 }, async t => {
  const { app, db, next, requests, agent, start_agent } = await setup(t, true, undefined, {}, 120000);
  async function send(text: string) {
    const id = randomUUID();
    const response = await app.api("/v1/messages?scope=general", { method: "POST", id, body: { text } });
    assert.equal(response.status, 201);
    return async () => reply.parse(await (await app.api(`/v1/results/${id}?scope=general&progress=1`)).json());
  }
  const first = await send("检查服务状态");
  const tool = await next(0);
  begin(tool);
  tool.end(message_start() + block_start(0, { type: "tool_use", id: "health", name: "get_health_status", input: {} })
    + block_delta(0, { type: "input_json_delta", partial_json: "{}" }) + block_stop(0) + stop("tool_use"));
  const stalled = await next(1);
  begin(stalled);
  stalled.write(start_text() + text_delta(0, "未完成"));
  await wait_for_snapshot(first, s => !!s.progress.preview);
  const run = db.prepare("SELECT id,claim_generation,lease_expires_at FROM agent_runs WHERE status='running'");
  const old = z.object({ id: z.uuid(), claim_generation: z.int(), lease_expires_at: z.int() }).parse(run.get());
  assert.ok(agent.child.kill("SIGTERM"));
  assert.equal((await agent.finished).status, 0);
  const remaining = old.lease_expires_at - Date.now();
  assert.ok(remaining > 60000);
  t.diagnostic(`original lease remaining ${remaining} ms`);
  assert.partialDeepStrictEqual(db.prepare("SELECT * FROM agent_runs WHERE id=?").get(old.id),
    { status: "queued", lease_owner: null, lease_expires_at: null, claim_generation: old.claim_generation });
  const started = performance.now();
  start_agent();
  const second = await send("新的问题");
  await wait_for_for_tests(() => db.prepare("SELECT claim_generation FROM agent_runs WHERE id=?").get(old.id)?.claim_generation === old.claim_generation + 1);
  t.diagnostic(`reclaimed after ${Math.round(performance.now() - started)} ms`);
  const response = await next(2);
  assert.match(requests[2]!.request, /新的问题/);
  begin(response);
  response.end(start_text() + text_delta(0, "新的回答") + block_stop(0) + stop());
  const result = await wait_for_snapshot(second, s => s.state === "reply");
  t.diagnostic(`new reply after ${Math.round(performance.now() - started)} ms`);
  assert.equal(result.text, "新的回答");
  const lost = await first();
  assert.equal(lost.state, "failed");
  assert.equal(lost.progress.preview, undefined);
  assert.equal(requests.length, 3);
  assert.equal(db.prepare("SELECT count(*) n FROM tool_calls WHERE tool_name='get_health_status'").get()?.n, 1);
  assert.equal(db.prepare("SELECT count(*) n FROM outbox_messages").get()?.n, 1);
  assert.equal(db.prepare("SELECT count(*) n FROM order_attempts").get()?.n, 0);
});

for (const interrupt of [false, true]) {
  test(`Personal HTTP progress binds live text to its receipt and clears previews (interrupt=${interrupt})`, { timeout: 35_000 }, async t => {
    const started = performance.now();
    function trace(stage: string) {
      if (interrupt) t.diagnostic(`${Math.round(performance.now() - started)}ms ${stage}`);
    }
    let teardown_complete = false;
    t.signal.addEventListener("abort", () => {
      if (!teardown_complete) trace("test aborted before teardown completed");
    }, { once: true });
    t.after(() => trace("teardown started"));
    trace("starting fixture");
    // Killing the launcher asks Core to shut down via IPC disconnect. Kill the serving process here.
    const fixture = await setup(t, true, interrupt ? direct_role_entry : undefined);
    const { app, next, restart, requests, db } = fixture;
    function watch_process(label: string, proc: typeof fixture.core) {
      const { child } = proc;
      child.once("exit", (code, signal) => trace(`${label} PID ${child.pid} exited (${signal ?? code})`));
      child.once("close", () => trace(`${label} PID ${child.pid} stdio closed`));
    }
    if (interrupt) {
      watch_process("original Core", fixture.core);
      watch_process("Agent", fixture.agent);
      fixture.server.once("close", () => trace("provider listener closed"));
    }
    t.after(() => { teardown_complete = true; trace("teardown completed"); });
    trace("fixture ready, submitting receipt");
    const id = randomUUID();
    const base = `/v1/results/${id}?scope=general`;
    const body = { text: "检查服务状态，回复当前情况。" };
    const send = () => app.api("/v1/messages?scope=general", { method: "POST", id, body });
    const accepted = z.object({ event_ref: z.uuid() }).parse(await (await send()).json());
    async function read() {
      const response = await app.api(base + "&progress=1");
      assert.equal(response.status, 200);
      const raw = await response.text();
      assert.doesNotMatch(raw, /market_data|args_json|response_json|request_json|"args"|"input"|"result_json"|watch_summary|personal_history/);
      const snapshot = reply.parse(JSON.parse(raw));
      assert.equal(snapshot.event_ref, accepted.event_ref);
      assert.equal(snapshot.progress.can_stop, undefined);
      return snapshot;
    }
    trace("receipt accepted, waiting for tool invocation");
    const tool = await next(0);
    begin(tool);
    tool.end(message_start() + block_start(0, { type: "tool_use", id: "health", name: "get_health_status", input: {} })
      + block_delta(0, { type: "input_json_delta", partial_json: "{}" }) + block_stop(0) + stop("tool_use"));
    trace("tool response sent, waiting for text invocation");
    const response = await next(1);
    begin(response);
    response.write(start_text() + text_delta(0, "服务状态"));
    trace("provider wrote partial text, polling for preview");
    const first = await wait_for_snapshot(read, s => s.progress.preview?.text === "服务状态");
    trace("preview observed, checking receipt access");
    assert.equal(first.progress.tools.length, 1);
    assert.partialDeepStrictEqual(first.progress.tools[0], { label: "检查服务状态", tool_name: "get_health_status", status: "succeeded" });
    for (const { request } of requests) {
      const { messages, system } = z.object({ messages: z.array(z.object({ content: z.unknown() })), system: z.unknown() }).parse(JSON.parse(request));
      assert.deepEqual(JSON.parse(z.string().parse(messages[0]?.content)), { active: true, input_ref: accepted.event_ref,
        origin: "desktop", audience: "private", text: body.text,
        personal_memory: { memories: [], records: [], retrieval: "literal", more: false,
          coverage: { scoring: "unavailable", candidate_limit: false, more_matches: false } },
        study_summary: { studies: [], more: [] }, watch_summary: { observations: [], more: false } });
      assert.match(JSON.stringify(system), /including zero, as within that scope/);
    }
    assert.equal((await app.api(base + "&progress=1", { authorized: false })).status, 401);
    assert.equal((await app.api(base + "&progress=1&telegram_user_id=42")).status, 400);
    assert.equal((await app.api(base.replace("general", `session:${randomUUID()}`) + "&progress=1")).status, 404);
    assert.equal((await (await app.api(base)).json() as Record<string, unknown>).progress, undefined);
    if (interrupt) {
      assert.equal(response.destroyed, false, "Provider stream must be live before SIGKILL");
      assert.equal(response.writableEnded, false);
      const disconnected = once(response, "close", { signal: t.signal }).then(() => {
        trace(`provider stream closed (writableFinished=${response.writableFinished})`);
        assert.equal(response.writableFinished, false);
      });
      const original = fixture.core;
      trace(`sending SIGKILL to Core PID ${original.child.pid}`);
      const restarted = restart().then(() => {
        assert.equal(original.child.signalCode, "SIGKILL");
        watch_process("restarted Core", fixture.core);
        trace(`restarted Core PID ${fixture.core.child.pid} ready`);
      });
      await Promise.all([restarted, disconnected]);
      trace("polling for interrupted receipt");
      const lost = await wait_for_snapshot(async () => {
        const snapshot = await read();
        assert.equal(snapshot.progress.preview, undefined);
        return snapshot;
      }, s => s.state !== "pending");
      assert.equal(lost.state, "failed");
      assert.equal(lost.text, undefined);
      const run = db.prepare(`SELECT r.status,r.error_json->>'$.kind' AS reason,r.claim_generation
        FROM inbox_events e JOIN agent_runs r ON r.id=e.run_id WHERE e.id=?`).get(accepted.event_ref);
      trace(`receipt failed without preview ${JSON.stringify(run)}`);
    } else {
      const connection = new AbortController();
      const poll = fetch(`http://127.0.0.1:${app.port}${base}&progress=1`, { headers: { Authorization: `Bearer ${app.token}` }, signal: connection.signal });
      connection.abort();
      await assert.rejects(poll, { name: "AbortError" });
      response.write(text_delta(0, "正常。"));
      const resumed = await wait_for_snapshot(read, s => s.progress.preview?.text === "服务状态正常。");
      assert.equal(resumed.progress.preview?.attempt, first.progress.preview?.attempt);
      assert.ok(resumed.progress.preview!.revision > first.progress.preview!.revision);
      response.end(block_stop(0) + stop());
      const final = await wait_for_snapshot(read, s => s.state === "reply");
      assert.equal(final.text, "服务状态正常。");
      assert.equal(final.progress.stage, "completed");
      assert.equal(final.progress.preview, undefined);
      assert.equal(final.progress.tools.length, 1);
      await restart("SIGTERM");
      assert.deepEqual(await read(), final);
    }
    trace("replaying the same idempotency key");
    assert.equal((await (await send()).json() as { event_ref: string }).event_ref, accepted.event_ref);
    assert.equal(requests.length, 2);
    assert.equal(db.prepare("SELECT count(*) n FROM order_attempts").get()?.n, 0);
    trace("same receipt returned with two total provider requests");
  });
}

// Opt in after building the GPUI window with replay-gpu,progress-replay on macOS.
async function start_personal_analysis_for_tests(app: { port: number; token: string }, session: string, event: string, question: string) {
  const { spawn } = await import("node:child_process");
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { resolve } = await import("node:path");
  const { createInterface } = await import("node:readline");
  const root = await mkdtemp(resolve("desktop/target/personal-analysis-"));
  const child = spawn(resolve("desktop/target/debug/examples/window"), ["--watch", "--gpu", resolve(root, "frames"), "--stdin"], {
    env: { ...process.env, API_PORT: String(app.port), API_AUTH_TOKEN: app.token, HRAFN_DESKTOP_SESSIONS: session,
      HRAFN_DESKTOP_BACKGROUND: "1", HRAFN_DESKTOP_STATE_DIR: root }, timeout: 25000, stdio: ["pipe", "pipe", "inherit"],
  });
  const exit = once(child, "exit");
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const frame = z.object({ ready: z.boolean(), personal: z.number().nullable(), study_controls: z.array(z.string()),
    active_scope: z.string().nullable(), study_link_notice: z.string().nullable() });
  async function until(test: (state: z.infer<typeof frame>) => boolean, ...steps: string[]) {
    const deadline = Date.now() + 8000;
    for (;;) {
      child.stdin.write([...steps, "inspect-chart", ""].join("\n"));
      steps = ["wait,120"];
      let line;
      do { line = await lines.next(); assert(!line.done); } while (!line.value.startsWith("CHART "));
      const state = frame.parse(JSON.parse(line.value.slice(6)));
      if (test(state)) return state;
      assert(Date.now() < deadline, `${test} ${JSON.stringify(state)}`);
    }
  }
  try {
    const delegate = `study-delegate-${event}-0`;
    const initial = await until(s => s.ready && s.personal !== null && s.study_controls.some(id => id.startsWith("study-save-")), "resize,1350,860");
    const save = initial.study_controls.find(id => id.startsWith("study-save-"))!;
    const output = resolve(root, `Hrafn-${save.slice("study-save-".length)}-v2`);
    const { existsSync } = await import("node:fs");
    const { execFileSync } = await import("node:child_process");
    await until(s => s.study_controls.includes("study-save-confirm"), `button,${save}`);
    await until(s => s.study_controls.includes(save), `commit,${root}`, "button,study-save-cancel");
    assert(!existsSync(output));
    await until(s => s.study_controls.includes("study-save-confirm"), `button,${save}`);
    await until(s => s.study_controls.includes("study-save-confirm") && existsSync(output), `commit,${root}`, "button,study-save-confirm");
    const verify = (path: string) => execFileSync("/usr/bin/python3", ["-SB", "ops/study_files.py", "verify", path], { env: {}, encoding: "utf8" });
    const verified = verify(output);
    console.log("Metal study export via Core", verified.trim());
    async function save_personal(source: string) {
      const parent = await mkdtemp(resolve(root, source));
      const delegated = resolve(parent, `Hrafn-${save.slice("study-save-".length)}-v2`);
      await until(s => s.study_controls.includes("study-save-confirm"), `button,${save}`);
      await until(s => s.study_controls.includes("study-save-confirm") && existsSync(delegated), `commit,${parent}`, "button,study-save-confirm");
      assert.equal(verify(delegated), verified);
      await until(s => s.study_controls.includes(save), "button,study-save-cancel");
      console.log("Verified Personal study export", source);
    }
    await until(s => s.study_controls.includes(delegate), "button,personal-session");
    const today = await until(s => s.study_controls.some(id => id.startsWith("study-today-")), "button,personal-today");
    const source = today.study_controls.find(id => id.startsWith("study-today-"));
    await until(s => s.active_scope === "general" && s.study_controls.includes("study-analysis-start"), `button,${source}`);
    await save_personal("today");
    await until(s => s.study_controls.includes(delegate), "button,study-analysis-back", "button,today-close");
    await until(s => s.active_scope === "general" && s.study_controls.includes("study-analysis-start"), `button,${delegate}`);
    await save_personal("citation");
    await until(s => s.active_scope === "general" && s.study_controls.includes("study-analysis-cancel"),
      `commit,${question}`, "button,study-analysis-start");
    child.stdin.end();
    assert.deepEqual(await exit, [0, null]);
  } finally {
    child.kill();
    await rm(root, { recursive: true, force: true });
  }
}

async function request_study_model_for_tests(request: string) {
  const { send_messages } = await import("../../src/adapters/llm/messages.js");
  const { ANTHROPIC_API_KEY: api_key, ANTHROPIC_BASE_URL: base_url, LLM_MODEL: model } = process.env;
  assert.ok(api_key && base_url && model);
  const endpoint = new URL(base_url);
  assert.ok(endpoint.protocol === "https:" || (endpoint.protocol === "http:"
    && ["127.0.0.1", "localhost", "[::1]"].includes(endpoint.hostname)));
  const selection = { protocol: "messages" as const, model, base_url, credential_ref: randomUUID(), timeout_ms: 80000, max_tokens: 16384 };
  const body = JSON.stringify({ ...JSON.parse(request), model, stream: false, max_tokens: selection.max_tokens });
  const result = await send_messages({ base_url, api_key }, selection, body, "session", new AbortController().signal);
  assert.equal(result.kind, "reply");
  if (result.kind !== "reply") throw new Error("Model unavailable");
  return result.reply;
}

test("Study analysis binds Session replies, survives Core interruption and fences revoked or replaced runs", { timeout: 180000 }, async t => {
  const { execFileSync } = await import("node:child_process");
  const fixture = JSON.parse(execFileSync("/usr/bin/python3", ["-SB", "-c",
    "import json, test_study_evidence as ev; print(json.dumps(ev.fixture()))"],
  { cwd: new URL("../../ops/", import.meta.url), env: {}, encoding: "utf8" }));
  const real_model = process.env.STUDY_MODEL_LIVE === "1";
  const remote_python = process.env.STUDY_PYTHON_LIVE === "1";
  const live = remote_python || process.env.STUDY_PYTHON_LOCAL === "1";
  const { app, create, next, requests, db, restart, agent, start_agent } = await setup(t, true, "src/bootstrap/role-process.ts", {
    HRAFN_STUDY_PYTHON: remote_python ? "omarchy" : "local-linux",
  }, real_model ? 90000 : 6500);
  const { annotation_index, instrument, interval, as_of_ms, ...rectangle } = fixture.selection;
  const session = await create("Analysis", randomUUID(), { text: "研究这段走势", discussion: {
    venue: "hyperliquid", network: "MAINNET", instrument_type: "perpetual", instrument, interval, as_of_ms, annotations: [rectangle] } });
  const { session_ref, event_ref: task_ref } = session;
  const tool = await next(0);
  begin(tool);
  tool.end(message_start() + block_start(0, { type: "tool_use", id: "study", name: "start_market_study", input: {} })
    + block_delta(0, { type: "input_json_delta", partial_json: JSON.stringify({ annotation_index, instruments: [instrument],
      lookback_days: 21, include_volume: false }) }) + block_stop(0) + stop("tool_use"));
  function answer(response: ServerResponse, text: string) {
    begin(response);
    response.end(start_text() + text_delta(0, text) + block_stop(0) + stop());
  }
  answer(await next(1), "已发起研究");
  await wait_for_snapshot(session.read, s => s.state === "reply");
  await wait_for_for_tests(() => db.prepare("SELECT status FROM market_studies").get()?.status === "failed");
  const path = `/v1/sessions/${session_ref}/studies/${task_ref}/analysis`;
  const post = (body: object) => app.api(path, { method: "POST", body });
  const read = () => app.api(`${path}?revision=2`);
  const export_path = path.replace(/\/analysis$/, "/export");
  const export_url = (revision: number, run_ref?: string) => `${export_path}?revision=${revision}${run_ref ? `&run_ref=${run_ref}` : ""}`;
  const start = { revision: 2, run_ref: randomUUID(), action: "start", question: "统计样本数" };
  assert.equal((await post({ ...start, revision: 1 })).status, 409);
  study_operations.change_market_study.run(db, { session_ref, task_ref, change: { action: "retry", expected_revision: 1 } });
  assert.equal(study_operations.next_market_study.run(db, undefined)?.study.revision, 2);
  assert.ok(study_operations.advance_market_study.run(db, { task_ref, revision: 2, status: "completed", completed_pages: 2,
    total_pages: 2, summary: fixture.study.summary, artifact_json: JSON.stringify({ ...fixture.artifact, task_ref }) }));
  assert.equal((await app.api(export_path)).status, 400);
  assert.equal((await app.api(`${export_url(2)}&revision=2`)).status, 400);
  assert.equal((await app.api(`${export_url(2)}&run_ref=invalid`)).status, 400);
  assert.equal((await app.api(export_url(2), { authorized: false })).status, 401);
  assert.equal((await app.api(export_url(2).replace(session_ref, randomUUID()))).status, 404);
  assert.equal((await app.api(export_url(1))).status, 409);
  const export_response = z.looseObject({ evidence: z.unknown(), analysis: z.unknown() });
  const original_export = export_response.parse(await (await app.api(export_url(2))).json());
  assert.partialDeepStrictEqual(original_export, { session_ref, analysis: null, evidence: { study: { task_ref, revision: 2 },
    artifact: { ...fixture.artifact, task_ref } } });
  const directory = `${app.db}.study-export`;
  const command = ["-SB", "study_files.py"];
  const cwd = new URL("../../ops/", import.meta.url);
  const exported = execFileSync("/usr/bin/python3", [...command, "export", "--session", session_ref, "--task", task_ref,
    "--revision", "2", "--out", directory], { cwd, env: { API_PORT: String(app.port), API_AUTH_TOKEN: app.token }, encoding: "utf8" });
  const manifest_sha = z.hash("sha256").parse(exported.trim().split(" ").at(-1));
  const verified = execFileSync("/usr/bin/python3", [...command, "verify", directory, "--sha256", manifest_sha],
    { cwd, env: {}, encoding: "utf8" });
  assert.ok(verified.includes(manifest_sha));
  assert.equal((await app.api(path)).status, 400);
  assert.equal((await app.api(`${path}?revision=2&revision=2`)).status, 400);
  assert.equal((await app.api(`${path}?revision=2`, { authorized: false })).status, 401);
  assert.equal((await app.api(path.replace(session_ref, randomUUID()) + "?revision=2")).status, 404);
  assert.partialDeepStrictEqual(await (await read()).json(), { analysis: null });
  assert.equal((await post({ ...start, question: " " })).status, 400);
  const id = randomUUID();
  const personal_input = await app.api("/v1/messages?scope=general", { method: "POST", id, body: { text: "查看研究来源" } });
  const { event_ref: source_ref } = z.object({ event_ref: z.uuid() }).parse(await personal_input.json());
  answer(await next(2), `研究来源 ${task_ref}`);
  await wait_for_snapshot(async () => reply.parse(await (await app.api(`/v1/results/${id}?scope=general&progress=1`)).json()), s => s.state === "reply");
  const { session_ref: personal_ref } = z.object({ session_ref: z.uuid() }).parse(await (await app.api("/v1/personal/messages?limit=1")).json());
  const personal = { personal_ref, source_ref, expected_run_ref: null };
  const delegated = (source = source_ref) => app.api(`${path}?revision=2&personal_ref=${personal_ref}&source_ref=${source}`);
  for (const source of [source_ref, "today"]) {
    assert.partialDeepStrictEqual(await (await delegated(source)).json(), { study: { task_ref, revision: 2 }, analysis: null });
  }
  assert.equal((await delegated(randomUUID())).status, 404);
  const delegated_export = (source: string) => app.api(`${export_url(2)}&personal_ref=${personal_ref}&source_ref=${source}`);
  assert.deepEqual(await (await delegated_export(source_ref)).json(), original_export);
  assert.equal((await delegated_export(randomUUID())).status, 404);
  assert.equal((await post({ ...start, personal, revision: 1 })).status, 404);
  assert.equal((await post({ ...start, personal: { ...personal, personal_ref: randomUUID() } })).status, 404);
  assert.equal((await post({ ...start, personal: { ...personal, source_ref: randomUUID() } })).status, 404);
  assert.equal(db.prepare("SELECT count(*) n FROM study_analyses").get()?.n, 0);
  if (process.env.HRAFN_REPLAY_PERSONAL_ANALYSIS === "1") {
    await start_personal_analysis_for_tests(app, session_ref, source_ref, start.question);
    start.run_ref = z.uuid().parse(db.prepare("SELECT run_ref FROM study_analyses").get()?.run_ref) as typeof start.run_ref;
  } else {
    assert.equal((await post({ ...start, personal })).status, 200);
  }
  assert.equal((await post({ ...start, personal })).status, 200);
  assert.equal((await post({ ...start, personal, run_ref: randomUUID() })).status, 409);
  assert.partialDeepStrictEqual(await (await delegated()).json(), { analysis: { run_ref: start.run_ref, question: start.question } });
  const held = await next(3);
  const first_model = JSON.parse(requests[3]!.request);
  assert.deepEqual(first_model.tools, []);
  assert.match(first_model.system, /verified runner report establishes execution and its backend/);
  assert.equal(first_model.messages.length, 1);
  const generation_source = JSON.parse(first_model.messages[0].content);
  assert.deepEqual(Object.keys(generation_source), ["study_analysis"]);
  assert.deepEqual(generation_source.study_analysis, { task_ref, session_ref, revision: 2, run_ref: start.run_ref,
    question: start.question, original_study_request: "研究这段走势", evidence_sha256: z.hash("sha256").parse(generation_source.study_analysis.evidence_sha256) });
  assert.equal((await post({ ...start, question: "different" })).status, 409);
  const followup = randomUUID();
  const question = "研究继续，先解释一下什么是成交量";
  assert.equal((await app.api(`/v1/messages?scope=${session.scope}`, {
    method: "POST", id: followup, body: { text: question },
  })).status, 201);
  let cursor = 4;
  async function answer_with_model_for_tests(response: ServerResponse) {
    for (;;) {
      const result = await request_study_model_for_tests(requests[cursor - 1]!.request);
      response.writeHead(200, { "content-type": "application/json" }).end(result.response_json);
      if (!result.tools.length || result.tools.some(tool => tool.tool_name === "record_input_processing")) return;
      response = await next(cursor++);
    }
  }
  function use_tool(response: ServerResponse, name: string, args: object) {
    const id = randomUUID();
    begin(response);
    response.end(message_start() + block_start(0, { type: "tool_use", id, name, input: {} })
      + block_delta(0, { type: "input_json_delta", partial_json: JSON.stringify(args) }) + block_stop(0) + stop("tool_use"));
    return id;
  }
  async function send_recall(scope = session.scope, text = "刚才的统计跑完了吗，样本数与结果是什么？依据呢？") {
    const id = randomUUID();
    const posted = await app.api(`/v1/messages?scope=${scope}`, { method: "POST", id, body: { text } });
    assert.equal(posted.status, 201);
    const { event_ref } = z.object({ event_ref: z.uuid() }).parse(await posted.json());
    const initial = await next(cursor++);
    const initial_request = requests[cursor - 1]!.request;
    assert.match(initial_request, /read_study_analysis/);
    const context = JSON.parse(JSON.parse(initial_request).messages[0].content);
    assert.partialDeepStrictEqual(context.inputs.filter((i: { active: boolean }) => i.active), [{ input_ref: event_ref }]);
    const read = async () => reply.parse(await (await app.api(`/v1/results/${id}?scope=${scope}&progress=1`)).json());
    return { event_ref, initial, initial_request, read };
  }
  async function read_analysis(response: ServerResponse, args: object) {
    const id = use_tool(response, "read_study_analysis", args);
    const following = await next(cursor++);
    const request = requests[cursor - 1]!.request;
    const receipts = JSON.parse(request).messages.flatMap((message: { content: unknown }) =>
      Array.isArray(message.content) ? message.content : []).filter((block: { type: string; tool_use_id?: string }) =>
        block.type === "tool_result" && block.tool_use_id === id);
    assert.equal(receipts.length, 1, "Expected exactly the current analysis lookup receipt");
    const [result] = receipts;
    return { following, request, result: result.is_error ? null : study_analysis_read_result.parse(JSON.parse(result.content)) };
  }
  async function check_analysis(args: object, expected: object | null, scope = session.scope) {
    const turn = await send_recall(scope);
    const { following, result } = await read_analysis(turn.initial, args);
    if (expected === null) assert.equal(result, null);
    else assert.partialDeepStrictEqual(result, expected);
    answer(following, "已核对该运行的可见状态。");
    await wait_for_snapshot(turn.read, s => s.state === "reply");
  }
  const foreground = await next(cursor++);
  assert.equal(held.destroyed, false);
  assert.ok(requests[4]!.request.includes(question));
  assert.ok(!requests[4]!.request.includes(start.question));
  if (real_model) await answer_with_model_for_tests(foreground);
  else answer(foreground, "成交量是一定时间内的成交数量。");
  const followup_url = `/v1/results/${followup}?scope=${session.scope}&progress=1`;
  await wait_for_snapshot(async () => reply.parse(await (await app.api(followup_url)).json()), s => s.state === "reply");
  assert.equal(held.destroyed, false);
  assert.partialDeepStrictEqual(await (await delegated()).json(), { analysis: { status: "generating", run_ref: start.run_ref } });
  assert.equal(requests.length, cursor);
  const exact = (run_ref: string) => ({ task_ref, revision: 2, run_ref });
  await check_analysis(exact(start.run_ref), { analysis: { status: "generating", report: null } });
  await check_analysis({ task_ref, revision: 1 }, { study: { status: "failed" }, analysis: null });
  const cancel = { action: "cancel", revision: 2, run_ref: start.run_ref };
  for (let i = 0; i < 2; i++) assert.partialDeepStrictEqual(await (await post(cancel)).json(), { analysis: { status: "cancelled" } });
  await wait_for_for_tests(() => held.destroyed);
  const retry = { ...start, run_ref: randomUUID(), question: "再按币种统计" };
  assert.equal((await post({ ...retry, personal: { ...personal, source_ref: "today", expected_run_ref: start.run_ref } })).status, 200);
  const invalid = await next(cursor++);
  answer(invalid, "```python\npass\n```\n```python\npass\n```");
  const status = () => db.prepare("SELECT status FROM study_analyses ORDER BY rowid DESC LIMIT 1").get()?.status;
  await wait_for_for_tests(() => status() === "failed");
  assert.partialDeepStrictEqual(await (await read()).json(), { analysis: { code: null, result: null } });
  const history = (id: string, revision = 2) => app.api(`${path}?revision=${revision}&run_ref=${id}`);
  assert.equal((await history("bad")).status, 400);
  assert.equal((await history(start.run_ref, 1)).status, 404);
  assert.equal((await history(randomUUID())).status, 404);
  assert.equal((await app.api(export_url(1, retry.run_ref))).status, 404);
  assert.equal((await app.api(export_url(2, randomUUID()))).status, 404);
  assert.equal((await app.api(export_url(2, retry.run_ref))).status, 409);
  assert.equal((await app.api(export_url(2, start.run_ref))).status, 409);
  assert.partialDeepStrictEqual(await (await history(start.run_ref)).json(), { analysis: {
    question: start.question, status: "cancelled", previous_run_ref: null } });
  const failed = await (await history(retry.run_ref)).json();
  assert.partialDeepStrictEqual(failed, { analysis: { status: "failed", question: retry.question,
    previous_run_ref: start.run_ref, error: "未能提取分析代码。请调整问题，要求只返回一个完整的 Python 代码块。" } });
  await check_analysis(exact(start.run_ref), { analysis: { status: "cancelled", report: null } });
  await check_analysis(exact(retry.run_ref), { analysis: { status: "failed", report: null } });
  const final = { ...start, run_ref: randomUUID(), question: "改成只计第一个币种 bars 的总数，输出 JSON 对象，键名 samples", expected_run_ref: retry.run_ref };
  assert.equal((await post(final)).status, 200);
  const response = await next(cursor++);
  assert.partialDeepStrictEqual(await (await post(start)).json(), { analysis: { run_ref: start.run_ref, status: "cancelled" } });
  assert.partialDeepStrictEqual(await (await post(final)).json(), { analysis: { run_ref: final.run_ref, status: "generating" } });
  const code = 'import sys,json\nprint(json.dumps({"samples":len(json.load(sys.stdin)["series"][0]["bars"])}))\n';
  // Keep the provider response open until a newer ordinary turn has committed.
  // The original request must still be usable without a second generation.
  const study_request = requests[cursor - 1]!.request;
  const final_source = JSON.parse(JSON.parse(study_request).messages[0].content).study_analysis;
  assert.deepEqual(final_source, { ...generation_source.study_analysis, run_ref: final.run_ref, question: final.question });
  assert.ok(!study_request.includes(retry.question));
  assert.ok(!study_request.includes(question));
  const generated_reply = real_model ? request_study_model_for_tests(study_request) : undefined;
  generated_reply?.catch(() => {}); // Propagate the provider failure when joining after the foreground turn.
  const interjection = randomUUID();
  const interjection_url = `/v1/results/${interjection}?scope=${session.scope}&progress=1`;
  assert.equal((await app.api(`/v1/messages?scope=${session.scope}`, {
    method: "POST", id: interjection, body: { text: "不用改研究。解释一下什么是收盘价？" },
  })).status, 201);
  const interjection_response = await next(cursor++);
  assert.equal(response.destroyed, false);
  assert.ok(!requests[cursor - 1]!.request.includes(final.question));
  if (real_model) await answer_with_model_for_tests(interjection_response);
  else answer(interjection_response, "收盘价是该周期最后一笔成交的价格。");
  await wait_for_snapshot(async () => reply.parse(await (await app.api(interjection_url)).json()), s => s.state === "reply");
  assert.equal(status(), "generating");
  if (generated_reply) response.writeHead(200, { "content-type": "application/json" }).end((await generated_reply).response_json);
  else answer(response, "```python\n" + code + "```");
  // Crash after the Session has durably replied, while the analysis is still awaiting that receipt.
  const receipt = db.prepare("SELECT request_id,event_ref FROM study_analyses WHERE run_ref=?").get(final.run_ref)!;
  const progress = `/v1/results/${receipt.request_id}?scope=${session.scope}&progress=1`;
  const committed = await wait_for_snapshot(async () => reply.parse(await (await app.api(progress)).json()), s => s.state === "reply");
  assert.equal(committed.event_ref, receipt.event_ref);
  for (const route of [`/v1/sessions/${session_ref}/messages?limit=50`, `/v1/sessions/${session_ref}/review`, "/v1/personal/memory?q=python"]) {
    const page = await app.api(route);
    assert.equal(page.status, 200, route);
    assert.ok(!(await page.text()).includes(String(receipt.event_ref)), route);
  }
  const original = await app.api(`/v1/personal/memory/source?event_ref=${task_ref}`);
  assert.equal(original.status, 200);
  assert.partialDeepStrictEqual(await original.json(), { event_ref: task_ref, text: "研究这段走势" });
  assert.equal((await app.api(`/v1/personal/memory/source?event_ref=${receipt.event_ref}`)).status, 404);
  if (!real_model) assert.equal(committed.text, "```python\n" + code + "```");
  assert.equal(status(), "generating");
  await restart();
  await wait_for_for_tests(() => ["completed", "failed"].includes(String(status())), 15000);
  const result = z.looseObject({ analysis: z.looseObject({ run_ref: z.uuid() }) }).parse(await (await read()).json());
  assert.partialDeepStrictEqual(result, { analysis: { run_ref: final.run_ref, revision: 2, question: final.question } });
  const generated = z.object({ analysis: z.object({ code: z.string().min(1) }) }).parse(result).analysis.code;
  assert.ok(committed.text?.includes(generated.trim()));
  if (!real_model) assert.equal(generated, code);
  else t.diagnostic("Verified live model replies for foreground question and study code generation");
  if (process.platform !== "linux" && !live) assert.equal(status(), "failed");
  if (live || status() === "completed") {
    assert.partialDeepStrictEqual(result, { analysis: { status: "completed", result: { result: { samples: 21 },
      source: { task_ref, revision: 2 }, backend: remote_python ? "omarchy/bwrap+seccomp" : "local/bwrap+seccomp" } } });
    const digest = z.hash("sha256");
    const { analysis: { result: report } } = z.object({ analysis: z.object({ result: z.object({
      script_sha256: digest, input_sha256: digest, worker_sha256: digest, sha256: digest,
    }) }) }).parse(result);
    t.diagnostic(`Verified 21 bars in Bubblewrap with seccomp. ${JSON.stringify(report)}`);
    const saved_export = export_response.extend({ analysis: z.looseObject({ result_json: z.string() }) })
      .parse(await (await app.api(export_url(2, final.run_ref))).json());
    assert.partialDeepStrictEqual(saved_export, { evidence: original_export.evidence,
      analysis: { run_ref: final.run_ref, revision: 2, code: generated } });
    assert.partialDeepStrictEqual(result, { analysis: { result: JSON.parse(saved_export.analysis.result_json) } });
    await restart("SIGTERM");
    assert.deepEqual(await (await app.api(export_url(2, final.run_ref))).json(), saved_export);
    assert.deepEqual(await (await read()).json(), result);
  } else {
    assert.partialDeepStrictEqual(result, { analysis: { status: "failed", result: null } });
  }
  agent.child.kill("SIGTERM");
  await agent.finished;
  start_agent();
  const primary = await send_recall();
  assert.doesNotMatch(primary.initial_request, /print\(json|"samples":21/);
  const primary_expected = status();
  if (real_model && primary_expected === "completed") {
    await answer_with_model_for_tests(primary.initial);
  } else {
    use_tool(primary.initial, "tool_search", { query: "Python 统计" });
    const discovered = await next(cursor++);
    const [search] = JSON.parse(requests[cursor - 1]!.request).messages.at(-1).content;
    assert.deepEqual(JSON.parse(search.content).matches.map((match: { name: string }) => match.name), ["read_study_analysis"]);
    const recent = await read_analysis(discovered, {});
    assert.ok(recent.result?.view === "recent");
    assert.partialDeepStrictEqual(recent.result.runs[0], { study: { task_ref, revision: 2 }, analysis: { run_ref: final.run_ref } });
    const matched = await read_analysis(recent.following, exact(final.run_ref));
    assert.partialDeepStrictEqual(matched.result, { analysis: { status: primary_expected } });
    answer(matched.following, primary_expected === "completed" ? "已执行，样本数为 21 根。" : "执行失败，没有结果。");
  }
  const primary_reply = await wait_for_snapshot(primary.read, s => s.state === "reply");
  const lookup_progress = primary_reply.progress.tools.map(tool => z.strictObject({
    tool_call_ref: z.uuid(), tool_name: z.string(), label: z.string(), status: z.string(),
    started_at_ms: z.int(), finished_at_ms: z.int().nullable(),
  }).parse(tool)).filter(tool => tool.tool_name === "read_study_analysis");
  const lookup_ids = db.prepare(`SELECT id FROM tool_calls WHERE input_id=? AND tool_name='read_study_analysis'
    AND canonical_call_id IS NULL ORDER BY created_at, id`).all(primary.event_ref).map(row => row.id);
  assert.ok(lookup_ids.length > 0);
  assert.deepEqual(lookup_progress.map(tool => tool.tool_call_ref), lookup_ids);
  assert.ok(lookup_progress.every(tool => tool.label === "读取已保存的研究分析"));
  assert.ok(lookup_progress.some(tool => tool.status === "succeeded" && tool.finished_at_ms !== null));
  const recalls = db.prepare(`SELECT result_json FROM tool_calls WHERE input_id=? AND tool_name='read_study_analysis'
    AND status='succeeded' ORDER BY rowid`).all(primary.event_ref).map(row => study_analysis_read_result.parse(JSON.parse(String(row.result_json))));
  const matching = recalls.find(item => item.view === "study" && item.analysis?.run_ref === final.run_ref);
  assert.ok(matching?.view === "study");
  assert.equal(matching.analysis?.status, primary_expected);
  if (primary_expected === "completed") {
    const report = matching.analysis?.report;
    assert.ok(report);
    assert.deepEqual(JSON.parse(report.result_page.text), { samples: 21 });
    assert.partialDeepStrictEqual(matching, { study: { study_receipt_ref: db.prepare("SELECT tool_call_id FROM market_studies WHERE task_ref=? AND revision=2").get(task_ref)?.tool_call_id },
      analysis: { analysis_input_ref: receipt.event_ref, report: { retrospective: true, candle_coverage: [{ instrument, bars: 21,
        first_open_ms: fixture.artifact.results[0].data.pages[0].candles[0].open_time_ms,
        last_close_ms: fixture.artifact.results[0].data.pages[0].source_time_ms }] } } });
    assert.match(primary_reply.text ?? "", /21|二十一/);
    // Simulate an incomplete stored report in this temporary database and roll the fault back.
    db.exec("SAVEPOINT missing_report");
    try {
      db.exec("DROP TRIGGER study_analyses_guard");
      db.prepare("UPDATE study_analyses SET result_json='{}' WHERE run_ref=?").run(final.run_ref);
      assert.partialDeepStrictEqual(read_session_study_analysis(db, session_ref, exact(final.run_ref)),
        { analysis: { status: "completed", report: null } });
    } finally {
      db.exec("ROLLBACK TO missing_report; RELEASE missing_report");
    }
    t.diagnostic(`Verified saved analysis in the original Session after Core and Agent restarts: ${primary_reply.text}`);
  } else assert.equal(matching.analysis?.report, null);
  const evidence_path = process.env.HRAFN_STUDY_RECALL_EVIDENCE;
  if (evidence_path) writeFileSync(evidence_path, JSON.stringify({ question: "刚才的统计跑完了吗，样本数与结果是什么？依据呢？",
    model: real_model ? process.env.LLM_MODEL : model, session_ref, input_ref: primary.event_ref, reply: primary_reply.text,
    reads: recalls, source: original_export.evidence, desktop_analysis: result.analysis }, null, 2), { flag: "wx", mode: 0o600 });

  const foreign = await create("Another study Session", randomUUID());
  answer(await next(cursor++), "这是另一会话。");
  await wait_for_snapshot(foreign.read, s => s.state === "reply");
  await check_analysis({}, { view: "recent", runs: [] }, foreign.scope);
  await check_analysis({ query: "第一个币种 SAMPLES" }, { view: "recent", runs: [] }, foreign.scope);
  await check_analysis(exact(final.run_ref), null, foreign.scope);
  await check_analysis(exact(randomUUID()), null);
  assert.throws(() => db.prepare("DELETE FROM study_analyses WHERE run_ref=?").run(final.run_ref), /cannot delete analysis/);
  assert.throws(() => db.prepare("UPDATE study_analyses SET question='changed' WHERE run_ref=?").run(final.run_ref),
    /immutable analysis identity or outcome/);
  assert.equal(requests.length, cursor);
  assert.equal(db.prepare("SELECT count(*) n FROM study_analyses WHERE event_ref IS NOT NULL").get()?.n, 3);
  assert.partialDeepStrictEqual(await (await app.api(`${path}?revision=1`)).json(), { analysis: null });
  if (live) {
    const slow = { ...start, run_ref: randomUUID() };
    assert.equal((await post(slow)).status, 200);
    answer(await next(cursor++), "```python\nimport time\ntime.sleep(5)\nprint('{}')\n```");
    await wait_for_for_tests(() => status() === "running");
    await delay(500);
    assert.partialDeepStrictEqual(await (await post({ ...cancel, run_ref: slow.run_ref })).json(),
      { analysis: { status: "cancelled", result: null } });
  }
  const truncated = { ...start, run_ref: randomUUID(), question: "研究生成失败的归属" };
  assert.equal((await post(truncated)).status, 200);
  for (let attempt = 0; attempt <= 10; attempt++) {
    const truncated_model = await next(cursor++);
    assert.equal(status(), "generating");
    if (attempt) assert.ok(requests[cursor - 1]!.request.includes(`partial code ${attempt - 1}`));
    begin(truncated_model);
    truncated_model.end(start_text() + text_delta(0, `partial code ${attempt}`) + block_stop(0) + stop("max_tokens"));
  }
  await wait_for_for_tests(() => status() === "failed");
  assert.partialDeepStrictEqual(await (await history(truncated.run_ref)).json(), { analysis: { status: "failed", code: null, result: null,
    error: "原会话未能生成分析代码。请重试此研究分析。" } });
  assert.partialDeepStrictEqual(db.prepare(`SELECT e.semantic_status,e.processing_json->>'kind' disposition
    FROM study_analyses a JOIN inbox_events e ON e.id=a.event_ref WHERE a.run_ref=?`).get(truncated.run_ref),
    { semantic_status: "processed", disposition: "withdrawn_text" });
  const normal = randomUUID();
  assert.equal((await app.api(`/v1/messages?scope=${session.scope}`, { method: "POST", id: normal, body: { text: "解释成交量" } })).status, 201);
  const normal_model = await next(cursor++);
  assert.ok(!requests[cursor - 1]!.request.includes(truncated.question));
  answer(normal_model, "成交量是所选周期内的成交数量。");
  await wait_for_snapshot(async () => reply.parse(await (await app.api(`/v1/results/${normal}?scope=${session.scope}&progress=1`)).json()),
    s => s.state === "reply");
  t.diagnostic("Truncated generation failed only its analysis, retired the internal input and left foreground dialogue usable");

  const replacement = { ...start, run_ref: randomUUID() };
  assert.partialDeepStrictEqual(await (await post(replacement)).json(), { analysis: { code: null, result: null, status: "queued" } });
  const replaced = await next(cursor++);
  const updated = { ...replacement, run_ref: randomUUID(), expected_run_ref: replacement.run_ref,
    question: "只统计完整样本，每三根 K 线为一组，不重叠" };
  assert.equal((await post(updated)).status, 200);
  await wait_for_for_tests(() => replaced.destroyed);
  assert.partialDeepStrictEqual(await (await post(replacement)).json(), { analysis: { status: "cancelled" } });
  assert.deepEqual(await (await post(final)).json(), result);
  for (const expected_run_ref of [null, final.run_ref, replacement.run_ref]) {
    assert.equal((await post({ ...updated, run_ref: randomUUID(), expected_run_ref })).status, 409);
  }
  assert.deepEqual(await (await history(final.run_ref)).json(), result);
  assert.deepEqual(await (await history(retry.run_ref)).json(), failed);
  const previous = `${path}?revision=2&run_ref=${final.run_ref}&personal_ref=${personal_ref}&source_ref=`;
  assert.partialDeepStrictEqual(await (await app.api(previous + source_ref)).json(), result);
  assert.equal((await app.api(previous + randomUUID())).status, 404);
  const revoke_ref = live ? randomUUID() : updated.run_ref;
  if (live) {
    const revised = 'import sys,json\nbars=json.load(sys.stdin)["series"][0]["bars"]\nprint(json.dumps({"coverage":"🧪"*6000,"complete_samples":len(bars)//3},ensure_ascii=False))\n';
    answer(await next(cursor++), "```python\n" + revised + "```");
    await wait_for_for_tests(() => status() === "completed", 15000);
    const latest = await (await read()).json();
    assert.partialDeepStrictEqual(latest, { analysis: { run_ref: updated.run_ref,
      previous_run_ref: replacement.run_ref, question: updated.question, code: revised,
      result: { result: { complete_samples: 7 }, source: { task_ref, revision: 2 } } } });
    const digest = z.hash("sha256");
    const provenance = z.object({ analysis: z.object({ result: z.object({ source: z.object({ evidence_sha256: digest }),
      input_sha256: digest, script_sha256: digest, sha256: digest }) }) });
    const original = provenance.parse(result).analysis.result;
    const current = provenance.parse(latest).analysis.result;
    assert.deepEqual(current.source, original.source);
    assert.equal(current.input_sha256, original.input_sha256);
    assert.notEqual(current.script_sha256, original.script_sha256);
    assert.notEqual(current.sha256, original.sha256);
    const paged = await send_recall(session.scope, "按每三根 K 线分组的完整统计是什么？");
    const first_page = await read_analysis(paged.initial, exact(updated.run_ref));
    assert.ok(first_page.result?.view === "study");
    const first_result = first_page.result.analysis?.report?.result_page;
    assert.ok(first_result?.next_offset && first_result.text.isWellFormed());
    assert.equal(first_result.end, first_result.next_offset);
    const last_page = await read_analysis(first_page.following, { ...exact(updated.run_ref), offset: first_result.next_offset });
    assert.ok(last_page.result?.view === "study");
    const last_result = last_page.result.analysis?.report?.result_page;
    assert.ok(last_result && last_result.text.isWellFormed());
    assert.equal(last_result.start, first_result.end);
    assert.equal(last_result.end, first_result.total);
    assert.equal(last_result.next_offset, null);
    const saved_payload = z.object({ analysis: z.object({ result: z.object({ result: z.record(z.string(), z.unknown()) }) }) });
    assert.deepEqual(JSON.parse(first_result.text + last_result.text), saved_payload.parse(latest).analysis.result.result);
    answer(last_page.following, "完整分组为 7 组。");
    await wait_for_snapshot(paged.read, s => s.state === "reply");
    t.diagnostic("Verified 21 bars and 7 groups with identical evidence, distinct reports and two contiguous Unicode-safe result pages");
    assert.deepEqual(await (await history(final.run_ref)).json(), result);
    assert.equal((await post({ ...updated, run_ref: revoke_ref, expected_run_ref: updated.run_ref })).status, 200);
  }
  const superseded = await next(cursor++);
  assert.partialDeepStrictEqual(await (await read()).json(), { analysis: { run_ref: revoke_ref, result: null } });
  const recent = read_session_study_analysis(db, session_ref, {});
  assert.ok(recent?.view === "recent" && recent.more && recent.runs.length === 3);
  assert.ok(recent.runs.every(({ analysis }) => analysis.run_ref !== final.run_ref));
  const query = "第一个币种 SAMPLES";
  await check_analysis({ query }, { view: "recent", lookup: { query }, more: false,
    runs: [{ study: { task_ref, revision: 2 }, analysis: { run_ref: final.run_ref } }] });
  await check_analysis({ query: "第一个币种 unmatched" }, { view: "recent", more: false, runs: [] });
  const lookup_id = randomUUID();
  const lookup = await app.api(`/v1/messages?scope=${session.scope}`, { method: "POST", id: lookup_id, body: { text: "选区研究结果？" } });
  assert.equal(lookup.status, 201);
  const { event_ref: lookup_ref } = z.object({ event_ref: z.uuid() }).parse(await lookup.json());
  const lookup_model = await next(cursor++);
  const lookup_request = JSON.parse(requests[cursor - 1]!.request);
  assert.match(lookup_request.system, /original_request quotes the user's aim/);
  assert.match(lookup_request.tools.find((tool: { name: string }) => tool.name === "read_market_studies").description,
    /Core supplies the options, status and findings/);
  begin(lookup_model);
  lookup_model.end(message_start() + block_start(0, { type: "tool_use", id: "lookup", name: "read_market_studies", input: {} })
    + block_delta(0, { type: "input_json_delta", partial_json: JSON.stringify({ task_ref }) }) + block_stop(0) + stop("tool_use"));
  const stale_answer = await next(cursor++);
  const stale_request = requests[cursor - 1]!.request;
  const [lookup_result] = JSON.parse(stale_request).messages.at(-1).content;
  assert.equal(lookup_result.tool_use_id, "lookup");
  assert.partialDeepStrictEqual(JSON.parse(lookup_result.content), { studies: [{ task_ref, revision: 2, status: "completed",
    original_request: "研究这段走势", summary: fixture.study.summary }] });
  assert.ok(is_model_session_context_current(db, session_ref, lookup_ref, stale_request));
  const revised = await app.api(path.replace(/\/analysis$/, ""), { method: "POST",
    body: { action: "update", expected_revision: 2, lookback_days: 22 } });
  assert.equal(revised.status, 200);
  assert.partialDeepStrictEqual(await revised.json(), { study: { revision: 3 } });
  assert.ok(!is_model_session_context_current(db, session_ref, lookup_ref, stale_request));
  answer(stale_answer, "过期的研究结果");
  answer(superseded, "```python\n" + code + "```");
  const lookup_url = `/v1/results/${lookup_id}?scope=${session.scope}&progress=1`;
  // The invalidated answer was refused. Core can still regenerate for this input
  // from a fresh view. End that request explicitly instead of timing out every retry.
  const regenerated = await next(cursor++);
  const fresh = requests[cursor - 1]!.request;
  const active_inputs = JSON.parse(JSON.parse(fresh).messages[0].content).inputs;
  assert.deepEqual(active_inputs.filter((i: { active: boolean }) => i.active)
    .map((i: { input_ref: string }) => i.input_ref), [lookup_ref]);
  assert.ok(is_model_session_context_current(db, session_ref, lookup_ref, fresh));
  assert.doesNotMatch(fresh, /过期的研究结果/);
  assert.equal(fresh.includes(JSON.stringify(lookup_result.content)), false);
  assert.equal(db.prepare(`SELECT error_json->>'$.reason' reason FROM tool_calls
    WHERE input_id=? AND tool_name='record_input_processing' AND status='failed'`).get(lookup_ref)?.reason, "item_not_applicable");
  regenerated.writeHead(401).end();
  const withheld = await wait_for_snapshot(async () => reply.parse(await (await app.api(lookup_url)).json()), s => s.state !== "pending");
  assert.equal(withheld.state, "failed");
  assert.notEqual(withheld.text, "过期的研究结果");
  // The invalidated lookup can leave a disconnected retry in the transport queue.
  // Account for it before posting the next user input. Never consume a live request here.
  while (cursor < requests.length) {
    const abandoned = requests[cursor++]!;
    const context = JSON.parse(JSON.parse(abandoned.request).messages[0].content);
    assert.deepEqual(context.inputs.filter((i: { active: boolean }) => i.active)
      .map((i: { input_ref: string }) => i.input_ref), [lookup_ref]);
    await wait_for_for_tests(() => abandoned.response.destroyed);
    assert.doesNotMatch(abandoned.request, /过期的研究结果/);
  }
  await wait_for_for_tests(() => status() === "cancelled");
  assert.partialDeepStrictEqual(await (await history(revoke_ref)).json(), { analysis: { status: "cancelled", code: null, result: null } });
  assert.deepEqual(await (await history(final.run_ref)).json(), result);
  assert.equal((await post({ ...start, run_ref: randomUUID() })).status, 409);
  assert.deepEqual(await (await app.api(export_url(2))).json(), original_export);
  assert.equal((await app.api(export_url(3, final.run_ref))).status, 404);
  assert.equal((await app.api(export_url(3))).status, 409);
  const in_flight = await send_recall();
  const stale_analysis = await read_analysis(in_flight.initial, exact(final.run_ref));
  assert.ok(stale_analysis.result?.view === "study");
  assert.ok(is_model_session_context_current(db, session_ref, in_flight.event_ref, stale_analysis.request));
  db.prepare("UPDATE trading_sessions SET status='archived',archived_at=max(created_at,?) WHERE id=?").run(Date.now(), session_ref);
  assert.ok(!is_model_session_context_current(db, session_ref, in_flight.event_ref, stale_analysis.request));
  answer(stale_analysis.following, "这条回复引用了已经撤权的报告。");
  assert.equal(read_session_study_analysis(db, session_ref, exact(final.run_ref)), undefined);
  assert.partialDeepStrictEqual(read_session_study_analysis(db, session_ref, {}), { runs: [] });
  assert.partialDeepStrictEqual(read_session_study_analysis(db, session_ref, { query }), { runs: [] });
  assert.equal((await app.api(export_url(2))).status, 404);
  assert.equal((await app.api(export_url(2, final.run_ref))).status, 404);
  assert.equal((await delegated_export(source_ref)).status, 404);
  assert.equal((await read()).status, 404);
  assert.equal((await post(final)).status, 404);
  assert.equal((await delegated()).status, 404);
  assert.equal((await post({ ...start, personal, run_ref: randomUUID() })).status, 404);
  await wait_for_for_tests(() => status() === "cancelled");
  assert.equal((await history(final.run_ref)).status, 404);
  assert.equal((await app.api(previous + source_ref)).status, 404);
  assert.equal(db.prepare("SELECT code FROM study_analyses WHERE run_ref=?").get(revoke_ref)?.code, null);
  assert.equal((await app.api(`/v1/personal/memory/source?event_ref=${task_ref}`)).status, 404);
  for (const table of ["orders", "order_attempts"]) assert.equal(db.prepare(`SELECT count(*) n FROM ${table}`).get()?.n, 0);
  t.diagnostic("The model received the exact question and evidence for each run, with no conversation or tools. Revision 3 fenced revision 2 generation. Archival revoked historical links and Memory sources.");
});

test("Personal HTTP studies follow progress and stop disclosing results after Session archival", { timeout: 35000 }, async t => {
  const tg = await create_telegram_fixture_for_tests(t);
  const { app, create, next, requests, db, restart } = await setup(t, true, undefined, database => ({
    ...tg.env_for_database(database), HRAFN_PERSONAL_TELEGRAM: `781:${chat_id}:${user_id}`,
  }));
  const end_ms = Date.UTC(2025, 1, 1);
  const start_ms = end_ms - 7_200_000;
  const as_of_ms = end_ms + 3_600_000;
  const session = await create("Synthetic study", randomUUID(), { text: "private-trade-question", discussion: {
    venue: "hyperliquid", network: "MAINNET", instrument_type: "perpetual", instrument: "ETH", interval: "1h", as_of_ms,
    annotations: [{ kind: "rectangle", start_ms, end_ms, start_price: "2987.1", end_price: "3021.2" }] } });
  const { session_ref, event_ref: task_ref } = session;
  const options = { instruments: ["BTC"], lookback_days: 90, include_volume: true };
  const tool = await next(0);
  begin(tool);
  tool.end(message_start() + block_start(0, { type: "tool_use", id: "study", name: "start_market_study", input: {} })
    + block_delta(0, { type: "input_json_delta", partial_json: JSON.stringify({ ...options, annotation_index: 0 }) })
    + block_stop(0) + stop("tool_use"));
  function answer(response: ServerResponse, text: string) {
    begin(response);
    response.end(start_text() + text_delta(0, text) + block_stop(0) + stop());
  }
  answer(await next(1), "private-trade-reply");
  await wait_for_snapshot(session.read, s => s.state === "reply");
  // The offline runner fails without market access. Drive the retry locally, without waking it.
  await wait_for_for_tests(() => db.prepare("SELECT status FROM market_studies").get()?.status === "failed");
  study_operations.change_market_study.run(db, { session_ref, task_ref, change: { action: "retry", expected_revision: 1 } });
  assert.equal(study_operations.next_market_study.run(db, undefined)?.study.revision, 2);
  async function ask(index: number) {
    const id = randomUUID();
    const sent = await app.api("/v1/messages?scope=general", { method: "POST", id, body: { text: "有哪些正在进行和已完成的选区研究？" } });
    assert.equal(sent.status, 201);
    const { event_ref } = z.object({ event_ref: z.uuid() }).parse(await sent.json());
    const response = await next(index);
    const raw = requests[index]!.request;
    assert.doesNotMatch(raw, /private-trade|private-artifact|2987\.1|annotation_index|start_market_study|read_market_studies|record_order_confirmation/);
    const envelope = JSON.parse(JSON.parse(raw).messages.at(-1).content);
    assert.equal(envelope.input_ref, event_ref);
    const summary = personal_study_summary.parse(envelope.study_summary);
    const read = async () => reply.parse(await (await app.api(`/v1/results/${id}?scope=general&progress=1`)).json());
    return { response, read, summary, raw, event_ref };
  }
  const running = await ask(2);
  assert.equal(running.summary.studies.length, 1);
  assert.partialDeepStrictEqual(running.summary.studies[0], { ...options, session_ref, task_ref, revision: 2, status: "running",
    chart_instrument: "ETH", interval: "1h", start_ms, end_ms, as_of_ms });
  const summary = "相似样本 17 个，24 小时上涨 9 个";
  assert.ok(study_operations.advance_market_study.run(db, { task_ref, revision: 2, status: "completed", completed_pages: 2,
    total_pages: 2, summary, artifact_json: '{"raw":"private-artifact"}' }));
  assert.ok(personal_context_current(db, running.event_ref, running.raw));
  begin(running.response);
  running.response.end(message_start() + block_start(0, { type: "tool_use", id: "health", name: "get_health_status", input: {} })
    + block_stop(0) + stop("tool_use"));
  const follow_up = await next(3);
  assert.deepEqual(JSON.parse(JSON.parse(requests[3]!.request).messages[0].content).study_summary, running.summary);
  answer(follow_up, "研究快照仍在运行");
  await wait_for_snapshot(running.read, s => s.state === "reply");
  const done = await ask(4);
  assert.partialDeepStrictEqual(done.summary.studies[0], { task_ref, session_ref, summary, status: "completed", revision: 2 });
  const unrelated = randomUUID();
  answer(done.response, `${summary}，来源 ${task_ref}，重复 ${task_ref}，未知 ${unrelated}`);
  await wait_for_snapshot(done.read, s => s.state === "reply");
  const get_personal_main_for_tests = async () => {
    const response = await app.api("/v1/personal/messages?limit=1");
    return z.object({ session_ref: z.uuid() }).parse(await response.json()).session_ref;
  };
  const original = await get_personal_main_for_tests();
  const links = async () => {
    const response = await app.api(`/v1/personal/messages?limit=10&conversation=${original}`);
    assert.equal(response.status, 200);
    const page = z.object({ messages: z.array(z.object({ event_ref: z.string(), study_links: z.array(z.unknown()).optional() })) })
      .parse(await response.json());
    assert.ok(page.messages.some(m => m.event_ref === done.event_ref));
    return page.messages.filter(m => m.study_links);
  };
  const citations = await links();
  assert.deepEqual(citations, [{ event_ref: done.event_ref, study_links: [
    { session_ref, task_ref, revision: 2, instruments: options.instruments, interval: "1h", start_ms, end_ms },
  ] }]);
  const read_link = (ref: string, source = done.event_ref) => app.api(
    `/v1/sessions/${session_ref}/studies/${task_ref}?revision=2&personal_ref=${ref}&source_ref=${source}`);
  const initial = await read_link(original);
  assert.equal(initial.status, 200);
  tg.updates.push(telegram_message_for_tests(801, "/new"));
  await wait_for_for_tests(() => tg.messages.size === 1);
  const active = await get_personal_main_for_tests();
  assert.notEqual(active, original);
  assert.equal((await read_link(original)).status, 200);
  await restart("SIGTERM");
  assert.equal(await get_personal_main_for_tests(), active);
  assert.deepEqual(await links(), citations);
  assert.equal((await read_link(active)).status, 404);
  assert.equal((await read_link(original, running.event_ref)).status, 404);
  const archived = await read_link(original);
  assert.equal(archived.status, 200);
  assert.deepEqual(await archived.json(), await initial.json());
  assert.equal((await app.api("/v1/personal/main", { method: "POST", body: { archive: active, restore: original } })).status, 200);
  const held = await ask(5);
  begin(held.response);
  held.response.write(start_text() + text_delta(0, summary));
  await wait_for_snapshot(held.read, s => !!s.progress.preview);
  db.prepare("UPDATE trading_sessions SET status='archived',archived_at=max(created_at,?) WHERE id=?").run(Date.now(), session_ref);
  assert.ok(!personal_context_current(db, held.event_ref, held.raw));
  assert.deepEqual(await links(), []);
  assert.equal((await read_link(original)).status, 404);
  assert.equal((await held.read()).progress.preview, undefined);
  held.response.end(block_stop(0) + stop());
  assert.equal((await wait_for_snapshot(held.read, s => s.state !== "pending")).state, "failed");
  const revoked = await ask(6);
  assert.deepEqual(revoked.summary, { studies: [], more: [] });
  assert.doesNotMatch(revoked.raw, /相似样本 17|研究快照仍在运行/);
  answer(revoked.response, "当前可读范围内没有研究");
  await wait_for_snapshot(revoked.read, s => s.state === "reply");
});

test("Personal controls live public studies across two Sessions, Core restart and revocation", {
  skip: process.env.HRAFN_TEST_LIVE_STUDY !== "1", timeout: 180000,
}, async t => {
  // Gate market reads and publication independently. The model transport is scripted.
  const gates: { request: { startTime: number; endTime: number }; response: ServerResponse; key: string }[] = [];
  const released = new Set<string>();
  const advance = study_operations.advance_market_study.input;
  const publications: { progress: z.infer<typeof advance>; completion: z.infer<typeof advance>; response: ServerResponse }[] = [];
  let hold_publication_for: string | undefined;
  let gap_in_eth = false;
  const gate = createServer(async (req, response) => {
    const url = new URL(req.url!, "http://127.0.0.1");
    if (url.pathname === "/publish") {
      if (url.searchParams.get("task") !== hold_publication_for) { response.writeHead(204).end(); return; }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const submission = z.object({ progress: advance, completion: advance }).parse(JSON.parse(Buffer.concat(chunks).toString()));
      publications.push({ ...submission, response });
      return;
    }
    if (url.pathname === "/eth") { response.writeHead(gap_in_eth ? 202 : 204).end(); return; }
    const key = url.search;
    // A genuine transient exchange/network failure may retry the same open window.
    if (released.has(key)) { response.writeHead(204).end(); return; }
    gates.push({ request: { startTime: Number(url.searchParams.get("start")), endTime: Number(url.searchParams.get("end")) }, response, key });
  });
  gate.listen(0, "127.0.0.1");
  await once(gate, "listening");
  t.after(async () => {
    gate.closeAllConnections();
    await new Promise<void>(resolve => gate.close(() => resolve()));
  });
  const address = gate.address();
  assert.ok(address && typeof address !== "string");
  const preload = `
  import { isMainThread } from 'node:worker_threads';
  import { pathToFileURL } from 'node:url';
  if (isMainThread) {
    const loopback = 'http://127.0.0.1:${address.port}';
    const timeout = AbortSignal.timeout;
    const in_study = () => new Error().stack.split('\\n').some(frame => /at (?:async )?fetch_study_data /.test(frame));
    AbortSignal.timeout = ms => timeout(ms === 2000 && in_study() ? 90000 : ms);
    const send = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      if (url === 'https://api.hyperliquid.xyz/info' && typeof init?.body === 'string') {
        const { type, req } = JSON.parse(init.body);
        if (type === 'candleSnapshot' && req.interval === '4h' && in_study()) {
          if (req.coin === 'BTC') {
            const gate = await send(loopback + '/?start=' + req.startTime + '&end=' + req.endTime, { signal: init.signal });
            if (!gate.ok) throw Error('Study request gate failed');
          }
          if (req.coin === 'ETH') {
            const gate = await send(loopback + '/eth', { signal: init.signal });
            if (gate.status === 202) {
              const response = await send(url, init);
              if (!response.ok) return response;
              const candles = await response.json();
              const index = candles.findIndex(bar => bar.t === req.startTime + 14400000);
              if (index <= 0 || index >= candles.length - 1) throw Error('Cannot remove one interior candle');
              const [removed] = candles.splice(index, 1);
              console.log(JSON.stringify({ kind: 'study_gap_for_tests', open_time_ms: removed.t, remaining: candles.length }));
              return Response.json(candles);
            }
          }
        }
      }
      return send(url, init);
    };
    const root = pathToFileURL(process.cwd() + '/');
    const { StudyRunner } = await import(new URL('src/research/runner.ts', root));
    const run = StudyRunner.prototype.run;
    StudyRunner.prototype.run = function (signal) {
      const execute = this.db.execute;
      let progress;
      this.db.execute = async function (name, args, opts) {
        if (name !== 'advance_market_study') return execute(name, args, opts);
        if (args.status === 'running') progress = args;
        if (args.status !== 'completed') return execute(name, args, opts);
        // Hold the runner's real payload before the DB client assigns a request ID.
        // The runner passes the shutdown signal here. HTTP cancellation can still commit.
        const gate = await send(loopback + '/publish?task=' + args.task_ref, {
          method: 'POST', body: JSON.stringify({ progress, completion: args }), signal: opts,
        });
        const accepted = await execute(name, args, opts);
        if (gate.status === 202) console.log(JSON.stringify({ kind: 'study_publication_for_tests', task_ref: args.task_ref,
          revision: args.revision, accepted }));
        return accepted;
      };
      return run.call(this, signal);
    };
  }`;
  const fixture = await setup(t, true, direct_role_entry, {
    HRAFN_MARKET: "hyperliquid", NODE_OPTIONS: `--import=tsx --import=data:text/javascript,${encodeURIComponent(preload)}`,
  }, 20000);
  const { app, create, next, db, restart } = fixture;
  const step = 4 * 60 * 60 * 1000;
  const as_of_ms = Math.floor(Date.now() / step) * step - step;
  const end_ms = as_of_ms - step;
  const start_ms = end_ms - step;
  function answer(response: ServerResponse, text: string) {
    begin(response);
    response.end(start_text() + text_delta(0, text) + block_stop(0) + stop());
  }
  async function selection_for_chart(instrument: string) {
    const url = `/v1/market/candles?instrument=${instrument}&interval=4h&limit=100&as_of_ms=${as_of_ms}`;
    const page = z.object({ status: z.literal("current"), as_of_ms: z.literal(as_of_ms), instrument: z.literal(instrument),
      interval: z.literal("4h"), candles: z.array(z.object({ open_time_ms: z.int(), low: z.string(), high: z.string() })) });
    for (let i = 0; i < 4; i++) {
      const result = page.safeParse(await (await app.api(url)).json());
      if (!result.success) continue;
      const bars = result.data.candles.filter(c => c.open_time_ms === start_ms || c.open_time_ms === end_ms);
      assert.deepEqual(bars.map(c => c.open_time_ms), [start_ms, end_ms]);
      const low = Math.min(...bars.map(c => Number(c.low)));
      const high = Math.max(...bars.map(c => Number(c.high)));
      assert.ok(high > low && low > 0);
      return { start_price: String(low), end_price: String(high) };
    }
    assert.fail(`Cannot obtain the original ${instrument} 4h selection at ${as_of_ms}`);
  }
  const selections = { BTC: await selection_for_chart("BTC"), ETH: await selection_for_chart("ETH") };
  async function start(index: number, instrument: keyof typeof selections, lookback_days: number) {
    const session = await create(`Study ${instrument}`, randomUUID(), { text: `研究 ${instrument} 选区`, discussion: {
      venue: "hyperliquid", network: "MAINNET", instrument_type: "perpetual", instrument, interval: "4h", as_of_ms,
      annotations: [{ kind: "rectangle", start_ms, end_ms, ...selections[instrument] }],
    } });
    const res = await next(index);
    begin(res);
    res.end(message_start() + block_start(0, { type: "tool_use", id: "study", name: "start_market_study", input: {} })
      + block_delta(0, { type: "input_json_delta", partial_json: JSON.stringify({ annotation_index: 0, instruments: [instrument],
        lookback_days, include_volume: false }) }) + block_stop(0) + stop("tool_use"));
    answer(await next(index + 1), "已受理研究");
    await wait_for_snapshot(session.read, s => s.state === "reply");
    return { path: `/v1/sessions/${session.session_ref}/studies/${session.event_ref}`, ...session };
  }
  const a = await start(0, "BTC", 35);
  async function get_gate(index: number) {
    await wait_for_for_tests(() => gates.length > index, 12000);
    return gates[index]!;
  }
  function open_gate(entry: (typeof gates)[number]) {
    released.add(entry.key);
    entry.response.writeHead(204).end();
  }
  const read = async (path: string) => {
    const response = await app.api(path);
    assert.equal(response.status, 200, path);
    return response.json();
  };
  open_gate(await get_gate(0));
  const before_crash = await get_gate(1);
  const latest = db.prepare("SELECT revision,status,completed_pages,artifact_json FROM market_studies WHERE task_ref=? ORDER BY revision DESC LIMIT 1");
  const detail = z.looseObject({ study: z.unknown(), selection: z.unknown(), artifact: z.unknown() });
  const original = detail.parse(await read(a.path));
  const original_selection = { kind: "rectangle", ...selections.BTC, annotation_index: 0, instrument: "BTC", interval: "4h",
    start_ms, end_ms, as_of_ms };
  assert.partialDeepStrictEqual(original, { study: { task_ref: a.event_ref, revision: 1, status: "running", completed_pages: 1 },
    selection: original_selection, artifact: null });
  released.clear();
  await restart();
  const after_crash = await get_gate(2);
  const recovered = detail.parse(await read(a.path));
  assert.partialDeepStrictEqual(recovered, { study: { task_ref: a.event_ref, revision: 1, status: "running", completed_pages: 1 }, artifact: null });
  assert.deepEqual(recovered.selection, original.selection);
  assert.deepEqual(after_crash.request, before_crash.request);
  assert.notEqual(after_crash.request.endTime, gates[0]!.request.endTime);
  t.diagnostic(`Core SIGKILL recovery ${JSON.stringify({ task_ref: a.event_ref, revision: 1,
    selection: recovered.selection, resumed_request: after_crash.request, completed_pages: 1 })}`);
  // Release BTC before acquiring the Personal citation. The replacement is held
  // on its own shorter window, where both the abort and the publication fence are observable.
  open_gate(after_crash);
  const held = await get_gate(3);
  const b = await start(2, "ETH", 14);
  const id = randomUUID();
  const input = await app.api("/v1/messages?scope=general", { method: "POST", id, body: { text: "把 BTC 正在运行的研究交给我调整" } });
  assert.equal(input.status, 201);
  const { event_ref: source_ref } = z.object({ event_ref: z.uuid() }).parse(await input.json());
  const private_summary = `BTC 研究来源 ${a.event_ref}`;
  answer(await next(4), private_summary);
  const result_url = `/v1/results/${id}?scope=general`;
  const personal_reply = async () => reply.parse(await (await app.api(result_url + "&progress=1")).json());
  await wait_for_snapshot(personal_reply, s => s.state === "reply");
  const personal_messages = "/v1/personal/messages?limit=10";
  const { session_ref: personal_ref } = z.object({ session_ref: z.uuid() }).parse(await (await app.api(personal_messages)).json());
  const personal = { personal_ref, source_ref };
  const query = new URLSearchParams(personal);
  const post = (body: object, path = a.path) => app.api(path, { method: "POST", body: { ...body, personal } });
  assert.partialDeepStrictEqual(await read(`${a.path}?${query}`), { study: { revision: 1, status: "running" }, artifact: null });
  assert.equal((await app.api(`${b.path}?${query}`)).status, 404);
  assert.equal((await post({ action: "cancel", expected_revision: 1 }, b.path)).status, 404);
  assert.equal((await app.api(a.path, { method: "POST", authorized: false, body: { action: "cancel", expected_revision: 1, personal } })).status, 401);
  assert.equal((await post({ action: "cancel", expected_revision: 1 }, a.path.replace(a.session_ref, b.session_ref))).status, 404);
  const desktop_output = process.env.HRAFN_TEST_STUDY_DESKTOP;
  const desktop = desktop_output && await (await import("../scenarios/study-desktop-replay.js"))
    .start_study_desktop_replay(t, desktop_output, app, a.session_ref, b.session_ref, a.event_ref, personal);
  const entry = `study-control-${source_ref}-0`;
  const personal_visible = (frame: { active_scope: string; study_controls: string[] }) =>
    frame.active_scope === "general" && frame.study_controls.includes(entry);
  const control = (name: string) => `button,study-control-${name}`;
  const edit = { action: "update", expected_revision: 1, include_volume: true, lookback_days: 10 };
  if (desktop) {
    await desktop.until(frame => frame.ready, "resize,1350,860");
    await desktop.until(personal_visible, "button,personal-session");
    await desktop.until(frame => frame.personal_study?.study?.status === "running", `button,${entry}`);
    await desktop.inspect("shot,01-running");
    await desktop.until(frame => frame.study_controls.includes("study-control-save"), control("edit"));
    await desktop.inspect("key,cmd-a", "commit,10", control("volume"), "shot,02-edit");
    const release = await desktop.hold_read();
    await desktop.until(frame => frame.personal_study?.study?.revision === 2 && !frame.personal_study.writing, control("save"));
    release();
    const fresh = await desktop.inspect("wait,250", "shot,03-updated");
    assert.equal(fresh.personal_study?.study?.revision, 2);
    assert.deepEqual(desktop.writes().map(({ status, body }) => ({ status, body })),
      [{ status: 200, body: { ...edit, instruments: ["BTC"], personal } }]);
    assert.equal((await post(edit)).status, 409);
  } else {
    const edits = await Promise.all([post(edit), post(edit)]);
    assert.deepEqual(edits.map(r => r.status).sort(), [200, 409]);
  }
  assert.partialDeepStrictEqual(await read(`${a.path}?${query}`), { study: { revision: 2, lookback_days: 10, include_volume: true,
    instruments: ["BTC"], start_ms, end_ms } });
  await wait_for_for_tests(() => held.response.destroyed);
  const next_window = await get_gate(4);
  assert.equal(next_window.request.startTime, as_of_ms - 60 * step);
  if (desktop) {
    await desktop.until(frame => frame.personal_study?.study?.status === "cancelled" && !frame.personal_study.writing, control("cancel"));
    await desktop.inspect("shot,04-cancelled");
  } else {
    assert.partialDeepStrictEqual(await (await post({ action: "cancel", expected_revision: 2 })).json(), { study: { status: "cancelled" } });
  }
  await wait_for_for_tests(() => next_window.response.destroyed);
  assert.equal((await post({ action: "cancel", expected_revision: 1 })).status, 409);
  if (desktop) {
    await desktop.until(frame => frame.personal_study?.study?.revision === 3 && !frame.personal_study.writing, control("retry"));
    await desktop.inspect("shot,05-retried");
    assert.deepEqual(desktop.writes().slice(1).map(({ status, body }) => ({ status, body })), ["cancel", "retry"].map(action => ({
      status: 200, body: { action, expected_revision: 2, personal },
    })));
  } else {
    assert.equal((await post({ action: "retry", expected_revision: 2 })).status, 200);
  }
  open_gate(await get_gate(5));
  await wait_for_for_tests(() => latest.get(a.event_ref)?.status === "completed" && latest.get(b.event_ref)?.status === "completed", 25000);
  for (const revision of [1, 2]) assert.partialDeepStrictEqual(await read(`${a.path}?revision=${revision}&${query}`),
    { study: { revision, status: "cancelled" }, artifact: null });
  const btc = detail.parse(await read(`${a.path}?${query}`));
  const eth = await read(b.path);
  assert.partialDeepStrictEqual(btc, { study: { revision: 3, completed_pages: 2, status: "completed" }, selection: { start_ms, end_ms, as_of_ms },
    artifact: { task_ref: a.event_ref, revision: 3, results: [{ data: { pages: [{ venue: "hyperliquid", status: "current", instrument: "BTC" }] } }] } });
  assert.partialDeepStrictEqual(eth, { study: { revision: 1, status: "completed" }, artifact: { task_ref: b.event_ref,
    results: [{ data: { pages: [{ venue: "hyperliquid", status: "current", instrument: "ETH" }] } }] } });
  const list_path = `/v1/sessions/${a.session_ref}/studies`;
  const export_path = `${a.path}/export?revision=3`;
  assert.partialDeepStrictEqual(await read(list_path), { studies: [{ task_ref: a.event_ref, revision: 3, status: "completed" }] });
  assert.partialDeepStrictEqual(await read(export_path), { evidence: { artifact: btc.artifact, selection: btc.selection } });
  t.diagnostic("HTTP CAS produced 200/409, cancelled revisions 1 and 2 stayed artifact-free, and BTC v3 / ETH v1 published live candle evidence");
  if (desktop) {
    // Chart history shares the live market route's cache. Retry transient upstream reads before opening the snapshot.
    const chart_page = `/v1/market/candles?instrument=BTC&interval=4h&limit=100&as_of_ms=${as_of_ms}`;
    let chart_ready = false;
    for (let attempt = 0; attempt < 4 && !chart_ready; attempt++) {
      const response = await app.api(chart_page);
      chart_ready = response.ok && z.object({ status: z.literal("current"), instrument: z.literal("BTC"),
        interval: z.literal("4h"), as_of_ms: z.literal(as_of_ms) }).safeParse(await response.json()).success;
    }
    assert.ok(chart_ready, "Core could not read the chart snapshot from Hyperliquid");
    const chart = await desktop.until(frame => frame.active_scope === a.scope && frame.history && !!frame.chart?.history_mark,
      control("chart"));
    assert.equal(chart.dialogue_target, a.event_ref);
    assert.equal(chart.chart?.as_of_ms, as_of_ms);
    assert.deepEqual(chart.chart?.history_mark, { kind: "rectangle", start_ms, end_ms, ...selections.BTC });
    await desktop.inspect("shot,06-original-chart", "button,restore");
    await desktop.until(personal_visible, "button,personal-session");
    await desktop.until(frame => frame.personal_study?.study?.revision === 3, `button,${entry}`);
    const release = await desktop.hold_read();
    await desktop.until(frame => frame.active_scope === b.scope && frame.ready,
      "key,cmd-k", "commit,Study ETH", "key,enter");
    release();
    const other = await desktop.inspect("wait,250", "shot,07-other-session");
    assert.equal(other.active_scope, b.scope);
    assert.equal(other.personal_study, null);
    await desktop.until(personal_visible, "button,personal-session");
    await desktop.until(frame => frame.personal_study?.study?.revision === 3, `button,${entry}`);
  }

  const today = "/v1/personal/today";
  const notices = z.object({ notices: z.array(z.object({ id: z.int(), study_urls: z.array(z.string()).optional() })) });
  const study_summary = z.object({ study: z.object({ summary: z.string() }) });
  const settings = { enabled: true, morning: "00:00", evening: "00:00", weekly_day: 7, quiet_start: "00:00", quiet_end: "00:00", utc_offset: 0 };
  async function check_today(revision: number) {
    const response = await app.api(today, { method: "POST", body: { action: "configure", revision, settings } });
    assert.equal(response.status, 200);
    return response.json();
  }
  await check_today(0);
  // The requested 7-day lookback cannot hold both the reference and a 7-day outcome.
  assert.equal((await post({ action: "update", expected_revision: 3, lookback_days: 7 })).status, 200);
  await wait_for_for_tests(() => latest.get(a.event_ref)?.status === "failed");
  const failure = await read(a.path);
  assert.partialDeepStrictEqual(failure, { study: { revision: 4, status: "failed" }, artifact: null });
  assert.match(study_summary.parse(failure).study.summary, /回看期需容纳/);
  assert.deepEqual(await read(b.path), eth);
  const failed_url = `${a.path}?revision=4`;
  const notified = notices.parse(await check_today(1));
  const notice = notified.notices.find(n => n.study_urls?.includes(failed_url));
  assert.ok(notice);
  assert.equal((await post({ action: "update", expected_revision: 4, lookback_days: 14 })).status, 200);
  const revoked = await get_gate(6);
  if (desktop) await desktop.during_restart(() => restart());
  else await restart();
  const resumed = await get_gate(7);
  assert.deepEqual(resumed.request, revoked.request);
  const historic = notices.parse(await read(today)).notices.find(n => n.id === notice.id);
  assert.ok(historic?.study_urls?.[0]);
  assert.deepEqual(historic.study_urls, [failed_url]);
  assert.deepEqual(await read(historic.study_urls[0]), failure);
  if (desktop) await desktop.until(frame => frame.personal_study?.study?.revision === 5);
  // Core exposes no archive command. Mutate the isolated persisted grant while
  // the real Core and worker are alive, then check every disclosure over HTTP.
  db.prepare("UPDATE trading_sessions SET status='archived',archived_at=max(created_at,?) WHERE id=?").run(Date.now(), a.session_ref);
  open_gate(resumed);
  if (desktop) {
    await desktop.until(frame => frame.active_scope === "general" && !frame.personal_study && !frame.study_controls.includes(entry));
    await desktop.inspect("no-button,study-control-retry", "no-button," + entry, "shot,08-revoked");
    assert.equal(desktop.writes().length, 3);
    await desktop.finish();
  }
  await wait_for_for_tests(() => latest.get(a.event_ref)?.status === "cancelled");
  assert.equal(latest.get(a.event_ref)?.artifact_json, null);
  for (const path of [a.path, failed_url, `${a.path}?${query}`, export_path]) assert.equal((await app.api(path)).status, 404);
  assert.deepEqual(await read(list_path), { schema_version: 1, studies: [] });
  assert.equal((await post({ action: "retry", expected_revision: 5 })).status, 404);
  assert.ok(!(await (await app.api(personal_messages)).text()).includes(a.event_ref));
  assert.ok(!(await (await app.api(result_url)).text()).includes(private_summary));
  assert.ok(!(await personal_reply()).text?.includes(private_summary));
  const current = await read(today);
  assert.ok(!JSON.stringify(current).includes(a.event_ref));
  const revoked_notice = notices.parse(current).notices.find(n => n.id === notice.id);
  assert.ok(revoked_notice);
  assert.equal(revoked_notice.study_urls, undefined);
  assert.deepEqual(await read(b.path), eth);
  t.diagnostic("After revocation: detail/export/write 404, list empty, Personal link and text hidden, BTC v5 cancelled and ETH v1 unchanged");

  let gate_index = gates.length;
  released.clear();
  const late = await start(5, "BTC", 14);
  hold_publication_for = late.event_ref;
  const change_late_study = (body: object) => app.api(late.path, { method: "POST", body });
  const row = db.prepare("SELECT * FROM market_studies WHERE task_ref=? AND revision=?");
  const writer = await open_database(app.db);
  t.after(() => writer.close());
  for (const action of ["cancel", "extend"] as const) {
    const revision = action === "cancel" ? 1 : 2;
    const path = `${late.path}?revision=${revision}`;
    if (action === "cancel") open_gate(await get_gate(gate_index++));
    // Retry uses the page saved by the cancelled revision.
    await wait_for_for_tests(() => publications.length === revision, 25000);
    const { progress, completion, response } = publications[revision - 1]!;
    assert.partialDeepStrictEqual(completion, { task_ref: late.event_ref, revision, status: "completed", completed_pages: 2, total_pages: 2 });
    assert.partialDeepStrictEqual(progress, { task_ref: late.event_ref, revision, status: "running", completed_pages: 2, total_pages: 2 });
    assert.ok(completion.artifact_json);
    const report = JSON.parse(completion.artifact_json);
    assert.partialDeepStrictEqual(report, { task_ref: late.event_ref, revision, selection: original_selection,
      results: [{ report: { instrument: "BTC", bars: 84, candidates: 38 }, data: { pages: [{ status: "current", missing_count: 0 }] } }] });
    assert.partialDeepStrictEqual(await read(path), { study: { revision, status: "running" }, artifact: null });
    const change = { action, expected_revision: revision, ...(action === "extend" && { instruments: ["ETH"], include_volume: true }) };
    // The replacement will take the same BTC window plus ETH, with one deliberately removed ETH candle.
    if (action === "extend") { released.clear(); gap_in_eth = true; }
    const changed = await change_late_study(change);
    assert.equal(changed.status, 200);
    assert.partialDeepStrictEqual(await changed.json(), { study: { revision: action === "cancel" ? 1 : 3 } });
    const terminal = await read(path);
    const terminal_row = row.get(late.event_ref, revision);
    assert.partialDeepStrictEqual(terminal, { study: { revision, status: "cancelled", highlights: [] }, artifact: null });
    assert.equal(await writer.execute("advance_market_study", progress), false);
    response.writeHead(202).end();
    const receipt_prefix = '{"kind":"study_publication_for_tests","task_ref":"' + late.event_ref + '","revision":' + revision + ',';
    const receipt = () => fixture.core.stdout.split("\n").find(line => line.startsWith(receipt_prefix));
    await wait_for_for_tests(() => !!receipt());
    assert.equal(JSON.parse(receipt()!).accepted, false);
    assert.deepEqual(await read(path), terminal);
    assert.deepEqual(row.get(late.event_ref, revision), terminal_row);
    const digest = createHash("sha256").update(completion.artifact_json).digest("hex");
    t.diagnostic(`${action} HTTP 200, old revision ${revision}: real final progress false, original publication false, unchanged terminal row and HTTP detail, artifact SHA-256 ${digest}`);
    if (action === "cancel") {
      const retry = await change_late_study({ action: "retry", expected_revision: revision });
      assert.equal(retry.status, 200);
    }
  }
  open_gate(await get_gate(gate_index));
  await wait_for_for_tests(() => latest.get(late.event_ref)?.status === "failed", 25000);
  const gap = detail.parse(await read(late.path));
  assert.partialDeepStrictEqual(gap, { study: { revision: 3, status: "failed", instruments: ["BTC", "ETH"], include_volume: true, highlights: [] },
    selection: original_selection, artifact: null });
  assert.match(study_summary.parse(gap).study.summary, /ETH .*缺少 1 根.*未补齐或换周期/);
  assert.equal((await app.api(`${late.path}/export?revision=3`)).status, 409);
  const gap_trace = fixture.core.stdout.split("\n").find(line => line.startsWith('{"kind":"study_gap_for_tests",'));
  assert.ok(gap_trace);
  t.diagnostic(`${gap_trace} · HTTP detail ${JSON.stringify(gap.study)} · export HTTP 409, no artifact`);
  const wrong_session = late.path.replace(late.session_ref, b.session_ref);
  assert.equal((await app.api(wrong_session)).status, 404);
  assert.equal((await app.api(`${late.path}?revision=99`)).status, 404);
  assert.equal((await change_late_study({ action: "retry", expected_revision: 2 })).status, 409);
  assert.deepEqual(await read(late.path), gap);
  const effects = db.prepare(`SELECT (SELECT count(*) FROM order_attempts) AS orders,
    (SELECT count(*) FROM outbox_messages WHERE target_snapshot_json->>'$.channel' IS NOT 'http') AS external_outbox`).get();
  assert.deepEqual({ ...effects }, { orders: 0, external_outbox: 0 });
  t.diagnostic("Wrong Session GET 404, absent revision GET 404, stale POST 409, current HTTP detail unchanged, orders and external Outbox both zero");
});

test("Personal limits readable watches and revokes live text when the source Session is archived", { timeout: 35000 }, async t => {
  const { app, create, next, requests, db } = await setup(t);
  const id = randomUUID();
  const session = await create("Synthetic observations", id, { text: "private-trade-question" });
  const trade = await next(0);
  begin(trade);
  trade.end(start_text() + text_delta(0, "private-trade-reply") + block_stop(0) + stop());
  await wait_for_snapshot(session.read, s => s.state === "reply");
  async function command_for_tests(body: object) {
    const response = await app.api(`/v1/sessions/${session.session_ref}`, { method: "POST", id: randomUUID(), body });
    const result = z.looseObject({}).parse(await response.json());
    assert.equal(response.status, 200, JSON.stringify(result));
    return result;
  }
  const proposal = await command_for_tests({ kind: "system_version", content: { trading_logic: "private-trade-logic",
    entry_exit_conditions: "Synthetic conditions", position_management: "Synthetic management" } });
  const version = await command_for_tests(z.looseObject({}).parse(proposal.approve));
  const refs: string[] = [];
  async function register_for_tests() {
    const result = await command_for_tests({ kind: "register_watch", args: { kind: "create", draft: { kind: "observation",
      system_version_ref: version.version_ref, scope: { kind: "session", session_ref: session.session_ref }, purpose: "private-trade-purpose",
      trigger: { kind: "price_cross", price: String(48000 + refs.length), instrument: "BTC", direction: "down", cooldown_ms: 0 } } } });
    refs.push(z.uuid().parse(result.watch_ref));
  }
  // The offline registration worker changes both revision and capability. Isolate page movement from that change.
  const wait_for_registration = () => wait_for_for_tests(() => db.prepare(`SELECT count(*) n FROM watches
    WHERE status='interrupted' AND capability_status='unavailable'`).get()?.n === refs.length);
  for (let i = 0; i < 12; i++) await register_for_tests();
  await wait_for_registration();
  const post = (key: string) => app.api("/v1/messages?scope=general", { method: "POST", id: key, body: { text: "有哪些可读观察？" } });
  const conflict = await post(id);
  assert.equal(conflict.status, 409);
  assert.deepEqual(await conflict.json(), { schema_version: 1, error: { code: "IDEMPOTENCY_CONFLICT" } });
  const key = randomUUID();
  const send = await post(key);
  assert.equal(send.status, 201);
  const { event_ref } = z.object({ event_ref: z.uuid() }).parse(await send.json());
  assert.notEqual(event_ref, session.event_ref);
  function summary_for_tests(index: number) {
    const raw = requests[index]!.request;
    assert.doesNotMatch(raw, /private-trade/);
    const { messages } = z.object({ messages: z.array(z.object({ content: z.unknown() })) }).parse(JSON.parse(raw));
    return z.object({ input_ref: z.literal(event_ref), watch_summary: z.object({ more: z.boolean(),
      observations: z.array(z.object({ watch_ref: z.uuid() })) }) }).parse(JSON.parse(z.string().parse(messages[0]?.content))).watch_summary;
  }
  const tool = await next(1);
  const exact = summary_for_tests(1);
  assert.equal(exact.more, false);
  assert.deepEqual(exact.observations.map(o => o.watch_ref).sort(), [...refs].sort());
  await register_for_tests();
  await wait_for_registration();
  assert.ok(personal_context_current(db, event_ref, requests[1]!.request));
  assert.ok(!personal_context_current(db, session.event_ref, requests[1]!.request));
  begin(tool);
  tool.end(message_start() + block_start(0, { type: "tool_use", id: "snapshot", name: "get_market_snapshot", input: {} })
    + block_delta(0, { type: "input_json_delta", partial_json: '{"instrument":"SOL"}' }) + block_stop(0) + stop("tool_use"));
  const response = await next(2);
  const capped = summary_for_tests(2);
  assert.equal(capped.more, true);
  const newest = db.prepare("SELECT id FROM watches ORDER BY created_at DESC,id LIMIT 12").all().map(row => row.id);
  assert.equal(capped.observations.length, 12);
  assert.deepEqual(capped.observations.map(o => o.watch_ref), newest);
  assert.match(requests[2]!.request, /"instrument":"SOL"/);
  const personal_page = await app.api("/v1/personal/messages?limit=50");
  assert.equal(personal_page.status, 200);
  const page = await personal_page.text();
  assert.match(page, new RegExp(event_ref));
  assert.doesNotMatch(page, /private-trade|SOL|watch_summary|instrument/);
  const read = async () => {
    const result = await app.api(`/v1/results/${key}?scope=general&progress=1`);
    assert.equal(result.status, 200);
    const raw = await result.text();
    assert.doesNotMatch(raw, /private-trade|watch_summary|market_data|SOL|instrument|not_connected|args_json|result_json/);
    const snapshot = reply.parse(JSON.parse(raw));
    assert.equal(snapshot.event_ref, event_ref);
    return snapshot;
  };
  begin(response);
  response.write(start_text() + text_delta(0, "可读观察"));
  await wait_for_snapshot(read, s => !!s.progress.preview);
  db.prepare("UPDATE trading_sessions SET status='archived',archived_at=max(created_at,?) WHERE id=?").run(Date.now(), session.session_ref);
  assert.ok(!personal_context_current(db, event_ref, requests[1]!.request));
  assert.ok(!personal_context_current(db, event_ref, requests[2]!.request));
  response.write(text_delta(0, "后续内容"));
  assert.equal((await read()).progress.preview, undefined);
  response.end(block_stop(0) + stop());
  const final = await wait_for_snapshot(read, s => s.state !== "pending");
  assert.equal(final.state, "failed");
  assert.equal(final.text, undefined);
  assert.equal(requests.length, 3);
});

test("Session fill replay publishes only terminal text with HTTP previews enabled", async t => {
  const { create, requests } = await setup(t);
  const fill_ref = randomUUID();
  const input = await create("Replay without preview", "fill-replay-terminal", { text: `回放成交 ${fill_ref}` });
  await wait_for_for_tests(() => requests.length === 1, 10_000);
  const { response, request, stream } = requests[0]!;
  assert.equal(stream, false);
  assert.doesNotMatch(request, new RegExp(fill_ref));
  assert.deepEqual(JSON.parse(request).tools, []);
  const text = "本会话没有可核对的成交与批准。";
  const body = JSON.stringify({ id: randomUUID(), type: "message", role: "assistant", model,
    content: [{ type: "text", text }], stop_reason: "end_turn", usage: { input_tokens: 8, output_tokens: 4 } });
  response.writeHead(200, { "content-type": "application/json" });
  response.write(body.slice(0, body.length - 1));
  const pending = await input.read();
  assert.equal(pending.state, "pending");
  assert.equal(pending.progress.preview, undefined);
  assert.equal(pending.text, undefined);
  response.end(body.slice(-1));
  const completed = await wait_for_snapshot(input.read, snapshot => snapshot.state === "reply");
  assert.equal(completed.text, text);
  assert.equal(completed.progress.preview, undefined);
  assert.deepEqual(completed.progress.tools, []);
});

test("tool input fragments never become preview or visible tool progress for internal completion", async t => {
  const { create, next } = await setup(t);
  const input = await create("Streaming tools", "stream-tools");
  const response = await next(0);
  begin(response);
  response.write(start_text() + text_delta(0, "正在查看。"));
  await wait_for_snapshot(input.read, s => s.progress.preview?.text === "正在查看。");
  response.write(block_stop(0) + block_start(1, { type: "tool_use", name: "record_input_processing", id: "tool-finish", input: {} })
    + block_delta(1, { type: "input_json_delta", partial_json: '{"kind":"done","basis":"PRIVATE TOOL' }));
  await wait_for_snapshot(input.read, s => !s.progress.preview);
  response.end(block_delta(1, { type: "input_json_delta", partial_json: ' PARAMETER","outcome":{"kind":"no_reply","reason":"no_action_required","explanation":"No change"}}' })
    + block_stop(1) + stop("tool_use"));
  const final = await wait_for_snapshot(input.read, s => s.state === "no_reply");
  assert.deepEqual(final.progress, { stage: "completed", tools: [] });
  assert.equal(final.text, undefined);
});

test("a streamed workspace action appears only on the completed HTTP Session reply", async t => {
  const { app, create, next } = await setup(t);
  const input = await create("Streaming workspace action", "stream-workspace", { text: "切到4h" });
  const response = await next(0);
  begin(response);
  response.write(start_text() + text_delta(0, "将图表切到4小时。"));
  await wait_for_snapshot(input.read, s => !!s.progress.preview);
  const action = { kind: "set_chart_interval", interval: "4h" };
  const args = { kind: "done", basis: "Active request", outcome: {
    kind: "reply", reply: { content: "将图表切到4小时。" }, workflow: { workspace_action: action },
  } };
  response.write(block_stop(0) + block_start(1, { type: "tool_use", name: "record_input_processing", id: "workspace-finish", input: {} })
    + block_delta(1, { type: "input_json_delta", partial_json: JSON.stringify(args) }) + block_stop(1));
  await wait_for_snapshot(input.read, s => !s.progress.preview);
  assert.doesNotMatch(await (await app.api(input.url)).text(), /"workspace_(epoch|action)"\s*:/);
  response.end(stop("tool_use"));
  await wait_for_snapshot(input.read, s => s.state === "reply");
  const result = z.looseObject({ workspace_epoch: z.uuidv4(), workspace_action: z.unknown() })
    .parse(await (await app.api(input.url)).json());
  assert.deepEqual(result.workspace_action, action);
});

test("a cross-fragment credential echo is held back and the complete reply is rejected", async t => {
  const { create, next, key, db } = await setup(t);
  const input = await create("Streaming credential guard", "stream-credential");
  const response = await next(0);
  begin(response);
  const middle = Math.floor(key.length / 2);
  response.write(start_text() + text_delta(0, "可见前文。" + key.slice(0, middle)));
  const first = await wait_for_snapshot(input.read, s => !!s.progress.preview);
  assert.equal(first.progress.preview?.text, "可见前文。");
  response.end(text_delta(0, key.slice(middle)) + block_stop(0) + stop());
  const failed = await wait_for_snapshot(input.read, s => s.state === "failed");
  assert.deepEqual(failed.progress, { stage: "failed", tools: [] });
  assert.equal(failed.text, undefined);
  assert.equal(db.prepare("SELECT count(*) n FROM model_calls WHERE response_json IS NOT NULL").get()?.n, 0);
});

test("Core holds the same request during Turn backoff and Stop prevents a later provider dispatch", async t => {
  const { app, create, next, db, requests } = await setup(t, true, direct_role_entry);
  const request_id = "retry-stop";
  const input = await create("Retry Stop", request_id);
  for (let i = 0; i < 3; i++) (await next(i)).writeHead(503).end();
  const turn = db.prepare(`SELECT state_json->>'$.retry_at_ms' deadline FROM checkpoints
    WHERE state_json->>'$.kind'='model_retry' AND state_json->>'$.layer'='turn'`);
  await wait_for_for_tests(() => !!turn.get());
  const deadline = Number(turn.get()?.deadline);
  assert.equal(requests.length, 3);
  assert.equal(new Set(requests.map(row => row.request)).size, 1);
  const stopped = await app.api(`/v1/sessions/${input.session_ref}/messages/stop`, {
    method: "POST", body: { request_id, event_ref: input.event_ref },
  });
  assert.equal(stopped.status, 200);
  assert.equal((await input.read()).state, "stopped");
  await delay(Math.max(0, deadline - Date.now()) + 500);
  assert.equal(requests.length, 3);
  assert.equal(db.prepare("SELECT count(*) n FROM model_calls").get()?.n, 1);
});

test("a stream missing message_stop cannot finish the input or retain a preview across retries and feedback", async t => {
  const { create, next, db, requests } = await setup(t, true, direct_role_entry);
  const input = await create("Streaming truncated reply", "stream-truncated");
  const response = await next(0);
  begin(response);
  response.write(start_text() + text_delta(0, "回复仍在生成。"));
  const first = await wait_for_snapshot(input.read, s => !!s.progress.preview);
  response.end(block_stop(0) + event("message_delta", { delta: { stop_reason: "end_turn" }, usage: { output_tokens: 12 } }));
  const retry = await next(1);
  assert.equal(requests[1]?.request, requests[0]?.request);
  assert.equal((await input.read()).progress.preview, undefined);
  assert.equal(db.prepare("SELECT count(*) n FROM tool_calls WHERE input_id=?").get(input.event_ref)?.n, 0);
  begin(retry);
  retry.write(start_text() + text_delta(0, "第一段。"));
  const second = await wait_for_snapshot(input.read, s => s.progress.preview?.text === "第一段。");
  assert.notEqual(second.progress.preview?.attempt, first.progress.preview?.attempt);
  retry.end(block_stop(0) + stop("max_tokens"));
  const continuation = await next(2);
  begin(continuation);
  continuation.write(start_text() + text_delta(0, "第二段。"));
  const third = await wait_for_snapshot(input.read, s => s.progress.preview?.text === "第一段。第二段。");
  continuation.end();
  const resumed = await next(3);
  assert.equal(requests[3]?.request, requests[2]?.request);
  begin(resumed);
  resumed.write(start_text() + text_delta(0, "第一段。第二段。"));
  const last = await wait_for_snapshot(input.read, s => s.progress.preview?.text === "第一段。第二段。");
  assert.notEqual(last.progress.preview?.attempt, third.progress.preview?.attempt);
  resumed.end(block_stop(0) + stop());
  assert.equal((await wait_for_snapshot(input.read, s => s.state === "reply")).text, "第一段。第二段。");
  assert.equal(db.prepare("SELECT count(*) n FROM model_calls").get()?.n, 2);
});

test("a running preview becomes unreadable when Session authorization is removed", async t => {
  const { app, create, next, db } = await setup(t);
  const input = await create("Streaming authorization", "stream-revoke");
  const response = await next(0);
  begin(response);
  response.write(start_text() + text_delta(0, "正在处理。"));
  await wait_for_snapshot(input.read, s => !!s.progress.preview);
  db.prepare("UPDATE trading_sessions SET status='archived',archived_at=max(created_at,?) WHERE id=?").run(Date.now(), input.session_ref);
  response.write(text_delta(0, "后来的片段。"));
  assert.equal((await app.api(input.url)).status, 404);
  response.end(block_stop(0) + stop());
});

const long_model_timeout_ms = 180_000;

async function start_study_generation_for_tests(t: TestContext, stream = false) {
  const { execFileSync } = await import("node:child_process");
  const evidence = JSON.parse(execFileSync("/usr/bin/python3", ["-SB", "-c",
    "import json, test_study_evidence as ev; print(json.dumps(ev.fixture()))"],
  { cwd: new URL("../../ops/", import.meta.url), env: {}, encoding: "utf8" }));
  const fixture = await setup(t, stream, direct_role_entry, { HRAFN_STUDY_PYTHON: "local-linux" }, long_model_timeout_ms);
  const { app, create, db, next, requests } = fixture;
  const { annotation_index, instrument, interval, as_of_ms, ...rectangle } = evidence.selection;
  const source = await create("Research analysis recovery", randomUUID(), { text: "研究这段走势", discussion: {
    venue: "hyperliquid", network: "MAINNET", instrument_type: "perpetual", instrument, interval, as_of_ms, annotations: [rectangle],
  } });
  const { session_ref, event_ref: task_ref } = source;
  function answer(response: ServerResponse, content: object[], stop_reason = "end_turn") {
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: randomUUID(), type: "message",
      role: "assistant", model, content, stop_reason, usage: { input_tokens: 8, output_tokens: 4 } }));
  }
  answer(await next(0), [{ type: "tool_use", id: "study-recovery", name: "start_market_study",
    input: { annotation_index, instruments: [instrument], lookback_days: 21, include_volume: false } }], "tool_use");
  answer(await next(1), [{ type: "text", text: "已发起研究。" }]);
  await wait_for_snapshot(source.read, snapshot => snapshot.state === "reply");
  await wait_for_for_tests(() => db.prepare("SELECT status FROM market_studies WHERE task_ref=?").get(task_ref)?.status === "failed");

  // The study is completed with local evidence so there is no exchange or external sandbox traffic.
  const revision = 2;
  run_transaction(db, "write", 1, undefined, () => {
    study_operations.change_market_study.run(db, { session_ref, task_ref, change: { action: "retry", expected_revision: 1 } });
    assert.equal(study_operations.next_market_study.run(db, undefined)?.study.revision, revision);
    assert.ok(study_operations.advance_market_study.run(db, { task_ref, revision, status: "completed", completed_pages: 2,
      total_pages: 2, summary: evidence.study.summary, artifact_json: JSON.stringify({ ...evidence.artifact, task_ref }) }));
  });

  const study_path = `/v1/sessions/${session_ref}/studies/${task_ref}`;
  const analysis_path = `${study_path}/analysis`;
  const analysis = { revision, run_ref: randomUUID(), action: "start", question: "统计选区样本数" };
  const post = () => app.api(analysis_path, { method: "POST", body: analysis });
  assert.equal((await post()).status, 200);
  const held = await next(2);
  const { event_ref, request_id } = z.object({ event_ref: z.uuid(), request_id: z.uuid() }).parse(
    db.prepare("SELECT event_ref,request_id FROM study_analyses WHERE run_ref=?").get(analysis.run_ref));
  const read_wait = () => db.prepare(`SELECT a.status analysis_status,a.code,a.result_json,r.id run_ref,r.scope_id,r.status run_status,
    r.research,r.lease_owner,r.lease_expires_at,r.claim_generation,j.id job_ref,j.research job_research,j.status job_status,
    m.id model_call_ref,m.step_id,m.status model_status,m.response_json,d.state_json dispatch
    FROM study_analyses a JOIN inbox_events e ON e.id=a.event_ref JOIN agent_runs r ON r.id=e.run_id
    JOIN jobs j ON j.run_id=r.id AND j.kind='session_driver'
    JOIN checkpoints c ON c.run_id=r.id AND c.state_json->>'$.active_input_ref'=e.id
    JOIN model_calls m ON m.input_checkpoint_id=c.id
    JOIN checkpoints d ON d.run_id=r.id AND d.sequence=(SELECT max(sequence) FROM checkpoints WHERE run_id=r.id)
    WHERE a.run_ref=?`).get(analysis.run_ref);
  const before = read_wait();
  assert.ok(before);
  assert.partialDeepStrictEqual(before, { analysis_status: "generating", code: null, result_json: null, run_status: "running",
    research: 1, claim_generation: 1, job_research: 1, job_status: "running", model_status: "running", response_json: null });
  assert.ok(Number(before.lease_expires_at) > Date.now() + 170_000);
  assert.partialDeepStrictEqual(JSON.parse(String(before.dispatch)), { kind: "model_core_dispatch", model_call_ref: before.model_call_ref,
    claim_generation: before.claim_generation, lease_owner: before.lease_owner, lease_expires_at_ms: before.lease_expires_at });
  const request = JSON.parse(requests[2]!.request);
  assert.deepEqual(request.tools, []);
  assert.partialDeepStrictEqual(JSON.parse(request.messages[0].content), { study_analysis: {
    task_ref, revision, session_ref, run_ref: analysis.run_ref, question: analysis.question,
  } });
  const result_path = `/v1/results/${request_id}`;
  return { fixture, analysis, analysis_path, result_path, post, source, task_ref, event_ref, held, before, read_wait, answer };
}

test("Study analysis fast takeover redispatches one in-flight request before the original lease expires", { timeout: 30_000 }, async t => {
  const { fixture, analysis, analysis_path, result_path, post, source, event_ref, held, before, read_wait, answer } =
    await start_study_generation_for_tests(t);
  const { app, db, requests, restart } = fixture;
  const original = fixture.core;
  assert.equal(held.destroyed, false);
  assert.equal(held.writableFinished, false);
  const closed = once(held, "close", { signal: t.signal });
  const killed_at = performance.now();
  await Promise.all([restart(), closed]);
  assert.equal(original.child.signalCode, "SIGKILL");
  assert.equal(held.writableFinished, false);
  const path = `${result_path}?scope=${source.scope}&progress=1`;
  const read = async () => reply.parse(await (await app.api(path)).json());
  assert.partialDeepStrictEqual(await read(), { state: "pending", event_ref });
  const other = await app.api("/v1/sessions", { method: "POST", id: randomUUID(), body: { name: "Other research Session" } });
  assert.equal(other.status, 200);
  const { session_ref } = z.object({ session_ref: z.uuid() }).parse(await other.json());
  assert.equal((await app.api(`${result_path}?scope=session:${session_ref}&progress=1`)).status, 404);

  try { await wait_for_for_tests(() => requests.length >= 4, 10_000); }
  catch (error) {
    const current = read_wait();
    throw new Error(`Analysis was not redispatched after SIGKILL. Requests=${requests.length - 2}, generation=${current?.claim_generation}, original lease remaining=${Number(before.lease_expires_at) - Date.now()} ms`, { cause: error });
  }
  const redispatch = requests[3]!;
  const redispatch_elapsed_ms = Math.round(redispatch.received_at - killed_at);
  const original_lease_remaining_ms = Number(before.lease_expires_at) - Date.now();
  assert.ok(redispatch_elapsed_ms >= 0);
  assert.ok(original_lease_remaining_ms > 0);
  assert.partialDeepStrictEqual(read_wait(), { run_ref: before.run_ref, scope_id: before.scope_id, job_ref: before.job_ref,
    model_call_ref: before.model_call_ref, claim_generation: Number(before.claim_generation) + 1, response_json: null });
  assert.equal(redispatch.request, requests[2]!.request);
  assert.equal(redispatch.stream, false);
  const late_reply = step_operations.record_model_reply.input.parse({
    claim: run_claim.parse({ run_ref: before.run_ref, claim_generation: before.claim_generation, lease_owner: before.lease_owner,
      lease_expires_at_ms: before.lease_expires_at, scope: { kind: "session", scope_ref: before.scope_id, session_ref: source.session_ref } }),
    model_call_ref: before.model_call_ref, reply: { response_json: "{}", tools: [] },
  });
  assert.throws(() => step_operations.record_model_reply.run(db, late_reply), /Invalid or expired Run claim/);
  assert.equal((await post()).status, 200);
  const text = "这个合成回答故意不包含可执行代码。";
  answer(redispatch.response, [{ type: "text", text }]);
  assert.partialDeepStrictEqual(await wait_for_snapshot(read, snapshot => snapshot.state === "reply"), { event_ref, text });
  await wait_for_for_tests(() => db.prepare("SELECT status FROM study_analyses WHERE run_ref=?").get(analysis.run_ref)?.status === "failed");
  const retained = await app.api(`${analysis_path}?revision=${analysis.revision}&run_ref=${analysis.run_ref}`);
  assert.equal(retained.status, 200);
  assert.partialDeepStrictEqual(await retained.json(), { analysis: { run_ref: analysis.run_ref, code: null, result: null } });
  assert.equal(requests.length, 4);
  t.diagnostic(`Same analysis, Run, job and model call redispatched in ${redispatch_elapsed_ms} ms with generation 2 and ${original_lease_remaining_ms} ms left on the original lease`);
});

for (const fence of ["unlinked research input", "revised source", "running code", "saved model response", "unresolved tools",
  "offered tools", "streamed dispatch"] as const) {
  test(`Study analysis fast takeover keeps the lease with ${fence}`, { timeout: 30_000 }, async t => {
    const { fixture, analysis, task_ref, event_ref, held, before, source } =
      await start_study_generation_for_tests(t, fence === "streamed dispatch");
    const { app, core, agent, db, requests } = fixture;
    const dispatch = z.object({ instance: z.object({ id: z.uuid(), fingerprint: z.string() }) }).parse(JSON.parse(String(before.dispatch)));
    const read_lease = () => db.prepare("SELECT status,lease_owner,lease_expires_at,claim_generation FROM agent_runs WHERE id=?")
      .get(before.run_ref ?? null);
    const lease = read_lease();
    assert.equal(is_core_instance_unlocked(app.db, dispatch.instance), false);
    assert.equal(held.destroyed, false);
    const closed = once(held, "close", { signal: t.signal });
    assert.ok(core.child.kill("SIGKILL"));
    assert.ok(agent.child.kill("SIGKILL"));
    const [crashed, worker] = await Promise.all([core.finished, agent.finished, closed]);
    assert.equal(crashed.signal, "SIGKILL");
    assert.equal(worker.signal, "SIGKILL");
    assert.equal(held.writableFinished, false);

    // Probe the actual startup transaction before AnalysisRunner can cancel an invalidated input.
    using lock = acquire_core_lock(app.db);
    const shutdown = new AbortController();
    const successor = start_core_instance(app.db, shutdown.signal);
    function assert_lease_retained() {
      assert.ok(Number(lease?.lease_expires_at) > Date.now());
      release_model_claims_from_stopped_cores(db, successor);
      assert.deepEqual(read_lease(), lease);
      assert.equal(requests.length, 3);
    }
    function inject_database_fault(trigger: string, change: () => void) {
      const definition = z.string().parse(db.prepare("SELECT sql FROM sqlite_schema WHERE type='trigger' AND name=?").get(trigger)?.sql);
      run_transaction(db, "write", 1, undefined, () => {
        db.exec(`DROP TRIGGER ${trigger}`);
        change();
        db.exec(definition);
      });
    }
    try {
      assert.equal(is_core_instance_unlocked(app.db, dispatch.instance), true);
      assert.deepEqual(read_lease(), lease);
      const { session_ref } = source;
      const authorized = () => can_access_analysis_input(db, event_ref, session_ref, true);
      assert.equal(authorized(), true);
      switch (fence) {
        case "unlinked research input":
          // Model the research lane with a saved wait and no analysis attached to its input.
          inject_database_fault("study_analyses_no_delete", () => {
            assert.equal(db.prepare("DELETE FROM study_analyses WHERE run_ref=?").run(analysis.run_ref).changes, 1);
          });
          assert.equal(authorized(), true);
          break;
        case "revised source": {
          const updated = study_operations.change_market_study.run(db, { session_ref, task_ref,
            change: { action: "update", expected_revision: analysis.revision, lookback_days: 22 } });
          assert.partialDeepStrictEqual(updated, { revision: analysis.revision + 1 });
          assert.equal(db.prepare("SELECT status FROM study_analyses WHERE run_ref=?").get(analysis.run_ref)?.status, "generating");
          assert.equal(authorized(), false);
          break;
        }
        case "running code":
          assert.equal(db.prepare(`UPDATE study_analyses SET status='running',code='print("{}")',reply_sha256=? WHERE run_ref=?`)
            .run("a".repeat(64), analysis.run_ref).changes, 1);
          break;
        case "saved model response":
          assert.equal(db.prepare("UPDATE model_calls SET response_json='{}' WHERE id=?").run(before.model_call_ref ?? null).changes, 1);
          break;
        case "unresolved tools": {
          const tool = randomUUID();
          // Inject a persisted unresolved ToolCall with the model wait still current.
          inject_database_fault("tools_validate_host_input", () => {
            db.prepare(`INSERT INTO tool_calls(id,step_id,model_call_id,input_id,host_call_id,tool_name,args_digest,args_json,
              status,claim_generation,schema_version,created_at) VALUES(?,?,?,?,?,'synthetic_read','synthetic','{}','running',1,1,?)`)
              .run(tool, before.step_id ?? null, before.model_call_ref ?? null, event_ref, tool, Date.now());
          });
          assert_lease_retained();
          assert.equal(db.prepare("UPDATE tool_calls SET status='response_lost',finished_at=max(created_at,?) WHERE id=?")
            .run(Date.now(), tool).changes, 1);
          break;
        }
        case "offered tools": {
          const { tools } = z.object({ tools: z.array(z.unknown()).nonempty() }).parse(JSON.parse(requests[0]!.request));
          inject_database_fault("model_calls_identity_immutable", () => {
            assert.equal(db.prepare("UPDATE model_calls SET request_json=json_set(request_json,'$.tools',json(?)) WHERE id=?")
              .run(JSON.stringify(tools), before.model_call_ref ?? null).changes, 1);
          });
          break;
        }
        case "streamed dispatch":
          assert.equal(db.prepare("SELECT request_json->'$.stream' stream FROM model_calls WHERE id=?")
            .get(before.model_call_ref ?? null)?.stream, "false");
          assert.equal(requests[2]!.stream, true);
          assert.ok(db.prepare(`SELECT 1 FROM checkpoints WHERE step_id=? AND state_json->>'$.kind'='model_stream_dispatch'`)
            .get(before.step_id ?? null));
          break;
      }
      assert_lease_retained();
    } finally {
      shutdown.abort();
    }
  });
}

test("a Core restart during streaming exposes failure without redispatching or repeating a tool", { timeout: 30_000 }, async t => {
  const { create, next, db, restart, requests } = await setup(t, true, direct_role_entry, {}, long_model_timeout_ms);
  const input = await create("Streaming interrupted Core", "stream-restart");
  const response = await next(0);
  begin(response);
  response.write(start_text() + text_delta(0, "旧尝试正文。"));
  await wait_for_snapshot(input.read, s => !!s.progress.preview);
  await restart();
  assert.equal((await input.read()).progress.preview, undefined);
  const failed = await wait_for_snapshot(input.read, s => s.state === "failed");
  assert.equal(failed.progress.preview, undefined);
  assert.equal(requests.length, 1);
  assert.equal(db.prepare("SELECT count(*) n FROM tool_calls WHERE input_id=?").get(input.event_ref)?.n, 0);
  assert.equal(db.prepare(`SELECT claim_generation FROM agent_runs WHERE id=(SELECT run_id FROM inbox_events WHERE id=?)`)
    .get(input.event_ref)?.claim_generation, 2);
});

for (const fence of ["ambiguous instance file", "new trading proposal"] as const) {
  test(`Core SIGKILL keeps the original model lease with ${fence}`, { timeout: 30_000 }, async t => {
    const { app, agent, create, next, db, restart, requests } = await setup(t, false, direct_role_entry, {}, long_model_timeout_ms);
    const input = await create("Model wait outside early takeover", "crash-fence-fallback");
    await next(0);
    const lease = db.prepare(`SELECT r.id,r.status,r.claim_generation,r.lease_owner,r.lease_expires_at
      FROM agent_runs r JOIN inbox_events e ON e.run_id=r.id WHERE e.id=?`);
    const old = lease.get(input.event_ref);
    assert.ok(old && Number(old.lease_expires_at) > Date.now() + 170_000);
    const dispatch = db.prepare(`SELECT state_json->>'$.instance.id' id,state_json->>'$.instance.fingerprint' fingerprint
      FROM checkpoints WHERE run_id=? AND state_json->>'$.kind'='model_core_dispatch'`).all(old.id ?? null);
    assert.equal(dispatch.length, 1);
    const instance = z.object({ id: z.uuid(), fingerprint: z.string() }).parse(dispatch[0]);
    assert.equal(is_core_instance_unlocked(app.db, instance), false);
    if (fence === "ambiguous instance file") {
      const file = `${app.db}.core-${instance.id}`;
      linkSync(file, `${file}.linked`);
    } else {
      const proposal = await app.api(`/v1/sessions/${input.session_ref}`, { method: "POST", id: "system-draft", body: {
        kind: "system_version", content: { trading_logic: "synthetic", entry_exit_conditions: "synthetic", position_management: "synthetic" },
      } });
      assert.equal(proposal.status, 200);
      await proposal.json();
      assert.equal(db.prepare("SELECT count(*) n FROM proposals WHERE session_id=?").get(input.session_ref)?.n, 1);
    }
    assert.ok(agent.child.kill("SIGKILL"));
    assert.equal((await agent.finished).signal, "SIGKILL");
    await restart();
    assert.equal(is_core_instance_unlocked(app.db, instance), fence === "new trading proposal");
    assert.deepEqual(lease.get(input.event_ref), old);
    assert.equal(requests.length, 1);
    assert.equal(db.prepare("SELECT count(*) n FROM order_attempts").get()?.n, 0);
    t.diagnostic(JSON.stringify({ fence, claim_generation: old.claim_generation, lease_retained: true, order_attempts: 0 }));
  });
}

test("30-round desktop progress replay", { skip: process.env.HRAFN_PROGRESS_REPLAY !== "1" }, async t => {
  const baseline = process.env.HRAFN_PROGRESS_BASELINE_ENTRY;
  assert.ok(baseline, "Pass an isolated baseline src/bootstrap/main.ts");
  const poll_ms = 90;
  const fragment_ms = 140;
  const warmup = 3;
  const rounds = 30;
  const first_text = "查询行情完成。";
  const last_text = "这是完整的回放正文。";
  const final_text = first_text + last_text;
  const tool_result = z.object({ tool_name: z.literal("get_candles"), status: z.literal("succeeded"), finished_at_ms: z.int() });
  const rounded = (value: number) => Math.round(value * 10) / 10;
  for (const stream of [false, true]) {
    await t.test(stream ? "candidate" : "baseline", async t => {
      const fixture = await setup(t, stream, stream ? undefined : baseline);
      const samples = [];
      for (let i = 0; i < warmup + rounds; i++) {
        const input = await fixture.create(`Replay ${i}`, `replay-${i}`);
        const received = performance.now();
        const get = async () => {
          const start = performance.now();
          if (stream) return { snapshot: await input.read(), roundtrip_ms: performance.now() - start };
          const res = await fixture.app.api(input.legacy);
          if (res.status === 404) return null;
          assert.equal(res.status, 200);
          const snapshot = z.object({ state: z.string(), text: z.string().optional() }).parse(await res.json());
          return { snapshot: { ...snapshot, progress: undefined }, roundtrip_ms: performance.now() - start };
        };
        const send_json = (response: ServerResponse, content: object[], stop_reason: string) => {
          response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: randomUUID(), role: "assistant",
            type: "message", model, content, stop_reason, usage: { input_tokens: 42, output_tokens: 12 } }));
        };
        const candle = { id: "candle", type: "tool_use", name: "get_candles", input: { instrument: "BTC", interval: "1h" } };
        let upstream_first_ms = 0;
        let upstream_end_ms = 0;
        const replay = async () => {
          const a = await fixture.next(i * 2);
          if (stream) {
            begin(a);
            a.end(message_start() + block_start(0, { ...candle, input: {} })
              + block_delta(0, { type: "input_json_delta", partial_json: JSON.stringify(candle.input) }) + block_stop(0) + stop("tool_use"));
          } else send_json(a, [candle], "tool_use");
          const b = await fixture.next(i * 2 + 1);
          upstream_first_ms = performance.now();
          if (stream) {
            begin(b);
            b.write(start_text() + text_delta(0, first_text));
          }
          await delay(fragment_ms);
          if (stream) b.write(text_delta(0, last_text));
          await delay(fragment_ms);
          upstream_end_ms = performance.now();
          if (stream) b.end(block_stop(0) + stop());
          else send_json(b, [{ type: "text", text: final_text }], "end_turn");
        };
        const observe = async () => {
          let tool_visible_ms: number | null = null;
          let preview_visible_ms: number | null = null;
          const revisions = new Set<number>();
          const http_ms: number[] = [];
          const deadline = performance.now() + 10000;
          for (;;) {
            const polled = await get();
            const seen = performance.now();
            if (polled) {
              const { snapshot, roundtrip_ms } = polled;
              http_ms.push(rounded(roundtrip_ms));
              for (const row of snapshot.progress?.tools ?? []) {
                const tool = tool_result.safeParse(row);
                if (tool.success) tool_visible_ms ??= Date.now() - tool.data.finished_at_ms;
              }
              if (snapshot.progress?.preview) {
                preview_visible_ms ??= rounded(seen - upstream_first_ms);
                revisions.add(snapshot.progress.preview.revision);
              }
              if (snapshot.state === "reply") {
                assert.equal(snapshot.text, final_text);
                return { tool_visible_ms, preview_visible_ms, preview_revisions: revisions.size, http_ms,
                  receipt_to_reply_ms: rounded(seen - received), provider_end_to_reply_ms: rounded(seen - upstream_end_ms) };
              }
              assert.equal(snapshot.state, "pending");
            }
            assert.ok(seen < deadline, "Replay did not reach its final reply");
            await delay(poll_ms);
          }
        };
        const [, sample] = await Promise.all([replay(), observe()]);
        if (i >= warmup) samples.push(sample);
      }
      assert.equal(samples.length, rounds);
      const p95 = (values: (number | null)[]) => {
        const sorted = values.filter((value): value is number => value !== null).sort((a, b) => a - b);
        return sorted[Math.ceil(0.95 * sorted.length) - 1] ?? null;
      };
      t.diagnostic(JSON.stringify({ variant: stream ? "candidate" : "baseline", poll_ms, fragment_ms, warmup, rounds,
        p95_ms: { tool_visible: p95(samples.map(s => s.tool_visible_ms)), preview_visible: p95(samples.map(s => s.preview_visible_ms)),
          http: p95(samples.flatMap(s => s.http_ms)), receipt_to_reply: p95(samples.map(s => s.receipt_to_reply_ms)),
          provider_end_to_reply: p95(samples.map(s => s.provider_end_to_reply_ms)) },
        missing_tool: samples.filter(s => s.tool_visible_ms === null).length,
        fewer_than_two_previews: samples.filter(s => s.preview_revisions < 2).length,
        samples }));
    });
  }
});

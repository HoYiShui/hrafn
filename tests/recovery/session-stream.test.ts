import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { read_messages_stream } from "../../src/adapters/llm/messages-stream.js";
import { step_operations } from "../../src/agent/loop.js";
import { chart_context_result, chart_drawing, chart_drawing_result } from "../../src/contracts/chart.js";
import { get_session_tool_args_json, session_receipt } from "../../src/contracts/conversation.js";
import { run_claim } from "../../src/runtime/run_lifecycle.js";
import { SessionPreviews, session_preview_binding } from "../../src/runtime/session-preview.js";
import { open_database } from "../../src/store/db.js";
import { create_core_fixture_for_tests, reserve_port_for_tests, run_entry_for_tests, wait_for_for_tests } from "../scenarios/core-fixture.js";

const model = "synthetic-messages-sse";
const reply = z.object({ state: z.string(), event_ref: z.uuid(), text: z.string().optional(), chart_drawings: z.array(chart_drawing).optional(),
  progress: z.object({ stage: z.string(), tools: z.array(z.unknown()), can_stop: z.boolean().optional(), preview: z.strictObject({
    attempt: z.uuid(), revision: z.int().positive(), text: z.string(),
  }).optional() }) });
type Snapshot = z.infer<typeof reply>;

for (const stream of [true, false]) {
  test(`stopping a current HTTP input aborts the provider and preserves the next input (stream=${stream})`, { timeout: 30_000 }, async t => {
    const { app, db, create, next, requests, restart } = await setup(t, stream, "src/bootstrap/role-process.ts");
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

async function setup(t: TestContext, stream = true, entry = "src/bootstrap/main.ts") {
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
  const core_env = { ...tools, HRAFN_SESSION_MESSAGES_STREAM: String(stream) };
  let core = await app.start(core_env, entry);
  const db = new DatabaseSync(app.db, { timeout: 1000 });
  t.after(() => db.close());
  const agent = run_entry_for_tests(entry, ["--roles=agent"], { ...tools, HRAFN_DB_PATH: app.db,
    TEST_MODEL_KEY: key, TEST_MODEL: model, TEST_MODEL_URL: `http://127.0.0.1:${address.port}`, TEST_MODEL_TIMEOUT: "6500" });
  t.after(async () => { agent.child.kill("SIGTERM"); await agent.finished; });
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
    core = await app.start(core_env, entry);
  }
  return { app, db, key, create, next, requests, restart };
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

  const other = await fixture.create("Another chart Session", "chart-other");
  await send_tools(command("other-context", "get_chart_context", { instrument: "SOL", interval: viewport.interval }));
  const other_context = chart_context_result.parse(await get_receipt("other-context"));
  assert.deepEqual(other_context.drawings, []);
  await send_tools(command("foreign", "remove_drawing", { ...target, context_ref: other_context.context_ref }));
  assert.deepEqual(await get_receipt("foreign"), invalid_reference);
  await finish();
  assert.equal((await wait_for_snapshot(other.read, result => result.state === "reply")).chart_drawings, undefined);

  const edit = await follow_up("chart-edit", { text: "chart-edit", chart_context: viewport });
  await send_tools(command("edit-context", "get_chart_context", {}),
  command("eth-context", "get_chart_context", { instrument: "ETH", as_of_ms: cutoff }),
  command("hourly-context", "get_chart_context", { interval: "1h", as_of_ms: cutoff }),
  command("foreign-context", "draw_chart", batch));
  const edit_context = chart_context_result.parse(await get_receipt("edit-context"));
  const eth = chart_context_result.parse(await get_receipt("eth-context"));
  const hourly = chart_context_result.parse(await get_receipt("hourly-context"));
  assert.deepEqual(edit_context.drawings, initial);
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
  assert.deepEqual((await history()).map(message => message.result.chart_drawings), [initial, [revised, removed]]);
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
  assert.deepEqual(revoked_context.drawings, initial.slice(1));
  await send_tools(command("revoked-edit", "update_drawing", { ...target, context_ref: revoked_context.context_ref, label: "回退" }));
  assert.deepEqual(await get_receipt("revoked-edit"), invalid_reference);
  await finish();
  assert.equal((await wait_for_snapshot(after_revocation, result => result.state === "reply")).chart_drawings, undefined);
  revoke_reply(id);
  assert.equal((await input.read()).chart_drawings, undefined);
  assert.equal(project.parse(await (await fixture.app.api(input.legacy)).json()).chart_drawings, undefined);
  assert.deepEqual((await history()).map(message => message.result.chart_drawings), [undefined, undefined, undefined]);
  assert.equal(fixture.db.prepare("SELECT count(*) n FROM order_attempts").get()?.n, 0);
  assert.equal(fixture.db.prepare("SELECT count(*) n FROM proposal_decisions").get()?.n, 0);
  assert.equal(fixture.db.prepare("SELECT count(*) n FROM jobs WHERE kind='submit_order'").get()?.n, 0);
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

test("a stream missing message_stop cannot finish the input or retain a preview", async t => {
  const { create, next, db } = await setup(t);
  const input = await create("Streaming truncated reply", "stream-truncated");
  const response = await next(0);
  begin(response);
  response.write(start_text() + text_delta(0, "回复仍在生成。"));
  await wait_for_snapshot(input.read, s => !!s.progress.preview);
  response.end(block_stop(0) + event("message_delta", { delta: { stop_reason: "end_turn" }, usage: { output_tokens: 12 } }));
  const failed = await wait_for_snapshot(input.read, s => s.state === "failed");
  assert.deepEqual(failed.progress, { stage: "failed", tools: [] });
  assert.equal(db.prepare("SELECT count(*) n FROM tool_calls WHERE input_id=?").get(input.event_ref)?.n, 0);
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

test("a Core restart during streaming exposes failure without redispatching or repeating a tool", async t => {
  const { create, next, db, restart, requests } = await setup(t);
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
});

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

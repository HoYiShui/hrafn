import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { z } from "zod";
import { create_core_fixture_for_tests, reserve_port_for_tests, run_entry_for_tests, wait_for_for_tests } from "../scenarios/core-fixture.js";

const model = "synthetic-session-clarification";
const fields = z.looseObject({});
const event = z.object({ event_ref: z.uuid() });
const model_request = z.object({ messages: z.tuple([z.object({ content: z.string() })]).rest(z.unknown()) });
const model_snapshot = z.object({ inputs: z.array(z.object({ input_ref: z.uuid(), active: z.boolean() })) });
const tool = (name: string, input: object) => ({ type: "tool_use", id: randomUUID(), name, input });
const text = (text: string) => ({ type: "text", text });

function reply_for_tests(res: ServerResponse, stop_reason: string, content: object[]) {
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify({ model, role: "assistant", type: "message", id: randomUUID(), stop_reason, content,
    usage: { input_tokens: 42, output_tokens: 12 } }));
}

async function start_clarification_fixture_for_tests(t: TestContext) {
  const fixture = await create_core_fixture_for_tests(t);
  const delivered: { active: string; visible: string[]; messages: unknown[]; response: ServerResponse }[] = [];
  const errors: unknown[] = [];
  const server = createServer(async (req, res) => {
    try {
      assert.equal(req.url, "/v1/messages");
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const { messages } = model_request.parse(JSON.parse(Buffer.concat(chunks).toString()));
      const { inputs } = model_snapshot.parse(JSON.parse(messages[0].content));
      const active = inputs.find(input => input.active);
      assert.ok(active);
      delivered.push({ active: active.input_ref, visible: inputs.map(input => input.input_ref), messages, response: res });
    } catch (error) { errors.push(error); res.destroy(); }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const model_url = `http://127.0.0.1:${address.port}`;
  t.after(async () => {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
    assert.deepEqual(errors, []);
  });
  const tools = { TOOL_RUNTIME_PORT: String(await reserve_port_for_tests()), TOOL_RUNTIME_TOKEN: randomUUID() };
  await fixture.start(tools);
  const db = new DatabaseSync(fixture.db, { timeout: 1000 });
  t.after(() => db.close());
  async function start_agent() {
    const agent = run_entry_for_tests("src/bootstrap/main.ts", ["--roles=agent"], { ...tools, HRAFN_DB_PATH: fixture.db,
      ANTHROPIC_BASE_URL: model_url, ANTHROPIC_API_KEY: randomUUID(), LLM_MODEL: model, LLM_TIMEOUT_MS: "6000" });
    t.after(async () => { agent.child.kill("SIGTERM"); await agent.finished; });
    await wait_for_for_tests(() => agent.stdout.includes("agent_ready"), 8000);
    return agent;
  }
  async function post(session: string, body: object, id = randomUUID().toString()) {
    const res = await fixture.api(`/v1/sessions${session && `/${session}`}`, { method: "POST", body, id });
    assert.equal(res.status, 200);
    return fields.parse(await res.json());
  }
  const session = z.uuid().parse((await post("", { name: "Synthetic clarification" })).session_ref);
  const scope = `?scope=session:${session}`;
  async function send(id: string, text: string) {
    const res = await fixture.api(`/v1/messages${scope}`, { method: "POST", id, body: { text } });
    assert.equal(res.status, 201);
    return event.parse(await res.json()).event_ref;
  }
  async function read(id: string, endpoint: "results" | "receipts") {
    const res = await fixture.api(`/v1/${endpoint}/${id}${scope}`);
    assert.equal(res.status, 200);
    return fields.parse(await res.json());
  }
  async function next_model_request() {
    await wait_for_for_tests(() => delivered.length > 0);
    const request = delivered.shift();
    assert.ok(request);
    return request;
  }
  const get_input = db.prepare(`SELECT semantic_status,run_id,incorporated_checkpoint_id,resolved_by_event_id,
    resolution_json,processing_json,clarification_json,clarification_message_id,resolved_at FROM inbox_events WHERE id=?`);
  return { db, session, post, send, read, start_agent, next_model_request, get_input };
}

for (const [test_name, scenario] of [
  ["finishes a failed clarification answer", "standalone"],
  ["resumes an incorporated follow-up after finishing a failed clarification answer", "batch"],
  ["refuses a clarification backlink absent from the successful tool result", "mismatch"],
]) {
  test(`Session ${test_name}`, async t => {
    const app = await start_clarification_fixture_for_tests(t);
    const post = (body: object, id?: string) => app.post(app.session, body, id);
    const draft = await post({ kind: "account_bind", account_ref: "demo-empty" });
    const approve = fields.parse(draft.approve);
    const proposal_ref = z.uuid().parse(app.db.prepare("SELECT id FROM proposals WHERE session_id=?").get(app.session)?.id);
    const run_status = app.db.prepare("SELECT status FROM agent_runs WHERE id=?");
    const first_agent = await app.start_agent();
    async function open_clarification(id: string) {
      const ref = await app.send(id, "等等，先让我核对绑定提案");
      const question = await app.next_model_request();
      assert.equal(question.active, ref);
      reply_for_tests(question.response, "tool_use", [tool("record_input_processing", { kind: "blocking_clarification",
        targets: [{ kind: "proposal", proposal_ref }], question: { content: "要改动绑定提案吗？" } })]);
      await wait_for_for_tests(() => {
        const row = app.get_input.get(ref);
        return row?.semantic_status === "needs_clarification" && run_status.get(row.run_id ?? null)?.status === "succeeded";
      });
      return ref;
    }
    const a = await open_clarification("question-origin");
    const extra = scenario === "mismatch" ? await open_clarification("untouched-question-origin") : undefined;
    const question = await app.read("question-origin", "results");
    assert.equal(question.text, "要改动绑定提案吗？");
    assert.equal((await post({ kind: "finish_text", input_ref: a })).reason, "not_finishable");
    assert.equal((await post(approve, "open-clarification")).reason, "pending_text");

    first_agent.child.kill("SIGTERM");
    assert.equal((await first_agent.finished).status, 0);
    const c_requested = scenario === "batch";
    const explanation = c_requested ? "用户明确放弃原请求" : "用户明确说明无需修改绑定提案";
    const kind = c_requested ? "abandoned_request" : "clarified_without_change";
    const b = await app.send("answer", explanation);
    const receipt = await app.read("answer", "receipts");
    const c = c_requested ? await app.send("follower", "下一步怎么查绑定状态？") : undefined;
    await app.start_agent();
    const resolution = await app.next_model_request();
    assert.equal(resolution.active, b);
    assert.deepEqual(resolution.visible, c ? [b, c] : [b]);
    const resolution_args = { clarification_refs: [a], resolution: { kind, explanation } };
    const resolve = tool("record_clarification_resolution", resolution_args);
    const wrong_ref = tool(resolve.name, { ...resolution_args, clarification_refs: [a, randomUUID()] });
    const repeat = tool(resolve.name, resolution_args);
    reply_for_tests(resolution.response, "tool_use", [wrong_ref, resolve, repeat]);
    const continuation = await app.next_model_request();
    assert.equal(continuation.active, b);
    const output = z.object({ content: z.array(z.object({ tool_use_id: z.string(), content: z.string() })) }).parse(continuation.messages[2]);
    assert.deepEqual(output.content.map(item => item.tool_use_id), [wrong_ref.id, resolve.id, repeat.id]);
    assert.deepEqual(JSON.parse(z.string().parse(output.content[0]?.content)), { kind: "rejected", reason: "invalid_reference" });
    for (const item of output.content.slice(1)) assert.deepEqual(JSON.parse(item.content),
      { closures: [{ clarification_ref: a, resolved_by_input_ref: b }] });
    const closed = app.get_input.get(a);
    assert.partialDeepStrictEqual(closed, { semantic_status: "resolved", resolved_by_event_id: b });
    const persisted = app.db.prepare(`SELECT id,status,result_json FROM tool_calls WHERE input_id=? AND tool_name=?
      AND status='succeeded' AND canonical_call_id IS NULL`)
      .get(b, resolve.name);
    assert.ok(persisted);
    assert.equal(persisted.status, "succeeded");
    assert.deepEqual(JSON.parse(z.string().parse(persisted.result_json)), { closures: [{ clarification_ref: a, resolved_by_input_ref: b }] });
    assert.deepEqual(JSON.parse(z.string().parse(closed?.resolution_json)), { kind, explanation, tool_call_ref: persisted.id });
    assert.equal(app.db.prepare("SELECT count(*) n FROM tool_calls WHERE canonical_call_id=? AND status='succeeded'")
      .get(persisted.id ?? null)?.n, 1);

    const finish = { kind: "finish_text", input_ref: b };
    assert.equal((await post(finish, "premature-finish")).reason, "not_finishable");
    assert.equal((await post(approve, "before-truncation")).reason, "pending_text");
    reply_for_tests(continuation.response, "max_tokens", [text("回复被截断")]);
    const run = z.uuid().parse(app.get_input.get(b)?.run_id);
    await wait_for_for_tests(() => run_status.get(run)?.status === (c ? "queued" : "failed"));
    if (extra) {
      assert.equal(app.get_input.get(extra)?.semantic_status, "needs_clarification");
      const changed = app.db.prepare(`UPDATE inbox_events SET semantic_status='resolved',needs_clarification=0,
        resolved_by_event_id=?,resolution_json=?,resolved_at=?,processed_at=max(received_at,?) WHERE id=?`)
        .run(b, closed?.resolution_json ?? null, closed?.resolved_at ?? null, closed?.resolved_at ?? null, extra);
      assert.equal(changed.changes, 1);
      assert.equal((await post(finish)).reason, "not_finishable");
      assert.equal((await post({ kind: "withdraw_text", input_ref: b })).reason, "not_withdrawable");
      assert.equal((await post(approve)).reason, "pending_text");
      assert.equal(app.get_input.get(b)?.semantic_status, "pending");
      assert.deepEqual(app.get_input.get(a), closed);
      return;
    }
    assert.equal(app.get_input.get(b)?.semantic_status, "pending");
    const failure = await app.read("answer", "results");
    assert.equal(failure.state, "failed");
    const blocked = await post(approve, "blocked-after-truncation");
    assert.equal(blocked.reason, "pending_text");
    const withdrawn = await post({ kind: "withdraw_text", input_ref: b });
    assert.equal(withdrawn.reason, "not_withdrawable");
    if (c) {
      assert.equal(app.get_input.get(c)?.incorporated_checkpoint_id, app.get_input.get(b)?.incorporated_checkpoint_id);
      assert.equal((await app.read("follower", "results")).state, "pending");
    }
    const other = z.uuid().parse((await app.post("", { name: "Other synthetic session" })).session_ref);
    assert.equal((await app.post(other, finish)).reason, "not_finishable");
    const finished = await post(finish, "finish-answer");
    t.diagnostic(JSON.stringify({ follower: !!c, failure: failure.state, barrier: blocked.reason,
      withdrawal: withdrawn.reason, finish: finished.state, finish_reason: finished.reason }));
    assert.partialDeepStrictEqual(finished, { state: "finished", finished_input_ref: b, retained_refs: [a] });
    assert.match(String(failure.notice), /finish_text/);
    assert.ok(String(failure.notice).includes(a));
    assert.equal(blocked.pending_input_ref, b);
    assert.deepEqual(await post(finish, "finish-answer"), finished);
    assert.equal((await post(finish, "premature-finish")).reason, "not_finishable");
    assert.deepEqual(app.get_input.get(a), closed);
    assert.deepEqual(app.db.prepare("SELECT id,status,result_json FROM tool_calls WHERE id=?").get(persisted.id ?? null), persisted);
    assert.partialDeepStrictEqual(JSON.parse(z.string().parse(app.get_input.get(b)?.processing_json)),
      { kind: "finished_text", retained_refs: [a], outcome: { kind: "no_reply" } });
    assert.equal((await app.read("answer", "results")).state, "no_reply");
    assert.deepEqual(await app.read("answer", "receipts"), receipt);
    assert.deepEqual(await app.read("question-origin", "results"), question);
    if (c) {
      const follower = await app.next_model_request();
      assert.equal(follower.active, c);
      assert.deepEqual(follower.visible, [c]);
      assert.equal((await post(approve, "waiting-for-follower")).reason, "pending_text");
      reply_for_tests(follower.response, "end_turn", [text("从会话读取绑定状态")]);
      await wait_for_for_tests(() => app.get_input.get(c)?.semantic_status === "processed");
      assert.equal((await app.read("follower", "results")).text, "从会话读取绑定状态");
    }
    assert.deepEqual(await post(approve, "blocked-after-truncation"), blocked);
    assert.equal(app.db.prepare("SELECT count(*) n FROM account_bindings").get()?.n, 0);
    assert.equal((await post(approve, "fresh-approval")).state, "active");
  });
}

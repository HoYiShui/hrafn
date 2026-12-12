import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { wait_for_for_tests } from "../../../tests/scenarios/core-fixture.ts";

const model = "synthetic-session";
const reply_text = "Synthetic reply for the first Session";
const reply_input = "Synthetic input for a plain reply";
const failed_input = "Synthetic input for a retained observation";
const unknown = { kind: "unknown", reason: "Omitted in the synthetic fixture" };
const evidence = { kind: "evidence", content: {
  claim: "Synthetic observation", sources: [{ kind: "current_input" }],
  event_time: unknown, published_time: unknown, acquired_time: unknown,
  market: { kind: "not_applicable", reason: "No market data" },
  verification: { kind: "unverified", limitations: "Synthetic input" }, assessments: [], dependents: [],
} };
const not_found = { exit: 9, code: "NOT_FOUND" };
const model_request = z.object({ model: z.literal(model), messages: z.array(z.object({
  role: z.string(), content: z.unknown(),
})).min(1) });
const model_inputs = z.object({ inputs: z.array(z.object({
  input_ref: z.uuid(), active: z.boolean(), text: z.string(),
})) });

function answer(res, content, stop_reason) {
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify({ model, role: "assistant", type: "message", id: randomUUID(),
    usage: { input_tokens: 42, output_tokens: 12 }, content, stop_reason }));
}

export async function verify_session_conversation({ cli, db_path, start_agent, wait_ready, assert_port_closed, signal }) {
  async function send(name, text) {
    const created = await cli(["session", "new", "--request-id", randomUUID()], { input: JSON.stringify({ name }) });
    const session_ref = z.uuid().parse(created.session_ref);
    const args = ["--scope", `session:${session_ref}`, "--request-id", randomUUID()];
    const { notice, ...accepted } = await cli(["send", ...args], { input: text });
    assert.partialDeepStrictEqual(accepted, { schema_version: 1, kind: "accepted", seq: 2 });
    const event_ref = z.uuid().parse(accepted.event_ref);
    assert.ok(notice.includes(event_ref));
    const receipt = () => cli(["receipt", ...args]);
    const result = (options) => cli(["result", ...args], options);
    assert.deepEqual(await receipt(), accepted);
    await result(not_found);
    return { session_ref, args, event_ref, accepted, receipt, result };
  }

  const first = await send("Synthetic reply Session", reply_input);
  const second = await send("Synthetic recovery Session", failed_input);
  assert.notEqual(first.accepted.scope_ref, second.accepted.scope_ref);
  console.log("session-conversation send=accepted receipt=matched unclaimed_exit=9 code=NOT_FOUND sessions=2");

  let held_reply;
  let continuation_ref;
  let model_failed = false;
  let agent;
  const calls = [];
  const server = createServer(async (req, res) => {
    try {
      assert.equal(req.method, "POST");
      assert.equal(req.url, "/v1/messages");
      const chunks = [];
      let bytes = 0;
      for await (const chunk of req) {
        bytes += chunk.length;
        assert.ok(bytes <= 1_048_576);
        chunks.push(chunk);
      }
      const body = Buffer.concat(chunks).toString("utf8");
      const { messages } = model_request.parse(JSON.parse(body));
      const { inputs } = model_inputs.parse(JSON.parse(messages[0].content));
      const [input] = inputs;
      assert.equal(inputs.length, 1);
      assert.equal(input.active, true);
      if (input.input_ref === first.event_ref) {
        assert.equal(input.text, reply_input);
        assert.ok(!body.includes(failed_input) && !body.includes(second.event_ref));
        assert.equal(messages.length, 1);
        assert.equal(held_reply, undefined);
        calls.push("reply");
        held_reply = res;
      } else {
        assert.equal(input.input_ref, second.event_ref);
        assert.equal(input.text, failed_input);
        assert.ok(!body.includes(reply_input) && !body.includes(first.event_ref) && !body.includes(reply_text));
        if (messages.length === 1) {
          calls.push("evidence");
          answer(res, [{ type: "tool_use", id: "synthetic-evidence", name: "record_evidence", input: evidence }], "tool_use");
        } else {
          assert.equal(messages.length, 3);
          const [saved] = z.tuple([z.object({ type: z.literal("tool_result"),
            tool_use_id: z.literal("synthetic-evidence"), content: z.string(),
          })]).parse(messages[2].content);
          continuation_ref = z.uuid().parse(JSON.parse(saved.content).record_ref);
          calls.push("continuation");
          answer(res, [{ type: "text", text: "Synthetic truncated reply" }], "max_tokens");
        }
      }
    } catch {
      model_failed = true;
      res.destroy();
    }
  });

  const db = new DatabaseSync(db_path, { readOnly: true });
  const event = (ref) => ({ schema_version: 1, kind: "result", event_ref: ref });
  const session = (ref, body) => cli(["session", ref, "--request-id", randomUUID()], { input: JSON.stringify(body) });
  const wait = (condition) => wait_for_for_tests(() => {
    signal.throwIfAborted();
    assert.ok(!model_failed, "synthetic model request did not match the fixture");
    return condition();
  }, 7_000);
  const run_status = db.prepare(`SELECT r.status FROM inbox_events e JOIN agent_runs r ON r.id=e.run_id WHERE e.id=?`);
  const status = (ref) => run_status.get(ref)?.status;
  const listening = AbortSignal.any([signal, AbortSignal.timeout(2_000)]);
  let port;
  try {
    server.listen({ host: "127.0.0.1", port: 0 });
    await once(server, "listening", { signal: listening });
    ({ port } = server.address());
    agent = start_agent({ ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`, ANTHROPIC_API_KEY: randomUUID(),
      LLM_MODEL: model, LLM_TIMEOUT_MS: "12000" });
    await wait_ready(agent, "agent_ready");
    await wait(() => held_reply !== undefined);
    const first_event = event(first.event_ref);
    assert.deepEqual(await first.result(), { ...first_event, state: "pending" });
    answer(held_reply, [{ type: "text", text: reply_text }], "end_turn");
    await wait(() => status(first.event_ref) === "succeeded" && status(second.event_ref) === "failed");
    const reply = await first.result();
    assert.partialDeepStrictEqual(reply, { ...first_event, state: "reply", text: reply_text, delivery: { status: "available" } });
    const wrong_scope_args = ["--scope", `session:${second.session_ref}`, ...first.args.slice(2)];
    await cli(["receipt", ...wrong_scope_args], not_found);
    await cli(["result", ...wrong_scope_args], not_found);
    console.log("session-conversation admitted=pending reply=available wrong_scope_exit=9");

    const second_event = event(second.event_ref);
    const failure = await second.result();
    assert.partialDeepStrictEqual(failure, { ...second_event, state: "failed" });
    const finish = { kind: "finish_text", input_ref: second.event_ref };
    assert.ok(failure.notice.includes(JSON.stringify(finish)));
    const retained = z.uuid().parse(continuation_ref);
    assert.ok(failure.notice.includes(retained));
    const read_records = async (ref) => (await cli(["session", ref])).context.records;
    assert.deepEqual(await read_records(first.session_ref), []);
    const records = await read_records(second.session_ref);
    assert.equal(records.length, 1);
    assert.partialDeepStrictEqual(records, [{ kind: "evidence", record_ref: retained, content: { input_ref: second.event_ref } }]);
    assert.partialDeepStrictEqual(await session(first.session_ref, finish), { state: "refused", reason: "not_finishable" });
    assert.deepEqual(await second.result(), failure);
    assert.partialDeepStrictEqual(await session(second.session_ref, finish), {
      state: "finished", finished_input_ref: second.event_ref, retained_refs: [retained],
    });
    assert.deepEqual(await second.result(), { ...second_event, state: "no_reply" });
    assert.deepEqual(await second.receipt(), second.accepted);
    assert.deepEqual(await read_records(second.session_ref), records);
    assert.deepEqual(await first.result(), reply);
    assert.ok(!model_failed, "synthetic model request did not match the fixture");
    assert.deepEqual(calls.sort(), ["continuation", "evidence", "reply"]);
    const counts = db.prepare(`SELECT (SELECT count(*) FROM orders) AS orders,
      (SELECT count(*) FROM order_attempts) AS order_attempts,
      (SELECT count(*) FROM outbox_messages WHERE dedupe_key=?) AS replies,
      (SELECT count(*) FROM outbox_messages WHERE dedupe_key=?) AS recovered_replies`)
      .get(`http:reply:${first.event_ref}`, `http:reply:${second.event_ref}`);
    assert.deepEqual({ ...counts }, { orders: 0, order_attempts: 0, replies: 1, recovered_replies: 0 });
    console.log("session-conversation failed=finish_text wrong_session=not_finishable same_origin=no_reply evidence_retained=1 model_calls=3 cross_talk=0 orders=0 order_attempts=0");
  } finally {
    db.close();
    try {
      if (agent) {
        await agent.stop();
        const result = await agent.finished;
        if (!signal.aborted) {
          assert.equal(result.status, 0);
          assert.equal(result.signal, null);
          console.log("session-conversation agent_stopped=ok");
        }
      }
    } finally {
      const closed = new Promise((resolve) => server.close(resolve));
      server.closeAllConnections();
      await closed;
      if (port !== undefined) {
        await assert_port_closed(port);
        console.log("session-conversation model_closed=ok");
      }
    }
  }
}

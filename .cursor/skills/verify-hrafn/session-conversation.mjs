import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { wait_for_for_tests } from "../../../tests/scenarios/core-fixture.ts";

const model = "synthetic-session";
const reply_text = "Synthetic reply for the first Session";
const not_found = { exit: 9, code: "NOT_FOUND" };
const conflict = { exit: 10, code: "IDEMPOTENCY_CONFLICT" };
const unknown = { kind: "unknown", reason: "Omitted in the synthetic fixture" };
const evidence = { kind: "evidence", content: {
  claim: "Synthetic observation", sources: [{ kind: "current_input" }],
  event_time: unknown, published_time: unknown, acquired_time: unknown,
  market: { kind: "not_applicable", reason: "No market data" },
  verification: { kind: "unverified", limitations: "Synthetic input" }, assessments: [], dependents: [],
} };
const model_request = z.object({ model: z.literal(model), messages: z.array(z.object({
  role: z.string(), content: z.unknown(),
})).min(1) });
const model_input = z.object({
  inputs: z.tuple([z.object({ input_ref: z.uuid(), active: z.boolean(), text: z.string() })]),
  context: z.object({ system: z.object({ name: z.string() }), records: z.array(z.unknown()), history: z.array(z.unknown()) }),
  basis: z.object({ evidence_ref: z.uuid().nullable() }),
});
const evidence_tool = { type: "tool_use", id: "synthetic-evidence", name: "record_evidence", input: evidence };

function assert_evidence(record, input) {
  assert.partialDeepStrictEqual(record, {
    kind: "evidence", input_ref: input.event_ref, original: input.text,
    content: { claim: evidence.content.claim, verification: evidence.content.verification },
  });
}

function answer(res, content, stop_reason) {
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify({ model, role: "assistant", type: "message", id: randomUUID(),
    usage: { input_tokens: 42, output_tokens: 12 }, content, stop_reason }));
}

export async function verify_session_conversation({ cli, db_path, start_agent, wait_ready, assert_port_closed, signal }) {
  async function send_session_text(name, text) {
    const created = await cli(["session", "new", "--request-id", randomUUID()], { input: JSON.stringify({ name }) });
    const session_ref = z.uuid().parse(created.session_ref);
    const args = ["--scope", `session:${session_ref}`, "--request-id", randomUUID()];
    const send = (input, options) => cli(["send", ...args], { input, ...options });
    const submitted = await send(text);
    const { notice, ...accepted } = submitted;
    assert.partialDeepStrictEqual(accepted, { schema_version: 1, kind: "accepted", seq: 2 });
    const event_ref = z.uuid().parse(accepted.event_ref);
    assert.ok(notice.includes(event_ref));
    const receipt = () => cli(["receipt", ...args]);
    const result = (options) => cli(["result", ...args], options);
    assert.deepEqual(await receipt(), accepted);
    const unclaimed_exit = await result(not_found);
    return { name, text, session_ref, args, event_ref, submitted, accepted, send, receipt, result, unclaimed_exit };
  }

  const first = await send_session_text("Synthetic reply Session", "Synthetic input for a plain reply");
  const second = await send_session_text("Synthetic recovery Session", "Synthetic input for a retained observation");
  assert.notEqual(first.accepted.scope_ref, second.accepted.scope_ref);

  let held_reply;
  let continuation_ref;
  let model_error;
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
      const { inputs: [input], context, basis } = model_input.parse(JSON.parse(messages[0].content));
      const [owner, other] = input.input_ref === first.event_ref ? [first, second] : [second, first];
      assert.deepEqual(input, { input_ref: owner.event_ref, active: true, text: owner.text });
      assert.equal(context.system.name, owner.name);
      assert.deepEqual(context.history, []);
      for (const foreign of [other.event_ref, other.text, other.name, owner === first ? evidence.content.claim : reply_text]) {
        assert.ok(!body.includes(foreign));
      }
      if (messages.length === 1) {
        assert.equal(messages[0].role, "user");
        assert.deepEqual(context.records, []);
        assert.equal(basis.evidence_ref, null);
        if (owner === first) {
          assert.equal(held_reply, undefined);
          calls.push("reply");
          held_reply = res;
        } else {
          calls.push("evidence");
          answer(res, [evidence_tool], "tool_use");
        }
        return;
      }
      assert.equal(owner, second);
      assert.deepEqual(messages.map(({ role }) => role), ["user", "assistant", "user"]);
      assert.deepEqual(messages[1].content, [evidence_tool]);
      const [saved] = z.tuple([z.strictObject({ type: z.literal("tool_result"),
        tool_use_id: z.literal(evidence_tool.id), content: z.string(),
      })]).parse(messages[2].content);
      const result = z.object({ record_ref: z.uuid(), revision: z.literal(1) }).parse(JSON.parse(saved.content));
      assert.equal(basis.evidence_ref, result.record_ref);
      assert.equal(context.records.length, 1);
      const [record] = context.records;
      assert.partialDeepStrictEqual(record, { kind: "evidence", record_ref: result.record_ref, revision: result.revision });
      assert_evidence(JSON.parse(record.content_json), owner);
      continuation_ref = result.record_ref;
      calls.push("continuation");
      answer(res, [{ type: "text", text: "Synthetic truncated reply" }], "max_tokens");
    } catch (error) {
      model_error ??= error;
      res.destroy();
    }
  });

  const db = new DatabaseSync(db_path, { readOnly: true });
  const event = (ref) => ({ schema_version: 1, kind: "result", event_ref: ref });
  const write_session = (ref, body, request_id = randomUUID()) =>
    cli(["session", ref, "--request-id", request_id], { input: JSON.stringify(body) });
  const read_records = async (ref) => (await cli(["session", ref])).context.records;
  const wait = (condition) => wait_for_for_tests(() => {
    signal.throwIfAborted();
    if (model_error) throw model_error;
    return condition();
  }, 7_000);
  const run_status = db.prepare(`SELECT r.status FROM inbox_events e JOIN agent_runs r ON r.id=e.run_id WHERE e.id=?`);
  const status = (ref) => run_status.get(ref)?.status;
  const count_activity = db.prepare(`WITH inputs AS (
    SELECT id, scope_id FROM inbox_events WHERE source='http' AND json_type(payload_json,'$.text')='text'
  ), replies AS (
    SELECT o.scope_id, o.dedupe_key FROM outbox_messages o JOIN inputs i ON o.dedupe_key='http:reply:'||i.id
  ) SELECT (SELECT count(*) FROM model_calls) AS model_calls,
    (SELECT count(*) FROM inputs) AS inputs,
    (SELECT count(*) FROM replies) AS replies,
    (SELECT count(*) FROM replies WHERE scope_id=? AND dedupe_key=?) AS first_replies,
    (SELECT count(*) FROM orders) AS orders,
    (SELECT count(*) FROM order_attempts) AS order_attempts`);
  const get_activity = () => ({ ...count_activity.get(first.accepted.scope_ref, `http:reply:${first.event_ref}`) });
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
    const pending = await first.result();
    assert.deepEqual(pending, { ...first_event, state: "pending" });
    answer(held_reply, [{ type: "text", text: reply_text }], "end_turn");
    await wait(() => status(first.event_ref) === "succeeded" && status(second.event_ref) === "failed");
    const reply = await first.result();
    assert.partialDeepStrictEqual(reply, { ...first_event, state: "reply", text: reply_text, delivery: { status: "available" } });
    const wrong_scope_args = ["--scope", `session:${second.session_ref}`, ...first.args.slice(2)];
    const wrong_scope_receipt_exit = await cli(["receipt", ...wrong_scope_args], not_found);
    const wrong_scope_result_exit = await cli(["result", ...wrong_scope_args], not_found);

    const second_event = event(second.event_ref);
    const failure = await second.result();
    assert.partialDeepStrictEqual(failure, { ...second_event, state: "failed" });
    const finish = { kind: "finish_text", input_ref: second.event_ref };
    assert.ok(failure.notice.includes(JSON.stringify(finish)));
    const retained = z.uuid().parse(continuation_ref);
    assert.ok(failure.notice.includes(retained));
    const records = await read_records(second.session_ref);
    assert.equal(records.length, 1);
    assert.partialDeepStrictEqual(records[0], { kind: "evidence", record_ref: retained, revision: 1 });
    assert_evidence(records[0].content, second);
    const refused = await write_session(first.session_ref, finish);
    assert.partialDeepStrictEqual(refused, { state: "refused", reason: "not_finishable" });
    assert.deepEqual(await second.result(), failure);
    const before_replays = get_activity();
    const finish_id = randomUUID();
    const finished = await write_session(second.session_ref, finish, finish_id);
    assert.partialDeepStrictEqual(finished, { state: "finished", finished_input_ref: second.event_ref });
    assert.deepEqual(finished.retained_refs, [retained]);
    const no_reply = await second.result();
    assert.deepEqual(no_reply, { ...second_event, state: "no_reply" });
    const finish_replay = await write_session(second.session_ref, finish, finish_id);
    assert.deepEqual(finish_replay, finished);

    const conflict_exits = [];
    for (const input of [first, second]) {
      assert.deepEqual(await input.send(input.text), input.submitted);
      conflict_exits.push(await input.send(`${input.text} changed`, conflict));
      assert.deepEqual(await input.receipt(), input.accepted);
    }
    assert.deepEqual(await first.result(), reply);
    assert.deepEqual(await second.result(), no_reply);
    assert.deepEqual(await read_records(first.session_ref), []);
    assert.deepEqual(await read_records(second.session_ref), records);
    if (model_error) throw model_error;
    assert.deepEqual(calls.sort(), ["continuation", "evidence", "reply"]);
    const counts = get_activity();
    assert.deepEqual(counts, before_replays);
    return {
      unclaimed_exits: [first.unclaimed_exit, second.unclaimed_exit],
      wrong_scope_exits: [wrong_scope_receipt_exit, wrong_scope_result_exit],
      conflict_exits,
      admitted: pending.state, reply: reply.state, delivery: reply.delivery.status, failed: failure.state,
      wrong_session: refused.reason, finish_replay: finish_replay.state, recovered: no_reply.state,
      evidence_retained: finished.retained_refs.length, model_requests: calls.length, ...counts,
    };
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

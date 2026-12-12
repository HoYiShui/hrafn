import assert from "node:assert/strict";
import { test } from "node:test";
import { parse_session_reply, session_tools } from "../../src/contracts/conversation.js";
import { parse_general_reply, TruncatedMessageError } from "../../src/contracts/general.js";

const signed = { type: "thinking", thinking: "", signature: " +abc==\n" };
const read = { type: "tool_use", id: "one", name: "build_session_context", input: {} };
const reply = (blocks: object[], stop_reason = "tool_use") => JSON.stringify({ role: "assistant", type: "message",
  id: "synthetic", usage: { input_tokens: 1, output_tokens: 1 }, content: [signed, ...blocks], stop_reason });

test("Session evidence uses fixed-length arrays with a single item schema on the wire", () => {
  const tools = JSON.parse(JSON.stringify(session_tools));
  const schema = tools.find((tool: { name: string }) => tool.name === "record_evidence").input_schema;
  const { sources, assessments, dependents } = schema.properties.content.properties;
  for (const [field, count] of [[sources, 1], [assessments, 0], [dependents, 0]]) {
    assert.equal(field.type, "array");
    assert.equal(field.minItems, count);
    assert.equal(field.maxItems, count);
    assert.equal(Array.isArray(field.items), false);
    assert.equal(Object.hasOwn(field, "additionalItems"), false);
  }
  assert.equal(sources.items.properties.kind.const, "current_input");
  assert.deepEqual(assessments.items, {});
  assert.deepEqual(dependents.items, {});
  assert.doesNotMatch(JSON.stringify(tools), /"items":\[/);
});

test("Session tool batches preserve signatures, exclude approval and reject truncated prefixes", () => {
  assert.deepEqual(session_tools.map(t => t.name).sort(), ["build_session_context", "cancel_watch", "record_clarification_resolution",
    "record_evidence", "record_input_processing", "record_memory", "register_watch"]);
  const next = { ...read, id: "two" };
  const parsed = parse_session_reply(reply([read, next]));
  assert.deepEqual(parsed.content, [signed, read, next]);
  assert.deepEqual(parsed.tools.map(call => call.tool_use_id), ["one", "two"]);
  assert.throws(() => parse_session_reply(reply([read, next], "max_tokens")), TruncatedMessageError);
  assert.throws(() => parse_general_reply(reply([read])));
  for (const block of [read, { ...next, name: "record_binding_confirmation" }, { ...next, name: "record_order_confirmation" },
    { ...next, name: "submit_background_result" }, { ...next, name: "record_general_input_processing" },
    { ...next, input: { session_ref: "another" } }, { ...next, input: { input_ref: "old" } },
    { ...next, input: { target: "elsewhere" } }, { ...next, caller: { type: "indirect" } }]) {
    assert.throws(() => parse_session_reply(reply([read, block])));
  }
  assert.throws(() => parse_session_reply(reply([], "end_turn")));
  const final = parse_session_reply(reply([{ type: "text", text: "answer" }], "end_turn"));
  assert.equal(final.tools[0]?.tool_name, "record_input_processing");
});

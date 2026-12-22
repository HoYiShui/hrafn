import assert from "node:assert/strict";
import { test } from "node:test";
import { parse_session_reply, session_receipt, session_tools } from "../../src/contracts/conversation.js";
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

test("Session tool batches preserve signatures, reject truncated prefixes and expose no order dispatch", () => {
  assert.deepEqual(session_tools.map(t => t.name).sort(), ["build_session_context", "cancel_watch", "create_proposal",
    "get_account_facts", "get_candles", "get_episode", "get_market_snapshot", "get_proposal_view", "list_episodes", "list_watches",
    "record_clarification_resolution", "record_evidence", "record_fact_attribution", "record_input_processing", "record_memory",
    "record_order_confirmation", "register_watch", "replace_proposal_items", "search_context"]);
  const next = { ...read, id: "two" };
  const parsed = parse_session_reply(reply([read, next]));
  assert.deepEqual(parsed.content, [signed, read, next]);
  assert.deepEqual(parsed.tools.map(call => call.tool_use_id), ["one", "two"]);
  assert.throws(() => parse_session_reply(reply([read, next], "max_tokens")), TruncatedMessageError);
  assert.throws(() => parse_general_reply(reply([read])));
  const selection = { ...next, name: "record_order_confirmation", input: {
    view_ref: "c31d95d4-e57a-4dc2-a093-d4b08d532a51", item_refs: ["a9000cc5-8cd4-4357-8a50-5f0cff00dd78"], decision: "approve",
  } };
  assert.equal(parse_session_reply(reply([selection])).tools[0]?.tool_name, "record_order_confirmation");
  assert.throws(() => parse_general_reply(reply([selection])));
  for (const block of [read, { ...next, name: "record_binding_confirmation" }, { ...next, name: "record_order_confirmation" },
    { ...next, name: "dispatch_order" }, { ...next, name: "submit_order" },
    { ...next, name: "submit_background_result" }, { ...next, name: "record_general_input_processing" },
    { ...next, input: { session_ref: "another" } }, { ...next, input: { input_ref: "old" } },
    { ...next, input: { target: "elsewhere" } }, { ...next, caller: { type: "indirect" } }]) {
    assert.throws(() => parse_session_reply(reply([read, block])));
  }
  assert.throws(() => parse_session_reply(reply([], "end_turn")));
  const final = parse_session_reply(reply([{ type: "text", text: "answer" }], "end_turn"));
  assert.equal(final.tools[0]?.tool_name, "record_input_processing");
});

test("account facts takes no model selectors and has a dedicated Session receipt", () => {
  const name = "get_account_facts";
  const block = { ...read, name };
  assert.deepEqual(session_tools.find(tool => tool.name === name)?.input_schema,
    { type: "object", properties: {}, additionalProperties: false });
  assert.deepEqual(parse_session_reply(reply([block])).tools, [{ tool_use_id: "one", tool_name: name, args_json: "{}" }]);
  assert.throws(() => parse_general_reply(reply([block])));
  for (const input of [{ account_ref: "demo-open" }, { session_ref: "another" }, { refresh: false }, { address: "other" }]) {
    assert.throws(() => parse_session_reply(reply([{ ...block, input }])));
  }
  const ref = "a9000cc5-8cd4-4357-8a50-5f0cff00dd78";
  const value = { kind: "account_facts", account: { status: "unknown", reason: "no_active_binding" } };
  const envelope = { kind: "session_tool", schema_version: 1, tool_name: name, tool_call_ref: ref, input_ref: ref };
  const accepts = (tool_name: string, value: unknown) => session_receipt.safeParse({ ...envelope, tool_name,
    outcome: { kind: "accepted", value } }).success;
  assert.equal(accepts(name, value), true);
  assert.equal(accepts(name, { ...value, account: { ...value.account, credential_config_ref: "secret" } }), false);
  assert.equal(accepts(name, { record_ref: ref, revision: 1 }), false);
  assert.equal(accepts("build_session_context", value), false);
});

test("attribution tool args carry no host or approval fields and receipts bind their input", () => {
  const input_ref = "c31d95d4-e57a-4dc2-a093-d4b08d532a51";
  const ref = "a9000cc5-8cd4-4357-8a50-5f0cff00dd78";
  const name = "record_fact_attribution";
  const input = { fact: { kind: "fill", fill_ref: ref }, expected_revision: 1, basis: "Keep this pending",
    target: { kind: "unresolved" } };
  const block = { ...read, name, input };
  const schema = session_tools.find(tool => tool.name === name)?.input_schema;
  assert.ok(schema);
  assert.equal(schema.additionalProperties, false);
  assert.doesNotMatch(JSON.stringify(schema), /"(input_ref|approval_item_ref|attempt_ref)":/);
  assert.equal(parse_session_reply(reply([block])).tools[0]?.tool_name, name);
  assert.throws(() => parse_general_reply(reply([block])));
  for (const extra of [{ input_ref }, { approval_item_ref: ref }, { attempt_ref: ref }, { fact: { kind: "position", account_ref: ref } }]) {
    assert.throws(() => parse_session_reply(reply([{ ...block, input: { ...input, ...extra } }])));
  }
  const value = { fact: input.fact, target: input.target, attribution_record_ref: ref, input_ref, revision: 2 };
  const envelope = { kind: "session_tool", schema_version: 1, tool_name: name, tool_call_ref: ref, input_ref };
  assert.equal(session_receipt.safeParse({ ...envelope, outcome: { kind: "accepted", value } }).success, true);
  assert.equal(session_receipt.safeParse({ ...envelope, outcome: { kind: "accepted", value: { ...value, input_ref: ref } } }).success, false);
  assert.equal(session_receipt.safeParse({ ...envelope, outcome: { kind: "accepted", value: { record_ref: ref, revision: 2 } } }).success, false);
  assert.equal(session_receipt.safeParse({ ...envelope, tool_name: "record_memory", outcome: { kind: "accepted", value } }).success, false);
});

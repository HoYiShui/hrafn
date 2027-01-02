import assert from "node:assert/strict";
import { test } from "node:test";
import { parse_session_reply, session_receipt, session_tools } from "../../src/contracts/conversation.js";
import { parse_general_reply, TruncatedMessageError } from "../../src/contracts/general.js";

const signed = { type: "thinking", thinking: "", signature: " +abc==\n" };
const read = { type: "tool_use", id: "one", name: "build_session_context", input: {} };
const reply = (blocks: object[], stop_reason = "tool_use") => JSON.stringify({ role: "assistant", type: "message",
  id: "synthetic", usage: { input_tokens: 1, output_tokens: 1 }, content: [signed, ...blocks], stop_reason });

test("TradingSession neither advertises nor accepts a valid Personal Memory edit", () => {
  const input = { basis: "Explicit correction", outcome: { kind: "personal_memory_edit", quote: "删除这条判断",
    edit: { action: "delete", record_ref: "c3c02510-5c48-4df8-b9af-92201f365190", expected_revision: 2 },
    reply: { content: "已删除" } } };
  const call = { ...read, name: "record_general_input_processing", input };
  assert.equal(parse_general_reply(reply([call])).tools.length, 1);
  assert.doesNotMatch(JSON.stringify(session_tools), /personal_memory_edit/);
  assert.throws(() => parse_session_reply(reply([{ ...call, name: "record_input_processing", input: { kind: "done", ...input } }])));
});

test("Session evidence exposes bounded sources and record assessments without dependent selection", () => {
  const tools = JSON.parse(JSON.stringify(session_tools));
  const schema = tools.find((tool: { name: string }) => tool.name === "record_evidence").input_schema;
  const { sources, assessments, dependents } = schema.properties.content.properties;
  assert.equal(sources.minItems, 1);
  assert.equal(sources.maxItems, 16);
  assert.deepEqual(sources.items.oneOf.map((option: { properties: { kind: { const: string } } }) => option.properties.kind.const),
    ["current_input", "record"]);
  assert.equal(assessments.maxItems, 16);
  assert.deepEqual(assessments.items.properties.relation.enum, ["supports", "contradicts"]);
  assert.equal(assessments.items.properties.target.properties.kind.const, "record");
  assert.ok(assessments.items.required.includes("reason"));
  assert.deepEqual(dependents, { type: "array", items: {}, maxItems: 0, minItems: 0 });
  assert.doesNotMatch(JSON.stringify(tools), /"items":\[/);
});

test("Watch advertises exactly two cross-interval conditions using one item schema", () => {
  const watch = session_tools.find(tool => tool.name === "register_watch");
  const variants = JSON.parse(JSON.stringify(watch?.input_schema)).properties.draft.anyOf;
  const triggers = variants.flatMap((branch: { properties: { trigger?: { oneOf: unknown[] } } }) =>
    branch.properties.trigger?.oneOf ?? []);
  const cross = triggers.find((entry: { properties: { kind: { const: string } } }) =>
    entry.properties.kind.const === "cross_interval_close");
  const conditions = cross.properties.conditions;
  assert.equal(conditions.minItems, 2);
  assert.equal(conditions.maxItems, 2);
  assert.equal(conditions.items.type, "object");
  assert.deepEqual(conditions.items.required.toSorted(), ["interval", "operator", "price"]);
});

test("Session tool batches preserve signatures, reject truncated prefixes and expose no order dispatch", () => {
  assert.deepEqual(session_tools.map(t => t.name).sort(), ["build_session_context", "cancel_watch", "compare_perpetuals", "create_proposal",
    "draw_chart", "get_account_facts", "get_bitcoin_blocks", "get_bitcoin_fees", "get_bitcoin_mempool", "get_candles", "get_chart_context", "get_episode", "get_mark_candles", "get_market_snapshot",
    "get_order_book", "get_proposal_view", "get_session_options", "get_spot_candles", "get_spot_order_book", "list_episodes", "list_watches", "load_skill",
    "pause_watch", "present_session_proposal", "read_attachment", "read_market_studies", "read_recap", "read_study_analysis", "read_web_fetch",
    "record_clarification_resolution", "record_evidence", "record_fact_attribution",
    "record_input_processing", "record_memory", "record_order_confirmation", "register_watch", "remove_drawing",
    "replace_proposal_items", "resume_watch", "search_context", "start_market_study", "update_drawing", "web_fetch", "web_search"]);
  const chart = { ...read, name: "get_chart_context" };
  assert.equal(parse_session_reply(reply([chart])).tools[0]?.tool_name, "get_chart_context");
  assert.throws(() => parse_general_reply(reply([chart])));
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

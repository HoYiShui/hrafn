import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { send_messages, type ModelInvocationDiagnostic } from "../../src/adapters/llm/messages.js";
import type { RepairToolCall } from "../../src/adapters/llm/messages-continuation.js";
import { parse_session_reply } from "../../src/contracts/conversation.js";
import { parse_general_reply } from "../../src/contracts/general.js";

const target = { base_url: "https://model.invalid", api_key: randomUUID() };
const selection = { base_url: target.base_url, model: "fixture", credential_ref: randomUUID(), protocol: "messages" as const,
  timeout_ms: 5000, max_tokens: 2048 };
const request = JSON.stringify({ model: selection.model, max_tokens: selection.max_tokens, system: "fixture", stream: false,
  messages: [{ role: "user", content: "initial" }], tools: ["get_health_status", "build_session_context", "record_general_input_processing"]
    .map(name => ({ name, description: name, input_schema: { type: "object" } })) });
const message = { role: "assistant", type: "message", id: "fixture", usage: { input_tokens: 1, output_tokens: 1 }, content: [] };
const call = { type: "tool_use", name: "get_health_status", id: "one", input: {} };
const answer = { type: "text", text: "partial" };
const reply = (content: object[], stop_reason = "tool_use") => JSON.stringify({ ...message, content, stop_reason });
const frame = (type: string, fields: object = {}) => `data: ${JSON.stringify({ type, ...fields })}\n\n`;
const start = frame("message_start", { message });
const stop = (stop_reason: string) => frame("message_delta", { delta: { stop_reason } }) + frame("message_stop");
const block = (content_block: object, partial_json?: string) => frame("content_block_start", { index: 0, content_block })
  + (partial_json === undefined ? "" : frame("content_block_delta", { index: 0, delta: { type: "input_json_delta", partial_json } }))
  + frame("content_block_stop", { index: 0 });

function fixture(t: TestContext) {
  const diagnostics: ModelInvocationDiagnostic[] = [];
  const fetch = t.mock.method(globalThis, "fetch", async () => { throw new Error("Unexpected request"); });
  async function send(body: string, options: { sse?: boolean; scope?: "general" | "session"; request_json?: string;
    status?: number; after?: string; repair_tool_call?: RepairToolCall } = {}) {
    const headers = new Headers({ "content-type": options.sse ? "text/event-stream" : "application/json" });
    if (options.after) headers.set("retry-after", options.after);
    fetch.mock.mockImplementationOnce(async () => new Response(body, { status: options.status ?? 200, headers }));
    const result = await send_messages(target, selection, options.request_json ?? request, options.scope ?? "general",
      new AbortController().signal, options.sse ? () => {} : undefined, diagnostic => diagnostics.push(diagnostic),
      undefined, options.repair_tool_call);
    return result;
  }
  return { send, diagnostics };
}

test("max_tokens continues from each actual input and keeps a cut SSE tool out of execution", async t => {
  const { send, diagnostics } = fixture(t);
  const first = await send(reply([answer], "max_tokens"));
  assert.equal(first.kind, "max_tokens");
  assert.equal(first.continuation?.kind, "text");
  const previous = first.continuation.request_json;
  assert.deepEqual(JSON.parse(previous).messages[1], { role: "assistant", content: [answer] });
  const partial = '{"basis":"unfinished';
  const second = await send(start + block({ ...call, name: "record_general_input_processing" }, partial) + stop("max_tokens"),
    { sse: true, request_json: previous });
  assert.equal(second.kind, "max_tokens");
  assert.equal(second.continuation?.kind, "truncated_tool_input");
  const next = JSON.parse(second.continuation.request_json);
  assert.deepEqual(next.messages.slice(0, -2), JSON.parse(previous).messages);
  assert.equal(JSON.parse(next.messages.at(-2).content[0].text).input, partial);
  assert.equal(next.messages.at(-2).content[0].type, "text");
  assert.equal((await send(reply([call]), { request_json: second.continuation.request_json })).kind, "reply");
  assert.deepEqual(diagnostics.map(item => item.reason), ["max_tokens", "max_tokens"]);
  assert.doesNotMatch(JSON.stringify(diagnostics), /unfinished|partial/);
  const cut = await send(reply([call, { ...call, id: "two", input: null }], "max_tokens"));
  assert.equal(cut.kind, "max_tokens");
  assert.equal(cut.continuation?.kind, "truncated_tool_input");
});

test("deterministic decoding and trailing comma repair produce the same calls on replay", async t => {
  const { send } = fixture(t);
  const input = { basis: "keep ,} intact", outcome: { kind: "reply", reply: { content: "ok" } } };
  const tool = { ...call, name: "record_general_input_processing" };
  const raw = JSON.stringify(input).slice(0, -1) + ", }";
  const repaired = await send(start + block(tool, raw) + stop("tool_use"), { sse: true });
  assert.equal(repaired.kind, "reply");
  assert.deepEqual(repaired.reply.tools, parse_general_reply(repaired.reply.response_json).tools);
  assert.deepEqual(JSON.parse(repaired.reply.tools[0]!.args_json), input);
  const session = await send(reply([{ ...call, name: "build_session_context", input: "{}" }]), { scope: "session" });
  assert.equal(session.kind, "reply");
  assert.deepEqual(session.reply.tools, parse_session_reply(session.reply.response_json).tools);
  const cut = await send(start + block(tool, raw) + stop("max_tokens"), { sse: true });
  assert.equal(cut.kind, "max_tokens");
  assert.equal(JSON.parse(cut.continuation!.response_json).content[0].input, raw);
});

test("custom tool repair is schema checked and replay uses the corrected arguments", async t => {
  const { send } = fixture(t);
  const tool = { ...call, name: "record_general_input_processing", input: { basis: "reply" } };
  const input = { ...tool.input, outcome: { kind: "reply", reply: { content: "corrected" } } };
  const repaired = await send(reply([tool]), { repair_tool_call: () => input });
  assert.equal(repaired.kind, "reply");
  assert.deepEqual(JSON.parse(repaired.reply.tools[0]!.args_json), input);
  assert.deepEqual(JSON.parse(repaired.reply.response_json).content, [{ ...tool, input }]);
  assert.deepEqual(parse_general_reply(repaired.reply.response_json).tools, repaired.reply.tools);

  const seen: unknown[] = [];
  const invalid = await send(reply([call, { ...call, id: "two", input: { extra: true } }]), {
    repair_tool_call(candidate) {
      seen.push(candidate);
      return input;
    },
  });
  assert.deepEqual(seen, [{ id: "two", name: call.name, input: { extra: true } }]);
  assert.equal(invalid.kind, "failed");
  assert.equal(invalid.continuation?.kind, "invalid_tool_input");
  assert.match(JSON.parse(invalid.continuation.request_json).messages.at(-1).content, /get_health_status .*two/);
});

test("an unoffered drawing can only reach Core for rejection on the active HTTP discussion-only input", async t => {
  const { send } = fixture(t);
  const drawing = { ...call, name: "draw_chart", input: { context_ref: randomUUID(), drawings: [
    { annotation: { kind: "horizontal_line", start_ms: 1800000000000, price: "92000" }, label: "close" }] } };
  const text = 'HRAFN_DESKTOP_DISCUSSION_V1\n{"discussion_only":true,"text":"explain"}';
  const active = { kind: "user_message", channel: "http", active: true, text };
  const attempt = (input: object, reason = "tool_use") => send(reply([drawing], reason), { scope: "session",
    request_json: JSON.stringify({ ...JSON.parse(request), messages: [{ role: "user", content: JSON.stringify({ inputs: [input] }) }] }) });
  for (const input of [{ ...active, channel: "telegram" }, { ...active, active: false }, { ...active, text: "ordinary" }]) {
    assert.deepEqual(await attempt(input), { kind: "failed" });
  }
  assert.deepEqual(await attempt(active, "max_tokens"), { kind: "failed" });
  assert.equal((await attempt(active)).kind, "reply");
});

test("invalid calls return the batch as feedback only, protocol violations remain terminal", async t => {
  const { send } = fixture(t);
  for (const input of [null, "{,}", "{", { input_ref: "other" }, '{"unexpected":1}']) {
    const invalid = await send(reply([call, { ...call, id: "two", input }]));
    assert.equal(invalid.kind, "failed");
    assert.equal(invalid.continuation?.kind, "invalid_tool_input");
    assert.match(JSON.parse(invalid.continuation.request_json).messages.at(-1).content, /get_health_status .*two/);
  }
  for (const content of [[call, call], [{ ...call, name: "submit_order" }], [{ ...call, caller: { type: "indirect" } }],
    [{ ...call, input: target.api_key }], [{ ...call, input: '{"a":1,"a":2}' }]]) {
    assert.deepEqual(await send(reply(content)), { kind: "failed" });
  }
  assert.deepEqual(await send(start + block(call, '{"x":1,"x":2}') + stop("tool_use"), { sse: true }), { kind: "failed" });
});

test("continuations reject malformed text and decoded credentials, oversized tool text keeps its diagnostic", async t => {
  const { send, diagnostics } = fixture(t);
  const escaped = `\\u${target.api_key.charCodeAt(0).toString(16).padStart(4, "0")}${target.api_key.slice(1)}`;
  assert.deepEqual(await send(reply([{ ...call, input: `{"key":"${escaped}"}` }])), { kind: "failed" });
  assert.deepEqual(await send(reply([{ type: "text", text: "bad\0" }], "max_tokens")), { kind: "failed" });
  const oversized = { ...call, name: "record_general_input_processing", input: { basis: "reply",
    outcome: { kind: "reply", reply: { content: "a".repeat(4097) } } } };
  assert.deepEqual(await send(reply([oversized])), { kind: "failed" });
  assert.equal(diagnostics.at(-1)?.reason, "response_too_long");
});

test("empty SSE and JSON are distinct from interrupted, malformed and overloaded streams", async t => {
  const { send } = fixture(t);
  for (const body of ["", frame("ping"), start + stop("end_turn"), start + block({ type: "text", text: " " }) + stop("end_turn")]) {
    assert.deepEqual(await send(body, { sse: true }), { kind: "response_lost", retry: "empty_stream" });
  }
  for (const body of [" ", reply([], "end_turn"), reply([{ type: "text", text: "" }], "end_turn")]) {
    assert.deepEqual(await send(body), { kind: "response_lost", retry: "empty_stream" });
  }
  assert.deepEqual(await send(start + block(answer), { sse: true }), { kind: "response_lost", retry: "transient" });
  assert.deepEqual(await send(frame("error", { error: { type: "overloaded_error" } }), { sse: true }),
    { kind: "unavailable", retry: "transient" });
  assert.deepEqual(await send(start + start, { sse: true }), { kind: "failed" });
});

test("Retry-After uses seconds or an HTTP date only on temporary failures", async t => {
  const { send } = fixture(t);
  const now = Date.UTC(2030, 0, 1);
  t.mock.method(Date, "now", () => now);
  for (const after of ["7", new Date(now + 7000).toUTCString()]) {
    assert.deepEqual(await send("", { status: 429, after }), { kind: "unavailable", retry: "transient", retry_after_ms: 7000 });
  }
  assert.deepEqual(await send("", { status: 503, after: "-1" }), { kind: "unavailable", retry: "transient" });
  assert.deepEqual(await send("", { status: 401, after: "7" }), { kind: "failed" });
});

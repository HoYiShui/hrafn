import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { z } from "zod";
import { api_principal, post_user_message } from "../../src/adapters/http/protocol.js";
import { build_session_prompt } from "../../src/agent/prompt/session.js";
import { build_session_model_tools } from "../../src/agent/prompt/session-tools.js";
import { get_schema_object, get_schema_variant, type ModelTool } from "../../src/agent/prompt/tool-schema.js";
import { get_session_tool_args_json, session_tools } from "../../src/contracts/conversation.js";
import { run_transaction } from "../../src/store/db-connection.js";
import { database_operations } from "../../src/store/db-operations.js";
import { session_operations } from "../../src/tool_runtime/session.js";

const operations = { ...database_operations, ...session_operations };
const source = "telegram:123";
const target = { channel: "telegram", chat_id: "-321", topic: { kind: "topic", topic_id: "7" } };
const core = { api_enabled: true, core_instance: randomUUID(), telegram: { source, users: ["42"], chats: [target.chat_id] } };
const as_of_ms = Date.UTC(2026, 4, 1);
const discussion = { venue: "hyperliquid", network: "MAINNET", instrument: "BTC", instrument_type: "perpetual",
  interval: "1h", as_of_ms, annotations: [{ kind: "horizontal_line", start_ms: as_of_ms - 3_600_000, price: "94500" }] };

type Request = { system: string; tools: ModelTool[] };
function open_request_for_tests(db: DatabaseSync, channel: "http" | "telegram" | "general", payload: object) {
  db.exec(readFileSync(new URL("../../src/store/schema.sql", import.meta.url), "utf8"));
  function execute<R>(operation: { mode: "read" | "write"; run(db: DatabaseSync, args: unknown): R }, args: unknown) {
    return run_transaction(db, operation.mode, 1, undefined, () => operation.run(db, args));
  }
  const telegram = channel === "telegram";
  const origin = telegram ? { channel, source, user_id: "42", target, raw: "/session Synthetic" } : { channel: "http" };
  let scope_ref = "general";
  if (channel === "general") db.exec("INSERT INTO conversation_scopes VALUES ('general','general',NULL,0)");
  else {
    const receipt = execute(operations.record_session_command, { origin, request_id: randomUUID(), now: Date.now(),
      operation: { kind: "create", args: { name: "Prompt test" } } });
    assert.equal(receipt.kind, "receipt");
    scope_ref = z.uuid().parse(db.prepare("SELECT id FROM conversation_scopes WHERE session_id=?")
      .get(JSON.parse(receipt.json).result.session_ref)?.id);
  }
  const input = execute(operations.record_inbound_event, { received_at: Date.now(), authorization: { scope_ref,
    source: telegram ? source : "http", principal: telegram ? { kind: "user", id: "42" } : api_principal },
    event: { kind: "user_message", source_event_id: randomUUID(), payload_json: JSON.stringify(telegram
      ? { ...payload, target } : post_user_message.parse(payload)) } });
  assert.equal(input.kind, "accepted");
  const claim = execute(operations.claim_scope_work, { scope_ref, lease_owner: randomUUID(), lease_ms: 90_000 });
  assert.ok(claim);
  const work = { scope: claim.scope, run_ref: claim.run_ref, claim_generation: claim.claim_generation };
  const prepare = () => {
    const { core_instance: _session_only, ...channels } = core;
    const access = channel === "general" ? execute(operations.get_general_access, { ...channels, work })
      : execute(operations.get_session_access, { ...core, work });
    return execute(operations.prepare_run_step, { claim, model: { provider: "anthropic", model: "synthetic", access } });
  };
  const step = prepare();
  assert.equal(step.kind, "model");
  assert.equal(step.input.active_input_ref, input.event_ref);
  assert.equal(db.prepare("SELECT request_json FROM model_calls WHERE id=?").get(step.model_call_ref)?.request_json, step.model.request_json);
  return { request: JSON.parse(step.model.request_json) as Request, step, prepare };
}

function require_tool_for_tests({ tools }: Request, name: string) {
  const tool = tools.find(tool => tool.name === name);
  assert.ok(tool, name);
  return tool;
}

function assert_completion_for_tests(request: Request, blocking: boolean) {
  const { input_schema } = require_tool_for_tests(request, "record_input_processing");
  const done = get_schema_variant(input_schema, "kind", "done");
  assert.ok(done);
  assert.doesNotMatch(JSON.stringify(input_schema), /memory_failure_acknowledged/);
  assert.equal(!!get_schema_variant(input_schema, "kind", "blocking_clarification"), blocking);
  return get_schema_object(done.properties?.outcome);
}

for (const channel of ["http", "telegram"] as const) {
  test(`${channel} Session offers its valid order, search and Watch operations`, () => {
    using db = new DatabaseSync(":memory:");
    const { request } = open_request_for_tests(db, channel, { text: "Should we monitor the weekly low and reduce the open short?" });
    const { tools, system } = request;
    const names = tools.map(tool => tool.name);
    for (const name of ["create_proposal", "replace_proposal_items", "get_chart_context", "list_watches", "search_context", "record_memory"]) {
      assert.ok(names.includes(name), name);
    }
    for (const name of ["record_order_confirmation", "register_watch", "cancel_watch", "draw_chart"]) {
      assert.equal(names.includes(name), channel === "http", name);
    }
    assert.ok(names.includes("get_account_facts"));
    for (const name of ["get_session_options", "read_recap", "present_session_proposal"]) {
      assert.equal(names.includes(name), channel === "telegram", name);
    }
    assert.ok(!names.includes("record_fact_attribution"));
    assert.match(system, /strong reclaim[\s\S]*hard threshold/);
    assert.match(system, /Check material claims[\s\S]*even when the user is confident/);
    assert.match(system, /call get_account_facts with \{\}[\s\S]*context\.order_binding is binding identity only[\s\S]*mark_replay[\s\S]*cannot stand in for account\.source/i);
    assert.match(system, /separate Memory records, including when an order cannot be proposed/);
    assert.match(system, /Buy to reduce[\s\S]*immediate reduction with no selected method, propose market[\s\S]*one separately confirmable item per market/);
    assert.match(system, /quantity\.rounding_policy to the exact string 'floor'/);
    for (const name of ["create_proposal", "replace_proposal_items"]) {
      const schema = JSON.stringify(require_tool_for_tests(request, name).input_schema);
      assert.match(schema, /"rounding_policy":\{[^}]*Use exactly 'floor' for a proportional reduction/);
    }
    assert.match(system, /submitted[\s\S]*partially filled/);
    if (channel === "telegram") {
      assert.match(system, /quoted Watch reminder[\s\S]*reminder\.text[\s\S]*applicable: 0 as a historical observation/);
      assert.match(system, /use only context\.delivered_watch_closes[\s\S]*If partial or absent/);
    }
    const memory_fields = JSON.stringify(require_tool_for_tests(request, "record_memory").input_schema);
    const search_fields = JSON.stringify(require_tool_for_tests(request, "search_context").input_schema);
    assert.match(system, /seq is the source event number in a sequence that includes commands and callbacks\. Never infer a conversation turn number from seq/);
    if (memory_fields.includes('"watch_feedback":')) assert.match(system, /call record_memory once with watch_feedback/);
    else assert.doesNotMatch(system, /watch_feedback/);
    if (memory_fields.includes('"current_input"')) assert.match(system, /sources \[\{kind:'current_input'\}\]/);
    else assert.match(system, /first call record_evidence[\s\S]*record source/);
    if (search_fields.includes('"known_at_ms":')) assert.match(system, /Set known_at_ms/);
    else assert.doesNotMatch(system, /known_at_ms/);
    if (channel === "telegram") {
      assert.match(system, /Only an authenticated tap/);
      assert.match(system, /one-time market question[\s\S]*even without a confirmed system/);
      assert.doesNotMatch(system, /record_order_confirmation|\/attribute/);
    }
    assert_completion_for_tests(request, true);
    const order = require_tool_for_tests(request, "create_proposal");
    const serialized = JSON.stringify(order.input_schema);
    assert.doesNotMatch(serialized, /"account_ref"|"binding_ref"/);
    assert.match(serialized, /GTC stays open/);
    assert.match(serialized, /positive decimal fraction up to 1/i);
    assert.match(serialized, /Display precision does not specify the venue step/u);
    assert.match(serialized, /Exact account\.source\.record_ref[\s\S]*Mark replay, Memory or historical/);
    assert.match(order.description, /awaits approval and sends no order/);
    const account = require_tool_for_tests(request, "get_account_facts");
    assert.deepEqual(account.input_schema.properties, {});
    assert.match(account.description, /authorized stored account snapshot[\s\S]*copy account\.source into quantity\.basis/);
    assert.match(JSON.stringify(require_tool_for_tests(request, channel === "http" ? "register_watch" : "present_session_proposal").input_schema), /crossing alerts/);
  });
}

for (const read_only of [false, true]) {
  test(`HTTP ${read_only ? "reanswer" : "chart discussion"} has mode-specific fields and positive guidance`, () => {
    using db = new DatabaseSync(":memory:");
    const { request } = open_request_for_tests(db, "http", { text: "Compare with my marked level", discussion,
      ...(read_only && { discussion_only: true }) });
    const names = request.tools.map(tool => tool.name);
    for (const name of ["get_chart_context", "get_candles", "search_context", "get_proposal_view"]) assert.ok(names.includes(name), name);
    for (const name of ["record_order_confirmation", "create_proposal", "replace_proposal_items", "record_fact_attribution",
      "record_clarification_resolution", "get_account_facts"]) assert.ok(!names.includes(name), name);
    assert.doesNotMatch(request.system, /record_order_confirmation|blocking_clarification|replace_proposal_items|get_account_facts/);
    assert.match(request.system, /user annotations for discussion only/);
    assert.match(request.system, /start_ms <= open_time_ms <= end_ms/);
    assert.match(request.system, /close_time_ms <= discussion\.as_of_ms/);
    assert.match(request.system, /Include the bar opening at end_ms if closed/);
    assert.equal(names.includes("draw_chart"), !read_only);
    assert.equal(names.includes("register_watch"), !read_only);
    assert.equal(names.includes("record_memory"), !read_only);
    if (read_only) assert.doesNotMatch(request.system, /record_memory|register_watch|draw_chart/);
    else assert.match(request.system, /call get_chart_context first/);
    assert.ok(get_schema_variant(assert_completion_for_tests(request, false), "kind", "reply"));
  });
}

for (const mode of ["discussion", "http"] as const) {
  test(`${mode} Session separates live first touch of the confirmed line from candle close`, () => {
    using db = new DatabaseSync(":memory:");
    const { request } = open_request_for_tests(db, "http", mode === "discussion"
      ? { text: "先讨论这条线，触线和收盘怎么区分？", discussion }
      : { text: "确认按刚才选定的线从上方首次触线提醒一次，不等收盘。" });
    require_tool_for_tests(request, "register_watch");
    const { system } = request;
    assert.match(system, /If touch versus close changes the result, ask which one the user wants\. Wait for explicit confirmation of that condition/);
    assert.match(system, /price_cross with once:true and cooldown_ms:0/);
    assert.match(system, /input_ref into line\.event_ref and its zero-based line\.annotation_index/);
    assert.match(system, /Use the attached price even when confirmation is a later message/);
    assert.ok(!/minute sampling can miss touches/i.test(system), "live first-touch guidance still describes minute sampling");
    assert.match(system, /successive received Hyperliquid public best-bid updates/);
    assert.match(system, /The first eligible quote after a gap rebuilds the baseline/);
    assert.match(system, /Observed best bids cannot establish trades or what happened during a gap/);
    assert.match(system, /independent of the candle close[\s\S]*use candle_close and report the verified closed candle/i);
  });
}

test("General uses public reads and health, and attribution passes through the explicit command", () => {
  using general = new DatabaseSync(":memory:");
  const { request } = open_request_for_tests(general, "general", { text: "What was the ETH close yesterday, and is market data available?" });
  assert.deepEqual(request.tools.map(tool => tool.name), ["get_candles", "get_market_snapshot", "get_health_status", "record_general_input_processing"]);
  assert.match(request.system, /historical Hyperliquid[\s\S]*get_health_status/);
  assert.doesNotMatch(request.system, /get_account_facts|record_memory|register_watch|record_order_confirmation/);
  assert.match(get_schema_object(require_tool_for_tests(request, "get_candles").input_schema.properties?.as_of_ms)?.description ?? "", /UTC epoch milliseconds/);

  using session = new DatabaseSync(":memory:");
  const { request: attribute } = open_request_for_tests(session, "http", { text: `/attribute ${JSON.stringify({
    fact: { kind: "fill", fill_ref: randomUUID() }, target: { kind: "unresolved" }, basis: "Fixture", expected_revision: 1,
  })}` });
  assert.deepEqual(attribute.tools.map(tool => tool.name), ["record_fact_attribution", "record_input_processing"]);
  assert.match(attribute.system, /complete JSON arguments as written/);
  assert.match(JSON.stringify(require_tool_for_tests(attribute, "record_fact_attribution").input_schema), /Evidenced start time supplied in UTC epoch milliseconds/);
  assert_completion_for_tests(attribute, false);
});

test("resume returns the exact persisted pre-projection request and keeps the old completion arguments decodable", () => {
  using db = new DatabaseSync(":memory:");
  const { step, prepare } = open_request_for_tests(db, "http", { text: "Explain the last close" });
  const persisted = JSON.stringify({ ...JSON.parse(step.model.request_json), system: "Previous system prompt", tools: session_tools });
  // Seed the on-disk state a prior release could have persisted, then restore the production constraint before resuming.
  const trigger = z.string().parse(db.prepare("SELECT sql FROM sqlite_master WHERE name='model_calls_identity_immutable'").get()?.sql);
  db.exec("DROP TRIGGER model_calls_identity_immutable");
  db.prepare("UPDATE model_calls SET request_json=? WHERE id=?").run(persisted, step.model_call_ref);
  db.exec(trigger);
  const restored = prepare();
  assert.equal(restored.kind, "resume_model");
  assert.equal(restored.model_call_ref, step.model_call_ref);
  assert.equal(restored.model.request_json, persisted);
  const old_args = { kind: "done", memory_failure_acknowledged: true,
    basis: "Previous completion", outcome: { kind: "reply", reply: { content: "Legacy reply" } } };
  assert.deepEqual(JSON.parse(get_session_tool_args_json("record_input_processing", old_args)), old_args);
});

test("Session distinguishes inline desktop excerpts from retained files when attachment reads are available", () => {
  const tools = session_tools.filter(tool => tool.name === "read_attachment");
  const input = { tools, mode: "answer" as const, preferences: undefined, has_discussion_history: false };
  const system = build_session_prompt(input);
  assert.match(system, /【附件引用[^\n]*〔摘录已截断〕[^\n]*Do not call read_attachment for an inline excerpt/u);
  assert.match(system, /structured attachment metadata, use read_attachment with its original input_ref/u);
  assert.doesNotMatch(build_session_prompt({ ...input, tools: [] }), /read_attachment/u);
});

test("the final catalog controls guidance for account facts and newly registered Memory and search fields", () => {
  const id = z.strictObject({ record_ref: z.uuid(), expected_revision: z.int().positive() });
  const current = z.strictObject({ sources: z.array(z.strictObject({ kind: z.literal("current_input") })).length(1), quote: z.string() });
  const create = current.extend({ target: z.strictObject({ kind: z.literal("create") }), content: z.string(),
    watch_feedback: z.strictObject({ watch_ref: z.uuid(), expected_revision: z.int().positive(), quote: z.string() }).optional() });
  const replace = current.extend({ target: id.extend({ kind: z.literal("replace") }), content: z.string() });
  const close = current.extend({ target: id.extend({ kind: z.literal("close") }) });
  const extended = (name: string, schema: z.ZodType): ModelTool => ({ name, description: "Underlying model tool",
    input_schema: { ...z.toJSONSchema(schema, { target: "draft-7" }), type: "object" } });
  const catalog = [...session_tools.filter(tool => tool.name !== "record_memory" && tool.name !== "search_context"),
    extended("record_memory", z.union([create, replace, close])),
    extended("search_context", z.strictObject({ query: z.string(), alternatives: z.array(z.string()).optional(), known_at_ms: z.int().optional() })),
  ];
  const tools = build_session_model_tools("telegram", false, catalog);
  const system = build_session_prompt({ tools, mode: "telegram", preferences: undefined, has_discussion_history: false });
  assert.match(system, /Call get_account_facts with \{\}/);
  assert.match(system, /sources \[\{kind:'current_input'\}\][\s\S]*replace target[\s\S]*close target[\s\S]*watch_feedback/);
  assert.match(system, /alternatives as candidate expansions[\s\S]*Set known_at_ms/);
  assert.doesNotMatch(system, /first call record_evidence/);
  const memory = require_tool_for_tests({ system, tools }, "record_memory");
  const close_fields = memory.input_schema.anyOf?.find(variant => get_schema_variant(get_schema_object(variant.properties?.target), "kind", "close"))?.properties;
  assert.ok(close_fields?.quote && !close_fields.content && !close_fields.watch_feedback);
  assert.match(require_tool_for_tests({ system, tools }, "present_session_proposal").description,
    /one record_memory call with watch_feedback[\s\S]*Do not register, replace or cancel/);
  for (const mode of ["telegram_watch", "http_watch", "fixed_watch"] as const) {
    const event_tools = build_session_model_tools(mode, false, catalog);
    assert.ok(!event_tools.some(tool => tool.name === "get_account_facts" || tool.name === "draw_chart"));
    const input = { tools: event_tools, mode, preferences: undefined, has_discussion_history: false };
    assert.doesNotMatch(build_session_prompt(input), /get_account_facts|watch_feedback/);
    if (mode !== "fixed_watch") {
      const scoped_feedback = build_session_prompt({ ...input, has_watch_feedback: true });
      assert.match(scoped_feedback, /context.watch_feedback[\s\S]*check_ref, watch_ref and system_version_ref/);
      assert.match(scoped_feedback, /delivered[\s\S]*api_available[\s\S]*no_reply or muted/);
      assert.doesNotMatch(scoped_feedback, /record_memory|register_watch/);
    }
  }
});
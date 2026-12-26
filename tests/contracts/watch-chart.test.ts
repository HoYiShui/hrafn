import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { chart_drawing_result } from "../../src/contracts/chart.js";
import { parse_session_reply, session_request } from "../../src/contracts/conversation.js";
import { market_watch_reply, market_watch_source } from "../../src/contracts/watch.js";
import { run_transaction } from "../../src/store/db-connection.js";
import { database_operations } from "../../src/store/db-operations.js";
import { session_operations } from "../../src/tool_runtime/session.js";
import { market_watch_operations } from "../../src/watch/market.js";

const operations = { ...database_operations, ...session_operations, ...market_watch_operations };
const market = { venue: "hyperliquid", network: "MAINNET", instrument_type: "perpetual" };
const hour = 3_600_000;
const minute = 60_000;
const close = Date.UTC(2026, 4, 1);
const topic = { channel: "telegram", chat_id: "-321", topic: { kind: "topic", topic_id: "7" } };
const core = { api_enabled: true, telegram: { source: "telegram:123", users: ["42"], chats: [topic.chat_id] }, core_instance: randomUUID() };
const model = "synthetic-watch-chart";

function draw_for_tests(id: string, context_ref: string, start_ms: number, price: string, label = "Verified level") {
  return { type: "tool_use", id, name: "draw_chart", input: { context_ref,
    drawings: [{ annotation: { kind: "horizontal_line", start_ms, price }, label }] } };
}

function setup_watch_chart_for_tests(t: TestContext, channel: "http" | "telegram" = "http", drawable_prices = true) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(readFileSync(new URL("../../src/store/schema.sql", import.meta.url), "utf8"));
  function execute<R>(operation: { mode: "read" | "write"; run(db: DatabaseSync, args: unknown): R }, args?: unknown) {
    return run_transaction(db, operation.mode, 1, undefined, () => operation.run(db, args));
  }
  function command(operation: object, origin: object = { channel: "http" }) {
    const receipt = execute(operations.record_session_command, { operation, origin, request_id: randomUUID(), now: close - 2 * minute });
    assert.equal(receipt.kind, "receipt");
    return JSON.parse(receipt.json).result;
  }
  const { session_ref } = command({ kind: "create", args: { name: "Watch chart evidence" } }, channel === "http" ? { channel }
    : { channel, source: core.telegram.source, user_id: "42", raw: "/session Watch chart evidence", target: topic });
  const scope_ref = String(db.prepare("SELECT id FROM conversation_scopes WHERE session_id=?").get(session_ref)?.id);
  const post = (command_body: object) => command({ kind: "command", session_ref, command: command_body });
  const system = post({ kind: "system_version", content: { trading_logic: "Observe", entry_exit_conditions: "Review",
    position_management: "Discuss" } });
  const { version_ref: system_version_ref } = post(system.approve);
  for (const trigger of [
    { kind: "candle_close", instrument: "BTC", interval: "1h" },
    { kind: "price_cross", instrument: "ETH", price: "100", direction: "up", cooldown_ms: 120_000 },
    { kind: "price_cross", instrument: "ETH", price: "100", direction: "down", cooldown_ms: 120_000 },
  ]) {
    const { watch_ref } = post({ kind: "register_watch", args: { kind: "create", draft: { kind: "observation",
      system_version_ref, scope: { kind: "session", session_ref }, purpose: "Discuss verified levels", condition: "Review if triggered", trigger } } });
    const ticket = execute(operations.list_pending_watches).find(watch => watch.watch_ref === watch_ref);
    assert.ok(ticket);
    assert.ok(execute(operations.record_registration, { ...ticket, now: close - 2 * minute, market_watch: true }));
  }
  const prices = drawable_prices ? { open: "98.1", high: "104", low: "95", close: "101" }
    : { open: "98.123", high: "104.123", low: "95.123", close: "101.123" };
  const bar = { open_time_ms: close - hour, close_time_ms: close, ...prices, volume: "2" };
  const previous = { ...bar, open_time_ms: close - 2 * hour, close_time_ms: close - hour, close: drawable_prices ? "97.2" : "97.123" };
  function sample(slot: number, price: string) {
    const checked_at_ms = slot + 12_000;
    const tickets = execute(operations.list_due_market_watches, { slot });
    const readings = Array.from(new Map(tickets.map(({ query }) => [query.kind, { query, sample: query.kind === "price_cross"
      ? { ...market, kind: "best_bid", status: "current", instrument: query.instrument, observed_at_ms: checked_at_ms,
        source_time_ms: slot + 11_000, price }
      : { ...market, kind: "candles", status: "current", instrument: query.instrument, interval: query.interval,
        basis: "perpetual_trade_ohlcv", as_of_ms: slot, source_time_ms: slot, observed_at_ms: checked_at_ms, requested_count: 1,
        candles: [bar], missing_count: 0, forming_excluded: false, previous_candles: [previous] } }])).values());
    execute(operations.record_market_watch_samples, { slot, checked_at_ms, tickets, readings });
  }
  sample(close - minute, "99");
  sample(close, drawable_prices ? "101.23" : "101.2345");
  const event = db.prepare("SELECT id,payload_json FROM inbox_events WHERE source=?").get(market_watch_source);
  assert.ok(event);
  const input_ref = String(event.id);
  const { checks } = JSON.parse(String(event.payload_json));
  const candle_ref = checks.find((check: { query: { kind: string } }) => check.query.kind === "candle_close")?.record_ref;
  const cross_ref = checks.find((check: { query: { kind: string }; disposition: string }) =>
    check.query.kind === "price_cross" && check.disposition === "triggered")?.record_ref;
  const untriggered_ref = checks.find((check: { disposition: string }) => check.disposition === "no_crossing")?.record_ref;
  const other_sample_ref = String(db.prepare("SELECT id FROM context_records WHERE source=? AND source_revision=? LIMIT 1")
    .get(market_watch_source, String(close - minute))?.id);
  for (const ref of [candle_ref, cross_ref, untriggered_ref, other_sample_ref]) assert.match(ref, /^[0-9a-f-]{36}$/);
  const claim = execute(operations.claim_scope_work, { scope_ref, lease_owner: randomUUID(), lease_ms: 90_000 });
  assert.ok(claim);
  const { scope, run_ref, claim_generation } = claim;
  const work = { scope, run_ref, claim_generation };
  const access = () => execute(operations.get_session_access, { ...core, work });
  function begin_for_tests(content: object[]) {
    const step = execute(operations.prepare_run_step, { claim, model: { provider: "anthropic", model, access: access() } });
    assert.equal(step.kind, "model");
    assert.equal(step.input.active_input_ref, input_ref);
    const response_json = JSON.stringify({ model, role: "assistant", type: "message", id: randomUUID(),
      usage: { input_tokens: 5, output_tokens: 8 }, stop_reason: "tool_use", content });
    const batch = execute(operations.record_model_reply, { claim, model_call_ref: step.model_call_ref,
      reply: { response_json, tools: parse_session_reply(response_json).tools } });
    assert.ok(batch);
    return { request: JSON.parse(step.model.request_json), invoke: (index: number) => {
      const call = batch.tools[index];
      assert.ok(call);
      const request = session_request.parse({ kind: "session_tool", tool_name: call.tool_name, args: JSON.parse(call.args_json),
        host: { ...work, input_ref, core_instance: core.core_instance, model_call_ref: batch.model_call_ref, tool_call_ref: call.tool_call_ref } });
      assert.equal(execute(operations.register_session_tool, { ...core, request }), null);
      return execute(operations.commit_session_tool, { ...core, request });
    }, complete: () => execute(operations.record_step_completion, { claim, model_call_ref: batch.model_call_ref }) };
  }
  return { db, session_ref, input_ref, candle_ref, cross_ref, untriggered_ref, other_sample_ref, begin_for_tests, access, execute, post,
    finalize: () => execute(operations.finalize_run_if_idle, claim) };
}

test("HTTP Watch adds precise lines from multiple verified checks and replays a canonical drawing", t => {
  const { db, input_ref, candle_ref, cross_ref, begin_for_tests, access } = setup_watch_chart_for_tests(t);
  const candle = draw_for_tests("candle", candle_ref, close - hour, "98.1000", "The verified close held above its open");
  candle.input.drawings.push({ annotation: { kind: "horizontal_line", start_ms: close - 2 * hour, price: "97.2" }, label: "Previous close" });
  const crossed = draw_for_tests("cross", cross_ref, close, "101.23", "ETH best bid crossed above 100");
  const first = begin_for_tests([candle, crossed]);
  assert.deepEqual(first.request.tools.map((tool: { name: string }) => tool.name),
    ["draw_chart", "build_session_context", "get_proposal_view", "record_input_processing"]);
  assert.match(first.request.system, /Avoid ASCII/);
  assert.match(first.request.system, /initial check[\s\S]*previous actual notification[\s\S]*material changes or new counterevidence/);
  assert.doesNotMatch(first.request.system, /get_chart_context|search_context|register_watch|record_order_confirmation/);
  const draw = first.request.tools.find((tool: { name: string }) => tool.name === "draw_chart").input_schema;
  const annotation = draw.properties.drawings.items.properties.annotation;
  assert.deepEqual(Object.keys(annotation.properties), ["kind", "start_ms", "price"]);
  assert.equal(annotation.properties.kind.const, "horizontal_line");
  assert.equal(annotation.additionalProperties, false);
  assert.match(annotation.properties.price.description, /same anchor/);
  const finish_schema = first.request.tools.find((tool: { name: string }) => tool.name === "record_input_processing").input_schema;
  assert.equal(finish_schema.properties.kind.const, "done");
  assert.doesNotMatch(JSON.stringify(finish_schema), /blocking_clarification|memory_failure_acknowledged/);
  const { inputs: [input] } = JSON.parse(first.request.messages[0].content);
  assert.deepEqual(new Set(input.chart_evidence.map((evidence: { record_ref: string }) => evidence.record_ref)), new Set([candle_ref, cross_ref]));
  const main = first.invoke(0);
  const cross = first.invoke(1);
  assert.equal(main.outcome.kind, "accepted");
  assert.equal(cross.outcome.kind, "accepted");
  const get_lines = (value: unknown) => chart_drawing_result.parse(value).chart_drawings.map(({ drawing_ref: _, ...line }) => line);
  assert.deepEqual(get_lines(main.outcome.value), [
    { ...candle.input.drawings[0], annotation: { kind: "horizontal_line", start_ms: close - hour, price: "98.1" },
      interval: "1h", instrument: "BTC", as_of_ms: close, revision: 1, removed: false },
    { ...candle.input.drawings[1], interval: "1h", instrument: "BTC", as_of_ms: close, revision: 1, removed: false },
  ]);
  assert.deepEqual(get_lines(cross.outcome.value), [{ ...crossed.input.drawings[0], interval: "15m", instrument: "ETH", as_of_ms: close + 11_000,
    revision: 1, removed: false }]);
  assert.deepEqual(access().receipts.map(receipt => receipt.outcome), [main.outcome, cross.outcome]);
  first.complete();
  const retry = begin_for_tests([{ ...candle, id: "repeat-candle" }]);
  assert.equal(access().allowed, true);
  assert.deepEqual(JSON.parse(retry.request.messages[2].content[0].content), main.outcome.value);
  const alias = retry.invoke(0);
  assert.deepEqual(alias.outcome, { kind: "duplicate", canonical_tool_call_ref: main.tool_call_ref, result: main.outcome });
  retry.complete();
  const finish = begin_for_tests([{ type: "tool_use", id: "finish", name: "record_input_processing",
    input: { kind: "done", basis: "Discuss the verified observations", outcome: { kind: "reply", reply: { content: "Discuss the two verified levels." } } } }]);
  assert.equal(access().allowed, true);
  assert.deepEqual(JSON.parse(finish.request.messages[4].content[0].content), main.outcome.value);
  assert.equal(finish.invoke(0).outcome.kind, "accepted");
  finish.complete();
  assert.equal(db.prepare("SELECT count(*) n FROM outbox_messages WHERE dedupe_key=?").get(`${market_watch_reply}${input_ref}`)?.n, 1);
  assert.equal(db.prepare("SELECT count(*) n FROM tool_calls WHERE input_id=? AND tool_name='draw_chart' AND result_json IS NOT NULL").get(input_ref)?.n, 2);
});

test("HTTP Watch follow-up projects only the regenerated drawing after account read revocation", t => {
  const { db, session_ref, input_ref, candle_ref, begin_for_tests, access, execute, post, finalize } = setup_watch_chart_for_tests(t);
  const account_ref = randomUUID();
  db.prepare(`INSERT INTO accounts (id,exchange,network,external_account_id,credential_config_ref,capabilities_json,
    read_authorization_json,schema_version,created_at) VALUES (?,'backpack','replay',?,'core:backpack:read',
    '{"read_only":true}','{"account_facts":true,"revision":1}',1,0)`).run(account_ref, `synthetic-chart-${account_ref}`);
  const binding = post(post({ kind: "account_bind", account_ref }).approve);
  assert.equal(binding.state, "active");
  const observation = "Synthetic observation requiring account read access";
  db.prepare(`INSERT INTO context_records (id,kind,session_id,scope_json,source,revision,content_json,schema_version,created_at)
    VALUES (?,'observation',?,?,'synthetic',1,?,1,?)`).run(randomUUID(), session_ref,
      JSON.stringify({ binding_ref: binding.binding_ref, generation: 1, read_grant_revision: 1 }), JSON.stringify({ observation }), close - minute);

  const old_label = "Level from the revoked batch";
  const first = begin_for_tests([draw_for_tests("old-drawing", candle_ref, close - hour, "101", old_label)]);
  assert.match(first.request.messages[0].content, new RegExp(observation));
  const old = first.invoke(0).outcome;
  assert.equal(old.kind, "accepted");
  assert.deepEqual(chart_drawing_result.parse(old.value).chart_drawings.map(({ label }) => label), [old_label]);
  assert.equal(first.complete(), "completed");

  const draft_text = "Discuss the level with the account observation.";
  const finish = { type: "tool_use", id: "finish", name: "record_input_processing",
    input: { kind: "done", basis: "Discuss the verified close", outcome: { kind: "reply", reply: { content: draft_text } } } };
  const draft = begin_for_tests([finish]);
  assert.equal(access().allowed, true);
  assert.deepEqual(JSON.parse(draft.request.messages[2].content[0].content), old.value);
  const revoked = execute(operations.confirm_read_authorization, { account_ref, now: Date.now(),
    confirmation: { action: "revoke", confirmed: true, expected_revision: 1 } });
  assert.ok("account_facts" in revoked && !revoked.account_facts);
  assert.deepEqual(draft.invoke(0).outcome, { kind: "rejected", reason: "item_not_applicable" });
  assert.equal(draft.complete(), "completed");
  assert.deepEqual(execute(operations.get_session_history, session_ref)?.follow_up, []);

  const current_label = "Level from the regenerated batch";
  const current_text = "Discuss the verified close at the marked level.";
  const fresh = begin_for_tests([draw_for_tests("new-drawing", candle_ref, close - hour, "101", current_label),
    { ...finish, input: { ...finish.input, outcome: { kind: "reply", reply: { content: current_text } } } }]);
  assert.equal(fresh.request.messages.length, 1);
  assert.doesNotMatch(fresh.request.messages[0].content, new RegExp(observation));
  const current = fresh.invoke(0).outcome;
  assert.equal(current.kind, "accepted");
  const drawings = chart_drawing_result.parse(current.value).chart_drawings;
  assert.deepEqual(drawings.map(({ label }) => label), [current_label]);
  assert.equal(fresh.invoke(1).outcome.kind, "accepted");
  assert.equal(fresh.complete(), "completed");
  assert.equal(finalize(), "succeeded");

  const follow_up = execute(operations.get_session_history, session_ref)?.follow_up;
  assert.equal(follow_up?.length, 1);
  const [reply] = follow_up;
  assert.ok(reply);
  assert.equal(reply.input_ref, input_ref);
  assert.equal(reply.delivery, "sent");
  assert.equal(reply.text, `Core 已验收盘（UTC）${new Date(close).toISOString()} · BTC 1h\n\n模型分析\n${current_text}`);
  assert.deepEqual(reply.chart_drawings, drawings);
});

test("HTTP Watch rejects invalid reference and price claims, then can finish without a reply", t => {
  const { db, input_ref, candle_ref, cross_ref, untriggered_ref, other_sample_ref, begin_for_tests } = setup_watch_chart_for_tests(t);
  const positions = draw_for_tests("position", candle_ref, close - hour, "101");
  const bad = begin_for_tests([
    draw_for_tests("untriggered", untriggered_ref, close, "101.23"), draw_for_tests("other-sample", other_sample_ref, close, "99"),
    draw_for_tests("forged", randomUUID(), close - hour, "101"), draw_for_tests("end", candle_ref, close, "101"),
    draw_for_tests("wrong-bar", candle_ref, close - hour, "97.2"), draw_for_tests("threshold", cross_ref, close, "100"),
    { ...positions, input: { ...positions.input, drawings: [{ label: "Unsupported position", annotation: {
      direction: "long", start_ms: close - hour, end_ms: close, entry: "101", take_profit: "104", stop_loss: "95" } }] } },
  ]);
  for (let index = 0; index < 7; index++) assert.deepEqual(bad.invoke(index).outcome, { kind: "rejected", reason: "invalid_reference" });
  bad.complete();
  const finish = begin_for_tests([{ type: "tool_use", id: "quiet", name: "record_input_processing",
    input: { kind: "done", basis: "No discussion needed", outcome: { kind: "no_reply", reason: "no_action_required", explanation: "Condition unmet" } } }]);
  assert.equal(finish.invoke(0).outcome.kind, "accepted");
  finish.complete();
  assert.equal(db.prepare("SELECT count(*) n FROM outbox_messages WHERE dedupe_key=?").get(`${market_watch_reply}${input_ref}`)?.n, 0);
});

test("Telegram market Watch exposes no Chart tools and cannot invoke draw_chart", t => {
  const { candle_ref, begin_for_tests } = setup_watch_chart_for_tests(t, "telegram");
  const batch = begin_for_tests([draw_for_tests("draw", candle_ref, close - hour, "101")]);
  assert.deepEqual(batch.request.tools.map((tool: { name: string }) => tool.name),
    ["build_session_context", "get_proposal_view", "record_input_processing"]);
  assert.doesNotMatch(batch.request.system, /draw_chart|chart_evidence|record_memory/);
  assert.match(batch.request.system, /Each check|each check/);
  assert.throws(() => batch.invoke(0), /Ineligible Session input/);
});

test("HTTP market Watch without drawable evidence can still report its verified text", t => {
  const { begin_for_tests } = setup_watch_chart_for_tests(t, "http", false);
  const batch = begin_for_tests([{ type: "tool_use", id: "finish", name: "record_input_processing",
    input: { kind: "done", basis: "Close and crossing verified",
      outcome: { kind: "reply", reply: { content: "BTC closed at 101.123 and ETH best bid crossed 100." } } } }]);
  const { inputs: [input] } = JSON.parse(batch.request.messages[0].content);
  assert.ok(!Object.hasOwn(input, "chart_evidence"));
  assert.deepEqual(batch.request.tools.map((tool: { name: string }) => tool.name),
    ["build_session_context", "get_proposal_view", "record_input_processing"]);
  assert.doesNotMatch(batch.request.system, /draw_chart|chart_evidence/);
  assert.match(batch.request.system, /report a meaningful partial match/);
  assert.equal(batch.invoke(0).outcome.kind, "accepted");
  batch.complete();
});

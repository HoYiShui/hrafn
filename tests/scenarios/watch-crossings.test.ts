import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { z } from "zod";
import { is_model_session_context_current } from "../../src/context/conversation.js";
import { parse_session_reply, session_request } from "../../src/contracts/conversation.js";
import { candle_interval_ms } from "../../src/contracts/market.js";
import { run_transaction } from "../../src/store/db-connection.js";
import { database_operations } from "../../src/store/db-operations.js";
import { session_operations } from "../../src/tool_runtime/session.js";
import { registration_operations } from "../../src/watch/lifecycle.js";
import { market_watch_operations } from "../../src/watch/market.js";
import { silence } from "./watch-model-fixture.js";

const minute = 60_000;
const end = Date.UTC(2028, 2, 1);
const threshold = "100.0000000000000000001";
const ops = { ...database_operations, ...session_operations };

function start_crossings_for_tests(t: TestContext) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(readFileSync(new URL("../../src/store/schema.sql", import.meta.url), "utf8"));
  t.mock.timers.enable({ apis: ["Date"], now: end - 20 * minute });
  function run<R>(op: { mode: "read" | "write"; run(db: DatabaseSync, args: unknown): R }, args: unknown) {
    return run_transaction(db, op.mode, 1, undefined, () => op.run(db, args));
  }
  function post(operation: object) {
    const receipt = run(ops.record_session_command, { now: Date.now(), request_id: randomUUID(), origin: { channel: "http" }, operation });
    assert.equal(receipt.kind, "receipt");
    return JSON.parse(receipt.json).result;
  }
  function create_session_for_tests() {
    const session_ref = z.uuid().parse(post({ kind: "create", args: { name: randomUUID() } }).session_ref);
    const scope_ref = z.uuid().parse(db.prepare("SELECT id FROM conversation_scopes WHERE session_id=?").get(session_ref)?.id);
    const command = (command: object) => post({ kind: "command", session_ref, command });
    const proposal = command({ kind: "system_version", content: { trading_logic: "synthetic", entry_exit_conditions: "test", position_management: "test" } });
    const system_version_ref = z.uuid().parse(command(proposal.approve).version_ref);
    function register(trigger: object) {
      const draft = { kind: "observation", scope: { kind: "session", session_ref }, system_version_ref, purpose: "复核穿越", trigger };
      const watch_ref = z.uuid().parse(command({ kind: "register_watch", args: { kind: "create", draft } }).watch_ref);
      const pending = registration_operations.list_pending_watches.run(db, undefined).find(entry => entry.watch_ref === watch_ref);
      assert.ok(pending);
      assert.ok(run(registration_operations.record_registration, { ...pending, now: Date.now(), market_watch: true }));
      return watch_ref;
    }
    function cancel(watch_ref: string) {
      const expected_revision = db.prepare("SELECT revision FROM watches WHERE id=?").get(watch_ref)?.revision;
      assert.equal(command({ kind: "cancel_watch", args: { kind: "observation", watch_ref, expected_revision, reason: "撤销" } }).state, "cancelled");
    }
    return { session_ref, scope_ref, register, cancel };
  }
  const session = create_session_for_tests();
  function sample(offset: number, price: string | null, close: string | null = "100") {
    const slot = end + offset * minute;
    const checked_at_ms = slot + 11_000;
    t.mock.timers.setTime(checked_at_ms);
    const tickets = market_watch_operations.list_due_market_watches.run(db, { slot });
    const readings = tickets.map(({ query }) => {
      const identity = { venue: "hyperliquid", network: "MAINNET", instrument_type: "perpetual", status: "current",
        instrument: query.instrument, observed_at_ms: checked_at_ms, source_time_ms: slot };
      const unknown = { status: "unknown", reason: "no_fresh_data" };
      if (query.kind === "price_cross") return { query, sample: price ? { ...identity, kind: "best_bid", price } : unknown };
      return { query, sample: close ? { ...identity, kind: "candles", basis: "perpetual_trade_ohlcv", interval: query.interval,
        as_of_ms: slot, requested_count: 1, missing_count: 0, forming_excluded: false,
        candles: [{ open_time_ms: slot - candle_interval_ms[query.interval], close_time_ms: slot, open: "100", high: "103",
          low: "98", close, volume: "3" }] } : unknown };
    });
    run(market_watch_operations.record_market_watch_samples, { slot, checked_at_ms, tickets, readings });
  }
  function prepare() {
    const { scope_ref, session_ref } = session;
    const claim = run(ops.claim_scope_work, { scope_ref, lease_owner: randomUUID(), lease_ms: 60_000 });
    assert.ok(claim);
    const auth = { core_instance: randomUUID(), api_enabled: true, telegram: { source: "telegram:7", users: [], chats: [] } };
    const work = { scope: claim.scope, run_ref: claim.run_ref, claim_generation: claim.claim_generation };
    const access = run(ops.get_session_access, { ...auth, work });
    const model = "synthetic-crossing";
    const step = run(ops.prepare_run_step, { claim, model: { provider: "anthropic", model, access } });
    assert.equal(step.kind, "model");
    const { model_call_ref, model: { request_json }, input: { active_input_ref } } = step;
    const input_ref = z.uuid().parse(active_input_ref);
    const request = JSON.parse(request_json);
    const content = JSON.parse(request.messages[0].content);
    const current = () => is_model_session_context_current(db, session_ref, input_ref, request_json, { model_call_ref });
    assert.equal(current(), true);
    assert.deepEqual(request.tools.map((tool: { name: string }) => tool.name).sort(),
      ["build_session_context", "draw_chart", "get_proposal_view", "record_input_processing"]);
    function finish() {
      const response_json = JSON.stringify({ id: randomUUID(), type: "message", role: "assistant", model, stop_reason: "tool_use",
        usage: { input_tokens: 10, output_tokens: 10 }, content: [silence] });
      const batch = run(ops.record_model_reply, { claim, model_call_ref, reply: { response_json, tools: parse_session_reply(response_json).tools } });
      const call = batch?.tools[0];
      assert.ok(call);
      const request = session_request.parse({ kind: "session_tool", tool_name: call.tool_name, args: JSON.parse(call.args_json),
        host: { ...work, core_instance: auth.core_instance, input_ref, tool_call_ref: call.tool_call_ref, model_call_ref } });
      run(ops.register_session_tool, { ...auth, request });
      assert.equal(run(ops.commit_session_tool, { ...auth, request }).outcome.kind, "accepted");
      assert.equal(run(ops.record_step_completion, { claim, model_call_ref }), "completed");
      assert.equal(run(ops.finalize_run_if_idle, claim), "succeeded");
      for (const table of ["orders", "fills", "order_attempts"]) assert.equal(db.prepare(`SELECT 1 FROM ${table}`).get(), undefined);
    }
    const snapshot_current = () => is_model_session_context_current(db, session_ref, input_ref,
      JSON.stringify({ ...request, messages: [{ ...request.messages[0], content: JSON.stringify(content) }] }));
    const revoke_api = () => run(ops.get_session_access, { ...auth, api_enabled: false, work });
    return { content, current, snapshot_current, revoke_api, finish, crossings: (content.context.watch_feedback ?? []).flatMap(
      (entry: { latest_crossings_per_watch?: unknown[] }) => entry.latest_crossings_per_watch ?? []) };
  }
  const change_route = () => db.prepare("UPDATE trading_sessions SET route_json=? WHERE id=?").run(
    JSON.stringify({ channel: "telegram", chat_id: "-9", topic: { kind: "topic", topic_id: "11" } }), session.session_ref);
  return { ...session, create_session_for_tests, sample, prepare, change_route };
}

const bid = { kind: "price_cross", instrument: "BTC", direction: "up", price: threshold, cooldown_ms: 0 };
const candle = { kind: "candle_close", instrument: "BTC", interval: "15m" };
for (const [direction, close, side, result] of [
  ["up", "100", "below", "false_breakout_candidate"], ["down", "101", "above", "false_breakout_candidate"],
  ["up", "101", "above", "crossed_side_at_close"], ["down", "100", "below", "crossed_side_at_close"],
  ["up", threshold, "at", "at_threshold"],
]) test(`model compares ${direction} sampled bid with ${side} trade close`, t => {
  const f = start_crossings_for_tests(t);
  const watch_ref = f.register({ ...bid, direction });
  f.register({ ...bid, direction, instrument: "ETH" });
  f.create_session_for_tests().register({ ...bid, direction });
  f.register(candle);
  f.register({ ...candle, interval: "1h" });
  const [before, after] = direction === "up" ? ["99", "101"] as const : ["101", "99"] as const;
  f.sample(-3, before);
  f.sample(-2, after);
  const first = f.prepare();
  const triggered = first.content.inputs[0].event.checks.find((entry: { watch_ref: string }) => entry.watch_ref === watch_ref);
  assert.equal(triggered.disposition, "triggered");
  first.finish();
  f.sample(-1, after);
  f.sample(0, after, close);
  const turn = f.prepare();
  assert.deepEqual(turn.crossings.map((item: { interval: string }) => item.interval).sort(), ["15m", "1h"]);
  for (const item of turn.crossings) {
    assert.deepEqual(item, { watch_ref, record_ref: triggered.record_ref, instrument: "BTC", interval: item.interval, direction,
      threshold, previous_best_bid: { price: before, source_time_ms: end - 3 * minute },
      triggered_best_bid: { price: after, source_time_ms: end - 2 * minute }, trade_close: close, close_time_ms: end,
      close_side: side, result, missing_bid_slots_after_trigger: 0,
      evidence_limit: "Minute best bids are quotes, not trades. Compare endpoints only. Intrabar path and touches are unknown." });
  }
  turn.finish();
});

test("altered evidence and a changed destination fail closed", t => {
  const f = start_crossings_for_tests(t);
  f.register(bid);
  f.register(candle);
  f.sample(-2, "99");
  f.sample(-1, "101");
  f.prepare().finish();
  f.sample(0, "101");
  const turn = f.prepare();
  assert.equal(turn.snapshot_current(), true);
  turn.crossings[0].threshold = "99";
  assert.equal(turn.snapshot_current(), false);
  assert.equal(turn.current(), true);
  f.change_route();
  assert.equal(turn.current(), false);
});

test("revoking HTTP access denies the prepared close evaluation", t => {
  const f = start_crossings_for_tests(t);
  f.register(bid);
  f.register(candle);
  f.sample(-2, "99");
  f.sample(-1, "101");
  f.prepare().finish();
  f.sample(0, "101");
  const turn = f.prepare();
  assert.equal(turn.crossings.length, 1);
  const revoked = turn.revoke_api();
  assert.equal(revoked.allowed, false);
  assert.deepEqual(revoked.receipts, []);
});

test("a gap after the trigger leaves only endpoints, cancellation invalidates the prepared request", t => {
  const f = start_crossings_for_tests(t);
  const watch = f.register(bid);
  f.register(candle);
  f.sample(-5, "99");
  f.sample(-4, "101");
  f.prepare().finish();
  f.sample(-3, null);
  f.sample(0, null);
  const turn = f.prepare();
  assert.equal(turn.crossings[0].missing_bid_slots_after_trigger, 3);
  f.cancel(watch);
  assert.equal(turn.current(), false);
});

for (const offset of [-16, -15]) test(`crossing ${-offset} minutes before the close respects each bar's open`, t => {
  const f = start_crossings_for_tests(t);
  f.register(bid);
  f.register(candle);
  f.register({ ...candle, interval: "1h" });
  f.sample(offset - 1, "99");
  f.sample(offset, "101");
  const first = f.prepare();
  assert.deepEqual(first.crossings, []);
  first.finish();
  f.sample(0, "101");
  const turn = f.prepare();
  assert.deepEqual(turn.crossings.map((item: { interval: string }) => item.interval).sort(), offset === -15 ? ["15m", "1h"] : ["1h"]);
  turn.finish();
});

test("missing close cannot confirm a prior bid even if another trigger wakes the Agent", t => {
  const f = start_crossings_for_tests(t);
  f.register(bid);
  f.register(candle);
  f.sample(-3, "99");
  f.sample(-2, "101");
  f.prepare().finish();
  f.sample(-1, "99");
  f.sample(0, "101", null);
  const turn = f.prepare();
  assert.deepEqual(turn.crossings, []);
  turn.finish();
});

test("only the latest actual trigger per Watch survives, including cooldown and cancellation before evaluation", t => {
  const f = start_crossings_for_tests(t);
  const cooling = f.register({ ...bid, cooldown_ms: 10 * minute });
  const repeated = f.register(bid);
  const cancelled = f.register({ ...bid, price: "100" });
  f.register(candle);
  f.sample(-5, "99");
  f.sample(-4, "101");
  f.prepare().finish();
  f.sample(-3, "99");
  f.sample(-2, "101");
  f.prepare().finish();
  f.sample(0, "101");
  f.cancel(cancelled);
  const turn = f.prepare();
  assert.deepEqual(turn.crossings.map((item: { watch_ref: string; triggered_best_bid: { source_time_ms: number } }) =>
    [item.watch_ref, item.triggered_best_bid.source_time_ms]), [[repeated, end - 2 * minute], [cooling, end - 4 * minute]]);
  assert.doesNotMatch(JSON.stringify(turn.content), new RegExp(cancelled));
  turn.finish();
});

test("skip gaps, a crossing at the close boundary and cancelled Watches", t => {
  const f = start_crossings_for_tests(t);
  const cancelled = f.register(bid);
  f.register(candle);
  f.sample(-6, "99");
  f.sample(-5, "101");
  f.prepare().finish();
  f.cancel(cancelled);
  f.register(bid);
  f.sample(-4, "99");
  f.sample(-2, "101");
  f.sample(-1, "99");
  f.sample(0, "101");
  const turn = f.prepare();
  assert.deepEqual(turn.crossings, []);
  assert.doesNotMatch(JSON.stringify(turn.content), new RegExp(cancelled));
  turn.finish();
});

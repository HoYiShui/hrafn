import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { z } from "zod";
import { get_session_input } from "../../src/context/conversation.js";
import { parse_session_reply, session_request } from "../../src/contracts/conversation.js";
import { market_watch_reply, market_watch_source } from "../../src/contracts/watch.js";
import { run_transaction } from "../../src/store/db-connection.js";
import { database_operations } from "../../src/store/db-operations.js";
import { session_operations, type SessionRequest } from "../../src/tool_runtime/session.js";
import { watch_operations } from "../../src/watch/events.js";
import { registration_operations } from "../../src/watch/lifecycle.js";
import { market_watch_operations } from "../../src/watch/market.js";

const ops = { ...database_operations, ...session_operations };
const model = "synthetic-watch-siblings";
const source = "telegram:7";
const user_id = "8";
const chat_id = "-9";
const hour = 3_600_000;
const minute = 60_000;
const btc = { purpose: "synthetic BTC close", trigger: { kind: "candle_close", instrument: "BTC", interval: "1h" } };
const eth = { purpose: "synthetic ETH threshold", trigger: { kind: "price_cross", instrument: "ETH",
  direction: "up", price: "100", cooldown_ms: 0 } };
const event_row = z.object({ id: z.uuid(), scope_id: z.uuid(), payload_json: z.string(), semantic_status: z.string(),
  processing_json: z.string().nullable() });
const sample_payload = z.object({ checks: z.array(z.object({ watch_ref: z.uuid(), disposition: z.string() })) });

function start_siblings_for_tests(t: TestContext) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(readFileSync(new URL("../../src/store/schema.sql", import.meta.url), "utf8"));
  const slot = 1_800_000_000_000;
  t.mock.timers.enable({ apis: ["Date"], now: slot + 11_000 });
  function run<R>(op: { mode: "read" | "write"; run(db: DatabaseSync, args: unknown): R }, args: unknown) {
    return run_transaction(db, op.mode, 1, undefined, () => op.run(db, args));
  }
  function post_for_tests(operation: object, origin: SessionRequest["origin"] = { channel: "http" }, request_id: string = randomUUID()) {
    const receipt = run(session_operations.record_session_command, { now: Date.now(), request_id, origin, operation });
    assert.equal(receipt.kind, "receipt");
    return z.looseObject({}).parse(JSON.parse(receipt.json).result);
  }
  function create_session_for_tests(topic_id: string) {
    const session_ref = z.uuid().parse(post_for_tests({ kind: "create", args: { name: "Synthetic market watch" } },
      { channel: "telegram", source, user_id, raw: "synthetic", target: { channel: "telegram", chat_id,
        topic: { kind: "topic", topic_id } } }).session_ref);
    const scope_ref = z.uuid().parse(db.prepare("SELECT id FROM conversation_scopes WHERE session_id=?").get(session_ref)?.id);
    const command_for_tests = (command: unknown, request_id?: string) => post_for_tests({ kind: "command", session_ref, command }, undefined, request_id);
    const proposal = command_for_tests({ kind: "system_version", content: { trading_logic: "Synthetic context",
      entry_exit_conditions: "Synthetic conditions", position_management: "Synthetic management" } });
    const version_ref = z.uuid().parse(command_for_tests(proposal.approve).version_ref);
    return { scope_ref, command_for_tests, draft: { kind: "observation", system_version_ref: version_ref,
      scope: { kind: "session", session_ref } } };
  }
  const session = create_session_for_tests("10");
  const { scope_ref, command_for_tests } = session;
  function register_for_tests(fields: object, target = session) {
    const result = target.command_for_tests({ kind: "register_watch", args: { kind: "create", draft: { ...target.draft, ...fields } } });
    const watch_ref = z.uuid().parse(result.watch_ref);
    const pending = registration_operations.list_pending_watches.run(db, undefined).find(watch => watch.watch_ref === watch_ref);
    assert.ok(pending);
    assert.ok(run(registration_operations.record_registration, { ...pending, now: slot - 2 * minute, market_watch: true }));
    return watch_ref;
  }
  const btc_ref = register_for_tests(btc);
  const eth_ref = register_for_tests(eth);
  function sample_for_tests(at: number, bid: string) {
    const checked_at_ms = at + 11_000;
    const tickets = market_watch_operations.list_due_market_watches.run(db, { slot: at });
    const readings = tickets.map(({ query }) => {
      const identity = { venue: "hyperliquid", network: "MAINNET", instrument_type: "perpetual", status: "current",
        instrument: query.instrument, observed_at_ms: checked_at_ms, source_time_ms: at };
      const sample = query.kind === "candle_close" ? { ...identity, kind: "candles", basis: "perpetual_trade_ohlcv",
        interval: query.interval, as_of_ms: at, requested_count: 1, missing_count: 0, forming_excluded: false,
        candles: [{ open_time_ms: at - hour, close_time_ms: at, open: "100", high: "103", low: "99", close: "102", volume: "3" }] }
        : { ...identity, kind: "best_bid", price: bid };
      return { query, sample };
    });
    run(market_watch_operations.record_market_watch_samples, { slot: at, checked_at_ms, tickets, readings });
  }
  function cancel_for_tests(watch_ref: string) {
    const expected_revision = z.int().parse(db.prepare("SELECT revision FROM watches WHERE id=?").get(watch_ref)?.revision);
    const command = { kind: "cancel_watch", args: { kind: "observation", watch_ref, expected_revision, reason: "synthetic cancellation" } };
    const request_id = randomUUID();
    const receipt = command_for_tests(command, request_id);
    assert.equal(receipt.state, "cancelled");
    assert.deepEqual(command_for_tests(command, request_id), receipt);
  }
  const events_for_tests = () => db.prepare("SELECT * FROM inbox_events WHERE source=? ORDER BY seq")
    .all(market_watch_source).map(row => event_row.parse(row));
  const auth = { core_instance: randomUUID(), api_enabled: true, telegram: { source, users: [user_id], chats: [chat_id] } };
  function start_model_for_tests(scope = scope_ref) {
    const claim = run(ops.claim_scope_work, { scope_ref: scope, lease_owner: randomUUID(), lease_ms: 60_000 });
    assert.ok(claim);
    const work = { scope: claim.scope, run_ref: claim.run_ref, claim_generation: claim.claim_generation };
    const access_for_tests = () => run(ops.get_session_access, { ...auth, work });
    const step = run(ops.prepare_run_step, { claim, model: { provider: "anthropic", model, access: access_for_tests() } });
    assert.equal(step.kind, "model");
    const { model_call_ref, input } = step;
    function reply_for_tests(text: string) {
      const response_json = JSON.stringify({ id: randomUUID(), type: "message", role: "assistant", model, stop_reason: "end_turn",
        usage: { input_tokens: 10, output_tokens: 10 }, content: [{ type: "text", text }] });
      const batch = run(ops.record_model_reply, { claim, model_call_ref, reply: { response_json, tools: parse_session_reply(response_json).tools } });
      assert.ok(batch);
      const [call] = batch.tools;
      assert.ok(call);
      return { model_call_ref, request: session_request.parse({ kind: "session_tool", tool_name: call.tool_name, args: JSON.parse(call.args_json),
        host: { ...work, core_instance: auth.core_instance, input_ref: input.active_input_ref, tool_call_ref: call.tool_call_ref, model_call_ref } }) };
    }
    function complete_for_tests(text: string) {
      const { model_call_ref, request } = reply_for_tests(text);
      run(ops.register_session_tool, { ...auth, request });
      const receipt = run(ops.commit_session_tool, { ...auth, request });
      assert.equal(receipt.outcome.kind, "accepted");
      assert.deepEqual(run(ops.commit_session_tool, { ...auth, request }), receipt);
      assert.equal(run(ops.record_step_completion, { claim, model_call_ref }), "completed");
      assert.equal(run(ops.finalize_run_if_idle, claim), "succeeded");
      return receipt;
    }
    return { claim, step, auth, access_for_tests, reply_for_tests, complete_for_tests };
  }
  const owner = randomUUID();
  const claim_reply_for_tests = () => {
    const claim = run(ops.claim_outbox_message, { owner, now: Date.now() });
    assert.ok(claim);
    return { ...claim, owner };
  };
  const replies_for_tests = () => db.prepare("SELECT * FROM outbox_messages WHERE dedupe_key LIKE ? ORDER BY rowid").all(`${market_watch_reply}%`);
  const advance_for_tests = () => run(watch_operations.advance_watches, undefined);
  const recover_for_tests = () => run(watch_operations.recover_watch_work, undefined);
  return { db, run, slot, scope_ref, btc_ref, eth_ref, create_session_for_tests, register_for_tests, sample_for_tests,
    cancel_for_tests, events_for_tests, start_model_for_tests, replies_for_tests, claim_reply_for_tests, advance_for_tests, recover_for_tests };
}

for (const disposition of ["triggered", "baseline"]) {
  test(`cancelling the ETH ${disposition} check after sampling preserves the BTC 1h close`, t => {
    const { db, slot, btc_ref, eth_ref, sample_for_tests, cancel_for_tests, events_for_tests, recover_for_tests } = start_siblings_for_tests(t);
    if (disposition === "triggered") sample_for_tests(slot - minute, "99");
    assert.equal(events_for_tests().length, 0);
    sample_for_tests(slot, "101");
    const [batch] = events_for_tests();
    assert.ok(batch);
    const original = sample_payload.parse(JSON.parse(batch.payload_json));
    assert.deepEqual(new Map(original.checks.map(check => [check.watch_ref, check.disposition])),
      new Map([[btc_ref, "triggered"], [eth_ref, disposition]]));
    const receipts = () => db.prepare("SELECT id,content_json FROM context_records WHERE source=? ORDER BY rowid").all(market_watch_source);
    const original_receipts = receipts();
    cancel_for_tests(eth_ref);
    recover_for_tests();
    const pending = events_for_tests().filter(event => event.semantic_status === "pending");
    assert.equal(pending.length, 1, "BTC must still have one evaluation after ETH cancellation");
    const [input] = pending;
    assert.ok(input);
    const projected = get_session_input(db, input.scope_id, input.id);
    assert.ok(projected.kind === "watch");
    assert.deepEqual(sample_payload.parse(projected.event).checks, [{ watch_ref: btc_ref, disposition: "triggered" }]);
    assert.doesNotMatch(JSON.stringify(projected), /synthetic ETH threshold/);
    assert.deepEqual(receipts(), original_receipts);
    assert.equal(events_for_tests()[0]?.payload_json, batch.payload_json);
    sample_for_tests(slot, "101");
    recover_for_tests();
    assert.deepEqual(events_for_tests().filter(event => event.semantic_status === "pending"), pending);
    assert.deepEqual(receipts(), original_receipts);
  });
}

test("cancelling ETH retires a queued mixed reply and evaluates only the BTC close", t => {
  const f = start_siblings_for_tests(t);
  f.sample_for_tests(f.slot - minute, "99");
  f.sample_for_tests(f.slot, "101");
  const first = f.start_model_for_tests();
  assert.match(first.step.model.request_json, /synthetic ETH threshold/);
  const receipt = first.complete_for_tests("BTC and ETH synthetic mixed reply");
  const [original] = f.replies_for_tests();
  assert.ok(original);
  assert.equal(original.status, "queued");
  const processing = f.events_for_tests()[0]?.processing_json;
  f.cancel_for_tests(f.eth_ref);
  f.advance_for_tests();
  assert.deepEqual(f.replies_for_tests().map(row => row.status), ["cancelled"]);
  assert.equal(f.events_for_tests()[0]?.processing_json, processing);
  const next = f.start_model_for_tests();
  assert.match(next.step.model.request_json, /synthetic BTC close/);
  assert.doesNotMatch(next.step.model.request_json, /synthetic ETH threshold|synthetic mixed reply/);
  next.complete_for_tests("BTC synthetic close only");
  f.recover_for_tests();
  assert.deepEqual(f.replies_for_tests().map(row => row.status), ["cancelled", "queued"]);
  assert.equal(f.events_for_tests().length, 2);
  assert.equal(receipt.outcome.kind, "accepted");
  assert.equal(f.db.prepare("SELECT result_json FROM tool_calls WHERE id=?").get(receipt.tool_call_ref)?.result_json,
    JSON.stringify(receipt.outcome.value));
});

test("a model already evaluating the mixed batch cannot commit its reply after ETH cancellation", t => {
  const f = start_siblings_for_tests(t);
  f.sample_for_tests(f.slot - minute, "99");
  f.sample_for_tests(f.slot, "101");
  const first = f.start_model_for_tests();
  assert.match(first.step.model.request_json, /synthetic ETH threshold/);
  f.cancel_for_tests(f.eth_ref);
  const { model_call_ref, request } = first.reply_for_tests("stale mixed model draft");
  assert.equal(first.access_for_tests().allowed, false);
  assert.throws(() => f.run(ops.register_session_tool, { ...first.auth, request }), /Revoked|Ineligible/);
  assert.equal(f.run(ops.record_step_completion, { claim: first.claim, model_call_ref, denied: true }), "unfinished");
  assert.deepEqual(f.replies_for_tests(), []);
  const next = f.start_model_for_tests();
  assert.match(next.step.model.request_json, /synthetic BTC close/);
  assert.doesNotMatch(next.step.model.request_json, /synthetic ETH threshold|stale mixed model draft/);
  next.complete_for_tests("BTC synthetic close only");
  assert.equal(f.replies_for_tests().length, 1);
});

for (const outcome of ["cancelled", "sent", "response_lost"] as const) {
  test(`delivery outcome ${outcome} governs reevaluation of a claimed mixed reply`, t => {
    const f = start_siblings_for_tests(t);
    const welcome = f.claim_reply_for_tests();
    f.run(ops.record_outbox_outcome, { ...welcome, now: Date.now(), outcome: { kind: "sent", remote_id: "500" } });
    f.sample_for_tests(f.slot - minute, "99");
    f.sample_for_tests(f.slot, "101");
    f.start_model_for_tests().complete_for_tests("synthetic mixed reply");
    const original = f.claim_reply_for_tests();
    assert.equal(original.id, f.replies_for_tests()[0]?.id);
    const is_current = () => f.run(ops.is_outbox_claim_current, { ...original, source, users: [user_id] });
    assert.equal(is_current(), true);
    const settle = () => f.run(ops.record_outbox_outcome, { ...original, now: Date.now(),
      outcome: outcome === "sent" ? { kind: "sent", remote_id: "501" } : { kind: outcome } });
    if (outcome === "sent") settle();
    f.cancel_for_tests(f.eth_ref);
    f.recover_for_tests();
    assert.equal(f.events_for_tests().length, 1);
    if (outcome !== "sent") {
      assert.equal(is_current(), false);
      settle();
    }
    f.advance_for_tests();
    assert.equal(f.replies_for_tests()[0]?.status, outcome);
    if (outcome === "cancelled") {
      const next = f.start_model_for_tests();
      assert.doesNotMatch(next.step.model.request_json, /synthetic ETH threshold|synthetic mixed reply/);
      next.complete_for_tests("BTC synthetic close only");
      const reply = f.claim_reply_for_tests();
      assert.equal(f.run(ops.is_outbox_claim_current, { ...reply, source, users: [user_id] }), true);
      assert.equal(JSON.parse(reply.target_snapshot_json).topic.topic_id, "10");
      assert.equal(JSON.parse(reply.content_json).text, "BTC synthetic close only");
      f.run(ops.record_outbox_outcome, { ...reply, now: Date.now(), outcome: { kind: "sent", remote_id: "502" } });
    }
    f.recover_for_tests();
    assert.equal(f.events_for_tests().length, outcome === "cancelled" ? 2 : 1);
    assert.equal(f.events_for_tests().filter(row => row.semantic_status === "pending").length, 0);
    if (outcome === "sent") assert.equal(f.replies_for_tests()[0]?.result_remote_message_id, "501");
  });
}

for (const cancel_both of [false, true]) {
  test(cancel_both ? "all cancelled checks leave no evaluation" : "a baseline alone cannot wake a model", t => {
    const f = start_siblings_for_tests(t);
    if (cancel_both) f.sample_for_tests(f.slot - minute, "99");
    f.sample_for_tests(f.slot, "101");
    assert.equal(f.events_for_tests().length, 1);
    f.cancel_for_tests(f.btc_ref);
    if (cancel_both) f.cancel_for_tests(f.eth_ref);
    f.recover_for_tests();
    assert.deepEqual(f.events_for_tests().map(row => row.semantic_status), cancel_both ? ["processed", "processed"] : ["processed"]);
    assert.deepEqual(f.replies_for_tests(), []);
    assert.deepEqual(f.run(ops.scan_ready_scopes, undefined), []);
  });
}

test("cancellation preserves the other Session's same-slot evaluation and route", t => {
  const f = start_siblings_for_tests(t);
  const other = f.create_session_for_tests("11");
  const other_ref = f.register_for_tests({ ...btc, purpose: "independent Topic close" }, other);
  f.sample_for_tests(f.slot, "101");
  const original = f.events_for_tests().find(event => event.scope_id === other.scope_ref);
  assert.ok(original);
  f.cancel_for_tests(f.eth_ref);
  f.advance_for_tests();
  assert.deepEqual(f.events_for_tests().filter(event => event.scope_id === other.scope_ref), [original]);
  assert.throws(() => get_session_input(f.db, f.scope_ref, original.id));
  const model = f.start_model_for_tests(other.scope_ref);
  assert.match(model.step.model.request_json, new RegExp(other_ref));
  assert.doesNotMatch(model.step.model.request_json, new RegExp(f.btc_ref + "|" + f.eth_ref));
  model.complete_for_tests("independent Topic close");
  assert.equal(JSON.parse(String(f.replies_for_tests()[0]?.target_snapshot_json)).topic.topic_id, "11");
});

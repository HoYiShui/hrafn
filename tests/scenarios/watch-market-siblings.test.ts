import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempDisposableSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { Decimal } from "decimal.js";
import { z } from "zod";
import { create_hyperliquid_market } from "../../src/adapters/exchanges/hyperliquid/public-market.js";
import { api_principal, discussion_input_prefix } from "../../src/adapters/http/protocol.js";
import { build_session_context, get_input_memory_failure, get_readable_record, get_session_input,
  is_model_session_context_current, is_session_context_result_current, is_session_reply_current } from "../../src/context/conversation.js";
import { is_watch_feedback_allowed } from "../../src/context/watch-feedback.js";
import { personal_context_current } from "../../src/context/personal.js";
import { get_personal_watch_summary } from "../../src/context/personal-watch.js";
import { parse_session_reply, session_request } from "../../src/contracts/conversation.js";
import { candle_interval, candle_interval_ms, candles_result, market_candle } from "../../src/contracts/market.js";
import { candle_query, parse_watch_candle } from "../../src/contracts/market-watch.js";
import { market_watch_reply, market_watch_source } from "../../src/contracts/watch.js";
import type { RunClaim } from "../../src/runtime/run_lifecycle.js";
import { run_transaction } from "../../src/store/db-connection.js";
import { database_operations } from "../../src/store/db-operations.js";
import { preference_operations } from "../../src/store/preferences.js";
import { session_operations, type SessionRequest } from "../../src/tool_runtime/session.js";
import { watch_operations } from "../../src/watch/events.js";
import { registration_operations } from "../../src/watch/lifecycle.js";
import { market_watch_operations, read_market_watch_samples } from "../../src/watch/market.js";

const ops = { ...database_operations, ...session_operations };
const model = "synthetic-watch-siblings";
const source = "telegram:7";
const user_id = "8";
const chat_id = "-9";
const hour = 3_600_000;
const minute = 60_000;
const btc = { purpose: "synthetic BTC close", condition: "仅在最近两次收盘价变动反向时报告",
  trigger: { kind: "candle_close", instrument: "BTC", interval: "1h" } };
const eth = { purpose: "synthetic ETH threshold", trigger: { kind: "price_cross", instrument: "ETH",
  direction: "up", price: "100", cooldown_ms: 0 } };
const event_row = z.object({ id: z.uuid(), scope_id: z.uuid(), payload_json: z.string(), semantic_status: z.string(),
  processing_json: z.string().nullable() });
const sample_payload = z.object({ checks: z.array(z.object({ watch_ref: z.uuid(), disposition: z.string() })) });
const displayed_candle = market_candle.extend({ close_time_utc: z.string().optional() });
const close_check = z.object({ watch_ref: z.uuid(), query: candle_query, condition: z.string(), disposition: z.string(),
  sample: z.object({ candles: z.tuple([displayed_candle]), previous_candles: z.array(displayed_candle).optional() }) });
const close_request = z.object({ system: z.string(), tools: z.array(z.object({ name: z.string() })),
  messages: z.tuple([z.object({ content: z.string() })]).rest(z.unknown()) });
const close_input = z.object({ inputs: z.tuple([z.object({ active: z.literal(true),
  event: z.object({ kind: z.literal("market_observation"), checks: z.array(close_check) }) })]) });

function start_siblings_for_tests(t: TestContext, slot = 1_800_000_000_000, db_path = ":memory:", channel: "telegram" | "http" = "telegram") {
  let db = new DatabaseSync(db_path);
  t.after(() => db.close());
  function reopen_for_tests() {
    db.close();
    db = new DatabaseSync(db_path);
    db.exec("PRAGMA foreign_keys=ON");
  }
  db.exec(readFileSync(new URL("../../src/store/schema.sql", import.meta.url), "utf8"));
  t.mock.timers.enable({ apis: ["Date"], now: slot + 11_000 });
  function run<R>(op: { mode: "read" | "write"; run(db: DatabaseSync, args: unknown): R }, args: unknown) {
    return run_transaction(db, op.mode, 1, undefined, () => op.run(db, args));
  }
  function post_for_tests(operation: object, origin: SessionRequest["origin"] = { channel: "http" }, request_id: string = randomUUID()) {
    const receipt = run(session_operations.record_session_command, { now: Date.now(), request_id, origin, operation });
    assert.equal(receipt.kind, "receipt");
    return z.looseObject({}).parse(JSON.parse(receipt.json).result);
  }
  function create_session_for_tests(topic_id: string | null) {
    const session_ref = z.uuid().parse(post_for_tests({ kind: "create", args: { name: "Synthetic market watch" } },
      topic_id === null ? { channel: "http" } : { channel: "telegram", source, user_id, raw: "synthetic",
        target: { channel: "telegram", chat_id, topic: { kind: "topic", topic_id } } }).session_ref);
    const scope_ref = z.uuid().parse(db.prepare("SELECT id FROM conversation_scopes WHERE session_id=?").get(session_ref)?.id);
    const command_for_tests = (command: unknown, request_id?: string) => post_for_tests({ kind: "command", session_ref, command }, undefined, request_id);
    const proposal = command_for_tests({ kind: "system_version", content: { trading_logic: "Synthetic context",
      entry_exit_conditions: "Synthetic conditions", position_management: "Synthetic management" } });
    const version_ref = z.uuid().parse(command_for_tests(proposal.approve).version_ref);
    return { scope_ref, command_for_tests, draft: { kind: "observation", system_version_ref: version_ref,
      scope: { kind: "session", session_ref } } };
  }
  const session = create_session_for_tests(channel === "http" ? null : "10");
  const { scope_ref, command_for_tests, draft } = session;
  const session_ref = z.uuid().parse(draft.scope.session_ref);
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
  function sample_for_tests(at: number, bid: string, missing_interval?: string, close = "102.0000000000000000001") {
    const checked_at_ms = at + 11_000;
    const tickets = market_watch_operations.list_due_market_watches.run(db, { slot: at });
    const readings = tickets.map(({ query }) => {
      const identity = { venue: "hyperliquid", network: "MAINNET", instrument_type: "perpetual", status: "current",
        instrument: query.instrument, observed_at_ms: checked_at_ms, source_time_ms: at };
      const sample = query.kind === "candle_close" ? { ...identity, kind: "candles", basis: "perpetual_trade_ohlcv",
        interval: query.interval, as_of_ms: at, requested_count: 1, missing_count: 0, forming_excluded: false,
        candles: [{ open_time_ms: at - candle_interval_ms[query.interval], close_time_ms: at, open: "100", high: "103",
          low: "99", close, volume: "3" }] }
        : { ...identity, kind: "best_bid", price: bid };
      return { query, sample: query.kind === "candle_close" && query.interval === missing_interval
        ? { status: "unknown", reason: "no_fresh_data" } : sample };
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
  function start_model_for_tests(scope = scope_ref, users = [user_id], resume?: RunClaim) {
    const auth = { core_instance: randomUUID(), api_enabled: true, telegram: { source, users, chats: [chat_id] } };
    const claim = resume ?? run(ops.claim_scope_work, { scope_ref: scope, lease_owner: randomUUID(), lease_ms: 60_000 });
    assert.ok(claim);
    const work = { scope: claim.scope, run_ref: claim.run_ref, claim_generation: claim.claim_generation };
    const access_for_tests = () => run(ops.get_session_access, { ...auth, work });
    const step = run(ops.prepare_run_step, { claim, model: { provider: "anthropic", model, access: access_for_tests() } });
    assert.equal(step.kind, "model");
    const { model_call_ref, input } = step;
    type Tool = { name: string; input: object };
    function reply_batch_for_tests(reply: string | Tool[], text?: string) {
      const content = typeof reply === "string" ? [{ type: "text", text: reply }]
        : [...(text ? [{ type: "text", text }] : []), ...reply.map((tool, index) => ({ type: "tool_use", id: `tool-${index}`, ...tool }))];
      const response_json = JSON.stringify({ id: randomUUID(), type: "message", role: "assistant", model,
        stop_reason: typeof reply === "string" ? "end_turn" : "tool_use", usage: { input_tokens: 10, output_tokens: 10 }, content });
      const batch = run(ops.record_model_reply, { claim, model_call_ref, reply: { response_json, tools: parse_session_reply(response_json).tools } });
      assert.ok(batch);
      return batch.tools.map(call => session_request.parse({ kind: "session_tool", tool_name: call.tool_name, args: JSON.parse(call.args_json),
        host: { ...work, core_instance: auth.core_instance, input_ref: input.active_input_ref, tool_call_ref: call.tool_call_ref, model_call_ref } }));
    }
    function reply_for_tests(reply: string | Tool) {
      const [request] = reply_batch_for_tests(typeof reply === "string" ? reply : [reply]);
      assert.ok(request);
      return { model_call_ref, request };
    }
    function commit_batch_for_tests(reply: string | Tool[], outcomes: ("accepted" | "rejected")[], text?: string) {
      const requests = reply_batch_for_tests(reply, text);
      assert.equal(requests.length, outcomes.length);
      const receipts = requests.map((request, index) => {
        run(ops.register_session_tool, { ...auth, request });
        const receipt = run(ops.commit_session_tool, { ...auth, request });
        assert.equal(receipt.outcome.kind, outcomes[index]);
        assert.deepEqual(run(ops.commit_session_tool, { ...auth, request }), receipt);
        return receipt;
      });
      assert.equal(run(ops.record_step_completion, { claim, model_call_ref }), "completed");
      return receipts;
    }
    function commit_for_tests(reply: Parameters<typeof reply_for_tests>[0]) {
      const [receipt] = commit_batch_for_tests(typeof reply === "string" ? reply : [reply], ["accepted"]);
      assert.ok(receipt);
      return receipt;
    }
    function complete_for_tests(reply: Parameters<typeof reply_for_tests>[0]) {
      const receipt = commit_for_tests(reply);
      assert.equal(run(ops.finalize_run_if_idle, claim), "succeeded");
      return receipt;
    }
    return { claim, step, auth, access_for_tests, reply_for_tests, reply_batch_for_tests, commit_batch_for_tests, commit_for_tests, complete_for_tests };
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
  function deliver_for_tests(remote_id: string) {
    const message = claim_reply_for_tests();
    assert.equal(run(ops.is_outbox_claim_current, { ...message, source, users: [user_id] }), true);
    run(ops.record_outbox_outcome, { ...message, now: Date.now(), outcome: { kind: "sent", remote_id } });
    return JSON.parse(message.content_json).text as string;
  }
  function ask_for_tests(text: string, actor = user_id, topic_id = "10", scope = scope_ref) {
    if (channel === "http") return run(ops.record_inbound_event, { received_at: Date.now(),
      authorization: { source: "http", scope_ref: scope, principal: api_principal },
      event: { source_event_id: randomUUID(), kind: "user_message", payload_json: JSON.stringify({ text }) } });
    return run(ops.record_topic_text, { authorization: { scope_ref: scope, source, principal: { kind: "user", id: actor } },
      source_event_id: randomUUID(), received_at: Date.now(), text,
      target: { channel: "telegram", chat_id, topic: { kind: "topic", topic_id } } });
  }
  return { get db() { return db; }, run, slot, scope_ref, session_ref, draft, command_for_tests, btc_ref, eth_ref, create_session_for_tests,
    register_for_tests, sample_for_tests, cancel_for_tests, events_for_tests, start_model_for_tests, replies_for_tests, claim_reply_for_tests,
    advance_for_tests, recover_for_tests, reopen_for_tests, deliver_for_tests, ask_for_tests, post_for_tests };
}

test("the first close Watch request carries three closed OHLCV bars per due interval", async t => {
  const f = start_siblings_for_tests(t, Date.UTC(2028, 2, 1));
  const { slot } = f;
  for (const interval of ["15m", "4h", "1d"]) f.register_for_tests({ ...btc, trigger: { ...btc.trigger, interval } });
  const duplicate = f.register_for_tests({ ...btc, purpose: "another synthetic 1h close" });
  f.cancel_for_tests(f.eth_ref);
  const window = z.object({ coin: z.literal("BTC"), interval: candle_interval, startTime: z.int(), endTime: z.int() });
  const windows = new Map<z.infer<typeof candle_interval>, z.infer<typeof window>>();
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    const { req } = z.object({ req: window }).parse(JSON.parse(z.string().parse(init.body)));
    assert.equal(windows.has(req.interval), false);
    windows.set(req.interval, req);
    const duration = candle_interval_ms[req.interval];
    const closes = ["100", req.interval === "1h" ? "115" : "105", "110", "120"];
    const bars = closes.map((c, index) => ({ s: req.coin, i: req.interval, t: slot - (3 - index) * duration,
      T: slot - (2 - index) * duration - 1, o: "100", h: "120", l: "99", c, v: "3" }));
    // The venue can include the forming bar at the upper boundary.
    return Response.json(bars.filter(bar => bar.t >= req.startTime));
  });
  const tickets = f.run(market_watch_operations.list_due_market_watches, { slot });
  assert.equal(tickets.length, 5);
  const market = create_hyperliquid_market(true);
  const readings = await read_market_watch_samples({
    get_candles: market.get_watch_candles,
    get_market_snapshot: (args, signal) => market.read_market({ tool_name: "get_market_snapshot", args }, signal),
  }, tickets, slot, new AbortController().signal);
  assert.ok(readings.every(({ sample }) => sample.status === "current"), JSON.stringify(readings));
  f.run(market_watch_operations.record_market_watch_samples, { slot, checked_at_ms: Date.now(), tickets, readings });
  const [original] = f.events_for_tests();
  assert.ok(original);
  const raw_receipts = () => f.db.prepare("SELECT content_json FROM context_records WHERE source=? ORDER BY rowid").all(market_watch_source);
  const receipts = raw_receipts();
  assert.doesNotMatch(original.payload_json, /close_time_utc/);
  assert.doesNotMatch(JSON.stringify(receipts), /close_time_utc/);
  assert.deepEqual(f.replies_for_tests(), []);

  const first = f.start_model_for_tests();
  const request = close_request.parse(JSON.parse(first.step.model.request_json));
  assert.deepEqual(request.tools.map(({ name }) => name), ["build_session_context", "get_proposal_view", "record_input_processing"]);
  const { inputs: [{ event: { checks } }] } = close_input.parse(JSON.parse(request.messages[0].content));
  assert.equal(checks.length, 5);
  const reversals: string[] = [];
  for (const check of checks) {
    const { query: { interval }, sample } = check;
    const duration = candle_interval_ms[interval];
    assert.equal(check.condition, btc.condition);
    assert.equal(check.disposition, "triggered");
    const closes = ["100", interval === "1h" ? "115" : "105", "110"];
    const expected = closes.map((close, index) => {
      const close_time_ms = slot - (2 - index) * duration;
      return { open_time_ms: close_time_ms - duration, close_time_ms, close_time_utc: new Date(close_time_ms).toISOString(),
        open: "100", high: "120", low: "99", close, volume: "3" };
    });
    assert.equal(sample.candles[0].close_time_utc, "2028-03-01T00:00:00.000Z", `${interval} closes at UTC midnight`);
    assert.deepEqual(sample.previous_candles, expected.slice(0, 2), `${interval} history in the model request`);
    assert.deepEqual(sample.candles, expected.slice(2));
    const [oldest, previous] = sample.previous_candles ?? [];
    assert.ok(oldest && previous);
    const previous_direction = new Decimal(previous.close).cmp(oldest.close);
    const latest_direction = new Decimal(sample.candles[0].close).cmp(previous.close);
    if (previous_direction * latest_direction < 0) reversals.push(interval);
  }
  assert.deepEqual(reversals, ["1h", "1h"]);
  assert.match(request.system, /only when the user's Watch condition needs earlier closes/);
  assert.match(request.system, /If a required close is absent, that comparison is unknown/);
  assert.equal(windows.size, 4);
  for (const interval of candle_interval.options) {
    assert.deepEqual(windows.get(interval), { coin: "BTC", interval, startTime: slot - 3 * candle_interval_ms[interval], endTime: slot - 1 });
  }

  first.complete_for_tests("Synthetic 1h reversal");
  assert.equal(JSON.parse(String(f.replies_for_tests()[0]?.content_json)).text,
    "Core 已验收盘（UTC）2028-03-01T00:00:00.000Z · BTC 15m、BTC 1d、BTC 1h、BTC 4h\n\n模型分析\nSynthetic 1h reversal");
  assert.equal(f.events_for_tests()[0]?.payload_json, original.payload_json);
  assert.deepEqual(raw_receipts(), receipts);
  f.cancel_for_tests(duplicate);
  f.advance_for_tests();
  f.recover_for_tests();
  const recheck = close_request.parse(JSON.parse(f.start_model_for_tests().step.model.request_json));
  assert.deepEqual(close_input.parse(JSON.parse(recheck.messages[0].content)).inputs[0].event.checks,
    checks.filter(check => check.watch_ref !== duplicate));
  assert.equal(windows.size, 4);
});

test("a 15m close Watch carries the reversal and same-direction inputs through reply or silence", async t => {
  const duration = candle_interval_ms["15m"];
  const cases = [
    { slot: Date.UTC(2026, 11, 14, 2, 15), closes: ["47511", "47130", "47363"], expected: "reply" },
    { slot: Date.UTC(2026, 11, 14, 3, 15), closes: ["47796", "47664", "47561"], expected: "no_reply" },
    { slot: Date.UTC(2026, 11, 14, 6), closes: ["47305", "47355", "47448"], expected: "no_reply" },
  ];
  for (const { slot, closes, expected } of cases) await t.test(`${new Date(slot).toISOString()} ${expected}`, async sub => {
    const f = start_siblings_for_tests(sub, slot);
    f.cancel_for_tests(f.btc_ref);
    f.cancel_for_tests(f.eth_ref);
    f.register_for_tests({ ...btc, trigger: { ...btc.trigger, interval: "15m" } });
    f.deliver_for_tests("500");

    const expected_closes = closes.map((close, index) => ({ close, close_time_ms: slot - (2 - index) * duration }));
    sub.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
      const { req } = z.object({ req: z.object({ startTime: z.int(), endTime: z.int() }) })
        .parse(JSON.parse(z.string().parse(init.body)));
      return Response.json(expected_closes.map(({ close, close_time_ms }) => ({ s: "BTC", i: "15m", t: close_time_ms - duration,
        T: close_time_ms - 1, o: close, h: close, l: close, c: close, v: "1" }))
        .filter(bar => bar.t >= req.startTime && bar.T <= req.endTime));
    });
    const market = create_hyperliquid_market(true);
    const tickets = f.run(market_watch_operations.list_due_market_watches, { slot });
    const readings = await read_market_watch_samples({ get_candles: market.get_watch_candles,
      async get_market_snapshot() { assert.fail("unexpected book request"); },
    }, tickets, slot, new AbortController().signal);
    f.run(market_watch_operations.record_market_watch_samples, { slot, checked_at_ms: Date.now(), tickets, readings });

    const model = f.start_model_for_tests();
    const raw_request = JSON.parse(model.step.model.request_json);
    assert.equal(Object.hasOwn(raw_request, "max_tokens"), false);
    const request = close_request.parse(raw_request);
    const { inputs: [{ event: { checks } }] } = close_input.parse(JSON.parse(request.messages[0].content));
    assert.equal(checks.length, 1);
    const [check] = checks;
    assert.ok(check);
    assert.equal(check.condition, btc.condition);
    const bars = [...(check.sample.previous_candles ?? []), ...check.sample.candles];
    assert.deepEqual(bars.map(({ close, close_time_ms, close_time_utc }) => ({ close, close_time_ms, close_time_utc })),
      expected_closes.map(bar => ({ ...bar, close_time_utc: new Date(bar.close_time_ms).toISOString() })));

    // Simulate the model outcome from the same three closes it receives in the Watch request.
    const [oldest, previous, latest] = bars.map(bar => new Decimal(bar.close));
    assert.ok(oldest && previous && latest);
    const reversal = previous.cmp(oldest) * latest.cmp(previous) < 0;
    const analysis = `收盘方向反转，最新收盘 ${latest}。`;
    model.complete_for_tests(reversal ? analysis : { name: "record_input_processing", input: { kind: "done",
      basis: "收盘方向相同", outcome: { kind: "no_reply", reason: "no_action_required", explanation: "两段收盘方向一致" } } });
    const [event] = f.events_for_tests();
    assert.equal(f.events_for_tests().length, 1);
    assert.equal(JSON.parse(z.string().parse(event?.processing_json)).outcome.kind, expected);
    assert.equal(f.replies_for_tests().length, expected === "reply" ? 1 : 0);
    if (expected === "reply") assert.equal(f.deliver_for_tests("501"),
      `Core 已验收盘（UTC）${new Date(slot).toISOString()} · BTC 15m\n\n模型分析\n${analysis}`);
  });
});

test("a full Telegram Watch reply preserves the notification at the delivery limit", t => {
  const f = start_siblings_for_tests(t, Date.UTC(2027, 10, 1, 12));
  const welcome = f.claim_reply_for_tests();
  f.run(ops.record_outbox_outcome, { ...welcome, now: Date.now(), outcome: { kind: "sent", remote_id: "500" } });
  f.sample_for_tests(f.slot, "101");
  const analysis = "合成分析".repeat(1024);
  f.start_model_for_tests().complete_for_tests(analysis);
  const reply = f.claim_reply_for_tests();
  assert.equal(f.run(ops.is_outbox_claim_current, { ...reply, source, users: [user_id] }), true);
  assert.equal(JSON.parse(reply.content_json).text, analysis);
  f.run(ops.record_outbox_outcome, { ...reply, now: Date.now(), outcome: { kind: "sent", remote_id: "501" } });
  assert.equal(f.replies_for_tests()[0]?.status, "sent");
});

test("Session recalls delivered UTC closes after cancellation and database reopen", t => {
  const directory = mkdtempDisposableSync(join(tmpdir(), "hrafn-recall-"));
  const f = start_siblings_for_tests(t, Date.UTC(2028, 2, 1), join(directory.path, "session.db"));
  t.after(() => directory.remove());
  const { deliver_for_tests, session_ref, command_for_tests } = f;
  deliver_for_tests("500");
  const account_ref = randomUUID();
  f.db.prepare(`INSERT INTO accounts (id,exchange,network,external_account_id,credential_config_ref,capabilities_json,
    read_authorization_json,schema_version,created_at) VALUES (?,'backpack','replay','synthetic-recall','core:backpack:read',
    '{"read_only":true}','{"account_facts":true,"revision":1}',1,0)`).run(account_ref);
  const approval = command_for_tests({ kind: "account_bind", account_ref }).approve;
  const binding_ref = z.uuid().parse(command_for_tests(approval).binding_ref);
  f.db.prepare(`INSERT INTO context_records (id,kind,session_id,scope_json,source,revision,content_json,schema_version,created_at)
    VALUES (?,'observation',?,?,'synthetic',1,'{"observation":"Synthetic grant-bound observation"}',1,0)`)
    .run(randomUUID(), session_ref, JSON.stringify({ binding_ref, generation: 1, read_grant_revision: 1 }));
  f.cancel_for_tests(f.eth_ref);
  const fifteen = f.register_for_tests({ ...btc, trigger: { ...btc.trigger, interval: "15m" } });
  const four_hours = f.register_for_tests({ ...btc, trigger: { ...btc.trigger, interval: "4h" } });
  f.sample_for_tests(f.slot, "101", "4h");
  const original = f.start_model_for_tests();
  assert.match(original.step.model.request_json, /Synthetic grant-bound observation/);
  original.complete_for_tests("Synthetic historical model analysis, never replay this body");
  deliver_for_tests("501");

  const silence_at = f.slot + 15 * minute;
  t.mock.timers.setTime(silence_at + 11_000);
  f.sample_for_tests(silence_at, "101");
  f.start_model_for_tests().complete_for_tests({ name: "record_input_processing", input: { kind: "done", basis: "Synthetic sample",
    outcome: { kind: "no_reply", reason: "no_action_required", explanation: "Synthetic silence" } } });
  const failure_at = f.slot + hour;
  t.mock.timers.setTime(failure_at + 11_000);
  f.sample_for_tests(failure_at, "101");
  f.start_model_for_tests().complete_for_tests("Synthetic undelivered draft");
  const failed = f.claim_reply_for_tests();
  f.run(ops.record_outbox_outcome, { ...failed, now: Date.now(), outcome: { kind: "response_lost" } });
  assert.deepEqual(f.replies_for_tests().map(row => row.status), ["sent", "response_lost"]);
  for (const ref of [f.btc_ref, fifteen, four_hours]) f.cancel_for_tests(ref);
  f.reopen_for_tests();

  const ask_for_tests = (actor: string, topic_id = "10", scope_ref = f.scope_ref) =>
    f.ask_for_tests("刚才最后一根已发简报的收盘时间和价格？", actor, topic_id, scope_ref);
  const read_recall_for_tests = (step: ReturnType<typeof f.start_model_for_tests>["step"]) => {
    const snapshot = close_request.parse(JSON.parse(step.model.request_json)).messages[0].content;
    assert.doesNotMatch(snapshot, /Synthetic historical model analysis|Synthetic undelivered draft|Synthetic silence/);
    return JSON.parse(snapshot).context.delivered_watch_closes;
  };
  assert.equal(ask_for_tests(user_id, "11"), null);
  const other_topic = f.create_session_for_tests("11");
  assert.equal(ask_for_tests(user_id, "11", other_topic.scope_ref)?.kind, "accepted");
  const other_session = f.start_model_for_tests(other_topic.scope_ref);
  assert.equal(read_recall_for_tests(other_session.step), undefined);
  other_session.complete_for_tests("No verified brief here");

  const other_user = "12";
  assert.equal(ask_for_tests(other_user)?.kind, "accepted");
  const non_owner = f.start_model_for_tests(f.scope_ref, [user_id, other_user]);
  assert.equal(read_recall_for_tests(non_owner.step), undefined);
  non_owner.complete_for_tests("No verified brief available");

  const active = ask_for_tests(user_id);
  assert.equal(active?.kind, "accepted");
  const recall = f.start_model_for_tests();
  assert.equal(recall.step.input.active_input_ref, active?.kind === "accepted" && active.event_ref);
  const facts = read_recall_for_tests(recall.step);
  const close_time_utc = new Date(f.slot).toISOString();
  assert.deepEqual(facts, { partial: true, closes: ["15m", "1h"].map(interval => ({ instrument: "BTC", interval,
    close_time_utc, close: "102.0000000000000000001" })) });
  assert.match(close_request.parse(JSON.parse(recall.step.model.request_json)).system, /delivered_watch_closes/);
  const revoked = { ...recall.auth, core_instance: randomUUID(), telegram: { source, users: [other_user], chats: [chat_id] } };
  const { scope, run_ref, claim_generation } = recall.claim;
  assert.equal(f.run(ops.get_session_access, { ...revoked, work: { scope, run_ref, claim_generation } }).allowed, false);
  recall.complete_for_tests(`BTC 收盘 ${close_time_utc}，收盘价 102.0000000000000000001。`);
  const changed = f.run(ops.confirm_read_authorization, { account_ref, now: Date.now(),
    confirmation: { action: "revoke", confirmed: true, expected_revision: 1 } });
  assert.ok("account_facts" in changed && !changed.account_facts);
  assert.equal(ask_for_tests(user_id)?.kind, "accepted");
  const downgraded = f.start_model_for_tests();
  assert.equal(read_recall_for_tests(downgraded.step), undefined);
  const snapshot = close_request.parse(JSON.parse(downgraded.step.model.request_json)).messages[0].content;
  assert.doesNotMatch(snapshot, /Synthetic grant-bound observation|102.0000000000000000001/);
  downgraded.complete_for_tests("无法核对已发送简报的收盘。");

  // Simulate persisted request damage after a valid send. The damaged snapshots hide the revoked dependency.
  f.db.exec("DROP TRIGGER model_calls_identity_immutable; DROP TRIGGER model_calls_success_immutable");
  const replace_context = f.db.prepare("UPDATE model_calls SET request_json=? WHERE id=?");
  const request = close_request.parse(JSON.parse(original.step.model.request_json));
  const input = JSON.parse(request.messages[0].content);
  for (const context of [{}, { ...input.context, records: [{}] }]) {
    request.messages[0].content = JSON.stringify({ ...input, context });
    assert.equal(replace_context.run(JSON.stringify(request), original.step.model_call_ref).changes, 1);
    assert.equal(ask_for_tests(user_id)?.kind, "accepted");
    const damaged = f.start_model_for_tests();
    assert.equal(read_recall_for_tests(damaged.step), undefined);
    damaged.complete_for_tests("无法核对损坏的记录。");
  }
  assert.equal(replace_context.run(original.step.model.request_json, original.step.model_call_ref).changes, 1);
  const regranted = f.run(ops.confirm_read_authorization, { account_ref, now: Date.now(),
    configured: { account_ref, exchange: "backpack", network: "replay", external_account_id: "synthetic-recall" },
    confirmation: { action: "grant", confirmed: true, expected_revision: 2 } });
  assert.ok("account_facts" in regranted && regranted.account_facts);
  assert.equal(ask_for_tests(user_id)?.kind, "accepted");
  const new_grant = f.start_model_for_tests();
  assert.equal(read_recall_for_tests(new_grant.step), undefined);
  new_grant.complete_for_tests("仍无法核对。");
  assert.equal(f.db.prepare("SELECT count(*) n FROM watches WHERE status IN ('active','pending')").get()?.n, 0);
  assert.equal(f.db.prepare("SELECT count(*) n FROM order_attempts").get()?.n, 0);
});

function get_recall_for_tests(request_json: string) {
  return JSON.parse(close_request.parse(JSON.parse(request_json)).messages[0].content).context.delivered_watch_closes;
}

function expected_recall_for_tests(slot: number) {
  return { partial: false, closes: [{ instrument: "BTC", interval: "1h", close_time_utc: new Date(slot).toISOString(),
    close: "102.0000000000000000001" }] };
}

function bind_recall_account_for_tests(f: ReturnType<typeof start_siblings_for_tests>) {
  const account_ref = randomUUID();
  f.db.prepare(`INSERT INTO accounts (id,exchange,network,external_account_id,credential_config_ref,capabilities_json,
    read_authorization_json,schema_version,created_at) VALUES (?,'backpack','replay',?,'core:backpack:read',
    '{"read_only":true}','{"account_facts":true,"revision":1}',1,0)`).run(account_ref, `synthetic-recall-${account_ref}`);
  const binding_ref = z.uuid().parse(f.command_for_tests(f.command_for_tests({ kind: "account_bind", account_ref }).approve).binding_ref);
  const revoke = () => {
    const changed = f.run(ops.confirm_read_authorization, { account_ref, now: Date.now(),
      confirmation: { action: "revoke", confirmed: true, expected_revision: 1 } });
    assert.ok("account_facts" in changed && !changed.account_facts);
  };
  return { account_ref, scope: { binding_ref, generation: 1, read_grant_revision: 1 }, revoke };
}

function record_recall_observation_for_tests(f: ReturnType<typeof start_siblings_for_tests>, content: string, scope = {}) {
  const record_ref = randomUUID();
  f.db.prepare(`INSERT INTO context_records (id,kind,session_id,scope_json,source,revision,content_json,schema_version,created_at)
    VALUES (?,'observation',?,?,'synthetic',1,?,1,?)`)
    .run(record_ref, f.session_ref, JSON.stringify(scope), JSON.stringify({ observation: content }), Date.now());
  return { record_ref, revision: 1 };
}

const reminder_target_for_tests = { channel: "telegram" as const, chat_id, topic: { kind: "topic" as const, topic_id: "10" } };

function reply_to_reminder_for_tests(f: ReturnType<typeof start_siblings_for_tests>, update = "603", actor = user_id,
  topic_id = "10", message_id: string | null = "601") {
  return f.run(ops.record_telegram_topic_text, { source, user_id: actor, source_event_id: update, received_at: Date.now(),
    ...(message_id !== null && { message_id }), target: { ...reminder_target_for_tests, topic: { kind: "topic", topic_id } },
    text: "这条提醒里的收盘是多少？",
    reply: { kind: "bot_message", bot_source: source, message_id: "501" } });
}

for (const revoke_at of ["before ingress", "before preparation", "after preparation", "after enqueue"]) {
  test(`a native Topic Watch reply cannot disclose its original account observation revoked ${revoke_at}`, t => {
    const f = start_siblings_for_tests(t);
    f.deliver_for_tests("500");
    const grant = bind_recall_account_for_tests(f);
    const sensitive = "Synthetic protected account observation";
    record_recall_observation_for_tests(f, sensitive, grant.scope);
    f.sample_for_tests(f.slot, "101");
    const original = f.start_model_for_tests();
    assert.match(original.step.model.request_json, new RegExp(sensitive));
    original.complete_for_tests(sensitive);
    const delivered = f.deliver_for_tests("501");
    const [parent] = f.events_for_tests();
    assert.ok(parent);
    assert.equal(is_session_reply_current(f.db, parent.id), true);
    for (let i = 0; i < 5; i++) record_recall_observation_for_tests(f, `Unscoped observation ${i}`);
    t.mock.timers.tick(hour);
    f.sample_for_tests(f.slot + hour, "101", undefined, "103");
    const newer = f.start_model_for_tests();
    const newer_input_ref = newer.step.input.active_input_ref;
    assert.ok(newer_input_ref);
    assert.doesNotMatch(newer.step.model.request_json, new RegExp(sensitive));
    newer.complete_for_tests("Synthetic newer brief");
    f.deliver_for_tests("502");
    const revoke = () => {
      grant.revoke();
      assert.equal(is_session_reply_current(f.db, parent.id), false);
      assert.equal(is_session_reply_current(f.db, newer_input_ref), true);
    };
    if (revoke_at === "before ingress") revoke();
    const admitted = reply_to_reminder_for_tests(f);
    if (revoke_at === "before ingress") {
      t.diagnostic(`Revoked original readable=false, admitted=${admitted}`);
      assert.equal(admitted, null);
      assert.equal(f.db.prepare("SELECT id FROM inbox_events WHERE source=? AND source_event_id='603'").get(source), undefined);
      return;
    }
    assert.equal(admitted, true);
    if (revoke_at === "before preparation") revoke();
    const follow = f.start_model_for_tests();
    const snapshot = get_model_snapshot_for_tests(follow.step.model.request_json);
    const { reminder, ...input } = snapshot.inputs[0];
    const exposed_elsewhere = JSON.stringify({ ...snapshot, inputs: [input] }).includes(sensitive);
    assert.equal(exposed_elsewhere, false, "the old quote must be the sole possible source of the protected observation");
    if (revoke_at === "before preparation") {
      t.diagnostic(`Revoked original copied into prepared request=${!!reminder?.text.includes(sensitive)}`);
      assert.equal(reminder, undefined);
      return;
    }
    assert.equal(reminder.text, delivered);
    assert.equal(follow.access_for_tests().allowed, true);
    if (revoke_at === "after preparation") {
      revoke();
      const allowed = follow.access_for_tests().allowed;
      t.diagnostic(`Prepared request after original grant revoked allowed=${allowed}`);
      assert.equal(allowed, false);
      return;
    }
    follow.complete_for_tests(`Synthetic answer derived from ${sensitive}`);
    const queued = { ...f.claim_reply_for_tests(), source, users: [user_id] };
    assert.match(queued.content_json, new RegExp(sensitive));
    assert.equal(f.run(ops.is_outbox_claim_current, queued), true);
    revoke();
    const can_send = f.run(ops.is_outbox_claim_current, queued);
    t.diagnostic(`Queued reply after original grant revoked can_send=${can_send}`);
    assert.equal(can_send, false);
  });
}

for (const [cancelled, message_id, behavior] of [
  ["BTC", "601", "still quotes the delivered mixed batch after cancelling BTC"],
  ["ETH", "601", "still quotes the delivered mixed batch after cancelling ETH"],
  [null, "601", "does not use a newer brief's close"],
  [null, null, "still answers the original brief when the new input has no native ID"],
] as const) {
  test(`a native Topic Watch reply ${behavior}`, t => {
    const f = start_siblings_for_tests(t);
    f.deliver_for_tests("500");
    f.sample_for_tests(f.slot, "101");
    f.start_model_for_tests().complete_for_tests("Synthetic older mixed brief");
    const [parent] = f.events_for_tests();
    const [message] = f.replies_for_tests();
    assert.ok(parent && message);
    const checks = sample_payload.parse(JSON.parse(parent.payload_json)).checks;
    assert.deepEqual(new Map(checks.map(({ watch_ref, disposition }) => [watch_ref, disposition])),
      new Map([[f.btc_ref, "triggered"], [f.eth_ref, "baseline"]]));
    const claim = f.claim_reply_for_tests();
    assert.equal(f.run(ops.is_outbox_claim_current, { ...claim, source, users: [user_id] }), true);
    const sent_text = "Synthetic actual delivered body, close 102.0000000000000000001";
    f.run(ops.record_outbox_outcome, { ...claim, now: Date.now(), outcome: { kind: "sent", remote_id: "501", replacement_text: sent_text } });
    t.mock.timers.tick(hour);
    f.sample_for_tests(f.slot + hour, "101", undefined, "103");
    f.start_model_for_tests().complete_for_tests("Synthetic newer brief with close 103");
    f.deliver_for_tests("502");
    const cancelled_ref = cancelled === "BTC" ? f.btc_ref : cancelled === "ETH" ? f.eth_ref : undefined;
    if (cancelled_ref) f.cancel_for_tests(cancelled_ref);
    assert.equal(is_session_reply_current(f.db, parent.id), true);
    assert.equal(reply_to_reminder_for_tests(f, "601", user_id, "11"), null);
    const admitted = reply_to_reminder_for_tests(f, "603", user_id, "10", message_id);
    t.diagnostic(`Cancelled ${cancelled}, original readable=true, admitted=${admitted}`);
    assert.equal(admitted, true);
    assert.equal(reply_to_reminder_for_tests(f, "603", user_id, "10", message_id), null);
    const follow = f.start_model_for_tests();
    const { inputs, context } = get_model_snapshot_for_tests(follow.step.model.request_json);
    assert.deepEqual(inputs[0].reminder, { input_ref: parent.id, message_ref: message.id, text: sent_text, applicable: cancelled_ref ? 0 : 1 });
    assert.equal(context.delivered_watch_closes, undefined, "the newer brief must not supply the close for this quoted reminder");
    assert.doesNotMatch(follow.step.model.request_json, /Synthetic older mixed brief|Synthetic newer brief/);
    follow.complete_for_tests("Synthetic answer about the older brief");
    const reply = { ...f.claim_reply_for_tests(), source, users: [user_id] };
    assert.deepEqual(JSON.parse(reply.target_snapshot_json), reminder_target_for_tests);
    assert.equal(reply.reply_to_message_id, message_id === null ? undefined : Number(message_id));
    assert.equal(f.run(ops.is_outbox_claim_current, reply), true);
    t.diagnostic(JSON.stringify({ source, input_ref: follow.step.input.active_input_ref, native_message_id: message_id,
      reminder_message_id: 501, claim_reply_to_message_id: reply.reply_to_message_id ?? null }));
    f.run(ops.record_outbox_outcome, { ...reply, now: Date.now(), outcome: { kind: "sent", remote_id: "503" } });
    assert.equal(reply_to_reminder_for_tests(f, "603", user_id, "10", message_id), null);
    assert.equal(f.db.prepare("SELECT count(*) n FROM inbox_events WHERE source=? AND source_event_id='603'").get(source)?.n, 1);
    assert.equal(f.db.prepare("SELECT count(*) n FROM outbox_messages WHERE dedupe_key=?")
      .get(`telegram:reply:${follow.step.input.active_input_ref}`)?.n, 1);
    if (cancelled_ref) assert.equal(f.db.prepare("SELECT status FROM watches WHERE id=?").get(cancelled_ref)?.status, "cancelled");
  });
}

test("a native Topic Watch reply requires the original Topic owner", t => {
  const f = start_siblings_for_tests(t);
  f.deliver_for_tests("500");
  f.sample_for_tests(f.slot, "101");
  f.start_model_for_tests().complete_for_tests("Synthetic original owner's brief");
  f.deliver_for_tests("501");
  const other_user = "12";
  f.db.prepare(`INSERT INTO telegram_config_changes (version,expected_version,request_id,fingerprint,operation_json,
    settings_json,changed_at,apply_state) VALUES (1,0,?,?,'{"action":"import"}',?,?,'applied')`)
    .run(randomUUID(), "0".repeat(64), JSON.stringify({ enabled: true, bot_id: "7", credential_ref: randomUUID(),
      api_base: "https://api.telegram.org", users: [user_id, other_user], chats: [chat_id] }), Date.now());
  assert.equal(reply_to_reminder_for_tests(f, "602", other_user), null);
  assert.equal(f.db.prepare("SELECT id FROM inbox_events WHERE source=? AND source_event_id='602'").get(source), undefined);
  assert.equal(reply_to_reminder_for_tests(f), true);
});

for (const revision_first of [true, false]) {
  test(`a delivered Watch brief recalls a partial context record with ${revision_first ? "revision" : "record_ref"} first`, t => {
    const f = start_siblings_for_tests(t);
    f.deliver_for_tests("500");
    f.cancel_for_tests(f.eth_ref);
    const grant = bind_recall_account_for_tests(f);
    const record = record_recall_observation_for_tests(f, "synthetic long observation ".repeat(200), grant.scope);
    for (let i = 0; i < 5; i++) record_recall_observation_for_tests(f, `synthetic unscoped observation ${i}`);
    f.sample_for_tests(f.slot, "101");
    const first = f.start_model_for_tests();
    assert.ok(!first.step.model.request_json.includes(record.record_ref));
    const source = revision_first ? { revision: record.revision, record_ref: record.record_ref } : record;
    const { outcome } = first.commit_for_tests({ name: "build_session_context", input: { source } });
    assert.ok(outcome.kind === "accepted" && "context_json" in outcome.value);
    const result = JSON.parse(outcome.value.context_json);
    assert.equal(result.record_ref, record.record_ref);
    assert.equal(JSON.parse(result.content_json).partial, 1);
    f.start_model_for_tests(f.scope_ref, [user_id], first.claim).complete_for_tests("Synthetic observation analysis");
    assert.match(f.deliver_for_tests("501"), /Core 已验收盘（UTC）.*BTC 1h/);
    assert.equal(f.ask_for_tests("刚才收盘多少？")?.kind, "accepted");
    const current = f.start_model_for_tests();
    assert.deepEqual(get_recall_for_tests(current.step.model.request_json), expected_recall_for_tests(f.slot));
    grant.revoke();
    assert.equal(current.access_for_tests().allowed, false);
  });
}

for (const invalidation of ["revoked grant", "superseded observation"]) {
  test(`Watch recall accepts Core's omitted tool batch after a ${invalidation}`, t => {
    const f = start_siblings_for_tests(t);
    f.deliver_for_tests("500");
    f.cancel_for_tests(f.eth_ref);
    const grant = bind_recall_account_for_tests(f);
    const sensitive = "Synthetic observation from the abandoned request";
    const record = record_recall_observation_for_tests(f, sensitive, grant.scope);
    if (invalidation === "superseded observation") {
      for (let i = 0; i < 5; i++) record_recall_observation_for_tests(f, `Unscoped observation ${i}`);
    }
    f.sample_for_tests(f.slot, "101");
    const first = f.start_model_for_tests();
    const abandoned = "Synthetic abandoned assistant text";
    if (invalidation === "revoked grant") {
      assert.match(first.step.model.request_json, new RegExp(sensitive));
      const [read] = first.commit_batch_for_tests([{ name: "get_proposal_view", input: { view_ref: randomUUID() } }], ["rejected"], abandoned);
      assert.deepEqual(read?.outcome, { kind: "rejected", reason: "invalid_reference" });
      grant.revoke();
    } else {
      assert.doesNotMatch(first.step.model.request_json, new RegExp(sensitive));
      const [read] = first.commit_batch_for_tests([{ name: "build_session_context", input: { source: record } }], ["accepted"], abandoned);
      assert.ok(read?.outcome.kind === "accepted" && "context_json" in read.outcome.value);
      assert.match(read.outcome.value.context_json, new RegExp(sensitive));
      f.db.prepare(`INSERT INTO context_records (id,kind,session_id,scope_json,source,revision,content_json,schema_version,created_at,supersedes_id)
        SELECT ?,kind,session_id,scope_json,source,revision+1,'{"observation":"Synthetic replacement"}',1,?,id FROM context_records WHERE id=?`)
        .run(randomUUID(), Date.now(), record.record_ref);
    }
    const resume = () => f.start_model_for_tests(f.scope_ref, [user_id], first.claim);
    const fresh = resume();
    assert.equal(JSON.parse(fresh.step.model.request_json).messages.length, 1);
    assert.doesNotMatch(fresh.step.model.request_json, new RegExp(`${sensitive}|${abandoned}`));
    fresh.commit_for_tests({ name: "build_session_context", input: {} });
    const last = resume();
    assert.equal(JSON.parse(last.step.model.request_json).messages.length, 3);
    last.complete_for_tests("Synthetic regenerated analysis");
    // This batch is absent from the replay, even though it belongs to the same Watch input.
    f.db.exec("DROP TRIGGER checkpoints_no_delete");
    assert.equal(f.db.prepare("DELETE FROM checkpoints WHERE step_id=? AND state_json->>'$.kind'='model_result'")
      .run(first.step.step_ref).changes, 1);
    assert.match(f.deliver_for_tests("501"), /Core 已验收盘（UTC）.*BTC 1h/);
    assert.equal(f.ask_for_tests("刚才收盘多少？")?.kind, "accepted");
    const recall = f.start_model_for_tests().step.model.request_json;
    assert.deepEqual(get_recall_for_tests(recall), expected_recall_for_tests(f.slot));
    assert.doesNotMatch(recall, new RegExp(`${sensitive}|${abandoned}|Synthetic regenerated analysis`));
  });
}

function start_watch_with_replayed_order_for_tests(t: TestContext) {
  const f = start_siblings_for_tests(t);
  f.deliver_for_tests("500");
  f.cancel_for_tests(f.eth_ref);
  const grant = bind_recall_account_for_tests(f);
  const add_order = ({ account_ref, scope }: ReturnType<typeof bind_recall_account_for_tests>) => {
    const order_ref = randomUUID();
    const observation_ref = randomUUID();
    f.db.prepare(`INSERT INTO context_records (id,kind,session_id,account_id,scope_json,source,revision,content_json,
      schema_version,observed_at,created_at) VALUES (?,'observation',?,?,?,'synthetic',1,'{}',1,?,?)`)
      .run(observation_ref, f.session_ref, account_ref, JSON.stringify(scope), Date.now(), Date.now());
    f.db.prepare(`INSERT INTO orders (id,revision,account_id,exchange_namespace,exchange_order_id,origin_session_id,
      attribution_source,status,quantity,filled_quantity,last_observation_id,schema_version,recorded_at)
      VALUES (?,1,?,'test',?,?,'user','filled','1','1',?,1,?)`)
      .run(order_ref, account_ref, order_ref, f.session_ref, observation_ref, Date.now());
    return order_ref;
  };
  const order_ref = add_order(grant);
  const { binding_ref, generation } = grant.scope;
  const unbind = f.command_for_tests({ kind: "account_unbind", binding_ref });
  assert.equal(f.command_for_tests(unbind.approve).state, "closing");
  assert.ok(f.run(ops.release_binding, { binding: { binding_ref, generation, session_ref: f.session_ref, account_ref: grant.account_ref },
    exited: 0, instance: randomUUID(), now: Date.now() }));
  const replacement = bind_recall_account_for_tests(f);
  f.sample_for_tests(f.slot, "101");
  const first = f.start_model_for_tests();
  assert.match(first.step.model.request_json, new RegExp(order_ref));
  const text = "Synthetic assistant text derived from the earlier account order";
  // A real invalid-reference receipt carries none of the account fact it was generated alongside.
  first.commit_batch_for_tests([{ name: "get_proposal_view", input: { view_ref: randomUUID() } }], ["rejected"], text);
  for (let i = 0; i < 8; i++) add_order(replacement);
  const last = f.start_model_for_tests(f.scope_ref, [user_id], first.claim);
  assert.match(last.step.model.request_json, new RegExp(text));
  assert.doesNotMatch(last.step.model.request_json, new RegExp(order_ref));
  const orders = JSON.parse(JSON.parse(last.step.model.request_json).messages[0].content).context.orders;
  assert.deepEqual(orders.map((order: { account_ref: string }) => order.account_ref), Array(8).fill(replacement.account_ref));
  return { f, grant, first, last, text };
}

test("Watch recall rechecks the source of replayed assistant text after an account order rolls out", t => {
  const { f, grant, first, last, text } = start_watch_with_replayed_order_for_tests(t);
  last.complete_for_tests("Synthetic delivered analysis");
  assert.match(f.deliver_for_tests("502"), /Core 已验收盘（UTC）.*BTC 1h/);
  assert.equal(f.ask_for_tests("刚才收盘多少？")?.kind, "accepted");
  const readable = f.start_model_for_tests();
  assert.deepEqual(get_recall_for_tests(readable.step.model.request_json), expected_recall_for_tests(f.slot));
  readable.complete_for_tests("已核对收盘。");

  // Damage only the source response. The delivered request and its digest still match.
  const original = z.string().parse(f.db.prepare("SELECT response_json FROM model_calls WHERE id=?").get(first.step.model_call_ref)?.response_json);
  f.db.exec("DROP TRIGGER model_calls_success_immutable");
  const replace = f.db.prepare("UPDATE model_calls SET response_json=? WHERE id=?");
  assert.equal(replace.run(original.replace(text, "Synthetic damaged source text"), first.step.model_call_ref).changes, 1);
  assert.equal(f.ask_for_tests("刚才收盘多少？")?.kind, "accepted");
  const damaged = f.start_model_for_tests();
  assert.equal(get_recall_for_tests(damaged.step.model.request_json), undefined);
  damaged.complete_for_tests("无法核对收盘。");
  assert.equal(replace.run(original, first.step.model_call_ref).changes, 1);

  grant.revoke();
  assert.equal(f.ask_for_tests("刚才收盘多少？")?.kind, "accepted");
  const revoked = f.start_model_for_tests().step.model.request_json;
  assert.equal(get_recall_for_tests(revoked), undefined);
  assert.doesNotMatch(revoked, new RegExp(`${text}|Synthetic delivered analysis`));
});

test("revoking a checkpointed Watch replay source withholds dependent Memory and its queued reply", t => {
  const { f, first, last, text } = start_watch_with_replayed_order_for_tests(t);
  last.complete_for_tests("Synthetic delivered analysis");
  assert.match(f.deliver_for_tests("502"), /Core 已验收盘（UTC）.*BTC 1h/);
  const source_record = record_recall_observation_for_tests(f, "Synthetic source for the recall Memory");
  const accepted = f.ask_for_tests("请记住刚才的已送达收盘。");
  assert.ok(accepted?.kind === "accepted");
  const turn = f.start_model_for_tests();
  assert.deepEqual(get_recall_for_tests(turn.step.model.request_json), expected_recall_for_tests(f.slot));
  const memory = turn.commit_for_tests({ name: "record_memory", input: { target: { kind: "create" },
    sources: [source_record], content: "Synthetic Memory of the verified close" } });
  assert.ok(memory.outcome.kind === "accepted" && "record_ref" in memory.outcome.value);
  const saved = memory.outcome.value;
  const continuation = f.start_model_for_tests(f.scope_ref, [user_id], turn.claim);
  assert.match(continuation.step.model.request_json, /Synthetic Memory of the verified close/);
  continuation.complete_for_tests("已保存已送达收盘的记忆。");
  const queued = { ...f.claim_reply_for_tests(), source, users: [user_id] };
  assert.equal(f.run(ops.is_outbox_claim_current, queued), true);

  // Reproduce the persisted marker left by a denied batch. The terminal checkpoint remains intact.
  assert.equal(f.db.prepare("UPDATE agent_runs SET error_json=? WHERE id=?").run(
    JSON.stringify({ kind: "access_denied", model_call_ref: first.step.model_call_ref }), first.claim.run_ref).changes, 1);
  assert.equal(f.run(ops.is_outbox_claim_current, queued), false);
  assert.equal(get_readable_record(f.db, f.session_ref, saved, accepted.event_ref), undefined);
  assert.deepEqual(get_input_memory_failure(f.db, accepted.event_ref), { saved: 0, failed: 0, unavailable: 1 });
  assert.equal(f.ask_for_tests("再问一次已送达收盘。")?.kind, "accepted");
  const queries = count_recall_queries_for_tests(t, f.db);
  const fresh = f.start_model_for_tests();
  assert.equal(get_recall_for_tests(fresh.step.model.request_json), undefined);
  assert.deepEqual(queries, { delivery: 2, tools: 1, receipt: 0 });
  assert.doesNotMatch(fresh.step.model.request_json,
    new RegExp(`${text}|Synthetic Memory of the verified close|已保存已送达收盘的记忆`));
  fresh.complete_for_tests("无法核对已送达收盘。");
});

test("Core rejects an in-flight Watch reply when a replay source loses its grant", t => {
  const { f, grant, last, text } = start_watch_with_replayed_order_for_tests(t);
  assert.equal(last.access_for_tests().allowed, true);
  grant.revoke();
  assert.equal(last.access_for_tests().allowed, false);
  const rejected_text = "Synthetic stale Watch draft";
  const [rejected] = last.commit_batch_for_tests(rejected_text, ["rejected"]);
  assert.deepEqual(rejected?.outcome, { kind: "rejected", reason: "item_not_applicable" });
  assert.deepEqual(f.replies_for_tests(), []);
  const fresh = f.start_model_for_tests(f.scope_ref, [user_id], last.claim);
  assert.equal(JSON.parse(fresh.step.model.request_json).messages.length, 1);
  assert.doesNotMatch(fresh.step.model.request_json, new RegExp(`${text}|${rejected_text}`));
  fresh.complete_for_tests("Synthetic regenerated Watch analysis");
  assert.match(f.deliver_for_tests("501"), /Core 已验收盘（UTC）.*BTC 1h/);
  assert.equal(f.ask_for_tests("刚才收盘多少？")?.kind, "accepted");
  const recall = f.start_model_for_tests().step.model.request_json;
  assert.deepEqual(get_recall_for_tests(recall), expected_recall_for_tests(f.slot));
  assert.doesNotMatch(recall, new RegExp(`${text}|${rejected_text}`));
});

test("Core withholds a queued Watch reply when a replay source loses its grant", t => {
  const { f, grant, last } = start_watch_with_replayed_order_for_tests(t);
  last.complete_for_tests("Synthetic queued Watch analysis");
  const claim = { ...f.claim_reply_for_tests(), source, users: [user_id] };
  assert.equal(f.run(ops.is_outbox_claim_current, claim), true);
  grant.revoke();
  assert.equal(f.run(ops.is_outbox_claim_current, claim), false);
});

test("Watch recall requires replayed tool calls and results in their persisted batches and order", t => {
  const f = start_siblings_for_tests(t);
  f.deliver_for_tests("500");
  f.cancel_for_tests(f.eth_ref);
  const grant = bind_recall_account_for_tests(f);
  const source = record_recall_observation_for_tests(f, "Synthetic authorization only used by the source read", grant.scope);
  for (let i = 0; i < 5; i++) record_recall_observation_for_tests(f, `synthetic unscoped observation ${i}`);
  f.sample_for_tests(f.slot, "101");
  const first = f.start_model_for_tests();
  const finish = { name: "record_input_processing", input: { kind: "done", basis: "Synthetic analysis",
    outcome: { kind: "reply", reply: { content: "Synthetic Watch analysis" } } } };
  first.commit_batch_for_tests([
    { name: "build_session_context", input: {} },
    { name: "get_proposal_view", input: { view_ref: randomUUID() } },
    finish,
  ], ["accepted", "rejected", "rejected"]);
  const second = f.start_model_for_tests(f.scope_ref, [user_id], first.claim);
  second.commit_for_tests({ name: "build_session_context", input: { source } });
  const original = f.start_model_for_tests(f.scope_ref, [user_id], first.claim);
  const block = z.looseObject({ type: z.string(), tool_use_id: z.string().optional(), is_error: z.boolean().optional() });
  const continuation = z.object({ role: z.enum(["assistant", "user"]), content: z.array(block) });
  const request = z.looseObject({ messages: z.tuple([z.object({ role: z.literal("user"), content: z.string() }),
    continuation, continuation, continuation, continuation]) }).parse(JSON.parse(original.step.model.request_json));
  const [initial, first_call, first_result, source_call, source_result] = request.messages;
  assert.ok(!initial.content.includes(source.record_ref));
  assert.ok(!JSON.stringify(first_result).includes(source.record_ref));
  assert.match(JSON.stringify(source_result), new RegExp(source.record_ref));
  const [success, failure, failed_finish] = first_result.content;
  const [protected_result] = source_result.content;
  assert.ok(success && failure?.is_error && failed_finish?.is_error && protected_result && !protected_result.is_error);
  original.commit_batch_for_tests([{ name: "build_session_context", input: {} }, finish], ["accepted", "accepted"]);
  assert.equal(f.run(ops.finalize_run_if_idle, original.claim), "succeeded");
  assert.match(f.deliver_for_tests("501"), /Core 已验收盘（UTC）.*BTC 1h/);

  function recall_for_tests() {
    assert.equal(f.ask_for_tests("刚才收盘多少？")?.kind, "accepted");
    const current = f.start_model_for_tests();
    const recall = get_recall_for_tests(current.step.model.request_json);
    current.complete_for_tests("已检查简报。");
    return recall;
  }
  assert.deepEqual(recall_for_tests(), expected_recall_for_tests(f.slot));

  f.db.exec("DROP TRIGGER model_calls_identity_immutable; DROP TRIGGER model_calls_success_immutable");
  const replace = f.db.prepare("UPDATE model_calls SET request_json=? WHERE id=?");
  const prefix = [initial, first_call, first_result, source_call];
  const damage = [
    { label: "empty result arrays", messages: [initial, first_call, { ...first_result, content: [] }, source_call, { ...source_result, content: [] }] },
    { label: "omitted last result", messages: prefix },
    { label: "omitted last pair", messages: prefix.slice(0, -1) },
    { label: "success changed to failure", messages: [...prefix, { ...source_result, content: [{ ...protected_result, is_error: true }] }] },
    { label: "wrong result id", messages: [...prefix, { ...source_result, content: [{ ...protected_result, tool_use_id: "other" }] }] },
    { label: "duplicate result", messages: [...prefix, { ...source_result, content: [protected_result, protected_result] }] },
    { label: "swapped results", messages: [initial, first_call, { ...first_result, content: [failure, success, failed_finish] },
      source_call, source_result] },
    { label: "wrong failure content", messages: [initial, first_call, { ...first_result, content: [success,
      { ...failure, content: '{"kind":"rejected","reason":"item_not_applicable"}' }, failed_finish] }, source_call, source_result] },
    { label: "failure changed to success", messages: [initial, first_call, { ...first_result, content: [success,
      { ...failure, is_error: false }, failed_finish] }, source_call, source_result] },
  ];
  for (const revoked of [false, true]) {
    if (revoked) grant.revoke();
    for (const { label, messages } of damage) {
      assert.equal(replace.run(JSON.stringify({ ...request, messages }), original.step.model_call_ref).changes, 1);
      assert.equal(recall_for_tests(), undefined, `${label}, revoked=${revoked}`);
    }
    replace.run(original.step.model.request_json, original.step.model_call_ref);
    assert.deepEqual(recall_for_tests(), revoked ? undefined : expected_recall_for_tests(f.slot));
  }
});

test("Watch replay binds non-tool feedback to the original Run, input and exact message pair", t => {
  const f = start_siblings_for_tests(t);
  f.deliver_for_tests("500");
  f.cancel_for_tests(f.eth_ref);
  f.sample_for_tests(f.slot, "101");
  const { claim, step } = f.start_model_for_tests();
  const resume = () => f.start_model_for_tests(f.scope_ref, [user_id], claim);
  const content = [{ type: "text", text: "Partial observation" }];
  const messages = [{ role: "assistant", content }, { role: "user", content: "Continue" }];
  const response_json = JSON.stringify({ id: randomUUID(), type: "message", role: "assistant", model,
    stop_reason: "max_tokens", usage: { input_tokens: 10, output_tokens: 10 }, content });
  assert.equal(f.run(ops.record_model_feedback, { claim, model_call_ref: step.model_call_ref,
    output: { kind: "text", request_json: JSON.stringify({ messages }), response_json } }), true);
  resume().commit_for_tests({ name: "build_session_context", input: {} });
  const last = resume();
  const request = JSON.parse(last.step.model.request_json);
  assert.equal(request.messages.length, 5);
  assert.deepEqual(request.messages[1].content, content);
  last.complete_for_tests("Completed observation");
  const outbox = { ...f.claim_reply_for_tests(), source, users: [user_id] };
  const is_current = () => f.run(ops.is_outbox_claim_current, outbox);
  assert.equal(is_current(), true);
  f.db.exec("DROP TRIGGER checkpoints_no_update; DROP TRIGGER model_calls_identity_immutable; DROP TRIGGER model_calls_success_immutable");
  const [initial, assistant, user, use, result] = request.messages;
  for (const altered of [
    [initial, { ...assistant, content: [{ type: "text", text: "Changed" }] }, user, use, result],
    [initial, assistant, { ...user, content: user.content + " " }, use, result],
    [initial, assistant, user, assistant, user, use, result],
    [initial, use, result, assistant, user],
    [...request.messages, { role: "user", content: "Unbound reminder" }],
  ]) {
    const json = JSON.stringify({ ...request, messages: altered });
    f.db.prepare("UPDATE model_calls SET request_json=? WHERE id=?").run(json, last.step.model_call_ref);
    f.db.prepare(`UPDATE checkpoints SET state_json=json_set(state_json,'$.request_digest',?)
      WHERE step_id=? AND state_json->>'$.kind'='watch_request'`).run(createHash("sha256").update(json).digest("hex"), last.step.step_ref);
    assert.equal(is_current(), false);
  }
  f.db.prepare("UPDATE model_calls SET request_json=? WHERE id=?").run(last.step.model.request_json, last.step.model_call_ref);
  f.db.prepare(`UPDATE checkpoints SET state_json=json_set(state_json,'$.request_digest',?)
    WHERE step_id=? AND state_json->>'$.kind'='watch_request'`).run(createHash("sha256").update(last.step.model.request_json).digest("hex"), last.step.step_ref);
  assert.equal(is_current(), true);
  f.db.prepare(`UPDATE checkpoints SET state_json=json_set(state_json,'$.input_ref',?)
    WHERE step_id=? AND state_json->>'$.kind'='model_feedback'`).run(randomUUID(), step.step_ref);
  assert.equal(is_current(), false);
});

for (const version of [1, 2]) {
  test(`Watch v${version} replay requires the original ordered checkpoints and receipts`, t => {
    const f = start_siblings_for_tests(t);
    f.deliver_for_tests("500");
    f.cancel_for_tests(f.eth_ref);
    const exact = "102.0000000000000000001";
    const { record_ref, revision } = record_recall_observation_for_tests(f, exact);
    f.sample_for_tests(f.slot, "101");
    const first = f.start_model_for_tests();
    const resume = () => f.start_model_for_tests(f.scope_ref, [user_id], first.claim);
    const source_arg = { revision, record_ref };
    first.commit_batch_for_tests([
      { name: "build_session_context", input: { source: source_arg } },
      { name: "get_proposal_view", input: { view_ref: randomUUID() } },
    ], ["accepted", "rejected"]);
    t.mock.timers.tick(1);
    const second = resume();
    second.commit_for_tests({ name: "build_session_context", input: {} });
    t.mock.timers.tick(1);
    const last = resume();
    const { messages } = JSON.parse(last.step.model.request_json);
    assert.equal(messages.length, 5);
    assert.deepEqual(Object.keys(messages[1].content[0].input.source), Object.keys(source_arg));
    assert.ok(messages[2].content[0].content.includes(exact));
    assert.equal(messages[2].content[1].is_error, true);
    assert.equal(messages[4].content[0].is_error, undefined);
    last.complete_for_tests("Synthetic delivered Watch brief");
    const outbox = { ...f.claim_reply_for_tests(), source, users: [user_id] };
    const is_current = () => f.run(ops.is_outbox_claim_current, outbox);

    f.db.exec("DROP TRIGGER checkpoints_no_update; DROP TRIGGER checkpoints_no_delete");
    if (version === 1) {
      f.db.exec("DROP TRIGGER model_calls_identity_immutable; DROP TRIGGER model_calls_success_immutable");
      assert.equal(f.db.prepare("DELETE FROM checkpoints WHERE run_id=? AND state_json->>'$.kind'='watch_request'")
        .run(first.claim.run_ref).changes, 3);
      assert.equal(f.db.prepare("UPDATE model_calls SET schema_version=1 WHERE id IN (?,?,?)")
        .run(first.step.model_call_ref, second.step.model_call_ref, last.step.model_call_ref).changes, 3);
    }
    const queries = count_recall_queries_for_tests(t, f.db);
    assert.equal(is_current(), true);
    assert.equal(queries.tools, 1, "read shared receipts once across the full replay");

    const read_checkpoint = (kind: string) => z.object({ id: z.uuid(), sequence: z.int(), state_json: z.string() }).parse(
      f.db.prepare("SELECT id,sequence,state_json FROM checkpoints WHERE step_id=? AND state_json->>'$.kind'=?")
        .get(first.step.step_ref, kind));
    const reply = read_checkpoint("model_result");
    const done = read_checkpoint("tool_result");
    const replace = f.db.prepare("UPDATE checkpoints SET state_json=? WHERE id=?");
    const reply_state = JSON.parse(reply.state_json);
    const done_state = JSON.parse(done.state_json);
    for (const [label, checkpoint, state] of [
      ["missing model result", reply, { ...reply_state, kind: "missing" }],
      ["wrong model round", reply, { ...reply_state, model_call_ref: second.step.model_call_ref }],
      ["wrong saved host call", reply, { ...reply_state,
        tools: [{ ...reply_state.tools[0], host_call_id: randomUUID() }, reply_state.tools[1]] }],
      ["changed saved arguments", reply, { ...reply_state,
        tools: [{ ...reply_state.tools[0], args_json: '{"source":{}}' }, reply_state.tools[1]] }],
      ["reordered saved mapping", reply, { ...reply_state, tools: reply_state.tools.toReversed() }],
      ["missing completion", done, { ...done_state, kind: "missing" }],
      ["wrong completion round", done, { ...done_state, model_call_ref: second.step.model_call_ref }],
      ["wrong completion phase", done, { ...done_state, last: "model_result" }],
      ["wrong completion status", done, { ...done_state,
        completed_tool_result: [{ ...done_state.completed_tool_result[0], status: "failed" }, done_state.completed_tool_result[1]] }],
      ["reordered completions", done, { ...done_state, completed_tool_result: done_state.completed_tool_result.toReversed() }],
    ] as const) {
      assert.equal(replace.run(JSON.stringify(state), checkpoint.id).changes, 1);
      assert.equal(is_current(), false, label);
      assert.equal(replace.run(checkpoint.state_json, checkpoint.id).changes, 1);
    }

    const next_sequence = z.int().parse(f.db.prepare("SELECT max(sequence)+1 AS next FROM checkpoints WHERE run_id=?")
      .get(first.claim.run_ref)?.next);
    const move = f.db.prepare("UPDATE checkpoints SET sequence=? WHERE id=?");
    move.run(next_sequence, done.id);
    assert.equal(is_current(), false, "completion after the replay boundary");
    move.run(done.sequence, reply.id);
    move.run(reply.sequence, done.id);
    assert.equal(is_current(), false, "completion before the model result");
    move.run(next_sequence, reply.id);
    move.run(done.sequence, done.id);
    move.run(reply.sequence, reply.id);

    for (const kind of ["model_result", "tool_result", ...(version === 2 ? ["watch_request"] : [])]) {
      const duplicate = randomUUID();
      f.db.prepare(`INSERT INTO checkpoints (id,run_id,step_id,sequence,schema_version,state_json,created_at)
        SELECT ?,run_id,step_id,?,schema_version,state_json,created_at FROM checkpoints WHERE id=?`)
        .run(duplicate, next_sequence, read_checkpoint(kind).id);
      assert.equal(is_current(), false, `duplicate ${kind}`);
      f.db.prepare("DELETE FROM checkpoints WHERE id=?").run(duplicate);
    }

    const failed = z.object({ id: z.uuid(), error_json: z.string() }).parse(f.db.prepare(`SELECT id,error_json FROM tool_calls
      WHERE model_call_id=? AND status='failed'`).get(first.step.model_call_ref));
    f.db.exec("SAVEPOINT extra_receipt; DROP TRIGGER tools_validate_host_input");
    assert.equal(f.db.prepare(`INSERT INTO tool_calls (id,step_id,model_call_id,input_id,host_call_id,tool_name,args_digest,args_json,
      status,error_json,claim_generation,schema_version,created_at,finished_at)
      SELECT ?1,step_id,model_call_id,input_id,?1,tool_name,args_digest,args_json,status,error_json,claim_generation,schema_version,
        created_at,finished_at FROM tool_calls WHERE id=?2`).run(randomUUID(), failed.id).changes, 1);
    assert.equal(ops.is_outbox_claim_current.run(f.db, outbox), false, "extra finished receipt outside the saved batch");
    f.db.exec("ROLLBACK TO extra_receipt; RELEASE extra_receipt");
    const replace_error = f.db.prepare("UPDATE tool_calls SET error_json=? WHERE id=?");
    replace_error.run(null, failed.id);
    assert.equal(is_current(), false, "missing failed receipt");
    replace_error.run(failed.error_json, failed.id);

    const reorder_keys = (value: Record<string, unknown>) => Object.fromEntries(Object.entries(value).reverse());
    replace.run(JSON.stringify({ ...reply_state, tools: reply_state.tools.map(reorder_keys) }), reply.id);
    replace.run(JSON.stringify({ ...done_state, completed_tool_result: done_state.completed_tool_result.map(reorder_keys) }), done.id);
    assert.equal(is_current(), true, "JSON object key order");
    f.run(ops.record_outbox_outcome, { ...outbox, now: Date.now(), outcome: { kind: "sent", remote_id: "501" } });
    assert.equal(f.ask_for_tests("刚才收盘多少？")?.kind, "accepted");
    const recall = f.start_model_for_tests();
    assert.deepEqual(get_recall_for_tests(recall.step.model.request_json), expected_recall_for_tests(f.slot));
    recall.complete_for_tests("已核对收盘。");

    replace.run(JSON.stringify({ ...reply_state, kind: "missing" }), reply.id);
    assert.equal(f.ask_for_tests("刚才收盘多少？")?.kind, "accepted");
    assert.equal(get_recall_for_tests(f.start_model_for_tests().step.model.request_json), undefined);
  });
}

test("Watch recall requires new request checkpoints and still reads complete legacy requests", t => {
  const f = start_siblings_for_tests(t);
  f.deliver_for_tests("500");
  f.cancel_for_tests(f.eth_ref);
  f.sample_for_tests(f.slot, "101");
  const first = f.start_model_for_tests();
  first.commit_for_tests({ name: "build_session_context", input: {} });
  const last = f.start_model_for_tests(f.scope_ref, [user_id], first.claim);
  last.complete_for_tests("Synthetic delivered analysis");
  f.deliver_for_tests("501");
  const recall = () => {
    assert.equal(f.ask_for_tests("刚才收盘多少？")?.kind, "accepted");
    const current = f.start_model_for_tests();
    const result = get_recall_for_tests(current.step.model.request_json);
    current.complete_for_tests("已检查简报。");
    return result;
  };
  assert.deepEqual(recall(), expected_recall_for_tests(f.slot));
  f.db.exec("DROP TRIGGER checkpoints_no_delete; DROP TRIGGER model_calls_identity_immutable; DROP TRIGGER model_calls_success_immutable");
  assert.equal(f.db.prepare("DELETE FROM checkpoints WHERE run_id=? AND state_json->>'$.kind'='watch_request'")
    .run(first.claim.run_ref).changes, 2);
  assert.equal(recall(), undefined);
  assert.equal(f.db.prepare("UPDATE model_calls SET schema_version=1 WHERE id IN (?,?)")
    .run(first.step.model_call_ref, last.step.model_call_ref).changes, 2);
  assert.deepEqual(recall(), expected_recall_for_tests(f.slot));
  const last_request = JSON.parse(last.step.model.request_json);
  last_request.messages.splice(1);
  f.db.prepare("UPDATE model_calls SET request_json=? WHERE id=?").run(JSON.stringify(last_request), last.step.model_call_ref);
  assert.equal(recall(), undefined);
});

for (const scenario of ["original correction", "earlier witness", "late correction", "backdated correction", "no correction",
  "different source", "replacement pair", "missing tools", "missing receipt", "missing completion"] as const) {
  test(`legacy Watch replay omission requires original proof: ${scenario}`, t => {
    const f = start_siblings_for_tests(t);
    f.deliver_for_tests("500");
    f.cancel_for_tests(f.eth_ref);
    const source_record = record_recall_observation_for_tests(f, "Synthetic superseded observation");
    for (let i = 0; i < 5; i++) record_recall_observation_for_tests(f, `Synthetic observation ${i}`);
    f.sample_for_tests(f.slot, "101");
    const first = f.start_model_for_tests();
    const [read] = first.commit_batch_for_tests([
      { name: "build_session_context", input: { source: source_record } },
      { name: "get_proposal_view", input: { view_ref: randomUUID() } },
    ], ["accepted", "rejected"], "Synthetic abandoned batch");
    assert.ok(read?.outcome.kind === "accepted" && "context_json" in read.outcome.value);
    assert.ok(!first.step.model.request_json.includes(source_record.record_ref));
    const observation_read = JSON.parse(read.outcome.value.context_json);
    assert.equal(observation_read.successor_ref, null);
    const successor_ref = randomUUID();
    const replace_observation = (created_at: number) => f.db.prepare(`INSERT INTO context_records
      (id,kind,session_id,scope_json,source,revision,content_json,schema_version,created_at,supersedes_id)
      SELECT ?,kind,session_id,scope_json,coalesce(?,source),revision+1,'{"observation":"Synthetic corrected observation"}',1,?,id
      FROM context_records WHERE id=?`).run(successor_ref, scenario === "different source" ? "unrelated" : null,
      created_at, source_record.record_ref);
    t.mock.timers.tick(1);
    const correction_time = Date.now();
    const corrected_before_request = !["late correction", "backdated correction", "no correction"].includes(scenario);
    if (corrected_before_request) replace_observation(correction_time);
    t.mock.timers.tick(1);
    const next = f.start_model_for_tests(f.scope_ref, [user_id], first.claim);
    let last = next;
    if (scenario === "earlier witness") {
      next.commit_batch_for_tests([{ name: "get_proposal_view", input: { view_ref: randomUUID() } }], ["rejected"]);
      for (let i = 0; i < 5; i++) record_recall_observation_for_tests(f, `Synthetic newer observation ${i}`);
      t.mock.timers.tick(1);
      last = f.start_model_for_tests(f.scope_ref, [user_id], first.claim);
      assert.doesNotMatch(last.step.model.request_json, new RegExp(`${successor_ref}|Synthetic abandoned batch`));
    }
    const request = JSON.parse(last.step.model.request_json);
    const witness_request = JSON.parse(next.step.model.request_json);
    assert.equal(witness_request.messages.length, corrected_before_request ? 1 : 3);
    if (corrected_before_request) {
      const { context } = JSON.parse(witness_request.messages[0].content);
      assert.ok(context.records.some((record: { record_ref: string; supersedes_id: string; revision: number }) =>
        record.record_ref === successor_ref && record.supersedes_id === source_record.record_ref && record.revision === 2));
    }
    last.complete_for_tests("Synthetic completed Watch brief");
    const outbox = { ...f.claim_reply_for_tests(), source, users: [user_id] };
    assert.equal(f.run(ops.is_outbox_claim_current, outbox), true);

    t.mock.timers.tick(1);
    if (scenario === "late correction" || scenario === "backdated correction") {
      replace_observation(scenario === "backdated correction" ? correction_time : Date.now());
    }
    f.db.exec("DROP TRIGGER checkpoints_no_delete; DROP TRIGGER model_calls_identity_immutable; DROP TRIGGER model_calls_success_immutable");
    f.db.prepare("DELETE FROM checkpoints WHERE run_id=? AND state_json->>'$.kind'='watch_request'").run(first.claim.run_ref);
    f.db.prepare("UPDATE model_calls SET schema_version=1 WHERE id IN (?,?,?)")
      .run(first.step.model_call_ref, next.step.model_call_ref, last.step.model_call_ref);
    if (!corrected_before_request || scenario === "replacement pair") {
      request.messages.splice(1);
      if (scenario === "late correction") {
        const initial = JSON.parse(request.messages[0].content);
        initial.context.records.push({ ...observation_read, record_ref: successor_ref, revision: 2,
          supersedes_id: source_record.record_ref, created_at_ms: Date.now(), content_json: '{"observation":"Synthetic corrected observation"}' });
        request.messages[0].content = JSON.stringify(initial);
      }
      if (scenario === "replacement pair") request.messages.push(
        { role: "assistant", content: [{ type: "tool_use", id: "tool-0", name: "build_session_context", input: {} }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "tool-0", content: read.outcome.value.context_json }] });
      f.db.prepare("UPDATE model_calls SET request_json=? WHERE id=?").run(JSON.stringify(request), last.step.model_call_ref);
    }
    if (scenario === "missing tools") {
      f.db.exec("DROP TRIGGER tool_calls_no_delete");
      assert.equal(f.db.prepare("DELETE FROM tool_calls WHERE model_call_id=?").run(first.step.model_call_ref).changes, 2);
    }
    if (scenario === "missing receipt") {
      f.db.prepare("UPDATE tool_calls SET error_json=NULL WHERE model_call_id=? AND tool_name='get_proposal_view'")
        .run(first.step.model_call_ref);
    }
    if (scenario === "missing completion") {
      assert.equal(f.db.prepare("DELETE FROM checkpoints WHERE step_id=? AND state_json->>'$.kind'='tool_result'")
        .run(first.step.step_ref).changes, 1);
    }
    const allowed = scenario === "original correction" || scenario === "earlier witness";
    assert.equal(f.run(ops.is_outbox_claim_current, outbox), allowed);
    if (allowed) {
      f.run(ops.record_outbox_outcome, { ...outbox, now: Date.now(), outcome: { kind: "sent", remote_id: "501" } });
      assert.equal(f.ask_for_tests("刚才收盘多少？")?.kind, "accepted");
      const recall = f.start_model_for_tests();
      assert.deepEqual(get_recall_for_tests(recall.step.model.request_json), expected_recall_for_tests(f.slot));
      assert.doesNotMatch(recall.step.model.request_json, /Synthetic abandoned batch|Synthetic completed Watch brief/);
      if (scenario === "original correction") {
        const memories = [
          { target: { kind: "create" }, sources: [{ record_ref: successor_ref, revision: 2 }], content: "Synthetic confirmed close Memory" },
          { target: { kind: "create" }, sources: [source_record], content: "Synthetic stale observation Memory" },
        ];
        recall.commit_batch_for_tests(memories.map(input => ({ name: "record_memory", input })), ["accepted", "rejected"]);
        const continuation = f.start_model_for_tests(f.scope_ref, [user_id], recall.claim);
        assert.deepEqual(get_recall_for_tests(continuation.step.model.request_json), expected_recall_for_tests(f.slot));
        const snapshot = JSON.parse(close_request.parse(JSON.parse(continuation.step.model.request_json)).messages[0].content);
        assert.equal(snapshot.context.memory_save_failed, true);
        continuation.complete_for_tests("Synthetic unverified model reply");
        const delivered = f.deliver_for_tests("502");
        assert.match(delivered, /已保存 1 项记忆/);
        assert.match(delivered, /1 项记忆本次保存未成功/);
        assert.doesNotMatch(delivered, /Synthetic unverified model reply|Synthetic abandoned batch/);
      }
    }
  });
}

for (const scenario of ["record_ref first", "revision first", "correction outside the latest five", "revoked grant",
  "missing omitted model result", "changed omitted tool map", "missing omitted tool result", "missing omitted receipt",
  "missing replay pair", "changed replay receipt"] as const) {
  test(`legacy Watch replay follows transitive omission evidence: ${scenario}`, t => {
    const f = start_siblings_for_tests(t);
    f.deliver_for_tests("500");
    f.cancel_for_tests(f.eth_ref);
    const grant = scenario === "revoked grant" ? bind_recall_account_for_tests(f) : undefined;
    const source_record = record_recall_observation_for_tests(f, "Synthetic replayed observation", grant?.scope);
    for (let i = 0; i < 5; i++) record_recall_observation_for_tests(f, `Synthetic newer observation ${i}`);
    f.sample_for_tests(f.slot, "101");
    const first = f.start_model_for_tests();
    const resume = () => f.start_model_for_tests(f.scope_ref, [user_id], first.claim);
    const source_arg = scenario === "revision first" ? { revision: source_record.revision, record_ref: source_record.record_ref } : source_record;
    first.commit_for_tests({ name: "build_session_context", input: { source: source_arg } });
    const second = resume();
    const request = JSON.parse(second.step.model.request_json);
    assert.equal(request.messages.length, 3);
    assert.deepEqual(Object.keys(request.messages[1].content[0].input.source), Object.keys(source_arg));
    assert.doesNotMatch(request.messages[0].content, /Synthetic replayed observation/);
    assert.match(JSON.stringify(request.messages[2]), /Synthetic replayed observation/);
    const [proposal] = second.commit_batch_for_tests([{ name: "get_proposal_view", input: { view_ref: randomUUID() } }], ["rejected"]);
    assert.deepEqual(proposal?.outcome, { kind: "rejected", reason: "invalid_reference" });
    t.mock.timers.tick(1);
    const successor_ref = randomUUID();
    if (grant) grant.revoke();
    else f.db.prepare(`INSERT INTO context_records
      (id,kind,session_id,scope_json,source,revision,content_json,schema_version,created_at,supersedes_id)
      SELECT ?,kind,session_id,scope_json,source,revision+1,'{"observation":"Synthetic corrected observation"}',1,?,id
      FROM context_records WHERE id=?`).run(successor_ref, Date.now(), source_record.record_ref);
    if (scenario === "correction outside the latest five") {
      t.mock.timers.tick(1);
      for (let i = 0; i < 5; i++) record_recall_observation_for_tests(f, `Synthetic later observation ${i}`);
    }
    t.mock.timers.tick(1);
    const last = resume();
    const final_request = JSON.parse(last.step.model.request_json);
    assert.equal(final_request.messages.length, 1);
    const has_witness = !grant && scenario !== "correction outside the latest five";
    assert.equal(final_request.messages[0].content.includes(successor_ref), has_witness);
    last.complete_for_tests("Synthetic completed Watch brief");
    const outbox = { ...f.claim_reply_for_tests(), source, users: [user_id] };
    assert.equal(f.run(ops.is_outbox_claim_current, outbox), true);

    // The legacy writer saved the same request and tool checkpoints without the v2 request proof.
    f.db.exec("DROP TRIGGER checkpoints_no_delete; DROP TRIGGER model_calls_identity_immutable; DROP TRIGGER model_calls_success_immutable");
    assert.equal(f.db.prepare("DELETE FROM checkpoints WHERE run_id=? AND state_json->>'$.kind'='watch_request'")
      .run(first.claim.run_ref).changes, 3);
    assert.equal(f.db.prepare("UPDATE model_calls SET schema_version=1 WHERE id IN (?,?,?)")
      .run(first.step.model_call_ref, second.step.model_call_ref, last.step.model_call_ref).changes, 3);
    if (scenario === "missing omitted model result" || scenario === "missing omitted tool result") {
      assert.equal(f.db.prepare("DELETE FROM checkpoints WHERE step_id=? AND state_json->>'$.kind'=?")
        .run(second.step.step_ref, scenario === "missing omitted model result" ? "model_result" : "tool_result").changes, 1);
    }
    if (scenario === "changed omitted tool map") {
      // The step and raw tool receipt still pair. The original model_result mapping disagrees.
      f.db.exec("DROP TRIGGER checkpoints_no_update");
      assert.equal(f.db.prepare(`UPDATE checkpoints SET state_json=json_set(state_json,'$.tools[0].host_call_id',?)
        WHERE step_id=? AND state_json->>'$.kind'='model_result'`).run(randomUUID(), second.step.step_ref).changes, 1);
    }
    if (scenario === "missing omitted receipt") {
      assert.equal(f.db.prepare("UPDATE tool_calls SET error_json=NULL WHERE model_call_id=?")
        .run(second.step.model_call_ref).changes, 1);
    }
    if (scenario === "missing replay pair" || scenario === "changed replay receipt") {
      if (scenario === "missing replay pair") request.messages.splice(1);
      else request.messages[2].content[0].is_error = true;
      assert.equal(f.db.prepare("UPDATE model_calls SET request_json=? WHERE id=?")
        .run(JSON.stringify(request), second.step.model_call_ref).changes, 1);
    }
    const allowed = scenario === "record_ref first" || scenario === "revision first";
    assert.equal(f.run(ops.is_outbox_claim_current, outbox), allowed);
    if (allowed) {
      f.run(ops.record_outbox_outcome, { ...outbox, now: Date.now(), outcome: { kind: "sent", remote_id: "501" } });
      assert.equal(f.ask_for_tests("刚才收盘多少？")?.kind, "accepted");
      assert.deepEqual(get_recall_for_tests(f.start_model_for_tests().step.model.request_json), expected_recall_for_tests(f.slot));
    }
  });
}

test("a delivered Watch brief can depend on a verified read of a sealed proposal", t => {
  const f = start_siblings_for_tests(t);
  f.deliver_for_tests("500");
  f.cancel_for_tests(f.eth_ref);
  const judgment = "Synthetic arrangement text only in the original proposal read";
  const arrangement = f.command_for_tests({ kind: "arrangement", arrangement: { judgment, capital: "Synthetic", risk: "Synthetic" } });
  const { args: { view_ref } } = z.object({ args: z.object({ view_ref: z.uuid() }) }).parse(arrangement.approve);
  f.sample_for_tests(f.slot, "101");
  const first = f.start_model_for_tests();
  first.commit_for_tests({ name: "build_session_context", input: {} });
  const proposal_read = f.start_model_for_tests(f.scope_ref, [user_id], first.claim);
  const { outcome } = proposal_read.commit_for_tests({ name: "get_proposal_view", input: { view_ref } });
  assert.ok(outcome.kind === "accepted" && "context_json" in outcome.value);
  assert.match(outcome.value.context_json, new RegExp(judgment));
  const original = f.start_model_for_tests(f.scope_ref, [user_id], first.claim);
  assert.match(original.step.model.request_json, new RegExp(judgment));
  original.complete_for_tests("Synthetic Watch analysis");
  assert.match(f.deliver_for_tests("501"), /Core 已验收盘（UTC）.*BTC 1h/);

  // Item status may change while the original sealed display remains readable.
  assert.equal(f.command_for_tests(arrangement.approve).state, "confirmed");
  assert.equal(f.ask_for_tests("刚才收盘多少？")?.kind, "accepted");
  const recall = f.start_model_for_tests();
  assert.deepEqual(get_recall_for_tests(recall.step.model.request_json), expected_recall_for_tests(f.slot));
  assert.doesNotMatch(recall.step.model.request_json, new RegExp(`${judgment}|Synthetic Watch analysis|record_system_confirmation`));
  recall.complete_for_tests("已核对收盘。");
  assert.equal(f.db.prepare("SELECT count(*) n FROM tool_calls WHERE tool_name='get_proposal_view'").get()?.n, 1);

  f.db.exec("DROP TRIGGER model_calls_identity_immutable; DROP TRIGGER model_calls_success_immutable");
  const corrupt_request = original.step.model.request_json.replaceAll(judgment, "Synthetic forged display");
  assert.notEqual(corrupt_request, original.step.model.request_json);
  const replace_request = f.db.prepare("UPDATE model_calls SET request_json=? WHERE id=?");
  replace_request.run(corrupt_request, original.step.model_call_ref);
  assert.equal(f.ask_for_tests("刚才收盘多少？")?.kind, "accepted");
  const forged = f.start_model_for_tests();
  assert.equal(get_recall_for_tests(forged.step.model.request_json), undefined);
  forged.complete_for_tests("无法核对收盘。");

  replace_request.run(original.step.model.request_json, original.step.model_call_ref);
  f.db.exec("DROP TRIGGER proposal_views_no_update");
  f.db.prepare("UPDATE proposal_views SET sealed_at=NULL WHERE id=?").run(view_ref);
  assert.equal(f.ask_for_tests("刚才收盘多少？")?.kind, "accepted");
  assert.equal(get_recall_for_tests(f.start_model_for_tests().step.model.request_json), undefined);
});

test("a delivered Episode Watch close follows the Episode scope and pinned version", t => {
  const f = start_siblings_for_tests(t);
  f.deliver_for_tests("500");
  f.cancel_for_tests(f.btc_ref);
  f.cancel_for_tests(f.eth_ref);
  const episode = randomUUID();
  const record = f.db.prepare(`INSERT INTO context_records
    (id,kind,session_id,scope_json,source,revision,content_json,schema_version,created_at)
    VALUES (?, 'attribution', ?, '{}', 'synthetic', 1, '{}', 1, ?)`);
  const opened = randomUUID();
  record.run(opened, f.session_ref, f.slot - hour);
  f.db.prepare(`INSERT INTO trading_episodes (id,session_id,system_id,pinned_version_id,status,attribution_record_id,started_at)
    SELECT ?,id,system_id,default_version_id,'ongoing',?,? FROM trading_sessions WHERE id=?`)
    .run(episode, opened, f.slot - hour, f.session_ref);
  const watch = f.register_for_tests({ ...btc, scope: { kind: "episodes", episode_refs: [episode] } });
  f.db.prepare("UPDATE trading_sessions SET default_version_id=NULL WHERE id=?").run(f.session_ref);
  f.sample_for_tests(f.slot, "101");
  f.start_model_for_tests().complete_for_tests("Synthetic Episode analysis");
  assert.match(f.deliver_for_tests("501"), /Core 已验收盘（UTC）.*BTC 1h/);
  for (const status of ["active", "cancelled"]) {
    if (status === "cancelled") f.cancel_for_tests(watch);
    assert.equal(f.db.prepare("SELECT status FROM watches WHERE id=?").get(watch)?.status, status);
    assert.equal(f.ask_for_tests("刚才收盘多少？")?.kind, "accepted");
    const current = f.start_model_for_tests();
    assert.deepEqual(get_recall_for_tests(current.step.model.request_json), expected_recall_for_tests(f.slot));
    current.complete_for_tests("已核对收盘。");
  }
  const other = f.create_session_for_tests("11");
  assert.equal(f.ask_for_tests("可以查另一话题的收盘吗？", user_id, "11", other.scope_ref)?.kind, "accepted");
  const cross_topic = f.start_model_for_tests(other.scope_ref);
  assert.equal(get_recall_for_tests(cross_topic.step.model.request_json), undefined);
  cross_topic.complete_for_tests("本话题无已发简报。");

  // A different Episode version must not authorize the Watch's older pinned receipt.
  const other_version = randomUUID();
  f.db.prepare(`INSERT INTO system_versions (id,system_id,revision,schema_version,definition_json,applicability_json,approval_item_id,created_at)
    SELECT ?,system_id,revision+1,schema_version,definition_json,applicability_json,approval_item_id,created_at
    FROM system_versions WHERE id=?`).run(other_version, f.draft.system_version_ref);
  f.db.prepare("UPDATE trading_episodes SET pinned_version_id=? WHERE id=?").run(other_version, episode);
  assert.equal(f.ask_for_tests("刚才收盘多少？")?.kind, "accepted");
  assert.equal(get_recall_for_tests(f.start_model_for_tests().step.model.request_json), undefined);
});

function count_recall_queries_for_tests(t: TestContext, db: DatabaseSync) {
  const prepare = db.prepare.bind(db);
  const queries = { delivery: 0, tools: 0, receipt: 0 };
  t.mock.method(db, "prepare", (sql: string) => {
    const statement = prepare(sql);
    const count = (method: "get" | "all", kind: keyof typeof queries) => {
      const original = statement[method];
      t.mock.method(statement, method, (...args: unknown[]) => {
        queries[kind]++;
        return Reflect.apply(original, statement, args);
      });
    };
    if (sql.includes("WITH latest AS (")) count("get", "delivery");
    if (sql.includes("CROSS JOIN tool_calls dep")) count("all", "tools");
    if (sql.includes("r.scope_json->>'watch_ref'")) count("get", "receipt");
    return statement;
  });
  return queries;
}

test("six Session dialogues with three model Memories share recall reads and recheck revoked access", t => {
  const f = start_siblings_for_tests(t);
  f.deliver_for_tests("500");
  f.cancel_for_tests(f.eth_ref);
  const grant = bind_recall_account_for_tests(f);
  record_recall_observation_for_tests(f, "Synthetic grant-bound observation", grant.scope);
  const source = record_recall_observation_for_tests(f, "Synthetic unscoped source for Memory");
  f.sample_for_tests(f.slot, "101");
  f.start_model_for_tests().complete_for_tests("Synthetic Watch analysis");
  f.deliver_for_tests("501");
  for (let round = 1; round <= 6; round++) {
    assert.equal(f.ask_for_tests(`普通对话 ${round}`)?.kind, "accepted");
    const turn = f.start_model_for_tests();
    if (round % 2 === 0) {
      turn.commit_for_tests({ name: "record_memory", input: { target: { kind: "create" }, sources: [source],
        content: `Synthetic model Memory ${round}` } });
      f.start_model_for_tests(f.scope_ref, [user_id], turn.claim).complete_for_tests(`普通回复 ${round}`);
    } else turn.complete_for_tests(`普通回复 ${round}`);
    f.deliver_for_tests(String(501 + round));
  }
  const queries = count_recall_queries_for_tests(t, f.db);
  assert.equal(f.ask_for_tests("刚才收盘多少？")?.kind, "accepted");
  const current = f.start_model_for_tests();
  const request = current.step.model.request_json;
  for (const round of [2, 4, 6]) assert.match(request, new RegExp(`Synthetic model Memory ${round}`));
  assert.deepEqual(get_recall_for_tests(request), expected_recall_for_tests(f.slot));
  assert.deepEqual(queries, { delivery: 7, tools: 0, receipt: 1 });

  grant.revoke();
  assert.equal(current.access_for_tests().allowed, false);
  assert.deepEqual(queries, { delivery: 8, tools: 0, receipt: 1 });
});

test("a Watch close backed by Memory respects the depth limit in either cache order", async t => {
  const f = start_siblings_for_tests(t);
  f.deliver_for_tests("500");
  f.cancel_for_tests(f.btc_ref);
  f.cancel_for_tests(f.eth_ref);
  const finish = { name: "record_input_processing", input: { kind: "done", basis: "Synthetic fixture",
    outcome: { kind: "no_reply", reason: "no_action_required", explanation: "Synthetic fixture" } } };
  const ask = (text: string) => {
    const accepted = f.ask_for_tests(text);
    assert.ok(accepted?.kind === "accepted");
    return accepted.event_ref;
  };
  const complete = (turn: ReturnType<typeof f.start_model_for_tests>) =>
    f.start_model_for_tests(f.scope_ref, [user_id], turn.claim).complete_for_tests(finish);
  const record_ref = z.object({ record_ref: z.uuid(), revision: z.literal(1) });
  const post_command_for_tests = (command: object) => f.post_for_tests({ kind: "command", session_ref: f.session_ref, command },
    { channel: "telegram", source, user_id, raw: "synthetic", target: { channel: "telegram", chat_id,
      topic: { kind: "topic", topic_id: "10" } } });
  const record_evidence_for_tests = (derived_from?: z.infer<typeof record_ref>) => {
    const unknown = { kind: "unknown", reason: "Not supplied" };
    const result = post_command_for_tests({ kind: "record_evidence", args: {
      kind: "evidence", content: {
        claim: "Synthetic evidence", sources: derived_from ? [{ kind: "record", source: derived_from }] : [{ kind: "current_input" }],
        event_time: unknown, published_time: unknown, acquired_time: unknown, market: { kind: "not_applicable", reason: "No quote" },
        verification: { kind: "unverified", limitations: "Synthetic fixture" }, assessments: [], dependents: [],
      },
    } });
    assert.equal(result.state, "recorded");
    return record_ref.parse(result);
  };
  const root = record_evidence_for_tests();
  f.deliver_for_tests("501");
  const memory_tool = (round: number) => ({ name: "record_memory", input: { target: { kind: "create" },
    sources: [root], content: `Synthetic Memory ${round}` } });
  const write_memory = (round: number, previous?: z.infer<typeof record_ref>) => {
    ask(`保存合成记忆 ${round}`);
    const turn = f.start_model_for_tests();
    const request_json = turn.step.model.request_json;
    if (previous) assert.ok(request_json.includes(previous.record_ref), `Memory ${round} cites its predecessor`);
    const { request, model_call_ref } = turn.reply_for_tests(memory_tool(round));
    f.run(ops.register_session_tool, { ...turn.auth, request });
    const { outcome } = f.run(ops.commit_session_tool, { ...turn.auth, request });
    assert.equal(outcome.kind, "accepted");
    assert.equal(f.run(ops.record_step_completion, { claim: turn.claim, model_call_ref }), "completed");
    complete(turn);
    return { memory: record_ref.parse(outcome.value), request: request_json };
  };
  let previous: z.infer<typeof record_ref> | undefined;
  for (let round = 1; round <= 63; round++) previous = write_memory(round, previous).memory;
  assert.ok(previous);
  const evidence = record_evidence_for_tests(previous);
  f.deliver_for_tests("502");
  f.register_for_tests({ ...btc, basis: [evidence] });
  f.sample_for_tests(f.slot, "101");
  f.start_model_for_tests().complete_for_tests("Synthetic Watch analysis backed by Memory 63");
  assert.match(f.deliver_for_tests("503"), /Core 已验收盘（UTC）.*BTC 1h/);
  t.mock.timers.tick(1);

  // Roll the older Memories and derived evidence out of the model snapshot. The close is Memory 64's only path to Memory 63.
  for (let index = 0; index < 5; index++) {
    record_evidence_for_tests();
    assert.equal(post_command_for_tests({ kind: "discuss", text: `Synthetic discussion ${index}` }).state, "discussed");
  }
  const shallow = write_memory(64);
  assert.ok(!shallow.request.includes(previous.record_ref) && !shallow.request.includes(evidence.record_ref));
  const active = ask("保存合成记忆 65");
  const turn = f.start_model_for_tests();
  assert.ok(turn.step.model.request_json.includes(shallow.memory.record_ref));
  for (const request of [shallow.request, turn.step.model.request_json]) {
    assert.deepEqual(get_recall_for_tests(request), expected_recall_for_tests(f.slot));
  }
  const tool = memory_tool(65);
  const rejected = { kind: "rejected", reason: "item_not_applicable" };
  const counts = f.db.prepare(`SELECT count(*) records,
    (SELECT count(*) FROM context_links l JOIN context_records m ON m.id=l.source_record_id
      WHERE m.kind='memory' AND l.relation='derived_from') links FROM context_records WHERE kind='memory'`);
  const before = counts.get();
  const [first] = turn.commit_batch_for_tests([tool], ["rejected"]);
  const after_first = counts.get();
  const retry = f.start_model_for_tests(f.scope_ref, [user_id], turn.claim);
  assert.equal(retry.step.input.active_input_ref, active);
  const [retried] = retry.commit_batch_for_tests([tool], ["rejected"]);
  const expected_counts = { records: 64, links: 64 };
  assert.deepEqual([before, after_first, counts.get()].map(row => ({ ...row })),
    [expected_counts, expected_counts, expected_counts], "Memory rows and links before, after failure, and after retry");
  const tool_result = f.db.prepare("SELECT status,result_json,error_json FROM tool_calls WHERE id=?");
  for (const receipt of [first, retried]) {
    assert.deepEqual(receipt?.outcome, rejected);
    assert.deepEqual({ ...tool_result.get(receipt.tool_call_ref) },
      { status: "failed", result_json: null, error_json: JSON.stringify(rejected) });
  }
  assert.deepEqual(get_input_memory_failure(f.db, active), { saved: 0, failed: 1, unavailable: 0 });

  // Seed an unreadable Memory with the successful receipt an older core could have persisted.
  const legacy = f.start_model_for_tests(f.scope_ref, [user_id], turn.claim);
  const { request } = legacy.reply_for_tests(tool);
  f.run(ops.register_session_tool, { ...legacy.auth, request });
  const deep: z.infer<typeof record_ref> = { record_ref: randomUUID(), revision: 1 };
  const content_json = JSON.stringify({ ...request.args, input_ref: active });
  run_transaction(f.db, "write", 1, undefined, () => {
    f.db.prepare(`INSERT INTO context_records (id,kind,session_id,scope_json,source,revision,content_json,schema_version,created_at)
      VALUES (?,'memory',?,?,'agent',1,?,1,?)`).run(deep.record_ref, f.session_ref,
        JSON.stringify({ system_version_ref: f.draft.system_version_ref }), content_json, Date.now());
    f.db.prepare(`INSERT INTO context_links (id,source_record_id,relation,target_record_id,created_at)
      VALUES (?,?,'derived_from',?,?)`).run(randomUUID(), deep.record_ref, root.record_ref, Date.now());
    f.db.prepare(`UPDATE tool_calls SET status='succeeded',result_json=?,finished_at=? WHERE id=?`)
      .run(JSON.stringify(deep), Date.now(), request.host.tool_call_ref);
  });
  assert.deepEqual(f.run(ops.commit_session_tool, { ...legacy.auth, request }).outcome, rejected);
  assert.deepEqual({ ...tool_result.get(request.host.tool_call_ref) },
    { status: "succeeded", result_json: JSON.stringify(deep), error_json: null });
  assert.deepEqual({ ...counts.get() }, { records: 65, links: 65 });
  const read = (source: z.infer<typeof record_ref>) => get_readable_record(f.db, f.session_ref, source, active);
  const deep_snapshot = { ...deep, content_json };
  const current = (records: unknown[]) => is_session_context_result_current(f.db, f.session_ref, active,
    { context_json: JSON.stringify({ records }) });

  for (const order of ["deep first", "shallow first"]) {
    const deep_first = order === "deep first";
    await t.test(`independent readers, ${order}`, () => {
      const reads = deep_first ? [deep, shallow.memory] : [shallow.memory, deep];
      assert.deepEqual(reads.map(source => read(source)?.record_ref ?? null),
        deep_first ? [null, shallow.memory.record_ref] : [shallow.memory.record_ref, null]);
    });
    await t.test(`shared reader, ${order}`, sub => {
      const shallow_snapshot = read(shallow.memory);
      assert.ok(shallow_snapshot);
      const queries = count_recall_queries_for_tests(sub, f.db);
      // Projection skips unreadable records and continues with the same reader, newest first.
      if (deep_first) {
        const records = build_session_context(f.db, f.session_ref, f.scope_ref, active).records;
        assert.equal(records.find(row => row.kind === "memory")?.record_ref, shallow.memory.record_ref);
      } else {
        assert.equal(current([shallow_snapshot, deep_snapshot]), false);
      }
      assert.deepEqual(queries, { delivery: 2, tools: 0, receipt: 1 });
    });
  }

  await t.test("a cyclic Memory cannot substantiate a Watch close", () => {
    const self = read(previous);
    assert.ok(self);
    const original = z.object({ id: z.uuid(), request_json: z.string() }).parse(f.db.prepare(`SELECT m.id,m.request_json
      FROM tool_calls t JOIN model_calls m ON m.id=t.model_call_id
      WHERE t.tool_name='record_memory' AND t.canonical_call_id IS NULL AND t.result_json->>'$.record_ref'=?`).get(previous.record_ref));
    const request = close_request.parse(JSON.parse(original.request_json));
    const snapshot = JSON.parse(request.messages[0].content);
    snapshot.context.records.unshift(self);
    request.messages[0].content = JSON.stringify(snapshot);
    f.db.exec("DROP TRIGGER model_calls_identity_immutable; DROP TRIGGER model_calls_success_immutable");
    const replace = f.db.prepare("UPDATE model_calls SET request_json=? WHERE id=?");
    replace.run(JSON.stringify(request), original.id);
    assert.equal(read(shallow.memory), undefined);
    replace.run(original.request_json, original.id);
    assert.equal(read(shallow.memory)?.record_ref, shallow.memory.record_ref);
  });
});

test("a Memory whose saved model context refers to itself is unreadable", t => {
  const f = start_siblings_for_tests(t);
  f.deliver_for_tests("500");
  const source = record_recall_observation_for_tests(f, "Synthetic unscoped source for Memory");
  assert.equal(f.ask_for_tests("保存讨论背景")?.kind, "accepted");
  const first = f.start_model_for_tests();
  const { outcome } = first.commit_for_tests({ name: "record_memory", input: { target: { kind: "create" }, sources: [source],
    content: "Synthetic Memory" } });
  assert.ok(outcome.kind === "accepted" && "record_ref" in outcome.value);
  const memory = outcome.value;
  const active = z.uuid().parse(first.step.input.active_input_ref);
  const read_memory = () => get_readable_record(f.db, f.session_ref, memory, active);
  const record = read_memory();
  assert.equal(record?.record_ref, memory.record_ref);
  const original = first.step.model.request_json;
  const request = close_request.parse(JSON.parse(original));
  const snapshot = JSON.parse(request.messages[0].content);
  snapshot.context.records.push(record);
  request.messages[0].content = JSON.stringify(snapshot);
  f.db.exec("DROP TRIGGER model_calls_identity_immutable; DROP TRIGGER model_calls_success_immutable");
  const replace = f.db.prepare("UPDATE model_calls SET request_json=? WHERE id=?");
  replace.run(JSON.stringify(request), first.step.model_call_ref);
  assert.equal(read_memory(), undefined);
  replace.run(original, first.step.model_call_ref);
  assert.deepEqual(read_memory(), record);
});

test("the 32nd Session dialogue reuses delivered close reads only within its own preparation", t => {
  const f = start_siblings_for_tests(t);
  f.deliver_for_tests("500");
  f.cancel_for_tests(f.eth_ref);
  f.sample_for_tests(f.slot, "101");
  f.start_model_for_tests().complete_for_tests("Synthetic Watch analysis");
  f.deliver_for_tests("501");
  for (let round = 1; round < 32; round++) {
    assert.equal(f.ask_for_tests(`普通对话 ${round}`)?.kind, "accepted");
    f.start_model_for_tests().complete_for_tests(`普通回复 ${round}`);
    f.deliver_for_tests(String(501 + round));
  }
  const queries = count_recall_queries_for_tests(t, f.db);
  assert.equal(f.ask_for_tests("普通对话 32")?.kind, "accepted");
  const current = f.start_model_for_tests();
  assert.deepEqual(get_recall_for_tests(current.step.model.request_json), expected_recall_for_tests(f.slot));
  assert.deepEqual(queries, { delivery: 32, tools: 0, receipt: 1 });

  const receipt = z.uuid().parse(f.db.prepare("SELECT id FROM context_records WHERE source=?").get(market_watch_source)?.id);
  f.db.prepare(`INSERT INTO context_records (id,kind,session_id,supersedes_id,scope_json,source,revision,content_json,schema_version,created_at)
    VALUES (?,'receipt',?,?,'{}',?,2,'{}',1,?)`).run(randomUUID(), f.session_ref, receipt, market_watch_source, Date.now());
  assert.equal(current.access_for_tests().allowed, false);
  assert.ok(queries.receipt > 1, JSON.stringify(queries));
});

test("a missing history bar keeps the latest close and never bridges a gap", async t => {
  const f = start_siblings_for_tests(t);
  f.cancel_for_tests(f.eth_ref);
  const { slot } = f;
  const tickets = f.run(market_watch_operations.list_due_market_watches, { slot });
  assert.equal(tickets.length, 1);
  const query = candle_query.parse(tickets[0]?.query);
  const bar = (offset: number) => ({ open_time_ms: slot + (offset - 1) * hour, close_time_ms: slot + offset * hour,
    open: "100", high: "110", low: "99", close: "105", volume: "2" });
  const [oldest, previous, latest] = [bar(-2), bar(-1), bar(0)];
  const envelope = { kind: "candles", venue: "hyperliquid", network: "MAINNET", instrument_type: "perpetual",
    basis: "perpetual_trade_ohlcv", instrument: "BTC", interval: "1h", as_of_ms: slot, observed_at_ms: Date.now(),
    source_time_ms: slot, requested_count: 3, forming_excluded: false };
  const read = (response: object) => read_market_watch_samples({
    async get_candles({ limit }) { assert.equal(limit, 3); return response; },
    async get_market_snapshot() { assert.fail("unexpected book request"); },
  }, tickets, slot, new AbortController().signal);
  const current = { ...envelope, status: "current", requested_count: 1, candles: [latest], missing_count: 0 };
  assert.deepEqual(parse_watch_candle(query, current), current);

  for (const [candles, previous_candles] of [[[previous, latest], [previous]], [[oldest, latest], []]]) {
    const readings = await read({ ...envelope, status: "missing", candles, missing_count: 1 });
    assert.deepEqual(readings, [{ query, sample: { ...current, ...(previous_candles?.length && { previous_candles }) } }]);
    if (!previous_candles?.length) {
      f.run(market_watch_operations.record_market_watch_samples, { slot, checked_at_ms: Date.now(), tickets, readings });
      const request = close_request.parse(JSON.parse(f.start_model_for_tests().step.model.request_json));
      const { inputs: [{ event: { checks } }] } = close_input.parse(JSON.parse(request.messages[0].content));
      assert.deepEqual(checks.map(({ disposition, sample }) => ({ disposition, sample })),
        [{ disposition: "triggered", sample: { candles: [{ ...latest, close_time_utc: new Date(slot).toISOString() }] } }]);
    }
  }
  assert.deepEqual(await read({ ...envelope, status: "missing", candles: [], missing_count: 3, source_time_ms: null }),
    [{ query, sample: { status: "unknown", reason: "no_fresh_data" } }]);

  const complete = { ...envelope, status: "current", candles: [oldest, previous, latest], missing_count: 0 };
  for (const flaw of [
    { candles: [previous, oldest, latest] }, { candles: [previous, previous, latest] },
    { candles: [oldest, latest, bar(1)] }, { candles: [oldest, { ...previous, open_time_ms: previous.open_time_ms + 1 }, latest] },
    { candles: [oldest, { ...previous, instrument: "ETH" }, latest] }, { forming_excluded: true },
    { instrument: "ETH" }, { interval: "4h" }, { as_of_ms: slot + 1 }, { observed_at_ms: slot - 1 }, { missing_count: 1 },
  ]) assert.deepEqual(await read({ ...complete, ...flaw }), [{ query, sample: { status: "unknown", reason: "invalid_sample" } }]);
  for (const previous_candles of [[previous, oldest], [oldest], [previous, previous], [latest], [bar(1)],
    [{ ...previous, open_time_ms: previous.open_time_ms - hour }], [{ ...previous, instrument: "ETH" }],
    [{ ...previous, high: "101" }], [oldest, previous, latest]]) {
    assert.deepEqual(parse_watch_candle(query, { ...current, previous_candles }), { status: "unknown", reason: "invalid_sample" });
  }
});

test("native candle flaws truncate Watch history without losing an unambiguous close", async t => {
  const f = start_siblings_for_tests(t, 1728000000000);
  const { slot } = f;
  f.cancel_for_tests(f.eth_ref);
  const tickets = f.run(market_watch_operations.list_due_market_watches, { slot });
  const query = candle_query.parse(tickets[0]?.query);
  const bar = (offset: number, open_token?: string) => ({ s: "BTC", i: "1h", t: slot + (offset - 1) * hour, T: slot + offset * hour - 1,
    o: "100", h: "110", l: "99", c: "105", v: "2", open_token });
  const [oldest, previous, latest, forming] = [bar(-2), bar(-1), bar(0), bar(1)];
  const normalized = ({ t, T, o, h, l, c, v }: ReturnType<typeof bar>) => ({
    open_time_ms: t, close_time_ms: T + 1, open: o, high: h, low: l, close: c, volume: v,
  });
  const market = create_hyperliquid_market(true);
  const signal = new AbortController().signal;
  const args = { instrument: query.instrument, interval: query.interval, as_of_ms: slot };
  const cases = [
    { name: "missing predecessor", bars: [oldest, latest], history: [] },
    { name: "duplicate oldest", bars: [latest, oldest, previous, oldest], history: [previous], strict_reject: true },
    { name: "duplicate predecessor with a decimal open", bars: [previous, bar(-1, "1727992800000.0"), latest], history: [], strict_reject: true },
    { name: "decimal predecessor blocks older history", bars: [oldest, bar(-1, "1727992800000.0"), latest], history: [], strict_reject: true },
    { name: "oldest open in exact scientific notation", bars: [bar(-2, "1.7279892e12"), previous, latest], history: [previous], strict_reject: true },
    { name: "conflicting predecessor", bars: [oldest, { ...previous, c: "104" }, latest, previous], history: [], strict_reject: true },
    { name: "inverted historical prices", bars: [latest, previous, { ...oldest, h: "98" }], history: [previous], strict_reject: true },
    { name: "malformed historical decimal", bars: [oldest, { ...previous, v: "invalid" }, latest], history: [], strict_reject: true },
    { name: "bad historical interval", bars: [oldest, { ...previous, T: previous.T - 1 }, latest], history: [], strict_reject: true },
    { name: "wrong historical instrument", bars: [oldest, { ...previous, s: "ETH" }, latest], history: [], strict_reject: true },
    { name: "duplicate latest", bars: [previous, latest, latest], strict_reject: true },
    { name: "conflicting latest", bars: [previous, latest, { ...latest, c: "104" }], strict_reject: true },
    { name: "bad latest prices beside a valid close", bars: [previous, latest, { ...latest, l: "109" }], strict_reject: true },
    { name: "bad latest prices alone", bars: [previous, { ...latest, c: "111" }], strict_reject: true },
    { name: "bad latest timestamp", bars: [previous, { ...latest, t: latest.t + 1 }], strict_reject: true },
    { name: "duplicate latest with a decimal open", bars: [previous, latest, bar(0, "1727996400000.0")], strict_reject: true },
    { name: "latest open in exact scientific notation", bars: [previous, bar(0, "1.7279964e12")], strict_reject: true },
    { name: "fractional open that rounds into history", bars: [latest, bar(-1, "1727996399999.00001")], strict_reject: true },
    { name: "quoted historical open", bars: [latest, bar(-1, '"1727992800000"')], strict_reject: true },
    { name: "open below the decimal exponent range", bars: [latest, bar(-1, "1e-9000000000000001")], strict_reject: true },
    { name: "unsafe integer open", bars: [latest, bar(-1, "9007199254740993")], strict_reject: true },
    { name: "forming bar cannot replace a missing close", bars: [oldest, previous] },
  ];
  for (const { name, bars, history, strict_reject } of cases) await t.test(name, async sub => {
    const fetch = sub.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
      const { req } = z.object({ req: z.object({ startTime: z.int() }) }).parse(JSON.parse(z.string().parse(init.body)));
      const rows = [...bars, forming].filter(bar => bar.t >= req.startTime).map(({ open_token, ...bar }) => {
        const row = JSON.stringify(bar);
        return open_token === undefined ? row : row.replace(`"t":${bar.t},`, `"t":${open_token},`);
      });
      return new Response(`[${rows.join(",")}]`);
    });
    if (strict_reject) {
      const strict = await market.read_market({ tool_name: "get_candles", args: { ...args, limit: 3 } }, signal);
      assert.partialDeepStrictEqual(strict, { status: "unavailable", reason: "invalid_response" });
    }
    if (history) {
      const single = candles_result.parse(await market.read_market({ tool_name: "get_candles", args: { ...args, limit: 1 } }, signal));
      assert.equal(single.status, "current");
      assert.deepEqual(single.candles, [normalized(latest)]);
    }
    fetch.mock.resetCalls();
    const [reading] = await read_market_watch_samples({
      get_candles: market.get_watch_candles,
      async get_market_snapshot() { assert.fail("unexpected book request"); },
    }, tickets, slot, signal);
    assert.ok(reading);
    assert.equal(fetch.mock.callCount(), 1);
    assert.deepEqual(JSON.parse(z.string().parse(fetch.mock.calls[0]?.arguments[1]?.body)), {
      type: "candleSnapshot", req: { coin: "BTC", interval: "1h", startTime: slot - 3 * hour, endTime: slot - 1 },
    });
    const { sample } = reading;
    assert.equal(sample.status, history ? "current" : "unknown");
    if (history) {
      assert.ok(sample.status === "current" && sample.kind === "candles");
      assert.equal(sample.source_time_ms, slot);
      assert.deepEqual(sample.candles, [normalized(latest)]);
      assert.deepEqual(sample.previous_candles, history.length ? history.map(normalized) : undefined);
    }
  });
});

for (const name of ["get_candles", "cancel_watch"]) {
  test(`a close Watch cannot invoke ${name}`, t => {
    const f = start_siblings_for_tests(t);
    f.sample_for_tests(f.slot, "101");
    const { auth, reply_for_tests } = f.start_model_for_tests();
    const before = f.db.prepare("SELECT status,revision FROM watches WHERE id=?").get(f.btc_ref);
    const { request } = reply_for_tests({ name, input: name === "get_candles"
      ? { instrument: "BTC", interval: "1h", limit: 3, as_of_ms: f.slot }
      : { kind: "observation", watch_ref: f.btc_ref, expected_revision: before?.revision, reason: "synthetic cancellation" } });
    assert.throws(() => f.run(ops.register_session_tool, { ...auth, request }), /Ineligible Session input/);
    assert.equal(f.db.prepare("SELECT status FROM tool_calls WHERE id=?").get(request.host.tool_call_ref), undefined);
    assert.deepEqual(f.db.prepare("SELECT status,revision FROM watches WHERE id=?").get(f.btc_ref), before);
  });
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

test("pausing and resuming a crossed Watch cannot revive its old batched wake", t => {
  const f = start_siblings_for_tests(t, undefined, undefined, "http");
  f.sample_for_tests(f.slot - minute, "99");
  f.sample_for_tests(f.slot, "101");
  function control(kind: "pause_watch" | "resume_watch") {
    const expected_revision = f.db.prepare("SELECT revision FROM watches WHERE id=?").get(f.eth_ref)?.revision;
    return f.command_for_tests({ kind, args: { kind: "observation", watch_ref: f.eth_ref, expected_revision, reason: "Synthetic control" } });
  }
  assert.equal(control("pause_watch").state, "paused");
  assert.equal(control("resume_watch").state, "resumed");
  f.recover_for_tests();
  const [original, sibling] = f.events_for_tests();
  assert.equal(original?.semantic_status, "processed");
  assert.ok(sibling);
  assert.equal(sibling.semantic_status, "pending");
  assert.deepEqual(sample_payload.parse(JSON.parse(sibling.payload_json)).checks, [{ watch_ref: f.btc_ref, disposition: "triggered" }]);
  f.sample_for_tests(f.slot + minute, "101");
  f.sample_for_tests(f.slot + 2 * minute, "99");
  assert.equal(f.events_for_tests().length, 2);
  f.sample_for_tests(f.slot + 3 * minute, "101");
  f.recover_for_tests();
  assert.deepEqual(f.events_for_tests().slice(2).map(row => sample_payload.parse(JSON.parse(row.payload_json)).checks),
    [[{ watch_ref: f.eth_ref, disposition: "triggered" }]]);
});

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

for (const mute_at of ["before observation", "during model processing", "after reply enqueue"]) {
  test(`a same-slot Watch recheck preserves ordinary reminder mute applied ${mute_at}`, t => {
    const f = start_siblings_for_tests(t, Date.UTC(2028, 2, 1));
    const muted_receipt = { kind: "cancelled", reason: "ordinary_reminders_muted" };
    const change_reminders = (action: "set" | "clear", expected_version: number) => {
      assert.equal(f.run(preference_operations.update_preference, { scope: { kind: "session", session_ref: f.session_ref },
        request_id: `synthetic-reminders-${action}`, change: { action, key: "ordinary_reminders", expected_version,
          confirmed: true, ...(action === "set" ? { value: false } : {}) } }).kind, "applied");
    };
    f.deliver_for_tests("500");
    f.cancel_for_tests(f.eth_ref);
    const sibling = f.register_for_tests({ ...btc, purpose: "synthetic same-slot sibling" });
    if (mute_at === "before observation") change_reminders("set", 0);
    f.sample_for_tests(f.slot, "100");
    const [original] = f.events_for_tests();
    assert.ok(original);
    const checks = sample_payload.parse(JSON.parse(original.payload_json)).checks;
    assert.deepEqual(checks.map(check => check.watch_ref).sort(), [f.btc_ref, sibling].sort());
    assert.ok(checks.every(check => check.disposition === "triggered"));
    const observations = () => f.db.prepare("SELECT * FROM context_records WHERE source=? ORDER BY rowid").all(market_watch_source);
    const retained = observations();
    assert.ok(retained.length > 0);
    if (mute_at !== "before observation") {
      const model = f.start_model_for_tests();
      assert.equal(model.step.input.active_input_ref, original.id);
      if (mute_at === "during model processing") change_reminders("set", 0);
      model.complete_for_tests("Synthetic mixed Watch reply");
      assert.equal(f.replies_for_tests()[0]?.status, mute_at === "during model processing" ? "cancelled" : "queued");
    }
    if (mute_at === "after reply enqueue") change_reminders("set", 0);
    const assert_muted = (reply: ReturnType<typeof f.replies_for_tests>[number] | undefined) => {
      assert.equal(reply?.status, "cancelled");
      assert.deepEqual(JSON.parse(z.string().parse(reply?.delivery_result_json)), muted_receipt);
      assert.equal(reply?.attempts, 0);
    };
    const [original_reply] = f.replies_for_tests();
    if (mute_at === "before observation") assert.equal(original_reply, undefined);
    else assert_muted(original_reply);
    const original_processing = f.events_for_tests()[0]?.processing_json;

    change_reminders("clear", 1);
    f.cancel_for_tests(sibling);
    f.advance_for_tests();
    f.recover_for_tests();
    const events = f.events_for_tests();
    assert.equal(events.length, 2);
    const [retired, recheck] = events;
    assert.ok(retired && recheck);
    assert.equal(retired.payload_json, original.payload_json);
    if (original_reply) assert.equal(retired.processing_json, original_processing);
    assert.equal(JSON.parse(recheck.payload_json).slot_ms, f.slot);
    assert.deepEqual(sample_payload.parse(JSON.parse(recheck.payload_json)).checks, [{ watch_ref: f.btc_ref, disposition: "triggered" }]);
    assert.deepEqual(observations(), retained);

    const next = f.start_model_for_tests();
    assert.equal(next.step.input.active_input_ref, recheck.id);
    next.complete_for_tests("Synthetic same-slot Watch reply");
    const replies = f.replies_for_tests();
    assert.equal(replies.length, original_reply ? 2 : 1);
    if (original_reply) assert.deepEqual(replies[0], original_reply);
    assert.equal(f.run(ops.claim_outbox_message, { owner: randomUUID(), now: Date.now() }), null);
    assert_muted(replies.at(-1));

    const next_slot = f.slot + hour;
    t.mock.timers.setTime(next_slot + 11_000);
    f.sample_for_tests(next_slot, "100");
    const new_observation = f.events_for_tests().at(-1);
    assert.ok(new_observation);
    assert.equal(JSON.parse(new_observation.payload_json).slot_ms, next_slot);
    const fresh = f.start_model_for_tests();
    assert.equal(fresh.step.input.active_input_ref, new_observation.id);
    fresh.complete_for_tests("Synthetic next-slot Watch reply");
    const claim = f.claim_reply_for_tests();
    assert.equal(claim.id, f.replies_for_tests().at(-1)?.id);
    assert.equal(f.run(ops.is_outbox_claim_current, { ...claim, source, users: [user_id] }), true);
  });
}

test("a scheduled discussion timer still has an authorized dispatch claim while ordinary reminders are muted", t => {
  const f = start_siblings_for_tests(t);
  f.deliver_for_tests("500");
  assert.equal(f.run(preference_operations.update_preference, { scope: { kind: "session", session_ref: f.session_ref }, request_id: "mute-ordinary",
    change: { action: "set", key: "ordinary_reminders", value: false, expected_version: 0, confirmed: true } }).kind, "applied");
  const proposal = f.command_for_tests({ kind: "arrangement", arrangement: { judgment: "Observe", capital: "Synthetic", risk: "Review" } });
  const decision = z.object({ kind: z.string(), args: z.looseObject({}) }).parse(proposal.approve);
  const { proposal_ref } = f.command_for_tests({ ...decision, args: { ...decision.args, decision: "defer" } });
  const due_at_ms = Date.now() + minute;
  const timer = f.command_for_tests({ kind: "discussion_timer", proposal_ref, due_at_ms, purpose: "Synthetic review", time_zone: "UTC" });
  f.command_for_tests(timer.approve);
  t.mock.timers.setTime(due_at_ms);
  f.advance_for_tests();
  const reminder = f.db.prepare(`SELECT m.id,m.status FROM outbox_messages m JOIN inbox_events e ON m.scope_id=e.scope_id
    AND m.dedupe_key='follow:'||e.id WHERE e.source='core:follow' AND e.payload_json->>'$.kind'='discussion_timer'`).get();
  assert.equal(reminder?.status, "queued");
  const claim = f.claim_reply_for_tests();
  assert.equal(claim.id, reminder?.id);
  assert.equal(f.run(ops.is_outbox_claim_current, { ...claim, source, users: [user_id] }), true);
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
      assert.equal(JSON.parse(reply.content_json).text,
        `Core 已验收盘（UTC）${new Date(f.slot).toISOString()} · BTC 1h\n\n模型分析\nBTC synthetic close only`);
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

const feedback_quote_for_tests = "相同的刺穿少报，收盘没收回来再提醒";
const private_sentence_for_tests = "另一项私有讨论不用于观察";

function insert_feedback_for_tests(db: DatabaseSync, session_ref: string, input_ref: string,
  feedback: { watch_ref: string; expected_revision: number; quote: string }, supersedes_id: string | null = null) {
  const record_ref = randomUUID();
  db.prepare(`INSERT INTO context_records (id,kind,session_id,scope_json,source,revision,supersedes_id,content_json,schema_version,created_at)
    VALUES (?,'memory',?,'{}','agent',?,?,?,1,?)`).run(record_ref, session_ref, supersedes_id ? 2 : 1, supersedes_id,
    JSON.stringify({ input_ref, quote: `${feedback_quote_for_tests}。${private_sentence_for_tests}`,
      content: private_sentence_for_tests, watch_feedback: feedback }), Date.now());
  return record_ref;
}

function get_model_snapshot_for_tests(request_json: string) {
  const request = close_request.parse(JSON.parse(request_json));
  return JSON.parse(request.messages[0].content);
}

function silent_result_for_tests(explanation: string) {
  return { name: "record_input_processing", input: { kind: "done", basis: "Compare the authorized observation",
    outcome: { kind: "no_reply", reason: "already_addressed", explanation } } };
}

function start_feedback_memory_for_tests(t: TestContext, { linked = true, sent = true, http = false } = {}) {
  const directory = mkdtempDisposableSync(join(tmpdir(), "hrafn-feedback-memory-"));
  const f = start_siblings_for_tests(t, Date.UTC(2028, 2, 1), join(directory.path, "session.db"), http ? "http" : "telegram");
  t.after(() => directory.remove());
  const revision = (ref: string) => z.int().parse(f.db.prepare("SELECT revision FROM watches WHERE id=?").get(ref)?.revision);
  const quote = feedback_quote_for_tests;
  if (!http) f.deliver_for_tests("500");
  const input = f.ask_for_tests(quote);
  assert.ok(input?.kind === "accepted");
  const first = f.start_model_for_tests();
  const { outcome } = first.commit_for_tests({ name: "record_memory", input: { target: { kind: "create" },
    sources: [{ kind: "current_input" }], quote, content: quote,
    ...(linked && { watch_feedback: { watch_ref: f.btc_ref, expected_revision: revision(f.btc_ref), quote } }) } });
  assert.equal(outcome.kind, "accepted");
  const memory = z.object({ record_ref: z.uuid(), revision: z.literal(1) }).parse(outcome.value);
  f.start_model_for_tests(f.scope_ref, undefined, first.claim).complete_for_tests("已保存反馈");
  if (!http && sent) assert.match(f.deliver_for_tests("501"), /已保存反馈/);
  t.mock.timers.tick(1);
  const cancel = (watch_ref: string) => ({ name: "cancel_watch", input: { kind: "observation", watch_ref,
    expected_revision: revision(watch_ref), reason: "取消观察" } });
  return { f, memory, input_ref: input.event_ref, cancel, http };
}

function recover_feedback_tool_for_tests(t: TestContext, f: ReturnType<typeof start_siblings_for_tests>,
  turn: ReturnType<typeof f.start_model_for_tests>, tool: { name: string; input: object }) {
  const { model_call_ref, request } = turn.reply_for_tests(tool);
  const invocation = { ...turn.auth, request };
  f.run(ops.register_session_tool, invocation);
  const receipt = f.run(ops.commit_session_tool, invocation);
  assert.equal(receipt.outcome.kind, "accepted", JSON.stringify(receipt.outcome));
  assert.equal(is_model_session_context_current(f.db, f.session_ref, request.host.input_ref, turn.step.model.request_json,
    { model_call_ref: randomUUID(), include_watch_cancellations: true }), false);
  // Core committed the effect, but the worker lost the response before completing the step.
  f.reopen_for_tests();
  t.mock.timers.tick(minute + 1);
  const claim = f.run(ops.claim_scope_work, { scope_ref: f.scope_ref, lease_owner: randomUUID(), lease_ms: minute });
  assert.ok(claim);
  assert.equal(claim.run_ref, turn.claim.run_ref);
  assert.equal(claim.claim_generation, turn.claim.claim_generation + 1);
  const { scope, run_ref, claim_generation } = claim;
  const auth = { ...turn.auth, core_instance: randomUUID() };
  const access = f.run(ops.get_session_access, { ...auth, work: { scope, run_ref, claim_generation } });
  assert.equal(access.allowed, true);
  assert.deepEqual(access.receipts, [receipt]);
  const resumed = f.run(ops.prepare_run_step, { claim, model: { provider: "anthropic", model, access } });
  assert.equal(resumed.kind, "tools");
  assert.equal(resumed.model_call_ref, model_call_ref);
  const host = { ...request.host, claim_generation, core_instance: auth.core_instance };
  assert.deepEqual(f.run(ops.commit_session_tool, { ...auth, request: { ...request, host } }), receipt);
  assert.equal(f.run(ops.record_step_completion, { claim, model_call_ref }), "completed");
  const next = f.start_model_for_tests(f.scope_ref, undefined, claim);
  assert.equal(next.step.input.active_input_ref, request.host.input_ref);
  const context = get_model_snapshot_for_tests(next.step.model.request_json).context;
  assert.equal(context.watch_feedback, undefined);
  assert.equal(context.memory_save_failed, undefined);
  assert.deepEqual(JSON.parse(next.step.model.request_json).messages[2].content,
    [{ type: "tool_result", tool_use_id: "tool-0", content: JSON.stringify(receipt.outcome.value) }]);
  next.complete_for_tests("已处理更新");
  return receipt.outcome.value;
}

for (const [scenario, linked, sent] of [["control", false, false], ["sent", false, true],
  ["linked", true, false], ["linked and sent", true, true]] as const) {
  for (const kind of ["close", "replace"]) test(`Watch feedback Memory ${kind} recovers its own receipt (${scenario})`, t => {
    const { f, memory } = start_feedback_memory_for_tests(t, { linked, sent });
    const quote = kind === "close" ? "撤销少报这条记忆" : "改为每次都提醒";
    assert.equal(f.ask_for_tests(quote)?.kind, "accepted");
    const turn = f.start_model_for_tests();
    const context = get_model_snapshot_for_tests(turn.step.model.request_json).context;
    assert.equal(context.watch_feedback?.[0].feedback[0].record_ref, linked ? memory.record_ref : undefined);
    assert.equal(context.history.at(-1).reply, sent ? "已保存反馈" : null);
    const value = recover_feedback_tool_for_tests(t, f, turn, { name: "record_memory", input: {
      target: { kind, record_ref: memory.record_ref, expected_revision: memory.revision }, sources: [{ kind: "current_input" }],
      quote, ...(kind === "replace" && { content: quote }) } });
    const successors = f.db.prepare("SELECT id record_ref,revision FROM context_records WHERE supersedes_id=?").all(memory.record_ref);
    assert.deepEqual(successors.map(row => ({ ...row })), [value]);
    assert.equal(successors[0]?.revision, 2);
  });
}

function correct_feedback_quote_for_tests({ f, memory, input_ref, http }: ReturnType<typeof start_feedback_memory_for_tests>) {
  const read = () => get_readable_record(f.db, f.session_ref, memory, input_ref);
  const original = JSON.parse(z.string().parse(read()?.content_json)).sources[0];
  const time = { kind: "unknown", reason: "用户订正" };
  const command = { kind: "record_evidence", args: { kind: "correction", reason: "订正反馈原话",
    correction: { kind: "replace", record_ref: original.record_ref, expected_revision: original.revision },
    content: { claim: "撤销少报，每次提醒", sources: [{ kind: "current_input" }], event_time: time, published_time: time,
      acquired_time: time, market: { kind: "not_applicable", reason: "用户订正" },
      verification: { kind: "unverified", limitations: "用户订正" }, assessments: [], dependents: [] } } };
  const correction = f.post_for_tests({ kind: "command", session_ref: f.session_ref, command }, http ? undefined : { channel: "telegram", source,
    user_id, raw: "synthetic", target: { channel: "telegram", chat_id, topic: { kind: "topic", topic_id: "10" } } });
  assert.equal(correction.state, "recorded");
  assert.equal(correction.revision, 2);
  assert.equal(read(), undefined);
  assert.deepEqual(get_input_memory_failure(f.db, input_ref), { saved: 0, failed: 0, unavailable: 1 });
}

test("Watch feedback rejects a queued notification and future use after a user_quote correction", t => {
  const saved = start_feedback_memory_for_tests(t);
  const { f } = saved;
  f.sample_for_tests(f.slot, "101");
  const turn = f.start_model_for_tests();
  assert.equal(get_model_snapshot_for_tests(turn.step.model.request_json).context.watch_feedback[0].feedback[0].quote, feedback_quote_for_tests);
  turn.complete_for_tests("按少报反馈处理");
  const message = f.claim_reply_for_tests();
  assert.match(message.content_json, /按少报反馈处理/);
  const can_send = () => f.run(ops.is_outbox_claim_current, { ...message, source, users: [user_id] });
  assert.equal(can_send(), true);
  t.mock.timers.tick(1);
  correct_feedback_quote_for_tests(saved);
  const queued = can_send();
  t.mock.timers.tick(hour);
  f.sample_for_tests(f.slot + hour, "101");
  const next = f.start_model_for_tests();
  assert.equal(next.step.input.active_input_ref, f.events_for_tests().at(-1)?.id);
  assert.deepEqual({ queued, reused: next.step.model.request_json.includes(feedback_quote_for_tests) }, { queued: false, reused: false });
});

test("Telegram text offers a confirmation card and cannot cancel a Watch directly", t => {
  const { f, cancel } = start_feedback_memory_for_tests(t);
  assert.equal(f.ask_for_tests("取消 BTC 观察")?.kind, "accepted");
  const turn = f.start_model_for_tests();
  const tools = close_request.parse(JSON.parse(turn.step.model.request_json)).tools.map(tool => tool.name);
  assert.ok(tools.includes("get_session_options"));
  assert.ok(tools.includes("present_session_proposal"));
  assert.ok(!tools.includes("cancel_watch"));
  const tool = cancel(f.btc_ref);
  turn.commit_batch_for_tests([tool], ["rejected"]);
  const watch = f.db.prepare("SELECT status,revision FROM watches WHERE id=?").get(f.btc_ref);
  assert.equal(watch?.status, "active");
  assert.equal(watch.revision, tool.input.expected_revision);
});

test("Telegram sender revocation invalidates a Watch feedback receipt and the rest of its batch", t => {
  const { f, memory } = start_feedback_memory_for_tests(t);
  const quote = "撤销少报这条记忆";
  assert.equal(f.ask_for_tests(quote)?.kind, "accepted");
  const turn = f.start_model_for_tests();
  const [first, second] = turn.reply_batch_for_tests([{ name: "record_memory", input: {
    target: { kind: "close", record_ref: memory.record_ref, expected_revision: memory.revision },
    sources: [{ kind: "current_input" }], quote } }, { name: "build_session_context", input: {} }]);
  assert.ok(first && second);
  f.run(ops.register_session_tool, { ...turn.auth, request: first });
  const receipt = f.run(ops.commit_session_tool, { ...turn.auth, request: first });
  assert.equal(receipt.outcome.kind, "accepted");
  assert.deepEqual(turn.access_for_tests().receipts, [receipt]);
  const { scope, run_ref, claim_generation } = turn.claim;
  const revoked = f.run(ops.get_session_access, { ...turn.auth, telegram: { ...turn.auth.telegram, users: ["99"] },
    work: { scope, run_ref, claim_generation } });
  assert.equal(revoked.allowed, false);
  assert.deepEqual(revoked.receipts, []);
  const restored = turn.access_for_tests();
  assert.equal(restored.allowed, false);
  assert.deepEqual(restored.receipts, []);
});

test("HTTP Watch feedback cancellation recovers its own receipt after a restart", t => {
  const { f, cancel } = start_feedback_memory_for_tests(t, { http: true });
  assert.equal(f.ask_for_tests("取消 BTC 观察")?.kind, "accepted");
  const turn = f.start_model_for_tests();
  const tool = cancel(f.btc_ref);
  const value = recover_feedback_tool_for_tests(t, f, turn, tool);
  assert.deepEqual(value, { status: "cancelled", watch_ref: f.btc_ref, revision: tool.input.expected_revision + 1 });
  assert.equal(f.db.prepare("SELECT revision FROM watches WHERE id=?").get(f.btc_ref)?.revision, tool.input.expected_revision + 1);
});

for (const kind of ["close", "cancel"]) test(`Watch feedback ${kind} recovers after a Watch used the feedback`, t => {
  const { f, memory, cancel } = start_feedback_memory_for_tests(t, { http: kind === "cancel" });
  f.sample_for_tests(f.slot, "101");
  f.start_model_for_tests().complete_for_tests("本次收盘需要提醒");
  if (kind === "close") assert.match(f.deliver_for_tests("502"), /本次收盘需要提醒/);
  t.mock.timers.tick(1);
  const quote = kind === "close" ? "撤销少报这条记忆" : "取消 BTC 观察";
  assert.equal(f.ask_for_tests(quote)?.kind, "accepted");
  const turn = f.start_model_for_tests();
  const context = get_model_snapshot_for_tests(turn.step.model.request_json).context;
  const result = context.watch_feedback[0].previous_results[0];
  assert.equal(result.disposition, kind === "cancel" ? "api_available" : "delivered");
  const detail = result.event_detail;
  assert.match(detail.notification, /本次收盘需要提醒/);
  assert.equal(detail.feedback_in_request[0].record_ref, memory.record_ref);
  recover_feedback_tool_for_tests(t, f, turn, kind === "cancel" ? cancel(f.btc_ref) : { name: "record_memory", input: {
    target: { kind, record_ref: memory.record_ref, expected_revision: memory.revision }, sources: [{ kind: "current_input" }], quote } });
});

test("Watch feedback rejects a cancellation from outside the model batch", t => {
  const { f, cancel } = start_feedback_memory_for_tests(t, { http: true });
  assert.equal(f.ask_for_tests("取消 ETH 观察")?.kind, "accepted");
  const turn = f.start_model_for_tests();
  const { request } = turn.reply_for_tests(cancel(f.eth_ref));
  f.run(ops.register_session_tool, { ...turn.auth, request });
  f.cancel_for_tests(f.btc_ref);
  assert.equal(turn.access_for_tests().allowed, false);
  assert.equal(f.db.prepare("SELECT status FROM watches WHERE id=?").get(f.eth_ref)?.status, "active");
});

for (const change of ["source correction", "revocation of API access"]) {
  test(`Watch feedback stops the second cancellation after ${change}`, t => {
    const saved = start_feedback_memory_for_tests(t, { http: true });
    const { f, cancel } = saved;
    assert.equal(f.ask_for_tests("取消 BTC 和 ETH 观察")?.kind, "accepted");
    const turn = f.start_model_for_tests();
    const [first, second] = turn.reply_batch_for_tests([cancel(f.btc_ref), cancel(f.eth_ref)]);
    assert.ok(first && second);
    f.run(ops.register_session_tool, { ...turn.auth, request: first });
    const receipt = f.run(ops.commit_session_tool, { ...turn.auth, request: first });
    assert.equal(receipt.outcome.kind, "accepted");
    assert.deepEqual(turn.access_for_tests().receipts, [receipt]);
    assert.equal(f.db.prepare("SELECT status FROM watches WHERE id=?").get(f.btc_ref)?.status, "cancelled");
    if (change === "source correction") correct_feedback_quote_for_tests(saved);
    else {
      const { scope, run_ref, claim_generation } = turn.claim;
      const revoked = f.run(ops.get_session_access, { ...turn.auth, api_enabled: false,
        work: { scope, run_ref, claim_generation } });
      assert.equal(revoked.allowed, false);
      assert.deepEqual(revoked.receipts, []);
    }
    const access = turn.access_for_tests();
    assert.equal(access.allowed, false);
    assert.deepEqual(access.receipts, []);
    assert.equal(f.db.prepare("SELECT status FROM watches WHERE id=?").get(f.eth_ref)?.status, "active");
  });
}

test("Watch feedback on the first cancellation preserves the second cancellation in the same batch", t => {
  const { f, cancel } = start_feedback_memory_for_tests(t, { http: true });
  assert.equal(f.ask_for_tests("取消 BTC 和 ETH 观察")?.kind, "accepted");
  const turn = f.start_model_for_tests();
  turn.commit_batch_for_tests([cancel(f.btc_ref), cancel(f.eth_ref)], ["accepted", "accepted"]);
  assert.deepEqual(f.db.prepare("SELECT status FROM watches").all().map(row => row.status), ["cancelled", "cancelled"]);
  f.start_model_for_tests(f.scope_ref, undefined, turn.claim).complete_for_tests("已取消两项观察");
});

test("Watch uses only per-observation feedback and outcomes across eight turns and a database reopen", t => {
  const directory = mkdtempDisposableSync(join(tmpdir(), "hrafn-watch-feedback-"));
  const f = start_siblings_for_tests(t, Date.UTC(2028, 2, 1), join(directory.path, "session.db"));
  t.after(() => directory.remove());
  f.deliver_for_tests("500");
  const same_market = f.register_for_tests({ ...btc, purpose: "A different BTC Watch" });
  f.sample_for_tests(f.slot - minute, "99");
  f.sample_for_tests(f.slot, "101");
  const initial = f.start_model_for_tests();
  assert.equal(get_model_snapshot_for_tests(initial.step.model.request_json).context.watch_feedback, undefined);
  initial.complete_for_tests("首次通知，BTC 盘中刺穿后收回。");
  assert.match(f.deliver_for_tests("501"), /首次通知/);

  t.mock.timers.setTime(f.slot + minute);
  const feedback_input = f.ask_for_tests(`${feedback_quote_for_tests}。${private_sentence_for_tests}`);
  assert.ok(feedback_input?.kind === "accepted");
  const input_ref = feedback_input.event_ref;
  const expected_revision = z.int().parse(f.db.prepare("SELECT revision FROM watches WHERE id=?").get(f.btc_ref)?.revision);
  const feedback = { watch_ref: f.btc_ref, expected_revision, quote: feedback_quote_for_tests };
  assert.equal(is_watch_feedback_allowed(f.db, f.session_ref, input_ref, feedback), true);
  assert.equal(is_watch_feedback_allowed(f.db, f.session_ref, input_ref, { ...feedback, expected_revision: expected_revision - 1 }), false);
  assert.equal(is_watch_feedback_allowed(f.db, f.session_ref, input_ref, { ...feedback, quote: "虚构的原话" }), false);
  const record_ref = insert_feedback_for_tests(f.db, f.session_ref, input_ref, feedback);
  f.start_model_for_tests().complete_for_tests(silent_result_for_tests("收到观察反馈"));
  const non_owner = f.ask_for_tests(feedback_quote_for_tests, "99");
  assert.ok(non_owner?.kind === "accepted");
  assert.equal(is_watch_feedback_allowed(f.db, f.session_ref, non_owner.event_ref, feedback), false);
  insert_feedback_for_tests(f.db, f.session_ref, non_owner.event_ref, { ...feedback, quote: "收盘没收回来再提醒" });
  const other_sender = f.start_model_for_tests(f.scope_ref, [user_id, "99"]);
  assert.equal(get_model_snapshot_for_tests(other_sender.step.model.request_json).context.watch_feedback, undefined);
  other_sender.complete_for_tests(silent_result_for_tests("夹具略过另一发言者"));
  const pending_inputs = new Set([input_ref, non_owner.event_ref]);
  for (let index = 0; index < 8; index++) {
    const input = f.ask_for_tests(`无关对话 ${index + 1}`);
    assert.ok(input?.kind === "accepted");
    pending_inputs.add(input.event_ref);
    f.start_model_for_tests().complete_for_tests(silent_result_for_tests("无关对话已处理"));
  }
  f.reopen_for_tests();
  function sample(at: number, close = "102") {
    t.mock.timers.setTime(at + 11_000);
    f.sample_for_tests(at, "101", undefined, close);
    return f.start_model_for_tests();
  }
  for (const index of [1, 2]) {
    const repeated = sample(f.slot + index * hour);
    const request = get_model_snapshot_for_tests(repeated.step.model.request_json);
    const relevant = request.context.watch_feedback.find((entry: { watch_ref: string }) => entry.watch_ref === f.btc_ref);
    const sibling = request.context.watch_feedback.find((entry: { watch_ref: string }) => entry.watch_ref === same_market);
    const check = request.inputs[0].event.checks.find((entry: { watch_ref: string }) => entry.watch_ref === f.btc_ref);
    assert.equal(relevant.check_ref, check.record_ref);
    assert.deepEqual(relevant.feedback, [{ record_ref, revision: 1, input_ref, quote: feedback_quote_for_tests }]);
    assert.deepEqual(sibling.feedback, []);
    assert.equal(relevant.previous_results.some((result: { disposition: string }) => result.disposition === "delivered"), true);
    assert.doesNotMatch(repeated.step.model.request_json, new RegExp(private_sentence_for_tests));
    assert.equal(get_readable_record(f.db, f.session_ref, { record_ref, revision: 1 },
      z.uuid().parse(repeated.step.input.active_input_ref)), undefined);
    repeated.complete_for_tests(silent_result_for_tests("盘中刺穿后收回，和前次一样"));
  }
  assert.equal(f.replies_for_tests().length, 1);

  const counterevidence = sample(f.slot + 3 * hour, "99.5");
  const latest = get_model_snapshot_for_tests(counterevidence.step.model.request_json);
  const relevant = latest.context.watch_feedback.find((entry: { watch_ref: string }) => entry.watch_ref === f.btc_ref);
  assert.deepEqual(relevant.previous_results.map((result: { disposition: string }) => result.disposition), ["no_reply", "no_reply", "delivered"]);
  assert.equal(latest.inputs[0].event.checks.find((entry: { watch_ref: string }) => entry.watch_ref === f.btc_ref).sample.candles[0].close, "99.5");
  counterevidence.complete_for_tests("新反证，BTC 收在 100 下方。");
  const latest_ref = z.uuid().parse(counterevidence.step.input.active_input_ref);
  assert.equal(is_model_session_context_current(f.db, f.session_ref, latest_ref, counterevidence.step.model.request_json,
    { model_call_ref: counterevidence.step.model_call_ref }), true);
  assert.equal(pending_inputs.size, 10);
  while (pending_inputs.size) {
    const pending = f.claim_reply_for_tests();
    const { text, recovery } = JSON.parse(pending.content_json);
    assert.match(text, /等前面的消息处理完.*放弃这条消息/);
    assert.equal(recovery.kind, "withdraw_text");
    assert.ok(pending_inputs.delete(recovery.input_ref));
    assert.equal(f.run(ops.is_outbox_claim_current, { ...pending, source, users: [user_id, "99"] }), false);
    f.run(ops.record_outbox_outcome, { ...pending, now: Date.now(), outcome: { kind: "cancelled" } });
  }
  const message = f.claim_reply_for_tests();
  assert.match(message.content_json, /新反证/);
  assert.equal(f.run(ops.is_outbox_claim_current, { ...message, source, users: [user_id] }), true);
  f.run(ops.record_outbox_outcome, { ...message, now: Date.now(), outcome: { kind: "sent", remote_id: "502" } });

  t.mock.timers.setTime(Date.now() + 1_000);
  assert.equal(f.ask_for_tests("为什么这次又提醒？")?.kind, "accepted");
  const follow_up = f.start_model_for_tests();
  const asked = get_model_snapshot_for_tests(follow_up.step.model.request_json);
  const recall = asked.context.watch_feedback.find((entry: { watch_ref: string }) => entry.watch_ref === f.btc_ref);
  assert.match(recall.previous_results[0].event_detail.notification, /BTC 收在 100 下方/);
  assert.deepEqual(recall.previous_results[0].event_detail.feedback_in_request, relevant.feedback);
  assert.equal(recall.previous_results[1].event_detail.explanation, "盘中刺穿后收回，和前次一样");
  const question_ref = z.uuid().parse(follow_up.step.input.active_input_ref);
  assert.equal(is_model_session_context_current(f.db, f.session_ref, question_ref, follow_up.step.model.request_json), true);
  insert_feedback_for_tests(f.db, f.session_ref, input_ref, feedback, record_ref);
  assert.equal(is_model_session_context_current(f.db, f.session_ref, question_ref, follow_up.step.model.request_json), false);
});

test("Watch feedback fails closed on a different route and durable Telegram sender revocation", t => {
  const f = start_siblings_for_tests(t);
  const { session_ref, scope_ref } = f;
  const input = f.ask_for_tests(feedback_quote_for_tests);
  assert.ok(input?.kind === "accepted");
  const expected_revision = z.int().parse(f.db.prepare("SELECT revision FROM watches WHERE id=?").get(f.btc_ref)?.revision);
  const feedback = { watch_ref: f.btc_ref, expected_revision, quote: feedback_quote_for_tests };
  const record_ref = insert_feedback_for_tests(f.db, session_ref, input.event_ref, feedback);
  f.start_model_for_tests().complete_for_tests(silent_result_for_tests("收到反馈"));
  f.sample_for_tests(f.slot, "101");
  const model_step = f.start_model_for_tests();
  const { model: { request_json }, model_call_ref } = model_step.step;
  const active_input_ref = z.uuid().parse(model_step.step.input.active_input_ref);
  const is_current = () => is_model_session_context_current(f.db, session_ref, active_input_ref, request_json, { model_call_ref });
  assert.match(request_json, new RegExp(record_ref));
  assert.equal(is_current(), true);
  const route_json = String(f.db.prepare("SELECT route_json FROM trading_sessions WHERE id=?").get(session_ref)?.route_json);
  const route = f.db.prepare("UPDATE trading_sessions SET route_json=? WHERE id=?");
  route.run(JSON.stringify({ channel: "telegram", chat_id, topic: { kind: "topic", topic_id: "11" } }), session_ref);
  assert.equal(is_current(), false);
  assert.equal(build_session_context(f.db, session_ref, scope_ref, active_input_ref).watch_feedback, undefined);
  assert.equal(is_watch_feedback_allowed(f.db, session_ref, input.event_ref, feedback), false);
  route.run(route_json, session_ref);
  assert.equal(is_current(), true);
  f.db.prepare(`INSERT INTO telegram_config_changes (version,expected_version,request_id,fingerprint,operation_json,
    settings_json,changed_at,apply_state) VALUES (1,0,?,?,'{"action":"allow","users":["99"],"chats":["-9"]}',?,?,'applied')`)
    .run(randomUUID(), "0".repeat(64), JSON.stringify({ enabled: true, bot_id: "7", credential_ref: randomUUID(),
      api_base: "https://api.telegram.org", users: ["99"], chats: [chat_id] }), Date.now());
  assert.equal(is_current(), false);
  assert.equal(build_session_context(f.db, session_ref, scope_ref, active_input_ref).watch_feedback, undefined);
  assert.equal(model_step.access_for_tests().allowed, false);
});

test("a delivered fixed observation can be discussed through its original follow_up_ref", t => {
  const f = start_siblings_for_tests(t);
  f.deliver_for_tests("500");
  const registered = f.register_for_tests({ purpose: "合成复查", condition: "复查条件",
    trigger: { kind: "review", due_at_ms: Date.now(), interval_ms: minute } });
  f.advance_for_tests();
  const reminder = f.deliver_for_tests("501");
  assert.match(reminder, /计划复查.*合成复查.*复查条件/);
  assert.match(reminder, /定时或条件提醒.*直接回复这条消息.*继续讨论/);
  const follow_up_ref = z.uuid().parse(f.db.prepare("SELECT id FROM inbox_events WHERE source='core:follow'").get()?.id);
  const origin = { channel: "telegram" as const, source, user_id, raw: "synthetic",
    target: { channel: "telegram" as const, chat_id, topic: { kind: "topic" as const, topic_id: "10" } } };
  const discussed = f.post_for_tests({ kind: "command", session_ref: f.session_ref,
    command: { kind: "discuss", text: feedback_quote_for_tests, branches: [private_sentence_for_tests], follow_up_ref } }, origin);
  assert.equal(discussed.state, "discussed");
  const reply = f.run(ops.record_topic_text, { source_event_id: randomUUID(), received_at: Date.now(), target: origin.target,
    authorization: { scope_ref: f.scope_ref, source, principal: { kind: "user", id: user_id } },
    text: "复查后我怎么说的？", reply: { kind: "bot_message", bot_source: source, message_id: "501" } });
  assert.equal(reply?.kind, "accepted");
  const model_step = f.start_model_for_tests();
  const { inputs, context } = get_model_snapshot_for_tests(model_step.step.model.request_json);
  assert.equal(inputs[0].reminder.input_ref, follow_up_ref);
  assert.equal(inputs[0].reminder.text, reminder);
  assert.deepEqual(context.watch_feedback, [{ watch_ref: registered, system_version_ref: f.draft.system_version_ref,
    feedback: [{ record_ref: discussed.record_ref, revision: 1, input_ref: discussed.input_ref,
      quote: feedback_quote_for_tests, follow_up_ref }], previous_results: [] }]);
  model_step.complete_for_tests(silent_result_for_tests("复查追问已处理"));
  t.mock.timers.tick(minute);
  f.advance_for_tests();
  const next = f.start_model_for_tests();
  const snapshot = get_model_snapshot_for_tests(next.step.model.request_json);
  assert.equal(snapshot.inputs[0].event.watch_ref, registered);
  assert.deepEqual(snapshot.context.watch_feedback, context.watch_feedback);
  assert.doesNotMatch(next.step.model.request_json, new RegExp(private_sentence_for_tests));
  next.complete_for_tests(silent_result_for_tests("固定提醒已由 Core 处理"));
});

test("HTTP Watch associates only the discussion body and distinguishes muted from available notifications", t => {
  const f = start_siblings_for_tests(t);
  const http = f.create_session_for_tests(null);
  const { scope_ref, draft: { scope: { session_ref } } } = http;
  const watch_ref = f.register_for_tests(btc, http);
  const expected_revision = z.int().parse(f.db.prepare("SELECT revision FROM watches WHERE id=?").get(watch_ref)?.revision);
  const quote = "这条观察每次都提醒我";
  const encoded = discussion_input_prefix + JSON.stringify({ text: quote, discussion: { venue: "hyperliquid", network: "MAINNET",
    instrument: "BTC", instrument_type: "perpetual", interval: "1h", as_of_ms: f.slot,
    annotations: [{ kind: "horizontal_line", start_ms: f.slot - hour, price: "100" }] } });
  const input = f.run(ops.record_inbound_event, { received_at: Date.now(), authorization: { source: "http", scope_ref, principal: api_principal },
    event: { source_event_id: randomUUID(), kind: "user_message", payload_json: JSON.stringify({ text: encoded }) } });
  assert.equal(input.kind, "accepted");
  const feedback = { watch_ref, expected_revision, quote };
  assert.equal(is_watch_feedback_allowed(f.db, session_ref, input.event_ref, feedback), true);
  assert.equal(is_watch_feedback_allowed(f.db, session_ref, input.event_ref, { ...feedback, quote: "horizontal_line" }), false);
  insert_feedback_for_tests(f.db, session_ref, input.event_ref, feedback);
  f.start_model_for_tests(scope_ref).complete_for_tests(silent_result_for_tests("收到每次报告的反馈"));
  function set_reminders(value: boolean, expected_version: number) {
    assert.equal(f.run(preference_operations.update_preference, { scope: { kind: "session", session_ref },
      request_id: randomUUID(), change: { action: "set", key: "ordinary_reminders", value, expected_version, confirmed: true } }).kind, "applied");
  }
  f.sample_for_tests(f.slot, "101");
  const first = f.start_model_for_tests(scope_ref);
  const snapshot = get_model_snapshot_for_tests(first.step.model.request_json);
  assert.equal(snapshot.context.watch_feedback[0].feedback[0].quote, quote);
  assert.doesNotMatch(JSON.stringify(snapshot.context.watch_feedback), /horizontal_line|另一项私有讨论/);
  first.complete_for_tests("可查询的 HTTP 通知");
  set_reminders(false, 0);
  t.mock.timers.setTime(f.slot + hour + 11_000);
  f.sample_for_tests(f.slot + hour, "101");
  f.start_model_for_tests(scope_ref).complete_for_tests("被通道静音的草稿");
  set_reminders(true, 1);
  t.mock.timers.setTime(f.slot + 2 * hour + 11_000);
  f.sample_for_tests(f.slot + 2 * hour, "101");
  const next = f.start_model_for_tests(scope_ref);
  const latest = get_model_snapshot_for_tests(next.step.model.request_json);
  assert.deepEqual(latest.context.watch_feedback[0].previous_results.map((result: { disposition: string }) => result.disposition),
    ["muted", "api_available"]);
  assert.doesNotMatch(next.step.model.request_json, /被通道静音的草稿/);
});

for (const missing of [false, true]) {
  test(`Personal scopes the latest confirmed check to its own market and preserves gaps (missing=${missing})`, t => {
    const f = start_siblings_for_tests(t, 1_800_000_000_000, ":memory:", "http");
    f.run(ops.ensure_general_scope, Date.now());
    const scope_ref = z.uuid().parse(f.db.prepare("SELECT id FROM conversation_scopes WHERE kind='general'").get()?.id);
    const question = f.run(ops.record_inbound_event, { received_at: Date.now(),
      authorization: { source: "http", scope_ref, principal: api_principal },
      event: { source_event_id: randomUUID(), kind: "user_message", payload_json: JSON.stringify({ text: "上次看到什么？" }) } });
    assert.equal(question.kind, "accepted");
    const read = () => get_personal_watch_summary(f.db, question.event_ref)!;
    assert.ok(read().observations.every(entry => !entry.last_check));
    f.sample_for_tests(f.slot, "99", missing ? "1h" : undefined, "102.500");
    const summary = read();
    const btc = summary.observations.find(w => w.watch_ref === f.btc_ref)?.last_check;
    const eth = summary.observations.find(w => w.watch_ref === f.eth_ref)?.last_check;
    const at = { as_of_ms: f.slot, checked_at_ms: f.slot + 11_000 };
    assert.deepEqual(btc, missing ? { ...at, skipped_slots: 0, kind: "unknown", reason: "no_fresh_data" }
      : { ...at, skipped_slots: 0, kind: "close", source_time_ms: f.slot, price: "102.500", disposition: "triggered" });
    assert.deepEqual(eth, { ...at, skipped_slots: 1, kind: "best_bid", source_time_ms: f.slot, price: "99", disposition: "baseline" });
    assert.doesNotMatch(JSON.stringify(summary), /synthetic (ETH|BTC)|purpose|condition|account_id|volume|previous_candles|delivered/);
    const saved = JSON.stringify({ messages: [{ role: "user", content: JSON.stringify({ watch_summary: summary,
      active: true, input_ref: question.event_ref }) }] });
    assert.ok(personal_context_current(f.db, question.event_ref, saved));
    t.mock.timers.setTime(f.slot + minute + 11_000);
    f.sample_for_tests(f.slot + minute, "98");
    const newer = read().observations.find(w => w.watch_ref === f.eth_ref);
    assert.equal(newer?.revision, summary.observations.find(w => w.watch_ref === f.eth_ref)?.revision);
    assert.partialDeepStrictEqual(newer?.last_check, { price: "98", disposition: "no_crossing", skipped_slots: 0 });
    assert.ok(personal_context_current(f.db, question.event_ref, saved), "a newer bid does not revoke a valid historical sample");
    assert.ok(!personal_context_current(f.db, question.event_ref, saved.replace('\\"99\\"', '\\"19\\"')));
    assert.deepEqual(read().observations.find(w => w.watch_ref === f.btc_ref)?.last_check, btc);
  });
}

test("Personal sees only authorized Desktop market observations and a stale request loses access after cancellation", t => {
  const f = start_siblings_for_tests(t, 1_800_000_000_000, ":memory:", "http");
  f.run(ops.ensure_general_scope, Date.now());
  const scope_ref = z.uuid().parse(f.db.prepare("SELECT id FROM conversation_scopes WHERE kind='general'").get()?.id);
  const question = f.run(ops.record_inbound_event, { received_at: Date.now(),
    authorization: { source: "http", scope_ref, principal: api_principal },
    event: { source_event_id: randomUUID(), kind: "user_message", payload_json: JSON.stringify({ text: "哪些观察还在跟进？" }) } });
  assert.equal(question.kind, "accepted");
  const claim = f.run(ops.claim_scope_work, { scope_ref, lease_owner: randomUUID(), lease_ms: 60_000 });
  assert.ok(claim);
  const work = { scope: claim.scope, run_ref: claim.run_ref, claim_generation: claim.claim_generation };
  const access = f.run(ops.get_general_access, { api_enabled: true, telegram: null, work });
  const rows = access.watch_summary?.observations;
  assert.ok(rows);
  assert.deepEqual(new Set(rows.map(w => w.watch_ref)), new Set([f.btc_ref, f.eth_ref]));
  assert.ok(rows.every(w => w.status === "active" && w.session === "Synthetic market watch"));
  const step = f.run(ops.prepare_run_step, { claim, model: { provider: "anthropic", model, access } });
  assert.equal(step.kind, "model");
  const saved = step.model.request_json;
  assert.ok(saved.includes(f.btc_ref) && saved.includes(f.eth_ref));
  assert.doesNotMatch(saved, /synthetic BTC close|Synthetic context|synthetic ETH close/);
  assert.ok(personal_context_current(f.db, question.event_ref, saved));
  f.cancel_for_tests(f.eth_ref);
  assert.equal(personal_context_current(f.db, question.event_ref, saved), false);
  assert.deepEqual(get_personal_watch_summary(f.db, question.event_ref)?.observations.map(w => w.watch_ref), [f.btc_ref]);
  const other = f.create_session_for_tests(null);
  for (let i = 0; i < 12; i++) f.register_for_tests({ purpose: `private note ${i}`,
    trigger: { kind: "price_cross", price: `${48000 + i}`, instrument: "BTC", direction: "down", cooldown_ms: 0 } }, other);
  const capped = get_personal_watch_summary(f.db, question.event_ref);
  assert.equal(capped?.observations.length, 12);
  assert.equal(capped?.more, true);
  assert.doesNotMatch(JSON.stringify(capped), /private note/);
});

for (const channel of ["http", "telegram"] as const) {
  test(`Desktop returns to the exact submitted line after only the adjusted Watch crosses and Core reopens (${channel})`,
    t => check_desktop_watch_origin_for_tests(t, channel));
}

function check_desktop_watch_origin_for_tests(t: TestContext, channel: "http" | "telegram") {
  using directory = mkdtempDisposableSync(join(tmpdir(), "chart-watch-"));
  const f = start_siblings_for_tests(t, 1_800_000_000_000, join(directory.path, "watch.sqlite"), channel);
  if (channel === "telegram") assert.match(f.deliver_for_tests("570"), /已建立 Synthetic market watch/);
  f.cancel_for_tests(f.btc_ref);
  f.cancel_for_tests(f.eth_ref);
  const { scope_ref, session_ref, slot } = f;
  function submit_line_for_tests(price: string, prices: string[], instrument = "BTC") {
    const discussion = { venue: "hyperliquid", network: "MAINNET", instrument_type: "perpetual", instrument,
      interval: "15m", as_of_ms: slot, annotations: prices.map((price, index) => ({ kind: "horizontal_line",
        start_ms: slot - (index + 1) * hour, price })) };
    const text = discussion_input_prefix + JSON.stringify({ text: "按买一价下穿这条线提醒我", discussion });
    const input = f.run(ops.record_inbound_event, { received_at: Date.now(),
      authorization: { source: "http", scope_ref, principal: api_principal },
      event: { source_event_id: randomUUID(), kind: "user_message", payload_json: JSON.stringify({ text }) } });
    assert.equal(input.kind, "accepted");
    const turn = f.start_model_for_tests();
    const registration = turn.commit_for_tests({ name: "register_watch", input: { kind: "create", draft: {
      kind: "observation", purpose: "回看支撑判断", trigger: { kind: "price_cross", price, instrument: "BTC", direction: "down", cooldown_ms: 0 },
    } } }).outcome;
    assert.equal(registration.kind, "accepted");
    f.start_model_for_tests(scope_ref, [user_id], turn.claim).complete_for_tests("已提交登记，等待行情。");
    const { watch_ref } = z.object({ watch_ref: z.uuid() }).parse(registration.value);
    const pending = f.run(registration_operations.list_pending_watches, undefined).find(w => w.watch_ref === watch_ref);
    assert.ok(pending);
    assert.ok(f.run(registration_operations.record_registration, { ...pending, now: Date.now(), market_watch: true }));
    return { watch_ref, event_ref: input.event_ref };
  }
  const original = submit_line_for_tests("48641", ["48641"]);
  const edited = submit_line_for_tests("48816", ["48641", "48816"]);
  const ambiguous = submit_line_for_tests("48001", ["48001", "48001"]);
  const foreign = submit_line_for_tests("48002", ["48002"], "ETH");
  const unrelated = submit_line_for_tests("48003", ["48004"]);
  const personal = { source, chat_id, user_id };
  function page_for_tests(binding: typeof personal | null = channel === "telegram" ? personal : null) {
    const page = f.run(ops.get_session_history_page, { session_ref, limit: 100, desktop: true, ...(binding && { personal: binding }) });
    assert.equal(page.kind, "page");
    return page.body;
  }
  const level = { instrument: "BTC", interval: "15m", price: "48816", direction: "down", annotation_index: 1,
    as_of_ms: slot, start_ms: slot - 2 * hour };
  const watches = page_for_tests().watches;
  const watch = (ref: string) => watches.find(row => row.watch_ref === ref);
  assert.deepEqual(watch(edited.watch_ref)?.chart_line, level);
  assert.equal(z.object({ event_ref: z.uuid() }).parse(watch(edited.watch_ref)?.origin).event_ref, edited.event_ref);
  for (const ref of [ambiguous, foreign, unrelated]) assert.equal(watch(ref.watch_ref)?.chart_line, undefined);
  function sample_for_tests(n: number, bid: string) {
    t.mock.timers.setTime(slot + n * minute + 11_000);
    f.sample_for_tests(slot + n * minute, bid);
  }
  sample_for_tests(1, "48900");
  assert.equal(f.events_for_tests().length, 0);
  f.reopen_for_tests();
  sample_for_tests(2, "48816");
  assert.equal(f.events_for_tests().length, 1);
  const checks = sample_payload.parse(JSON.parse(f.events_for_tests()[0]!.payload_json)).checks;
  assert.deepEqual(checks.filter(c => c.disposition === "triggered").map(c => c.watch_ref), [edited.watch_ref]);
  assert.equal(checks.find(c => c.watch_ref === original.watch_ref)?.disposition, "no_crossing");
  f.run(ops.ensure_general_scope, Date.now());
  const general = z.uuid().parse(f.db.prepare("SELECT id FROM conversation_scopes WHERE kind='general'").get()?.id);
  const ask = f.run(ops.record_inbound_event, { received_at: Date.now(),
    authorization: { source: "http", scope_ref: general, principal: api_principal },
    event: { source_event_id: randomUUID(), kind: "user_message", payload_json: JSON.stringify({ text: "提醒送到了吗？" }) } });
  assert.equal(ask.kind, "accepted");
  const read = () => get_personal_watch_summary(f.db, ask.event_ref)!;
  const request = () => JSON.stringify({ messages: [{ role: "user", content: JSON.stringify({ active: true,
    input_ref: ask.event_ref, watch_summary: read() }) }] });
  const pending = request();
  assert.doesNotMatch(pending, /http_available_at_ms/);
  f.start_model_for_tests().complete_for_tests("调整后的水平线被触及。");
  assert.ok(personal_context_current(f.db, ask.event_ref, pending));
  if (channel === "http") {
    const entries = read().observations.filter(w => w.last_check && "http_available_at_ms" in w.last_check);
    assert.deepEqual(entries.map(w => w.watch_ref), [edited.watch_ref]);
    assert.partialDeepStrictEqual(entries[0]?.last_check, { http_available_at_ms: Date.now(), price: "48816", disposition: "triggered" });
    assert.doesNotMatch(request(), /调整后的水平线被触及|回看支撑判断/);
    assert.ok(personal_context_current(f.db, ask.event_ref, request()));
  }
  if (channel === "telegram") {
    const replies = f.replies_for_tests();
    assert.equal(replies.length, 1);
    assert.deepEqual(JSON.parse(z.string().parse(replies[0]!.target_snapshot_json)),
      { channel: "telegram", chat_id, topic: { kind: "topic", topic_id: "10" } });
    assert.equal(page_for_tests().follow_up.length, 0, "pending Telegram delivery");
    assert.match(f.deliver_for_tests("571"), /调整后的水平线被触及/);
    assert.doesNotMatch(request(), /http_available_at_ms|调整后的水平线被触及/);
    const facts = page_for_tests().follow_up;
    assert.equal(facts.length, 1);
    const published = z.object({ text: z.string(), event: z.object({ checks: z.array(z.object({ watch_ref: z.uuid(),
      sample: z.object({ price: z.string() }) })), sources: z.array(z.object({ event_ref: z.uuid() })) }) }).parse(facts[0]);
    assert.match(published.text, /BTC 买一价 48816/);
    assert.doesNotMatch(JSON.stringify(facts), /调整后的水平线被触及|chart_drawings/);
    assert.deepEqual(published.event.checks, [{ watch_ref: edited.watch_ref, sample: { price: "48816" } }]);
    assert.deepEqual(published.event.sources, [{ event_ref: edited.event_ref }]);
    for (const other of [null, { ...personal, user_id: "9" }, { ...personal, chat_id: "-8" }, { ...personal, source: "telegram:8" }]) {
      assert.deepEqual(page_for_tests(other).follow_up, []);
    }
    assert.deepEqual(f.run(ops.get_session_history, session_ref)?.follow_up, []);
  }
  sample_for_tests(3, "48810");
  f.reopen_for_tests();
  assert.equal(f.events_for_tests().length, 1);
  assert.equal(f.replies_for_tests().length, 1);
  assert.equal(page_for_tests().follow_up.length, 1);
  assert.deepEqual(page_for_tests().watches.find(w => w.watch_ref === edited.watch_ref)?.chart_line, level);
  assert.equal(f.db.prepare("SELECT count(*) n FROM order_attempts").get()?.n, 0);
}

test("Desktop shows original, revised and closed memory receipts with bidirectional message links", t => {
  const f = start_siblings_for_tests(t);
  const session_ref = z.uuid().parse(f.post_for_tests({ kind: "create", args: { name: "Desktop evidence projection" } }).session_ref);
  const scope_ref = z.uuid().parse(f.db.prepare("SELECT id FROM conversation_scopes WHERE session_id=?").get(session_ref)?.id);
  const command = (command: object) => f.post_for_tests({ kind: "command", session_ref, command });
  const proposal = command({ kind: "system_version", content: { trading_logic: "Synthetic logic",
    entry_exit_conditions: "Synthetic rules", position_management: "Synthetic exposure" } });
  z.uuid().parse(command(z.looseObject({}).parse(proposal.approve)).version_ref);
  const post_text = (request_id: string, text: string) => f.run(ops.record_inbound_event, {
    authorization: { scope_ref, source: "http", principal: api_principal },
    event: { source_event_id: request_id, kind: "user_message", payload_json: JSON.stringify({ text }) }, received_at: Date.now(),
  });
  const rows = ["小时收盘后再提醒", "改成四小时收盘再提醒", "关闭这条提醒偏好"];
  const events: string[] = [];
  let ref: string | undefined;
  for (const [index, quote] of rows.entries()) {
    t.mock.timers.tick(1);
    const event = post_text(randomUUID(), quote);
    assert.equal(event.kind, "accepted");
    events.push(event.event_ref);
    const turn = f.start_model_for_tests(scope_ref);
    const target = ref ? { kind: index === 1 ? "replace" : "close", record_ref: ref, expected_revision: index } : { kind: "create" };
    const result = turn.commit_for_tests({ name: "record_memory", input: { target, quote,
      sources: [{ kind: "current_input" }], ...(index < 2 && { content: quote }) } }).outcome;
    assert.equal(result.kind, "accepted");
    ref = z.object({ record_ref: z.uuid() }).parse(result.value).record_ref;
    f.start_model_for_tests(scope_ref, [user_id], turn.claim).complete_for_tests("已记录。");
    if (index >= 1 && process.env.HRAFN_REPLAY_MEMORY_PAGES === "1") {
      const projection = f.run(ops.get_session_messages, { session_ref, limit: 50 });
      assert.ok(projection && projection !== "item_too_large");
      const messages = events.map(event => projection.messages.find(row => row.event_ref === event));
      console.log("HRAFN_REPLAY_PAGE " + Buffer.from(JSON.stringify(messages)).toString("base64"));
    }
  }
  const page = f.run(ops.get_session_messages, { session_ref, limit: 50 });
  assert.ok(page && page !== "item_too_large");
  for (const [index, event] of events.entries()) {
    const memory: import("../../src/contracts/session-dialogue.js").DialogueMemory | undefined =
      page.messages.find(row => row.event_ref === event)?.evidence?.memories?.[0];
    assert.equal(memory?.quote, rows[index]);
    assert.equal(memory?.state, index === 2 ? "closed" : "revised");
    assert.equal(memory?.revision, index+1);
    assert.equal(memory?.previous?.event_ref, events[index-1]);
    assert.equal(memory?.successor?.event_ref, events[index+1]);
  }
});

test("Desktop reads committed Memory receipts, original HTTP publication and authorized Watch checks", t => {
  const f = start_siblings_for_tests(t);
  const session_ref = z.uuid().parse(f.post_for_tests({ kind: "create", args: { name: "Desktop evidence projection" } }).session_ref);
  const scope_ref = z.uuid().parse(f.db.prepare("SELECT id FROM conversation_scopes WHERE session_id=?").get(session_ref)?.id);
  const command = (command: object) => f.post_for_tests({ kind: "command", session_ref, command });
  const proposal = command({ kind: "system_version", content: { trading_logic: "Synthetic logic",
    entry_exit_conditions: "Synthetic rules", position_management: "Synthetic exposure" } });
  const version_ref = z.uuid().parse(command(z.looseObject({}).parse(proposal.approve)).version_ref);
  const post_text = (request_id: string, text: string) => f.run(ops.record_inbound_event, {
    authorization: { scope_ref, source: "http", principal: api_principal },
    event: { source_event_id: request_id, kind: "user_message", payload_json: JSON.stringify({ text }) }, received_at: Date.now(),
  });
  const prior = post_text(randomUUID(), "Synthetic prior evidence");
  assert.equal(prior.kind, "accepted");
  const prior_turn = f.start_model_for_tests(scope_ref);
  const unknown = { kind: "unknown", reason: "Synthetic fixture" };
  const prior_receipt = prior_turn.commit_for_tests({ name: "record_evidence", input: { kind: "evidence", content: {
    claim: "Synthetic prior evidence", sources: [{ kind: "current_input" }], event_time: unknown, published_time: unknown, acquired_time: unknown,
    market: { kind: "not_applicable", reason: "Fixture" }, verification: { kind: "unverified", limitations: "Synthetic fixture" },
    assessments: [], dependents: [],
  } } });
  assert.equal(prior_receipt.outcome.kind, "accepted");
  const evidence = z.object({ record_ref: z.uuid(), revision: z.int() }).parse(prior_receipt.outcome.value);
  f.start_model_for_tests(scope_ref, [user_id], prior_turn.claim).complete_for_tests("已保存来源陈述。");
  const original = "盘中刺穿少报，等收盘确认。";
  const request_id = randomUUID();
  const input = post_text(request_id, original);
  assert.equal(input.kind, "accepted");
  const turn = f.start_model_for_tests(scope_ref);
  const completed = turn.commit_for_tests({ name: "record_memory", input: { target: { kind: "create" }, sources: [evidence],
    content: "等待收盘确认" } });
  assert.equal(completed.outcome.kind, "accepted");
  const memory = z.object({ record_ref: z.uuid(), revision: z.int() }).parse(completed.outcome.value);
  f.start_model_for_tests(scope_ref, [user_id], turn.claim).complete_for_tests("已记下这项提醒偏好。");
  const message = () => {
    const page = f.run(ops.get_session_messages, { session_ref, limit: 50 });
    assert.ok(page && page !== "item_too_large");
    const entry = page.messages.find(row => row.request_id === request_id);
    assert.ok(entry);
    return entry;
  };
  const expected_reply = f.db.prepare("SELECT id FROM outbox_messages WHERE dedupe_key=?").get(`http:reply:${input.event_ref}`);
  assert.equal(message().evidence?.reply_ref, expected_reply?.id);
  assert.equal(message().evidence?.memories?.[0]?.record_ref, memory.record_ref);
  assert.equal(message().evidence?.memories?.[0]?.quote, undefined);
  assert.equal(message().evidence?.memories?.[0]?.sources.length, 1);

  // The isolated fixture upgrades the saved body to the additive P3 quote format.
  f.db.exec("DROP TRIGGER context_records_no_update");
  const set_quote = f.db.prepare("UPDATE context_records SET content_json=json_set(content_json,'$.quote',?) WHERE id=?");
  set_quote.run(original, memory.record_ref);
  assert.equal(message().evidence?.memories?.[0]?.quote, original);
  set_quote.run("另一位发言人的原话", memory.record_ref);
  assert.equal(message().evidence?.memories?.[0]?.quote, undefined);

  const registered = command({ kind: "register_watch", args: { kind: "create", draft: {
    ...btc, kind: "observation", system_version_ref: version_ref, scope: { kind: "session", session_ref },
  } } });
  const watch_ref = z.uuid().parse(registered.watch_ref);
  const pending = f.run(registration_operations.list_pending_watches, undefined).find(watch => watch.watch_ref === watch_ref);
  assert.ok(pending);
  assert.ok(f.run(registration_operations.record_registration, { ...pending, now: f.slot - 2 * minute, market_watch: true }));
  f.sample_for_tests(f.slot, "101");
  f.start_model_for_tests(scope_ref).complete_for_tests("Synthetic published Desktop reminder");
  const history = () => {
    const page = f.run(ops.get_session_history_page, { session_ref, limit: 100, desktop: true });
    assert.equal(page.kind, "page");
    return page.body;
  };
  const visible = history();
  assert.deepEqual(visible.context, { records: [], links: [] });
  assert.deepEqual(visible.watches.map(row => [row.watch_ref, row.status, row.checked_slot_ms]), [[watch_ref, "active", f.slot]]);
  assert.match(JSON.stringify(visible.follow_up), /Synthetic published Desktop reminder.*102\.0000000000000000001/);

  // A stale grant leaves canonical records intact while removing protected fields from the read.
  f.db.prepare("UPDATE agent_runs SET error_json=? WHERE id=?").run(
    JSON.stringify({ kind: "access_denied", model_call_ref: turn.step.model_call_ref }), turn.claim.run_ref);
  assert.equal(message().evidence?.memories, undefined);
  const foreign = f.post_for_tests({ kind: "create", args: { name: "Private topic" } },
    { channel: "telegram", source, user_id, raw: "synthetic", target: { channel: "telegram", chat_id, topic: { kind: "topic", topic_id: "91" } } });
  assert.deepEqual(f.run(ops.get_session_history_page, { session_ref: foreign.session_ref, limit: 100, desktop: true }), { kind: "not_found" });
});

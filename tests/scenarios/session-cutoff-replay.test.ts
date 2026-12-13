import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { z } from "zod";
import { build_session_context, get_session_input } from "../../src/context/conversation.js";
import { create_core_fixture_for_tests, wait_for_for_tests } from "./core-fixture.js";

const first_cutoff = Date.parse("2026-01-29T09:25:00+08:00");
const early_cutoff = Date.parse("2026-02-06T08:25:00+08:00");
const a9_cutoff = Date.parse("2026-02-06T09:00:00+08:00");
const hour = 3_600_000;
const five_minutes = 300_000;

function create_bar_for_tests(symbol: string, interval: "1h" | "5m", close_at_ms: number,
  [open, high, low, close]: readonly [string, string, string, string], observed_at_ms = close_at_ms) {
  const duration = interval === "1h" ? hour : five_minutes;
  return { symbol: `${symbol}_USDC_PERP`, interval, open_at_ms: close_at_ms - duration, observed_at_ms, open, high, low, close };
}

// Exact OHLC from UsageScenario.md's first-cutoff table and second-cutoff hourly summary.
const first_hour_close = first_cutoff - 25 * 60_000;
const historical_summaries = [
  create_bar_for_tests("BTC", "1h", first_hour_close - hour, ["89243.9", "89332.6", "89074.8", "89168.5"]),
  create_bar_for_tests("BTC", "1h", first_hour_close, ["89166.3", "89202.6", "88775.8", "89003.7"]),
  create_bar_for_tests("SOL", "1h", first_hour_close - hour, ["125.55", "125.58", "124.9", "125.18"]),
  create_bar_for_tests("SOL", "1h", first_hour_close, ["125.19", "125.3", "124.44", "124.96"]),
  create_bar_for_tests("BTC", "1h", a9_cutoff, ["62783.6", "63655.4", "59917.3", "63358.3"]),
];

// Only the day low and the early five-minute low and close are in the historical summary.
const synthetic_coverage = Array.from({ length: 24 }, (_, index) =>
  create_bar_for_tests("BTC", "1h", a9_cutoff - (24 - index) * hour, ["62783.6", "62800", "62321.4", "62783.6"]));
const synthetic_partial_hour = create_bar_for_tests("BTC", "5m", early_cutoff, ["62500", "62500", "59917.3", "60870.5"]);

function create_replay_for_tests(as_of_ms: number, outside: string, coverage = synthetic_coverage) {
  const bars = [...historical_summaries, ...coverage, synthetic_partial_hour,
    create_bar_for_tests("BTC", "1h", first_hour_close, [outside, outside, outside, outside], a9_cutoff + 1),
    create_bar_for_tests("BTC", "1h", a9_cutoff, [outside, outside, outside, outside], a9_cutoff + 1),
    create_bar_for_tests("BTC", "1h", a9_cutoff + hour, [outside, outside, outside, outside])];
  const sol = { market: "SOL", trade_id: "first-sol", delta: "-25.97", event_at_ms: first_cutoff - 1, acquired_at_ms: first_cutoff - 1 };
  const bridge = [{ market: "BTC", delta: "-0.01446" }, { market: "ETH", delta: "-0.9379" }, { market: "SOL", delta: "-17.05" }]
    .map(row => ({ ...row, trade_id: "opening-balance", event_at_ms: early_cutoff - 1, acquired_at_ms: early_cutoff - 1 }));
  const fills = [sol, sol, ...bridge,
    { market: "BTC", trade_id: "late", delta: outside, event_at_ms: a9_cutoff - 1, acquired_at_ms: a9_cutoff + 1 },
    { market: "ETH", trade_id: "cutoff", delta: outside, event_at_ms: a9_cutoff, acquired_at_ms: a9_cutoff },
    // Synthetic stand-in for the later BTC adjustment in the appendix.
    { market: "BTC", trade_id: "later-history", delta: "0.02137", event_at_ms: a9_cutoff + 8 * hour, acquired_at_ms: a9_cutoff + 8 * hour },
  ];
  return { kind: "replay_mark", as_of_ms, fills, text: JSON.stringify({ exchange: "backpack", price_type: "Mark", source: "synthetic", bars }) };
}

const object = z.looseObject({});
const saved_record = z.object({ source: z.string(), kind: z.string(), observed_at_ms: z.int().nullable(), content_json: z.string() });
const replay_result = z.object({ state: z.literal("replayed"), record_ref: z.uuid(), input_ref: z.uuid(), triggered: z.int(), snapshot: object });
const known_hour = z.object({ kind: z.literal("known"), value: z.object({ low: z.string(), close: z.string(), close_at_ms: z.int() }) });
const mark_snapshot = z.object({ hour: known_hour, previous_utc_day_low: object, reclaimed_previous_low: object });

test("a new cutoff replay cannot rewind a Session past a committed Mark observation", async t => {
  const app = await create_core_fixture_for_tests(t);
  await app.start();
  async function create_session_for_tests(name: string) {
    const created = await app.api("/v1/sessions", { method: "POST", id: randomUUID(), body: { name } });
    assert.equal(created.status, 200);
    return z.uuid().parse(object.parse(await created.json()).session_ref);
  }
  const session_ref = await create_session_for_tests("合成回放倒退");
  const path = `/v1/sessions/${session_ref}`;
  const post = async (body: object, id = randomUUID()) => {
    const response = await app.api(path, { method: "POST", id, body });
    assert.equal(response.status, 200);
    return object.parse(await response.json());
  };
  const early_command = create_replay_for_tests(early_cutoff, "77777.7");
  const early_id = randomUUID();
  const early_receipt = await post(early_command, early_id);
  const early = replay_result.parse(early_receipt);
  const future_command = create_replay_for_tests(a9_cutoff + hour, "77777.7");
  const revision = await app.api(path, { method: "POST", id: early_id, body: future_command });
  assert.equal(revision.status, 409);
  const invalid = await post({ ...future_command, text: "{}" });
  assert.equal(invalid.state, "refused");
  assert.equal(invalid.reason, "invalid_replay");

  const later_command = create_replay_for_tests(a9_cutoff, "77777.7");
  const later = replay_result.parse(await post(later_command));
  assert.equal(mark_snapshot.parse(later.snapshot.BTC).hour.value.close, "63358.3");

  const rewind_id = randomUUID();
  const rewind = await post(early_command, rewind_id);
  using db = new DatabaseSync(app.db, { readOnly: true });
  const scope_ref = z.uuid().parse(db.prepare("SELECT id FROM conversation_scopes WHERE session_id=?").get(session_ref)?.id);
  const context = (input_ref: string) => build_session_context(db, session_ref, scope_ref, input_ref);
  if (rewind.state === "replayed") {
    const accepted = replay_result.parse(rewind);
    const close = mark_snapshot.parse(accepted.snapshot.BTC).hour.value.close;
    const leaked = context(accepted.input_ref).records.some(row => row.record_ref === later.record_ref
      && z.string().parse(row.content_json).includes("63358.3"));
    assert.fail(`08:25 rewind was accepted with close ${close}. Context contains the 09:00 close 63358.3: ${leaked}`);
  }
  assert.equal(rewind.state, "refused");
  assert.equal(rewind.reason, "replay_cutoff_regressed");
  assert.match(z.string().parse(rewind.text), /空白.*按.*顺序回放/u);
  assert.equal(rewind.snapshot, undefined);
  assert.equal(rewind.record_ref, undefined);
  assert.deepEqual(await post(early_command, rewind_id), rewind);
  assert.deepEqual(await post(early_command, early_id), early_receipt);
  const receipt = await app.api(`/v1/results/${early_id}?scope=session:${session_ref}`);
  assert.equal(receipt.status, 200);
  const original = object.parse(await receipt.json());
  assert.equal(original.event_ref, early.input_ref);
  assert.equal(original.text, early_receipt.text);

  const mark_path = `${path}/mark-replay`;
  const loaded = await app.api(`${mark_path}?as_of_ms=${a9_cutoff}`, { method: "POST", body: later_command.text });
  assert.equal(loaded.status, 200);
  const evidence = z.object({ evidence: z.object({ record_ref: z.uuid() }) }).parse(await loaded.json()).evidence;
  const queried = await app.api(`${mark_path}/${evidence.record_ref}?as_of_ms=${early_cutoff}`);
  assert.equal(queried.status, 200);
  const facts = z.object({ facts: object }).parse(await queried.json()).facts;
  assert.deepEqual(facts.BTC, early.snapshot.BTC);
  assert.doesNotMatch(JSON.stringify(facts), /63358\.3/u);
  const observations = db.prepare("SELECT id FROM context_records WHERE session_id=? AND source='mark_replay' ORDER BY rowid");
  assert.deepEqual(observations.all(session_ref).map(row => row.id), [early.record_ref, later.record_ref]);

  const fresh_ref = await create_session_for_tests("空白合成回放");
  const restarted = await app.api(`/v1/sessions/${fresh_ref}`, { method: "POST", id: randomUUID(), body: early_command });
  assert.equal(restarted.status, 200);
  const restarted_replay = replay_result.parse(await restarted.json());
  assert.deepEqual(restarted_replay.snapshot, early.snapshot);
});

test("Session context replays only material visible at each cutoff and keeps A9 separate from U10–U12", async t => {
  const app = await create_core_fixture_for_tests(t);
  await app.start();
  async function post_for_tests(path: string, body: object) {
    const response = await app.api(path, { method: "POST", id: randomUUID(), body });
    const result = object.parse(await response.json());
    assert.equal(response.status, 200, JSON.stringify(result));
    return result;
  }

  const sessions = "/v1/sessions";
  const session_ref = z.uuid().parse((await post_for_tests(sessions, { name: "历史截断回放（合成会话）" })).session_ref);
  const path = `${sessions}/${session_ref}`;
  const post = (body: object) => post_for_tests(path, body);
  using db = new DatabaseSync(app.db, { readOnly: true });
  const scope_ref = z.uuid().parse(db.prepare("SELECT id FROM conversation_scopes WHERE session_id=?").get(session_ref)?.id);
  const context = (input_ref: string) => build_session_context(db, session_ref, scope_ref, input_ref);
  const record = (input_ref: string, record_ref: string) => saved_record.parse(
    context(input_ref).records.find(row => row.record_ref === record_ref));
  const notices = () => db.prepare(`SELECT e.id input_ref,json_extract(o.content_json,'$.text') text FROM outbox_messages o
    LEFT JOIN inbox_events e ON e.scope_id=o.scope_id AND o.dedupe_key='follow:'||e.id
    WHERE o.scope_id=? AND o.dedupe_key LIKE 'follow:%'`).all(scope_ref);
  const replay = async (as_of_ms: number, outside: string, coverage?: typeof synthetic_coverage) => {
    const result = replay_result.parse(await post(create_replay_for_tests(as_of_ms, outside, coverage)));
    const saved = record(result.input_ref, result.record_ref);
    assert.equal(saved.source, "mark_replay");
    assert.equal(saved.observed_at_ms, as_of_ms);
    assert.deepEqual(JSON.parse(saved.content_json), result.snapshot);
    assert.equal(result.snapshot.source, "synthetic");
    assert.equal(result.snapshot.monitoring, false);
    assert.doesNotMatch(saved.content_json, /77777\.7|88888\.8|0\.02137|25\.99/u);
    return result;
  };

  const system = { trading_logic: "BTC 结构作为判断依据", position_management: "调整仓位需独立确认",
    entry_exit_conditions: "下探候选区域后在日内或两根日 K 内显著收回，讨论止盈" };
  const draft = await post({ kind: "system_version", content: system });
  const version_ref = z.uuid().parse((await post(object.parse(draft.approve))).version_ref);
  const watch_ref = z.uuid().parse((await post({ kind: "register_watch", args: { kind: "create", draft: {
    kind: "observation", system_version_ref: version_ref, scope: { kind: "session", session_ref }, purpose: "复核原止盈条件",
    trigger: { kind: "mark_replay", signal: "btc_hour_reclaim_previous_utc_day_low" },
  } } })).watch_ref);
  await wait_for_for_tests(() => db.prepare("SELECT status FROM watches WHERE id=?").get(watch_ref)?.status === "active");

  const first = await replay(first_cutoff, "77777.7");
  assert.equal(first.triggered, 0);
  assert.equal(mark_snapshot.parse(first.snapshot.BTC).hour.value.close, "89003.7");
  assert.equal(mark_snapshot.parse(first.snapshot.SOL).hour.value.close, "124.96");
  assert.deepEqual(first.snapshot.net, { SOL: "-25.97" });
  assert.equal(first.snapshot.fill_count, 1);
  assert.deepEqual(first.snapshot.sol_spot_hedge, { kind: "unknown", reason: "requires_account_snapshot" });
  assert.doesNotMatch(JSON.stringify(context(first.input_ref)), /59917\.3|63358\.3|0\.01446|0\.9379|25\.99/u);

  const early = await replay(early_cutoff, "77777.7");
  assert.equal(early.triggered, 0);
  assert.equal(mark_snapshot.parse(early.snapshot.BTC).hour.value.close_at_ms, a9_cutoff - hour);
  assert.doesNotMatch(JSON.stringify(context(early.input_ref)), /59917\.3|63358\.3/u);
  assert.deepEqual(notices(), []);

  const incomplete = await replay(a9_cutoff, "77777.7", []);
  assert.equal(incomplete.triggered, 0);
  const incomplete_btc = mark_snapshot.parse(incomplete.snapshot.BTC);
  assert.equal(incomplete_btc.hour.value.low, "59917.3");
  assert.deepEqual(incomplete_btc.previous_utc_day_low, { kind: "unknown", reason: "incomplete_period" });
  assert.deepEqual(incomplete_btc.reclaimed_previous_low, { kind: "unknown", reason: "incomplete_comparison" });
  assert.deepEqual(incomplete.snapshot.volume, { kind: "unknown", reason: "mark_is_not_trade_volume" });
  assert.deepEqual(notices(), []);

  const a9 = await replay(a9_cutoff, "77777.7");
  const retry = await replay(a9_cutoff, "88888.8");
  assert.equal(a9.triggered, 1);
  assert.equal(retry.triggered, 0);
  assert.deepEqual(retry.snapshot, a9.snapshot);
  const a9_btc = mark_snapshot.parse(a9.snapshot.BTC);
  assert.equal(a9_btc.hour.value.close_at_ms, a9_cutoff);
  assert.deepEqual(a9_btc.reclaimed_previous_low, { kind: "known", value: true });
  assert.deepEqual(a9.snapshot.net, { BTC: "-0.01446", ETH: "-0.9379", SOL: "-43.02" });
  assert.equal(a9.snapshot.fill_count, 4);
  const [notice] = notices();
  assert.equal(notices().length, 1);
  const { input_ref, text } = z.object({ input_ref: z.uuid(), text: z.string() }).parse(notice);
  for (const detail of ["历史合成回放", "59917.3", "63358.3", "62321.4", "仅为部分迹象", "复核原止盈条件",
    "日线尚未确认", "成交量、主动买入、盘口、清算及 ADL 未知", "未批准交易"]) assert.ok(text.includes(detail), detail);
  const watch_input = get_session_input(db, scope_ref, input_ref);
  assert.equal(watch_input.kind, "watch");
  const watch_event = object.parse(watch_input.event);
  assert.deepEqual(watch_event.source, { record_ref: a9.record_ref, revision: 1 });
  assert.equal(watch_event.as_of_ms, a9_cutoff);
  assert.equal(watch_event.acquired_at_ms, a9_cutoff);
  assert.equal(watch_event.monitoring, false);
  const a9_context = context(input_ref);
  assert.equal(a9_context.system.version_ref, version_ref);
  assert.deepEqual(JSON.parse(z.string().parse(a9_context.system.definition_json)), system);
  assert.deepEqual(JSON.parse(record(input_ref, a9.record_ref).content_json), a9.snapshot);
  assert.doesNotMatch(JSON.stringify({ watch_input, a9_context, text }), /Binance|各减半|EMA|0\.02137|77777\.7|88888\.8/u);

  const unknown_time = { kind: "unknown", reason: "无原始记录" };
  const claim = "合成 U10：Binance 现货整数位可能有大单承接。";
  const content = { claim, sources: [{ kind: "current_input" }], event_time: unknown_time, published_time: unknown_time,
    acquired_time: unknown_time, market: { kind: "market", venue: "Binance", instrument: "BTC spot", basis: "other", description: "用户转述" },
    verification: { kind: "unverified", limitations: "缺少原始盘口，不能核实挂单" }, assessments: [], dependents: [] };
  const denied = await post({ kind: "record_evidence", args: { kind: "evidence", content: { ...content,
    sources: [{ kind: "record", source: { record_ref: randomUUID(), revision: 1 } }],
    verification: { kind: "checked", method: "盘口查询", checked_claim: claim, limitations: "无" } } } });
  assert.equal(denied.state, "refused");
  assert.equal(denied.reason, "invalid_evidence");
  const u10 = await post({ kind: "record_evidence", args: { kind: "evidence", content } });
  assert.equal(u10.state, "recorded");
  const u10_ref = z.uuid().parse(u10.input_ref);
  const u10_context = context(u10_ref);
  assert.equal(u10_context.records.filter(row => row.kind === "evidence").length, 1);
  const evidence = record(u10_ref, z.uuid().parse(u10.record_ref));
  assert.equal(evidence.source, "user");
  assert.equal(evidence.observed_at_ms, null);
  const saved = object.parse(JSON.parse(evidence.content_json));
  assert.equal(saved.original, claim);
  assert.deepEqual(saved.content, content);
  assert.doesNotMatch(JSON.stringify(u10_context), /各减半|EMA/u);

  const branches = ["走强后复核区间，当前缺成交量来源", "再破 59917.3 后讨论续持，EMA 周期待澄清"];
  const discussion = "合成 U11：考虑 BTC、ETH、SOL 空仓各减半。";
  const u11 = await post({ kind: "discuss", follow_up_ref: input_ref, text: discussion, branches,
    sources: [{ record_ref: a9.record_ref, revision: 1 }, { record_ref: u10.record_ref, revision: 1 }] });
  assert.equal(u11.state, "discussed");

  const account_ref = "demo-open";
  const binding = await post({ kind: "account_bind", account_ref });
  const binding_ref = z.uuid().parse((await post(object.parse(binding.approve))).binding_ref);
  const order = await post({ kind: "order", items: ["BTC", "ETH", "SOL"].map(market => ({
    action: "place", account_ref, binding_ref, system_version_ref: version_ref, market: `${market}_USDC_PERP`,
    side: "buy", position_effect: "reduce", quantity: { kind: "proportion", ratio: "0.5",
      basis: { record_ref: a9.record_ref, revision: 1 }, basis_description: "回放净量", rounding_policy: "按交易所步长" },
    method: { kind: "market" }, protections: [], account_impact: "降低空头敞口",
  })) });
  assert.equal(order.state, "refused");
  assert.equal(order.reason, "invalid_order_basis");

  const confirmation = "合成 U12：确认三币各减半，按市价退出。";
  const u12 = await app.api(`/v1/messages?scope=session:${session_ref}`, { method: "POST", id: randomUUID(), body: { text: confirmation } });
  assert.equal(u12.status, 201);
  const u12_ref = z.uuid().parse(object.parse(await u12.json()).event_ref);
  const user_input = get_session_input(db, scope_ref, u12_ref);
  assert.equal(user_input.kind, "user_message");
  assert.equal(user_input.text, confirmation);
  const u12_context = context(u12_ref);
  const receipt = object.parse(JSON.parse(record(u12_ref, z.uuid().parse(u11.record_ref)).content_json));
  assert.equal(receipt.text, discussion);
  assert.deepEqual(receipt.branches, branches);
  assert.deepEqual(u12_context.order_views, []);
  const approval = await app.api(path, { method: "POST", id: randomUUID(), body: { kind: "record_order_confirmation",
    args: { view_ref: a9.record_ref, item_refs: [u11.record_ref], decision: "approve" } } });
  assert.equal(approval.status, 400);
  assert.equal(object.parse(await approval.json()).reason, "invalid_selection");
  assert.equal(db.prepare("SELECT count(*) AS n FROM proposal_items WHERE kind='order'").get()?.n, 0);
  assert.equal(db.prepare("SELECT count(*) AS n FROM jobs WHERE kind='submit_order'").get()?.n, 0);
  assert.equal(db.prepare("SELECT count(*) AS n FROM order_attempts").get()?.n, 0);
  assert.deepEqual(notices(), [notice]);
});

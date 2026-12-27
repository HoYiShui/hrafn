import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { z } from "zod";
import { build_session_context, get_session_input } from "../../src/context/conversation.js";
import { order_publication } from "../../src/contracts/order-proposals.js";
import { calculate_execution } from "../../src/trading/execution-sizing.js";
import { create_core_fixture_for_tests, reserve_port_for_tests, run_entry_for_tests, wait_for_for_tests } from "./core-fixture.js";
import { demo_empty_btc_execution_facts, record_execution_observation_for_tests } from "./execution-sizing-fixture.js";
import { replay_order_card_for_tests } from "./order-card-desktop.js";
import { silence, start_model_for_tests, tool } from "./watch-model-fixture.js";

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
const known_hour = z.object({ kind: z.literal("known"), value: z.object({ open: z.string(), high: z.string(),
  low: z.string(), close: z.string(), close_at_ms: z.int(), rebound_percent: z.string() }) });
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

function read_scenario_turn_for_tests(turn: "U10" | "U11") {
  const scenario = readFileSync(new URL("../../docs/UsageScenario.md", import.meta.url), "utf8");
  const label = `**${turn}**`;
  const lines = scenario.split(/\r?\n/u);
  const index = lines.indexOf(label);
  assert.notEqual(index, -1, `Missing scenario turn ${turn}`);
  const quoted = lines[index + 2];
  assert.ok(quoted && quoted.startsWith("> "), `Missing quote after ${label}`);
  return quoted.slice(2);
}

const model_input = z.object({ inputs: z.array(z.object({ input_ref: z.uuid(), text: z.string().optional(), active: z.boolean() })),
  context: object });

test("Session replays cutoff evidence, the A9–U11 discussion and U12 approval of the original three reductions", async t => {
  const app = await create_core_fixture_for_tests(t);
  const tools = { TOOL_RUNTIME_PORT: String(await reserve_port_for_tests()), TOOL_RUNTIME_TOKEN: randomUUID() };
  const core = await app.start(tools);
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
  assert.deepEqual(a9_btc.hour.value, { open: "62783.6", high: "63655.4", low: "59917.3", close: "63358.3",
    close_at_ms: a9_cutoff, rebound_percent: "5.74" });
  assert.deepEqual(a9_btc.reclaimed_previous_low, { kind: "known", value: true });
  const replayed_net = z.record(z.string(), z.string()).parse(a9.snapshot.net);
  assert.deepEqual(replayed_net, { BTC: "-0.01446", ETH: "-0.9379", SOL: "-43.02" });
  assert.equal(a9.snapshot.fill_count, 4);
  const [notice] = notices();
  assert.equal(notices().length, 1);
  const { input_ref, text } = z.object({ input_ref: z.uuid(), text: z.string() }).parse(notice);
  for (const detail of ["历史合成回放", "59917.3", "63358.3", "62321.4", "5.74%", "收回前一 UTC 日低点", "复核原止盈条件",
    "日线与流动性尚未确认", "成交量、主动买入、盘口、清算及 ADL 未知", "是否继续讨论？",
    "直接回复这条消息就能继续讨论"]) assert.ok(text.includes(detail), detail);
  const jobs = db.prepare("SELECT item_id,status FROM jobs WHERE scope_id=? AND kind='submit_order' ORDER BY rowid");
  assert.deepEqual(jobs.all(scope_ref), []);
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

  const llm = await start_model_for_tests(t);
  const agent = run_entry_for_tests("src/bootstrap/main.ts", ["--roles=agent"], { ...tools, ...llm.env, HRAFN_DB_PATH: app.db });
  t.after(async () => { agent.child.kill("SIGTERM"); await agent.finished; });
  const reminder = await llm.next(0);
  const reminder_input = model_input.parse(JSON.parse(z.string().parse(reminder.body.messages[0]?.content)));
  assert.equal(reminder_input.inputs.find(input => input.active)?.input_ref, input_ref);
  reminder.send([silence]);

  const u10_text = read_scenario_turn_for_tests("U10");
  const u10_id = randomUUID();
  const u10 = await app.api(`/v1/messages?scope=session:${session_ref}`, { method: "POST", id: u10_id, body: { text: u10_text } });
  assert.equal(u10.status, 201);
  const u10_ref = z.uuid().parse(object.parse(await u10.json()).event_ref);
  const a10 = await llm.next(1);
  const a10_input = model_input.parse(JSON.parse(z.string().parse(a10.body.messages[0]?.content)));
  assert.deepEqual(a10_input.inputs.find(input => input.active), { input_ref: u10_ref, text: u10_text, active: true });
  assert.match(JSON.stringify(a10_input.context), /63358\.3/u);
  assert.doesNotMatch(JSON.stringify(a10_input), /各减半|EMA|0\.02137|77777\.7|88888\.8/u);

  const unknown_time = { kind: "unknown", reason: "无原始记录" };
  const statements = [
    { claim: "用户称 Binance 现货在六万美元附近收盘，有大单承接且未击穿。",
      market: { kind: "market", venue: "Binance", instrument: "BTC spot", basis: "other", description: "用户转述现货与挂单" },
      limitations: "缺少原始现货行情和盘口" },
    { claim: "用户转述社交媒体上的 ETH 多头减仓与链上强平价变化。",
      market: { kind: "not_applicable", reason: "社交与链上仓位陈述" }, limitations: "缺少原帖和链上记录" },
    { claim: "用户推断后续清算流动性较少，空头可能收兵，反弹风险上升。",
      market: { kind: "not_applicable", reason: "用户对市场动机及概率的判断" }, limitations: "无法从价格收回或单个大户推断全市场" },
  ].map(({ claim, market, limitations }) => ({ claim, market, sources: [{ kind: "current_input" }],
    event_time: unknown_time, published_time: unknown_time, acquired_time: unknown_time,
    verification: { kind: "unverified", limitations }, assessments: [], dependents: [] }));
  a10.send(statements.map((content, i) => tool(`u10-evidence-${i}`, "record_evidence", { kind: "evidence", content })));
  const follow_up = await llm.next(2);
  const question = "Backpack BTC Mark 小时线已明显收回，日线尚未确认。Binance 现货承接、社交与链上说法暂未核实，空头收兵是你的推断。你想减 BTC、ETH、SOL 中的哪些仓位，各减多少？";
  follow_up.send([{ type: "text", text: question }], "end_turn");
  await wait_for_for_tests(() => db.prepare("SELECT semantic_status FROM inbox_events WHERE id=?").get(u10_ref)?.semantic_status === "processed");
  const answer = await app.api(`/v1/results/${u10_id}?scope=session:${session_ref}`);
  assert.equal(answer.status, 200);
  assert.partialDeepStrictEqual(await answer.json(), { state: "reply", text: question, event_ref: u10_ref });
  const evidence_rows = db.prepare("SELECT id FROM context_records WHERE session_id=? AND kind='evidence' ORDER BY rowid").all(session_ref);
  assert.equal(evidence_rows.length, statements.length);
  const evidence_sources = evidence_rows.map((row, i) => {
    const record_ref = z.uuid().parse(row.id);
    const saved = record(u10_ref, record_ref);
    assert.equal(saved.observed_at_ms, null);
    assert.equal(saved.source, "user");
    assert.partialDeepStrictEqual(JSON.parse(saved.content_json), { input_ref: u10_ref, original: u10_text, content: statements[i] });
    return { record_ref, revision: 1 };
  });
  assert.deepEqual(context(u10_ref).order_views, []);

  const branches = ["日线放量突破 lower high 且强收，观察新区间低点再议剩余仓位退出。Mark 成交量未知。",
    "再破 59917.3 后复议续持或沿 EMA 加仓。EMA 周期和参数待澄清。"];
  const discussion = read_scenario_turn_for_tests("U11");
  const source = { record_ref: a9.record_ref, revision: 1 };
  const u11 = await post({ kind: "discuss", follow_up_ref: input_ref, text: discussion, branches,
    sources: [source, ...evidence_sources] });
  assert.equal(u11.state, "discussed");
  const discussion_ref = z.uuid().parse(u11.record_ref);
  const memory = db.prepare("SELECT content_json FROM context_records WHERE session_id=? AND kind='memory' AND source='discussion'");
  await wait_for_for_tests(() => !!memory.get(session_ref));
  assert.partialDeepStrictEqual(JSON.parse(z.string().parse(memory.get(session_ref)?.content_json)), {
    content: [discussion, ...branches].join("\n"), sources: [{ record_ref: discussion_ref, revision: 1 }],
  });

  const account_ref = "demo-open";
  const binding = await post({ kind: "account_bind", account_ref });
  const { binding_ref, generation } = z.object({ binding_ref: z.uuid(), generation: z.int() })
    .parse(await post(object.parse(binding.approve)));
  const reductions = ([
    { market: "BTC", target: "0.00723", converted: "0.007" },
    { market: "ETH", target: "0.46895", converted: "0.46" },
    { market: "SOL", target: "21.51", converted: "21.5" },
  ] as const).map(reduction => ({ ...reduction, position: replayed_net[reduction.market].slice(1) }));
  const orders = (basis: typeof source) => ({ kind: "order", items: reductions.map(({ market }) => ({
    action: "place", account_ref, binding_ref, system_version_ref: version_ref, market, side: "buy", position_effect: "reduce",
    quantity: { kind: "proportion", ratio: "0.5", basis, basis_description: "按展示空仓数量减半", rounding_policy: "floor" },
    method: { kind: "market" }, protections: [], account_impact: "降低空头敞口",
  })) });
  assert.partialDeepStrictEqual(await post(orders(source)), { state: "refused", reason: "invalid_order_basis" });
  const positions = reductions.map(({ market, position }) => ({ market, side: "short", quantity: position }));
  const observed_at = Date.now();
  // This new synthetic observation is used for sizing; the historical Mark record remains account-free.
  using writer = new DatabaseSync(app.db, { timeout: 1000 });
  const basis = record_execution_observation_for_tests(writer, { account_ref, session_ref, binding_ref, generation, observed_at,
    content: { ...demo_empty_btc_execution_facts, positions,
      execution: { ...demo_empty_btc_execution_facts.execution, reducible: positions } },
  });
  const a11 = order_publication.strip().extend({ input_ref: z.uuid() }).parse(await post(orders(basis)));
  const a11_context = context(a11.input_ref);
  assert.equal(a11_context.system.version_ref, version_ref);
  const receipt = JSON.parse(record(a11.input_ref, discussion_ref).content_json);
  assert.partialDeepStrictEqual(receipt, { follow_up_ref: input_ref, text: discussion, branches, sources: [source, ...evidence_sources] });
  assert.deepEqual(db.prepare("SELECT id FROM watches WHERE session_id=?").all(session_ref).map(row => row.id), [watch_ref]);
  const { view_ref, item_refs } = a11.approve.args;
  assert.equal(item_refs.length, reductions.length);
  const displayed_items = a11.text.split("\n\n").filter(block => /^\d+\. /u.test(block));
  assert.equal(displayed_items.length, reductions.length);
  for (const [index, { market, position, target }] of reductions.entries()) {
    const item = z.string().parse(displayed_items[index]);
    assert.ok(item.startsWith(`${index + 1}. ${market} 买入减仓 · 市价\n`), item);
    assert.ok(item.includes(`项 ${item_refs[index]}\n`), item);
    assert.ok(item.includes(`比例 0.5 × 空仓 ${position}（${basis.record_ref} v1`), item);
    assert.ok(item.includes(`；按展示空仓数量减半；floor\n理论减仓量 ${target} ${market}（步长换算前）\n保护 未要求`), item);
  }
  assert.deepEqual(jobs.all(scope_ref), []);

  const desktop_evidence = process.env.HRAFN_ORDER_CARD_FRAMES;
  if (desktop_evidence) {
    await replay_order_card_for_tests(t, app, desktop_evidence, session_ref, scope_ref, a11, async () => {
      core.child.kill("SIGTERM");
      await core.finished;
      await app.start(tools);
    });
    return;
  }

  // U12 has structured button semantics. Select in reverse display order so each new approval can
  // be sized before any preceding member is approved. Core can then enforce its normal group order.
  const decision = db.prepare(`SELECT d.session_id,d.view_id,d.input_id,d.action,d.outcome,d.selection_count,m.item_id
    FROM proposal_decisions d JOIN proposal_decision_items m ON m.decision_id=d.id WHERE d.id=?`);
  for (const [index, { market, position, target, converted }] of [...reductions.entries()].reverse()) {
    const item_ref = z.uuid().parse(item_refs[index]);
    const u12 = await post({ ...a11.approve, args: { ...a11.approve.args, item_refs: [item_ref] } });
    assert.partialDeepStrictEqual(u12, { state: "approved", view_ref, item_refs: [item_ref] });
    const decision_ref = z.uuid().parse(u12.decision_ref);
    const accepted = decision.get(decision_ref);
    assert.partialDeepStrictEqual(accepted, { session_id: session_ref, view_id: view_ref, action: "approve", outcome: "accepted",
      selection_count: 1, item_id: item_ref });
    const u12_ref = z.uuid().parse(accepted?.input_id);
    assert.equal(context(u12_ref).system.version_ref, version_ref);
    const size = calculate_execution(db, item_ref, Date.now());
    assert.equal(size.kind, "ready", JSON.stringify(size));
    assert.deepEqual(size.trade, { market, side: "buy", position_effect: "reduce" });
    assert.equal(size.quantity, converted);
    assert.partialDeepStrictEqual(size.calculation, { item_ref, view_ref, decision_ref, observed_position: position, target_quantity: target,
      ratio_basis: { ...basis, ratio: "0.5", rounding_policy: "floor" } });
  }
  const approved_view = await app.api(`${path}/views/${view_ref}`);
  assert.equal(approved_view.status, 200);
  assert.partialDeepStrictEqual(await approved_view.json(), { text: a11.text, current: true, actionable_item_refs: [],
    items: item_refs.map(item_ref => ({ item_ref, status: "approved" })) });
  assert.deepEqual(jobs.all(scope_ref).map(row => ({ ...row })), [...item_refs].reverse().map(item_id => ({ item_id, status: "queued" })));
  assert.deepEqual(calculate_execution(db, z.uuid().parse(item_refs[1]), Date.now()), {
    kind: "blocked", reason: "awaiting_combination_predecessor",
  });
  assert.equal(db.prepare("SELECT count(*) AS n FROM order_attempts").get()?.n, 0);
  assert.deepEqual(notices(), [notice]);
});

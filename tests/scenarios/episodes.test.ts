import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { z } from "zod";
import { entry_review, order_item_review } from "../../src/contracts/entry-review.js";
import { order_publication } from "../../src/contracts/order-proposals.js";
import { session_facts } from "../../src/contracts/facts.js";
import { history_fill } from "../../src/contracts/session-history.js";
import { create_core_fixture_for_tests, replay_order_review_for_tests, reserve_port_for_tests, run_entry_for_tests, wait_for_for_tests } from "./core-fixture.js";
import { replay_order_item_review_for_tests } from "./order-item-review-desktop.js";
import { replay_decision_chart_for_tests } from "./decision-chart-desktop.js";
import { create_simulator_for_tests } from "./simulator/fixture.js";
import { create_telegram_fixture_for_tests, telegram_message_for_tests, topic_id } from "./telegram-fixture.js";
import { record_topic_intent_for_tests } from "./telegram-intent-fixture.js";

const system = { kind: "system_version", content: { trading_logic: "synthetic shorts",
  entry_exit_conditions: "explicit orders", position_management: "take half, then close" } };
const display = z.object({ state: z.literal("presented"), approve: z.object({ kind: z.string(), args: z.looseObject({}) }) });
const episode_row = z.object({ id: z.uuid(), pinned_version_id: z.uuid(), status: z.enum(["ongoing", "ended"]),
  closure_record_id: z.uuid().nullable(), started_at: z.int(), finished_at: z.int().nullable() });
const sizes = [["BTC", "0.02", "0.01"], ["ETH", "0.2", "0.1"], ["SOL", "2", "1"]] as const;

function build_reclaim_replay_for_tests() {
  const hour = 3_600_000;
  const midnight = Date.UTC(2026, 1, 6);
  const bar = (open_at_ms: number, low: string, close: string) => ({ symbol: "BTC_USDC_PERP", interval: "1h",
    open_at_ms, observed_at_ms: open_at_ms + hour, open: "100", high: "110", low, close });
  const prior = Array.from({ length: 24 }, (_, i) => bar(midnight - (24 - i) * hour, "98", "100"));
  return { kind: "replay_mark", as_of_ms: midnight + hour,
    text: JSON.stringify({ exchange: "backpack", price_type: "Mark", source: "synthetic", bars: [...prior, bar(midnight, "96", "105")] }) };
}

async function create_market_session_for_tests(t: TestContext, options: { entry?: string; core_env?: NodeJS.ProcessEnv;
  telegram?: Awaited<ReturnType<typeof create_telegram_fixture_for_tests>> } = {}) {
  const simulator = await create_simulator_for_tests();
  t.after(() => simulator.dispose());
  const { send_access, read_access } = await simulator.start();
  const app = await create_core_fixture_for_tests(t);
  const send = { HRAFN_SIM_SEND_PORT: String(send_access.port), HRAFN_SIM_SEND_TOKEN: send_access.token };
  const core = await app.start({ ...send, ...options.telegram?.env_for_database(app.db), ...options.core_env }, options.entry);
  const db = new DatabaseSync(app.db, { readOnly: true, timeout: 1500 });
  t.after(() => db.close());
  const reader = run_entry_for_tests("src/bootstrap/main.ts", ["--roles=reconciler"], {
    HRAFN_DB_PATH: app.db, HRAFN_SIM_READ_PORT: String(read_access.port), HRAFN_SIM_READ_TOKEN: read_access.token,
  });
  t.after(async () => {
    reader.child.kill("SIGTERM");
    const result = await reader.finished;
    assert.equal(result.status, 0, result.stderr);
  });
  await wait_for_for_tests(() => reader.stdout.includes('"kind":"reconciler_ready"'), 7000);

  let session_ref: string;
  if (options.telegram) {
    const name = "Synthetic shorts";
    const created = record_topic_intent_for_tests(app.db, 1, name, { kind: "create", args: { name } });
    session_ref = z.object({ result: z.object({ session_ref: z.uuid() }) }).parse(JSON.parse(created)).result.session_ref;
  } else {
    const created = await app.api("/v1/sessions", { method: "POST", id: randomUUID(), body: { name: "Synthetic shorts" } });
    session_ref = z.object({ session_ref: z.uuid() }).parse(await created.json()).session_ref;
  }
  const path = `/v1/sessions/${session_ref}`;
  async function command(body: object, id: string = randomUUID()) {
    const response = await app.api(path, { method: "POST", id, body });
    assert.equal(response.status, 200);
    return z.looseObject({ state: z.string() }).parse(await response.json());
  }
  async function confirm(body: object) {
    const { approve } = display.parse(await command(body));
    const id = randomUUID();
    const result = await command(approve, id);
    assert.deepEqual(await command(approve, id), result);
    return result;
  }
  const { version_ref } = z.object({ state: z.literal("confirmed"), version_ref: z.uuid() }).parse(await confirm(system));
  const { binding_ref, generation } = z.object({ state: z.literal("active"), binding_ref: z.uuid(), generation: z.int() })
    .parse(await confirm({ kind: "account_bind", account_ref: "demo-empty" }));
  async function refresh() {
    const response = await app.api(`${path}/facts?refresh=1`);
    assert.equal(response.status, 200);
    const { account } = session_facts.extend({ schema_version: z.literal(1) }).parse(await response.json());
    assert.equal(account.status, "current");
    assert.equal(account.binding_ref, binding_ref);
    assert.equal(account.generation, generation);
    assert.equal(account.positions.kind, "known");
    return account.positions.value.map(p => [p.market, p.side, p.quantity]).sort();
  }
  assert.deepEqual(await refresh(), []);
  function episodes() {
    return z.array(episode_row).parse(db.prepare(`SELECT * FROM trading_episodes WHERE session_id=? ORDER BY rowid`).all(session_ref));
  }
  const recaps = () => db.prepare("SELECT dedupe_key,status,claim_generation FROM jobs WHERE kind='recap' ORDER BY rowid").all();
  const stored_fill = db.prepare("SELECT id,quantity,episode_id,origin_session_id FROM fills WHERE exchange_fill_id=?");
  const processed = new Set<string>();
  function intent(market: string, quantity: object, effect: "increase" | "reduce", version = version_ref,
    account_impact = effect === "increase" ? "原判断：反弹未收回先前区间，按原风险安排建立空头" : "按原安排回补剩余空头") {
    return { action: "place", account_ref: "demo-empty", binding_ref, system_version_ref: version,
      market, side: effect === "increase" ? "sell" : "buy", position_effect: effect,
      quantity, method: { kind: "market" }, protections: [], account_impact };
  }
  function order(market: string, quantity: string, effect: "increase" | "reduce", version = version_ref) {
    return { kind: "order", items: [intent(market, { kind: "absolute", quantity, unit: "base" }, effect, version)] };
  }
  async function trade(market: string, quantity: string, effect: "increase" | "reduce", version = version_ref,
    parts = [quantity]) {
    const approval = await confirm(order(market, quantity, effect, version));
    const { item_refs: [item] } = z.object({ state: z.literal("approved"), item_refs: z.tuple([z.uuid()]) }).parse(approval);
    return fill_approved(item, market, quantity, effect, parts);
  }
  async function halve_shorts() {
    const current = await app.cli(["facts", session_ref, "--refresh"]);
    assert.equal(current.status, 0, current.stderr);
    const { account } = session_facts.extend({ schema_version: z.literal(1) }).parse(JSON.parse(current.stdout));
    assert.equal(account.status, "current");
    const items = sizes.map(([market]) => intent(market, { kind: "proportion", ratio: "0.5", basis: account.source,
      basis_description: "当前空头各减半", rounding_policy: "floor" }, "reduce", version_ref,
      "事中调整：小时线收回支撑，三个空头各减半"));
    const approval = await confirm({ kind: "order", items });
    const { item_refs } = z.object({ state: z.literal("approved"), item_refs: z.array(z.uuid()).length(3) }).parse(approval);
    const fills = [];
    for (const [index, [market,, half]] of sizes.entries()) {
      fills.push(await fill_approved(z.uuid().parse(item_refs[index]), market, half, "reduce"));
    }
    return fills;
  }
  async function fill_approved(item: string, market: string, quantity: string, effect: "increase" | "reduce", parts = [quantity]) {
    const attempt = db.prepare("SELECT client_order_id FROM order_attempts WHERE item_id=? AND status='succeeded'");
    await wait_for_for_tests(() => !!attempt.get(item));
    const ledger = await simulator.inspect();
    const client = z.string().parse(attempt.get(item)?.client_order_id);
    assert.equal(processed.has(client), false);
    processed.add(client);
    const matching = ledger.receipts.filter(r => r.request.client_order_id === client);
    assert.equal(matching.length, 1);
    const request = matching[0]?.request;
    assert.ok(request);
    assert.equal(request.trade?.market, market);
    assert.equal(request.trade?.position_effect, effect);
    assert.equal(request.quantity, quantity);
    const ref = { account_id: request.account_id, client_order_id: request.client_order_id };
    const fills: Awaited<ReturnType<typeof simulator.fill_next>>[] = [];
    for (const [index, part] of parts.entries()) fills.push(await simulator.fill_next(ref, { sequence: index + 1, quantity: part }));
    await wait_for_for_tests(() => fills.every(fill => !!stored_fill.get(fill.fill_id)));
    const positions = await refresh();
    await wait_for_for_tests(() => fills.every(fill => stored_fill.get(fill.fill_id)?.episode_id != null));
    const episodes = new Set(fills.map(fill => {
      const row = stored_fill.get(fill.fill_id);
      assert.equal(row?.quantity, fill.quantity);
      assert.equal(row.origin_session_id, session_ref);
      return z.uuid().parse(row.episode_id);
    }));
    assert.equal(episodes.size, 1);
    return { episode_ref: z.uuid().parse([...episodes][0]), positions, ref, fills };
  }
  return { app, db, core, simulator, session_ref, version_ref, send, command, confirm, episodes, recaps, order, trade, fill_approved,
    halve_shorts, intent, refresh };
}

test("decision chart restores the Personal episode's approved source across Core restart", { timeout: 65_000 }, async t => {
  const frames = process.env.HRAFN_DECISION_CHART_FRAMES;
  const tools = { TOOL_RUNTIME_PORT: String(await reserve_port_for_tests()), TOOL_RUNTIME_TOKEN: randomUUID(),
    ...(frames && { HRAFN_MARKET: "hyperliquid" }) };
  const f = await create_market_session_for_tests(t, { core_env: tools });
  const interval = 900_000;
  const chart_at = Math.floor(Date.now() / interval) * interval - 5 * interval;
  const original = "原判断：15 分钟图下探后重新收回，按该区域核对入场。";
  const request_text = "按引用的判断开 BTC 空仓，请展示订单。";
  const late = "后补判断：复盘才看到的解释";
  const identity = { instrument: "BTC", interval: "15m", as_of_ms: chart_at };
  const chart_viewport = { ...identity, visible_from_ms: chart_at - 12 * interval, visible_to_ms: chart_at + interval };
  const candle_url = `/v1/market/candles?instrument=BTC&interval=15m&limit=100&as_of_ms=${chart_at}`;
  const candle_response = z.object({ status: z.literal("current"), candles: z.array(z.object({ close_time_ms: z.int(), low: z.string() })) });
  const chart_candles = frames ? candle_response.parse(await (await f.app.api(candle_url)).json()).candles : undefined;
  const price = chart_candles?.at(-1)?.low.replace(/(\.\d*?[1-9])0+$|\.0+$/u, "$1") ?? "50000";
  const annotations = [{ kind: "horizontal_line", start_ms: chart_at - 3 * interval, price }];
  const discussion = { ...identity, venue: "hyperliquid", network: "MAINNET", instrument_type: "perpetual", annotations };
  const { account_ref: _account, binding_ref: _binding, ...intent } = f.order("BTC", "0.02", "increase").items[0]!;
  let drafted = false;
  let link: string | undefined;
  const model = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const request = Buffer.concat(chunks).toString();
    const draft = !drafted && request.includes(request_text);
    drafted ||= draft;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ id: randomUUID(), type: "message", role: "assistant", model: "synthetic-decision-chart",
      stop_reason: draft ? "tool_use" : "end_turn", usage: { input_tokens: 20, output_tokens: 10 },
      content: draft ? [{ type: "tool_use", id: "decision-chart-draft", name: "create_proposal", input: { items: [{ kind: "order", intent }] } }]
        : [{ type: "text", text: link ? `[打开原图复盘](${link})` : "已记录原判断。" }] }));
  });
  model.listen(0, "127.0.0.1");
  await once(model, "listening");
  const address = model.address();
  assert.ok(address && typeof address !== "string");
  const agent = run_entry_for_tests("src/bootstrap/main.ts", ["--roles=agent"], { ...tools, HRAFN_DB_PATH: f.app.db, HOME: dirname(f.app.db),
    TEST_MODEL: "synthetic-decision-chart", TEST_MODEL_KEY: randomUUID(), TEST_MODEL_URL: `http://127.0.0.1:${address.port}` });
  t.after(async () => { agent.child.kill("SIGTERM"); model.close(); model.closeAllConnections(); await agent.finished; });
  await wait_for_for_tests(() => agent.stdout.includes("agent_ready"), 8000);
  const source = await f.app.api(`/v1/messages?scope=session:${f.session_ref}`, { method: "POST", id: randomUUID(),
    body: { text: original, discussion, chart_context: chart_viewport } });
  assert.equal(source.status, 201, await source.clone().text());
  const { event_ref } = z.object({ event_ref: z.uuid() }).parse(await source.json());
  const run_status = f.db.prepare("SELECT status,error_json FROM agent_runs WHERE id=(SELECT run_id FROM inbox_events WHERE id=?)");
  await wait_for_for_tests(() => run_status.get(event_ref)?.status === "succeeded", 8000);
  const request_with_citation = `${request_text}\n\n> 引用你的历史问题（仅作上下文）\n> ${original}\n> 原图引用 ${event_ref}`;
  const order_request = await f.app.api(`/v1/messages?scope=session:${f.session_ref}`, { method: "POST", id: randomUUID(),
    body: { text: request_with_citation } });
  assert.equal(order_request.status, 201);
  const { event_ref: order_request_ref } = z.object({ event_ref: z.uuid() }).parse(await order_request.json());
  const draft = () => f.db.prepare("SELECT result_json FROM tool_calls WHERE tool_name='create_proposal' AND status='succeeded'").get();
  await wait_for_for_tests(() => !!draft(), 10_000).catch(cause => {
    const run = run_status.get(order_request_ref);
    const calls = f.db.prepare("SELECT tool_name,status,error_json FROM tool_calls WHERE input_id=?").all(order_request_ref);
    throw new Error(`No chart proposal ${JSON.stringify({ run, calls, drafted })}`, { cause });
  });
  const view = z.object(order_publication.shape).parse(JSON.parse(z.string().parse(draft()?.result_json)));
  const approved = await f.command(view.approve);
  assert.equal(approved.state, "approved");
  const decision_ref = z.uuid().parse(approved.decision_ref);
  const approval_ms = z.int().parse(f.db.prepare("SELECT created_at FROM proposal_decisions WHERE id=?").get(decision_ref)?.created_at);
  const later = await f.app.api(`/v1/messages?scope=session:${f.session_ref}`, { method: "POST", id: randomUUID(), body: { text: late } });
  assert.equal(later.status, 201);
  const item_ref = z.uuid().parse(view.approve.args.item_refs[0]);
  const { episode_ref } = await f.fill_approved(item_ref, "BTC", "0.02", "increase");
  const review_path = `/v1/sessions/${f.session_ref}/review`;
  const blind_path = `${review_path}?as_of_ms=${approval_ms}`;
  const through_ms = Date.now();
  const full_path = `${review_path}?as_of_ms=${through_ms}`;
  const personal = entry_review.extend({ schema_version: z.literal(1) })
    .parse(await (await f.app.api(`/v1/personal/entry-review?through_ms=${through_ms}`)).json());
  link = personal.comparisons.find(row => row.episode_ref === episode_ref)?.review_url;
  assert.ok(link);
  const row = z.looseObject({ kind: z.string(), text: z.string(), refs: z.record(z.string(), z.string()),
    known_at_ms: z.int(), discussion: z.unknown().optional(), chart_viewport: z.unknown().optional(), mode: z.string().optional() });
  const snapshot = z.object({ timeline: z.array(row) });
  const blind = snapshot.parse(await (await f.app.api(blind_path)).json());
  const full = snapshot.parse(await (await f.app.api(full_path)).json());
  const episode = snapshot.parse(await (await f.app.api(link)).json());
  for (const page of [blind, full, episode]) {
    const message = page.timeline.find(row => row.kind === "discussion" && row.refs.event_ref === event_ref && row.text === original);
    assert.deepEqual(message?.discussion, discussion);
    assert.deepEqual(message?.chart_viewport, chart_viewport);
    assert.equal(page.timeline.find(row => row.refs.event_ref === order_request_ref && row.text === request_with_citation)?.refs.chart_source_ref, event_ref);
    assert.ok(page.timeline.some(row => row.kind === "system_version" && row.refs.version_ref === f.version_ref));
    assert.ok(page.timeline.some(row => row.kind === "decision" && row.refs.decision_ref === decision_ref));
  }
  assert.ok(blind.timeline.every(row => row.known_at_ms <= approval_ms && row.kind !== "fill" && row.text !== late));
  assert.ok(full.timeline.some(row => row.text === late));
  const fill = episode.timeline.find(row => row.kind === "fill" && row.refs.decision_ref === decision_ref);
  assert.equal(fill?.mode, "simulated");
  assert.ok(fill?.refs.fill_ref);
  if (frames) {
    const id = randomUUID();
    assert.equal((await f.app.api("/v1/messages?scope=general", { method: "POST", id, body: { text: "打开这笔模拟成交的原图" } })).status, 201);
    const reply = f.db.prepare("SELECT 1 FROM outbox_messages WHERE status='sent' AND instr(content_json, '打开原图复盘')>0");
    await wait_for_for_tests(() => !!reply.get(), 8000);
  }
  f.core.child.kill("SIGTERM");
  assert.equal((await f.core.finished).status, 0);
  const restarted = await f.app.start({ ...f.send, ...tools });
  assert.deepEqual(snapshot.parse(await (await f.app.api(blind_path)).json()), blind);
  assert.deepEqual(snapshot.parse(await (await f.app.api(link)).json()), episode);
  if (frames) await replay_decision_chart_for_tests(f.app, frames, {
    session: f.session_ref, chart_at, approval_ms, link, original, annotations, chart_viewport,
    fill: fill.text, last_before: chart_candles?.at(-1)?.close_time_ms,
  });
  assert.equal((await f.simulator.inspect()).receipts.length, 1);
  assert.equal(f.db.prepare("SELECT count(*) n FROM fills").get()?.n, 1);
  assert.equal(f.db.prepare("SELECT count(*) n FROM outbox_messages WHERE target_snapshot_json->>'$.channel' <> 'http'").get()?.n, 0);
  t.diagnostic(JSON.stringify({ session_ref: f.session_ref, event_ref, decision_ref, version_ref: f.version_ref,
    episode_ref, fill_ref: fill.refs.fill_ref, chart_at, approval_ms, through_ms, core_pids: [f.core.child.pid, restarted.child.pid] }));
});

test("Personal entry review separates approval from simulated execution and excludes evidence added between them", async t => {
  const tools = { TOOL_RUNTIME_PORT: String(await reserve_port_for_tests()), TOOL_RUNTIME_TOKEN: randomUUID() };
  const f = await create_market_session_for_tests(t, { core_env: tools });
  const close = Date.now() + 60000;
  const order = f.order("BTC", "0.02", "increase");
  order.items[0]!.account_impact = `等 ${new Date(close).toISOString()} 收盘确认再进场做空`;
  const pending = display.parse(await f.command(order));
  const time = { kind: "known", at_ms: Date.now() };
  async function record(claim: string) {
    const saved = await f.command({ kind: "record_evidence", args: { kind: "evidence", content: {
      claim, sources: [{ kind: "current_input" }], event_time: time, published_time: time, acquired_time: time,
      market: { kind: "not_applicable", reason: "statement" }, verification: { kind: "unverified", limitations: "user only" },
      assessments: [{ relation: "contradicts", target: { kind: "system_version", system_version_ref: f.version_ref } }], dependents: [],
    } } });
    assert.equal(saved.state, "recorded");
    return saved.record_ref;
  }
  const prior = await record("反证原话：已经收回区间");
  const approval = await f.command(pending.approve);
  const item = z.tuple([z.uuid()]).parse(approval.item_refs)[0];
  await record("事后追加的解释");
  const { episode_ref } = await f.fill_approved(item, "BTC", "0.02", "increase");
  const result = entry_review.extend({ schema_version: z.literal(1) }).parse(await (await f.app.api("/v1/personal/entry-review")).json());
  assert.equal(result.counts.simulated, 1);
  assert.equal(result.evaluated, 0);
  const [entry] = result.comparisons;
  assert.equal(entry?.episode_ref, episode_ref);
  assert.equal(entry.mode, "simulated");
  assert.ok(entry.decision_at_ms && entry.executions[0]);
  assert.equal(entry.decision_minus_close_ms, entry.decision_at_ms - close);
  assert.equal(entry.fill_minus_close_ms, entry.executions[0].at_ms - close);
  const basis = entry.timeline.find(e => e.refs.record_ref === prior);
  assert.equal(basis?.relation, "contradicts");
  assert.equal(basis.original, "反证原话：已经收回区间");
  assert.equal(basis.verification, "unverified");
  assert.doesNotMatch(JSON.stringify(entry), /事后追加/);
  assert.match(JSON.stringify(await (await f.app.api(entry.review_url)).json()), /事后追加/);

  const requests: string[] = [];
  const model = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push(Buffer.concat(chunks).toString());
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ id: randomUUID(), type: "message", role: "assistant", model: "synthetic-review", stop_reason: "end_turn",
      usage: { input_tokens: 10, output_tokens: 10 }, content: [{ type: "text", text: "模拟复盘" }] }));
  });
  model.listen(0, "127.0.0.1");
  await once(model, "listening");
  const address = model.address();
  assert.ok(address && typeof address !== "string");
  const agent = run_entry_for_tests("src/bootstrap/main.ts", ["--roles=agent"], { ...tools, HRAFN_DB_PATH: f.app.db,
    TEST_MODEL: "synthetic-review", TEST_MODEL_KEY: randomUUID(), TEST_MODEL_URL: `http://127.0.0.1:${address.port}` });
  t.after(async () => { agent.child.kill("SIGTERM"); model.close(); model.closeAllConnections(); await agent.finished; });
  await wait_for_for_tests(() => agent.stdout.includes("agent_ready"), 8000);
  const response = await f.app.api("/v1/messages?scope=general", { method: "POST", id: randomUUID(),
    body: { text: "最近成交与事前计划有什么偏差？" } });
  assert.equal(response.status, 201);
  await wait_for_for_tests(() => requests.length > 0, 8000);
  const request = requests[0]!;
  assert.ok(request.includes(episode_ref) && request.includes(entry.executions[0].refs.fill_ref!));
  assert.match(request, /反证原话/);
  assert.match(request, /decision_minus_close_ms/);
  assert.doesNotMatch(request, /事后追加/);
});

test("decision-aware review links a natural-language multi-market reduction to each simulated execution", { timeout: 65_000 }, async t => {
  const tools = { TOOL_RUNTIME_PORT: String(await reserve_port_for_tests()), TOOL_RUNTIME_TOKEN: randomUUID() };
  const f = await create_market_session_for_tests(t, { core_env: tools });
  for (const [market, size] of sizes) await f.trade(market, size, "increase");
  const [episode] = f.episodes();
  assert.ok(episode);
  const path = `/v1/sessions/${f.session_ref}`;
  const account = session_facts.extend({ schema_version: z.literal(1) })
    .parse(await (await f.app.api(`${path}/facts?refresh=1`)).json()).account;
  assert.equal(account.status, "current");
  const original = "BTC、ETH 和 SOL 空头各减一半。SOL 这腿撤一半套保，留另一半。风险是上涨可能继续，现货仍承担下跌风险。若小时线明显跌回区间，重新讨论。BTC 标记价 64000 是止损参考线。";
  const items = sizes.map(([market]) => {
    const { account_ref: _account, binding_ref: _binding, ...intent } = f.order(market, "1", "reduce").items[0]!;
    return { kind: "order", intent: { ...intent,
      quantity: { kind: "proportion", ratio: "0.5", basis: account.source, basis_description: "减半当前空头", rounding_policy: "floor" },
      decision_plan: { objective: market === "SOL" ? "SOL 空头撤一半套保，留另一半" : `${market} 空头减半`,
        risk: "上涨可能继续，现货仍承担下跌风险", invalidation: "若小时线明显跌回区间，重新讨论",
        ...(market !== "ETH" && { protection_line: { market: "BTC", purpose: "stop_loss", trigger_basis: "mark", trigger_price: "64000" } }) },
    } };
  });
  const requests: string[] = [];
  const model = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const request = Buffer.concat(chunks).toString();
    requests.push(request);
    const draft = request.includes(original) && JSON.parse(request).tools?.some((tool: { name: string }) => tool.name === "create_proposal");
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ id: randomUUID(), type: "message", role: "assistant", model: "synthetic-plan-review",
      stop_reason: draft ? "tool_use" : "end_turn", usage: { input_tokens: 20, output_tokens: 10 },
      content: draft ? [{ type: "tool_use", id: "synthetic-plan-draft", name: "create_proposal", input: { items } }]
        : [{ type: "text", text: "本机模拟复盘" }] }));
  });
  model.listen(0, "127.0.0.1");
  await once(model, "listening");
  const address = model.address();
  assert.ok(address && typeof address !== "string");
  const agent = run_entry_for_tests("src/bootstrap/main.ts", ["--roles=agent"], { ...tools, HRAFN_DB_PATH: f.app.db,
    TEST_MODEL: "synthetic-plan-review", TEST_MODEL_KEY: randomUUID(), TEST_MODEL_URL: `http://127.0.0.1:${address.port}` });
  t.after(async () => { agent.child.kill("SIGTERM"); model.close(); model.closeAllConnections(); await agent.finished; });
  await wait_for_for_tests(() => agent.stdout.includes("agent_ready"), 8000);
  const receipt = await f.app.api(`/v1/messages?scope=session:${f.session_ref}`, { method: "POST", id: randomUUID(), body: { text: original } });
  assert.equal(receipt.status, 201);
  const { event_ref } = z.object({ event_ref: z.uuid() }).parse(await receipt.json());
  const draft = () => f.db.prepare("SELECT result_json FROM tool_calls WHERE tool_name='create_proposal' AND status='succeeded'").get();
  await wait_for_for_tests(() => !!draft(), 10_000);
  const view = z.object(order_publication.shape).parse(JSON.parse(z.string().parse(draft()?.result_json)));
  assert.match(view.text, /SOL 空头撤一半套保/);
  assert.match(view.text, /失效条件 若小时线明显跌回区间，重新讨论/);
  assert.match(requests[0]!, /decision_plan/);
  const pending = await f.simulator.inspect();
  assert.equal(pending.receipts.length, 3);
  const item_refs = view.approve.args.item_refs;
  const approval_args = view.approve.args;
  const [btc_item, eth_item, sol_item] = z.tuple([z.uuid(), z.uuid(), z.uuid()]).parse(item_refs);
  const time = { kind: "known", at_ms: Date.now() };
  async function record_counterexample(claim: string) {
    const result = await f.command({ kind: "record_evidence", args: { kind: "evidence", content: {
      claim, sources: [{ kind: "current_input" }], event_time: time, published_time: time, acquired_time: time,
      market: { kind: "not_applicable", reason: "用户陈述" }, verification: { kind: "unverified", limitations: "仅用户陈述" },
      assessments: [{ relation: "contradicts", target: { kind: "item", item_ref: btc_item } }], dependents: [],
    } } });
    assert.equal(result.state, "recorded");
    return z.uuid().parse(result.record_ref);
  }
  const contrary = await record_counterexample("反证原话：小时线已接近收回，但仍不明确");
  const approved = await f.command(view.approve);
  assert.equal(approved.state, "approved");
  assert.deepEqual(approved.item_refs, item_refs);
  const approval_at = z.int().parse(f.db.prepare("SELECT created_at FROM proposal_decisions WHERE id=?")
    .get(z.uuid().parse(approved.decision_ref))?.created_at);
  for (const [market,, target] of sizes.slice(0, 2)) {
    const item = market === "BTC" ? btc_item : eth_item;
    assert.equal((await f.fill_approved(item, market, target, "reduce")).episode_ref, episode.id);
  }
  const first = await f.fill_approved(sol_item, "SOL", "1", "reduce", ["0.4"]);
  assert.equal(first.episode_ref, episode.id);
  async function review_at(through_ms?: number, from_ms?: number) {
    const query = new URLSearchParams();
    if (through_ms !== undefined) query.set("through_ms", String(through_ms));
    if (from_ms !== undefined) query.set("from_ms", String(from_ms));
    const response = await f.app.api(`/v1/personal/entry-review?${query}`);
    assert.equal(response.status, 200);
    return entry_review.extend({ schema_version: z.literal(1) }).parse(await response.json());
  }
  const first_cutoff = Date.now();
  const first_review = await review_at(first_cutoff);
  const episode_at_first = `${path}/review?episode_ref=${episode.id}&as_of_ms=${first_cutoff}`;
  const first_episode_review = await (await f.app.api(episode_at_first)).json();
  const first_leg = first_review.order_reviews?.find(row => row.refs.item_ref === sol_item);
  assert.ok(first_leg);
  assert.equal(first_leg.visible_base_quantity, "0.4");
  assert.equal(first_leg.quantity_delta, "-0.6");
  assert.equal(first_leg.cancellation, null);
  assert.equal(first_leg.executions.length, 1);
  assert.ok(first_leg.unknown.includes("execution_coverage"));

  const late = await record_counterexample("后补解释：回看才觉得当时已经失效");
  assert.deepEqual(await f.simulator.fill_next(first.ref, { sequence: 1, quantity: "0.4" }), first.fills[0]);
  const second = await f.simulator.fill_next(first.ref, { sequence: 2, quantity: "0.3" });
  assert.deepEqual(await f.simulator.fill_next(first.ref, { sequence: 2, quantity: "0.3" }), second);
  const stored_fills = f.db.prepare(`SELECT id,episode_id FROM fills WHERE order_id=? ORDER BY executed_at`);
  const order_ref = first_leg.executions[0]!.refs.order_ref!;
  await wait_for_for_tests(() => stored_fills.all(order_ref).filter(fill => fill.episode_id === episode.id).length === 2);
  const fill_refs = stored_fills.all(order_ref).map(fill => fill.id);
  const second_cutoff = Date.now();
  const second_review = await review_at(second_cutoff);
  const second_leg = second_review.order_reviews?.find(row => row.refs.item_ref === sol_item);
  assert.ok(second_leg);
  assert.equal(second_leg.visible_base_quantity, "0.7");
  assert.equal(second_leg.quantity_delta, "-0.3");
  assert.equal(second_leg.cancellation, null);
  assert.deepEqual(second_leg.executions.map(fill => [fill.refs.fill_ref, fill.quantity, fill.visible_base_quantity, fill.quantity_delta]),
    [[fill_refs[0], "0.4", "0.4", "-0.6"], [fill_refs[1], "0.3", "0.7", "-0.3"]]);

  const cancelled = await f.simulator.cancel_remaining(first.ref);
  assert.deepEqual(await f.simulator.cancel_remaining(first.ref), cancelled);
  const reconciliation = f.db.prepare(`SELECT j.status FROM jobs j JOIN orders o ON o.attempt_id=j.attempt_id
    WHERE o.id=? AND j.kind='reconcile_order'`);
  await wait_for_for_tests(() => reconciliation.get(order_ref)?.status === "succeeded");
  assert.deepEqual(stored_fills.all(order_ref).map(fill => fill.id), fill_refs);
  const current = await f.app.api(`${path}/facts?refresh=1`);
  assert.equal(current.status, 200);
  assert.equal(session_facts.extend({ schema_version: z.literal(1) }).parse(await current.json()).account.status, "current");
  assert.equal((await f.trade("SOL", "0.2", "reduce")).episode_ref, episode.id);
  assert.deepEqual(f.episodes(), [episode]);
  assert.deepEqual(await review_at(first_cutoff), first_review);
  assert.deepEqual(await (await f.app.api(episode_at_first)).json(), first_episode_review);
  assert.doesNotMatch(JSON.stringify(first_episode_review), new RegExp(late));
  assert.deepEqual(await review_at(second_cutoff), second_review);
  assert.equal((await review_at(approval_at - 1)).order_reviews, undefined);
  const at_approval = (await review_at(approval_at)).order_reviews!;
  assert.equal(at_approval.length, 3);
  assert.ok(at_approval.every(row => row.executions.length === 0 && row.visible_base_quantity === null
    && row.episode_ref === null && row.cancellation === null));
  const result = await review_at();
  assert.equal(result.evaluated, 0);
  assert.equal(result.comparisons.length, 1);
  const rows = result.order_reviews!;
  assert.equal(rows.length, 4);
  const other_sol = rows.find(row => row.plan.market === "SOL" && row.refs.item_ref !== sol_item)!;
  assert.notEqual(other_sol.refs.decision_ref, approved.decision_ref);
  assert.notEqual(other_sol.executions[0]?.refs.order_ref, order_ref);
  assert.equal(other_sol.visible_base_quantity, "0.2");
  assert.equal(other_sol.quantity_delta, "0");
  assert.equal(other_sol.cancellation, null);
  for (const [index, [market, initial, target]] of sizes.entries()) {
    const row = rows.find(r => r.refs.item_ref === item_refs[index])!;
    const visible = market === "SOL" ? "0.7" : target;
    assert.equal(row.episode_ref, episode.id);
    assert.equal(row.plan.market, market);
    assert.equal(row.plan.system_version_ref, f.version_ref);
    assert.equal(row.refs.view_ref, approval_args.view_ref);
    assert.equal(row.refs.decision_ref, approved.decision_ref);
    assert.equal(row.refs.source_event_ref, event_ref);
    assert.equal(row.view_revision, 1);
    assert.equal(row.approved_at_ms, approval_at);
    assert.equal(row.mode, "simulated");
    assert.equal(row.position_basis?.record_ref, account.source.record_ref);
    assert.deepEqual(row.position_basis?.positions, [{ side: "short", quantity: initial }]);
    assert.equal(row.target_base_quantity, target);
    assert.equal(row.visible_base_quantity, visible);
    assert.equal(row.visible_signed_base_change, visible);
    assert.equal(row.quantity_delta, market === "SOL" ? "-0.3" : "0");
    assert.equal(row.executions.length, market === "SOL" ? 2 : 1);
    for (const fill of row.executions) {
      assert.match(fill.text, /模拟成交/);
      assert.equal(fill.episode_ref, episode.id);
      assert.equal(fill.refs.item_ref, row.refs.item_ref);
      assert.equal(fill.refs.decision_ref, row.refs.decision_ref);
      assert.equal(fill.refs.view_ref, row.refs.view_ref);
      assert.ok(fill.known_at_ms >= fill.at_ms && fill.at_ms >= approval_at);
    }
    assert.ok(row.known_at_approval.every(entry => entry.known_at_ms <= approval_at));
    assert.ok(row.known_at_approval.some(entry => entry.refs.event_ref === event_ref && entry.original === original));
    assert.ok(row.unknown.includes("invalidation_outcome") && row.unknown.includes("final_position"));
    assert.ok(!row.known_at_approval.some(entry => entry.refs.record_ref === late));
  }
  const btc = rows.find(r => r.refs.item_ref === btc_item)!;
  const eth = rows.find(r => r.refs.item_ref === eth_item)!;
  const sol = rows.find(r => r.refs.item_ref === sol_item)!;
  assert.partialDeepStrictEqual(btc.known_at_approval.find(e => e.refs.record_ref === contrary),
    { relation: "contradicts", verification: "unverified", original: "反证原话：小时线已接近收回，但仍不明确" });
  assert.ok(!eth.known_at_approval.some(e => e.refs.record_ref === contrary));
  assert.deepEqual(btc.protection_comparison, { status: "no_approved_leg", approved_minus_plan_trigger: null });
  assert.deepEqual(sol.protection_comparison, { status: "different_market", approved_minus_plan_trigger: null });
  assert.ok(sol.unknown.includes("actual_protection"));
  assert.equal(btc.cancellation, null);
  assert.equal(eth.cancellation, null);
  assert.ok(sol.cancellation);
  const cancellation_record = f.db.prepare(`SELECT r.id FROM orders o JOIN context_records r ON r.id=o.last_observation_id
    WHERE o.id=? AND o.status='cancelled'`).get(order_ref);
  assert.partialDeepStrictEqual(sol.cancellation, {
    refs: { record_ref: cancellation_record?.id, order_ref, attempt_ref: sol.executions[0]!.refs.attempt_ref },
    submitted_base_quantity: "1", reported_filled_base_quantity: "0.7", cancelled_base_quantity: "0.3", fills_match_report: true,
  });
  assert.ok(sol.cancellation.known_at_ms >= sol.cancellation.observed_at_ms && sol.cancellation.observed_at_ms > second_cutoff);
  assert.ok(!sol.unknown.includes("execution_coverage"));
  assert.deepEqual((await review_at(sol.cancellation.known_at_ms, sol.cancellation.observed_at_ms)).order_reviews, [sol]);
  assert.deepEqual((await review_at(sol.cancellation.known_at_ms - 1)).order_reviews?.find(row => row.refs.item_ref === sol_item), second_leg);
  const linked = z.object({ order_reviews: entry_review.shape.order_reviews.unwrap(), order_item_reviews: z.array(order_item_review) })
    .parse(await (await f.app.api(btc.review_url)).json());
  assert.deepEqual(new Map(linked.order_reviews.map(row => [row.refs.item_ref, row])),
    new Map(rows.map(row => [row.refs.item_ref, row])));
  assert.partialDeepStrictEqual(linked.order_item_reviews.find(row => row.refs.item_ref === btc_item), {
    execution_state: "confirmed", actual_base_quantity: "0.01", actual_quantity_delta: "0",
    terminal_order: { status: "filled", fills_match_report: true },
  });
  const archive = z.object({ timeline: z.array(z.object({ refs: z.object({ record_ref: z.uuid().optional() }) })) })
    .parse(await (await f.app.api(`${path}/review`)).json());
  assert.ok(archive.timeline.some(e => e.refs.record_ref === late));
  assert.equal((await f.app.api(btc.review_url, { authorized: false })).status, 401);
  const personal = await f.app.api("/v1/messages?scope=general", { method: "POST", id: randomUUID(),
    body: { text: "复盘最近解除套保的原计划和保护线" } });
  assert.equal(personal.status, 201);
  await wait_for_for_tests(() => requests.some(r => r.includes("复盘最近解除套保的原计划和保护线")), 10_000);
  const prompt = requests.find(r => r.includes("复盘最近解除套保的原计划和保护线"))!;
  assert.match(prompt, /order_reviews/);
  assert.ok(sol.executions.every(fill => prompt.includes(fill.refs.fill_ref!)) && prompt.includes(contrary));
  assert.ok(prompt.includes(sol.cancellation.refs.record_ref) && prompt.includes("cancelled_base_quantity"));
  assert.ok(!prompt.includes(late));
  assert.equal((await f.simulator.inspect()).receipts.length, 7);
  t.diagnostic(JSON.stringify({ account: "demo-empty", session_ref: f.session_ref, episode_ref: sol.episode_ref,
    system_version_ref: sol.plan.system_version_ref, view_ref: sol.refs.view_ref, view_revision: sol.view_revision,
    decision_ref: sol.refs.decision_ref, approved_at_ms: approval_at, historical_cutoffs_ms: [first_cutoff, second_cutoff],
    legs: [btc, eth, sol, other_sol].map(row => ({ market: row.plan.market, item_ref: row.refs.item_ref,
      target: row.target_base_quantity, visible: row.visible_base_quantity, delta: row.quantity_delta })),
    sol_fills: sol.executions.map(({ refs, at_ms, known_at_ms, quantity, visible_base_quantity, quantity_delta }) =>
      ({ fill_ref: refs.fill_ref, at_ms, known_at_ms, quantity, visible_base_quantity, quantity_delta })),
    cancellation: sol.cancellation, counterexample_ref: contrary, late_evidence_ref: late }));
  await replay_order_review_for_tests("multicoin", f.app, f.session_ref);
});

test("three-market decision review preserves independent choices, unknown and partial execution across Core restarts", {
  timeout: process.env.HRAFN_ITEM_REVIEW_FRAMES ? 150_000 : 60_000,
}, async t => {
  const f = await create_market_session_for_tests(t);
  const [btc, eth, sol] = ["BTC", "ETH", "SOL"] as const;
  const opened = [[btc, "0.01446", "0.015"], [eth, "0.9379", "0.94"], [sol, "43.02", "43.1"]] as const;
  const seed = await f.trade(btc, opened[0][2], "increase", f.version_ref, [opened[0][1]]);
  const { episode_ref } = seed;
  await f.simulator.cancel_remaining(seed.ref);
  for (const [market, quantity, requested] of opened.slice(1)) {
    const leg = await f.trade(market, requested, "increase", f.version_ref, [quantity]);
    assert.equal(leg.episode_ref, episode_ref);
    await f.simulator.cancel_remaining(leg.ref);
  }
  assert.deepEqual(await f.refresh(), opened.map(([market, quantity]) => [market, "short", quantity]));
  const simulation = { ...f.send, HRAFN_SIM_FAULT: "defer_acceptance" };
  async function restart(core: typeof f.core) {
    assert.ok(core.child.kill("SIGTERM"));
    const exit = await core.finished;
    assert.equal(exit.status, 0, exit.stderr);
    return f.app.start(simulation);
  }
  let core = await restart(f.core);
  const path = `/v1/sessions/${f.session_ref}`;
  const facts = await f.app.api(`${path}/facts?refresh=1`);
  assert.equal(facts.status, 200);
  const account = session_facts.extend({ schema_version: z.literal(1) }).parse(await facts.json()).account;
  assert.equal(account.status, "current");
  const pub = z.object(order_publication.shape).parse(await f.command({ kind: "order", items: opened.map(([market]) => f.intent(market,
    { kind: "proportion", ratio: "0.5", basis: account.source, basis_description: "按同一快照各减半", rounding_policy: "floor" },
    "reduce", f.version_ref, "回补一半空头，按后续走势再复议")) }));
  const [btc_item, eth_item, sol_item] = z.tuple([z.uuid(), z.uuid(), z.uuid()]).parse(pub.approve.args.item_refs);
  async function choose(item_ref: string, decision: "approve" | "defer" | "reject", state: string) {
    const result = await f.command({ ...pub.approve, args: { ...pub.approve.args, item_refs: [item_ref], decision } });
    assert.equal(result.state, state);
    assert.deepEqual(result.item_refs, [item_ref]);
    return z.uuid().parse(result.decision_ref);
  }
  const page = z.object({ order_item_reviews: z.array(order_item_review), order_reviews: entry_review.shape.order_reviews.unwrap() });
  async function review(as_of_ms?: number, episode?: string) {
    const query = new URLSearchParams();
    if (as_of_ms !== undefined) query.set("as_of_ms", String(as_of_ms));
    if (episode) query.set("episode_ref", episode);
    const response = await f.app.api(`${path}/review?${query}`);
    assert.equal(response.status, 200);
    return page.parse(await response.json());
  }
  const get_rows = ({ order_item_reviews }: z.infer<typeof page>) =>
    order_item_reviews.filter(row => row.refs.proposal_ref === pub.proposal_ref);
  const summary = (rows: ReturnType<typeof get_rows>) => rows.map(row => [row.plan.market, row.decision_state, row.submission.state,
    row.execution_state, row.target_base_quantity, row.submission.submitted_base_quantity, row.visible_base_quantity,
    row.quantity_delta, row.actual_base_quantity, row.actual_quantity_delta]);
  const blank = [null, null, null, null, null];
  assert.deepEqual(summary(get_rows(await review())), [
    [btc, "proposed", "not_sent", "not_sent", "0.00723", ...blank],
    [eth, "proposed", "not_sent", "not_sent", "0.46895", ...blank],
    [sol, "proposed", "not_sent", "not_sent", "21.51", ...blank],
  ]);

  const btc_approval = await choose(btc_item, "approve", "approved");
  const attempt = f.db.prepare(`SELECT id,client_order_id,status FROM order_attempts WHERE item_id=?`);
  await wait_for_for_tests(() => attempt.get(btc_item)?.status === "response_lost");
  const btc_attempt = z.object({ id: z.uuid(), client_order_id: z.string() }).parse(attempt.get(btc_item));
  const ledger_pending = await f.simulator.inspect();
  assert.equal(ledger_pending.receipts.length, 4);
  assert.equal(ledger_pending.orders.length, 3);
  const request = ledger_pending.receipts[3]!.request;
  assert.equal(request.client_order_id, btc_attempt.client_order_id);
  assert.deepEqual(request.trade, { market: btc, side: "buy", position_effect: "reduce" });
  assert.equal(request.quantity, "0.007");
  const sol_approval = await choose(sol_item, "approve", "approved");
  const eth_deferral = await choose(eth_item, "defer", "deferred");
  const queued_cutoff = Date.now();
  const queued = await review(queued_cutoff);
  assert.deepEqual(summary(get_rows(queued)), [
    [btc, "approved", "send_started", "unknown", "0.00723", "0.007", null, null, null, null],
    [eth, "deferred", "not_sent", "not_sent", "0.46895", ...blank],
    [sol, "approved", "not_sent", "not_sent", "21.51", ...blank],
  ]);
  assert.equal(attempt.get(sol_item), undefined);
  assert.ok(get_rows(queued)[2]?.submission.refs.job_ref);
  core = await restart(core);
  assert.deepEqual(await review(queued_cutoff), queued);
  assert.deepEqual(summary(get_rows(await review())), summary(get_rows(queued)));

  const sol_withdrawal = await choose(sol_item, "reject", "rejected");
  const eth_rejection = await choose(eth_item, "reject", "rejected");
  const withdrew_cutoff = Date.now();
  const withdrew = await review(withdrew_cutoff);
  assert.deepEqual(summary(get_rows(withdrew)), [
    [btc, "approved", "send_started", "unknown", "0.00723", "0.007", null, null, null, null],
    [eth, "rejected", "not_sent", "not_sent", "0.46895", ...blank],
    [sol, "withdrawn", "stopped_before_send", "not_sent", "21.51", ...blank],
  ]);
  const decisions = (row: ReturnType<typeof get_rows>[number]) => row.decisions.map(d => [d.action, d.refs.decision_ref]);
  assert.deepEqual(decisions(get_rows(withdrew)[1]!), [["defer", eth_deferral], ["reject", eth_rejection]]);
  assert.deepEqual(decisions(get_rows(withdrew)[2]!), [["approve", sol_approval], ["reject", sol_withdrawal]]);
  const ledger_withdrew = await f.simulator.inspect();
  assert.deepEqual(ledger_withdrew.receipts.map(r => r.request), ledger_pending.receipts.map(r => r.request));
  assert.deepEqual(ledger_withdrew.orders, ledger_pending.orders);
  assert.deepEqual(ledger_withdrew.fills, ledger_pending.fills);

  await f.simulator.release({ account_id: request.account_id, client_order_id: request.client_order_id });
  const partial = await f.fill_approved(btc_item, btc, "0.007", "reduce", ["0.003"]);
  assert.equal(partial.episode_ref, episode_ref);
  assert.deepEqual(partial.positions, [[btc, "short", "0.01146"], [eth, "short", "0.9379"], [sol, "short", "43.02"]]);
  const partial_cutoff = Date.now();
  const partial_page = await review(partial_cutoff, episode_ref);
  const partial_rows = get_rows(partial_page);
  assert.deepEqual(summary(partial_rows), [
    [btc, "approved", "accepted", "observed", "0.00723", "0.007", "0.003", "-0.00423", null, null],
    ...summary(get_rows(withdrew)).slice(1),
  ]);
  assert.deepEqual(partial_rows.map(row => row.episode_ref), [episode_ref, null, null]);
  assert.deepEqual(partial_page.order_reviews.map(row => row.refs.item_ref), [btc_item]);
  for (const [index, row] of partial_rows.entries()) {
    assert.equal(row.refs.view_ref, pub.approve.args.view_ref);
    assert.equal(row.refs.item_ref, pub.approve.args.item_refs[index]);
    assert.equal(row.plan.system_version_ref, f.version_ref);
    assert.equal(row.position_basis?.record_ref, account.source.record_ref);
    assert.deepEqual(row.position_basis?.positions, [{ side: "short", quantity: opened[index]![1] }]);
  }
  const [fill] = partial_rows[0]!.executions;
  assert.ok(fill);
  const stored = f.db.prepare("SELECT id FROM fills WHERE exchange_fill_id=?").get(partial.fills[0]!.fill_id);
  assert.partialDeepStrictEqual(fill.refs, { fill_ref: stored?.id, item_ref: btc_item, decision_ref: btc_approval, attempt_ref: btc_attempt.id });
  assert.deepEqual(partial_rows.slice(1).map(row => row.executions), [[], []]);
  assert.match(fill.source!, /^simulator:(?:history|fill_events)$/u);
  assert.ok(fill.refs.record_ref);
  assert.deepEqual(partial_rows.map(row => row.account_access), ["authorized", "authorized", "authorized"]);

  await f.simulator.cancel_remaining(partial.ref);
  const cancelled_order = f.db.prepare(`SELECT last_observation_id FROM orders WHERE attempt_id=? AND status='cancelled'`);
  await wait_for_for_tests(() => !!cancelled_order.get(btc_attempt.id));
  const latest = await review(undefined, episode_ref);
  const final_rows = get_rows(latest);
  assert.deepEqual(summary(final_rows), [
    [btc, "approved", "accepted", "confirmed", "0.00723", "0.007", "0.003", "-0.00423", "0.003", "-0.00423"],
    ...summary(get_rows(withdrew)).slice(1),
  ]);
  const terminal = final_rows[0]!.terminal_order;
  assert.partialDeepStrictEqual(terminal, { status: "cancelled", reported_filled_base_quantity: "0.003", fills_match_report: true,
    refs: { record_ref: cancelled_order.get(btc_attempt.id)?.last_observation_id, attempt_ref: btc_attempt.id } });
  assert.equal(latest.order_reviews[0]?.cancellation?.cancelled_base_quantity, "0.004");
  const evidence = process.env.HRAFN_ITEM_REVIEW_FRAMES;
  if (evidence) {
    await replay_order_item_review_for_tests(f.app, evidence, f.session_ref, episode_ref, pub.proposal_ref, async () => {
      await restart(core);
    });
  } else {
    await restart(core);
  }
  assert.deepEqual(await review(queued_cutoff), queued);
  assert.deepEqual(await review(withdrew_cutoff), withdrew);
  assert.deepEqual(await review(partial_cutoff, episode_ref), partial_page);
  assert.deepEqual(await review(undefined, episode_ref), latest);
  const ledger = await f.simulator.inspect();
  assert.deepEqual(ledger.receipts.map(r => r.request), ledger_pending.receipts.map(r => r.request));
  assert.deepEqual([ledger.receipts.length, ledger.orders.length, ledger.fills.length], [4, 4, 4]);
  assert.equal(f.db.prepare("SELECT count(*) n FROM outbox_messages WHERE target_snapshot_json->>'$.channel'<>'http'").get()?.n, 0);
  t.diagnostic(`Session ${f.session_ref}, episode ${episode_ref}`);
  t.diagnostic(`Proposal ${pub.proposal_ref}, view ${pub.approve.args.view_ref}`);
  t.diagnostic(`Cutoffs (queued, withdrawn, partial) ${queued_cutoff}, ${withdrew_cutoff}, ${partial_cutoff}`);
  for (const row of final_rows) {
    t.diagnostic(`${row.plan.market} item ${row.refs.item_ref}, target ${row.target_base_quantity}, actual ${row.actual_base_quantity}`);
    for (const decision of row.decisions) t.diagnostic(`${row.plan.market} ${decision.action} ${decision.refs.decision_ref}`);
  }
  t.diagnostic(`BTC attempt ${btc_attempt.id}, calculation ${final_rows[0]!.submission.refs.calculation_ref}`);
  t.diagnostic(`BTC fill ${fill.refs.fill_ref}, terminal observation ${terminal!.refs.record_ref}`);
  t.diagnostic("Reduction group: 1 simulator request, 1 fill, 0 non-HTTP outbox messages");
});

test("decision review isolates sessions and reveals only evidence known at the cutoff", async t => {
  const f = await create_market_session_for_tests(t);
  const path = `/v1/sessions/${f.session_ref}/review`;
  const page = z.object({ session_ref: z.uuid(), as_of_ms: z.int().nullable(), unknown: z.array(z.string()), episodes: z.array(z.object({
    episode_ref: z.uuid(), pinned_version_ref: z.uuid(), system_version: z.object({ content: z.object({ trading_logic: z.string() }) }),
    finished_at_ms: z.int().nullable(),
  })), timeline: z.array(z.looseObject({ kind: z.string(), episode_ref: z.uuid().nullable(), text: z.string(),
    refs: z.record(z.string(), z.string()), at_ms: z.int(), known_at_ms: z.int() })) });
  async function review(query = "") {
    const response = await f.app.api(path + query);
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    return page.parse(body);
  }
  const initial = await review();
  assert.deepEqual(initial.episodes, []);
  assert.ok(initial.unknown.includes("fill") && initial.unknown.includes("basis"));
  assert.ok(initial.timeline.every(entry => entry.kind !== "fill"));
  assert.equal((await f.app.api(`${path}?as_of_ms=10&as_of_ms=20`)).status, 400);
  assert.equal((await f.app.api(`${path}?as_of_ms=-1`)).status, 400);
  const { episode_ref } = await f.trade("BTC", "0.02", "increase");
  const other = await f.app.api("/v1/sessions", { method: "POST", id: randomUUID(), body: { name: "Other review" } });
  const other_ref = z.object({ session_ref: z.uuid() }).parse(await other.json()).session_ref;
  assert.equal((await f.app.api(`/v1/sessions/${other_ref}/review?episode_ref=${episode_ref}`)).status, 404);
  const filter = `?episode_ref=${episode_ref}`;
  const active = await review(filter);
  assert.equal(active.episodes[0]?.pinned_version_ref, f.version_ref);
  assert.equal(active.episodes[0]?.system_version.content.trading_logic, system.content.trading_logic);
  const fill = active.timeline.find(entry => entry.kind === "fill");
  assert.ok(fill);
  assert.equal(fill.mode, "simulated");
  assert.equal(fill.deviation, "unknown");
  assert.equal(fill.quantity, "0.02");
  assert.ok(fill.refs.fill_ref && fill.refs.order_ref && fill.refs.item_ref && fill.refs.decision_ref);
  assert.ok(active.timeline.some(entry => entry.kind === "proposal" && entry.refs.item_ref === fill.refs.item_ref && entry.text.includes("原判断")));
  assert.ok(active.timeline.some(entry => entry.kind === "decision" && entry.refs.decision_ref === fill.refs.decision_ref
    && entry.action === "approve" && entry.outcome === "accepted"));
  const before = await review(`?as_of_ms=${fill.at_ms - 1}`);
  assert.deepEqual(before.episodes, []);
  assert.ok(!JSON.stringify(before).includes(fill.refs.fill_ref));
  const time = { kind: "known", at_ms: fill.at_ms };
  const saved = await f.command({ kind: "record_evidence", args: { kind: "evidence", content: {
    claim: "late statement", sources: [{ kind: "current_input" }], event_time: time, published_time: time, acquired_time: time,
    market: { kind: "not_applicable", reason: "statement" }, verification: { kind: "unverified", limitations: "user only" },
    assessments: [{ relation: "supports", target: { kind: "episode", episode_ref } }], dependents: [],
  } } });
  assert.equal(saved.state, "recorded");
  await f.command({ kind: "discuss", text: "session discussion without episode attribution" });
  await f.trade("BTC", "0.02", "reduce");
  await wait_for_for_tests(() => f.episodes()[0]?.status === "ended");
  const revealed = await review(filter);
  assert.ok(revealed.episodes[0]?.finished_at_ms);
  const basis = revealed.timeline.find(entry => entry.refs.record_ref === saved.record_ref);
  assert.ok(basis && basis.known_at_ms > basis.at_ms && basis.text === "late statement");
  assert.equal(basis.verification, "unverified");
  const hidden = await review(`${filter}&as_of_ms=${basis.known_at_ms - 1}`);
  assert.equal(hidden.episodes[0]?.finished_at_ms, null);
  assert.ok(!JSON.stringify(hidden).includes("late statement"));
  assert.deepEqual(hidden.timeline.filter(entry => entry.kind === "fill"), [fill]);
  assert.ok((await review(`${filter}&as_of_ms=${basis.known_at_ms}`)).timeline.some(entry => entry.text === basis.text));
  assert.ok(!revealed.timeline.some(entry => entry.kind === "discussion"));
  assert.ok((await review()).timeline.some(entry => entry.kind === "discussion" && entry.episode_ref === null));
  const next = await f.trade("ETH", "0.2", "increase", f.version_ref, ["0.1", "0.1"]);
  assert.notEqual(next.episode_ref, episode_ref);
  assert.deepEqual((await review(filter)).timeline, revealed.timeline);
  const second = await review(`?episode_ref=${next.episode_ref}`);
  assert.deepEqual(second.timeline.filter(entry => entry.kind === "fill").map(entry => [entry.market, entry.visible_quantity,
    entry.quantity_delta]), [["ETH", "0.1", "-0.1"], ["ETH", "0.2", "0"]]);
  assert.ok(second.unknown.includes("basis"));
  const response = await f.app.api("/v1/personal/entry-review");
  const summary = entry_review.extend({ schema_version: z.literal(1) }).parse(await response.json());
  assert.equal(summary.evaluated, 0);
  assert.equal(summary.comparisons.length, 2);
  const [split, original] = summary.comparisons;
  assert.equal(split?.episode_ref, next.episode_ref);
  assert.equal(split.mode, "simulated");
  assert.deepEqual(split.executions.map(e => [e.visible_quantity, e.quantity_delta, e.adverse_limit_delta]),
    [["0.1", "-0.1", null], ["0.2", "0", null]]);
  assert.ok(split.unknown.includes("slippage"));
  assert.equal(original?.episode_ref, episode_ref);
  assert.equal(original.executions.length, 1);
  assert.equal(original.pinned_version_ref, f.version_ref);
  const approval = original.timeline.find(e => e.refs.decision_ref === fill.refs.decision_ref);
  assert.ok(approval && original.timeline.some(e => e.text.includes("原判断")));
  assert.equal(original.decision_at_ms, approval.at_ms);
  assert.equal(original.decision_to_fill_ms, fill.at_ms - approval.at_ms);
  assert.ok(original.timeline.every(e => e.known_at_ms <= approval.at_ms));
  assert.ok(original.unknown.includes("basis"));
  assert.doesNotMatch(JSON.stringify(original), /late statement/);
  assert.match(JSON.stringify(await (await f.app.api(original.review_url)).json()), /late statement/);
});

test("three short markets close together and only a separately approved upgrade changes a later episode", { timeout: 90_000 }, async t => {
  const f = await create_market_session_for_tests(t);
  const { session_ref, version_ref, db, episodes, recaps } = f;
  const ids = new Set<string>();
  for (const [market, quantity] of sizes) ids.add((await f.trade(market, quantity, "increase")).episode_ref);
  const [first] = episodes();
  assert.ok(first);
  assert.equal(first.status, "ongoing");
  assert.equal(first.pinned_version_id, version_ref);
  assert.deepEqual([...ids], [first.id]);
  const upgrade = { ...system, content: { ...system.content, position_management: "资金不变，出场复核后一次平仓" },
    completed_episode_refs: [first.id] };
  const watch = db.prepare("SELECT status,pinned_version_id FROM watches WHERE id=?");
  async function register(scope: object, purpose: string) {
    const command = await f.command({ kind: "register_watch", args: { kind: "create", draft: { kind: "observation",
      system_version_ref: version_ref, scope, purpose, trigger: { kind: "mark_replay", signal: "btc_hour_reclaim_previous_utc_day_low" } } } });
    const id = z.uuid().parse(command.watch_ref);
    await wait_for_for_tests(() => watch.get(id)?.status === "active");
    return id;
  }
  const system_watch = await register({ kind: "session", session_ref }, "空仓也复核 BTC 收回前低，供下一轮讨论");
  const episode_watch = await register({ kind: "episodes", episode_refs: [first.id] }, "只审阅本轮持仓退出");
  assert.equal((await f.command(upgrade)).reason, "invalid_basis");
  for (const [index, partial] of (await f.halve_shorts()).entries()) {
    assert.equal(partial.episode_ref, first.id);
    assert.deepEqual(partial.positions, sizes.map(([market, size, half], i) => [market, "short", i <= index ? half : size]));
    assert.deepEqual(episodes(), [first]);
  }
  for (const [index, [market,, quantity]] of sizes.entries()) {
    assert.deepEqual(episodes(), [first]);
    assert.deepEqual(recaps(), []);
    const result = await f.trade(market, quantity, "reduce", version_ref, market === "BTC" ? ["0.006", "0.004"] : [quantity]);
    assert.equal(result.episode_ref, first.id);
    assert.deepEqual(result.positions, sizes.slice(index + 1).map(([symbol,, half]) => [symbol, "short", half]));
    if (result.positions.length) {
      assert.equal((await f.command({ kind: "read_recap", episode_ref: first.id })).reason, "episode_ongoing");
      assert.equal(watch.get(episode_watch)?.status, "active");
    }
  }
  await wait_for_for_tests(() => episodes()[0]?.status === "ended");
  const [ended] = episodes();
  assert.ok(ended?.closure_record_id && ended.finished_at !== null && ended.finished_at >= ended.started_at);
  assert.equal(ended.id, first.id);
  assert.deepEqual(recaps().map(job => job.dedupe_key), [`recap:${first.id}`]);
  await wait_for_for_tests(() => recaps()[0]?.status === "succeeded");
  await wait_for_for_tests(() => watch.get(episode_watch)?.status === "cancelled");
  assert.equal(watch.get(system_watch)?.status, "active");
  assert.equal(watch.get(system_watch)?.pinned_version_id, version_ref);
  const simulator_before_follow_up = await f.simulator.inspect();
  const replayed = await f.command(build_reclaim_replay_for_tests());
  assert.equal(replayed.triggered, 1);
  const wake = db.prepare(`SELECT i.id,c.session_id,j.status,m.status delivery,m.content_json->>'text' text
    FROM inbox_events i JOIN conversation_scopes c ON c.id=i.scope_id
    JOIN jobs j ON j.scope_id=c.id AND j.kind='session_driver' AND j.status='queued'
    JOIN outbox_messages m ON m.scope_id=c.id AND m.dedupe_key='follow:'||i.id
    WHERE i.kind='watch' AND i.payload_json->>'watch_ref'=? AND i.payload_json->>'$.source.record_ref'=?`)
    .get(system_watch, z.uuid().parse(replayed.record_ref));
  assert.ok(wake);
  assert.equal(wake.session_id, session_ref);
  assert.equal(wake.delivery, "sent");
  assert.match(String(wake.text), /最低 96，收盘 105.*前一 UTC 日低点 98/);
  const discussion = await f.command({ kind: "discuss", follow_up_ref: wake.id, text: "空仓，继续复核新区间与再破前低两支",
    branches: ["收回后观察新区间", "再破前低时重新讨论"], sources: [{ record_ref: replayed.record_ref, revision: 1 }] });
  assert.equal(discussion.state, "discussed");
  const memory = db.prepare(`SELECT r.content_json->>'content' text FROM context_records r
    JOIN context_links l ON l.source_record_id=r.id AND l.relation='derived_from'
    WHERE r.kind='memory' AND r.session_id=? AND l.target_record_id=?`);
  const discussion_ref = z.uuid().parse(discussion.record_ref);
  await wait_for_for_tests(() => !!memory.get(session_ref, discussion_ref));
  assert.match(String(memory.get(session_ref, discussion_ref)?.text), /收回后观察新区间\n再破前低时重新讨论/);
  const interpretation = "事后解释：BTC 回补后一笔提高成交均价，价差本身不足以说明原假设失效。";
  const unknown = { kind: "unknown", reason: "原材料未提供独立时间" };
  const evidence = await f.command({ kind: "record_evidence", args: { kind: "evidence", content: {
    claim: interpretation, sources: [{ kind: "current_input" }], event_time: unknown, published_time: unknown, acquired_time: unknown,
    market: { kind: "not_applicable", reason: "对本轮操作的事后看法" },
    verification: { kind: "unverified", limitations: "用户复盘判断" }, dependents: [],
    assessments: [{ relation: "supports", target: { kind: "episode", episode_ref: first.id } }],
  } } });
  assert.equal(evidence.state, "recorded");
  assert.deepEqual(await f.simulator.inspect(), simulator_before_follow_up);
  const history = await f.app.cli(["session", session_ref, "--limit", "100"]);
  assert.equal(history.status, 0, history.stderr);
  const archive_history = JSON.parse(history.stdout);
  assert.partialDeepStrictEqual(archive_history, {
    episodes: [{ episode_ref: first.id, status: "ended", pinned_version_ref: version_ref, closure_record_ref: ended.closure_record_id }],
    context: { records: [{ kind: "recap" }] },
  });
  const archive = db.prepare(`SELECT id,content_json->>'content' text FROM context_records
    WHERE session_id=? AND kind='recap' AND content_json->>'$.episode_refs[0]'=?`).get(session_ref, first.id);
  assert.ok(archive);
  const request_id = randomUUID();
  const read = async () => {
    const result = await f.app.cli(["session", session_ref, "--request-id", request_id], JSON.stringify({ kind: "read_recap" }));
    assert.equal(result.status, 0, result.stderr);
    return z.looseObject({ state: z.literal("recap_available"), episode_ref: z.literal(first.id), record_ref: z.uuid(),
      text: z.string() }).parse(JSON.parse(result.stdout));
  };
  const first_read = await read();
  assert.equal(first_read.record_ref, archive.id);
  assert.equal(first_read.text, archive.text);
  for (const [market] of sizes) assert.ok(first_read.text.includes(market));
  assert.match(first_read.text, /事前依据[^\n]+ · 1 份展示/);
  assert.match(first_read.text, /事中调整 · 6 份展示/);
  assert.match(first_read.text, /执行事实\n[\s\S]*BTC 买入减仓 3 笔/);
  assert.match(first_read.text, /成本口径[^\n]+BTC 空头 -0\.004[^\n]+成交费 未报告[^\n]+净损益未核实/);
  assert.match(first_read.text, /事后解读 · 仅凭成交价差无法判断/);
  assert.ok(first_read.text.length < 1200);
  assert.ok(!first_read.text.includes(interpretation));
  const record = z.object({ record_ref: z.uuid(), content: z.unknown() });
  const trace_schema = z.object({ episode_ref: z.literal(first.id), executed_at_ms: z.int(), approved_order: z.object({
    view_ref: z.uuid(), proposed_input_ref: z.uuid(), approval_input_ref: z.uuid(), item_ref: z.uuid(), decision_ref: z.uuid(),
    presented_at_ms: z.int(), approved_at_ms: z.int(), account_check: z.object({ record_ref: z.uuid(), revision: z.literal(1) }),
  }) });
  const { records, links } = z.object({ context: z.object({ records: z.array(record), links: z.array(z.unknown()) }) })
    .parse(archive_history).context;
  assert.ok(records.some(row => row.record_ref === evidence.record_ref && JSON.stringify(row.content).includes(interpretation)));
  assert.partialDeepStrictEqual(links, [{ source_record_id: evidence.record_ref, target_episode_id: first.id, relation: "supports" }]);
  const source_refs = z.object({ sources: z.array(z.object({ record_ref: z.uuid(), revision: z.literal(1) })) })
    .parse(records.find(row => row.record_ref === archive.id)?.content).sources;
  const source_trace = source_refs.filter(source => source.record_ref !== ended.closure_record_id).map(source =>
    trace_schema.parse(records.find(row => row.record_ref === source.record_ref)?.content));
  assert.equal(source_trace.length, 10);
  const initial = source_trace[0]!;
  const revision = source_trace[3]!;
  assert.ok(initial.approved_order.approved_at_ms <= first.started_at);
  assert.ok(revision.approved_order.presented_at_ms > first.started_at);
  for (const [trace, original] of [[initial, "原判断：反弹未收回先前区间"], [revision, "事中调整：小时线收回支撑"]] as const) {
    const { view_ref, proposed_input_ref, approval_input_ref, decision_ref, approved_at_ms, account_check } = trace.approved_order;
    assert.ok(approved_at_ms <= trace.executed_at_ms);
    assert.ok(first_read.text.includes(view_ref) && first_read.text.includes(decision_ref));
    const path = `/v1/sessions/${session_ref}/views/${view_ref}`;
    const response = await f.app.api(path);
    assert.equal(response.status, 200);
    const view = z.object({ text: z.string(), calculation_basis: z.object({ input_ref: z.uuid() }) }).parse(await response.json());
    assert.ok(view.text.includes(original));
    assert.equal(view.calculation_basis.input_ref, proposed_input_ref);
    const event = db.prepare("SELECT payload_json,received_at FROM inbox_events WHERE id=?");
    assert.ok(String(event.get(proposed_input_ref)?.payload_json).includes(original));
    assert.ok(String(event.get(approval_input_ref)?.payload_json).includes(view_ref));
    const snapshot = db.prepare("SELECT created_at,revision FROM context_records WHERE id=?").get(account_check.record_ref);
    assert.equal(snapshot?.revision, account_check.revision);
    assert.ok(z.int().parse(snapshot?.created_at) <= trace.executed_at_ms);
  }
  assert.deepEqual(await read(), first_read);
  const second = await f.trade("BTC", "0.01", "increase");
  assert.notEqual(second.episode_ref, first.id);
  const operating_state = () => ({ version: db.prepare("SELECT default_version_id FROM trading_sessions WHERE id=?").get(session_ref),
    binding: db.prepare("SELECT id,status,binding_generation FROM account_bindings WHERE session_id=?").all(session_ref),
    orders: db.prepare("SELECT id,approval_decision_id,status FROM proposal_items WHERE session_id=? AND kind='order'").all(session_ref),
    arrangements: db.prepare("SELECT id,intent_json,status FROM proposal_items WHERE session_id=? AND kind='arrangement'").all(session_ref),
    episodes: episodes(), watch: watch.get(system_watch) });
  const unchanged = operating_state();
  const { approve } = display.parse(await f.command(upgrade));
  assert.deepEqual(operating_state(), unchanged);
  for (const decision of ["defer", "reject"]) {
    const result = await f.command({ ...approve, args: { ...approve.args, decision } });
    assert.equal(result.state, decision === "defer" ? "deferred" : "rejected");
    assert.deepEqual(operating_state(), unchanged);
  }
  assert.equal((await f.command(approve)).reason, "already_decided");
  assert.deepEqual(operating_state(), unchanged);
  const new_version = z.uuid().parse((await f.confirm(upgrade)).version_ref);
  assert.notEqual(new_version, version_ref);
  assert.equal(episodes()[1]?.pinned_version_id, version_ref);
  assert.equal((await f.command(f.order("BTC", "0.01", "reduce", new_version))).reason, "invalid_order_basis");
  assert.equal((await f.trade("BTC", "0.01", "reduce")).episode_ref, second.episode_ref);
  await wait_for_for_tests(() => episodes()[1]?.status === "ended");
  const third = await f.trade("ETH", "0.1", "increase", new_version);
  assert.deepEqual(episodes().map(row => [row.id, row.pinned_version_id]), [
    [first.id, version_ref], [second.episode_ref, version_ref], [third.episode_ref, new_version],
  ]);
  assert.deepEqual(episodes()[0], ended);
  assert.partialDeepStrictEqual(await f.command({ kind: "read_recap", episode_ref: first.id }), {
    state: "recap_available", record_ref: archive.id, episode_ref: first.id, text: archive.text,
  });
  await wait_for_for_tests(() => recaps().filter(row => row.status === "succeeded").length === 2);
  const combined = await f.command({ kind: "read_recap", episode_refs: [second.episode_ref, first.id] });
  assert.partialDeepStrictEqual(combined, { state: "recap_combined", text_omitted: false, recaps: [
    { state: "recap_available", episode_ref: second.episode_ref },
    { state: "recap_available", episode_ref: first.id, record_ref: archive.id, text: archive.text },
  ] });
  assert.equal(recaps().length, 2);
  const arrangement = await f.confirm({ kind: "arrangement",
    arrangement: { judgment: "继续观察收回与再破", capital: "保持原模拟资金", risk: "减少暴露须单独批准" } });
  assert.equal(arrangement.state, "confirmed");
  const final_state = operating_state();
  assert.equal(final_state.arrangements.length, 1);
  const candidate = display.parse(await f.command({ ...upgrade, completed_episode_refs: [first.id, second.episode_ref] }));
  assert.deepEqual(operating_state(), final_state);
  assert.equal((await f.command({ ...candidate.approve, args: { ...candidate.approve.args, decision: "reject" } })).state, "rejected");
  assert.deepEqual(operating_state(), final_state);
  assert.equal((await f.simulator.inspect()).receipts.length, 12);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  t.diagnostic(JSON.stringify({ session_ref, episode: first.id, recap: first_read, empty_session_watch: wake,
    original: initial.approved_order, adjustment: revision.approved_order, combined: combined.state,
    next_episode: second.episode_ref, future_episode: third.episode_ref }));
});

test("an ordinary reply about a closed Episode stops exposing fills after account read revocation", { timeout: 40_000 }, async t => {
  const tools = { TOOL_RUNTIME_PORT: String(await reserve_port_for_tests()), TOOL_RUNTIME_TOKEN: randomUUID() };
  const telegram = await create_telegram_fixture_for_tests(t);
  const f = await create_market_session_for_tests(t, { entry: "tests/scenarios/paused-recap.ts", core_env: tools, telegram });
  await f.trade("BTC", "0.01", "increase");
  await f.trade("BTC", "0.01", "reduce");
  await wait_for_for_tests(() => f.episodes()[0]?.status === "ended" && f.core.stdout.includes("recap_claimed"));
  assert.equal(f.db.prepare("SELECT count(*) n FROM context_records WHERE kind='recap'").get()?.n, 0);

  const model_context = z.object({ fills: z.array(history_fill), history: z.array(z.object({ reply: z.string().nullable() })) });
  const seen: z.infer<typeof model_context>[] = [];
  const model = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const { messages: [first] } = z.object({ messages: z.tuple([z.object({ content: z.string() })], z.unknown()) })
      .parse(JSON.parse(Buffer.concat(chunks).toString()));
    const { context } = z.object({ context: model_context }).parse(JSON.parse(first.content));
    seen.push(context);
    const price = context.fills[0]?.price;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ id: randomUUID(), type: "message", role: "assistant", model: "synthetic-fills", stop_reason: "end_turn",
      usage: { input_tokens: 10, output_tokens: 10 }, content: [{ type: "text", text: price ? `最近成交价 ${price}` : "当前无可读成交" }] }));
  });
  model.listen(0, "127.0.0.1");
  await once(model, "listening");
  const address = model.address();
  assert.ok(address && typeof address !== "string");
  t.after(() => { model.close(); model.closeAllConnections(); });
  const agent = run_entry_for_tests("src/bootstrap/main.ts", ["--roles=agent"], { ...tools, HRAFN_DB_PATH: f.app.db,
    TEST_MODEL: "synthetic-fills", TEST_MODEL_KEY: randomUUID(), TEST_MODEL_URL: `http://127.0.0.1:${address.port}` });
  t.after(async () => { agent.child.kill("SIGTERM"); await agent.finished; });

  const scope = `?scope=session:${f.session_ref}`;
  async function ask() {
    const id = randomUUID();
    const response = await f.app.api(`/v1/messages${scope}`, { method: "POST", id, body: { text: "最近成交价是多少？" } });
    assert.equal(response.status, 201);
    const { event_ref } = z.object({ event_ref: z.uuid() }).parse(await response.json());
    await wait_for_for_tests(() => !!f.db.prepare("SELECT 1 FROM outbox_messages WHERE dedupe_key='http:reply:'||?").get(event_ref), 8000);
    return id;
  }
  async function read(id: string) {
    const result = await f.app.api(`/v1/results/${id}${scope}`);
    assert.equal(result.status, 200);
    return z.object({ state: z.literal("reply"), text: z.string() }).parse(await result.json()).text;
  }
  async function read_dialogue() {
    const response = await f.app.api(`/v1/sessions/${f.session_ref}/messages?limit=50`);
    assert.equal(response.status, 200);
    return z.object({ messages: z.array(z.object({ request_id: z.string(),
      result: z.object({ state: z.literal("reply"), text: z.string() }) })) }).parse(await response.json()).messages;
  }
  const id = await ask();
  const original = `最近成交价 ${history_fill.parse(seen[0]?.fills[0]).price}`;
  assert.equal(await read(id), original);
  assert.deepEqual(await read_dialogue(), [{ request_id: id, result: { state: "reply", text: original } }]);

  await f.trade("ETH", "0.01", "increase");
  assert.equal(await read(id), original, "an unrelated fill must leave the original reply available");
  let deliveries = 0;
  telegram.hooks.set("sendMessage", ({ args }, response) => {
    if (typeof args.text !== "string" || !args.text.startsWith("最近成交价 ")) return false;
    if (++deliveries !== 1) return false;
    using sql = new DatabaseSync(f.app.db, { timeout: 1500 });
    assert.equal(sql.prepare(`UPDATE accounts SET read_authorization_json='{"account_facts":false,"revision":1}'
      WHERE id='demo-empty'`).run().changes, 1);
    response.writeHead(429).end(JSON.stringify({ ok: false, error_code: 429, parameters: { retry_after: 1 } }));
    return true;
  });
  telegram.updates.push(telegram_message_for_tests(2, "最近成交价是多少？", { thread: topic_id }));
  const delivery = () => f.db.prepare(`SELECT o.status,o.attempts FROM outbox_messages o
    JOIN inbox_events e ON o.dedupe_key='telegram:reply:'||e.id WHERE e.source='telegram:781' AND e.source_event_id='2'`).get();
  await wait_for_for_tests(() => ["sent", "cancelled"].includes(String(delivery()?.status)), 8000);
  assert.deepEqual({ ...delivery() }, { status: "cancelled", attempts: 2 });
  assert.equal(deliveries, 1, "the revoked reply must not reach the Telegram endpoint on retry");

  const next = await ask();
  assert.deepEqual(seen.at(-1)?.fills, []);
  assert.equal(await read(next), "当前无可读成交");
  const unavailable = "当前无法查看这条回复。请重新查询。";
  assert.equal(await read(id), unavailable);
  assert.deepEqual(await read_dialogue(), [
    { request_id: id, result: { state: "reply", text: unavailable } },
    { request_id: next, result: { state: "reply", text: "当前无可读成交" } },
  ]);
  assert.deepEqual(seen.at(-1)?.history, [{ reply: null }]);
});

const rounds = process.argv.includes("--twenty-rounds") ? 20 : 2;

test(`receive the next input after each of ${rounds} closures while a recap is in flight`, { timeout: 120_000 }, async t => {
  const f = await create_market_session_for_tests(t, { entry: "tests/scenarios/paused-recap.ts" });
  const { app, db, core, recaps, episodes, session_ref } = f;
  const scope = `session:${session_ref}`;
  const event = db.prepare(`SELECT id, scope_id, seq, received_at, json_extract(payload_json,'$.text') text
    FROM inbox_events WHERE source='http' AND source_event_id=? AND kind='user_message'`);
  const stored = db.prepare(`SELECT id FROM context_records WHERE session_id=? AND kind='recap'`);
  const receipts = new Map<string, string>();
  const elapsed: number[] = [];
  for (let round = 1; round <= rounds; round++) {
    const opened = await f.trade("BTC", "0.01", "increase");
    assert.equal(episodes().length, round);
    const closed = await f.trade("BTC", "0.01", "reduce");
    assert.deepEqual(closed.positions, []);
    assert.equal(closed.episode_ref, opened.episode_ref);
    await wait_for_for_tests(() => episodes().at(-1)?.status === "ended");
    if (round === 1) await wait_for_for_tests(() => core.stdout.includes("recap_claimed"));
    const pending = recaps();
    assert.equal(pending.length, round);
    assert.equal(pending.at(-1)?.dedupe_key, `recap:${closed.episode_ref}`);
    assert.equal(pending[0]?.status, "running");
    assert.ok(pending.slice(1).every(row => row.status === "queued"));
    assert.partialDeepStrictEqual(await f.command({ kind: "read_recap" }), {
      state: "recap_pending", progress: round === 1 ? "running" : "queued", episode_ref: closed.episode_ref,
    });
    const request = randomUUID();
    const text = `synthetic next input ${round}`;
    const started = performance.now();
    const sent_at_ms = Date.now();
    const result = await app.api(`/v1/messages?scope=${scope}`, { method: "POST", id: request, body: { text } });
    assert.equal(result.status, 201);
    const receipt = z.object({ kind: z.literal("accepted"), event_ref: z.uuid(), scope_ref: z.uuid(), seq: z.int() })
      .parse(await result.json());
    const acknowledged_at_ms = Date.now();
    const row = event.get(request);
    const readable_at_ms = Date.now();
    const elapsed_ms = Math.round(performance.now() - started);
    assert.equal(row?.id, receipt.event_ref);
    assert.equal(row.scope_id, receipt.scope_ref);
    assert.equal(row.seq, receipt.seq);
    assert.equal(row.text, text);
    const received_at_ms = z.int().parse(row.received_at);
    assert.ok(sent_at_ms <= received_at_ms && received_at_ms <= acknowledged_at_ms && acknowledged_at_ms <= readable_at_ms);
    receipts.set(request, receipt.event_ref);
    elapsed.push(elapsed_ms);
    t.diagnostic(JSON.stringify({ round, sent_at_ms, received_at_ms, acknowledged_at_ms, readable_at_ms, elapsed_ms }));
    const replay = await app.api(`/v1/receipts/${request}?scope=${scope}`);
    assert.equal(replay.status, 200);
    assert.partialDeepStrictEqual(await replay.json(), { event_ref: receipt.event_ref, seq: receipt.seq });
    assert.deepEqual(recaps(), pending);
    assert.equal(stored.all(session_ref).length, 0);
    assert.equal((await f.command({ kind: "withdraw_text", input_ref: receipt.event_ref })).state, "withdrawn");
  }
  assert.equal(new Set(receipts.values()).size, rounds);
  for (const [request, id] of receipts) assert.equal(event.get(request)?.id, id);
  assert.equal(core.stdout.split("recap_claimed").length - 1, 1);
  assert.equal(db.prepare("SELECT count(*) n FROM agent_runs").get()?.n, 0);
  core.child.kill("SIGKILL");
  assert.equal((await core.finished).signal, "SIGKILL");
  const restarted = await app.start(f.send);
  await wait_for_for_tests(() => recaps().every(job => job.status === "succeeded"), 40_000);
  assert.equal(recaps().length, rounds);
  assert.equal(stored.all(session_ref).length, rounds);
  const recovered = db.prepare(`SELECT j.id job,t.id tool,r.id record,o.id message,json_extract(j.payload_json,'$.authorized.episode_refs[0]') episode
    FROM jobs j JOIN agent_steps s ON s.background_job_id=j.id
    JOIN tool_calls t ON t.step_id=s.id AND t.status='succeeded' AND t.tool_name='submit_background_result'
    JOIN context_records r ON r.session_id=? AND r.kind='recap'
      AND json_extract(r.content_json,'$.episode_refs[0]')=json_extract(j.payload_json,'$.authorized.episode_refs[0]')
    JOIN outbox_messages o ON o.scope_id=j.scope_id AND o.dedupe_key=j.dedupe_key
    WHERE j.kind='recap' AND j.status='succeeded' AND o.status='sent' AND o.delivery_result_json->>'kind'='api_available'
      AND o.content_json->>'text'=r.content_json->>'content' AND t.result_json->>'record_ref'=r.id
      AND t.result_json->>'message_ref'=o.id ORDER BY j.rowid`);
  const observations = recovered.all(session_ref);
  assert.deepEqual(observations.map(row => row.episode), episodes().map(row => row.id));
  for (const key of ["job", "tool", "record", "message"]) assert.equal(new Set(observations.map(row => row[key])).size, rounds);
  restarted.child.kill("SIGTERM");
  assert.equal((await restarted.finished).status, 0);
  await app.start(f.send);
  for (const [request, id] of receipts) {
    const receipt = await app.api(`/v1/receipts/${request}?scope=${scope}`);
    assert.equal(receipt.status, 200);
    assert.partialDeepStrictEqual(await receipt.json(), { event_ref: id });
    assert.equal(event.get(request)?.id, id);
  }
  assert.deepEqual(recovered.all(session_ref), observations);
  const ledger = await f.simulator.inspect();
  assert.deepEqual([ledger.receipts.length, ledger.orders.length, ledger.fills.length], [rounds * 2, rounds * 2, rounds * 2]);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  assert.equal(db.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok");
  elapsed.sort((a, b) => a - b);
  const middle = elapsed.length / 2;
  const pair = z.tuple([z.int(), z.int()]).parse(elapsed.slice(middle - 1, middle + 1));
  t.diagnostic(JSON.stringify({ rounds, unique_inputs: receipts.size, recaps: observations.length,
    request_to_read_ms: { min: elapsed[0], median: (pair[0] + pair[1]) / 2, max: elapsed.at(-1) } }));
});

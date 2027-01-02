import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import workers, { type WorkerOptions } from "node:worker_threads";
import { WebSocketServer, type WebSocket as ExchangeSocket } from "ws";
import { z } from "zod";
import { restore_user_message } from "../../src/adapters/http/protocol.js";
import { parse_role_config } from "../../src/bootstrap/config.js";
import { start_core } from "../../src/bootstrap/core.js";
import { chart_context_result, chart_drawing_result } from "../../src/contracts/chart.js";
import { candle_interval, candle_interval_ms, candles_result, get_candle_window } from "../../src/contracts/market.js";
import { market_watch_reply, market_watch_source } from "../../src/contracts/watch.js";
import { live_bid_unknown } from "../../src/watch/live-price-cross.js";
import { create_core_fixture_for_tests, reserve_port_for_tests, wait_for_for_tests } from "./core-fixture.js";
import { chat_id, create_telegram_fixture_for_tests, telegram_message_for_tests, topic_id, user_id } from "./telegram-fixture.js";
import { start_model_for_tests, tool } from "./watch-model-fixture.js";

const interval_ms = candle_interval_ms["15m"];
const cutoff = Date.parse("2025-11-01T19:45:00Z");
const original_price = "110244";
const revised_price = "110296";
const later_price = "110330";
const reason = "synthetic-private-revision: 前面这根针不算";
const private_text = /synthetic-private-|前面这根针不算/;
const confirmation = "确认观察 BTC 15m 这条线，实时买一从上方首次触及就提醒一次，不等收盘。";
const id = z.uuid();
const object = z.looseObject({});
const history_schema = z.looseObject({ watches: z.array(object), follow_up: z.array(object) });
const dialogue_schema = z.looseObject({ binding_epoch: id.optional(), messages: z.array(z.looseObject({ event_ref: id })) });

type ModelStep = Awaited<ReturnType<Awaited<ReturnType<typeof start_model_for_tests>>["next"]>>;

function get_snapshot_for_tests(step: ModelStep) {
  const shape = z.looseObject({ inputs: z.array(z.looseObject({ active: z.boolean(), input_ref: id, text: z.string().optional() })), context: object });
  const snapshot = shape.parse(JSON.parse(z.string().parse(step.body.messages[0]?.content)));
  const active = snapshot.inputs.find(input => input.active);
  assert.ok(active);
  return { active, context: snapshot.context };
}

function get_tool_result_for_tests(step: ModelStep, tool_id: string) {
  const schema = z.object({ type: z.literal("tool_result"), tool_use_id: z.string(), content: z.string(), is_error: z.boolean().optional() });
  const result = step.body.messages.flatMap(({ content }) => Array.isArray(content) ? content : [])
    .map(block => schema.safeParse(block).data).find(block => block?.tool_use_id === tool_id);
  assert.ok(result, `missing tool result for ${tool_id}`);
  return { value: JSON.parse(result.content) as unknown, error: result.is_error ?? false };
}

function answer_for_tests(step: ModelStep, text: string) {
  step.send([{ type: "text", text }], "end_turn");
}

async function create_market_for_tests(t: TestContext, now: () => number, cutoff: number) {
  const make_bar = (t: number, o: string, h: string, l: string, c: string) =>
    ({ s: "BTC", i: "15m", t, T: t + interval_ms - 1, o, h, l, c, v: "10" });
  const bars = [make_bar(cutoff - 2 * interval_ms, "110360", "110365", "110305", "110310"),
    make_bar(cutoff - interval_ms, revised_price, "110370", original_price, "110310")];
  const future = make_bar(cutoff, "110310", "110343", "110293", "110322");
  const requests: { startTime: number; endTime: number }[] = [];
  const fetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.protocol === "http:" && url.hostname === "127.0.0.1") return fetch(input, init);
    assert.equal(url.href, "https://api.hyperliquid.xyz/info");
    assert.equal(init?.method, "POST");
    const { req } = z.object({ type: z.literal("candleSnapshot"), req: z.object({ coin: z.literal("BTC"),
      interval: z.literal("15m"), startTime: z.int(), endTime: z.int() }) }).parse(JSON.parse(z.string().parse(init?.body)));
    requests.push(req);
    // The adapter must exclude a response candle outside the requested cutoff.
    return Response.json([...bars.filter(bar => bar.t >= req.startTime && bar.T <= req.endTime), future]);
  });
  const exchange = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(exchange, "listening");
  const address = exchange.address();
  assert.ok(address && typeof address === "object");
  const { port } = address;
  const subscriptions: ExchangeSocket[] = [];
  exchange.on("connection", socket => socket.on("message", bytes => {
    const value = object.parse(JSON.parse(String(bytes)));
    if (value.method !== "subscribe") return;
    assert.deepEqual(value.subscription, { type: "bbo", coin: "BTC" });
    subscriptions.push(socket);
  }));
  const NativeWebSocket = globalThis.WebSocket;
  let observed = 0;
  t.mock.method(globalThis, "WebSocket", class extends NativeWebSocket {
    constructor(url: string | URL) {
      assert.equal(String(url), "wss://api.hyperliquid.xyz/ws");
      super(`ws://127.0.0.1:${port}`);
      this.addEventListener("message", () => { observed++; });
    }
  });
  t.after(async () => {
    for (const socket of exchange.clients) socket.terminate();
    await new Promise<void>(resolve => exchange.close(() => resolve()));
  });
  async function get_subscription(index: number) {
    await wait_for_for_tests(() => !!subscriptions[index], 8000);
    return subscriptions[index]!;
  }
  async function send_bid(socket: ExchangeSocket, price: string, source_time_ms = now()) {
    const expected = observed + 1;
    socket.send(JSON.stringify({ channel: "bbo", data: { coin: "BTC", time: source_time_ms,
      bbo: [{ px: price, sz: "1" }, { px: "110400", sz: "1" }] } }));
    await wait_for_for_tests(() => observed === expected);
    return source_time_ms;
  }
  return { bars, future, requests, get_subscription, send_bid };
}

test("a paired Telegram Topic keeps its confirmed chart line through the first live bid touch", { timeout: 60_000 }, async t => {
  const wall_now = Date.now.bind(Date);
  let clock_offset = cutoff - wall_now();
  const now = () => wall_now() + clock_offset;
  t.mock.method(Date, "now", now);
  function get_clock_preload_for_tests() {
    const clock = `const wallNow = Date.now; Date.now = () => wallNow() + (${clock_offset});`;
    return `data:text/javascript,${encodeURIComponent(clock)}`;
  }
  // Runtime, Agent and their database workers must agree on input and lease times.
  const NativeWorker = workers.Worker;
  const clocked_worker = t.mock.method(workers, "Worker", class extends NativeWorker {
    constructor(filename: string | URL, options?: WorkerOptions) {
      super(filename, { ...options, execArgv: [...(options?.execArgv ?? process.execArgv), "--import", get_clock_preload_for_tests()] });
    }
  });
  syncBuiltinESMExports();
  t.after(() => {
    clocked_worker.mock.restore();
    syncBuiltinESMExports();
  });
  const market = await create_market_for_tests(t, now, cutoff);
  const app = await create_core_fixture_for_tests(t);
  const tg = await create_telegram_fixture_for_tests(t);
  const model = await start_model_for_tests(t);
  const tools = { TOOL_RUNTIME_PORT: String(await reserve_port_for_tests()), TOOL_RUNTIME_TOKEN: randomUUID() };
  const local = { ...tools, ...tg.env_for_database(app.db), HRAFN_DB_PATH: app.db, HRAFN_MARKET: "hyperliquid",
    API_PORT: String(app.port), API_AUTH_TOKEN: app.token };
  let core: Promise<void> | undefined;
  async function stop_core() {
    if (!core) return;
    process.emit("disconnect");
    await core;
    core = undefined;
  }
  t.after(stop_core);
  async function start_core_for_tests(user = user_id, allowed = `${user_id},43`) {
    const config = parse_role_config("core", { ...local, HRAFN_PERSONAL_TELEGRAM: `781:${chat_id}:${user}`, TELEGRAM_ALLOWED_USER_IDS: allowed });
    assert.ok(config.kind === "ok" && config.value.kind === "core");
    const polls = tg.calls.length;
    core = start_core(config.value, { accounts: [] });
    await Promise.race([wait_for_for_tests(() => tg.calls.slice(polls).some(call => call.method === "getUpdates"), 8000),
      core.then(() => assert.fail("Core stopped before polling Telegram"))]);
  }
  async function start_agent() {
    const agent = app.launch({ ...tools, ...model.env, NODE_OPTIONS: `--import=${get_clock_preload_for_tests()}` },
      "src/bootstrap/role-process.ts", "agent");
    await wait_for_for_tests(() => agent.stdout.includes("agent_ready"), 8000);
    return agent;
  }
  await start_core_for_tests();
  let agent = await start_agent();
  async function stop_agent() {
    assert.equal(agent.child.kill("SIGTERM"), true);
    assert.equal((await agent.finished).status, 0);
  }
  using db = new DatabaseSync(app.db, { readOnly: true, timeout: 2000 });
  const inbound = db.prepare(`SELECT e.id event_ref,e.scope_id,c.session_id,e.seq,e.payload_json,o.status,o.result_remote_message_id remote
    FROM inbox_events e JOIN conversation_scopes c ON c.id=e.scope_id LEFT JOIN outbox_messages o ON o.id=e.processing_json->>'message_ref'
    WHERE e.source=? AND e.source_event_id=?`);
  const events = () => db.prepare("SELECT id,scope_id,received_at,payload_json FROM inbox_events WHERE source=? ORDER BY seq").all(market_watch_source);
  const watches = db.prepare(`SELECT id,session_id,status,revision,pinned_version_id,trigger_generation,capability_status,
    registration_json->>'$.detail' detail,intent_json FROM watches WHERE session_id=? ORDER BY rowid`);
  const orders = () => db.prepare("SELECT count(*) n FROM order_attempts").get()?.n;
  let model_index = 0;
  async function next_model(event_ref: string) {
    const step = await model.next(model_index++).catch(error => {
      const run = db.prepare(`SELECT e.semantic_status,e.received_at,r.status,r.started_at,r.lease_expires_at,r.error_json
        FROM inbox_events e LEFT JOIN agent_runs r ON r.id=e.run_id WHERE e.id=?`).get(event_ref);
      const calls = db.prepare(`SELECT m.status,m.error_json FROM model_calls m JOIN agent_steps s ON s.id=m.step_id
        JOIN inbox_events e ON e.run_id=s.run_id WHERE e.id=? ORDER BY s.step_index`).all(event_ref);
      const config = db.prepare("SELECT version,apply_state FROM model_config_history").all();
      const jobs = db.prepare("SELECT kind,status,available_at FROM jobs").all();
      t.diagnostic(JSON.stringify({ stage: "model-dispatch-timeout", run, calls, config, jobs, agent_exited: agent.child.exitCode }));
      throw error;
    });
    assert.equal(get_snapshot_for_tests(step).active.input_ref, event_ref);
    return step;
  }
  async function request(path: string, status: number, options?: Parameters<typeof app.api>[1]) {
    const reply = await app.api(path, options);
    const body = object.parse(await reply.json());
    assert.equal(reply.status, status, String(body.error && JSON.stringify(body.error)));
    return body;
  }
  async function telegram_turn(update: ReturnType<typeof telegram_message_for_tests>, answer: string) {
    const key = String(update.update_id);
    tg.updates.push(update);
    await wait_for_for_tests(() => !!inbound.get("telegram:781", key), 8000);
    const row = z.object({ event_ref: id, session_id: id, scope_id: id }).parse(inbound.get("telegram:781", key));
    const step = await next_model(row.event_ref);
    assert.doesNotMatch(JSON.stringify(step.body), private_text);
    answer_for_tests(step, answer);
    await wait_for_for_tests(() => inbound.get("telegram:781", key)?.status === "sent", 8000);
    return { ...row, step, remote: z.string().parse(inbound.get("telegram:781", key)?.remote) };
  }
  const topics = [topic_id, topic_id + 1] as const;
  const open_updates = topics.map((thread, index) => telegram_message_for_tests(591 + index, "Synthetic Topic opening", { thread }));
  async function prepare_topic_for_tests(index: number, update: typeof open_updates[number], other_line?: { event_ref: string; annotation_index: number }) {
    const first = await telegram_turn(update, "Synthetic Topic opened");
    const session = first.session_id;
    const path = `/v1/sessions/${session}`;
    const scope = `session:${session}`;
    const command = (body: object) => request(path, 200, { method: "POST", id: randomUUID(), body });
    const post = (key: string, body: object, status = 201) => request(`/v1/messages?scope=${scope}`, status, { method: "POST", id: key, body });
    const submit = async (key: string, body: object) => {
      const accepted = z.object({ event_ref: id, scope_ref: id, seq: z.int().positive() }).parse(await post(key, body));
      assert.equal(accepted.scope_ref, first.scope_id);
      return { ...accepted, step: await next_model(accepted.event_ref) };
    };
    const delivered = (key: string) => wait_for_for_tests(() => inbound.get("http", key)?.status === "sent", 8000);
    const history = (desktop = true) => request(`${path}?limit=100${desktop ? "&desktop=1" : ""}`, 200).then(history_schema.parse);
    const dialogue = () => request(`${path}/messages?limit=100`, 200).then(dialogue_schema.parse);
    const nav = await request("/v1/sessions?navigation=1", 200);
    assert.ok(z.array(z.object({ session_ref: id })).parse(nav.sessions).some(item => item.session_ref === session));
    const proposal = await command({ kind: "system_version", content: { trading_logic: "Synthetic BTC support",
      entry_exit_conditions: "Synthetic observation", position_management: "No orders" } });
    const approved = await command(object.parse(proposal.approve));
    assert.equal(approved.state, "confirmed");
    const version_ref = id.parse(approved.version_ref);
    const viewport = { instrument: "BTC", interval: "15m", as_of_ms: cutoff,
      visible_from_ms: cutoff - 2 * interval_ms, visible_to_ms: cutoff };
    const chart = { venue: "hyperliquid", network: "MAINNET", instrument_type: "perpetual",
      instrument: "BTC", interval: "15m", as_of_ms: cutoff };
    const selection = { ...chart, annotations: [{ kind: "rectangle", start_ms: cutoff - 2 * interval_ms,
      end_ms: cutoff - interval_ms, start_price: "110375", end_price: original_price }] };
    const mark = { kind: "horizontal_line", start_ms: cutoff - interval_ms, price: original_price };
    const chart_key = `topic-${index}-chart`;
    const chart_turn = await submit(chart_key, { text: "synthetic-private-chart: 核对选区支撑", chart_context: viewport, discussion: selection });
    assert.deepEqual(restore_user_message(get_snapshot_for_tests(chart_turn.step).active.text!).discussion, selection);
    chart_turn.step.send([tool("chart", "get_chart_context", {})]);
    const chart_step = await next_model(chart_turn.event_ref);
    const drawing_source = chart_context_result.parse(get_tool_result_for_tests(chart_step, "chart").value);
    assert.equal(drawing_source.candles.status, "current");
    assert.deepEqual(drawing_source.candles.candles.map(bar => [bar.open_time_ms, bar.open, bar.high, bar.low, bar.close]),
      market.bars.map(bar => [bar.t, bar.o, bar.h, bar.l, bar.c]));
    assert.ok(drawing_source.candles.candles.every(bar => bar.close_time_ms <= cutoff));
    chart_step.send([tool("draw", "draw_chart", { context_ref: drawing_source.context_ref, drawings: [{ annotation: mark, label: "synthetic-private-drawing" }] })]);
    const draw_step = await next_model(chart_turn.event_ref);
    const [drawing] = chart_drawing_result.parse(get_tool_result_for_tests(draw_step, "draw").value).chart_drawings;
    assert.ok(drawing);
    answer_for_tests(draw_step, "synthetic-private-support: 以影线下沿作为原线");
    await delivered(chart_key);
    const line_key = `topic-${index}-line`;
    const price = index === 0 ? original_price : revised_price;
    const line_discussion = { ...chart, annotations: [{ ...mark, price }], ...(index > 0 && {
      adjustments: [{ annotation_index: 0, drawing_ref: drawing.drawing_ref, revision: drawing.revision }],
    }) };
    const line_text = index === 0 ? "synthetic-private-line: 用提交的支撑线" : `synthetic-private-line: 用提交的支撑线。${reason}`;
    const line_submission = { text: line_text, chart_context: viewport, discussion: line_discussion };
    const line_turn = await submit(line_key, line_submission);
    const comparison = get_snapshot_for_tests(line_turn.step);
    assert.deepEqual(restore_user_message(comparison.active.text!), { text: line_text, discussion: line_discussion });
    assert.deepEqual(comparison.context.verified_adjustments, index === 0 ? undefined : [{ annotation_index: 0,
      original_author: "agent", original: drawing, adjusted_author: "user", adjusted: { ...mark, price }, price_delta: { price: "52" } }]);
    line_turn.step.send([tool("prior-drawing", "get_chart_context", {})]);
    const prior_step = await next_model(line_turn.event_ref);
    const prior_drawing = get_tool_result_for_tests(prior_step, "prior-drawing");
    assert.equal(prior_drawing.error, false);
    const prior = chart_context_result.parse(prior_drawing.value);
    assert.deepEqual(prior.drawings, [drawing]);
    assert.deepEqual(prior.candles, { ...drawing_source.candles, observed_at_ms: prior.candles.observed_at_ms });
    const annotation = { ...prior.drawings[0]!.annotation, price };
    prior_step.send([tool("draw-from-prior", "draw_chart", { context_ref: prior.context_ref,
      drawings: [{ annotation, label: "synthetic-private-redraw" }] })]);
    const redraw = await next_model(line_turn.event_ref);
    const draw_result = get_tool_result_for_tests(redraw, "draw-from-prior");
    assert.equal(draw_result.error, false);
    assert.partialDeepStrictEqual(chart_drawing_result.parse(draw_result.value), { chart_drawings: [{ annotation, revision: 1 }] });
    answer_for_tests(redraw, "按买一触及提醒，还是等 15 分钟收盘再确认？");
    await delivered(line_key);
    assert.deepEqual(watches.all(session), []);
    const confirm_key = `topic-${index}-confirm`;
    const confirmed = await submit(confirm_key, { text: confirmation });
    assert.ok(JSON.stringify(confirmed.step.body).includes(line_turn.event_ref));
    assert.ok(confirmed.step.body.tools.some(({ name }) => name === "register_watch"));
    const trigger = { kind: "price_cross", instrument: "BTC", price, direction: "down", cooldown_ms: 0, once: true,
      line: { event_ref: line_turn.event_ref, annotation_index: 0 } };
    const register = (tool_id: string, value: object) => tool(tool_id, "register_watch", { kind: "create", draft: {
      kind: "observation", purpose: "BTC 支撑首触", trigger: value,
    } });
    confirmed.step.send([register("wrong-index", { ...trigger, line: { ...trigger.line, annotation_index: 1 } }),
      ...(other_line ? [register("wrong-session", { ...trigger, price: original_price, line: other_line })] : []),
      register("confirm", trigger)]);
    const registered = await next_model(confirmed.event_ref);
    assert.equal(get_tool_result_for_tests(registered, "wrong-index").error, true);
    if (index) assert.equal(get_tool_result_for_tests(registered, "wrong-session").error, true);
    const result = get_tool_result_for_tests(registered, "confirm");
    t.diagnostic(JSON.stringify({ stage: "registration", topic: index + 1, error: result.error, state: object.parse(result.value).kind ?? "receipt",
      watch_present: typeof object.parse(result.value).watch_ref === "string" }));
    assert.equal(result.error, false, JSON.stringify(result.value));
    const watch_ref = z.object({ watch_ref: id }).parse(result.value).watch_ref;
    answer_for_tests(registered, "观察已登记，等实时买一首触。");
    await delivered(confirm_key);
    await wait_for_for_tests(() => watches.get(session)?.status === "active", 8000);
    const before_move = watches.get(session);
    assert.equal(before_move?.id, watch_ref);
    assert.equal(before_move?.pinned_version_id, version_ref);
    assert.deepEqual(JSON.parse(z.string().parse(before_move?.intent_json)).trigger, trigger);
    const moved_key = `topic-${index}-move`;
    const moved = await submit(moved_key, { text: "synthetic-private-move: 这条异价线仅供讨论", chart_context: viewport,
      discussion: { ...chart, annotations: [{ ...mark, price: later_price }] } });
    answer_for_tests(moved.step, "保留已确认的观察条件。");
    await delivered(moved_key);
    assert.equal(watches.all(session).length, 1);
    assert.equal(watches.get(session)?.intent_json, before_move?.intent_json);
    assert.equal(watches.get(session)?.pinned_version_id, version_ref);
    const admitted = await dialogue();
    assert.ok(admitted.binding_epoch);
    assert.partialDeepStrictEqual(admitted.messages.find(row => row.event_ref === line_turn.event_ref), { text: line_text, discussion: line_discussion });
    t.diagnostic(JSON.stringify({ stage: "paired-api", topic: index + 1, navigation: 200, chart: 201, messages: 200,
      version_confirmed: true, watch_active: true, price, line_index: 0, post_confirmation_price: later_price }));
    return { first, session, path, history, dialogue, post, submit, delivered, line_turn, chart_turn,
      line_text, line_discussion, line_submission, trigger, watch_ref, version_ref };
  }
  const original = await prepare_topic_for_tests(0, open_updates[0]!);
  const revised = await prepare_topic_for_tests(1, open_updates[1]!, original.trigger.line);
  const sources = [original, revised];
  assert.notEqual(original.session, revised.session);
  assert.deepEqual({ ...original.trigger, price: null, line: null }, { ...revised.trigger, price: null, line: null });
  assert.ok(market.requests.length >= 2 && market.requests.every(({ endTime }) => endTime < cutoff));
  assert.equal(events().length, 0);
  assert.equal(tg.messages.size, 2, "private chart turns must produce no Telegram message");
  await stop_agent();
  const calls_before_hit = model_index;
  const market_reads_before_hit = market.requests.length;
  const original_socket = await market.get_subscription(0);
  // Both active Watches must reach the live subscriber before the first quote.
  await wait_for_for_tests(() => sources.every(source => watches.get(source.session)?.detail === live_bid_unknown));
  await market.send_bid(original_socket, "110309");
  await wait_for_for_tests(() => sources.every(source => watches.get(source.session)?.capability_status === "available"));
  original_socket.terminate();
  await wait_for_for_tests(() => sources.every(source => watches.get(source.session)?.capability_status === "degraded"));
  const socket = await market.get_subscription(1);
  await market.send_bid(socket, "110293");
  await wait_for_for_tests(() => sources.every(source => watches.get(source.session)?.capability_status === "available"));
  assert.equal(events().length, 0, "the first quote after a gap is only a baseline");
  const before_ms = await market.send_bid(socket, "110298");
  assert.equal(events().length, 0, "the upward recovery cannot trigger a downward Watch");
  const hit_ms = await market.send_bid(socket, "110293");
  await wait_for_for_tests(() => events().length === 1);
  assert.ok(hit_ms >= cutoff && hit_ms < cutoff + interval_ms);
  const [event] = events();
  assert.ok(event);
  const trigger_event_ref = id.parse(event.id);
  assert.equal(event.scope_id, revised.first.scope_id);
  const payload = z.looseObject({ checks: z.array(object).length(1) }).parse(JSON.parse(z.string().parse(event.payload_json)));
  assert.partialDeepStrictEqual(payload, { target: { channel: "telegram", chat_id: String(chat_id),
    topic: { kind: "topic", topic_id: String(topics[1]) } }, checks: [{ watch_ref: revised.watch_ref,
    system_version_ref: revised.version_ref, trigger: revised.trigger, disposition: "triggered", observation_mode: "live_bbo",
    previous: { price: "110298", source_time_ms: before_ms }, sample: { kind: "best_bid", price: "110293", source_time_ms: hit_ms } }] });
  assert.partialDeepStrictEqual(watches.get(original.session), { status: "active", trigger_generation: 0 });
  assert.partialDeepStrictEqual(watches.get(revised.session), { status: "completed", trigger_generation: 1 });
  assert.deepEqual((await revised.history()).follow_up, [], "a market event alone must not appear as a sent receipt");
  assert.equal(model.requests.length, calls_before_hit);
  assert.equal(market.requests.length, market_reads_before_hit, "the live trigger must not wait for candle reads");
  assert.equal(tg.messages.size, 2);
  t.diagnostic(JSON.stringify({ stage: "offline-live-trigger", original: 0, revised: 1, gap_first_quote: 0,
    upward_quote: 0, previous_bid: "110298", trigger_bid: "110293", closed: false }));

  agent = await start_agent();
  const triggered = await next_model(trigger_event_ref);
  const trigger_request = JSON.stringify(triggered.body);
  assert.doesNotMatch(trigger_request, private_text, "private reasons cannot enter the forum Watch request");
  assert.equal(trigger_request.includes(market.future.c), false, "the forming candle close cannot enter the trigger request");
  const reminder = "BTC 实时买一首次从上方触及观察线，当前 15 分钟 K 线尚未收盘。";
  const delivery = db.prepare(`SELECT id,status,result_remote_message_id remote,delivery_result_json->>'$.kind' result
    FROM outbox_messages WHERE scope_id=? AND dedupe_key=?`);
  const receipt = () => delivery.get(revised.first.scope_id, `${market_watch_reply}${trigger_event_ref}`);
  const sent_receipt = z.object({ id, status: z.literal("sent"), result: z.literal("sent"), remote: z.string() });
  // The loopback allocates consecutive IDs. Withhold its next send receipt until the unsent parent is rejected.
  const parent_id = Number(revised.first.remote) + 1;
  const parent = { message_id: parent_id, date: 1, chat: { id: chat_id }, from: { id: 781, is_bot: true },
    is_topic_message: true, message_thread_id: topics[1], text: "synthetic-private-forged-parent" };
  const as_reply_for_tests = (update_id: number, text: string, thread: number = topics[1], reply_to_message = parent) => {
    const update = telegram_message_for_tests(update_id, text, { thread });
    return { ...update, message: { ...update.message, reply_to_message, quote: { text: "synthetic-forged-quote", position: 0 } } };
  };
  const polled_through = (offset: number) => tg.calls.some(call => call.method === "getUpdates" && call.args.offset === offset);
  const release_send = Promise.withResolvers<void>();
  tg.hooks.set("sendMessage", async call => {
    if (call.args.text === reminder) await release_send.promise;
    return false;
  });
  answer_for_tests(triggered, reminder);
  try {
    await wait_for_for_tests(() => receipt()?.status === "sending"
      && tg.calls.some(call => call.method === "sendMessage" && call.args.text === reminder), 8000);
    assert.equal(receipt()?.remote, null);
    tg.updates.push(as_reply_for_tests(600, "Synthetic unsent parent reply"));
    await wait_for_for_tests(() => polled_through(601), 8000);
    assert.equal(inbound.get("telegram:781", "600"), undefined);
    assert.equal(model.requests.length, model_index);
    t.diagnostic(JSON.stringify({ stage: "native-telegram-unsent-parent", update: 600, outbox_status: receipt()?.status, admitted: false }));
  } finally {
    release_send.resolve();
    tg.hooks.delete("sendMessage");
  }
  await wait_for_for_tests(() => receipt()?.status === "sent", 8000);
  const sent = sent_receipt.parse(receipt());
  assert.equal(sent.remote, String(parent_id));
  assert.equal(tg.messages.size, 3, "only one Watch notification follows the two Topic opening replies");
  assert.deepEqual(tg.messages.get(Number(sent.remote)), { chat_id: String(chat_id), text: reminder, message_thread_id: topics[1] });
  assert.deepEqual((await original.history()).follow_up, []);
  assert.deepEqual((await revised.history(false)).follow_up, []);
  const owner_history = await revised.history();
  const alert = z.looseObject({ message_ref: id, input_ref: id, event: z.looseObject({
    checks: z.array(z.looseObject({ watch_ref: id, sample: z.looseObject({ source_time_ms: z.int().positive() }) })).length(1),
    sources: z.array(z.looseObject({ event_ref: id, seq: z.int().positive() })).length(1),
  }) }).parse(owner_history.follow_up[0]);
  assert.equal(owner_history.follow_up.length, 1);
  assert.partialDeepStrictEqual(alert, { message_ref: sent.id, input_ref: trigger_event_ref, delivery: "sent", event: {
    sources: [{ event_ref: revised.line_turn.event_ref, seq: revised.line_turn.seq }], checks: [{ watch_ref: revised.watch_ref,
      disposition: "triggered", sample: { kind: "best_bid", price: "110293", source_time_ms: hit_ms } }],
  } });
  assert.equal(JSON.stringify(alert).includes(reminder), false, "the desktop projection only publishes its own safe summary");
  const source_watch = owner_history.watches.find(row => row.watch_ref === alert.event.checks[0]?.watch_ref);
  assert.partialDeepStrictEqual(source_watch, { system_version_ref: revised.version_ref, origin: alert.event.sources[0],
    chart_line: { annotation_index: 0, interval: "15m", as_of_ms: cutoff, price: revised_price } });
  const owner_dialogue = await revised.dialogue();
  const line = owner_dialogue.messages.find(row => row.event_ref === alert.event.sources[0]?.event_ref);
  assert.partialDeepStrictEqual(line, { text: revised.line_text, discussion: revised.line_discussion });
  const adjustment = z.object({ drawing_ref: id, revision: z.int() }).parse(revised.line_discussion.adjustments?.[0]);
  const original_chart = owner_dialogue.messages.find(row => row.event_ref === revised.chart_turn.event_ref);
  assert.partialDeepStrictEqual(original_chart, { result: { chart_drawings: [{ ...adjustment, annotation: {
    kind: "horizontal_line", price: original_price, start_ms: cutoff - interval_ms,
  } }] } });
  const { discussion: { instrument, interval } } = z.object({ discussion: z.object({
    instrument: z.literal("BTC"), interval: candle_interval,
  }) }).parse(original_chart);
  const sample = alert.event.checks[0]!.sample;
  const { end: bar_start, duration } = get_candle_window(sample.source_time_ms, interval, 1);
  const bar_close = bar_start + duration;
  assert.equal(bar_start, cutoff);
  assert.equal(bar_close, Date.parse("2025-11-01T20:00:00Z"));
  const candle_path = `/v1/market/candles?instrument=${instrument}&interval=${interval}&limit=1&as_of_ms=${bar_close}`;
  assert.ok(now() < bar_close);
  assert.partialDeepStrictEqual(candles_result.parse(await request(candle_path, 200)),
    { status: "unavailable", reason: "future_cutoff", source_time_ms: null });
  t.diagnostic(JSON.stringify({ stage: "owner-receipt", follow_up: owner_history.follow_up.length, origin: "exact-revision",
    original_drawing_visible: true, reason_visible: true, source_time_ms: sample.source_time_ms,
    trigger_bar_start_ms: bar_start, trigger_bar_close_ms: bar_close }));

  tg.updates.push(as_reply_for_tests(601, "Synthetic wrong bot reply", topics[1], { ...parent, from: { id: 782, is_bot: true } }),
    as_reply_for_tests(602, "Synthetic wrong Topic reply", topics[0], { ...parent, message_thread_id: topics[0] }));
  await wait_for_for_tests(() => polled_through(603), 8000);
  assert.equal(inbound.get("telegram:781", "601"), undefined, "a different bot cannot supply this delivery's remote ID");
  assert.equal(inbound.get("telegram:781", "602"), undefined, "the same user cannot quote this delivery in another Topic");
  assert.equal(model.requests.length, model_index);
  assert.equal(tg.messages.size, 3);
  t.diagnostic(JSON.stringify({ stage: "native-telegram-rejected-parents", wrong_bot: 601, same_user_wrong_topic: 602, admitted: 0 }));

  const as_reply = as_reply_for_tests(603, "Synthetic follow-up to the first touch");
  as_reply.message.message_id = 7603;
  const decisions = db.prepare("SELECT count(*) n FROM proposal_decisions");
  const prior_decisions = decisions.get();
  tg.updates.push(as_reply);
  await wait_for_for_tests(() => polled_through(604), 8000);
  const native_reply = inbound.get("telegram:781", "603");
  t.diagnostic(JSON.stringify({ stage: "native-telegram-quote-probe", update: 603, offset: 604, original_topic: true, admitted: !!native_reply }));
  assert.ok(native_reply, "the original Topic reply to the sent market Watch must reach the Inbox");
  assert.equal(native_reply.session_id, revised.session);
  assert.equal(native_reply.scope_id, revised.first.scope_id);
  assert.deepEqual(JSON.parse(z.string().parse(native_reply.payload_json)), {
    text: as_reply.message.text, target: { channel: "telegram", chat_id: String(chat_id), topic: { kind: "topic", topic_id: String(topics[1]) } },
    reply_to: sent.remote, message_id: String(as_reply.message.message_id),
  });
  const follow_up_ref = id.parse(native_reply.event_ref);
  const step = await next_model(follow_up_ref);
  const active_quote = get_snapshot_for_tests(step).active;
  assert.equal(active_quote.text, as_reply.message.text);
  assert.deepEqual(active_quote.reminder, {
    input_ref: trigger_event_ref, message_ref: sent.id, text: tg.messages.get(parent_id)?.text, applicable: 1,
  });
  const quote_request = JSON.stringify(step.body);
  assert.doesNotMatch(quote_request, private_text);
  assert.doesNotMatch(quote_request, /synthetic-forged-quote/);
  assert.equal(quote_request.includes(adjustment.drawing_ref), false);
  const follow_up_answer = "Synthetic follow-up acknowledged";
  answer_for_tests(step, follow_up_answer);
  await wait_for_for_tests(() => inbound.get("telegram:781", "603")?.status === "sent", 8000);
  const fulfilled_reply = inbound.get("telegram:781", "603");
  const follow_up_sends = () => tg.calls.filter(call => call.method === "sendMessage" && call.args.text === follow_up_answer);
  const follow_up_args = { chat_id: String(chat_id), text: follow_up_answer, message_thread_id: topics[1],
    reply_parameters: { message_id: as_reply.message.message_id, allow_sending_without_reply: true } };
  const approvals = db.prepare("SELECT count(*) n FROM proposal_decisions WHERE input_id=?").get(follow_up_ref)?.n;
  assert.equal(approvals, 0);
  assert.deepEqual(decisions.get(), prior_decisions);
  t.diagnostic(JSON.stringify({ stage: "native-telegram-model-and-reply", source: "telegram:781", update_id: as_reply.update_id,
    message_id: as_reply.message.message_id, parent_input_ref: trigger_event_ref, parent_message_ref: sent.id,
    parent_remote_id: sent.remote, parent_text: reminder, private_chart_visible: false, forged_text_visible: false, follow_up_delivery: "sent",
    approvals, proactive_send: tg.calls.find(call => call.method === "sendMessage" && call.args.text === reminder), sends: follow_up_sends() }));
  assert.deepEqual(follow_up_sends(), [{ method: "sendMessage", args: follow_up_args }]);
  assert.deepEqual(tg.messages.get(Number(fulfilled_reply?.remote)), follow_up_args);
  await telegram_turn(telegram_message_for_tests(604, "Synthetic different Topic audience", { thread: topics[0], user: 43 }),
    "Synthetic different Topic answer");
  assert.equal(private_text.test(JSON.stringify([...tg.messages.values()])), false, "private text cannot reach any Telegram delivery");
  await request(`${revised.path}?limit=100&desktop=1`, 401, { authorized: false });
  await request(`${revised.path}/messages?limit=100`, 401, { authorized: false });

  await stop_agent();
  await stop_core();
  await assert.rejects(app.api(`${revised.path}/messages?limit=100`));
  const total_sent = tg.messages.size;
  const polls_before_restart = tg.calls.length;
  tg.updates.splice(0, tg.updates.length, as_reply);
  await start_core_for_tests();
  agent = await start_agent();
  const reconnected = await market.get_subscription(2);
  await market.send_bid(reconnected, "110293", hit_ms);
  await market.send_bid(reconnected, "110309");
  await market.send_bid(reconnected, "110293");
  await wait_for_for_tests(() => watches.get(original.session)?.capability_status === "available");
  await wait_for_for_tests(() => tg.calls.slice(polls_before_restart).some(call => call.method === "getUpdates" && call.args.offset === 604), 8000);
  assert.deepEqual(inbound.get("telegram:781", "603"), fulfilled_reply);
  const reopened = await revised.dialogue();
  assert.ok(reopened.binding_epoch && reopened.binding_epoch !== owner_dialogue.binding_epoch);
  assert.deepEqual((await revised.history()).follow_up, [alert]);
  assert.deepEqual(events(), [event]);
  assert.equal(tg.messages.size, total_sent);
  assert.deepEqual(follow_up_sends(), [{ method: "sendMessage", args: follow_up_args }]);
  assert.equal(model.requests.length, model_index);
  assert.deepEqual(sent_receipt.parse(receipt()), sent);
  assert.equal(orders(), 0);
  t.diagnostic(JSON.stringify({ stage: "native-telegram-replay", update: 603, offset: 604, same_inbox_row: true,
    extra_model_requests: 0, extra_deliveries: 0 }));

  await stop_agent();
  clock_offset = bar_close + 1 - wall_now();
  assert.ok(now() > bar_close);
  const closed = candles_result.parse(await request(candle_path, 200));
  assert.equal(closed.status, "current");
  assert.equal(closed.source_time_ms, bar_close);
  assert.equal(closed.missing_count, 0);
  assert.deepEqual(closed.candles.map(candle => [candle.open_time_ms, candle.close_time_ms,
    candle.open, candle.high, candle.low, candle.close]), [[bar_start, bar_close, "110310", "110343", "110293", "110322"]]);
  const [trigger_candle] = closed.candles;
  assert.ok(trigger_candle);
  assert.equal(BigInt(trigger_candle.close) - BigInt(revised_price), 26n);
  t.diagnostic(JSON.stringify({ stage: "closed-trigger-candle", api_status: 200, before_close: "future_cutoff",
    bar_open: new Date(trigger_candle.open_time_ms).toISOString(), bar_close: new Date(trigger_candle.close_time_ms).toISOString(),
    open: trigger_candle.open, high: trigger_candle.high, low: trigger_candle.low, close: trigger_candle.close, close_above_revision: "26" }));

  // The same API credential is the single local operator. Change the pairing to
  // exercise a different forum audience, then remove the original user's Telegram grant.
  await stop_core();
  await start_core_for_tests(43);
  assert.deepEqual((await revised.history()).follow_up, []);
  const other_page = await revised.dialogue();
  assert.equal(other_page.messages.some(row => row.event_ref === revised.first.event_ref), false);
  assert.equal(other_page.messages.some(row => row.event_ref === revised.line_turn.event_ref), true);
  assert.doesNotMatch(JSON.stringify(other_page), /synthetic-private-drawing/);
  await stop_core();
  await start_core_for_tests(user_id, "43");
  tg.updates.push(as_reply_for_tests(606, "Synthetic revoked speaker"));
  await wait_for_for_tests(() => polled_through(607), 8000);
  assert.equal(inbound.get("telegram:781", "606"), undefined);
  assert.equal(model.requests.length, model_index);
  assert.equal(tg.messages.size, total_sent);
  t.diagnostic(JSON.stringify({ stage: "native-telegram-revoked", update: 606, offset: 607, admitted: false,
    extra_model_requests: 0, extra_deliveries: 0 }));
  assert.deepEqual((await revised.history()).follow_up, []);
  const revoked_page = await revised.dialogue();
  assert.equal(revoked_page.binding_epoch, undefined);
  assert.equal(revoked_page.messages.some(row => row.event_ref === revised.first.event_ref), false);
  assert.equal(revoked_page.messages.some(row => row.event_ref === revised.line_turn.event_ref), true);
  assert.doesNotMatch(JSON.stringify(revoked_page), /synthetic-private-drawing/);
  await revised.post("revoked-forum-audience", { text: "Synthetic forum sharing probe", audience: "telegram" }, 403);
  agent = await start_agent();
  const revoked_key = "revoked-chart-source";
  const revoked_turn = await revised.submit(revoked_key, revised.line_submission);
  const revoked_snapshot = get_snapshot_for_tests(revoked_turn.step);
  assert.equal(revoked_snapshot.context.paired_history, undefined);
  assert.deepEqual(revoked_snapshot.context.verified_adjustments, []);
  assert.doesNotMatch(JSON.stringify(revoked_turn.step.body), /synthetic-private-drawing/);
  revoked_turn.step.send([tool("revoked-old-drawing", "get_chart_context", {})]);
  const revoked_chart = await next_model(revoked_turn.event_ref);
  const revoked_result = get_tool_result_for_tests(revoked_chart, "revoked-old-drawing");
  assert.equal(revoked_result.error, false);
  assert.deepEqual(chart_context_result.parse(revoked_result.value).drawings, []);
  answer_for_tests(revoked_chart, "现有授权下无法核验原绘图。");
  await revised.delivered(revoked_key);
  assert.equal(tg.messages.size, total_sent);
  assert.equal(model.requests.length, model_index);
  assert.equal(orders(), 0);
  t.diagnostic(JSON.stringify({ stage: "restart-and-authorization", same_receipt: true, trigger_count: events().length,
    duplicate_deliveries: 0, anonymous: 401, sibling_topic_reminder_count: 0, other_paired_user_reminder_count: 0,
    revoked_reminder_count: 0, revoked_share: 403, original_local_submission_retained: true, order_attempts: 0 }));
  await stop_agent();
});

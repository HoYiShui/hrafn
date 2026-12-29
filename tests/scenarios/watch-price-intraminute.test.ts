import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { gunzipSync } from "node:zlib";
import { WebSocketServer, type WebSocket as ExchangeSocket } from "ws";
import { z } from "zod";
import { parse_role_config } from "../../src/bootstrap/config.js";
import { start_core } from "../../src/bootstrap/core.js";
import { market_watch_reply, market_watch_source } from "../../src/contracts/watch.js";
import { list_watch_chart_evidence } from "../../src/watch/chart-evidence.js";
import { live_bid_unknown } from "../../src/watch/live-price-cross.js";
import { create_core_fixture_for_tests, reserve_port_for_tests, start_agent_for_tests, wait_for_for_tests } from "./core-fixture.js";
import { start_model_for_tests } from "./watch-model-fixture.js";

const minute = Date.UTC(2025, 10, 1, 19, 56);
const archive_hash = "1faed468534ce6e6f60ce4f8ccdca8eed7b1d17556e8844ef4b59991955c39dc";
const source_url = "https://datasets.tardis.dev/v1/hyperliquid/quotes/2025/11/01/BTC.csv.gz";
const archive_rows = [
  "hyperliquid,BTC,1762026959984000,1762026960238812,5.74063,110341,110340,0.07101",
  "hyperliquid,BTC,1762026960556000,1762026960835393,4.29009,110341,110340,0.07101",
  "hyperliquid,BTC,1762026970275000,1762026970550306,5.35173,110341,110340,0.04501",
  "hyperliquid,BTC,1762026985392000,1762026985587706,3.52834,110341,110338,0.8326",
  "hyperliquid,BTC,1762026986004000,1762026986543525,2.23206,110338,110337,9.25916",
  "hyperliquid,BTC,1762026986510000,1762026986721249,0.00011,110339,110338,8.46028",
  "hyperliquid,BTC,1762026988080000,1762026988313226,0.69203,110341,110340,12.09514",
  "hyperliquid,BTC,1762026991295000,1762026991654356,0.22406,110342,110341,11.15816",
  "hyperliquid,BTC,1762027019653000,1762027019832223,0.95235,110342,110341,7.10979",
  "hyperliquid,BTC,1762027030391000,1762027030695434,5.69121,110343,110342,0.1267",
];

function read_quote_for_tests(row: string) {
  const [venue, instrument, source_us, received_us, ask_size, ask, price, size] = row.split(",");
  assert.ok(venue === "hyperliquid" && instrument === "BTC" && price && ask && size && ask_size);
  return { row, source_us: Number(source_us), received_us: Number(received_us), source_ms: Math.floor(Number(source_us) / 1000),
    received_ms: Math.floor(Number(received_us) / 1000), price, size, ask, ask_size };
}

type Quote = ReturnType<typeof read_quote_for_tests>;
function read_quotes_for_tests() {
  const path = process.env.HRAFN_WATCH_QUOTES;
  if (!path) return archive_rows.map(read_quote_for_tests);
  const bytes = readFileSync(path);
  assert.equal(createHash("sha256").update(bytes).digest("hex"), archive_hash);
  const rows = gunzipSync(bytes).toString().split("\n");
  assert.ok(archive_rows.every(row => rows.includes(row)));
  return rows.slice(1).flatMap(row => {
    const received_ms = Number(row.split(",")[3]) / 1000;
    return received_ms >= minute && received_ms <= minute + 71_000 ? [read_quote_for_tests(row)] : [];
  });
}

function read_trade_low_for_tests() {
  const path = process.env.HRAFN_WATCH_TRADES;
  if (!path) return null;
  const bytes = readFileSync(path);
  const digest = createHash("sha256").update(bytes).digest("hex");
  assert.equal(digest, "cde1e12d6ba09fe027a8e5ea3ae67dce6d094521a9b56e65366ea59d741322b0");
  const prices = gunzipSync(bytes).toString().split("\n").flatMap(row => {
    const [venue, symbol, , received_us, , , price] = row.split(",");
    const received_ms = Number(received_us) / 1000;
    return venue === "hyperliquid" && symbol === "BTC" && received_ms >= minute && received_ms < minute + 60_000
      ? [Number(price)] : [];
  });
  const low = Math.min(...prices);
  assert.equal(low, 110338);
  return { digest, low, trades: prices.length };
}

const quotes = read_quotes_for_tests();
const in_minute = quotes.filter(quote => quote.received_ms < minute + 60_000);
const hit_index = in_minute.findIndex(({ price }) => price === "110337");
const hit = in_minute[hit_index]!;
const cutoff_price = "110337";
const archive_endpoints = [in_minute[0]!, in_minute.at(-1)!];
const exchange_minute = quotes.filter(quote => quote.source_ms >= minute && quote.source_ms < minute + 60_000);
const exchange_endpoints = [exchange_minute[0]!, exchange_minute.at(-1)!];

function save_evidence_for_tests(name: string, evidence: object) {
  const output = process.env.HRAFN_WATCH_EVIDENCE;
  if (output) writeFileSync(`${output}/${name}.json`, JSON.stringify(evidence, null, 2) + "\n");
}

async function start_watch_core_for_tests(t: TestContext, bid_mode: "live" | "minute" = "live", local_agent = false) {
  const fixture = await create_core_fixture_for_tests(t);
  const tools = local_agent ? { TOOL_RUNTIME_PORT: String(await reserve_port_for_tests()), TOOL_RUNTIME_TOKEN: randomUUID() } : {};
  const config = parse_role_config("core", { ...tools, HRAFN_DB_PATH: fixture.db, HRAFN_CONFIG_DIR: fixture.db + ".config",
    API_AUTH_TOKEN: fixture.token, API_PORT: String(fixture.port), HRAFN_MARKET: "hyperliquid" });
  assert.ok(config.kind === "ok" && config.value.kind === "core");
  const core_config = config.value;
  let core: Promise<void> | undefined;
  async function stop() {
    if (!core) return;
    process.emit("disconnect");
    await core;
    core = undefined;
  }
  async function start() {
    core = start_core(core_config, { accounts: [] }, undefined, undefined, bid_mode);
    void core.catch(error => t.diagnostic(String(error)));
    const deadline = performance.now() + 7000;
    for (;;) {
      const response = await fixture.api("/v1/health").catch(() => undefined);
      await response?.text();
      if (response?.ok) break;
      assert.ok(performance.now() < deadline, "Core did not become ready");
      await delay(20);
    }
  }
  t.after(stop);
  await start();
  const db = new DatabaseSync(fixture.db, { readOnly: true, timeout: 1000 });
  t.after(() => db.close());
  async function post(path: string, body: object) {
    const response = await fixture.api(path, { body, method: "POST", id: randomUUID() });
    const result = z.looseObject({}).parse(await response.json());
    assert.ok(response.ok, JSON.stringify(result));
    return result;
  }
  async function session() {
    const { session_ref } = z.object({ session_ref: z.uuid() }).parse(await post("/v1/sessions", { name: "BTC quote replay" }));
    const path = `/v1/sessions/${session_ref}`;
    const command = (body: object) => post(path, body);
    const proposal = await command({ kind: "system_version", content: { trading_logic: "观察支撑", entry_exit_conditions: "仅讨论",
      position_management: "无交易" } });
    const version = z.uuid().parse((await command(z.looseObject({}).parse(proposal.approve))).version_ref);
    async function submit_line(price: string) {
      const discussion = { venue: "hyperliquid", network: "MAINNET", instrument_type: "perpetual", instrument: "BTC",
        interval: "15m", as_of_ms: minute - 60_000, annotations: [{ kind: "horizontal_line", start_ms: minute - 11 * 60_000, price }] };
      const result = await post(`/v1/messages?scope=session:${session_ref}`, { text: "用我提交的这条支撑线", discussion });
      return { event_ref: z.uuid().parse(result.event_ref), annotation_index: 0 };
    }
    async function register(price: string, line?: object, replaces?: string) {
      const trigger = { kind: "price_cross", instrument: "BTC", price, direction: "down", cooldown_ms: 0, once: true, line };
      const draft = { kind: "observation", system_version_ref: version, scope: { kind: "session", session_ref }, purpose: "首次触线", trigger };
      const replace = (watch_ref: string, expected_revision: number) => command({ kind: "replace_watch",
        args: { kind: "observation", watch_ref, expected_revision, reason: "采用用户修订线", draft } });
      if (replaces) {
        const current = watch(replaces);
        assert.ok(current && current.detail === live_bid_unknown);
        const previous = z.int().min(2).parse(current.revision) - 1;
        const lines = db.prepare("SELECT id, intent_json FROM watches ORDER BY id");
        const before = lines.all();
        const stale = await replace(replaces, previous);
        assert.equal(stale.state, "refused");
        assert.equal(stale.watch_ref, undefined);
        assert.deepEqual(lines.all(), before);
        assert.deepEqual(watch(replaces), current);
      }
      const registered = replaces ? await replace(replaces, z.int().positive().parse(watch(replaces)?.revision))
        : await command({ kind: "register_watch", args: { kind: "create", draft } });
      assert.equal(registered.state, "registered");
      const ref = z.uuid().parse(registered.watch_ref);
      await wait_for_for_tests(() => watch(ref)?.status === "active");
      return ref;
    }
    async function control(kind: "pause_watch" | "resume_watch", watch_ref: string) {
      return command({ kind, args: { kind: "observation", watch_ref, expected_revision: watch(watch_ref)?.revision, reason: "回放控制" } });
    }
    return { session_ref, submit_line, register, control };
  }
  function watch(ref: string) {
    return db.prepare(`SELECT status,revision,trigger_generation,capability_status,registration_json->>'$.detail' detail
      FROM watches WHERE id=?`).get(ref);
  }
  function events() {
    return db.prepare("SELECT id,scope_id,received_at,payload_json FROM inbox_events WHERE source=? ORDER BY rowid").all(market_watch_source);
  }
  function receipts() {
    return db.prepare(`SELECT id,content_json FROM context_records WHERE kind='receipt' AND source=? ORDER BY rowid`)
      .all(market_watch_source).map(row => ({ record_ref: row.id, ...JSON.parse(String(row.content_json)) }));
  }
  return { db, start, stop, session, watch, events, receipts, api: fixture.api,
    start_agent: (env: NodeJS.ProcessEnv) => start_agent_for_tests(t, { ...tools, ...env, HRAFN_DB_PATH: fixture.db }) };
}

async function start_exchange_for_tests(t: TestContext, clock: (time: number) => void) {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const { port } = address;
  const sockets: ExchangeSocket[] = [];
  const subscriptions: unknown[] = [];
  server.on("connection", socket => {
    socket.on("message", bytes => {
      const request = JSON.parse(String(bytes));
      if (request.method !== "subscribe") return;
      subscriptions.push(request.subscription);
      sockets.push(socket);
    });
  });
  const NativeWebSocket = globalThis.WebSocket;
  let seen = 0;
  globalThis.WebSocket = class extends NativeWebSocket {
    constructor(url: string | URL) {
      assert.equal(url, "wss://api.hyperliquid.xyz/ws");
      super(`ws://127.0.0.1:${port}`);
      this.addEventListener("message", () => seen++);
    }
  };
  t.after(async () => {
    globalThis.WebSocket = NativeWebSocket;
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  async function connection(index = 0) {
    await wait_for_for_tests(() => !!sockets[index]);
    assert.deepEqual(subscriptions[index], { type: "bbo", coin: "BTC" });
    return sockets[index]!;
  }
  async function quote(socket: ExchangeSocket, value: Quote, channel = "bbo", offset = 0) {
    const expected = seen + 1;
    clock(value.received_ms + offset);
    const bbo = [{ px: value.price, sz: value.size }, { px: value.ask, sz: value.ask_size }];
    socket.send(JSON.stringify({ channel, data: { coin: "BTC", time: value.source_ms + offset, bbo } }));
    await wait_for_for_tests(() => seen >= expected);
  }
  return { connection, quote, subscriptions };
}

test("the same public quotes miss the legacy minute Watch and hit the live revised chart Watch once", { timeout: 30_000 }, async t => {
  assert.deepEqual(archive_endpoints.map(({ price }) => price), ["110340", "110341"]);
  assert.deepEqual(exchange_endpoints.map(({ price }) => price), ["110340", "110341"]);
  assert.equal(hit.source_us, 1762026986004000);
  let now = minute - 2_000;
  t.mock.method(Date, "now", () => now);
  const native_fetch = globalThis.fetch;
  const checks = [minute + 11_000, minute + 71_000];
  const legacy_quotes = checks.map(at => quotes.findLast(quote => quote.received_ms <= at)!);
  let http_reads = 0;
  t.mock.method(globalThis, "fetch", (input: string | URL, init: RequestInit) => {
    if (String(input) !== "https://api.hyperliquid.xyz/info") return native_fetch(input, init);
    http_reads++;
    const request = JSON.parse(String(init.body));
    const quote = legacy_quotes[checks.indexOf(now)];
    assert.ok(quote);
    return Promise.resolve(Response.json(request.type === "l2Book" ? { coin: "BTC", time: quote.source_ms,
      levels: [[{ px: quote.price, sz: quote.size }], [{ px: quote.ask, sz: quote.ask_size }]] }
      : [{ universe: [{ name: "BTC" }] }, [{ markPx: quote.price }]]));
  });
  const minute_core = await start_watch_core_for_tests(t, "minute");
  const legacy = await minute_core.session();
  await legacy.register(cutoff_price, await legacy.submit_line(cutoff_price));
  for (const at of checks) {
    now = at;
    await wait_for_for_tests(() => minute_core.receipts().at(-1)?.checked_at_ms === at);
  }
  assert.deepEqual(minute_core.receipts().map(({ sample }) => sample.price), ["110340", "110342"]);
  assert.equal(minute_core.events().length, 0);
  assert.equal(http_reads, 4);
  await minute_core.stop();

  now = minute - 2_000;
  const exchange = await start_exchange_for_tests(t, value => { now = value; });
  const core = await start_watch_core_for_tests(t, "live", true);
  const session = await core.session();
  const original_line = await session.submit_line("110336");
  const original = await session.register("110336", original_line);
  const superseded = await session.register("110336", original_line);
  const submitted = await session.submit_line(cutoff_price);
  // The first live health update increments the revision even before any quote.
  // Let it commit before reading expected_revision for the replacement.
  await wait_for_for_tests(() => core.watch(superseded)?.detail === live_bid_unknown);
  const revised = await session.register(cutoff_price, submitted, superseded);
  assert.partialDeepStrictEqual(core.watch(superseded), { status: "superseded", trigger_generation: 0 });
  const socket = await exchange.connection();
  // The original line may already own this socket. Both registration and live status say
  // “条件未知”, but only the latter proves the replacement joined the subscription.
  t.diagnostic(`before quote replay: ${core.watch(revised)?.detail}`);
  await wait_for_for_tests(() => core.watch(revised)?.detail === live_bid_unknown);
  await exchange.quote(socket, hit, "trades", -26_000);
  for (const value of in_minute.slice(0, hit_index)) await exchange.quote(socket, value);
  assert.equal(core.events().length, 0);
  await exchange.quote(socket, hit);
  await wait_for_for_tests(() => core.events().length === 1);
  for (const value of in_minute.slice(hit_index + 1)) await exchange.quote(socket, value);
  assert.equal(core.events().length, 1);
  assert.equal(http_reads, 4, "live price_cross never calls the HTTP book");
  assert.partialDeepStrictEqual(core.watch(original), { status: "active", trigger_generation: 0 });
  assert.partialDeepStrictEqual(core.watch(revised), { status: "completed", trigger_generation: 1 });
  const [event] = core.events();
  assert.ok(event);
  const payload = JSON.parse(String(event.payload_json));
  assert.equal(payload.slot_ms, minute);
  assert.equal(payload.checks.length, 1);
  assert.partialDeepStrictEqual(payload.checks[0], { watch_ref: revised, trigger: { line: submitted, price: cutoff_price },
    query: { kind: "price_cross", as_of_ms: minute }, observation_mode: "live_bbo", previous: { price: "110338" },
    sample: { kind: "best_bid", price: cutoff_price, source_time_ms: hit.source_ms, observed_at_ms: hit.received_ms } });
  assert.equal(event.received_at, hit.received_ms);
  const receipts = core.receipts();
  assert.equal(receipts.filter(row => row.observation_mode === "live_bbo").length, 1);
  assert.ok(receipts.length <= 3, "one trigger plus at most one minute diagnostic per Watch");
  const anchors = list_watch_chart_evidence(core.db, { session_ref: session.session_ref, scope_ref: String(event.scope_id), input_ref: String(event.id) });
  assert.partialDeepStrictEqual(anchors[0], { as_of_ms: hit.source_ms, submitted_line: { price: cutoff_price } });
  await core.stop();
  await core.start();
  assert.deepEqual(core.events(), [event]);
  assert.partialDeepStrictEqual(core.watch(revised), { status: "completed", trigger_generation: 1 });
  const model = await start_model_for_tests(t);
  const agent = await core.start_agent(model.env);
  const reminder = "BTC 永续买一首次向下触及 110337。";
  for (let index = 0; index < 3; index++) {
    const step = await model.next(index);
    const request = JSON.parse(z.string().parse(step.body.messages[0]?.content));
    const active = request.inputs.find((input: { active: boolean }) => input.active);
    if (index < 2) step.send([{ type: "text", text: "采用这次提交的观察线。" }], "end_turn");
    else {
      assert.equal(active.input_ref, event.id);
      assert.partialDeepStrictEqual(active.chart_evidence[0].submitted_line, { price: cutoff_price });
      assert.ok(step.body.tools.some(({ name }) => name === "draw_chart"));
      step.send([{ type: "text", text: reminder }], "end_turn");
    }
  }
  const delivery = core.db.prepare("SELECT id,status,delivery_result_json FROM outbox_messages WHERE dedupe_key=?");
  await wait_for_for_tests(() => delivery.get(`${market_watch_reply}${event.id}`)?.status === "sent", 7000);
  const response = await core.api(`/v1/sessions/${session.session_ref}`);
  assert.equal(response.status, 200);
  const history = z.object({ follow_up: z.array(z.looseObject({})) }).parse(await response.json());
  assert.partialDeepStrictEqual(history, { follow_up: [{ input_ref: event.id, text: reminder, delivery: "sent" }] });
  agent.child.kill("SIGTERM");
  await agent.finished;
  save_evidence_for_tests("archive", { source_url, archive_hash, full_archive: !!process.env.HRAFN_WATCH_QUOTES,
    trade_comparison: read_trade_low_for_tests(), delivery: delivery.get(`${market_watch_reply}${event.id}`), follow_up: history.follow_up,
    quotes_in_minute: in_minute.length, archive_endpoints, exchange_endpoints, hit, legacy_quotes, legacy_receipts: minute_core.receipts(),
    legacy_events: minute_core.events(), subscriptions: exchange.subscriptions, live_event: { ...event, payload },
    live_receipts: core.receipts(), anchors, original: core.watch(original), replaced: core.watch(superseded), revised: core.watch(revised) });
});

test("disconnect, pause and Core restart rebuild the quote baseline without crossing the gap", { timeout: 20_000 }, async t => {
  let now = minute - 2_000;
  t.mock.method(Date, "now", () => now);
  const exchange = await start_exchange_for_tests(t, value => { now = value; });
  const core = await start_watch_core_for_tests(t);
  const session = await core.session();
  const watch = await session.register(cutoff_price);
  const before = in_minute[hit_index - 1]!;
  const first = await exchange.connection();
  await exchange.quote(first, before);
  await wait_for_for_tests(() => core.watch(watch)?.capability_status === "available");
  first.terminate();
  await wait_for_for_tests(() => core.watch(watch)?.capability_status === "degraded");
  const gap = core.watch(watch);
  const second = await exchange.connection(1);
  await exchange.quote(second, { ...before, received_ms: now + 1 });
  assert.equal(core.watch(watch)?.capability_status, "degraded");
  await exchange.quote(second, hit);
  await wait_for_for_tests(() => core.watch(watch)?.capability_status === "available");
  assert.equal(core.events().length, 0);
  await exchange.quote(second, in_minute[hit_index + 1]!);
  now += 1;
  assert.equal((await session.control("pause_watch", watch)).state, "paused");
  assert.equal((await session.control("resume_watch", watch)).state, "resumed");
  await wait_for_for_tests(() => core.watch(watch)?.detail === live_bid_unknown);
  await exchange.quote(second, hit, "bbo", 1_000);
  await wait_for_for_tests(() => core.watch(watch)?.capability_status === "available");
  assert.equal(core.events().length, 0);
  // The source time of the resumed quote must follow the control boundary.
  await exchange.quote(second, before, "bbo", 2_000);
  await wait_for_for_tests(() => core.watch(watch)?.capability_status === "available");
  await core.stop();
  await core.start();
  const third = await exchange.connection(2);
  await wait_for_for_tests(() => core.watch(watch)?.capability_status === "degraded");
  await exchange.quote(third, hit, "bbo", 2_000);
  await wait_for_for_tests(() => core.watch(watch)?.capability_status === "available");
  assert.equal(core.events().length, 0);
  await exchange.quote(third, before, "bbo", 3_000);
  await exchange.quote(third, hit, "bbo", 3_000);
  await wait_for_for_tests(() => core.events().length === 1);
  save_evidence_for_tests("continuity", { gap, subscriptions: exchange.subscriptions, events: core.events(), receipts: core.receipts(), terminal: core.watch(watch) });
});

test("isolated Core consumes Hyperliquid public BTC best bids", { skip: !process.env.HRAFN_WATCH_LIVE, timeout: 30_000 }, async t => {
  const NativeWebSocket = globalThis.WebSocket;
  const frames: { received_at_ms: number; raw: string }[] = [];
  globalThis.WebSocket = class extends NativeWebSocket {
    constructor(url: string | URL) {
      assert.equal(url, "wss://api.hyperliquid.xyz/ws");
      super(url);
      this.addEventListener("message", event => {
        if (typeof event.data !== "string" || frames.length >= 20) return;
        const message = JSON.parse(event.data);
        if (message.channel === "bbo" || message.channel === "subscriptionResponse") frames.push({ received_at_ms: Date.now(), raw: event.data });
      });
    }
  };
  t.after(() => { globalThis.WebSocket = NativeWebSocket; });
  const core = await start_watch_core_for_tests(t);
  const session = await core.session();
  const probe = await session.register("1");
  await wait_for_for_tests(() => core.watch(probe)?.capability_status === "available", 18_000);
  await wait_for_for_tests(() => frames.filter(({ raw }) => JSON.parse(raw).channel === "bbo").length >= 8, 15_000);
  assert.equal(core.events().length, 0);
  save_evidence_for_tests("public-live", { url: "wss://api.hyperliquid.xyz/ws", frames, watch: core.watch(probe), receipts: core.receipts() });
});

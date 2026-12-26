import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocketServer } from "ws";
import { z } from "zod";
import { parse_exchange_observation } from "../../src/adapters/exchanges/hyperliquid/observations.js";
import { account_scope } from "../../src/adapters/exchanges/hyperliquid/scope.js";
import { parse_role_config } from "../../src/bootstrap/config.js";
import { start_core } from "../../src/bootstrap/core.js";
import { read_grant_view } from "../../src/contracts/account-read.js";
import { session_command } from "../../src/contracts/session.js";
import { reserve_port_for_tests } from "./core-fixture.js";

const hour = 3_600_000;
const cutoff = Math.floor(Date.now() / hour) * hour;
const fill_price = "51000.1234567890123456789";
const fill_quantity = "0.1234567890123456789";
const fill_fee = "0.0000000000000000001";
const output = process.env.HRAFN_TRADE_REPLAY_EVIDENCE;
const chart_fill_page = z.object({ fills: z.array(z.object({ fill_ref: z.uuid(), executed_at_ms: z.int(),
  price: z.string(), quantity: z.string(), side: z.enum(["buy", "sell"]), fee: z.string(), fee_asset: z.string(),
  source: z.object({ record_ref: z.uuid(), revision: z.int() }) })), truncated: z.boolean() });

async function wait_for_value<T>(read: () => Promise<T>, matches: (value: T) => boolean) {
  const deadline = performance.now() + 12_000;
  for (;;) {
    const value = await read();
    if (matches(value)) return value;
    assert.ok(performance.now() < deadline, JSON.stringify(value));
    await delay(80);
  }
}

async function start_replay_core_for_tests(t: TestContext, market = false) {
  const dir = mkdtempSync(join(tmpdir(), "hrafn-chart-fills-"));
  const path = join(dir, "fixture.sqlite");
  const port = await reserve_port_for_tests();
  const token = randomUUID();
  const config_token = randomUUID();
  const umask = process.umask();
  const local_fetch = globalThis.fetch;
  const public_requests: string[] = [];
  let candle_spike = Number.NaN;
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    assert.equal(url, "https://api.hyperliquid.xyz/info");
    const request = z.object({ type: z.literal("candleSnapshot"), req: z.object({ coin: z.literal("BTC"),
      interval: z.literal("1h"), startTime: z.int(), endTime: z.int() }) }).parse(JSON.parse(String(init?.body)));
    public_requests.push(request.type);
    const { coin, interval, startTime, endTime } = request.req;
    const bars = [];
    for (let time = startTime; time <= endTime; time += hour) {
      const close = time === candle_spike ? "59000" : "51000";
      bars.push({ s: coin, i: interval, t: time, T: time + hour - 1, o: "51000", h: close, l: "51000", c: close, v: "2.3" });
    }
    return Response.json(bars);
  });
  const exchange = market ? new WebSocketServer({ host: "127.0.0.1", port: 0 }) : null;
  if (exchange) {
    await once(exchange, "listening");
    const address = exchange.address();
    assert.ok(address && typeof address === "object");
    const exchange_url = `ws://127.0.0.1:${address.port}`;
    const Native = WebSocket;
    t.mock.method(globalThis, "WebSocket", class extends Native {
      constructor(url: string | URL) {
        assert.equal(url, "wss://api.hyperliquid.xyz/ws");
        super(exchange_url);
      }
    });
    exchange.on("connection", socket => socket.on("message", raw => {
      const msg = JSON.parse(raw.toString());
      if (msg.method === "ping") socket.send(JSON.stringify({ channel: "pong" }));
      if (msg.method === "subscribe") socket.send(JSON.stringify({ channel: "candle", data: {
        s: "BTC", i: "1h", t: cutoff, T: cutoff + hour - 1, o: "51000", h: "61000", l: "51000", c: "61000", v: "2.3",
      } }));
    }));
  }
  const settings = parse_role_config("core", { HRAFN_DB_PATH: path, HRAFN_CONFIG_DIR: join(dir, "core-config"),
    API_AUTH_TOKEN: token, CONFIG_AUTH_TOKEN: config_token, API_PORT: String(port), ...(market && { HRAFN_MARKET: "hyperliquid" }) });
  assert.ok(settings.kind === "ok" && settings.value.kind === "core");
  const core = start_core(settings.value, { accounts: [] });
  void core.catch(() => {});
  let db: DatabaseSync | undefined;
  t.after(async () => {
    db?.close();
    process.emit("disconnect");
    try { await core; }
    finally {
      if (exchange) {
        for (const socket of exchange.clients) socket.terminate();
        await new Promise<void>(done => exchange.close(() => done()));
      }
      process.umask(umask);
      rmSync(dir, { recursive: true, force: true });
    }
  });
  function request(pathname: string, method = "GET", body?: object, auth: string = token) {
    return local_fetch(`http://127.0.0.1:${port}${pathname}`, { method, signal: AbortSignal.timeout(4000), headers: {
      Authorization: `Bearer ${auth}`, ...(body && { "Content-Type": "application/json", "Idempotency-Key": randomUUID() }),
    }, ...(body && { body: JSON.stringify(body) }) });
  }
  await wait_for_value(() => request("/v1/health").then(response => response.ok, () => false), Boolean);
  const database = db = new DatabaseSync(path, { timeout: 1000 });
  database.exec("PRAGMA foreign_keys=ON; PRAGMA recursive_triggers=ON;");
  async function post<Schema extends z.ZodType>(pathname: string, body: object, schema: Schema) {
    const response = await request(pathname, "POST", body);
    const value = await response.json();
    assert.equal(response.status, 200, JSON.stringify(value));
    return schema.parse(value);
  }
  const create_session = async (name: string) =>
    (await post("/v1/sessions", { name }, z.object({ session_ref: z.uuid() }))).session_ref;
  const session = await create_session("成交复盘样本");
  const other = await create_session("独立会话");
  const inaccessible = await create_session("非桌面会话");
  database.prepare("UPDATE trading_sessions SET route_json=? WHERE id=?")
    .run(JSON.stringify({ channel: "telegram", user_id: "1", source: "telegram:1" }), inaccessible);

  async function bind(session_ref: string, network: "mainnet" | "testnet", tag: string) {
    const account_id = randomUUID();
    const external_account_id = `0x${tag.repeat(40)}`;
    database.prepare(`INSERT INTO accounts (id,exchange,network,external_account_id,credential_config_ref,capabilities_json,
      read_authorization_json,schema_version,created_at)
      VALUES (?,'hyperliquid',?,?,'core:hyperliquid:read','{"read_only":true}','{"account_facts":true,"revision":1}',1,?)`)
      .run(account_id, network.toUpperCase(), external_account_id, Date.now());
    const target = `/v1/sessions/${session_ref}`;
    const proposal = await post(target, { kind: "account_bind", account_ref: account_id }, z.object({ approve: session_command }));
    const approval = await post(target, proposal.approve, z.object({ state: z.literal("active"), binding_ref: z.uuid() }));
    const scope_ref = z.uuid().parse(database.prepare("SELECT id FROM conversation_scopes WHERE session_id=?").get(session_ref)?.id);
    return { session_ref, scope_ref, binding_ref: approval.binding_ref,
      scope: account_scope.parse({ account_id, exchange: "hyperliquid", network, external_account_id }) };
  }
  const owned = await bind(session, "mainnet", "1");
  const secondary = await bind(other, "mainnet", "2");
  const testnet = await bind(await create_session("测试网样本"), "testnet", "3");
  let trade_id = 0;
  function record_fill(binding: typeof owned, executed_at_ms: number, options: {
    instrument?: string; unassigned?: boolean; observation_session?: string; invalid_basis?: boolean; side?: "B" | "A";
  } = {}) {
    const now = Date.now();
    const { account_id } = binding.scope;
    const source_ref = randomUUID();
    const fill_ref = randomUUID();
    const attribution_ref = randomUUID();
    const instrument = options.instrument ?? "BTC";
    const evidence = parse_exchange_observation(binding.scope, { scope: binding.scope, market: instrument,
      source: "rest_fills", aggregate_by_time: false, observed_at_ms: now,
      text: JSON.stringify([{ coin: instrument, side: options.side ?? "B", hash: `0x${"a".repeat(64)}`,
        oid: 11, tid: ++trade_id, time: executed_at_ms, px: fill_price, sz: fill_quantity, fee: fill_fee, feeToken: "USDC" }]),
    });
    assert.equal(evidence.kind, "fills");
    const [fill] = evidence.fills;
    assert.ok(fill);
    const attribution_scope = { scope_ref: binding.scope_ref, binding_ref: binding.binding_ref, generation: 1, read_grant_revision: 1 };
    const insert_record = database.prepare(`INSERT INTO context_records (id,kind,session_id,account_id,scope_json,source,revision,
      content_json,schema_version,observed_at,created_at) VALUES (?,?,?,?,?,?,1,?,1,?,?)`);
    insert_record.run(source_ref, "observation", options.observation_session ?? binding.session_ref, account_id,
      JSON.stringify(attribution_scope), "hyperliquid:rest_fills", JSON.stringify(fill), now, now);
    insert_record.run(attribution_ref, "attribution", binding.session_ref, account_id, JSON.stringify(attribution_scope), "user", "{}", now, now);
    database.prepare(`INSERT INTO fills (id,account_id,exchange_namespace,exchange_fill_id,origin_session_id,attribution_source,
      attribution_record_id,price,quantity,fee,fee_asset,observation_id,executed_at,recorded_at)
      VALUES (?,?,'perp',?,?,?,?,?,?,?,?,?,?,?)`).run(fill_ref, account_id, fill.exchange_fill_id,
      options.unassigned ? null : binding.session_ref, options.unassigned ? "unresolved" : "user", attribution_ref,
      options.invalid_basis ? "42" : fill.price, fill.quantity, fill.fee, fill.fee_asset, source_ref, executed_at_ms, now);
    return { fill_ref, executed_at_ms, price: fill.price, quantity: fill.quantity, side: fill.side, fee: fill.fee,
      fee_asset: fill.fee_asset, source: { record_ref: source_ref, revision: 1 } };
  }
  const route = (session_ref: string, through_ms: number, instrument = "BTC") =>
    `/v1/sessions/${session_ref}/chart-fills?instrument=${instrument}&from_ms=${cutoff - 500 * hour}&through_ms=${through_ms}`;
  async function read(session_ref: string, through_ms: number, instrument?: string) {
    const response = await request(route(session_ref, through_ms, instrument));
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.equal(response.headers.get("cache-control"), "no-store");
    return chart_fill_page.parse(body).fills;
  }
  const revoke = () => post(`/v1/accounts/${owned.scope.account_id}/read-authorization`,
    { action: "revoke", expected_revision: 1, confirmed: true }, read_grant_view.extend({ schema_version: z.literal(1) }));
  return { dir, token, port, session, other, inaccessible, database, owned, secondary, testnet, record_fill, route, request, read,
    revoke, config_token, public_requests, set_spike: (time: number) => { candle_spike = time; } };
}

test("Core chart fills read only attributed, currently authorized observations within the exact market and cutoff", { timeout: 25_000 }, async t => {
  const f = await start_replay_core_for_tests(t);
  const at = cutoff - 2 * hour;
  const early = f.record_fill(f.owned, at);
  const later = f.record_fill(f.owned, at + 1, { side: "A" });
  const eth = f.record_fill(f.owned, at, { instrument: "ETH" });
  const other = f.record_fill(f.secondary, at);
  f.record_fill(f.testnet, at);
  f.record_fill(f.owned, at, { unassigned: true });
  f.record_fill(f.owned, at, { observation_session: f.other });
  f.record_fill(f.owned, at, { invalid_basis: true });

  assert.equal((await f.request(f.route(f.session, cutoff), "GET", undefined, "invalid")).status, 401);
  assert.equal((await f.request(f.route(f.session, cutoff), "GET", undefined, f.config_token)).status, 401);
  assert.equal((await f.request(f.route(f.session, cutoff), "POST")).status, 404);
  assert.equal((await f.request(f.route(f.inaccessible, cutoff))).status, 404);
  assert.equal((await f.request(f.route(f.session, cutoff) + "&instrument=SOL")).status, 400);
  assert.equal((await f.request(f.route(f.session, cutoff - 501 * hour))).status, 400);
  assert.deepEqual(await f.read(f.session, at - 1), []);
  assert.deepEqual(await f.read(f.session, at), [early]);
  assert.deepEqual(await f.read(f.session, cutoff), [early, later]);
  assert.deepEqual(await f.read(f.session, cutoff, "ETH"), [eth]);
  assert.deepEqual(await f.read(f.other, cutoff), [other]);
  assert.deepEqual(await f.read(f.testnet.session_ref, cutoff), []);
  assert.equal((await f.revoke()).account_facts, false);
  assert.deepEqual(await f.read(f.session, cutoff), []);
  assert.deepEqual(await f.read(f.other, cutoff), [other]);
  f.database.prepare("UPDATE accounts SET read_authorization_json=? WHERE id=?")
    .run('{"account_facts":true,"revision":3}', f.owned.scope.account_id);
  assert.deepEqual(await f.read(f.session, cutoff), []);
  assert.deepEqual(f.public_requests, []);
});

const native_chart = z.object({ bars: z.int(), as_of_ms: z.int(), last_ms: z.int(), last_close: z.string(),
  visible: z.tuple([z.int(), z.int()]), annotations: z.array(z.unknown()), agent_annotations: z.array(z.unknown()),
  forming: z.unknown(), readings: z.object({ sma: z.number().nullable() }).nullable(), selected_fill: z.uuid().nullable(),
  fills: z.array(z.tuple([z.uuid(), z.int(), z.string()])), attachments: z.int(), manual_price_range: z.unknown(),
});
const native_state = z.object({ index: z.int(), ready: z.boolean(), loading: z.boolean(), trade_replay: z.boolean(),
  draft: z.string(), workspace: z.unknown(), chart: native_chart.nullable() });

test("native Metal window reviews and replays the real Core fill projection", { skip: !output, timeout: 100_000 }, async t => {
  assert.ok(output);
  const f = await start_replay_core_for_tests(t, true);
  const desktop = resolve(import.meta.dirname, "../../desktop");
  const target = resolve(output);
  const spike = cutoff - 40 * hour;
  f.set_spike(spike);
  const child = spawn(join(desktop, "target/debug/examples/window"), ["--watch", "--gpu", target, "--stdin"], {
    cwd: desktop, env: { HRAFN_DESKTOP_BACKGROUND: "1", HRAFN_DESKTOP_STATE_DIR: join(f.dir, "desktop"),
      API_PORT: String(f.port), API_AUTH_TOKEN: f.token, HRAFN_DESKTOP_SESSIONS: `${f.session},${f.other}` },
    stdio: ["pipe", "pipe", "pipe"], timeout: 85_000,
  });
  const exited = once(child, "exit");
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", data => { stderr += data; });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  async function inspect(...actions: string[]) {
    child.stdin.write([...actions, "inspect-chart"].join("\n") + "\n");
    for (;;) {
      const { value, done } = await lines.next();
      assert.ok(!done, stderr);
      if (value.startsWith("CHART ")) return native_state.parse(JSON.parse(value.slice(6)));
    }
  }
  try {
    const ready = await wait_for_value(inspect, state => state.ready && !state.loading && !!state.chart?.forming);
    const start = Math.ceil(ready.chart!.visible[0] / hour) * hour;
    const early = f.record_fill(f.owned, start + 10 * 60_000);
    const later = f.record_fill(f.owned, start + hour + 10 * 60_000, { side: "A" });
    const foreign = f.record_fill(f.secondary, start + hour + 5 * 60_000);
    await wait_for_value(inspect, state => state.chart?.fills.length === 2);
    const draft = "保留这条复盘草稿";
    const live = await inspect("shot,00-live", "click,350,705", `commit,${draft}`, "click,740,159", "click,930,475", "wheel,1135,400,-1",
      "click,1005,81", "wait,350", "click,975,190", "click,1005,81", "wait,350", "click,807,742", "shot,01-live-fill");
    assert.equal(live.draft, draft);
    assert.equal(live.chart?.annotations.length, 1);
    assert.equal(live.chart.attachments, 1);
    assert.notEqual(live.chart.manual_price_range, null);
    assert.equal(live.chart.readings?.sma, 51000);
    assert.equal(live.chart.selected_fill, early.fill_ref);
    assert.deepEqual(live.chart.fills.map(([id]) => id), [early.fill_ref, later.fill_ref]);
    await inspect("button,replay-from-fill");
    const initial = await wait_for_value(inspect, state => state.trade_replay && state.chart?.fills.length === 1);
    assert.ok(initial.chart);
    assert.equal(initial.chart.as_of_ms, start + hour);
    assert.equal(initial.chart.visible[1], start + hour);
    assert.equal(initial.chart.last_ms, start);
    assert.equal(initial.chart.last_close, "51000");
    assert.equal(initial.chart.readings?.sma, 51000);
    assert.equal(initial.chart.forming, null);
    assert.equal(initial.chart.manual_price_range, null);
    assert.deepEqual(initial.chart.annotations, []);
    assert.deepEqual(initial.chart.agent_annotations, []);
    assert.equal(initial.chart.attachments, 0);
    assert.deepEqual(initial.chart.fills, [[early.fill_ref, early.executed_at_ms, fill_price]]);
    const marker = await inspect("shot,02-replay-before", "click,1096,523");
    assert.equal(marker.chart?.selected_fill, early.fill_ref);
    await inspect("button,replay-step");
    const next = await wait_for_value(inspect, state => state.chart?.fills.length === 2);
    assert.ok(next.chart);
    assert.equal(next.chart.bars, initial.chart.bars + 1);
    assert.equal(next.chart.as_of_ms, start + 2 * hour);
    assert.equal(next.chart.last_close, "51000");
    assert.equal(next.chart.readings?.sma, 51000);
    assert.deepEqual(next.chart.fills, [[early.fill_ref, early.executed_at_ms, fill_price],
      [later.fill_ref, later.executed_at_ms, fill_price]]);

    const spike_frame = await inspect("button,replay-step", "shot,03-replay-after");
    assert.ok(spike_frame.chart);
    assert.equal(spike_frame.chart.bars, next.chart.bars + 1);
    assert.equal(spike_frame.chart.last_ms, spike);
    assert.equal(spike_frame.chart.visible[1], spike + hour);
    assert.equal(spike_frame.chart.last_close, "59000");
    assert.equal(spike_frame.chart.readings?.sma, (19 * 51000 + 59000) / 20);
    assert.equal(spike_frame.chart.forming, null);

    await inspect("button,replay-play");
    await wait_for_value(inspect, state => !!state.chart && state.chart.as_of_ms > spike + hour);
    const paused = await inspect("button,replay-play");
    const still_paused = await inspect("wait,1250");
    assert.equal(still_paused.chart?.as_of_ms, paused.chart?.as_of_ms);
    assert.equal(still_paused.chart?.selected_fill, early.fill_ref);

    await f.revoke();
    const revoked = await wait_for_value(inspect, state => state.trade_replay && state.chart?.fills.length === 0);
    assert.equal(revoked.chart?.selected_fill, null);
    assert.equal(revoked.chart?.as_of_ms, paused.chart?.as_of_ms);
    const restored = await inspect("shot,04-replay-revoked", "button,replay-exit", "shot,05-restored");
    assert.equal(restored.trade_replay, false);
    assert.deepEqual(restored.workspace, live.workspace);
    assert.equal(restored.draft, draft);
    assert.deepEqual(restored.chart?.visible, live.chart.visible);
    assert.deepEqual(restored.chart?.manual_price_range, live.chart.manual_price_range);
    assert.deepEqual(restored.chart?.annotations, live.chart.annotations);
    assert.equal(restored.chart?.attachments, live.chart.attachments);
    assert.deepEqual(restored.chart?.forming, live.chart.forming);
    assert.deepEqual(restored.chart?.fills, []);

    await inspect("key,cmd-k", "commit,独立会话", "key,enter");
    const switched = await wait_for_value(inspect, state => state.index === 1 && state.ready && state.chart?.fills.length === 1);
    assert.deepEqual(switched.chart?.fills, [[foreign.fill_ref, foreign.executed_at_ms, fill_price]]);
    await inspect("shot,06-other-session", "key,cmd-k", "commit,成交复盘样本", "key,enter");
    const returned = await wait_for_value(inspect, state => state.index === 0 && state.ready && !!state.chart);
    assert.deepEqual(returned.chart?.fills, []);
    assert.equal(returned.draft, draft);
  } finally {
    child.stdin.end();
    const [code, signal] = await exited;
    assert.equal(code, 0, `${String(signal)}\n${stderr}`);
  }
});

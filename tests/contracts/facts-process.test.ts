import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { WebSocketServer, type WebSocket } from "ws";
import { z } from "zod";
import { exchange_credential_purpose } from "../../src/config/exchange.js";
import { open_private_json } from "../../src/config/private-json.js";
import { read_grant_view } from "../../src/contracts/account-read.js";
import { session_confirmation } from "../../src/contracts/session.js";
import { session_facts } from "../../src/contracts/facts.js";
import { personal_overview } from "../../src/contracts/personal-overview.js";
import { create_core_fixture_for_tests, wait_for_for_tests } from "../scenarios/core-fixture.js";

const response = session_facts.extend({ schema_version: z.literal(1) });
const grant_view = read_grant_view.extend({ schema_version: z.literal(1) });
const quantity = "1.0000000000000000000000000000000000000000000090";

test("Session facts accept successive Backpack sequences at the same exchange timestamp", async t => {
  const server = createServer();
  const wss = new WebSocketServer({ server });
  const subscribed = Promise.withResolvers<WebSocket>();
  const source_time_us = `${Date.now() - 1000}000`;
  server.on("request", (_req, res) => res.end(`{"timestamp":${source_time_us},"lastUpdateId":10,"bids":[["2","1"],["1","1"]],"asks":[["4","2"]]}`));
  wss.on("connection", peer => peer.once("message", () => subscribed.resolve(peer)));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  t.after(() => { for (const peer of wss.clients) peer.terminate(); wss.close(); server.closeAllConnections(); server.close(); });
  const f = await create_core_fixture_for_tests(t);
  const core = f.launch({ REPLAY_PORT: String(address.port), REPLAY_MARKET: "backpack", FIRST_REF: randomUUID(), SECOND_REF: randomUUID() },
    "tests/contracts/facts-core.ts");
  await wait_for_for_tests(() => core.stdout.includes("core_ready"));
  const session = await f.api("/v1/sessions", { method: "POST", body: { name: "Depth" }, id: randomUUID() });
  const { session_ref } = z.object({ session_ref: z.uuid() }).parse(await session.json());
  const read = async (refresh = false) => response.parse(await (await f.api(`/v1/sessions/${session_ref}/facts${refresh ? "?refresh=1" : ""}`)).json()).market;
  const first = await read(true);
  assert.equal(first.status, "current");
  assert.equal("quote" in first && first.quote?.bid.price, "2");
  const peer = await subscribed.promise;
  const send = (id: number) => peer.send(`{"stream":"depth.1000ms.BTC_USDC","data":{"s":"BTC_USDC","e":"depth","T":${source_time_us},"U":${id},"u":${id},"b":[["2","0"]],"a":[]}}`);
  send(10);
  send(11);
  const delivered = once(peer, "pong");
  peer.ping();
  await delivered;
  const updated = await read();
  assert.equal(updated.status, "current", JSON.stringify(updated));
  assert.equal("quote" in updated && updated.quote?.bid.price, "1");
  assert.equal("update_id" in updated && updated.update_id, "11");
  assert.equal("source" in updated && updated.source_time_us, source_time_us);
});

test("core isolates accounts, revocation and repeated bindings while a public feed disconnects", { timeout: 25000 }, async t => {
  const server = createServer();
  const wss = new WebSocketServer({ server });
  const peers: WebSocket[] = [];
  wss.on("connection", ws => ws.on("message", () => peers.push(ws)));
  let reads = 0, hold = false;
  const pending: ServerResponse[] = [];
  let time = Date.now() - 8000;
  let first = quantity;
  const book = () => `{"coin":"BTC","time":${time},"levels":[[{"px":"1.0000","sz":"3"}],[{"px":"2.0","sz":"1"}]]}`;
  let positions: object[] | undefined;
  const state = (size: string) => `{"time":${time},"withdrawable":"991.72",
    ${size === "9000.00" ? '"marginSummary":{"totalMarginUsed":"0.000000000000000001"},' : ""}
    "assetPositions":${positions ? JSON.stringify(positions)
    : `[{"position":{"coin":"SOL","szi":-${size}${size === "9000.00"
      ? ',"positionValue":"90000","liquidationPx":"11.25","unrealizedPnl":"-0.21"' : ""}}}]`}}`;
  server.on("request", async (req, res) => {
    assert.equal(req.url, "/info");
    let body = "";
    for await (const chunk of req) body += chunk;
    const query = JSON.parse(body);
    if (query.type === "l2Book") { res.end(book()); return; }
    reads++;
    assert.ok(["synthetic-0", "synthetic-1"].includes(query.user));
    if (query.type === "openOrders") { res.end("[]"); return; }
    assert.equal(query.type, "clearinghouseState");
    if (hold) { pending.push(res); return; }
    res.end(state(query.user === "synthetic-0" ? first : "9000.00"));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  t.after(() => { for (const peer of peers) peer.terminate(); server.closeAllConnections(); server.close(); });
  const f = await create_core_fixture_for_tests(t);
  const ref = randomUUID(), other = randomUUID();
  const start = async () => {
    const core = f.launch({ REPLAY_PORT: String(address.port), FIRST_REF: ref, SECOND_REF: other }, "tests/contracts/facts-core.ts");
    await wait_for_for_tests(() => core.stdout.includes("core_ready"));
    return core;
  };
  const core = await start();
  using db = new DatabaseSync(f.db, { timeout: 1000 });
  const read_portfolio = async () => {
    const reply = await f.api("/v1/personal/overview");
    assert.equal(reply.status, 200);
    const text = await reply.text();
    assert.doesNotMatch(text, /synthetic-|withdrawable|991\.72|account_ref|binding_ref|liquidation_price/);
    const { portfolio } = personal_overview.extend({ schema_version: z.literal(1) }).parse(JSON.parse(text));
    assert.ok(portfolio);
    return portfolio;
  };
  assert.deepEqual(personal_overview.parse({ account_risk: [] }), { account_risk: [] });
  assert.equal((await read_portfolio()).accounts, 0);
  const today = await f.api("/v1/personal/today");
  assert.equal(today.status, 200);
  assert.deepEqual(z.object({ items: z.array(z.unknown()) }).parse(await today.json()).items, []);
  const path = (account = ref) => `/v1/accounts/${account}/read-authorization`;
  const change_grant = async (action: "grant" | "revoke", expected_revision: number, account = ref) => {
    const reply = await f.api(path(account), { method: "POST", body: { action, expected_revision, confirmed: true } });
    assert.equal(reply.status, 200, JSON.stringify(await reply.clone().json()));
    const view = grant_view.parse(await reply.json());
    assert.equal(view.account_facts, action === "grant");
    return view.revision;
  };
  assert.equal(db.prepare("SELECT count(*) n FROM accounts").get()?.n, 0);
  const preview = await f.cli(["account-read", ref]);
  assert.equal(preview.status, 0, preview.stderr);
  assert.deepEqual(grant_view.parse(JSON.parse(preview.stdout)), { schema_version: 1, kind: "account_read_authorization",
    account_ref: ref, exchange: "hyperliquid", network: "replay", account_facts: false, revision: 0, can_grant: true });
  assert.equal((await f.api(path(), { method: "POST", authorized: false,
    body: { action: "grant", expected_revision: 0, confirmed: true } })).status, 401);
  assert.equal((await f.api(path(), { method: "POST", body: { action: "grant", expected_revision: 0 } })).status, 400);
  assert.equal((await f.api(path(randomUUID()), { method: "POST",
    body: { action: "grant", expected_revision: 0, confirmed: true } })).status, 404);
  assert.equal((await f.cli(["account-read", ref, "grant", "--revision", "0"])).status, 2);
  assert.equal(db.prepare("SELECT count(*) n FROM accounts").get()?.n, 0);
  const confirmed = await f.cli(["account-read", ref, "grant", "--revision", "0", "--confirm"]);
  assert.equal(confirmed.status, 0, confirmed.stderr);
  const granted = grant_view.parse(JSON.parse(confirmed.stdout));
  assert.equal(granted.account_facts, true);
  let revision = granted.revision;
  assert.equal(revision, 1);
  assert.equal(await change_grant("grant", 0, other), 1);
  const post = async (id: string, body: object) => {
    const reply = await f.api(`/v1/sessions${id ? `/${id}` : ""}`, { method: "POST", body, id: randomUUID() });
    assert.equal(reply.status, 200, JSON.stringify(await reply.clone().json()));
    return z.looseObject({ session_ref: z.uuid() }).parse(await reply.json());
  };
  const confirm = async (id: string, draft: object) => post(id, session_confirmation.parse((await post(id, draft)).approve));
  const bind = async (id: string, account_ref: string) => {
    const value = await confirm(id, { kind: "account_bind", account_ref });
    assert.equal(value.state, "active");
    return z.uuid().parse(value.binding_ref);
  };
  const query = async (id: string, refresh = false) => {
    const result = await f.api(`/v1/sessions/${id}/facts${refresh ? "?refresh=1" : ""}`);
    assert.equal(result.status, 200, JSON.stringify(await result.clone().json()));
    const text = await result.text();
    assert.ok(!text.includes("synthetic-"));
    return response.parse(JSON.parse(text));
  };
  const a = (await post("", { name: "A" })).session_ref, b = (await post("", { name: "B" })).session_ref;
  const overview_path = "/v1/personal/overview";
  const overview_response = personal_overview.extend({ schema_version: z.literal(1) });
  const overview = async () => {
    const before = reads;
    const reply = await f.api(overview_path);
    assert.equal(reply.status, 200);
    assert.equal(reply.headers.get("cache-control"), "no-store");
    const body = overview_response.parse(await reply.json());
    assert.equal(reads, before);
    return body.account_risk;
  };
  const risk = async (id: string) => (await overview()).find(row => row.session_ref === id);
  const today_risk = async (id: string) => {
    const before = reads;
    const reply = await f.api("/v1/personal/today");
    assert.equal(reply.status, 200);
    const { items } = z.object({ items: z.array(z.looseObject({ session_ref: z.uuid(), kind: z.string(), detail: z.string() })) })
      .parse(await reply.json());
    assert.equal(reads, before);
    return items.find(item => item.kind === "account" && item.session_ref === id);
  };
  assert.equal((await f.api(overview_path, { authorized: false })).status, 401);
  for (const query of ["refresh=1", `session_ref=${a}`, "telegram_user_id=42"]) {
    assert.equal((await f.api(`${overview_path}?${query}`)).status, 400);
  }
  assert.equal((await f.api(overview_path, { method: "POST", body: {} })).status, 404);
  assert.deepEqual(await overview(), []);
  const unbound = await query(a, true);
  assert.equal(unbound.account.status, "unknown");
  assert.equal(unbound.market.status, "current");
  assert.equal(reads, 0);
  const binding = await bind(a, ref);
  await bind(b, other);
  const cli = await f.cli(["facts", a, "--refresh"]);
  assert.equal(cli.status, 0, cli.stderr);
  const snapshot = response.parse(JSON.parse(cli.stdout));
  assert.equal(snapshot.account.status, "current");
  assert.equal(snapshot.account.positions.kind, "known");
  assert.equal(snapshot.account.positions.value[0]?.quantity, quantity);
  assert.equal(snapshot.account.open_orders.kind, "unknown");
  assert.equal(snapshot.account.generation, 1);
  const source = snapshot.account.source;
  const row = db.prepare("SELECT observed_at,source_revision,content_json FROM context_records WHERE id=?").get(source.record_ref);
  assert.equal(row?.source_revision, `${time}000`);
  assert.equal(row?.observed_at, snapshot.account.observed_at_ms);
  assert.ok(String(row?.content_json).includes(quantity));
  const current = { session_ref: a, status: "current", exchange: "hyperliquid", network: "replay",
    observed_at_ms: snapshot.account.observed_at_ms, source_time_us: `${time}000`,
    positions: { kind: "known", value: [{ market: "SOL", side: "short" }] } };
  assert.deepEqual(await risk(a), current);
  assert.deepEqual(await risk(b), { session_ref: b, status: "unknown" });
  for (const invalid of [{ ...current, account_ref: ref }, { ...current, status: "stale" },
    { ...current, status: "unknown" }, { ...current, positions: { kind: "known", value: [{ market: "SOL", side: "short", quantity }] } }]) {
    assert.equal(personal_overview.safeParse({ account_risk: [invalid] }).success, false);
  }
  const fresh_time = time;
  time -= 60000;
  const stale = (await query(b, true)).account;
  assert.equal(stale.status, "stale");
  assert.deepEqual(await risk(b), { session_ref: b, status: "stale", exchange: "hyperliquid", network: "replay",
    observed_at_ms: stale.observed_at_ms, source_time_us: `${time}000` });
  const today_stale = await today_risk(b);
  assert.partialDeepStrictEqual(today_stale, { stage: "stale", observed_at_ms: stale.observed_at_ms, source_time_us: `${time}000` });
  assert.match(today_stale!.detail, /观察已过期 · 持仓未确认.*交易所.*Core 观察/u);
  assert.doesNotMatch(today_stale!.detail, /SOL|12\.5%|空仓/u);
  const expired = await read_portfolio();
  assert.equal(expired.stale, 1);
  assert.equal(expired.groups[0]?.margin_used, null);
  assert.equal(expired.groups[0]?.unrealized_pnl, null);
  assert.deepEqual(expired.groups[0]?.distances, []);
  time = fresh_time;
  const second = (await query(b, true)).account;
  assert.equal(second.status, "current");
  assert.doesNotMatch(await (await f.api(`/v1/sessions/${b}/facts`)).text(), /"reported"|liquidation|position_value/);
  const combined = await read_portfolio();
  assert.equal(combined.current, 2);
  assert.deepEqual(combined.gaps, { positions: 0, margin: 1, pnl: 1, liquidation: 1 });
  assert.deepEqual(combined.groups, [{ exchange: "hyperliquid", network: "replay", asset: "USDC",
    net: [{ market: "SOL", quantity: "-9001.000000000000000000000000000000000000000000009" }],
    margin_used: "0.000000000000000001", unrealized_pnl: "-0.21",
    distances: [{ session_ref: b, market: "SOL", percent: "12.5" }] }]);
  const today_current = await today_risk(b);
  assert.partialDeepStrictEqual(today_current, { stage: "current", observed_at_ms: second.observed_at_ms, source_time_us: `${time}000` });
  assert.match(today_current!.detail, /SOL 空（强平距离 12\.5%）.*交易所.*Core 观察/u);
  const populated = await f.api("/v1/personal/today");
  assert.equal(populated.status, 200);
  assert.doesNotMatch(await populated.text(), /portfolio|margin_used|distances|9001\.000000000000000000/);
  assert.equal(second.positions.kind, "known");
  assert.equal(second.positions.value[0]?.quantity, "9000.00");
  assert.equal(JSON.stringify(await query(a)).includes("9000.00"), false);
  assert.deepEqual((await query(a, true)).account, snapshot.account);
  time--;
  assert.deepEqual((await query(a, true)).account, snapshot.account);
  time++;
  first = "11";
  assert.equal((await query(a, true)).account.reason, "source_conflict");
  assert.equal((await query(a)).account.status, "unknown");
  time++;
  assert.equal((await query(a, true)).account.status, "current");
  peers[0]!.terminate();
  await wait_for_for_tests(() => peers[0]!.readyState === 3);
  assert.equal((await query(a)).market.status, "stale");
  assert.equal((await query(a, true)).market.status, "current");
  assert.equal(peers.length, 2);
  const count_observations = () => db.prepare("SELECT count(*) n FROM context_records WHERE account_id=?").get(ref)?.n;
  for (const size of ["456", "789"]) {
    const previous = count_observations();
    time++;
    hold = true;
    const in_flight = query(a, true);
    await wait_for_for_tests(() => pending.length === 1);
    const revoked = await f.cli(["account-read", ref, "revoke", "--revision", String(revision), "--confirm"]);
    assert.equal(revoked.status, 0, revoked.stderr);
    const withdrawn = grant_view.parse(JSON.parse(revoked.stdout));
    assert.equal(withdrawn.account_facts, false);
    assert.equal(withdrawn.revision, revision + 1);
    const before: number = reads;
    const denied = await query(a, true);
    assert.equal(denied.account.reason, "no_read_authorization");
    assert.deepEqual((await overview()).map(row => row.session_ref), [b]);
    assert.equal(await today_risk(a), undefined);
    assert.equal((await read_portfolio()).groups[0]?.net[0]?.quantity, "-9000");
    assert.equal(denied.market.status, "current");
    assert.equal(reads, before);
    revision = await change_grant("grant", withdrawn.revision);
    assert.equal(revision, withdrawn.revision + 1);
    assert.deepEqual(await risk(a), { session_ref: a, status: "unknown" });
    assert.equal((await query(a)).account.reason, "not_observed");
    pending.shift()!.end(state(size));
    assert.equal((await in_flight).account.reason, "binding_or_grant_changed");
    assert.equal((await query(a)).account.reason, "not_observed");
    assert.equal(count_observations(), previous);
    hold = false;
    const within_grant = (await query(a, true)).account;
    assert.equal(within_grant.status, "current");
    assert.deepEqual((await query(a)).account, within_grant);
    assert.equal(await change_grant("grant", revision), revision);
  }
  const stale_confirmation = await f.cli(["account-read", ref, "revoke", "--revision", "1", "--confirm"]);
  assert.equal(stale_confirmation.status, 10);
  assert.match(stale_confirmation.stderr, /REVISION_CONFLICT/);
  hold = true;
  const delayed = query(a, true);
  await wait_for_for_tests(() => pending.length === 1);
  revision = await change_grant("revoke", revision);
  assert.equal((await confirm(a, { kind: "account_unbind", binding_ref: binding })).state, "closing");
  await wait_for_for_tests(() => db.prepare("SELECT status FROM account_bindings WHERE id=?").get(binding)?.status === "closed");
  assert.equal((await delayed).account.status, "unknown");
  await bind(a, ref);
  pending.shift()!.end(state("777"));
  hold = false;
  assert.equal((await query(a, true)).account.reason, "no_read_authorization");
  revision = await change_grant("grant", revision);
  assert.equal((await query(a)).account.reason, "not_observed");
  assert.equal((await query(a, true)).account.reason, "old_binding_observation");
  time++;
  const fresh = (await query(a, true)).account;
  assert.equal(fresh.status, "current");
  assert.equal(fresh.generation, 2);
  assert.notEqual(fresh.source.record_ref, source.record_ref);
  assert.equal(db.prepare("SELECT count(*) n FROM context_records WHERE account_id=? AND json_extract(content_json,'$.data.positions.value[0].quantity')='777'").get(ref)?.n, 0);
  core.child.kill("SIGTERM");
  assert.equal((await core.finished).status, 0);
  await start();
  const restored = await query(a);
  assert.deepEqual(restored.account, fresh);
  assert.notEqual(restored.market.status, "current");
  assert.equal(grant_view.parse(await (await f.api(path())).json()).revision, revision);

  db.prepare("UPDATE accounts SET read_authorization_json=? WHERE id=?").run('{"account_facts":true}', other);
  db.prepare(`INSERT INTO context_records (id,kind,session_id,account_id,scope_json,source,source_revision,revision,content_json,
    schema_version,observed_at,created_at) SELECT ?,kind,session_id,account_id,json_remove(scope_json,'$.read_grant_revision'),
    source,source_revision,revision,content_json,schema_version,observed_at,created_at FROM context_records WHERE id=?`)
    .run(randomUUID(), second.source.record_ref);
  assert.equal((await query(b)).account.reason, "not_observed");
  assert.equal((await query(b, true)).account.status, "current");
  assert.equal(await change_grant("grant", 0, other), 1);
  assert.equal((await query(b)).account.reason, "not_observed");
  assert.equal((await query(b, true)).account.reason, "old_authorization_observation");
  time++;
  assert.equal((await query(b, true)).account.status, "current");

  for (const [rows, expected] of [
    [[], { kind: "known", value: [] }],
    [[{ position: { coin: "ETH", szi: "2" } }, {}], { kind: "partial", value: [{ market: "ETH", side: "long" }] }],
  ] as const) {
    positions = [...rows];
    time++;
    await query(b, true);
    const item = await risk(b);
    assert.equal(item?.status, "current");
    assert.deepEqual(item.positions, expected);
  }
  positions = undefined;
  // Even a matching binding and grant must not expose a record attributed to another session.
  assert.equal((await risk(a))?.status, "current");
  db.prepare(`INSERT INTO context_records (id,kind,session_id,account_id,scope_json,source,source_revision,revision,content_json,
    schema_version,observed_at,created_at) SELECT ?,kind,?,account_id,scope_json,source,source_revision,revision,
    content_json,schema_version,observed_at,created_at FROM context_records WHERE id=?`).run(randomUUID(), b, fresh.source.record_ref);
  assert.deepEqual(await risk(a), { session_ref: a, status: "unknown" });
  time = Date.now() + 1000;
  assert.equal((await query(a, true)).account.reason, "invalid_time");
  assert.equal((await query(a)).account.status, "unknown");
  assert.deepEqual(await risk(a), { session_ref: a, status: "unknown" });
  assert.equal((await risk(b))?.status, "current");
  const route = db.prepare("SELECT route_json FROM trading_sessions WHERE id=?").get(b);
  const update_route = db.prepare("UPDATE trading_sessions SET route_json=? WHERE id=?");
  update_route.run(JSON.stringify({ channel: "telegram", chat_id: "-111", topic: { kind: "topic", topic_id: "20" } }), b);
  assert.equal(await risk(b), undefined);
  update_route.run(z.string().parse(route?.route_json), b);
  assert.equal((await risk(b))?.status, "current");
  db.prepare("UPDATE trading_sessions SET status='archived', archived_at=created_at WHERE id=?").run(b);
  assert.equal(await risk(b), undefined);
  db.prepare("UPDATE trading_systems SET status='archived' WHERE id=(SELECT system_id FROM trading_sessions WHERE id=?)").run(a);
  assert.deepEqual(await overview(), []);
});


test("Backpack account facts use the next private credential and keep the read grant bound to its Account", async t => {
  const initial = { kind: "backpack_read", external_account_id: "synthetic-backpack-account",
    api_key: randomBytes(32).toString("base64url"), api_secret: randomBytes(32).toString("base64url") } as const;
  const replacement = { ...initial, api_key: randomBytes(32).toString("base64url"),
    api_secret: randomBytes(32).toString("base64url") };
  const requests: string[] = [];
  let reply: "ok" | "rejected" | "echoed" = "ok";
  const server = createServer((req, res) => {
    assert.equal(req.method, "GET");
    const key = req.headers["x-api-key"];
    requests.push(key === initial.api_key ? "initial" : key === replacement.api_key ? "replacement" : "unexpected");
    if (reply === "rejected") return res.writeHead(401).end(JSON.stringify({ error: key }));
    if (req.url === "/api/v1/position") return res.end("[]");
    assert.equal(req.url, "/api/v1/capital");
    const asset = reply === "echoed" ? replacement.api_key : "USDC";
    return res.end(JSON.stringify({ [asset]: { available: "1", locked: "0", staked: "0" } }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const f = await create_core_fixture_for_tests(t);
  const directory = `${f.db}.config`;
  const credentials = open_private_json(directory, exchange_credential_purpose);
  const management = { CONFIG_AUTH_TOKEN: randomUUID() };
  const core = await f.start({ ...management, HRAFN_CONFIG_DIR: directory, REPLAY_PORT: String(address.port),
    REPLAY_MARKET: "none", FIRST_REF: randomUUID(), SECOND_REF: randomUUID() }, "tests/contracts/facts-core.ts");
  const account_ref = randomUUID();
  const authorization = `/v1/accounts/${account_ref}/read-authorization`;
  assert.equal((await f.api(authorization)).status, 404);
  credentials.create(account_ref, initial);
  const granted = await f.api(authorization, { method: "POST", body: { action: "grant", expected_revision: 0, confirmed: true } });
  assert.equal(granted.status, 200);
  const post = async (path: string, body: object) => {
    const response = await f.api(path, { method: "POST", id: randomUUID(), body });
    assert.equal(response.status, 200);
    return response.json();
  };
  const { session_ref } = z.object({ session_ref: z.uuid() }).parse(await post("/v1/sessions", { name: "Backpack facts" }));
  const path = `/v1/sessions/${session_ref}`;
  const binding = z.object({ approve: session_confirmation }).parse(await post(path, { kind: "account_bind", account_ref }));
  await post(path, binding.approve);
  async function refresh(expected_reason: string, expected_requests: string[]) {
    const response = await f.api(`${path}/facts?refresh=1`);
    assert.equal(response.status, 200);
    assert.equal(session_facts.extend({ schema_version: z.literal(1) }).parse(await response.json()).account.reason, expected_reason);
    assert.deepEqual(requests.splice(0), expected_requests);
  }
  await refresh("missing_source_time", ["initial", "initial"]);
  credentials.update(account_ref, { ...replacement, external_account_id: "other-account" });
  await refresh("no_read_authorization", []);
  credentials.update(account_ref, initial);
  async function rotate({ api_key, api_secret }: typeof replacement) {
    const result = await f.cli(["credential", "exchange", "rotate", account_ref, "--stdin"],
      JSON.stringify({ api_key, api_secret }), management);
    assert.equal(result.status, 0);
    assert.ok(![api_key, api_secret].some(key => (result.stdout + result.stderr).includes(key)));
  }
  await rotate(replacement);
  reply = "rejected";
  await refresh("request_failed", ["replacement", "replacement"]);
  reply = "echoed";
  await refresh("request_failed", ["replacement", "replacement"]);
  await rotate(initial);
  reply = "ok";
  await refresh("missing_source_time", ["initial", "initial"]);
  credentials.delete(account_ref);
  await refresh("no_read_authorization", []);
  assert.equal(grant_view.parse(await (await f.api(authorization)).json()).revision, 1);
  using db = new DatabaseSync(f.db, { readOnly: true, timeout: 1000 });
  const facts = db.prepare("SELECT content_json FROM context_records WHERE account_id=? AND source='backpack:replay:account'").all(account_ref);
  assert.equal(facts.length, 2);
  core.child.kill("SIGTERM");
  const { status, stdout, stderr } = await core.finished;
  assert.equal(status, 0);
  for (const value of [initial.api_key, initial.api_secret, replacement.api_key, replacement.api_secret]) {
    assert.equal((stdout + stderr + JSON.stringify(facts)).includes(value), false);
  }
});

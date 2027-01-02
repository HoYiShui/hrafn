import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { z } from "zod";
import { session_history_page } from "../../src/contracts/session-history.js";
import { create_core_fixture_for_tests } from "./core-fixture.js";

const listing_schema = z.object({ session_ref: z.uuid(), name: z.string() });
const page_schema = listing_schema.extend({
  schema_version: z.literal(1), next_before: z.int().positive().nullable(),
  messages: z.array(z.object({ session_ref: z.uuid(), event_ref: z.uuid(), seq: z.int().positive(),
    request_id: z.string(), received_at_ms: z.int(), text: z.string().nullable(),
    discussion: z.unknown(), result: z.object({ state: z.string() }) })),
});

test("Session dialogue pages by original sequence and filters before paging by channel and sender", async t => {
  const app = await create_core_fixture_for_tests(t);
  await app.start();
  const root = "/v1/sessions";
  const create = await app.api(root, { method: "POST", id: "create-a", body: { name: "BTC 回撤观察" } });
  assert.equal(create.status, 200);
  const { session_ref } = listing_schema.pick({ session_ref: true }).parse(await create.json());
  const scope = `?scope=session:${session_ref}`;
  const path = `${root}/${session_ref}/messages`;
  const listing = { session_ref, name: "BTC 回撤观察" };
  const empty = { schema_version: 1, ...listing, messages: [], next_before: null };
  assert.deepEqual(await (await app.api(`${path}?limit=50`)).json(), empty);
  assert.deepEqual(await (await app.api(root)).json(), { schema_version: 1, sessions: [listing] });

  async function send(id: string, text: string) {
    const response = await app.api(`/v1/messages${scope}`, { method: "POST", id, body: { text } });
    assert.equal(response.status, 201);
    return z.object({ event_ref: z.uuid(), scope_ref: z.string(), seq: z.int() }).parse(await response.json());
  }
  const plain_text = "复查入场风险";
  const first = await send("same-text-a", plain_text);
  using db = new DatabaseSync(app.db, { timeout: 1000 });
  db.exec("PRAGMA foreign_keys=ON");
  const insert = db.prepare(`INSERT INTO inbox_events (id,scope_id,source,source_event_id,kind,seq,payload_json,principal_json,
    schema_version,received_at,semantic_status) VALUES (?,?,?,?, 'user_message', ?,?,?,1,1000,'pending')`);
  const owner = JSON.stringify({ kind: "user", id: "api-operator" });
  const other = JSON.stringify({ kind: "user", id: "other-user" });
  const legacy_text = "旧标注的原问题";
  const legacy = randomUUID();
  insert.run(legacy, first.scope_ref, "http", "older-annotation", first.seq + 1,
    JSON.stringify({ text: `HRAFN_DESKTOP_DISCUSSION_V1\n${JSON.stringify({ text: legacy_text, discussion: { instrument: "BTC" } })}` }), owner);
  const second = await send("same-text-b", plain_text);
  insert.run(randomUUID(), first.scope_ref, "telegram:781", "foreign-topic", second.seq + 1,
    JSON.stringify({ text: "telegram-private", target: { channel: "telegram", chat_id: "-1001", topic: { kind: "topic", topic_id: 42 } } }), owner);
  insert.run(randomUUID(), first.scope_ref, "http", "foreign-http", second.seq + 2, JSON.stringify({ text: "http-private" }), other);
  insert.run(randomUUID(), first.scope_ref, "http", "legacy-no-principal", second.seq + 3, JSON.stringify({ text: "unknown-private" }), null);
  const third = await send("newer", "最新问题");
  const foreign_session = randomUUID();
  const foreign_system = randomUUID();
  const foreign_scope = randomUUID();
  db.prepare("INSERT INTO trading_systems VALUES (?, 'Topic private name', 'active', 1, 1)").run(foreign_system);
  db.prepare(`INSERT INTO trading_sessions VALUES (?, ?, NULL, 'active',
    '{"channel":"telegram","chat_id":"-1001","topic":{"kind":"topic","topic_id":42}}', 1, 1, NULL)`).run(foreign_session, foreign_system);
  db.prepare("INSERT INTO conversation_scopes VALUES (?, 'session', ?, 1)").run(foreign_scope, foreign_session);
  insert.run(randomUUID(), foreign_scope, "telegram:781", "private-topic-input", 1, JSON.stringify({ text: "topic-private" }), other);
  assert.deepEqual(await (await app.api(root)).json(), { schema_version: 1, sessions: [listing] });

  async function page(query: string) {
    const response = await app.api(`${path}?${query}`);
    assert.equal(response.status, 200);
    const data = page_schema.parse(await response.json());
    assert.equal(data.name, listing.name);
    assert.equal(data.session_ref, session_ref);
    return data;
  }
  const fresh = await page("limit=2");
  assert.equal(fresh.next_before, second.seq);
  assert.deepEqual(fresh.messages.map(row => [row.event_ref, row.seq, row.text]), [
    [second.event_ref, second.seq, plain_text], [third.event_ref, third.seq, "最新问题"],
  ]);
  await send("after-page", "追加输入");
  const older = await page(`limit=2&before=${fresh.next_before}`);
  assert.deepEqual(older.messages.map(row => [row.event_ref, row.seq, row.request_id, row.text, row.discussion, row.result.state]), [
    [first.event_ref, first.seq, "same-text-a", plain_text, null, "received"],
    [legacy, first.seq + 1, "older-annotation", legacy_text, null, "received"],
  ]);
  assert.equal(older.messages[1]?.received_at_ms, 1000);
  assert.equal(older.next_before, null);
  assert.deepEqual(await page("limit=5&before=1"), empty);

  const navigation = `${root}?navigation=1`;
  const navigation_schema = z.object({ sessions: z.array(listing_schema.extend({
    activity: z.object({ latest_activity_ms: z.int(), running: z.boolean(), awaiting_confirmation: z.boolean() }),
  })) });
  async function read_navigation() {
    const response = await app.api(navigation);
    assert.equal(response.status, 200);
    const page = navigation_schema.parse(await response.json());
    assert.equal(page.sessions.length, 1, "the sidebar inherits the session listing access boundary");
    assert.equal(page.sessions[0]?.session_ref, session_ref);
    return page.sessions[0]?.activity;
  }
  const initial_navigation = await read_navigation();
  assert.equal(initial_navigation?.running, false, "received inputs do not prove an AgentRun is running");
  assert.equal(initial_navigation?.awaiting_confirmation, false);
  const run = randomUUID();
  const started = Date.now();
  db.prepare(`INSERT INTO agent_runs (id,scope_id,status,claim_generation,lease_owner,lease_expires_at,created_at,started_at)
    VALUES (?,?,'running',1,'synthetic-fixture',?,?,?)`).run(run, first.scope_ref, started + 60_000, started, started);
  assert.equal((await read_navigation())?.running, true);
  db.prepare(`UPDATE agent_runs SET status='succeeded', lease_owner=NULL, lease_expires_at=NULL, finished_at=? WHERE id=?`)
    .run(Date.now(), run);
  assert.equal((await read_navigation())?.running, false);
  const proposal_session = z.object({ session_ref: z.uuid() }).parse(await (await app.api(root, {
    method: "POST", id: "create-proposal-session", body: { name: "Sidebar test" },
  })).json()).session_ref;
  const proposal_path = `${root}/${proposal_session}`;
  const read_proposal_navigation = async () => {
    const page = navigation_schema.parse(await (await app.api(navigation)).json());
    return page.sessions.find(row => row.session_ref === proposal_session)?.activity.awaiting_confirmation;
  };
  assert.equal(await read_proposal_navigation(), false);
  const proposal = await app.api(proposal_path, { method: "POST", id: "sidebar-propose", body: {
    kind: "system_version", content: { trading_logic: "synthetic", entry_exit_conditions: "synthetic", position_management: "synthetic" },
  } });
  assert.equal(proposal.status, 200);
  const { approve } = z.object({ approve: z.looseObject({}) }).parse(await proposal.json());
  assert.equal(await read_proposal_navigation(), true);
  const decide = await app.api(proposal_path, { method: "POST", id: "sidebar-confirm", body: approve });
  assert.equal(decide.status, 200);
  assert.equal(await read_proposal_navigation(), false);
  assert.equal((await app.api(navigation, { authorized: false })).status, 401);
  assert.equal((await app.api(`${navigation}&navigation=1`)).status, 400);

  const foreign_path = `${root}/${foreign_session}/messages?limit=50`;
  for (const url of [foreign_path, `${root}/${randomUUID()}/messages?limit=50`, `${root}/not-a-uuid/messages?limit=50`]) {
    const response = await app.api(url);
    assert.equal(response.status, 404);
    assert.deepEqual(await response.json(), { schema_version: 1, error: { code: "NOT_FOUND" } });
  }
  const desktop_history = `${root}/${foreign_session}?limit=50&desktop=1`;
  assert.equal((await app.api(desktop_history)).status, 404);
  assert.equal((await app.api(desktop_history, { authorized: false })).status, 401);
  const mixed = await app.api(`/v1/messages?scope=session:${foreign_session}`, {
    method: "POST", id: "owned-in-topic", body: { text: "自己的 HTTP 输入" },
  });
  assert.equal(mixed.status, 201);
  const desktop_response = await app.api(desktop_history);
  assert.equal(desktop_response.status, 200);
  const desktop = session_history_page.parse(await desktop_response.json());
  assert.deepEqual([desktop.events, desktop.watches, desktop.follow_up, desktop.episodes, desktop.context],
    [[], [], [], [], { records: [], links: [] }]);
  assert.equal((await app.api(`${desktop_history}&desktop=1`)).status, 400);
  const mixed_page = await app.api(foreign_path);
  assert.equal(mixed_page.status, 200);
  assert.deepEqual(page_schema.parse(await mixed_page.json()).messages.map(row => row.text), ["自己的 HTTP 输入"]);
  const mixed_list = z.object({ sessions: z.array(listing_schema) }).parse(await (await app.api(root)).json());
  assert.deepEqual(mixed_list.sessions.filter(row => row.session_ref !== proposal_session),
    [listing, { session_ref: foreign_session, name: "Topic private name" }]);

  for (const url of [root, `${path}?limit=50`]) {
    const response = await app.api(url, { authorized: false });
    assert.equal(response.status, 401);
    assert.deepEqual(await response.json(), { schema_version: 1, error: { code: "UNAUTHORIZED" } });
  }
  for (const query of ["", "limit=0", "limit=101", "limit=50&limit=1", "limit=50&before=", "limit=50&before=0",
    "limit=50&before=9007199254740992", "limit=50&before=1&before=2", "limit=50&telegram_user_id=42", "limit=50&cursor=x"]) {
    const response = await app.api(`${path}?${query}`);
    assert.equal(response.status, 400, query);
    assert.deepEqual(await response.json(), { schema_version: 1, error: { code: "INVALID_QUERY" } });
  }
});

test("Session dialogue preserves supported chart prices at every interval and rejects malformed geometry", async t => {
  const app = await create_core_fixture_for_tests(t);
  await app.start();
  const created = await app.api("/v1/sessions", { method: "POST", id: "create-drawings", body: { name: "BTC 支撑线" } });
  assert.equal(created.status, 200);
  const { session_ref } = listing_schema.pick({ session_ref: true }).parse(await created.json());
  const endpoint = `/v1/messages?scope=session:${session_ref}`;
  const start_ms = 1_800_000_000_000;
  const end_ms = start_ms + 3_600_000;
  const horizontal = { kind: "horizontal_line", start_ms, price: "9007199254740993123456789" };
  const trend = { kind: "trend_line", start_ms, end_ms, start_price: "96700", end_price: "96700" };
  const rectangle = { kind: "rectangle", start_ms, end_ms, start_price: "98000", end_price: "95000" };
  const base = { venue: "hyperliquid", network: "MAINNET", instrument: "BTC", instrument_type: "perpetual",
    interval: "1h", as_of_ms: end_ms, annotations: [horizontal] };
  const adjustment = { annotation_index: 0, drawing_ref: randomUUID(), revision: 1 };
  const valid = [
    { ...base, adjustments: [] }, { ...base, adjustments: [adjustment] },
    { ...base, interval: "15m" }, { ...base, interval: "1h", annotations: [trend] },
    { ...base, interval: "4h", annotations: [rectangle] }, { ...base, interval: "1d" },
    { ...base, instrument: "ETH", annotations: [{ ...horizontal, price: "123.45" }] },
    { ...base, instrument: "SOL", annotations: [{ ...horizontal, price: "9.1234" }] },
    { ...base, annotations: [{ ...horizontal, price: "100" }] },
  ];
  for (const [index, expected] of valid.entries()) {
    const discussion = index === valid.length - 1 ? { ...base, annotations: [{ ...horizontal, price: "100.0" }] } : expected;
    const response = await app.api(endpoint, { method: "POST", id: `chart-${index}`, body: { text: "回顾标注", discussion } });
    assert.equal(response.status, 201);
  }
  const invalid_drawings = [
    { ...horizontal, kind: "support_line" }, { ...horizontal, end_ms }, { ...horizontal, direction: "long" },
    { ...horizontal, start_ms: 0 }, { ...horizontal, start_ms: -1 }, { ...horizontal, start_ms: 1.5 },
    { ...horizontal, start_ms: Number.MAX_SAFE_INTEGER + 1 }, { ...horizontal, start_ms: String(start_ms) },
    ...[98000, "0", "-10", "+10", "01", "1e5", "100.01", "100.1.0", "100\n"].map(price => ({ ...horizontal, price })),
    { ...trend, end_ms: start_ms }, { ...trend, end_ms: start_ms - 1 }, { ...trend, start_price: 96000 },
    { ...rectangle, end_price: rectangle.start_price }, { ...rectangle, end_price: "" }, { ...rectangle, end_ms: 0 },
    { kind: "rectangle", start_ms, end_ms, start_price: "98000" },
    { kind: "trend_line", start: { start_ms, price: "96000" }, end: { end_ms, price: "98000" } },
  ];
  for (const discussion of [
    ...invalid_drawings.map(annotation => ({ ...base, annotations: [horizontal, annotation] })),
    ...[{ annotation_index: -1 }, { annotation_index: 1 }, { annotation_index: 0.5 }, { revision: 0 }, { revision: 1.5 },
      { drawing_ref: "fake" }, { original: horizontal }, { original_author: "agent" }, { price_delta: "1" }]
      .map(fields => ({ ...base, adjustments: [{ ...adjustment, ...fields }] })),
    { ...base, adjustments: [{}] }, { ...base, verified_adjustments: [adjustment] },
    { ...base, adjustments: [adjustment, { ...adjustment, drawing_ref: randomUUID() }] },
    { ...base, adjustments: Array(9).fill(adjustment) },
    { ...base, interval: "5m" }, { ...base, instrument: "DOGE" }, { ...base, instrument_type: "spot" },
    { ...base, instrument: "ETH", annotations: [{ ...horizontal, price: "12.345" }] },
    { ...base, instrument: "SOL", annotations: [{ ...horizontal, price: "0.00001" }] },
  ]) {
    const response = await app.api(endpoint, { method: "POST", id: "bad-drawing", body: { text: "回顾标注", discussion } });
    assert.equal(response.status, 400, JSON.stringify(discussion));
    assert.deepEqual(await response.json(), { schema_version: 1, error: { code: "INVALID_MESSAGE" } });
  }
  const history = await app.api(`/v1/sessions/${session_ref}/messages?limit=50`);
  assert.equal(history.status, 200);
  assert.deepEqual(page_schema.parse(await history.json()).messages.map(message => message.discussion), valid);
});

test("Session dialogue keeps paging when fifty annotated inputs exceed 1 MiB", async t => {
  const app = await create_core_fixture_for_tests(t);
  await app.start();
  const created = await app.api("/v1/sessions", { method: "POST", id: "create-large", body: { name: "大标注" } });
  assert.equal(created.status, 200);
  const { session_ref } = listing_schema.pick({ session_ref: true }).parse(await created.json());
  const suffix = "0".repeat(999);
  const annotation = { direction: "long", start_ms: 1798185600000, end_ms: 1798189200000,
    entry: `2${suffix}`, take_profit: `3${suffix}`, stop_loss: `1${suffix}` };
  const discussion = { venue: "hyperliquid", network: "MAINNET", instrument: "BTC", instrument_type: "perpetual",
    interval: "1h", as_of_ms: 1798192800000, annotations: Array.from({ length: 8 }, () => annotation) };
  const text = "界".repeat(1000);
  const receipt = z.object({ event_ref: z.uuid(), seq: z.int() });
  const sent: z.infer<typeof receipt>[] = [];
  for (let index = 0; index < 50; index++) {
    const response = await app.api(`/v1/messages?scope=session:${session_ref}`, {
      method: "POST", id: `large-${index}`, body: { text, discussion },
    });
    assert.equal(response.status, 201);
    sent.push(receipt.parse(await response.json()));
  }
  const path = `/v1/sessions/${session_ref}/messages?limit=50`;
  async function read(url: string) {
    const response = await app.api(url);
    assert.equal(response.status, 200);
    const body = await response.text();
    const bytes = Buffer.byteLength(body);
    assert.equal(Number(response.headers.get("content-length")), bytes);
    assert.ok(bytes <= 1024 * 1024);
    return { ...page_schema.parse(JSON.parse(body)), bytes };
  }
  const fresh = await read(path);
  assert.ok(fresh.messages.length > 0 && fresh.messages.length < 50);
  assert.equal(fresh.next_before, fresh.messages[0]?.seq);
  const older = await read(`${path}&before=${fresh.next_before}`);
  assert.equal(older.next_before, null);
  assert.ok(older.bytes + fresh.bytes > 1024 * 1024);
  const recovered = [...older.messages, ...fresh.messages];
  assert.deepEqual(recovered.map(row => receipt.parse(row)), sent);
  for (const row of recovered) assert.partialDeepStrictEqual(row, { text, discussion });
  t.diagnostic(JSON.stringify({ page_rows: [fresh.messages.length, older.messages.length], page_bytes: [fresh.bytes, older.bytes] }));
});

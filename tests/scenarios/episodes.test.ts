import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { z } from "zod";
import { session_facts } from "../../src/contracts/facts.js";
import { history_fill } from "../../src/contracts/session-history.js";
import { create_core_fixture_for_tests, reserve_port_for_tests, run_entry_for_tests, wait_for_for_tests } from "./core-fixture.js";
import { create_simulator_for_tests } from "./simulator/fixture.js";
import { create_telegram_fixture_for_tests, telegram_message_for_tests, topic_id } from "./telegram-fixture.js";

const system = { kind: "system_version", content: { trading_logic: "synthetic shorts",
  entry_exit_conditions: "explicit orders", position_management: "take half, then close" } };
const display = z.object({ state: z.literal("presented"), approve: z.object({ kind: z.string(), args: z.looseObject({}) }) });
const episode_row = z.object({ id: z.uuid(), pinned_version_id: z.uuid(), status: z.enum(["ongoing", "ended"]),
  closure_record_id: z.uuid().nullable(), started_at: z.int(), finished_at: z.int().nullable() });
const sizes = [["BTC", "0.02", "0.01"], ["ETH", "0.2", "0.1"], ["SOL", "2", "1"]] as const;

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
    options.telegram.updates.push(telegram_message_for_tests(1, "/session Synthetic shorts", { thread: topic_id }));
    const created = () => db.prepare("SELECT id FROM trading_sessions WHERE route_json->>'channel'='telegram'").get();
    await wait_for_for_tests(() => !!created());
    session_ref = z.uuid().parse(created()?.id);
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
  function intent(market: string, quantity: object, effect: "increase" | "reduce", version = version_ref) {
    return { action: "place", account_ref: "demo-empty", binding_ref, system_version_ref: version,
      market, side: effect === "increase" ? "sell" : "buy", position_effect: effect,
      quantity, method: { kind: "market" }, protections: [], account_impact: "synthetic" };
  }
  function order(market: string, quantity: string, effect: "increase" | "reduce", version = version_ref) {
    return { kind: "order", items: [intent(market, { kind: "absolute", quantity, unit: "base" }, effect, version)] };
  }
  async function trade(market: string, quantity: string, effect: "increase" | "reduce", version = version_ref) {
    const approval = await confirm(order(market, quantity, effect, version));
    const { item_refs: [item] } = z.object({ state: z.literal("approved"), item_refs: z.tuple([z.uuid()]) }).parse(approval);
    return fill_approved(item, market, quantity, effect);
  }
  async function halve_shorts() {
    const current = await app.cli(["facts", session_ref, "--refresh"]);
    assert.equal(current.status, 0, current.stderr);
    const { account } = session_facts.extend({ schema_version: z.literal(1) }).parse(JSON.parse(current.stdout));
    assert.equal(account.status, "current");
    const items = sizes.map(([market]) => intent(market, { kind: "proportion", ratio: "0.5", basis: account.source,
      basis_description: "当前空仓各减半", rounding_policy: "floor" }, "reduce"));
    const approval = await confirm({ kind: "order", items });
    const { item_refs } = z.object({ state: z.literal("approved"), item_refs: z.array(z.uuid()).length(3) }).parse(approval);
    const fills = [];
    for (const [index, [market,, half]] of sizes.entries()) {
      fills.push(await fill_approved(z.uuid().parse(item_refs[index]), market, half, "reduce"));
    }
    return fills;
  }
  async function fill_approved(item: string, market: string, quantity: string, effect: "increase" | "reduce") {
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
    const fill = await simulator.fill_next(ref, { sequence: 1, quantity });
    await wait_for_for_tests(() => !!stored_fill.get(fill.fill_id));
    const positions = await refresh();
    await wait_for_for_tests(() => stored_fill.get(fill.fill_id)?.episode_id != null);
    const row = stored_fill.get(fill.fill_id);
    assert.equal(row?.quantity, quantity);
    assert.equal(row.origin_session_id, session_ref);
    return { episode_ref: z.uuid().parse(row.episode_id), positions };
  }
  return { app, db, core, simulator, session_ref, version_ref, send, command, confirm, episodes, recaps, order, trade, halve_shorts };
}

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
  const upgrade = { ...system, content: { ...system.content, position_management: "close in one step" },
    completed_episode_refs: [first.id] };
  assert.equal((await f.command(upgrade)).reason, "invalid_basis");
  for (const [index, partial] of (await f.halve_shorts()).entries()) {
    assert.equal(partial.episode_ref, first.id);
    assert.deepEqual(partial.positions, sizes.map(([market, size, half], i) => [market, "short", i <= index ? half : size]));
    assert.deepEqual(episodes(), [first]);
  }
  for (const [index, [market,, quantity]] of sizes.entries()) {
    assert.deepEqual(episodes(), [first]);
    assert.deepEqual(recaps(), []);
    const result = await f.trade(market, quantity, "reduce");
    assert.equal(result.episode_ref, first.id);
    assert.deepEqual(result.positions, sizes.slice(index + 1).map(([symbol,, half]) => [symbol, "short", half]));
  }
  await wait_for_for_tests(() => episodes()[0]?.status === "ended");
  const [ended] = episodes();
  assert.ok(ended?.closure_record_id && ended.finished_at !== null && ended.finished_at >= ended.started_at);
  assert.equal(ended.id, first.id);
  assert.deepEqual(recaps().map(job => job.dedupe_key), [`recap:${first.id}`]);
  await wait_for_for_tests(() => recaps()[0]?.status === "succeeded");
  const history = await f.app.cli(["session", session_ref]);
  assert.equal(history.status, 0, history.stderr);
  assert.partialDeepStrictEqual(JSON.parse(history.stdout), {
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
  assert.deepEqual(await read(), first_read);
  const second = await f.trade("BTC", "0.01", "increase");
  assert.notEqual(second.episode_ref, first.id);
  const { approve } = display.parse(await f.command(upgrade));
  for (const decision of ["defer", "reject"]) {
    const result = await f.command({ ...approve, args: { ...approve.args, decision } });
    assert.equal(result.state, decision === "defer" ? "deferred" : "rejected");
    assert.equal(db.prepare("SELECT default_version_id FROM trading_sessions WHERE id=?").get(session_ref)?.default_version_id, version_ref);
  }
  assert.equal((await f.command(approve)).reason, "already_decided");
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
  assert.equal((await f.simulator.inspect()).receipts.length, 12);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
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

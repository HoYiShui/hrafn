import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { z } from "zod";
import { api_principal } from "../../src/adapters/http/protocol.js";
import { build_entry_frequency_answer } from "../../src/context/entry-answer.js";
import { get_adverse_limit_delta } from "../../src/context/decision-review.js";
import { get_entry_review, get_entry_window } from "../../src/context/entry-review.js";
import { can_read_personal_memory, get_personal_memory, get_session_personal_memory, is_session_personal_memory_current } from "../../src/context/personal-memory.js";
import { entry_review } from "../../src/contracts/entry-review.js";
import { personal_memory } from "../../src/contracts/personal-memory.js";
import { setTimeout as delay } from "node:timers/promises";
import { create_core_fixture_for_tests, reserve_port_for_tests, wait_for_for_tests } from "./core-fixture.js";

const path = "/v1/personal/entry-review";
const question = "最近三个月说等收盘确认的交易有多少实际提前进场";

test("adverse limit difference keeps exact price precision and reverses for sells", () => {
  const price = "12345678901234567890.000000000000000001";
  const limit = "12345678901234567890";
  assert.equal(get_adverse_limit_delta("buy", price, limit), "0.000000000000000001");
  assert.equal(get_adverse_limit_delta("sell", price, limit), "-0.000000000000000001");
  assert.equal(get_adverse_limit_delta("sell", limit, limit), "0");
});

test("Personal uses calendar months and explicit durations", () => {
  const end = Date.UTC(2024, 4, 31, 12);
  assert.equal(get_entry_window(question, end)?.from_ms, Date.UTC(2024, 1, 29, 12));
  assert.equal(get_entry_window("过去两周我是否提前进场，没等收盘？", end)?.from_ms, end - 14 * 86400000);
  assert.deepEqual(get_entry_window("过去 48 小时，我有几次没等收盘就开仓？也请给反例。", end),
    { from_ms: end - 48 * 3600000, through_ms: end });
  assert.deepEqual(get_entry_window("我常提前入场吗？", end), { from_ms: Date.UTC(2024, 1, 29, 12), through_ms: end });
  assert.equal(get_entry_window("过去两周我经常开仓太早吗？", end)?.from_ms, end - 14 * 86400000);
  for (const [words, days] of [["十一", 11], ["二十", 20], ["二十一", 21], ["九十九", 99]] as const) {
    const expected = { from_ms: end - days * 86400000, through_ms: end };
    assert.deepEqual(get_entry_window(`最近${words}天我常提前入场吗？`, end), expected);
    assert.deepEqual(get_entry_window(`最近${days}天我常提前入场吗？`, end), expected);
  }
  assert.equal(get_entry_window("过去十二个月我常提前入场吗？", end)?.from_ms, Date.UTC(2023, 4, 31, 12));
  assert.equal(get_entry_window("近两周有没有提前入场？", end)?.from_ms, end - 14 * 86400000);
  for (const invalid of ["零", "0", "十十", "二三", "1十", "半"]) {
    assert.equal(get_entry_window(`过去${invalid}天我常提前入场吗？`, end), undefined);
  }
  assert.equal(get_entry_window("今天收盘价多少", end), undefined);
  assert.equal(get_entry_window("等收盘确认再进场", end), undefined);
  assert.equal(get_entry_window("这次要不要提前入场？", end), undefined);
  assert.equal(get_entry_window("我经常提前离场吗？", end), undefined);
});

function create_entries_for_tests(app: Awaited<ReturnType<typeof create_core_fixture_for_tests>>, db: DatabaseSync) {
  async function post(url: string, body: object) {
    const result = await app.api(url, { method: "POST", id: randomUUID(), body });
    const data = await result.json();
    assert.equal(result.status, url.startsWith("/v1/messages?") ? 201 : 200, JSON.stringify(data));
    return z.looseObject({}).parse(data);
  }
  async function seed(conditions: string, at: number, option = "", prior?: { session: string; account: string; binding_ref: string; episode: string }) {
    const session = prior?.session ?? z.uuid().parse((await post("/v1/sessions", { name: randomUUID() })).session_ref);
    const url = `/v1/sessions/${session}`;
    async function approve(body: object) {
      const pending = await post(url, body);
      return post(url, z.object({}).loose().parse(pending.approve));
    }
    const version = z.uuid().parse((await approve({ kind: "system_version", ...(prior && { completed_episode_refs: [prior.episode] }),
      content: { trading_logic: "synthetic",
      entry_exit_conditions: conditions, position_management: "fixed" } })).version_ref);
    const account = prior?.account ?? randomUUID();
    const now = Date.now();
    if (!prior) db.prepare(`INSERT INTO accounts(id,exchange,network,external_account_id,credential_config_ref,capabilities_json,
      read_authorization_json,schema_version,created_at) VALUES (?,'hyperliquid',?,?,'core:hyperliquid:read',
      '{"read_only":true}','{"account_facts":true,"revision":1}',1,?)`).run(account, option === "demo" ? "TESTNET" : "MAINNET",
      `0x${account.replaceAll("-", "")}00000000`, now);
    const binding_ref = prior?.binding_ref ?? z.uuid().parse((await approve({ kind: "account_bind", account_ref: account })).binding_ref);
    const scope_ref = String(db.prepare("SELECT id FROM conversation_scopes WHERE session_id=?").get(session)?.id);
    const scope = JSON.stringify({ binding_ref, scope_ref, generation: 1, read_grant_revision: 1 });
    const episode = randomUUID();
    const fill = randomUUID();
    const proof = randomUUID();
    const source = randomUUID();
    const fact = { kind: "fill", fill_ref: fill };
    if (!at) at = Date.now();
    const exchange_fill_id = prior ? "2" : "1";
    const recorded = Math.max(Date.now(), at);
    const insert = db.prepare(`INSERT INTO context_records(id,kind,session_id,account_id,scope_json,source,revision,
      content_json,schema_version,observed_at,created_at) VALUES (?,?,?,?,?,?,1,?,1,?,?)`);
    insert.run(source, "observation", session, account, scope, "hyperliquid:rest_fills", JSON.stringify({
      account_id: account, exchange_namespace: "perp", exchange_fill_id, exchange_order_id: "2", market: "BTC",
      side: "buy", native_hash: `0x${"a".repeat(64)}`, price: "100", quantity: "1", fee: "0", fee_asset: "USDC", executed_at: at,
    }), recorded, recorded);
    insert.run(proof, "attribution", session, account, scope, "user", JSON.stringify({ fact, system_version_ref: version,
      target: { kind: "episode", disposition: "created", episode_ref: option === "other" ? randomUUID() : episode },
      observation: { record_ref: source, revision: 1 }, start: { fact, started_at_ms: at } }), recorded, recorded);
    db.prepare(`INSERT INTO trading_episodes(id,session_id,system_id,pinned_version_id,status,attribution_record_id,started_at)
      SELECT ?,id,system_id,?,'ongoing',?,? FROM trading_sessions WHERE id=?`).run(episode, version, proof, at, session);
    if (option !== "missing") db.prepare(`INSERT INTO fills(id,account_id,exchange_namespace,exchange_fill_id,origin_session_id,
      episode_id,attribution_source,attribution_record_id,price,quantity,fee,fee_asset,observation_id,executed_at,recorded_at)
      VALUES (?,?,'perp',?,?,?,'user',?,'100','1','0','USDC',?,?,?)`).run(fill, account, exchange_fill_id, session, episode, proof, source, at, recorded);
    return { session, episode, fill, account, scope_ref, version, binding_ref };
  }
  function record_original_for_tests(scope: string, text: string) {
    const id = randomUUID();
    const now = Date.now();
    db.prepare(`INSERT INTO inbox_events(id,scope_id,source,source_event_id,kind,seq,payload_json,principal_json,
      schema_version,received_at,semantic_status,processing_json,processed_at) SELECT ?,?,'http',?,'user_message',max(seq)+1,?,?,1,?,
      'processed','{"kind":"session"}',? FROM inbox_events WHERE scope_id=?`)
      .run(id, scope, randomUUID(), JSON.stringify({ text }), JSON.stringify(api_principal), now, now, scope);
    return id;
  }
  return { post, seed, record_original_for_tests };
}

test("private entry review compares confirmed plans with attributed episode starts across sessions", async t => {
  const app = await create_core_fixture_for_tests(t);
  await app.start();
  using db = new DatabaseSync(app.db, { timeout: 2000 });
  const { post, seed } = create_entries_for_tests(app, db);
  const close = Date.now() + 60000;
  const text = `等 ${new Date(close).toISOString()} 收盘确认再进场做多`;
  const through = close + 10000;
  async function query(from = 0, end = through) {
    const response = await app.api(`${path}?from_ms=${from}&through_ms=${end}`);
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    const { schema_version, ...review } = entry_review.extend({ schema_version: z.literal(1) }).parse(body);
    return review;
  }
  assert.equal((await app.api(path, { authorized: false })).status, 401);
  for (const params of ["from_ms=1&from_ms=2", "from_ms=2&through_ms=1", "from_ms=-1", "user_id=1"]) {
    assert.equal((await app.api(`${path}?${params}`)).status, 400);
  }
  const early = await seed(text, 0);
  const closure = randomUUID();
  db.prepare(`INSERT INTO context_records(id,kind,session_id,scope_json,source,revision,content_json,schema_version,created_at)
    VALUES (?,'attribution',?,'{}','core',1,'{}',1,?)`).run(closure, early.session, Date.now());
  db.prepare("UPDATE trading_episodes SET status='ended',closure_record_id=?,finished_at=? WHERE id=?")
    .run(closure, Date.now(), early.episode);
  const later = await seed("直接进场", close + 1, "", early);
  const kept = await seed(text, close);
  await seed(text, close - 2, "demo");
  const missing = await seed(text, close - 3, "missing");
  const wrong = await seed(text, close - 4, "other");
  await seed("等收盘确认再进场", close - 5);
  await seed(`${text}；不等收盘了`, close - 6);
  await seed("不等收盘确认，直接做多", close - 7);
  const add = db.prepare(`INSERT INTO inbox_events(id,scope_id,source,source_event_id,kind,seq,payload_json,principal_json,
    schema_version,received_at,semantic_status,processing_json,processed_at) SELECT ?,?,'http',?,'user_message',max(seq)+1,?,?,1,?,
    'processed','{"kind":"session"}',? FROM inbox_events WHERE scope_id=?`);
  const unlinked = randomUUID();
  for (const [id, line, principal] of [[unlinked, "我等15m收盘确认再入场", api_principal],
    [randomUUID(), "是否等收盘确认再进场？", api_principal], [randomUUID(), "等收盘确认再平仓", api_principal],
    [randomUUID(), "等收盘确认再入场", { kind: "user", id: "foreign" }]] as const) {
    add.run(id, early.scope_ref, randomUUID(), JSON.stringify({ text: line }), JSON.stringify(principal), close - 10, close - 10, early.scope_ref);
  }
  const history = () => db.prepare(`SELECT (SELECT count(*) FROM inbox_events) inputs,
    (SELECT count(*) FROM context_records) records, (SELECT count(*) FROM fills) fills,
    (SELECT count(*) FROM order_attempts) attempts`).get();
  const before = history();
  const result = await query();
  assert.deepEqual(history(), before);
  assert.equal(before?.attempts, 0);
  assert.equal(result.cases.find(c => c.episode_ref === missing.episode)?.reason, "missing_entry_fill");
  assert.equal(result.cases.find(c => c.episode_ref === wrong.episode)?.reason, "unverified_entry");
  assert.ok(!JSON.stringify(result).includes(wrong.fill));
  assert.deepEqual(result.counts, { early: 1, fulfilled: 1, conflict: 1, simulated: 1, insufficient: 4 });
  assert.equal(result.evaluated, 2);
  assert.ok(!JSON.stringify(result.cases).includes(later.fill));
  const direct = result.comparisons.find(c => c.episode_ref === later.episode);
  assert.equal(direct?.executions[0]?.refs.fill_ref, later.fill);
  assert.equal(direct.pinned_version_ref, later.version);
  assert.equal(direct.close_at_ms, null);
  assert.ok(!JSON.stringify(direct).includes(early.version));
  const manual = result.comparisons.find(c => c.episode_ref === kept.episode);
  assert.equal(manual?.fill_minus_close_ms, 0);
  assert.equal(manual.decision_at_ms, null);
  assert.equal(manual.decision_minus_close_ms, null);
  assert.ok(manual.unknown.includes("order_decision") && manual.unknown.includes("slippage"));
  assert.equal(manual.executions[0]?.quantity_delta, null);
  assert.ok(!result.comparisons.some(c => c.episode_ref === missing.episode || c.episode_ref === wrong.episode));
  assert.equal(result.cases.find(c => !c.episode_ref)?.commitments[0]?.refs.event_ref, unlinked);
  for (const target of [early, kept]) {
    const item = result.cases.find(c => c.session_ref === target.session && c.episode_ref);
    assert.equal(item?.status, target === early ? "early" : "fulfilled");
    assert.equal(item.fill?.refs.fill_ref, target.fill);
    assert.equal(item.commitments[0]?.refs.version_ref, target.version);
    const jump = await app.api(item.review_url);
    assert.equal(jump.status, 200);
    const timeline = JSON.stringify(await jump.json());
    assert.ok(timeline.includes(target.fill) && timeline.includes(target.version) && !timeline.includes(unlinked));
  }
  assert.equal((await query(close)).evaluated, 1);
  assert.equal((await query(0, close - 1)).counts.fulfilled, 0);
  const active = z.uuid().parse((await post("/v1/messages?scope=general", { text: "我常提前入场吗？" })).event_ref);
  const memory = get_personal_memory(db, active);
  assert.ok(memory?.entry_review);
  const same_window = await query(memory.entry_review.from_ms, memory.entry_review.through_ms);
  assert.deepEqual(memory.entry_review.counts, same_window.counts);
  assert.equal(memory.entry_review.evaluated, same_window.evaluated);
  assert.equal(memory.entry_review.counts.early, 1);
  assert.equal(memory.entry_review.cases.find(c => c.status === "early")?.fill?.refs.fill_ref, early.fill);
  assert.ok(can_read_personal_memory(db, memory));
  const saved = { ...memory, entry_review: entry_review.parse(get_entry_review(db, result, true)) };
  assert.deepEqual(saved.entry_review.counts, result.counts);
  assert.ok(saved.entry_review.more && saved.entry_review.cases.some(c => c.status === "fulfilled"));
  assert.ok(can_read_personal_memory(db, saved));
  db.prepare(`UPDATE accounts SET read_authorization_json='{}' WHERE id=?`).run(early.account);
  assert.equal(can_read_personal_memory(db, saved), false);
  assert.equal((await app.api(direct.review_url)).status, 404);
  assert.ok(!JSON.stringify(await query()).includes(later.fill));
  assert.ok(!JSON.stringify(await query()).includes(early.fill));
});

test("private session entry timing survives interpretation changes and rechecks grants", async t => {
  const app = await create_core_fixture_for_tests(t);
  const tools = { TOOL_RUNTIME_PORT: String(await reserve_port_for_tests()), TOOL_RUNTIME_TOKEN: randomUUID() };
  await app.start(tools);
  using db = new DatabaseSync(app.db, { timeout: 2000 });
  const { post, seed, record_original_for_tests } = create_entries_for_tests(app, db);
  const live = process.env.HRAFN_ENTRY_OLLAMA === "1";
  const deadline = Date.now() + 4000;
  const rule = `等 ${new Date(deadline).toISOString()} 收盘确认再进场做多`;
  const early = await seed(rule, deadline - 1);
  const kept = await seed(rule, deadline);
  const unknown = await seed("等收盘确认再进场", deadline);
  await delay(Math.max(0, deadline - Date.now() + 1));
  if (live) {
    const port = await reserve_port_for_tests();
    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const request = JSON.parse(Buffer.concat(chunks).toString());
      const response = await fetch("http://127.0.0.1:11434/v1/messages", { method: "POST", redirect: "error",
        headers: { "content-type": "application/json" }, body: JSON.stringify({ ...request, stream: false, thinking: { type: "disabled" } }) });
      const body = await response.text();
      if (!response.ok) console.log(response.status, body.slice(0, 300));
      res.writeHead(response.status, { "content-type": "application/json" }).end(body);
    });
    server.listen(port, "127.0.0.1");
    await once(server, "listening");
    t.after(() => { server.close(); server.closeAllConnections(); });
    const agent = app.launch({ ...tools, TEST_MODEL_URL: `http://127.0.0.1:${port}`, TEST_MODEL_KEY: randomUUID(),
      TEST_MODEL: "qwen3:0.6b", TEST_MODEL_MAX: "1024", TEST_MODEL_TIMEOUT: "90000" }, undefined, "agent");
    await wait_for_for_tests(() => agent.stdout.includes("agent_ready"), 10000);
  }
  const note = "/v1/personal/memory";
  const support = record_original_for_tests(early.scope_ref, "复盘甲，这次收盘前入场。");
  const counter = record_original_for_tests(kept.scope_ref, "复盘乙，这次等到收盘才入场。");
  const display = "我长期偏好入场回顾使用 UTC";
  const first = await post(note, { action: "create", kind: "inference", text: "推测提前入场源于追涨",
    source_refs: [support], counterexample_refs: [counter] });
  const preference = await post(note, { action: "create", kind: "preference", text: display,
    source_refs: [record_original_for_tests(kept.scope_ref, display)] });
  const question = "我常提前入场吗？";
  async function ask_for_tests(session: string) {
    const event = z.uuid().parse((await post(`/v1/messages?scope=session:${session}`, { text: question })).event_ref);
    const memory = get_session_personal_memory(db, session, event);
    const timing = memory?.entry_timing;
    assert.ok(memory && timing);
    assert.equal(timing.through_ms, db.prepare("SELECT received_at FROM inbox_events WHERE id=?").get(event)?.received_at);
    assert.equal(is_session_personal_memory_current(db, session, event, memory), true);
    const response = await app.api(`${path}?from_ms=${timing.from_ms}&through_ms=${timing.through_ms}`);
    assert.equal(response.status, 200);
    const full = entry_review.extend({ schema_version: z.literal(1) }).parse(await response.json());
    assert.deepEqual(timing.counts, full.counts);
    assert.deepEqual(timing.cases, full.cases);
    assert.equal(timing.evaluated, 2);
    const rendered = build_entry_frequency_answer(question, memory);
    assert.ok(rendered && rendered.includes("提前 1/2，未提前 1 笔") && rendered.includes("收盘时间不明"));
    assert.equal(build_entry_frequency_answer(`${question}顺便对比我的两套计划。`, memory), undefined);
    for (const ref of [support, counter]) assert.ok(rendered.includes(ref));
    for (const [sample, status] of [[early, "early"], [kept, "fulfilled"], [unknown, "insufficient"]] as const) {
      const item: z.infer<typeof entry_review>["cases"][number] | undefined = timing.cases.find(row => row.episode_ref === sample.episode);
      assert.equal(item?.status, status);
      assert.equal(item.fill?.refs.fill_ref, sample.fill);
      assert.equal(item.commitments[0]?.refs.version_ref, sample.version);
      const jump = await app.api(item.review_url);
      assert.equal(jump.status, 200);
      const body = await jump.text();
      assert.ok(body.includes(sample.fill) && body.includes(sample.version));
    }
    assert.equal(memory.memories.find(m => m.record_ref === preference.record_ref)?.kind, "preference");
    if (live) {
      const calls = db.prepare(`SELECT m.model,m.status,m.request_json,m.response_json FROM inbox_events e
        JOIN checkpoints c ON c.run_id=e.run_id AND c.state_json->>'$.active_input_ref'=e.id
        JOIN model_calls m ON m.input_checkpoint_id=c.id WHERE e.id=? ORDER BY c.sequence`);
      await wait_for_for_tests(() => db.prepare("SELECT semantic_status FROM inbox_events WHERE id=?").get(event)?.semantic_status !== "pending", 25000).catch(error => {
        console.log(db.prepare("SELECT status,error_json,input_tokens,output_tokens,length(request_json) bytes FROM model_calls").all());
        throw error;
      });
      const rows = calls.all(event);
      const id = db.prepare("SELECT source_event_id FROM inbox_events WHERE id=?").get(event)?.source_event_id;
      const result = await app.api(`/v1/results/${id}?scope=session:${session}`);
      const answer = z.object({ state: z.literal("reply"), text: z.string() }).parse(await result.json());
      console.log(JSON.stringify({ event, session, memory, answer, calls: rows.map(({ model, status, response_json }) => ({ model, status, response_json })) }));
      assert.equal(answer.text, rendered);
      assert.match(answer.text, /提前 1\/2，未提前 1 笔/);
      assert.match(answer.text, /收盘时间不明/);
      for (const item of timing.cases) assert.ok(answer.text.includes(item.review_url) && answer.text.includes(item.fill!.refs.fill_ref!));
      for (const m of memory.memories) assert.ok(answer.text.includes(m.text) && answer.text.includes(m.record_ref));
      if (memory.memories.length === 1) assert.doesNotMatch(answer.text, /追涨|试仓/);
      assert.ok(rows.length && rows.every(row => row.status === "succeeded"));
      const request = JSON.parse(String(rows[0]?.request_json));
      assert.deepEqual(JSON.parse(request.messages[0].content).context.personal_memory, memory);
      if (!memory.memories.some(m => m.kind === "inference")) assert.doesNotMatch(JSON.stringify(request), /推测提前入场源于追涨/);
      if (!memory.memories.some(m => m.kind === "judgment")) assert.doesNotMatch(JSON.stringify(request), /提前入场仅是这一次试仓/);
    }
    return { memory, event };
  }
  const session = async () => z.uuid().parse((await post("/v1/sessions", { name: randomUUID() })).session_ref);
  const a = await session();
  const before = await ask_for_tests(a);
  assert.equal(before.memory.memories.find(m => m.record_ref === first.record_ref)?.kind, "inference");
  const revised = await post(note, { action: "replace", record_ref: first.record_ref, expected_revision: 1,
    kind: "judgment", text: "提前入场仅是这一次试仓，动机未确认" });
  assert.equal(is_session_personal_memory_current(db, a, before.event, before.memory), false);
  const b = await session();
  const after = await ask_for_tests(b);
  assert.equal(after.memory.memories.find(m => m.record_ref === revised.record_ref)?.kind, "judgment");
  await post(note, { action: "delete", record_ref: revised.record_ref, expected_revision: 2 });
  assert.equal(is_session_personal_memory_current(db, b, after.event, after.memory), false);
  const withdrawn = await ask_for_tests(b);
  assert.deepEqual(withdrawn.memory.memories.map(m => m.record_ref), [preference.record_ref]);
  for (const ref of [support, counter]) {
    const source = await app.api(`${note}/source?event_ref=${ref}`);
    assert.equal(source.status, 200);
    assert.ok((await source.text()).includes(ref));
  }
  db.prepare("UPDATE accounts SET read_authorization_json='{}' WHERE id=?").run(early.account);
  assert.equal(is_session_personal_memory_current(db, b, withdrawn.event, withdrawn.memory), false);
  assert.equal(get_session_personal_memory(db, b, withdrawn.event)?.entry_timing?.evaluated, 1);
  assert.equal(db.prepare("SELECT count(*) n FROM order_attempts").get()?.n, 0);
});

test("private compound entry review refreshes the exact denominator after revocation", { timeout: 360000 }, async t => {
  const live = process.env.HRAFN_ENTRY_ASTRA === "1";
  const app = await create_core_fixture_for_tests(t);
  const tools = { TOOL_RUNTIME_PORT: String(await reserve_port_for_tests()), TOOL_RUNTIME_TOKEN: randomUUID() };
  const model_port = live ? 3425 : await reserve_port_for_tests();
  const model = live ? "codex/gpt-6.3-astra" : "synthetic-entry-review";
  const model_url = `http://127.0.0.1:${model_port}`;
  // The live replay uses the existing Magpie Messages gateway. Guard both roles against market and delivery traffic.
  const network_guard = `import http from 'node:http'; import https from 'node:https';
    import { syncBuiltinESMExports } from 'node:module';
    const reject = () => { throw new Error('Network disabled in isolated entry review'); };
    http.get = http.request = https.get = https.request = reject;
    syncBuiltinESMExports();
    globalThis.WebSocket = class { constructor() { reject(); } };
    const fetch_local = globalThis.fetch;
    globalThis.fetch = (resource, options) => {
      const url = new URL(resource instanceof Request ? resource.url : resource);
      if (url.href !== '${model_url}/v1/messages' && url.origin !== 'http://127.0.0.1:${tools.TOOL_RUNTIME_PORT}') reject();
      return fetch_local(resource, { ...options, redirect: 'error' });
    };`;
  const isolation = live ? { NODE_OPTIONS: `--import=data:text/javascript;base64,${Buffer.from(network_guard).toString("base64")}` } : {};
  const entry = live ? "src/bootstrap/role-process.ts" : undefined;
  const core = app.launch({ ...tools, ...isolation }, entry);
  await wait_for_for_tests(() => core.stdout.includes('"kind":"core_ready"'), 30000);
  using db = new DatabaseSync(app.db, { timeout: 2000 });
  const { post, seed, record_original_for_tests } = create_entries_for_tests(app, db);
  const deadline = Date.now() + 4000;
  const rule = `等 ${new Date(deadline).toISOString()} 收盘确认再进场做多`;
  const early = await seed(rule, deadline - 1);
  const kept = await seed(rule, deadline);
  await delay(Math.max(0, deadline - Date.now() + 1));
  const support_text = "银杉样本。这次收盘前入场，当时只做了小额试仓，原因未确定。";
  const counter_text = "山杏样本。我等到收盘确认才入场。";
  const support = record_original_for_tests(early.scope_ref, support_text);
  const counterexample = record_original_for_tests(kept.scope_ref, counter_text);
  const inference = "推测银杉样本提前开仓是追涨。";
  const judgment = "银杉样本只是一笔小额试仓，提前的原因未确认。";
  const correction = `请更正银杉样本那条提前开仓的记忆。${judgment}这是当次判断。`;
  const original = z.object({ record_ref: z.uuid(), revision: z.literal(1) }).parse(await post("/v1/personal/memory", {
    action: "create", kind: "inference", text: inference, source_refs: [support], counterexample_refs: [counterexample],
  }));
  if (!live) {
    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const request = JSON.parse(Buffer.concat(chunks).toString());
      const input = JSON.parse(request.messages[0].content);
      const content = input.text === correction ? { type: "tool_use", name: "record_general_input_processing", id: randomUUID(), input: {
        basis: "Explicit correction of the sampled inference", outcome: { kind: "personal_memory_edit", quote: correction,
          edit: { action: "replace", record_ref: original.record_ref, expected_revision: 1, kind: "judgment", text: judgment },
          reply: { content: "已更正为当次判断。" } },
      } } : request.messages.length === 1 ? { type: "tool_use", name: "build_session_context", id: randomUUID(), input: {} }
        : { type: "text", text: "已分别复盘统计和反例。" };
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ model, role: "assistant", type: "message", id: randomUUID(),
        stop_reason: content.type === "tool_use" ? "tool_use" : "end_turn", usage: { input_tokens: 30, output_tokens: 10 }, content: [content] }));
    });
    server.listen(model_port, "127.0.0.1");
    await once(server, "listening");
    t.after(() => { server.close(); server.closeAllConnections(); });
  }
  const agent = app.launch({ ...tools, ...isolation, TEST_MODEL: model, TEST_MODEL_URL: model_url,
    TEST_MODEL_KEY: live ? "model" : randomUUID(), TEST_MODEL_MAX: "4096", TEST_MODEL_TIMEOUT: "120000" }, entry, "agent");
  await wait_for_for_tests(() => agent.stdout.includes("agent_ready"), 30000);
  const question = "只做历史复盘。过去 48 小时，我有几次没等收盘就开仓？请刷新会话上下文，给出提前/可判定的比例，并举一条没有抢跑的反例及其回查引用。另请按现有记忆核对银杉样本提前开仓的动机，并引用可读原话。";
  const snapshot = z.object({ personal_memory }).transform(x => x.personal_memory);
  const requests = db.prepare(`SELECT m.request_json, m.model, m.status FROM checkpoints c
    JOIN model_calls m ON m.input_checkpoint_id=c.id WHERE c.state_json->>'$.active_input_ref'=? ORDER BY c.sequence`);
  async function finish_for_tests(event: string) {
    await wait_for_for_tests(() => db.prepare("SELECT semantic_status FROM inbox_events WHERE id=?").get(event)?.semantic_status !== "pending",
      live ? 160000 : 20000);
  }
  async function ask_for_tests(expected_early: number, evaluated: number, revision: number) {
    const session = z.uuid().parse((await post("/v1/sessions", { name: "Synthetic compound entry review" })).session_ref);
    const event = z.uuid().parse((await post(`/v1/messages?scope=session:${session}`, { text: question })).event_ref);
    const input = db.prepare("SELECT source_event_id, received_at FROM inbox_events WHERE id=?").get(event)!;
    const through_ms = Number(input.received_at);
    await finish_for_tests(event);
    const rows = requests.all(event);
    assert.ok(rows.length >= 2 && rows.every(row => row.status === "succeeded" && row.model === model));
    const first = JSON.parse(String(rows[0]?.request_json));
    const memory = snapshot.parse(JSON.parse(first.messages[0].content).context);
    const timing = memory.entry_timing;
    assert.ok(timing);
    assert.partialDeepStrictEqual(timing, { from_ms: through_ms - 48 * 3600000, through_ms, evaluated,
      counts: { early: expected_early, fulfilled: 1 } });
    assert.equal(timing.cases.find(row => row.status === "fulfilled")?.fill?.refs.fill_ref, kept.fill);
    const [note] = memory.memories;
    assert.partialDeepStrictEqual(note, { revision, kind: revision === 1 ? "inference" : "judgment",
      sources: [{ event_ref: support, text: support_text }], counterexamples: [{ event_ref: counterexample, text: counter_text }] });
    if (revision === 2) {
      assert.ok(note?.correction && correction.includes(note.correction.text));
      assert.ok(rows.every(row => !String(row.request_json).includes(inference)));
    }
    const refresh = db.prepare(`SELECT status, args_json, result_json FROM tool_calls
      WHERE input_id=? AND tool_name='build_session_context' AND status='succeeded' ORDER BY rowid LIMIT 1`).get(event);
    assert.ok(refresh);
    assert.deepEqual(JSON.parse(String(refresh.args_json)), {});
    const receipt = JSON.parse(String(refresh.result_json));
    assert.deepEqual(snapshot.parse(JSON.parse(receipt.context_json)), memory);
    const continuation = JSON.parse(String(rows[1]?.request_json));
    const result_block = z.array(z.object({ type: z.literal("tool_result"), content: z.string() }))
      .parse(continuation.messages.at(-1).content)[0];
    assert.deepEqual(JSON.parse(result_block!.content), receipt);
    if (!expected_early) {
      assert.ok(!String(refresh.result_json).includes(early.fill));
      assert.ok(rows.every(row => !String(row.request_json).includes(early.fill)));
    }
    const result = await app.api(`/v1/results/${input.source_event_id}?scope=session:${session}`);
    const answer = z.object({ state: z.literal("reply"), text: z.string() }).parse(await result.json());
    if (live) {
      t.diagnostic(JSON.stringify({ model, event, calls: rows.length, through_ms, counts: timing.counts,
        revision, correction_ref: note?.correction?.event_ref, answer: answer.text }));
      assert.match(answer.text, new RegExp(`${expected_early}\\s*[/／]\\s*${evaluated}`));
      assert.ok(answer.text.includes(kept.fill) || answer.text.includes(kept.episode));
      assert.match(answer.text, /试仓/);
    } else assert.equal(answer.text, "已分别复盘统计和反例。");
  }
  await ask_for_tests(1, 2, 1);
  const corrected = z.uuid().parse((await post("/v1/messages?scope=general", { text: correction })).event_ref);
  await finish_for_tests(corrected);
  const edit = db.prepare(`SELECT args_json, status FROM tool_calls WHERE input_id=?
    AND tool_name='record_general_input_processing' ORDER BY rowid DESC LIMIT 1`).get(corrected);
  assert.equal(edit?.status, "succeeded");
  assert.partialDeepStrictEqual(JSON.parse(String(edit?.args_json)), { outcome: { kind: "personal_memory_edit",
    edit: { action: "replace", record_ref: original.record_ref, expected_revision: 1, kind: "judgment" } } });
  db.prepare("UPDATE accounts SET read_authorization_json='{}' WHERE id=?").run(early.account);
  await ask_for_tests(0, 1, 2);
  assert.equal(db.prepare("SELECT count(*) n FROM order_attempts").get()?.n, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM fills").get()?.n, 2);
  assert.equal(db.prepare("SELECT count(*) n FROM outbox_messages WHERE target_snapshot_json->>'$.channel' IS NOT 'http'").get()?.n, 0);
});

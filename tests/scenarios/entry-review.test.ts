import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { z } from "zod";
import { api_principal } from "../../src/adapters/http/protocol.js";
import { get_adverse_limit_delta } from "../../src/context/decision-review.js";
import { get_entry_review, get_entry_window } from "../../src/context/entry-review.js";
import { can_read_personal_memory, get_personal_memory } from "../../src/context/personal-memory.js";
import { entry_review } from "../../src/contracts/entry-review.js";
import { create_core_fixture_for_tests } from "./core-fixture.js";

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
  assert.deepEqual(get_entry_window("我常提前入场吗？", end), { from_ms: Date.UTC(2024, 1, 29, 12), through_ms: end });
  assert.equal(get_entry_window("过去两周我经常开仓太早吗？", end)?.from_ms, end - 14 * 86400000);
  assert.equal(get_entry_window("今天收盘价多少", end), undefined);
  assert.equal(get_entry_window("等收盘确认再进场", end), undefined);
  assert.equal(get_entry_window("这次要不要提前入场？", end), undefined);
  assert.equal(get_entry_window("我经常提前离场吗？", end), undefined);
});

test("private entry review compares confirmed plans with attributed episode starts across sessions", async t => {
  const app = await create_core_fixture_for_tests(t);
  await app.start();
  using db = new DatabaseSync(app.db, { timeout: 2000 });
  async function post(url: string, body: object) {
    const result = await app.api(url, { method: "POST", id: randomUUID(), body });
    const data = await result.json();
    assert.equal(result.status, url === "/v1/messages?scope=general" ? 201 : 200, JSON.stringify(data));
    return z.looseObject({}).parse(data);
  }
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

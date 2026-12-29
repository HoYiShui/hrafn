import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { z } from "zod";
import { start_session_runtime } from "../../src/bootstrap/session-runtime.js";
import { memory_operations } from "../../src/context/discussion.js";
import { watch_invalidation } from "../../src/contracts/watch.js";
import { registration_operations } from "../../src/watch/lifecycle.js";
import { create_core_fixture_for_tests, wait_for_for_tests } from "./core-fixture.js";

const root = "/v1/sessions";
const unknown = { kind: "unknown", reason: "未提供" };
const claim = { claim: "整数位可能有现货承接", sources: [{ kind: "current_input" }], event_time: unknown,
  published_time: unknown, acquired_time: unknown, market: { kind: "market", venue: "Binance", instrument: "BTC",
    basis: "last", description: "现货" }, verification: { kind: "unverified", limitations: "缺少历史盘口" },
  assessments: [], dependents: [] };

test("the standalone core samples an opt-in 08 book, fences the venue and never treats replay as live", async t => {
  const f = await setup_for_tests(t);
  f.core.child.kill("SIGTERM");
  await f.core.finished;
  const { createServer } = await import("node:http");
  const { WebSocketServer } = await import("ws");
  const { MarketFeed } = await import("../../src/adapters/exchanges/feed.js");
  const server = createServer((request, response) => {
    request.resume();
    response.end(JSON.stringify({ coin: "BTC", time: Date.now() - 100,
      levels: [[{ px: "59917.2999999999999999999", sz: "1" }], [{ px: "59919", sz: "2" }]] }));
  });
  const sockets = new WebSocketServer({ server });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  t.after(() => { for (const peer of sockets.clients) peer.terminate(); sockets.close(); server.close(); });
  const feed = new MarketFeed("hyperliquid", { kind: "replay", port: address.port });
  await using runtime = await start_session_runtime(f.database, { market: { feed, network: "replay" }, accounts: [] });
  const { session_command } = await import("../../src/contracts/session.js");
  const trigger = { kind: "btc_bid_below", exchange: "hyperliquid", network: "replay", price: "59917.3" };
  for (const exchange of ["backpack", "hyperliquid"]) {
    const command = session_command.parse(register({ ...f.draft, trigger: { ...trigger, exchange } }));
    await runtime.record({ origin: { channel: "http" }, request_id: randomUUID(), now: Date.now(),
      operation: { kind: "command", session_ref: f.session_ref, command } });
  }
  const stop = new AbortController();
  const work = Promise.all([runtime.run_watches(stop.signal), runtime.sample_books(stop.signal)]);
  try {
    await wait_for_for_tests(() => f.db.prepare("SELECT 1 FROM inbox_events WHERE kind='watch'").get() !== undefined);
  } finally { stop.abort(); await work; }
  assert.equal(f.db.prepare("SELECT count(*) n FROM watches WHERE status='interrupted'").get()?.n, 1);
  const trace = await runtime.history(f.session_ref);
  assert.equal(trace?.follow_up.length, 1);
  assert.match(String(trace?.follow_up[0]?.text), /回放.*59917\.2999999999999999999/u);
});

test("late registration and expired compaction owners cannot restore cancelled work or write twice", async t => {
  const f = await create_core_fixture_for_tests(t);
  await using runtime = await start_session_runtime(f.db);
  const core = await runtime.record({ origin: { channel: "http" }, operation: { kind: "create", args: { name: "test" } },
    request_id: randomUUID(), now: Date.now() });
  assert.equal(core.kind, "receipt");
  const session_ref = z.uuid().parse(JSON.parse(core.json).result.session_ref);
  const command = async (body: unknown) => {
    const { session_command } = await import("../../src/contracts/session.js");
    const receipt = await runtime.record({ origin: { channel: "http" }, operation: { kind: "command", session_ref,
      command: session_command.parse(body) }, request_id: randomUUID(), now: Date.now() });
    assert.equal(receipt.kind, "receipt");
    return z.looseObject({}).parse(JSON.parse(receipt.json).result);
  };
  const confirmed = await command((await command(system)).approve);
  await command(register({ kind: "observation", system_version_ref: confirmed.version_ref,
    scope: { kind: "session", session_ref }, purpose: "复核",
    trigger: { kind: "mark_replay", signal: "btc_hour_reclaim_previous_utc_day_low" } }));
  using db = new DatabaseSync(f.db);
  const [pending] = registration_operations.list_pending_watches.run(db, undefined);
  assert.ok(pending);
  await command({ kind: "cancel_watch", args: { kind: "observation", watch_ref: pending.watch_ref, expected_revision: 1, reason: "取消" } });
  assert.equal(registration_operations.record_registration.run(db, { ...pending, now: Date.now() }), false);
  await command({ kind: "discuss", text: "等收盘" });
  const old = memory_operations.claim_memory_work.run(db, randomUUID());
  assert.ok(old);
  db.prepare("UPDATE jobs SET lease_expires_at=created_at+1 WHERE id=?").run(old.work_ref);
  await wait_for_for_tests(() => memory_operations.has_memory_work.run(db, Date.now()));
  const next = memory_operations.claim_memory_work.run(db, randomUUID());
  assert.ok(next);
  assert.equal(memory_operations.commit_memory.run(db, old), false);
  assert.equal(memory_operations.commit_memory.run(db, { ...next, owner: old.owner }), false);
  assert.equal(memory_operations.commit_memory.run(db, next), true);
  assert.equal(memory_operations.commit_memory.run(db, next), false);
  assert.equal(db.prepare("SELECT count(*) n FROM context_records WHERE kind='memory'").get()?.n, 1);
});

test("Memory stops at max_attempts and claims later work past expired leases", async t => {
  const { core, database, session_ref } = await setup_for_tests(t);
  core.child.kill("SIGTERM");
  await core.finished;
  using db = new DatabaseSync(database);
  const { session_operations } = await import("../../src/tool_runtime/session.js");
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const discuss = (text: string) => {
    const receipt = session_operations.record_session_command.run(db, { origin: { channel: "http" }, now: Date.now(),
      request_id: randomUUID(), operation: { kind: "command", session_ref, command: { kind: "discuss", text } } });
    assert.equal(receipt.kind, "receipt");
    return z.uuid().parse(JSON.parse(receipt.json).result.work_ref);
  };
  const first = discuss("反复中断");
  const claim = () => memory_operations.claim_memory_work.run(db, randomUUID());
  const ready = () => memory_operations.has_memory_work.run(db, Date.now());
  const job = db.prepare("SELECT * FROM jobs WHERE id=?");
  assert.equal(job.get(first)?.max_attempts, 3);
  for (let attempt = 1; attempt <= 3; attempt++) {
    const owner = claim();
    assert.equal(owner?.work_ref, first);
    assert.equal(job.get(first)?.attempts, attempt);
    t.mock.timers.setTime(z.int().parse(job.get(first)?.lease_expires_at) - 1);
    assert.equal(claim(), null);
    assert.equal(job.get(first)?.status, "running");
    t.mock.timers.tick(1);
    assert.equal(ready(), true);
    assert.equal(memory_operations.commit_memory.run(db, owner), false);
  }
  for (let i = 0; i < 32; i++) {
    db.prepare("UPDATE jobs SET attempts=max_attempts WHERE id=?").run(discuss(`耗尽 ${i}`));
  }
  const later = discuss("保留后续观点");
  const next = claim();
  assert.ok(next);
  assert.equal(next.work_ref, later);
  const exhausted = job.get(first);
  assert.equal(exhausted?.status, "dead_letter");
  assert.equal(exhausted.attempts, 3);
  assert.equal(exhausted.claim_generation, 3);
  assert.equal(exhausted.lease_owner, null);
  assert.equal(exhausted.lease_expires_at, null);
  assert.equal(JSON.parse(String(exhausted.error_json)).kind, "attempts_exhausted");
  assert.equal(memory_operations.commit_memory.run(db, next), true);
  const dead = db.prepare("SELECT count(*) n FROM jobs WHERE status='dead_letter'");
  assert.equal(dead.get()?.n, 32);
  assert.equal(ready(), true);
  assert.equal(claim(), null);
  assert.equal(dead.get()?.n, 33);
  assert.equal(ready(), false);
  assert.deepEqual(db.prepare("SELECT json_extract(content_json,'$.content') content FROM context_records WHERE kind='memory'")
    .all().map(row => row.content), ["保留后续观点"]);
});

test("discussion remembers both branches through a fixed background product without clearing older text", async t => {
  const { post, db, session_ref, api } = await setup_for_tests(t);
  const response = await api(`/v1/messages?scope=session:${session_ref}`, { method: "POST", id: "pending", body: { text: "先改一下" } });
  assert.ok(response.ok);
  const discussion = { kind: "discuss", text: "减少重复提醒", branches: ["走强看区间", "破前低再议 EMA"] };
  const result = await post(discussion, "discussion");
  assert.deepEqual(await post(discussion, "discussion"), result);
  const work = z.uuid().parse(result.work_ref);
  await wait_for_for_tests(() => db.prepare("SELECT status FROM jobs WHERE id=?").get(work)?.status === "succeeded");
  const memory = db.prepare("SELECT content_json FROM context_records WHERE kind='memory'").all();
  assert.equal(memory.length, 1);
  for (const branch of discussion.branches) assert.ok(String(memory[0]?.content_json).includes(branch));
  const display = await post({ kind: "arrangement", arrangement: { judgment: "再议", capital: "本次", risk: "未知" } });
  assert.equal((await post(z.looseObject({}).parse(display.approve))).reason, "pending_text");
  assert.equal(db.prepare("SELECT count(*) n FROM tool_calls WHERE tool_name='submit_background_result' AND input_id IS NULL").get()?.n, 1);
});

test("CAS appends corrections, retains counterevidence and notifies only an actual dependent", async t => {
  const { post, db, draft, watch, api } = await setup_for_tests(t);
  const today = "/v1/personal/today";
  const settings = { enabled: true, updates: true, system: false, morning: "08:30", evening: "20:30",
    weekly_day: 7, quiet_start: "00:00", quiet_end: "00:00", utc_offset: 0 };
  const check = (revision: number) => post({ action: "configure", settings, revision }, randomUUID(), 200, today);
  await check(0);
  const record = (args: object, id = randomUUID()) => post({ kind: "record_evidence", args }, id);
  const initial = await record({ kind: "evidence", content: claim });
  const source = { record_ref: z.uuid().parse(initial.record_ref), revision: 1 };
  const unrelated = z.uuid().parse((await post(register(draft))).watch_ref);
  const related = z.uuid().parse((await post(register({ ...draft, basis: [source] }))).watch_ref);
  await wait_for_for_tests(() => watch(related)?.status === "active");
  const correction = { kind: "correction", content: { ...claim, claim: "原信息不确定" }, reason: "更正来源",
    correction: { kind: "replace", record_ref: source.record_ref, expected_revision: 1 } };
  const fake = { ...claim, dependents: [{ kind: "watch", watch_ref: unrelated }] };
  assert.equal((await record({ ...correction, content: fake })).state, "refused");
  const key = randomUUID();
  const revised = await record(correction, key);
  assert.equal(revised.revision, 2);
  assert.deepEqual(await record(correction, key), revised);
  assert.equal((await record(correction)).state, "refused");
  const counter = await record({ ...correction, content: { ...claim, claim: "独立材料与原说法冲突" },
    correction: { kind: "counterevidence", against: source } });
  assert.equal(counter.revision, 1);
  assert.equal(db.prepare("SELECT count(*) n FROM context_records WHERE supersedes_id=?").get(source.record_ref)?.n, 1);
  assert.equal(db.prepare("SELECT target_record_id FROM context_links WHERE relation='contradicts'").get()?.target_record_id, source.record_ref);
  const alerts = db.prepare("SELECT payload_json FROM inbox_events WHERE kind='watch'").all();
  assert.equal(alerts.length, 2);
  for (const event of alerts) assert.deepEqual(JSON.parse(String(event.payload_json)).dependents, [related]);
  const briefing = await check(1);
  const changes = z.array(z.object({ kind: z.string(), important: z.boolean().optional(), summary: z.string() }))
    .parse(briefing.notices).filter(n => n.kind === "update");
  assert.equal(changes.length, 2);
  assert.ok(changes.every(n => n.important && n.summary.includes("证据变化")));
  const notices = z.array(z.object({ source_index: z.number(), summary: z.string() })).parse(briefing.notices);
  const items = z.array(z.object({ message_ref: z.string().optional() })).parse(briefing.items);
  for (const [result, label] of [[revised, "证据已更正"], [counter, "新增独立反证"]] as const) {
    const [target] = z.array(z.object({ notification: z.object({ message_ref: z.uuid() }) })).parse(result.affected_sessions);
    const notice = notices.find(n => items[n.source_index]?.message_ref === target!.notification.message_ref);
    assert.ok(notice?.summary.includes(label), label);
  }
  assert.doesNotMatch(JSON.stringify(briefing), /原信息不确定|独立材料与原说法冲突/);
  assert.equal((await post({ kind: "cancel_watch", args: { kind: "observation", watch_ref: related,
    expected_revision: 2, reason: "停止" } })).state, "cancelled");
  const revoked = await api(today);
  assert.equal(revoked.status, 200);
  assert.doesNotMatch(await revoked.text(), /证据变化|source_index/);
  assert.deepEqual((await record({ ...correction, correction: { kind: "replace", record_ref: revised.record_ref,
    expected_revision: 2 } })).affected_sessions, []);
});
const system = { kind: "system_version", content: { trading_logic: "BTC 趋势，SOL 表达",
  entry_exit_conditions: "下探收回后讨论止盈，留意前低和日线", position_management: "分批讨论" } };

async function setup_for_tests(t: TestContext) {
  const f = await create_core_fixture_for_tests(t);
  const core = await f.start();
  const post = async (body: object, id: string = randomUUID(), status = 200, path = url) => {
    const response = await f.api(path, { method: "POST", body, id });
    const data = z.looseObject({}).parse(await response.json());
    assert.equal(response.status, status, JSON.stringify(data));
    return data;
  };
  const created = await f.api(root, { method: "POST", body: { name: "趋势" }, id: randomUUID() });
  const { session_ref } = z.object({ session_ref: z.uuid() }).parse(await created.json());
  const url = `${root}/${session_ref}`;
  const display = await post(system);
  const confirmed = await post(z.looseObject({}).parse(display.approve));
  const system_version_ref = z.uuid().parse(confirmed.version_ref);
  const draft = { kind: "observation", system_version_ref, scope: { kind: "session", session_ref },
    purpose: "讨论止盈", trigger: { kind: "mark_replay", signal: "btc_hour_reclaim_previous_utc_day_low" } };
  const db = new DatabaseSync(f.db, { readOnly: true });
  t.after(() => db.close());
  const watch = (id: string) => db.prepare("SELECT * FROM watches WHERE id=?").get(id);
  return { ...f, core, post, session_ref, url, draft, database: f.db, db, watch };
}

for (const mixed of [true, false]) {
  const scenario = mixed ? "two approved timers, a review and a recurring review" : "only a completed one-shot review";
  test(`running core retires obsolete follow-ups with ${scenario}`, async t => {
    const { database, db, core, start, post, draft, watch, session_ref, api } = await setup_for_tests(t);
    const proposals = mixed ? [await defer_for_tests(post), await defer_for_tests(post)] : [];
    const due_at_ms = Date.now() + 1200;
    const refs = new Set<string>();
    for (const [index, proposal_ref] of proposals.entries()) {
      const time_zone = index === 0 ? "Asia/Shanghai" : "America/New_York";
      const view = await post({ kind: "discussion_timer", proposal_ref, due_at_ms, time_zone, purpose: "复议原安排" });
      const approved = await post(z.looseObject({}).parse(view.approve));
      assert.equal(approved.state, "scheduled");
      refs.add(z.uuid().parse(approved.watch_ref));
    }
    const review = async (trigger: object) => z.uuid().parse((await post(register({ ...draft, condition: "前低", trigger }))).watch_ref);
    const once = await review({ kind: "review", due_at_ms });
    refs.add(once);
    const recurring = mixed && await review({ kind: "review", due_at_ms, interval_ms: 60_000 });
    if (recurring) refs.add(recurring);
    const events = db.prepare(`SELECT e.id,m.id message_ref,json_extract(e.payload_json,'$.watch_ref') ref,
      e.semantic_status,json_extract(e.processing_json,'$.kind') outcome,m.status delivery FROM inbox_events e
      JOIN outbox_messages m ON m.dedupe_key='follow:'||e.id WHERE e.source='core:follow' ORDER BY e.seq`);
    const drivers = db.prepare("SELECT count(*) n FROM jobs WHERE kind='session_driver' AND status IN ('queued','running')");
    await wait_for_for_tests(() => events.all().length === refs.size);
    const initial = events.all();
    assert.deepEqual(new Set(initial.map(row => row.ref)), refs);
    assert.ok(initial.every(row => row.semantic_status === "pending" && row.delivery === "sent"));
    const read_today = async () => {
      const response = await api("/v1/personal/today");
      assert.equal(response.status, 200);
      return z.object({ items: z.array(z.object({ message_ref: z.uuid().optional() })) }).parse(await response.json())
        .items.flatMap(item => item.message_ref ?? []);
    };
    assert.deepEqual(new Set(await read_today()), new Set(initial.map(row => row.message_ref)));
    assert.equal(drivers.get()?.n, 1);
    assert.equal(watch(once)?.status, "completed");
    if (recurring) assert.equal(watch(recurring)?.status, "active");
    using writer = new DatabaseSync(database, { timeout: 2000 });
    assert.equal(writer.prepare("UPDATE trading_sessions SET default_version_id=NULL WHERE id=?").run(session_ref).changes, 1);
    await wait_for_for_tests(() => drivers.get()?.n === 0);
    if (recurring) assert.equal(watch(recurring)?.status, "cancelled");
    assert.equal(watch(once)?.status, "completed");
    const expected = initial.map(row => ({ ...row, semantic_status: "processed", outcome: "inapplicable" }));
    assert.deepEqual(events.all().map(row => ({ ...row })), expected);
    const old = await post({ kind: "discuss", text: "已失效", follow_up_ref: initial.find(row => row.ref === once)?.id });
    assert.equal(old.reason, "invalid_follow_up");
    assert.deepEqual(await read_today(), []);
    core.child.kill("SIGKILL");
    await core.finished;
    await start();
    assert.deepEqual(events.all().map(row => ({ ...row })), expected);
    assert.equal(drivers.get()?.n, 0);
    assert.equal(db.prepare("SELECT count(*) n FROM model_calls").get()?.n, 0);
    assert.equal(db.prepare("SELECT count(*) n FROM order_attempts").get()?.n, 0);
  });
}

test("core checks Session, revision and persisted facts before invalidating a Watch", async t => {
  const { database, db, post, draft, session_ref, core, watch } = await setup_for_tests(t);
  const review = { ...draft, condition: "复查", trigger: { kind: "review", due_at_ms: Date.now() + 700, interval_ms: 60_000 } };
  const watch_ref = z.uuid().parse((await post(register(review))).watch_ref);
  await wait_for_for_tests(() => watch(watch_ref)?.trigger_generation === 1);
  const args = { watch_ref, session_ref, expected_revision: 3, reason: "version_obsolete" };
  await post({ kind: "invalidate_watch_if_inapplicable", args }, randomUUID(), 400);
  core.child.kill("SIGTERM");
  await core.finished;
  await using runtime = await start_session_runtime(database);
  assert.equal(watch_invalidation.safeParse({ ...args, input_ref: randomUUID() }).success, false);
  assert.equal(watch_invalidation.safeParse({ ...args, expected_revision: 0 }).success, false);
  const invalidate = (changes: object = {}) => runtime.invalidate_watch_if_inapplicable(watch_invalidation.parse({ ...args, ...changes }));
  const before = db.prepare("SELECT count(*) n FROM inbox_events").get()?.n;
  const current = { kind: "accepted", value: { watch_ref, revision: 3, disposition: "still_applicable" } };
  assert.deepEqual(await invalidate(), current);
  assert.deepEqual(await invalidate({ reason: "scope_exited" }), current);
  using writer = new DatabaseSync(database);
  writer.prepare("UPDATE trading_sessions SET default_version_id=NULL WHERE id=?").run(session_ref);
  assert.deepEqual(await invalidate({ session_ref: randomUUID() }), { kind: "rejected", reason: "wrong_session" });
  assert.deepEqual(await invalidate({ watch_ref: randomUUID() }), { kind: "rejected", reason: "invalid_reference" });
  const conflict = { kind: "conflict", reason: "revision_mismatch" };
  assert.deepEqual(await invalidate({ expected_revision: 2 }), conflict);
  assert.deepEqual(await invalidate({ reason: "scope_exited" }), { kind: "rejected", reason: "item_not_applicable" });
  assert.equal(watch(watch_ref)?.status, "active");
  assert.equal(db.prepare("SELECT semantic_status FROM inbox_events WHERE kind='watch'").get()?.semantic_status, "pending");
  assert.deepEqual(await invalidate(), { kind: "accepted", value: { watch_ref, revision: 4, disposition: "invalidated" } });
  assert.deepEqual(await invalidate(), conflict);
  assert.equal(watch(watch_ref)?.status, "cancelled");
  assert.equal(watch(watch_ref)?.next_due_at, null);
  assert.equal(watch(watch_ref)?.revision, 4);
  assert.equal(JSON.parse(String(watch(watch_ref)?.registration_json)).reason, "version_obsolete");
  assert.equal(db.prepare("SELECT semantic_status FROM inbox_events WHERE kind='watch'").get()?.semantic_status, "processed");
  assert.equal(db.prepare("SELECT count(*) n FROM jobs WHERE kind='session_driver' AND status='queued'").get()?.n, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM inbox_events").get()?.n, before);
  assert.equal(db.prepare("SELECT count(*) n FROM tool_calls").get()?.n, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM model_calls").get()?.n, 0);
});

test("episode follow-ups keep the shared driver until the pinned scope ends", async t => {
  const { database, db, post, draft, session_ref, watch } = await setup_for_tests(t);
  using writer = new DatabaseSync(database, { timeout: 2000 });
  const episode = randomUUID();
  const record = writer.prepare(`INSERT INTO context_records
    (id,kind,session_id,scope_json,source,revision,content_json,schema_version,created_at) VALUES (?,?,?,'{}','synthetic',1,'{}',1,?)`);
  record.run("opened", "attribution", session_ref, Date.now());
  writer.prepare(`INSERT INTO trading_episodes (id,session_id,system_id,pinned_version_id,status,attribution_record_id,started_at)
    SELECT ?,id,system_id,default_version_id,'ongoing','opened',? FROM trading_sessions WHERE id=?`).run(episode, Date.now(), session_ref);
  const review = { ...draft, condition: "前低", trigger: { kind: "review", due_at_ms: Date.now() + 900, interval_ms: 60_000 } };
  const session_watch = z.uuid().parse((await post(register(review))).watch_ref);
  const pinned = z.uuid().parse((await post(register({ ...review, scope: { kind: "episodes", episode_refs: [episode] } }))).watch_ref);
  const pending = db.prepare(`SELECT json_extract(payload_json,'$.watch_ref') ref FROM inbox_events
    WHERE source='core:follow' AND semantic_status='pending'`);
  const drivers = db.prepare("SELECT count(*) n FROM jobs WHERE kind='session_driver' AND status='queued'");
  await wait_for_for_tests(() => pending.all().length === 2);
  writer.prepare("UPDATE trading_sessions SET default_version_id=NULL WHERE id=?").run(session_ref);
  await wait_for_for_tests(() => watch(session_watch)?.status === "cancelled");
  assert.equal(watch(pinned)?.status, "active");
  assert.deepEqual(pending.all().map(row => row.ref), [pinned]);
  assert.equal(drivers.get()?.n, 1);
  record.run("ended", "receipt", session_ref, Date.now());
  writer.prepare("UPDATE trading_episodes SET status='ended',closure_record_id='ended',finished_at=? WHERE id=?").run(Date.now(), episode);
  await wait_for_for_tests(() => watch(pinned)?.status === "cancelled");
  assert.equal(JSON.parse(String(watch(pinned)?.registration_json)).reason, "scope_exited");
  assert.equal(pending.all().length, 0);
  assert.equal(drivers.get()?.n, 0);
});

test("core recovers an overdue timer and a review once without opening an order", async t => {
  const f = await setup_for_tests(t);
  const { db, post, draft, watch } = f;
  const proposal_ref = await defer_for_tests(post);
  const due_at_ms = Date.now() + 1200;
  const time_zone = "Asia/Shanghai";
  const display = await post({ kind: "discussion_timer", proposal_ref, time_zone, due_at_ms, purpose: "复议原安排" });
  const timer = await post(z.looseObject({}).parse(display.approve));
  const utc = new Date(due_at_ms).toISOString();
  const local = new Date(due_at_ms).toLocaleString("zh-CN", { timeZone: time_zone, hourCycle: "h23" });
  for (const text of [display.text, timer.text]) {
    assert.ok(String(text).includes(utc));
    assert.ok(String(text).includes(`${time_zone} 当地时间 ${local}`));
  }
  const review = { ...draft, condition: "前低", trigger: { kind: "review", due_at_ms } };
  const cancelled = z.uuid().parse((await post(register(review))).watch_ref);
  const retained = z.uuid().parse((await post(register(review))).watch_ref);
  await wait_for_for_tests(() => watch(cancelled)?.status === "active");
  assert.equal((await post({ kind: "cancel_watch", args: { kind: "observation", watch_ref: cancelled,
    expected_revision: 2, reason: "条件变化" } })).state, "cancelled");
  f.core.child.kill("SIGKILL");
  await f.core.finished;
  await wait_for_for_tests(() => Date.now() > due_at_ms);
  const resumed = await f.start();
  const events = db.prepare(`SELECT json_extract(e.payload_json,'$.watch_ref') id, m.status,
    json_extract(m.content_json,'$.text') text FROM inbox_events e JOIN outbox_messages m ON m.dedupe_key='follow:'||e.id
    WHERE e.kind='watch' AND e.principal_json IS NULL`);
  await wait_for_for_tests(() => events.all().length === 2);
  assert.equal(db.prepare("SELECT count(*) n FROM jobs WHERE kind='session_driver' AND status='queued'").get()?.n, 1);
  resumed.child.kill("SIGKILL");
  await resumed.finished;
  await f.start();
  const trace = z.object({ follow_up: z.array(z.unknown()) }).parse(await (await f.api(f.url)).json());
  assert.equal(trace.follow_up.length, 2);
  assert.deepEqual(new Set(events.all().map(row => row.id)), new Set([retained, timer.watch_ref]));
  for (const event of events.all()) {
    assert.match(String(event.text), /直接回复这条消息就能继续讨论/u);
    assert.match(String(event.text), /这是定时或条件提醒/u);
    if (event.id === timer.watch_ref) {
      assert.ok(String(event.text).includes(utc));
      assert.ok(String(event.text).includes(`${time_zone} 当地时间 ${local}`));
      assert.match(String(event.text), /提案项仍暂缓，交易须另行确认/u);
    } else {
      assert.match(String(event.text), /当前缺少新行情，请核对「前低」/u);
    }
    assert.equal(watch(String(event.id))?.trigger_generation, 1);
  }
  assert.equal(watch(cancelled)?.trigger_generation, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM order_attempts").get()?.n, 0);
});

const register = (draft: object) => ({ kind: "register_watch", args: { kind: "create", draft } });

test("CLI reports a failed review, refuses legacy text signals and retries a request by identity", async t => {
  const { cli, session_ref, draft, watch, post } = await setup_for_tests(t);
  const write = (id: string, args: object) => cli(["session", session_ref, "--request-id", id], JSON.stringify(register(args)));
  const old = await write("legacy", { ...draft, trigger: { kind: "mark_replay" }, condition: "BTC" });
  assert.notEqual(old.status, 0);
  const review = { ...draft, condition: "价格", trigger: { kind: "review", due_at_ms: Date.now() - 1000 } };
  const receipt = await write("past", review);
  assert.equal(receipt.status, 0, receipt.stderr);
  const watch_ref = z.uuid().parse(JSON.parse(receipt.stdout).watch_ref);
  assert.equal((await write("past", review)).stdout, receipt.stdout);
  await wait_for_for_tests(() => watch(watch_ref)?.status === "interrupted");
  assert.equal(JSON.parse(String(watch(watch_ref)?.registration_json)).registration, "failed");
  assert.match(String((await post({ kind: "list_watches" })).text), /时间早于创建/u);
});

test("Session owns observation registration, revision, supersession and cancellation", async t => {
  const f = await setup_for_tests(t);
  const { post, draft, watch } = f;
  assert.equal((await post(register({ ...draft, system_version_ref: randomUUID() }))).state, "refused");
  assert.equal((await post(register({ ...draft, scope: { kind: "session", session_ref: randomUUID() } }))).state, "refused");
  await post({ ...register(draft), input_ref: randomUUID() }, randomUUID(), 400);
  const first = await post(register({ ...draft, trigger: { kind: "unsupported", source: "volume" } }), "first");
  const watch_ref = z.uuid().parse(first.watch_ref);
  await wait_for_for_tests(() => watch(watch_ref)?.status === "interrupted");
  assert.equal(watch(watch_ref)?.capability_status, "unavailable");
  const old = { kind: "observation", watch_ref, expected_revision: 2, reason: "改看回放" };
  const replace = { kind: "replace_watch", args: { ...old, draft } };
  assert.equal((await post({ ...replace, args: { ...replace.args, expected_revision: 1 } })).state, "refused");
  const next = await post(replace, "replace");
  assert.deepEqual(await post(replace, "replace"), next);
  assert.equal(watch(watch_ref)?.status, "superseded");
  const id = z.uuid().parse(next.watch_ref);
  await wait_for_for_tests(() => watch(id)?.status === "active");
  const cancel = { kind: "cancel_watch", args: { ...old, watch_ref: id } };
  assert.equal((await post(cancel)).state, "cancelled");
  assert.equal((await post(cancel)).state, "refused");
  assert.equal((await post({ kind: "register_watch", args: { kind: "existing", watch_ref: id } })).state, "refused");
  assert.equal(watch(id)?.revision, 3);
  const history = await f.cli(["session", f.session_ref]);
  assert.equal(history.status, 0, history.stderr);
  assert.deepEqual(JSON.parse(history.stdout).watches.map((w: { status: string }) => w.status), ["superseded", "cancelled"]);
});

async function defer_for_tests(post: Awaited<ReturnType<typeof setup_for_tests>>["post"]) {
  const display = await post({ kind: "arrangement", arrangement: { judgment: "留意收回", capital: "本次", risk: "待讨论" } });
  const command = z.object({ kind: z.string(), args: z.looseObject({}) }).parse(display.approve);
  const deferred = await post({ ...command, args: { ...command.args, decision: "defer" } });
  assert.equal(deferred.state, "deferred");
  return z.uuid().parse(deferred.proposal_ref);
}

test("Core Today keeps a real approval cutoff through quiet hours and restart", async t => {
  const { db, core, post, api, start, session_ref } = await setup_for_tests(t);
  const today = "/v1/personal/today";
  const shape = z.object({ revision: z.int(), checked_at_ms: z.int().nullable(), items: z.array(z.object({
    kind: z.string(), session_ref: z.uuid(), view_ref: z.uuid(), stage: z.string(), deadline_at_ms: z.int(), detail: z.string(),
  })), notices: z.array(z.looseObject({ id: z.int(), important: z.boolean(), summary: z.string(), source_index: z.int().optional() })) });
  const get = async () => shape.parse(await (await api(today)).json());
  const now = new Date();
  const clock = (offset: number) => new Date(now.getTime() + offset * 60000).toISOString().slice(11, 16);
  const settings = { enabled: true, updates: true, quiet_important: true, system: false,
    morning: clock(90), evening: clock(120), weekly_day: 7, quiet_start: clock(-2), quiet_end: clock(5), utc_offset: 0 };
  const check = (revision: number) => post({ action: "configure", settings, revision }, randomUUID(), 200, today).then(shape.parse);
  await check(0);
  const proposal_ref = await defer_for_tests(post);
  const due_at_ms = Date.now() + 1800;
  const display = await post({ kind: "discussion_timer", proposal_ref, due_at_ms, time_zone: "Asia/Shanghai", purpose: "复议" });
  const command = z.object({ kind: z.literal("record_timer_confirmation"), args: z.looseObject({ view_ref: z.uuid() }) }).parse(display.approve);
  const pending = await check(1);
  assert.partialDeepStrictEqual(pending.items, [{ kind: "approval", session_ref, view_ref: command.args.view_ref,
    stage: "due", deadline_at_ms: due_at_ms }]);
  assert.match(pending.items[0]!.detail, /截止 .*Z/u);
  assert.partialDeepStrictEqual(pending.notices, [{ id: 1, important: true, source_index: 0 }]);
  core.child.kill("SIGTERM");
  assert.equal((await core.finished).status, 0);
  await wait_for_for_tests(() => Date.now() >= due_at_ms);
  await start();
  const expired = await check(2);
  assert.partialDeepStrictEqual(expired.items, [{ view_ref: command.args.view_ref, stage: "expired", deadline_at_ms: due_at_ms }]);
  assert.partialDeepStrictEqual(expired.notices, [{ id: 2, important: true, source_index: 0 }, { id: 1, important: true }]);
  assert.match(expired.notices[0]!.summary, /确认已到期/u);
  assert.match(expired.notices[1]!.summary, /无法复核/u);
  assert.equal(expired.notices[1]!.source_index, undefined);
  assert.equal((await post(command)).state, "refused");
  assert.deepEqual((await check(3)).notices, (await get()).notices);
  assert.equal((await get()).notices.length, 2);
  assert.equal(db.prepare("SELECT count(*) n FROM watches").get()?.n, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM order_attempts").get()?.n, 0);
});

test("timer needs its own displayed approval, never replaces the deferred decision", async t => {
  const { db, post, watch } = await setup_for_tests(t);
  const proposal_ref = await defer_for_tests(post);
  const timer = { kind: "discussion_timer", proposal_ref, time_zone: "Asia/Shanghai", due_at_ms: Date.now() + 60_000, purpose: "复议" };
  const display = await post(timer);
  const command = z.object({ kind: z.literal("record_timer_confirmation"), args: z.looseObject({}) }).parse(display.approve);
  assert.equal(db.prepare("SELECT count(*) n FROM watches").get()?.n, 0);
  assert.equal((await post({ ...command, kind: "record_binding_confirmation" })).state, "refused");
  const receipt = await post(command, "approve-timer");
  assert.deepEqual(await post(command, "approve-timer"), receipt);
  const watch_ref = z.uuid().parse(receipt.watch_ref);
  assert.equal(watch(watch_ref)?.next_due_at, timer.due_at_ms);
  const args = { watch_ref, expected_revision: 1, reason: "不再复议" };
  assert.equal((await post({ kind: "cancel_watch", args: { ...args, kind: "observation" } })).state, "refused");
  assert.equal((await post({ kind: "cancel_discussion_timer", args: { ...args, kind: "discussion_timer" } })).state, "cancelled");
  assert.equal(db.prepare("SELECT status FROM proposals WHERE id=?").get(proposal_ref)?.status, "deferred");
  assert.equal(db.prepare("SELECT count(*) n FROM jobs WHERE kind='submit_order'").get()?.n, 0);
});

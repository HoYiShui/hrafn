import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { z } from "zod";
import { outbox_operations } from "../../src/delivery/outbox-store.js";
import { watch_operations } from "../../src/watch/events.js";
import { registration_operations } from "../../src/watch/lifecycle.js";
import { wait_for_for_tests } from "./core-fixture.js";
import { user_id } from "./telegram-fixture.js";
import { watch_topic_for_tests } from "./watch-fixture.js";

const mark = { kind: "mark_replay", signal: "btc_hour_reclaim_previous_utc_day_low" };
const live = "SELECT count(*) n FROM jobs WHERE kind='session_driver' AND status IN ('queued','running')";

test("book retries honor the registered market, freshness, ordering and the session version", async t => {
  const { db, core, f, register, session_ref } = await watch_topic_for_tests(t);
  const trigger = { kind: "btc_bid_below", price: "100", exchange: "hyperliquid", network: "replay" };
  const ref = await register({ purpose: "买一", trigger });
  await wait_for_for_tests(() => db.prepare("SELECT status FROM watches").get()?.status === "interrupted");
  core.child.kill("SIGTERM");
  await core.finished;
  using writer = new DatabaseSync(f.db);
  const { session_operations } = await import("../../src/tool_runtime/session.js");
  session_operations.record_session_command.run(writer, { origin: { channel: "http" }, now: Date.now(), request_id: randomUUID(),
    operation: { kind: "command", session_ref, command: { kind: "register_watch", args: { kind: "existing", watch_ref: ref } } } });
  const [ticket] = registration_operations.list_pending_watches.run(writer, undefined);
  assert.ok(ticket);
  const market = { exchange: trigger.exchange, network: trigger.network };
  assert.ok(registration_operations.record_registration.run(writer, { ...ticket, market, now: Date.now() }));
  const tickets = () => watch_operations.list_book_watches.run(writer, undefined);
  const observed_at_ms = Date.now();
  const sample = (age: number, price: string) => ({ ...market, market: "BTC", transport: "ws", status: "current", reason: "book",
    observed_at_ms, source_time_us: `${observed_at_ms - age}000`, update_id: null,
    quote: { bid: { price, quantity: "1" }, ask: { price: "102", quantity: "1" } } });
  const record = (data: object, batch = tickets()) => watch_operations.record_book_sample.run(writer, { tickets: batch, sample: data });
  const old = tickets();
  record(sample(31_000, "90"));
  assert.equal(db.prepare("SELECT capability_status FROM watches").get()?.capability_status, "degraded");
  record(sample(200, "90"), old);
  record(sample(100, "100"));
  assert.equal(db.prepare("SELECT capability_status FROM watches").get()?.capability_status, "available");
  record(sample(150, "90"));
  record(sample(100, "90"));
  record({ ...sample(80, "90"), network: "TESTNET" });
  record({ ...sample(70, "90"), market: "BTC_USDC" });
  assert.equal(db.prepare("SELECT count(*) n FROM inbox_events WHERE kind='watch'").get()?.n, 0);
  const batch = tickets();
  record(sample(50, "90"), batch);
  record(sample(50, "90"), batch);
  assert.equal(db.prepare("SELECT count(*) n FROM inbox_events WHERE kind='watch'").get()?.n, 1);
  writer.prepare("UPDATE trading_sessions SET default_version_id=NULL WHERE id=?").run(session_ref);
  watch_operations.recover_watch_work.run(writer, undefined);
  assert.equal(db.prepare("SELECT status FROM outbox_messages WHERE dedupe_key LIKE 'follow:%'").get()?.status, "cancelled");
  assert.equal(db.prepare(live).get()?.n, 0);
});

test("overdue reviews report the gap once and resume on the original cadence", async t => {
  const { core, db, register, f } = await watch_topic_for_tests(t);
  const due_at_ms = Date.now() + 60_000;
  const interval_ms = 60_000;
  await register({ purpose: "复查", condition: "前低", trigger: { kind: "review", due_at_ms, interval_ms } });
  await wait_for_for_tests(() => db.prepare("SELECT status FROM watches").get()?.status === "active");
  core.child.kill("SIGTERM");
  await core.finished;
  using writer = new DatabaseSync(f.db);
  const last = due_at_ms + 2 * interval_ms;
  const resumed = last + 15_000;
  const next = last + interval_ms;
  t.mock.timers.enable({ apis: ["Date"], now: resumed });
  const scan = () => watch_operations.advance_watches.run(writer, undefined);
  const events = db.prepare(`SELECT e.payload_json,json_extract(m.content_json,'$.text') text FROM inbox_events e
    JOIN outbox_messages m ON m.dedupe_key='follow:'||e.id WHERE e.source='core:follow' ORDER BY e.seq`);
  const iso = (time: number) => new Date(time).toISOString();
  scan();
  scan();
  const [notice] = events.all();
  assert.equal(events.all().length, 1);
  assert.ok(notice && typeof notice.text === "string");
  assert.match(notice.text, /3 次.*合并为一次当前检查/u);
  assert.ok(notice.text.includes(`缺失时段 ${iso(due_at_ms)} 至 ${iso(resumed)}`));
  assert.ok(notice.text.includes(iso(last)));
  assert.ok(notice.text.includes(`下次复查 ${iso(next)}`));
  assert.match(notice.text, /未逐次检查.*未知/u);
  const payload = JSON.parse(String(notice.payload_json));
  assert.equal(payload.due_at_ms, due_at_ms);
  assert.equal(payload.due_count, 3);
  assert.equal(payload.last_due_at_ms, last);
  assert.equal(payload.checked_at_ms, resumed);
  assert.equal(payload.next_due_at_ms, next);
  assert.equal(db.prepare("SELECT next_due_at FROM watches").get()?.next_due_at, next);
  t.mock.timers.tick(next - resumed - 1);
  scan();
  assert.equal(events.all().length, 1);
  t.mock.timers.tick(1);
  scan();
  assert.equal(events.all().length, 2);
  const second = events.all()[1];
  assert.equal(JSON.parse(String(second?.payload_json)).due_at_ms, next);
  assert.doesNotMatch(String(second?.text), /合并|缺失时段/u);
  assert.equal(db.prepare("SELECT next_due_at FROM watches").get()?.next_due_at, next + interval_ms);
  assert.equal(db.prepare("SELECT trigger_generation FROM watches").get()?.trigger_generation, 2);
});

test("late delivery cannot use a previous review generation or send it after recovery", async t => {
  const { core, db, register, f, tg } = await watch_topic_for_tests(t);
  const due_at_ms = Date.now() + 60_000;
  await register({ purpose: "周期", condition: "前低", trigger: { kind: "review", due_at_ms, interval_ms: 60_000 } });
  await wait_for_for_tests(() => db.prepare("SELECT status FROM watches").get()?.status === "active");
  core.child.kill("SIGTERM");
  await core.finished;
  using writer = new DatabaseSync(f.db);
  t.mock.timers.enable({ apis: ["Date"], now: due_at_ms });
  watch_operations.advance_watches.run(writer, undefined);
  const owner = randomUUID();
  const previous = outbox_operations.claim_outbox_message.run(writer, { owner, now: Date.now() });
  assert.ok(previous);
  const source = z.string().parse(db.prepare("SELECT source FROM inbox_events WHERE seq=1").get()?.source);
  const claim = { owner, source, users: [String(user_id)], id: previous.id, claim_generation: previous.claim_generation };
  assert.equal(outbox_operations.is_outbox_claim_current.run(writer, claim), true);
  t.mock.timers.tick(60_000);
  watch_operations.advance_watches.run(writer, undefined);
  assert.equal(db.prepare("SELECT trigger_generation FROM watches").get()?.trigger_generation, 2);
  assert.equal(outbox_operations.is_outbox_claim_current.run(writer, claim), false);
  assert.equal(db.prepare("SELECT count(*) n FROM inbox_events WHERE semantic_status='pending'").get()?.n, 1);
  outbox_operations.record_outbox_outcome.run(writer, { ...claim, now: Date.now(), outcome: { kind: "deferred" } });
  t.mock.timers.reset();
  writer.prepare("UPDATE outbox_messages SET next_attempt_at=? WHERE status='queued'").run(Date.now());
  await f.start(tg.env);
  await wait_for_for_tests(() => db.prepare("SELECT count(*) n FROM outbox_messages WHERE status='sent' AND dedupe_key LIKE 'follow:%'").get()?.n === 1);
  await wait_for_for_tests(() => db.prepare("SELECT status FROM outbox_messages WHERE id=?").get(previous.id)?.status === "cancelled");
  const sent = [...tg.messages.values()].filter(row => String(row.text).includes("计划复查"));
  assert.equal(sent.length, 1);
  assert.ok(String(sent[0]?.text).includes(new Date(due_at_ms + 60_000).toISOString()));
});

test("only the final cancellation or replacement retires the shared wake-up", async t => {
  const { db, register, post, draft } = await watch_topic_for_tests(t);
  const trigger = { kind: "review", due_at_ms: Date.now() + 650, interval_ms: 60_000 };
  const first = await register({ purpose: "复查甲", condition: "甲", trigger });
  const second = await register({ purpose: "复查乙", condition: "乙", trigger });
  await wait_for_for_tests(() => db.prepare("SELECT count(*) n FROM inbox_events WHERE kind='watch'").get()?.n === 2);
  const args = { kind: "observation", watch_ref: first, expected_revision: 3, reason: "到期后取消" };
  assert.equal((await post({ kind: "cancel_watch", args })).state, "cancelled");
  assert.equal(db.prepare(live).get()?.n, 1);
  assert.equal((await post({ kind: "replace_watch", args: { ...args, watch_ref: second,
    draft: { ...draft, purpose: "换回放", trigger: mark } } })).state, "registered");
  assert.equal(db.prepare("SELECT count(*) n FROM inbox_events WHERE semantic_status='pending'").get()?.n, 0);
  assert.equal(db.prepare(live).get()?.n, 0);
});

test("recovery retires pre-upgrade wake-ups left behind by a cancelled observation", async t => {
  const { db, f, core, tg, register, post } = await watch_topic_for_tests(t);
  const ref = await register({ purpose: "周期", condition: "前低",
    trigger: { kind: "review", due_at_ms: Date.now() + 600, interval_ms: 60_000 } });
  await wait_for_for_tests(() => !!db.prepare("SELECT 1 FROM inbox_events WHERE kind='watch'").get());
  const result = await post({ kind: "cancel_watch", args: { kind: "observation", watch_ref: ref, expected_revision: 3, reason: "停止" } });
  assert.equal(result.state, "cancelled");
  core.child.kill("SIGTERM");
  await core.finished;
  using writer = new DatabaseSync(f.db);
  writer.prepare(`INSERT INTO jobs (id,kind,scope_id,dedupe_key,payload_json,schema_version,status,available_at,max_attempts,created_at)
    SELECT ?,'session_driver',scope_id,?,'{}',1,'queued',received_at,1,received_at FROM inbox_events WHERE kind='watch'
    AND json_extract(processing_json,'$.kind')='inapplicable'`).run(randomUUID(), `session_driver:${randomUUID()}`);
  assert.equal(db.prepare(live).get()?.n, 1);
  await f.start(tg.env);
  await wait_for_for_tests(() => db.prepare(live).get()?.n === 0, 1300);
});

test("pending and active legacy text conditions expire without stopping valid registrations", async t => {
  const { db, f, core, tg, register, draft, post } = await watch_topic_for_tests(t);
  const ref = await register({ purpose: "已知条件", trigger: mark });
  await wait_for_for_tests(() => db.prepare("SELECT status FROM watches").get()?.status === "active");
  const scope = /BTC Mark 小时线下破并收回前一 UTC 日低点/u;
  assert.match(String((await post({ kind: "register_watch", args: { kind: "existing", watch_ref: ref } })).text), scope);
  assert.match(String((await post({ kind: "list_watches" })).text), scope);
  core.child.kill("SIGTERM");
  await core.finished;
  using writer = new DatabaseSync(f.db);
  const old = { ...draft, trigger: { kind: "mark_replay" }, condition: "只观察 ETH 清算", purpose: "旧观察" };
  for (const status of ["pending", "active"]) {
    writer.prepare(`INSERT INTO watches (id,session_id,system_id,pinned_version_id,kind,intent_json,scope_json,
      registration_json,capability_status,status,schema_version,created_at)
      SELECT ?,session_id,system_id,pinned_version_id,kind,?,scope_json,registration_json,capability_status,?,1,created_at
      FROM watches WHERE id=?`).run(randomUUID(), JSON.stringify(old), status, ref);
  }
  await f.start(tg.env);
  await wait_for_for_tests(() => db.prepare("SELECT count(*) n FROM watches WHERE status='cancelled'").get()?.n === 2);
  const fresh = await register({ purpose: "注册仍可用", trigger: mark });
  await wait_for_for_tests(() => db.prepare("SELECT status FROM watches WHERE id=?").get(fresh)?.status === "active");
  assert.equal(db.prepare("SELECT count(*) n FROM inbox_events WHERE kind='watch'").get()?.n, 0);
});

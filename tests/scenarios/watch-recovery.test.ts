import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { z } from "zod";
import { outbox_operations } from "../../src/delivery/outbox-store.js";
import { watch_operations } from "../../src/watch/events.js";
import { registration_operations } from "../../src/watch/lifecycle.js";
import { wait_for_for_tests } from "./core-fixture.js";
import { telegram_callback_for_tests, telegram_message_for_tests, topic_id, user_id } from "./telegram-fixture.js";
import { watch_topic_for_tests } from "./watch-fixture.js";

const mark = { kind: "mark_replay", signal: "btc_hour_reclaim_previous_utc_day_low" };
const live = "SELECT count(*) n FROM jobs WHERE kind='session_driver' AND status IN ('queued','running')";

test("a Topic discussion reference without text creates neither a discussion nor Memory", async t => {
  const { db, message, register } = await watch_topic_for_tests(t);
  await register({ purpose: "复查", condition: "前低", trigger: { kind: "review", due_at_ms: Date.now() + 500 } });
  await wait_for_for_tests(() => !!db.prepare("SELECT 1 FROM inbox_events WHERE kind='watch'").get());
  const ref = z.uuid().parse(db.prepare("SELECT id FROM inbox_events WHERE kind='watch'").get()?.id);
  message(2, ref, { kind: "discuss", follow_up_ref: ref, text: "" });
  message(3, `${ref}   `, { kind: "discuss", follow_up_ref: ref, text: "   " });
  message(4, "记录观点", { kind: "discuss", text: "" });
  const replies = db.prepare(`SELECT json_extract(processing_json,'$.result.state') state FROM inbox_events
    WHERE source_event_id IN ('2','3','4') ORDER BY seq`);
  await wait_for_for_tests(() => replies.all().length === 3);
  assert.equal(db.prepare("SELECT count(*) n FROM context_records WHERE source='discussion'").get()?.n, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM jobs WHERE kind='context_compaction'").get()?.n, 0);
  assert.deepEqual(replies.all().map(row => row.state), ["refused", "refused", "refused"]);
  const status = db.prepare("SELECT semantic_status FROM inbox_events WHERE id=?");
  assert.equal(status.get(ref)?.semantic_status, "pending");
  message(5, "继续核对", { kind: "discuss", follow_up_ref: ref, text: "继续核对" });
  message(6, "独立观点", { kind: "discuss", text: "独立观点" });
  const notes = db.prepare(`SELECT json_extract(content_json,'$.text') text FROM context_records
    WHERE kind='receipt' AND source='discussion' ORDER BY rowid`);
  await wait_for_for_tests(() => notes.all().length === 2);
  assert.deepEqual(notes.all().map(row => row.text), ["继续核对", "独立观点"]);
  assert.equal(status.get(ref)?.semantic_status, "processed");
});

test("Telegram 429 retries keep current Watch replies and cancellation receipts only", async t => {
  const { db, f, tg, post, register, draft, message } = await watch_topic_for_tests(t);
  const first = await register({ purpose: "撤销", trigger: mark });
  const second = await register({ purpose: "替换", trigger: mark });
  const kept = await register({ purpose: "保留", trigger: mark });
  const display = await post({ kind: "arrangement", arrangement: { judgment: "等待", capital: "本次", risk: "待议" } });
  const approval = z.object({ kind: z.string(), args: z.looseObject({}) }).parse(display.approve);
  const { proposal_ref } = await post({ ...approval, args: { ...approval.args, decision: "defer" } });
  message(2, "提醒我复议", { kind: "discussion_timer", proposal_ref, purpose: "复议", due_at_ms: Date.now() + 120_000, time_zone: "UTC" });
  const card = db.prepare(`SELECT view_id,result_remote_message_id FROM outbox_messages
    WHERE view_id IS NOT NULL AND result_remote_message_id IS NOT NULL`);
  await wait_for_for_tests(() => !!card.get());
  const timer = card.get();
  assert.ok(timer);
  const button = telegram_callback_for_tests(3, user_id);
  button.callback_query.data = `session:approve:${timer.view_id}`;
  button.callback_query.message.message_id = Number(timer.result_remote_message_id);
  await wait_for_for_tests(() => db.prepare("SELECT count(*) n FROM watches WHERE status='active'").get()?.n === 3);
  tg.hooks.set("sendMessage", (_, response) => {
    response.writeHead(429).end(JSON.stringify({ ok: false, error_code: 429, parameters: { retry_after: 60 } }));
    return true;
  });
  tg.updates.push(button);
  await wait_for_for_tests(() => tg.calls.some(call => call.method === "getUpdates" && call.args.offset === 4));
  for (const [index, watch_ref] of [first, second, kept].entries()) {
    message(4 + index, "检查原安排", { kind: "register_watch", args: { kind: "existing", watch_ref } });
  }
  message(7, "列出当前观察", { kind: "list_watches" });
  const replies = db.prepare(`SELECT o.status,json_extract(e.processing_json,'$.result.state') state
    FROM outbox_messages o JOIN inbox_events e ON o.dedupe_key='telegram:reply:'||e.id
    WHERE e.source_event_id IN ('3','4','5','6','7','8') ORDER BY e.seq`);
  const queued = (count: number) => replies.all().filter(row => row.status === "queued").length === count
    && db.prepare("SELECT count(*) n FROM outbox_messages WHERE attempts=1 AND status='queued'").get()?.n === count;
  await wait_for_for_tests(() => queued(5));
  const args = { kind: "observation", expected_revision: 2, reason: "改变计划" };
  message(8, "取消第一个观察", { kind: "cancel_watch", args: { ...args, watch_ref: first } });
  await wait_for_for_tests(() => queued(6));
  assert.equal((await post({ kind: "replace_watch", args: { ...args, watch_ref: second,
    draft: { ...draft, trigger: mark, purpose: "新安排" } } })).state, "registered");
  const timer_ref = db.prepare("SELECT id FROM watches WHERE kind='discussion_timer'").get()?.id;
  assert.equal((await post({ kind: "cancel_discussion_timer", args: { kind: "discussion_timer", watch_ref: timer_ref,
    expected_revision: 1, reason: "不复议" } })).state, "cancelled");
  assert.deepEqual(replies.all().map(row => row.state), ["scheduled", "registered", "registered", "registered", "watches", "cancelled"]);
  tg.hooks.delete("sendMessage");
  const before = tg.calls.length;
  using writer = new DatabaseSync(f.db, { timeout: 1000 });
  writer.prepare("UPDATE outbox_messages SET next_attempt_at=? WHERE status='queued'").run(Date.now());
  await wait_for_for_tests(() => replies.all().every(row => row.status === "sent" || row.status === "cancelled"));
  const sent = tg.calls.slice(before).filter(call => call.method === "sendMessage").map(call => String(call.args.text));
  assert.equal(sent.length, 2);
  assert.ok(sent.some(text => text.includes(`原安排 ${kept} 仍有效`)));
  assert.ok(sent.some(text => text.includes(`已取消 ${first}`)));
  assert.deepEqual(replies.all().map(row => row.status), ["cancelled", "cancelled", "cancelled", "sent", "cancelled", "sent"]);
});

test("a registration request receipt survives activation without reporting a stale pending state", async t => {
  const { core, f, draft, session_ref } = await watch_topic_for_tests(t);
  core.child.kill("SIGTERM");
  await core.finished;
  using db = new DatabaseSync(f.db);
  const { session_operations } = await import("../../src/tool_runtime/session.js");
  const origin = db.prepare("SELECT source,json_extract(payload_json,'$.target') target FROM inbox_events WHERE seq=1").get();
  const source = z.string().parse(origin?.source);
  const owner = randomUUID();
  session_operations.record_session_command.run(db, { now: Date.now(), request_id: "2", origin: { channel: "telegram",
    source, user_id: String(user_id), target: JSON.parse(String(origin?.target)), raw: "复核" },
    operation: { kind: "command", session_ref, command: { kind: "register_watch", args: { kind: "create",
      draft: { ...draft, purpose: "复核", trigger: mark } } } } });
  const [pending] = registration_operations.list_pending_watches.run(db, undefined);
  assert.ok(pending);
  assert.ok(registration_operations.record_registration.run(db, { ...pending, now: Date.now() }));
  const receipt = outbox_operations.claim_outbox_message.run(db, { owner, now: Date.now() });
  assert.ok(receipt);
  assert.ok(outbox_operations.is_outbox_claim_current.run(db, { ...receipt, owner, source, users: [String(user_id)] }));
  assert.doesNotMatch(JSON.parse(receipt.content_json).text, /待注册|正在重试/u);
});

async function start_book_watch_for_tests(t: TestContext) {
  const { db, core, f, register, session_ref, tg, post } = await watch_topic_for_tests(t);
  const trigger = { kind: "btc_bid_below", price: "100", exchange: "hyperliquid", network: "replay" };
  const ref = await register({ purpose: "买一", trigger });
  await wait_for_for_tests(() => db.prepare("SELECT status FROM watches").get()?.status === "interrupted");
  core.child.kill("SIGTERM");
  await core.finished;
  const writer = new DatabaseSync(f.db);
  t.after(() => writer.close());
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
  return { db, writer, session_ref, f, tg, post, tickets, sample, record };
}

test("the first fresh bid can complete a degraded Watch and retain its recovery across restart", async t => {
  const { db, f, tg, post, tickets, sample, record } = await start_book_watch_for_tests(t);
  const state = db.prepare(`SELECT status,capability_status,revision,trigger_generation,
    json_extract(registration_json,'$.detail') detail FROM watches`);
  record(sample(31_000, "90"));
  assert.equal(state.get()?.capability_status, "degraded");
  assert.match(String(state.get()?.detail), /等待恢复/u);
  const batch = tickets();
  const bid = sample(50, "90");
  record(bid, batch);
  record(bid, batch);
  await f.start(tg.env_for_database(f.db));
  await wait_for_for_tests(() => [...tg.messages.values()].some(row => String(row.text).includes("买一价 90，已低于 100")));
  const completed = state.get();
  assert.equal(completed?.status, "completed");
  assert.equal(completed.capability_status, "available");
  assert.equal(completed.trigger_generation, 1);
  assert.equal(completed.revision, z.int().parse(batch[0]?.revision) + 1);
  assert.match(String(completed.detail), /盘口.*触发/u);
  const list = await post({ kind: "list_watches" });
  assert.doesNotMatch(String(list.text), /等待恢复|等待有效采样/u);
  assert.equal(db.prepare("SELECT count(*) n FROM inbox_events WHERE kind='watch'").get()?.n, 1);
  const notices = [...tg.messages.entries()].filter(([, row]) => String(row.text).includes("买一价 90，已低于 100"));
  assert.equal(notices.length, 1);
  assert.ok(notices[0]);
  const [remote, notice] = notices[0];
  assert.match(String(notice.text), /这是定时或条件提醒。直接回复这条消息就能继续讨论。/u);
  assert.equal(notice.message_thread_id, topic_id);
  await wait_for_for_tests(() => !!db.prepare(`SELECT 1 FROM outbox_messages WHERE dedupe_key LIKE 'follow:%'
    AND status='sent' AND result_remote_message_id=?`).get(String(remote)));
  const reply = telegram_message_for_tests(50, "继续讨论这个价格", { thread: topic_id });
  const parent = { ...reply.message, message_id: remote, text: notice.text, from: { id: 781, is_bot: true } };
  const update = { ...reply, message: { ...reply.message, reply_to_message: parent } };
  tg.updates.push(update);
  await wait_for_for_tests(() => tg.calls.some(call => call.args.offset === 51));
  const linked = db.prepare(`SELECT payload_json FROM inbox_events WHERE source='telegram:781' AND source_event_id='50'
    AND scope_id=(SELECT scope_id FROM inbox_events WHERE kind='watch')`).get();
  assert.partialDeepStrictEqual(JSON.parse(z.string().parse(linked?.payload_json)), { reply_to: String(remote), text: reply.message.text });
});

test("book retries honor the registered market, freshness, ordering and the session version", async t => {
  const { db, writer, session_ref, tickets, sample, record } = await start_book_watch_for_tests(t);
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
  assert.ok(notice.text.includes(`本次检查 ${iso(resumed)}`));
  assert.ok(notice.text.includes(`合并 3 次到期复查，${iso(due_at_ms)} 至本次检查期间变化未知`));
  assert.ok(notice.text.includes(`末次原定 ${iso(last)}`));
  assert.ok(notice.text.includes(`下次复查 ${iso(next)}`));
  assert.match(notice.text, /当前缺少新行情，请核对「前低」/u);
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
  assert.doesNotMatch(String(second?.text), /本次检查|合并|期间变化未知/u);
  assert.equal(db.prepare("SELECT next_due_at FROM watches").get()?.next_due_at, next + interval_ms);
  assert.equal(db.prepare("SELECT trigger_generation FROM watches").get()?.trigger_generation, 2);
});

test("the next due time invalidates a review before scanning and beyond the first 32 watches", async t => {
  const { core, db, register, f, session_ref } = await watch_topic_for_tests(t);
  const due_at_ms = Date.now() + 120_000;
  const interval_ms = 60_000;
  const watch_ref = await register({ purpose: "周期复核", condition: "前低", trigger: { kind: "review", due_at_ms, interval_ms } });
  await register({ purpose: "停机排队", condition: "收盘", trigger: { kind: "review", due_at_ms, interval_ms } });
  for (let i = 0; i < 32; i++) {
    await register({ purpose: `先到期 ${i}`, condition: "收盘", trigger: { kind: "review", due_at_ms: due_at_ms + 30_000 } });
  }
  await wait_for_for_tests(() => db.prepare("SELECT count(*) n FROM watches WHERE status='active'").get()?.n === 34);
  core.child.kill("SIGTERM");
  await core.finished;
  using writer = new DatabaseSync(f.db);
  t.mock.timers.enable({ apis: ["Date"], now: due_at_ms });
  const scan = () => watch_operations.advance_watches.run(writer, undefined);
  scan();
  const owner = randomUUID();
  const source = z.string().parse(db.prepare("SELECT source FROM inbox_events WHERE seq=1").get()?.source);
  const claim = outbox_operations.claim_outbox_message.run(writer, { owner, now: Date.now() });
  assert.ok(claim);
  const current = () => outbox_operations.is_outbox_claim_current.run(writer, { ...claim, owner, source, users: [String(user_id)] });
  t.mock.timers.tick(interval_ms - 1);
  assert.equal(current(), true);
  t.mock.timers.tick(1);
  assert.equal(current(), false);
  const { session_operations } = await import("../../src/tool_runtime/session.js");
  const follow_up_ref = z.uuid().parse(db.prepare(`SELECT e.id FROM inbox_events e JOIN outbox_messages m
    ON m.dedupe_key='follow:'||e.id WHERE m.id=?`).get(claim.id)?.id);
  const reply = session_operations.record_session_command.run(writer, { origin: { channel: "http" }, now: Date.now(),
    request_id: randomUUID(), operation: { kind: "command", session_ref,
      command: { kind: "discuss", follow_up_ref, text: "旧观察" } } });
  assert.equal(reply.kind, "receipt");
  assert.equal(JSON.parse(reply.json).result.reason, "invalid_follow_up");
  watch_operations.recover_watch_work.run(writer, undefined);
  assert.equal(db.prepare("SELECT status FROM outbox_messages WHERE dedupe_key LIKE 'follow:%' AND id<>?").get(claim.id)?.status, "cancelled");
  scan();
  const periodic = db.prepare("SELECT trigger_generation FROM watches WHERE id=?");
  assert.equal(periodic.get(watch_ref)?.trigger_generation, 1);
  assert.equal(current(), false);
  assert.equal(db.prepare("SELECT semantic_status FROM inbox_events WHERE id=?").get(follow_up_ref)?.semantic_status, "processed");
  scan();
  assert.equal(periodic.get(watch_ref)?.trigger_generation, 2);
  assert.equal(db.prepare("SELECT count(*) n FROM inbox_events WHERE kind='watch' AND semantic_status='pending'").get()?.n, 34);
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
  await f.start(tg.env_for_database(f.db));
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
  await f.start(tg.env_for_database(f.db));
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
  await f.start(tg.env_for_database(f.db));
  await wait_for_for_tests(() => db.prepare("SELECT count(*) n FROM watches WHERE status='cancelled'").get()?.n === 2);
  const fresh = await register({ purpose: "注册仍可用", trigger: mark });
  await wait_for_for_tests(() => db.prepare("SELECT status FROM watches WHERE id=?").get(fresh)?.status === "active");
  assert.equal(db.prepare("SELECT count(*) n FROM inbox_events WHERE kind='watch'").get()?.n, 0);
});

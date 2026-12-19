import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { z } from "zod";
import { wait_for_for_tests } from "./core-fixture.js";
import { topic_id } from "./telegram-fixture.js";
import { watch_topic_for_tests } from "./watch-fixture.js";

const hour = 3_600_000;
function replay_for_tests(index: number) {
  const as_of_ms = Date.UTC(2026, 1, 6, 1) - (99 - index) * hour;
  const start = as_of_ms - as_of_ms % (24 * hour) - 24 * hour;
  const bars = Array.from({ length: (as_of_ms - start) / hour }, (_, i) => {
    const open_at_ms = start + i * hour;
    const low = index === 99 && open_at_ms + hour === as_of_ms ? "99" : "100";
    return { symbol: "BTC_USDC_PERP", interval: "1h", open_at_ms, observed_at_ms: open_at_ms + hour,
      open: "101", high: "102", low, close: "101" };
  });
  return { kind: "replay_mark", as_of_ms, text: JSON.stringify({ exchange: "backpack", price_type: "Mark", source: "synthetic", bars }) };
}

function distribution(values: number[]) {
  const sorted = values.toSorted((a, b) => a - b);
  const left = sorted[Math.floor((sorted.length - 1) / 2)], right = sorted[Math.floor(sorted.length / 2)];
  assert.ok(left !== undefined && right !== undefined);
  return { min: sorted.at(0), median: (left + right) / 2, max: sorted.at(-1) };
}

async function round_for_tests(t: TestContext) {
  const { f, tg, core, post, db, register, path } = await watch_topic_for_tests(t);
  const display = await post({ kind: "arrangement", arrangement: { judgment: "讨论", capital: "本次", risk: "待复核" } });
  const decision = z.object({ kind: z.string(), args: z.looseObject({}) }).parse(display.approve);
  const deferred = await post({ ...decision, args: { ...decision.args, decision: "defer" } });
  assert.equal(deferred.state, "deferred");
  const due_at_ms = Date.now() + 1800;
  const timer = await post({ kind: "discussion_timer", proposal_ref: deferred.proposal_ref, due_at_ms,
    time_zone: "Asia/Shanghai", purpose: "复议原计划" });
  const approval = z.looseObject({}).parse(timer.approve);
  const receipt = await post(approval, "approve");
  assert.deepEqual(await post(approval, "approve"), receipt);
  const due = new Set([z.uuid().parse(receipt.watch_ref)]);
  const review = { condition: "复核前低", trigger: { kind: "review", due_at_ms } };
  for (let i = 0; i < 9; i++) due.add(await register({ ...review, purpose: `第 ${i + 1} 项` }));
  const mark = { trigger: { kind: "mark_replay", signal: "btc_hour_reclaim_previous_utc_day_low" } };
  const matching = await register({ ...mark, purpose: "回放讨论" });
  const cancelled = [await register({ ...review, purpose: "已取消复查" }), await register({ ...mark, purpose: "已取消回放" })];
  await wait_for_for_tests(() => db.prepare("SELECT count(*) n FROM watches WHERE status='active'").get()?.n === 13);
  for (const watch_ref of cancelled) {
    const result = await post({ kind: "cancel_watch", args: { kind: "observation", watch_ref, expected_revision: 2, reason: "停止观察" } });
    assert.equal(result.state, "cancelled");
  }
  const replay = db.prepare("SELECT count(DISTINCT observed_at) n FROM context_records WHERE source='mark_replay'");
  for (let index = 0; index < 100; index++) {
    const result = await post(replay_for_tests(index));
    assert.equal(result.state, "replayed");
    assert.equal(result.triggered, index === 99 ? 1 : 0);
  }
  assert.equal(replay.get()?.n, 100);
  assert.ok(Date.now() < due_at_ms, "client must finish replay before the reviews are due");
  const outbox = db.prepare(`SELECT e.id, json_extract(e.payload_json,'$.watch_ref') watch_ref,
    json_extract(e.payload_json,'$.due_at_ms') due,m.created_at,m.status,json_extract(m.content_json,'$.text') text
    FROM inbox_events e JOIN outbox_messages m ON m.dedupe_key='follow:'||e.id WHERE e.source='core:follow'`);
  await wait_for_for_tests(() => outbox.all().length >= 11);
  const visible_ms = Date.now() - due_at_ms;
  await wait_for_for_tests(() => outbox.all().every(row => row.status === "sent"), 10000);
  core.child.kill("SIGKILL");
  await core.finished;
  await f.start(tg.env_for_database(f.db));
  const trace = z.object({ follow_up: z.array(z.object({ input_ref: z.uuid(), delivery: z.literal("sent") })) })
    .parse(await (await f.api(path)).json());
  const rows = outbox.all();
  const received = [...tg.messages.values()].filter(row => String(row.text).includes("/discuss "));
  const expected = new Set([...due, matching]);
  assert.equal(trace.follow_up.length, expected.size);
  assert.equal(rows.length, expected.size);
  assert.deepEqual(new Set(rows.map(row => row.watch_ref)), expected);
  assert.equal(received.length, expected.size);
  const delays = [];
  for (const row of rows) {
    assert.ok(trace.follow_up.some(entry => entry.input_ref === row.id));
    assert.equal(received.filter(msg => msg.message_thread_id === topic_id && msg.text === row.text).length, 1);
    assert.match(String(row.text), /\/discuss .* <\u56DE\u590D>/);
    assert.doesNotMatch(String(row.text), /已取消/);
    if (row.watch_ref === matching) continue;
    assert.equal(row.due, due_at_ms);
    delays.push(z.int().nonnegative().parse(Number(row.created_at) - due_at_ms));
  }
  assert.equal(delays.length, 10);
  assert.equal(db.prepare("SELECT count(*) n FROM watches WHERE status='cancelled' AND trigger_generation=0").get()?.n, 2);
  assert.equal(db.prepare("SELECT count(*) n FROM proposal_items WHERE kind='order'").get()?.n, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM order_attempts").get()?.n, 0);
  assert.equal(db.prepare("SELECT status FROM proposals WHERE id=?").get(z.uuid().parse(deferred.proposal_ref))?.status, "deferred");
  t.diagnostic(JSON.stringify({ replayed: replay.get()?.n, due: delays.length, received: received.length,
    outbox_ms: distribution(delays), visible_ms, missed: 0, duplicates: 0, unexpected: 0 }));
  return delays;
}

test("100 distinct market events and 10 due watches survive client absence and core recovery", async t => {
  const rounds = process.argv.includes("--five-rounds") ? 5 : 1;
  const all: number[] = [];
  for (let i = 0; i < rounds; i++) {
    await t.test(`round ${i + 1}`, async child => { all.push(...await round_for_tests(child)); });
  }
  assert.equal(all.length, 10 * rounds);
  t.diagnostic(JSON.stringify({ samples: all.length, outbox_ms: distribution(all) }));
});

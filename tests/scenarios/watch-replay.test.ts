import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { z } from "zod";
import { create_core_fixture_for_tests, wait_for_for_tests } from "./core-fixture.js";
import { create_telegram_fixture_for_tests, telegram_message_for_tests, topic_id } from "./telegram-fixture.js";

const first = Date.parse("2026-01-29T09:25:00+08:00");
const second = Date.parse("2026-02-06T09:00:00+08:00");
const hour = 3_600_000, step = 300_000;
function sample(as_of_ms: number, outside: string) {
  const bar = (start: number, interval: "1h" | "5m", open: string, high = open, low = open, close = open, symbol = "BTC") =>
    ({ symbol: `${symbol}_USDC_PERP`, interval, open_at_ms: start, observed_at_ms: start + (interval === "1h" ? hour : step), open, high, low, close });
  const end = first - 25 * 60_000;
  const early = [bar(end - 2 * hour, "1h", "89243.9", "89332.6", "89074.8", "89168.5"),
    bar(end - hour, "1h", "89166.3", "89202.6", "88775.8", "89003.7"),
    bar(end - 2 * hour, "1h", "125.55", "125.58", "124.9", "125.18", "SOL"),
    bar(end - hour, "1h", "125.19", "125.3", "124.44", "124.96", "SOL")];
  const previous = Array.from({ length: 24 }, (_, i) => bar(second - (25 - i) * hour, "1h", "62321.4"));
  const recent = Array.from({ length: 12 }, (_, i) => bar(second - hour + i * step, "5m", "63000"));
  recent[0] = bar(second - hour, "5m", "62783.6", "63000", "62783.6", "63000");
  recent[4] = bar(second - 8 * step, "5m", "63000", "63000", "59917.3", "60870.5");
  recent[11] = bar(second - step, "5m", "63000", "63655.4", "63000", "63358.3");
  const last = as_of_ms === first ? end : second;
  const late = { ...bar(last - hour, "1h", outside), observed_at_ms: as_of_ms + 1 };
  const bars = [...early, ...previous, ...recent, late, bar(last, "1h", outside)];
  const fill = (market: string, trade_id: string, delta: string, event_at_ms: number, acquired_at_ms = event_at_ms) =>
    ({ market, trade_id, delta, event_at_ms, acquired_at_ms });
  const sol = fill("SOL", "1", "-25.97", first - 1);
  const fills = [sol, sol, fill("SOL", "2", "-17.05", second - 1), fill("BTC", "1", "-0.01446", second - 1),
    fill("ETH", "1", "-0.9379", second - 1), fill("BTC", "late", outside, as_of_ms - 1, as_of_ms + 1),
    fill("BTC", "boundary", outside, as_of_ms), fill("SOL", "future", outside, as_of_ms + 1)];
  return { kind: "replay_mark", as_of_ms, fills, text: JSON.stringify({ exchange: "backpack", price_type: "Mark", source: "synthetic", bars }) };
}

test("one Topic retains both as-of views, reopens A9 without a client and accepts U10 and U11 only afterwards", async t => {
  const tg = await create_telegram_fixture_for_tests(t);
  const f = await create_core_fixture_for_tests(t);
  const core = await f.start(tg.env);
  using db = new DatabaseSync(f.db, { readOnly: true });
  const message = (id: number, text: string) => tg.updates.push(telegram_message_for_tests(id, text, { thread: topic_id }));
  message(1, "/session 趋势");
  await wait_for_for_tests(() => tg.messages.size === 1);
  const session_ref = z.uuid().parse(db.prepare("SELECT id FROM trading_sessions").get()?.id);
  const path = `/v1/sessions/${session_ref}`;
  const post = async (body: object) => {
    const response = await f.api(path, { method: "POST", id: randomUUID(), body });
    const result = z.looseObject({}).parse(await response.json());
    assert.equal(response.status, 200, JSON.stringify(result));
    return result;
  };
  const display = await post({ kind: "system_version", content: { trading_logic: "BTC 判断趋势，SOL 表达",
    entry_exit_conditions: "下扫前低后在日内或两根日 K 内显著收回，讨论止盈", position_management: "分批讨论" } });
  const { version_ref } = await post(z.looseObject({}).parse(display.approve));
  message(2, `/watch ${JSON.stringify({ kind: "register_watch", args: { kind: "create", draft: { kind: "observation",
    system_version_ref: version_ref, scope: { kind: "session", session_ref }, purpose: "复核止盈", condition: "前低下探后收回",
    trigger: { kind: "mark_replay" } } } })}`);
  await wait_for_for_tests(() => db.prepare("SELECT status FROM watches").get()?.status === "active");
  const snapshots = [];
  for (const cutoff of [first, second]) {
    const base = await post(sample(cutoff, "1"));
    const variant = await post(sample(cutoff, "99999"));
    assert.equal(base.state, "replayed");
    assert.equal(base.triggered, cutoff === first ? 0 : 1);
    assert.equal(variant.triggered, 0);
    assert.deepEqual(base.snapshot, variant.snapshot);
    snapshots.push(base.snapshot);
  }
  const [u9, a9] = z.array(z.object({ monitoring: z.literal(false), net: z.looseObject({}),
    BTC: z.object({ hour: z.object({ value: z.looseObject({}) }) }) })).parse(snapshots);
  assert.deepEqual(u9?.net, { SOL: "-25.97" });
  assert.equal(u9?.BTC.hour.value.close, "89003.7");
  assert.deepEqual(a9?.net, { BTC: "-0.01446", ETH: "-0.9379", SOL: "-43.02" });
  assert.equal(a9?.BTC.hour.value.rebound_percent, "5.74");
  const received = () => [...tg.messages.values()].filter(m => String(m.text).includes("59917.3"));
  await wait_for_for_tests(() => received().length === 1);
  assert.equal(received()[0]?.message_thread_id, topic_id);
  const notice = String(received()[0]?.text);
  for (const fact of ["回放", "63358.3", "62321.4", "5.74%", "日线", "未知", "复核止盈", "分析暂停"]) assert.ok(notice.includes(fact));
  assert.doesNotMatch(notice, /Binance|大单|减半|99999/);
  const input = z.uuid().parse(db.prepare("SELECT id FROM inbox_events WHERE kind='watch'").get()?.id);
  core.child.kill("SIGKILL");
  await core.finished;
  await f.start(tg.env);
  message(3, `/discuss ${input} Binance 现货整数位与大单来自用户补充，发生和发布时间未知，不能证明市场动机。`);
  await wait_for_for_tests(() => db.prepare("SELECT semantic_status FROM inbox_events WHERE id=?").get(input)?.semantic_status === "processed");
  const discussion = await post({ kind: "discuss", text: "三币考虑减半，仅讨论", branches: [
    "反弹走强后观察新区间，放量缺成交量来源", "再破 59917.3 讨论延续，EMA 周期和参数未知"] });
  assert.equal(discussion.state, "discussed");
  await wait_for_for_tests(() => db.prepare("SELECT count(*) n FROM context_records WHERE kind='memory'").get()?.n === 2);
  const trace = z.object({ follow_up: z.array(z.object({ text: z.string() })), context: z.object({ records: z.array(z.unknown()) }) })
    .parse(await (await f.api(path)).json());
  assert.equal(trace.follow_up.length, 1);
  assert.equal(trace.follow_up[0]?.text, notice);
  assert.match(JSON.stringify(trace.context), /EMA/);
  assert.equal(received().length, 1);
  assert.equal(db.prepare("SELECT count(*) n FROM proposal_items WHERE kind='order'").get()?.n, 0);
  t.diagnostic(JSON.stringify({ first: u9, second: a9, notice, memories: 2 }));
});

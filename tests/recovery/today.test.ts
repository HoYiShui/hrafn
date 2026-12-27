import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import { briefing_state, create_briefing_state, get_briefing_inbox, record_briefing_check, record_briefing_feedback } from "../../src/runtime/briefings.js";
import { create_core_fixture_for_tests, wait_for_for_tests } from "../scenarios/core-fixture.js";

const update = (text: string) => createHash("sha256").update(text).digest("hex");
const sunday = Date.UTC(2026, 11, 26, 16);
const minute = 60000;

test("private briefings defer overnight, coalesce updates and retain clock boundaries across restart", () => {
  const state = create_briefing_state();
  const check = (m: number, updates: string[] = []) => record_briefing_check(state, sunday + m * minute, updates.map(update));
  check(0);
  assert.equal(state.checked_at_ms, null);
  state.settings.enabled = true;
  state.settings.morning = "06:58";
  check(1, ["existing"]);
  check(3, ["existing", "new"]);
  check(418, ["new", "another"]);
  assert.deepEqual(state.deferred, ["update", "morning"]);
  assert.equal(state.notices.length, 0);
  const restored = briefing_state.parse(JSON.parse(JSON.stringify(state)));
  const tick = (m: number) => record_briefing_check(restored, sunday + m * minute, [update("new")]);
  tick(420);
  tick(421);
  tick(419);
  assert.equal(restored.checked_at_ms, sunday + 421 * minute);
  tick(1230);
  tick(1230);
  assert.deepEqual(restored.notices.map(n => n.kind), ["update", "morning", "evening", "weekly"]);
  tick(4 * 1440 + 480);
  assert.equal(restored.notices.at(-1)?.kind, "catchup");
  assert.equal(restored.notices.length, 5);
  assert.equal(get_briefing_inbox(restored).notices[0]?.id, 5);
  assert.ok(!JSON.stringify(restored).includes("existing"));
});

test("private briefing keeps a bounded inbox with monotone IDs across multiple days and a daytime quiet window", () => {
  const state = create_briefing_state();
  Object.assign(state.settings, { enabled: true, quiet_start: "08:30", quiet_end: "09:00" });
  for (let i = 0; i < 40; i++) {
    const at = sunday + i * 86400000;
    record_briefing_check(state, at + 509 * minute, []);
    record_briefing_check(state, at + 510 * minute, []);
    assert.deepEqual(state.deferred, ["morning"]);
    record_briefing_check(state, at + 540 * minute, []);
    assert.equal(state.notices.at(-1)?.kind, "morning");
  }
  assert.equal(briefing_state.parse(state).notices.length, 64);
  assert.ok(state.latest > 64);
});

test("private briefing resumes a legacy quiet slot and feedback deadline", () => {
  const watch = { kind: "watch", session_ref: "A", reminder_topic: "candle_close:BTC", title: "Close", detail: "Sample" };
  const key = update(JSON.stringify([watch.session_ref, watch.kind, watch.reminder_topic]));
  const release = sunday + (2 * 1440 + 420) * minute;
  const initial = create_briefing_state();
  const state = briefing_state.parse({ ...initial, settings: { ...initial.settings, enabled: true, morning: "06:58" },
    checked_at_ms: sunday + 418 * minute, deferred: ["morning"], reduced: { [key]: release + 2 * minute } });
  const view = { items: [watch], more: false };
  record_briefing_check(state, release - minute, [], { items: [], more: false });
  const restored = briefing_state.parse(JSON.parse(JSON.stringify(state)));
  record_briefing_check(restored, release, [], { items: [], more: false });
  assert.match(get_briefing_inbox(restored).notices[0]!.summary, /早间简报 3 次 · 晚间回顾 2 次 · 周复盘 1 次/);
  record_briefing_check(restored, release + minute, [update("suppressed")], view);
  assert.equal(restored.notices.length, 1);
  record_briefing_check(restored, release + 2 * minute, [update("after deadline")], view);
  assert.deepEqual(restored.notices.map(n => n.kind), ["catchup", "update"]);
});

test("only matching authorized evidence survives restart, expiry, replacement and revocation", () => {
  const state = create_briefing_state();
  state.settings.enabled = true;
  const account = { kind: "account", incomplete: true, session_ref: "A", title: "测试账户", detail: "部分可见 · 3 条持仓" };
  const review = { kind: "review", session_ref: "B", title: "原计划", detail: "轮次记录" };
  const event = update("ended");
  const view = { items: [account, review], more: true };
  record_briefing_check(state, sunday + 509 * minute, [null], { items: [account], more: false });
  record_briefing_check(state, sunday + 510 * minute, [null, event], view);
  record_briefing_check(state, sunday + 1230 * minute, [null, event], view);
  const restored = briefing_state.parse(JSON.parse(JSON.stringify(state)));
  assert.doesNotMatch(JSON.stringify(restored), /原计划|持仓|测试账户/);
  const inbox = get_briefing_inbox(restored, view, [null, event]);
  const [weekly, evening, progress, morning] = inbox.notices.map(n => n.summary);
  assert.match(weekly!, /近七天可复核结束轮次 1.*\n来源 2 · 原计划/);
  assert.match(evening!, /研究及分析.*\n来源 2 · 原计划/);
  assert.match(morning!, /3 条持仓.*\n仅部分来源可复核\n账户观察缺失或不完整.*\n.*？/);
  assert.match(progress!, /本次新增 1.*\n来源 2 · 原计划/);
  assert.doesNotMatch(progress!, /测试账户/);
  assert.doesNotMatch(JSON.stringify(inbox), /[a-f0-9]{64}/);
  const changed = { items: [{ ...account, detail: "观察已过期" }, { ...review, title: "新计划" }], more: false };
  const unavailable = get_briefing_inbox(restored, changed, [null, update("other")]);
  assert.doesNotMatch(JSON.stringify(unavailable), /持仓|测试账户|原计划|新计划/);
  assert.ok(get_briefing_inbox(restored, { items: [], more: false }).notices.every(n => n.summary.includes("无法复核")));
  delete restored.notices[0]!.sources;
  assert.match(get_briefing_inbox(restored, view, [null, event]).notices.at(-1)!.summary, /历史通知/);
});

test("frequency feedback respects scope, revocation and importance without duplicating backlog", () => {
  const state = create_briefing_state();
  state.settings.enabled = true;
  const at = sunday + 600 * minute;
  const first = { kind: "watch", session_ref: "A", reminder_topic: "price_cross:BTC", title: "First", detail: "Sample" };
  const second = { ...first, session_ref: "B", title: "Second" };
  const pair = { items: [first, second], more: false };
  const events = [update("first"), update("second")];
  record_briefing_check(state, at, []);
  record_briefing_check(state, at + minute, events, pair);
  const revoked = { items: [second], more: false };
  const remaining = get_briefing_inbox(state, revoked, [events[1]!]).notices[0]!;
  assert.partialDeepStrictEqual(remaining, { source_indices: [0] });
  assert.doesNotMatch(remaining.summary, /First/);
  assert.equal(record_briefing_feedback(state, 1, "irrelevant", at + minute, revoked, [events[1]!]), false);
  assert.equal(record_briefing_feedback(state, 1, "irrelevant", at + minute, pair, events), true);
  const view = { items: [first, second, { ...first, reminder_topic: "price_cross:ETH" }, { ...second, muted: true },
    { ...first, stage: "invalidated" }, { ...first, kind: "execution" }, { ...first, kind: "discussion_timer" }], more: false };
  const next = view.items.map((_, i) => update(`change-${i}`));
  record_briefing_check(state, at + 2 * minute, next, view);
  record_briefing_check(state, at + 3 * minute, next, view);
  assert.equal(state.latest, 5);
  const inbox = get_briefing_inbox(state, view, next);
  assert.partialDeepStrictEqual(inbox.notices.slice(0, 4), [{ important: true, source_indices: [6] },
    { important: true, source_indices: [5] }, { important: true, source_indices: [4] }, { source_indices: [1, 2] }]);
  assert.doesNotMatch(JSON.stringify(state), /BTC|ETH|Sample|First|Second/);
  record_briefing_check(state, at + 3 * 86400000, [update("ordinary"), update("important")],
    { items: [first, { ...second, kind: "execution" }], more: false });
  assert.deepEqual(state.notices.slice(5).map(n => [n.kind, n.important]), [["catchup", undefined], ["update", true]]);
});

test("quiet hours can show important changes once before releasing ordinary changes", () => {
  const state = create_briefing_state();
  Object.assign(state.settings, { enabled: true, quiet_important: true });
  const risk = { kind: "account", stage: "stale", incomplete: true, title: "风险", detail: "旧观察", session_ref: "A" };
  const watch = { kind: "watch", title: "研究待办", detail: "样本", session_ref: "B" };
  const pending = { items: [risk, watch, { ...watch, muted: true }], more: false };
  const events = [update("stale"), update("watch"), update("muted")];
  record_briefing_check(state, sunday, [], { items: [], more: false });
  record_briefing_check(state, sunday + minute, events, pending);
  assert.deepEqual(state.pending, [events[1]]);
  assert.deepEqual(state.notices.map(n => [n.kind, n.important]), [["update", true]]);
  const restored = briefing_state.parse(JSON.parse(JSON.stringify(state)));
  record_briefing_check(restored, sunday + 2 * minute, events, pending);
  record_briefing_check(restored, sunday + 420 * minute, events, pending);
  assert.deepEqual(get_briefing_inbox(restored, pending, events).notices.map(n => "source_indices" in n ? n.source_indices : undefined), [[1], [0]]);
  const after = { items: [risk, watch], more: false };
  const next = [update("new-risk"), update("new-watch")];
  record_briefing_check(restored, sunday + (3 * 1440 + 421) * minute, next, after);
  assert.deepEqual(get_briefing_inbox(restored, after, next).notices.slice(0, 2).map(n => [n.kind, "source_indices" in n ? n.source_indices : undefined]),
    [["update", [0]], ["catchup", [1]]]);
});

test("revoked deferred updates and disabled progress reminders do not surface later", () => {
  const state = create_briefing_state();
  state.settings.enabled = true;
  record_briefing_check(state, sunday, []);
  record_briefing_check(state, sunday + minute, [update("gone")]);
  record_briefing_check(state, sunday + 420 * minute, []);
  state.settings.updates = false;
  record_briefing_check(state, sunday + 421 * minute, [update("muted")]);
  state.settings.updates = true;
  record_briefing_check(state, sunday + 422 * minute, [update("muted")]);
  assert.deepEqual(state.notices, []);
});

test("Core Today enforces local authentication, CAS, offline catch-up and explicit read without an Agent", { timeout: 30000 }, async t => {
  const f = await create_core_fixture_for_tests(t);
  const path = "/v1/personal/today";
  const file = `${f.db}.briefings.json`;
  async function start() {
    const proc = f.launch();
    await Promise.race([wait_for_for_tests(() => proc.stdout.includes('"kind":"core_ready"'), 7000),
      proc.finished.then(result => { throw Error(`Core exited before ready (${result.status}) ${result.stderr.replaceAll(f.token, "[redacted]").slice(0, 750)}`); })]);
    return proc;
  }
  const first = await start();
  const post = (body: object) => f.api(path, { method: "POST", body });
  const get = async () => {
    const response = await f.api(path);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    return await response.json() as ReturnType<typeof get_briefing_inbox> & { items: unknown[] };
  };
  assert.equal((await f.api(path, { authorized: false })).status, 401);
  assert.equal((await f.api(`${path}?session_ref=x`)).status, 400);
  const baseline = await get();
  assert.deepEqual(baseline.items, []);
  assert.equal(baseline.checked_at_ms, null);
  assert.equal(existsSync(file), false);
  const settings = { ...baseline.settings, enabled: true, quiet_start: "00:00", quiet_end: "00:00" };
  const edit = { action: "configure", revision: 0, settings };
  assert.equal((await post({ ...edit, settings: { ...settings, evening: "24:00" } })).status, 400);
  assert.deepEqual((await Promise.all([post(edit), post(edit)])).map(r => r.status).sort(), [200, 409]);
  assert.equal((await get()).revision, 1);
  first.child.kill("SIGTERM");
  assert.equal((await first.finished).status, 0);
  const state = briefing_state.parse(JSON.parse(readFileSync(file, "utf8")));
  state.checked_at_ms = Date.now() - 3 * 86400000;
  writeFileSync(file, JSON.stringify(state));
  const second = await start();
  await wait_for_for_tests(() => readFileSync(file, "utf8").includes("catchup"));
  const after = await get();
  assert.deepEqual(after.notices.map(n => n.kind), ["catchup"]);
  assert.equal(after.through, 0);
  const feedback = { action: "feedback", id: 1, feedback: "useful" };
  assert.equal((await post({ ...feedback, id: 9 })).status, 409);
  assert.equal((await post({ ...feedback, feedback: "unknown" })).status, 400);
  assert.equal((await post(feedback)).status, 200);
  assert.equal((await get()).through, 0);
  after.notices[0]!.feedback = "useful";
  assert.equal((await post({ action: "read", through: 2 })).status, 409);
  assert.equal((await post({ action: "read", through: 1 })).status, 200);
  assert.equal((await post({ action: "read", through: 0 })).status, 200);
  second.child.kill("SIGTERM");
  assert.equal((await second.finished).status, 0);
  await start();
  const restored = await get();
  assert.equal(restored.through, 1);
  assert.deepEqual(restored.notices, after.notices);
  assert.equal((await post({ ...edit, revision: 1, settings: baseline.settings })).status, 200);
  assert.equal((await get()).checked_at_ms, null);
});

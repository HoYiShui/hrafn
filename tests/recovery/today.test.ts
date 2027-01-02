import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { z } from "zod";
import { briefing_state, create_briefing_state, get_briefing_inbox, record_briefing_check, record_briefing_feedback,
  undo_briefing_feedback } from "../../src/runtime/briefings.js";
import { create_core_fixture_for_tests, wait_for_for_tests } from "../scenarios/core-fixture.js";

const update = (text: string) => createHash("sha256").update(text).digest("hex");
const sunday = Date.UTC(2026, 11, 26, 16);
const minute = 60000;

test("a saved evidence notice keeps its original message when Today distinguishes corrections from counterevidence", () => {
  const state = create_briefing_state();
  state.settings.proactive = true;
  state.settings.quiet_start = state.settings.quiet_end;
  const item = { kind: "evidence", session_ref: randomUUID(), message_ref: randomUUID(),
    detail: "2026-12-26T16:00:00.000Z · 回到原会话核对依据", title: "BTC · 证据变化 · 请复核相关观察" };
  const event = update(`follow:${item.message_ref}`);
  state.checked_at_ms = sunday;
  state.known = [event];
  state.latest = 1;
  state.notices.push({ id: 1, kind: "update", important: true, created_at_ms: sunday,
    sources: [update(JSON.stringify([event, item.kind, item.session_ref, null, null, item.title, item.detail]))] });
  const saved = briefing_state.parse(JSON.parse(JSON.stringify(state)));
  const view = { items: [{ ...item, title: "BTC · 证据变化 · 证据已更正" }], more: false };
  record_briefing_check(saved, sunday + minute, [event], view);
  assert.equal(saved.notices.length, 1);
  const [notice] = get_briefing_inbox(saved, view, [event]).notices;
  assert.match(notice!.summary, /证据已更正/u);
  assert.ok(record_briefing_feedback(saved, 1, "useful", sunday + minute, view, [event]));
  const other = update(`follow:${randomUUID()}`);
  assert.doesNotMatch(get_briefing_inbox(saved, view, [other]).notices[0]!.summary, /证据已更正/u);
  assert.equal(record_briefing_feedback(saved, 1, "irrelevant", sunday + minute, view, [other]), false);
});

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

test("private briefings keep simultaneous schedule types when no other slot was missed", () => {
  const state = create_briefing_state();
  Object.assign(state.settings, { enabled: true, morning: "20:30", evening: "20:30" });
  record_briefing_check(state, sunday + 1230 * minute - 1, []);
  record_briefing_check(state, sunday + 1230 * minute, []);
  assert.deepEqual(state.notices.map(n => n.kind), ["morning", "evening", "weekly"]);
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

test("legacy briefings retain identified Watch evidence and hide unbound Watch snapshots", () => {
  const settings = { ...create_briefing_state().settings, enabled: true };
  const at = sunday + 510 * minute;
  const waiting = { kind: "watch", session_ref: "A", watch_ref: "waiting", watch_revision: 2,
    title: "Daily close", detail: "No sample" };
  const triggered = { ...waiting, watch_ref: "triggered", detail: "Close: 101" };
  const event = update("original Watch sample");
  const legacy_source = (item: typeof waiting, receipt: string | null) =>
    update(JSON.stringify([receipt, item.kind, item.session_ref, null, null, item.title, item.detail]));
  const state = briefing_state.parse({ ...create_briefing_state(), settings, checked_at_ms: at, latest: 2, through: 2,
    notices: [{ id: 1, kind: "morning", created_at_ms: at, sources: [legacy_source(waiting, null), legacy_source(triggered, event)],
      feedback: "useful", feedback_revision: 1 },
    { id: 2, kind: "update", created_at_ms: at, sources: [legacy_source(triggered, event)], feedback: "useful", feedback_revision: 1 }] });
  const restored = get_briefing_inbox(state, { items: [waiting, triggered], more: false }, [null, event]);
  assert.equal(restored.through, 2);
  assert.partialDeepStrictEqual(restored.notices, [{ id: 2, source_indices: [1], feedback: "useful", feedback_available: true },
    { id: 1, source_indices: [1], feedback: "useful" }]);
  assert.match(restored.notices[1]!.summary, /仅部分来源可复核/);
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

test("undoing old feedback preserves the newer reduction in that scope", () => {
  const state = create_briefing_state();
  Object.assign(state.settings, { proactive: true, quiet_end: state.settings.quiet_start });
  const at = sunday + 601 * minute;
  const clock_day = 1440 * minute;
  const item = { kind: "watch", session_ref: "A", reminder_topic: "candle_close:BTC", title: "Close" };
  const view = { items: [{ ...item, detail: "Original sample" }, { ...item, detail: "Later sample" }], more: false };
  const events = [update("first"), update("later")];
  record_briefing_check(state, at - minute, [], { items: [], more: false });
  record_briefing_check(state, at, events.slice(0, 1), { ...view, items: view.items.slice(0, 1) });
  assert.equal(record_briefing_feedback(state, 1, "irrelevant", at, view, events), true);
  record_briefing_check(state, at + clock_day, events, view);
  assert.equal(record_briefing_feedback(state, 2, "irrelevant", at + clock_day, view, events), true);
  assert.equal(record_briefing_feedback(state, 2, "irrelevant", at + clock_day + minute, view, events), true);
  assert.equal(state.notices.find(n => n.id === 2)?.feedback_revision, 1);
  const restored = briefing_state.parse(JSON.parse(JSON.stringify(state)));
  assert.equal(undo_briefing_feedback(restored, 1, 1), true);
  assert.equal(undo_briefing_feedback(restored, 1, 1), false);
  const next_events = [update("new sample"), ...events];
  const next_view = { ...view, items: [{ ...item, detail: "New sample" }, ...view.items] };
  record_briefing_check(restored, at + clock_day + 2 * minute, next_events, next_view);
  assert.equal(restored.latest, 2);
  assert.equal(undo_briefing_feedback(restored, 2, 1), true);
  record_briefing_check(restored, at + clock_day + 3 * minute, [update("new event"), ...events], next_view);
  assert.equal(restored.latest, 3);
  assert.equal(record_briefing_feedback(restored, 2, "irrelevant", at + clock_day + 4 * minute, view, events), true);
  assert.equal(restored.notices.find(n => n.id === 2)?.feedback_revision, 3);
  assert.equal(undo_briefing_feedback(restored, 2, 1), false);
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
  after.notices[0]!.feedback_revision = 1;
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

const legacy_core_entry = process.env.HRAFN_LEGACY_CORE_ENTRY;
if (legacy_core_entry) {
  test("Core Today recovers after downgrade without replacing feedback or newer user input", { timeout: 45000 }, async t => {
    const f = await create_core_fixture_for_tests(t);
    const today = "/v1/personal/today";
    const file = `${f.db}.briefings.json`;
    const state = create_briefing_state();
    state.latest = 2;
    state.notices = [
      { id: 1, kind: "morning", created_at_ms: Date.now() - 1000, sources: [] },
      { id: 2, kind: "evening", created_at_ms: Date.now(), sources: [] },
    ];
    writeFileSync(file, JSON.stringify(state), { flag: "wx", mode: 0o600 });
    const start = (entry = "src/bootstrap/role-process.ts") => f.start({}, entry);
    async function stop(proc: Awaited<ReturnType<typeof start>>) {
      proc.child.kill("SIGTERM");
      const { status, signal } = await proc.finished;
      assert.deepEqual({ status, signal }, { status: 0, signal: null });
    }
    const post_today = (body: object) => f.api(today, { method: "POST", body });
    const get_today = async () => {
      const response = await f.api(today);
      assert.equal(response.status, 200);
      return await response.json() as ReturnType<typeof get_briefing_inbox>;
    };
    const original = await start(legacy_core_entry);
    assert.equal((await post_today({ action: "feedback", id: 1, feedback: "useful" })).status, 200);
    assert.partialDeepStrictEqual((await get_today()).notices[1], { id: 1, feedback: "useful" });
    assert.equal((await get_today()).notices[1]?.feedback_revision, undefined);
    await stop(original);

    const upgraded = await start();
    assert.equal((await post_today({ action: "feedback", id: 2, feedback: "irrelevant" })).status, 200);
    assert.equal((await post_today({ action: "read", through: 2 })).status, 200);
    const before = await get_today();
    assert.partialDeepStrictEqual(before.notices[0], { id: 2, feedback: "irrelevant", feedback_revision: 1 });
    await stop(upgraded);
    const saved = readFileSync(file);

    const fallback = process.env.HRAFN_COMPAT_CORE_ENTRY;
    if (fallback) {
      const compatible = await start(fallback);
      assert.deepEqual((await get_today()).notices, before.notices);
      assert.equal((await get_today()).through, before.through);
      assert.equal((await post_today({ action: "undo_feedback", id: 2, feedback_revision: 2 })).status, 409);
      assert.equal((await post_today({ action: "read", through: 2 })).status, 200);
      await stop(compatible);
      assert.deepEqual(readFileSync(file), saved);
      t.diagnostic("compatible fallback: retained feedback and read position, accepted read, rejected stale undo");
    }
    const downgraded = await start(legacy_core_entry);
    for (const response of [await f.api(today), await post_today({ action: "read", through: 2 })]) {
      assert.equal(response.status, 503);
      assert.match(JSON.stringify(await response.json()), /BRIEFING_UNAVAILABLE/);
    }
    const created = await f.api("/v1/sessions", { method: "POST", id: "downgrade-session", body: { name: "Recovery drill" } });
    assert.equal(created.status, 200);
    const { session_ref } = z.object({ session_ref: z.uuid() }).parse(await created.json());
    const text = "Keep the user input accepted during downgrade";
    const input = await f.api(`/v1/messages?scope=session:${session_ref}`, { method: "POST", id: "downgrade-input", body: { text } });
    assert.equal(input.status, 201);
    const { event_ref } = z.object({ event_ref: z.uuid() }).parse(await input.json());
    await stop(downgraded);
    assert.deepEqual(readFileSync(file), saved);

    const recovered = await start();
    assert.equal((await get_today()).through, before.through);
    assert.deepEqual((await get_today()).notices, before.notices);
    const history = await f.api(`/v1/sessions/${session_ref}/messages?limit=10`);
    assert.equal(history.status, 200);
    assert.partialDeepStrictEqual(await history.json(), { session_ref, messages: [{ event_ref, text }] });
    assert.equal((await post_today({ action: "undo_feedback", id: 2, feedback_revision: 1 })).status, 200);
    assert.equal((await get_today()).notices[0]?.feedback, undefined);
    await stop(recovered);
    t.diagnostic(JSON.stringify({ legacy_before_upgrade: 200, downgraded_read: 503, downgraded_write: 503,
      briefing_bytes_preserved: true, new_input_preserved: true, recovered_read: 200, recovered_undo: 200 }));
  });
}

test("Core Today merges missed slots after a short overnight stop and a longer outage", { timeout: 45000 }, async t => {
  const f = await create_core_fixture_for_tests(t);
  const today = "/v1/personal/today";
  const file = `${f.db}.briefings.json`;
  const view = z.object({ checked_at_ms: z.int().nullable(), through: z.int(),
    items: z.array(z.object({ kind: z.string(), view_ref: z.uuid().optional(), stage: z.string().optional(),
      deadline_at_ms: z.int().optional() })),
    notices: z.array(z.object({ id: z.int(), kind: z.string(), summary: z.string(), source_index: z.int().optional(),
      important: z.boolean().optional(), feedback: z.string().optional(), feedback_available: z.boolean().optional() })) });
  const get = async () => view.parse(await (await f.api(today)).json());
  const post = (body: object, path = today) => f.api(path, { method: "POST", body, id: randomUUID() });
  const saved = () => briefing_state.parse(JSON.parse(readFileSync(file, "utf8")));
  const at = (date: string) => Date.parse(`${date}:00.000Z`);
  async function start_for_tests(date: string, check_on_start = true) {
    const now = at(date);
    // The SQLite worker sets execArgv explicitly, so reapply this test preload there.
    const clock = `
      import { createRequire, syncBuiltinESMExports } from 'node:module';
      import { mock } from 'node:test';
      import { isMainThread } from 'node:worker_threads';
      mock.timers.enable({ apis: ['Date'], now: ${now} });
      if (isMainThread) {
        const threads = createRequire(process.cwd() + '/package.json')('node:worker_threads');
        const Worker = threads.Worker;
        threads.Worker = class extends Worker {
          constructor(entry, options) {
            super(entry, { ...options, execArgv: [...(options?.execArgv ?? process.execArgv), '--import', import.meta.url] });
          }
        };
        syncBuiltinESMExports();
      }
    `;
    const proc = await f.start({ NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(clock)}` },
      "src/bootstrap/role-process.ts");
    if (check_on_start) await wait_for_for_tests(() => saved().checked_at_ms === now, 7000);
    return async () => {
      proc.child.kill("SIGTERM");
      assert.deepEqual({ status: (await proc.finished).status, signal: proc.child.signalCode }, { status: 0, signal: null });
    };
  }
  async function feedback_for_tests(id: number, feedback: "useful" | "irrelevant", status = 200) {
    assert.equal((await post({ action: "feedback", id, feedback })).status, status);
  }

  const stop = await start_for_tests("2026-05-03T08:00", false);
  const settings = { enabled: true, proactive: true, updates: true, quiet_important: true, system: false,
    morning: "08:30", evening: "20:30", weekly_day: 7, quiet_start: "23:00", quiet_end: "07:00", utc_offset: 0 };
  const configure = (revision: number) => post({ action: "configure", revision, settings });
  const session = z.object({ session_ref: z.uuid() }).parse(await (await post({ name: "Offline approval" }, "/v1/sessions")).json());
  const path = `/v1/sessions/${session.session_ref}`;
  const approval = z.object({ approve: z.object({ kind: z.string(), args: z.looseObject({}) }) });
  async function command_for_tests(body: object) {
    const response = await post(body, path);
    const result: unknown = await response.json();
    assert.equal(response.status, 200, JSON.stringify(result));
    return result;
  }
  const system = approval.parse(await command_for_tests({ kind: "system_version", content: { trading_logic: "Synthetic logic",
    entry_exit_conditions: "Synthetic conditions", position_management: "Synthetic management" } }));
  z.object({ version_ref: z.uuid() }).parse(await command_for_tests(system.approve));
  const arrangement = approval.parse(await command_for_tests({ kind: "arrangement",
    arrangement: { judgment: "Synthetic judgment", capital: "Synthetic capital", risk: "Synthetic risk" } }));
  const defer = { ...arrangement.approve, args: { ...arrangement.approve.args, decision: "defer" } };
  const { proposal_ref } = z.object({ proposal_ref: z.uuid(), state: z.literal("deferred") }).parse(await command_for_tests(defer));
  assert.equal((await configure(0)).status, 200);
  assert.equal(saved().checked_at_ms, at("2026-05-03T08:00"));
  const due_at_ms = at("2026-05-03T08:20");
  const timer = await command_for_tests({ kind: "discussion_timer", proposal_ref, due_at_ms,
    time_zone: "Asia/Shanghai", purpose: "Review the deferred arrangement" });
  const display = approval.safeParse(timer);
  assert.ok(display.success, JSON.stringify(z.looseObject({}).parse(timer).state) + " "
    + JSON.stringify(z.looseObject({}).parse(timer).reason));
  const { approve } = display.data;
  assert.equal(approve.kind, "record_timer_confirmation");
  const before = view.parse(await (await configure(1)).json());
  assert.deepEqual(before.items, [{ kind: "approval", stage: "due", view_ref: approve.args.view_ref, deadline_at_ms: due_at_ms }]);
  assert.partialDeepStrictEqual(before.notices, [{ id: 1, kind: "update", important: true, source_index: 0 }]);
  assert.equal((await post({ action: "read", through: 1 })).status, 200);
  await stop();
  assert.equal(saved().latest, 1);

  const short_counts = { morning: 1, evening: 1, weekly: 1 };
  let stop_core = await start_for_tests("2026-05-04T00:10");
  const quiet = await get();
  assert.deepEqual(quiet.items, [{ ...before.items[0]!, stage: "expired" }]);
  assert.partialDeepStrictEqual(quiet.notices, [{ id: 2, kind: "update", important: true, source_index: 0 }, { id: 1, kind: "update" }]);
  assert.equal(quiet.notices[1]?.source_index, undefined);
  assert.equal(quiet.notices[1]?.feedback_available, false);
  assert.equal(quiet.through, 1);
  assert.deepEqual(saved().backlog, short_counts);
  assert.equal((await (await post(approve, path)).json() as { state: string }).state, "refused");
  await feedback_for_tests(1, "irrelevant", 409);
  await feedback_for_tests(2, "irrelevant");
  await stop_core();
  stop_core = await start_for_tests("2026-05-04T00:20");
  const restored = await get();
  assert.deepEqual(restored.notices, [{ ...quiet.notices[0], feedback: "irrelevant" }, quiet.notices[1]]);
  assert.deepEqual(saved().backlog, short_counts);
  assert.equal(saved().reduced, undefined);
  await stop_core();

  stop_core = await start_for_tests("2026-05-04T07:00");
  const released = await get();
  t.diagnostic(JSON.stringify({ short_recovery: released.notices.map(({ id, kind }) => [id, kind]), through: released.through,
    due_at_ms, expired_stage: released.items[0]?.stage }));
  assert.deepEqual(released.notices.map(({ id, kind }) => [id, kind]), [[3, "catchup"], [2, "update"], [1, "update"]]);
  assert.match(released.notices[0]!.summary, /早间简报 1 次 · 晚间回顾 1 次 · 周复盘 1 次/);
  assert.equal(released.notices[0]?.source_index, undefined);
  assert.deepEqual(saved().notices.at(-1)?.missed, short_counts);
  assert.equal(saved().backlog, undefined);
  assert.equal(released.through, 1);
  await feedback_for_tests(3, "useful");
  await stop_core();

  const long_counts = { morning: 8, evening: 8, weekly: 1 };
  stop_core = await start_for_tests("2026-05-12T00:10");
  const long_quiet = await get();
  assert.deepEqual(long_quiet.items, []);
  assert.equal(long_quiet.notices.length, 3);
  assert.equal(long_quiet.notices[1]?.source_index, undefined);
  await feedback_for_tests(2, "useful", 409);
  assert.deepEqual(saved().backlog, long_counts);
  await stop_core();
  stop_core = await start_for_tests("2026-05-12T07:00");
  const recovered = await get();
  assert.deepEqual(recovered.notices.map(({ id, kind }) => [id, kind]), [[4, "catchup"], [3, "catchup"], [2, "update"], [1, "update"]]);
  assert.match(recovered.notices[0]!.summary, /早间简报 8 次 · 晚间回顾 8 次 · 周复盘 1 次/);
  assert.deepEqual(saved().notices.at(-1)?.missed, long_counts);
  assert.equal(saved().backlog, undefined);
  assert.equal(recovered.notices[1]?.feedback, "useful");
  assert.equal(recovered.through, 1);
  assert.equal((await post({ action: "read", through: 4 })).status, 200);
  await stop_core();

  await start_for_tests("2026-05-12T07:01");
  assert.deepEqual(await get(), { ...recovered, through: 4, checked_at_ms: at("2026-05-12T07:01") });
  using db = new DatabaseSync(f.db, { readOnly: true });
  assert.equal(db.prepare("SELECT count(*) n FROM watches").get()?.n, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM order_attempts").get()?.n, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM outbox_messages WHERE target_snapshot_json<>'{\"channel\":\"http\"}'").get()?.n, 0);
  t.diagnostic(JSON.stringify({ long_recovery: recovered.notices.map(({ id, kind }) => [id, kind]), long_counts,
    retired_approvals: long_quiet.items.length, feedback_rejections: [1, 2], final_read_through: saved().through,
    watches: 0, order_attempts: 0, non_http_outbox: 0 }));
});

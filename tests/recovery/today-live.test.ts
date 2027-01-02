import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { z } from "zod";
import { briefing_state } from "../../src/runtime/briefings.js";
import { create_core_fixture_for_tests, wait_for_for_tests } from "../scenarios/core-fixture.js";
import { start_watch_today_native_for_tests } from "../scenarios/watch-today-native.js";

const minute = 60_000;
const today = "/v1/personal/today";
const view = briefing_state.pick({ settings: true, revision: true, checked_at_ms: true, through: true }).extend({
  items: z.array(z.looseObject({ kind: z.string(), view_ref: z.uuid().optional(), stage: z.string().optional(),
    deadline_at_ms: z.int().optional() })),
  notices: z.array(z.looseObject({ id: z.int(), kind: z.string(), summary: z.string(), source_index: z.int().optional(),
    important: z.boolean().optional(), feedback: z.string().optional(), feedback_available: z.boolean().optional() })),
}).strip();
const approval = z.object({ approve: z.object({ kind: z.string(), args: z.looseObject({}) }) });

const skip = process.env.HRAFN_LIVE_TODAY !== "1" && "set HRAFN_LIVE_TODAY=1 to wait for real schedule boundaries";
test("Core Today recovers two missed briefings on the natural clock", { skip, timeout: 330_000 }, async t => {
  const f = await create_core_fixture_for_tests(t);
  const saved = () => briefing_state.parse(JSON.parse(readFileSync(`${f.db}.briefings.json`, "utf8")));
  const log = (event: string, data: object) => t.diagnostic(
    JSON.stringify({ at: new Date().toISOString(), event, ...data }).replaceAll(f.token, "[redacted]"));
  const until = async (at: number) => { await setTimeout(Math.max(0, at - Date.now())); };

  async function start_core_for_tests() {
    const proc = f.launch({}, "src/bootstrap/role-process.ts");
    await wait_for_for_tests(() => proc.stdout.includes('"kind":"core_ready"'), 20_000);
    log("core_ready", { pid: proc.child.pid, port: f.port, stdout: proc.stdout });
    return async (sent: "SIGTERM" | "SIGKILL" = "SIGTERM") => {
      const pid = proc.child.pid;
      assert.equal(proc.child.kill(sent), true);
      const { status, signal, stderr } = await proc.finished;
      log("core_stopped", { pid, sent, status, signal, stderr });
      assert.deepEqual({ status, signal }, sent === "SIGKILL" ? { status: null, signal: sent } : { status: 0, signal: null });
    };
  }

  async function request_for_tests(path: string, body?: object, expected = 200) {
    const response = await f.api(path, body === undefined ? {} : { method: "POST", body, id: randomUUID() });
    const result: unknown = await response.json();
    log("http", { method: body === undefined ? "GET" : "POST", path, action: body, status: response.status, body: result });
    assert.equal(response.status, expected);
    if (path === today && expected === 200) assert.equal(response.headers.get("cache-control"), "no-store");
    return result;
  }

  let stop = await start_core_for_tests();
  const initial = view.parse(await request_for_tests(today));
  assert.equal(initial.checked_at_ms, null);
  assert.deepEqual(initial.notices, []);
  const { session_ref } = z.object({ session_ref: z.uuid() }).parse(await request_for_tests("/v1/sessions", { name: "Briefing live approval" }));
  const path = `/v1/sessions/${session_ref}`;
  const system = approval.parse(await request_for_tests(path, { kind: "system_version", content: {
    trading_logic: "Isolated draft", entry_exit_conditions: "No execution", position_management: "No account",
  } }));
  await request_for_tests(path, system.approve);
  const arrangement = approval.parse(await request_for_tests(path, { kind: "arrangement",
    arrangement: { judgment: "Revisit the proposal", capital: "No capital", risk: "No order" } }));
  const { proposal_ref } = z.object({ proposal_ref: z.uuid(), state: z.literal("deferred") }).parse(await request_for_tests(path,
    { ...arrangement.approve, args: { ...arrangement.approve.args, decision: "defer" } }));

  // Keep at least a full minute to create the timer and exit. Place its actual
  // expiry between the two missed slots. All boundaries use the stored offset.
  const now = Date.now();
  const quiet_start = Math.floor(now / minute) * minute;
  const morning = quiet_start + 2 * minute;
  const evening = morning + minute;
  const release = evening + minute;
  const due_at_ms = morning + 30_000;
  const local = (at: number) => new Date(at + initial.settings.utc_offset * minute);
  const time = (at: number) => local(at).toISOString().slice(11, 16);
  const settings = { ...initial.settings, enabled: true, proactive: true, updates: true, quiet_important: true, system: false,
    morning: time(morning), evening: time(evening), quiet_start: time(quiet_start), quiet_end: time(release),
    weekly_day: (local(release).getUTCDay() + 2) % 7 + 1 };
  log("schedule", { settings, quiet_start, morning, due_at_ms, evening, release });
  const { approve } = approval.parse(await request_for_tests(path, { kind: "discussion_timer", proposal_ref, due_at_ms,
    time_zone: "Asia/Shanghai", purpose: "Review the deferred arrangement" }));
  assert.equal(approve.kind, "record_timer_confirmation");
  const before = view.parse(await request_for_tests(today, { action: "configure", revision: initial.revision, settings }));
  assert.partialDeepStrictEqual(before.items, [{ kind: "approval", view_ref: approve.args.view_ref, stage: "due", deadline_at_ms: due_at_ms }]);
  assert.partialDeepStrictEqual(before.notices, [{ id: 1, kind: "update", important: true, source_index: 0 }]);
  await request_for_tests(today, { action: "read", through: 1 });
  const frames = process.env.HRAFN_LIVE_TODAY_FRAMES;
  let closed_desktop_pid: number | undefined;
  if (frames) {
    const desktop = start_watch_today_native_for_tests(t, f, join(frames, "before-core-stop"));
    const screen = await desktop.open_today();
    assert.deepEqual(screen.today.notices, [[1, null, [0]]]);
    assert.equal(screen.today.through, 1);
    closed_desktop_pid = desktop.pid;
    assert.ok(closed_desktop_pid && screen.window_id > 0);
    await desktop.inspect("shot,before-core-stop");
    await desktop.stop();
    log("metal_closed_before_core_stop", { pid: closed_desktop_pid, window_id: screen.window_id, status: 0, today: screen.today });
  }
  await stop("SIGKILL");
  const stopped = saved();
  log("stopped_state", { checked_at_ms: stopped.checked_at_ms, through: stopped.through, latest: stopped.latest });
  assert.ok(Date.now() < morning && stopped.checked_at_ms !== null && stopped.checked_at_ms < morning);

  await until(evening + 1_000);
  await assert.rejects(f.api(today), error => (error as ErrorOptions).cause instanceof Error &&
    ((error as ErrorOptions).cause as NodeJS.ErrnoException).code === "ECONNREFUSED");
  assert.deepEqual(saved(), stopped);
  log("offline_after_both_slots", { port: f.port, http_error: "ECONNREFUSED", persisted_state_unchanged: true });
  stop = await start_core_for_tests();
  await wait_for_for_tests(() => saved().checked_at_ms! >= evening, 8_000);
  const quiet = view.parse(await request_for_tests(today));
  assert.ok(Date.now() < release && quiet.checked_at_ms !== null && quiet.checked_at_ms < release);
  assert.partialDeepStrictEqual(quiet.items, [{ kind: "approval", view_ref: approve.args.view_ref, stage: "expired", deadline_at_ms: due_at_ms }]);
  assert.deepEqual(quiet.notices.map(({ id, kind, important }) => [id, kind, important]), [[2, "update", true], [1, "update", true]]);
  assert.equal(quiet.notices[0]?.source_index, 0);
  assert.equal(quiet.notices[1]?.source_index, undefined);
  assert.equal(quiet.through, 1);
  const counts = { morning: 1, evening: 1, weekly: 0 };
  const pending = saved();
  log("quiet_state", { checked_at_ms: pending.checked_at_ms, latest: pending.latest, backlog: pending.backlog, deferred: pending.deferred });
  assert.deepEqual(pending.backlog, counts);
  assert.deepEqual(pending.deferred, ["catchup"]);
  await request_for_tests(today, { action: "feedback", id: 1, feedback: "irrelevant" }, 409);
  await request_for_tests(today, { action: "feedback", id: 2, feedback: "irrelevant" });

  const native = frames ? start_watch_today_native_for_tests(t, f, frames) : undefined;
  let idle: { pid: number | undefined; window_id: number; since: number } | undefined;
  if (native) {
    assert.notEqual(native.pid, closed_desktop_pid);
    if (process.env.HRAFN_LIVE_TODAY_CU === "1") {
      await native.until(s => s.ready && s.personal !== null, "Native window ready for Computer Use");
      const snapshot = spawnSync("alma", ["cu", "get_app_state", String(native.pid)], { encoding: "utf8", timeout: 8000 });
      log("computer_use_hrafn", { pid: native.pid, status: snapshot.status, stdout: snapshot.stdout, stderr: snapshot.stderr });
    }
    await native.open_today();
    const screen = await native.inspect("shot,quiet-important");
    assert.deepEqual(screen.today.notices, [[2, "irrelevant", [0]], [1, null, []]]);
    assert.equal(screen.today.through, 1);
    assert.ok(screen.today.open && screen.today.controls.includes("today-close"));
    assert.ok(native.pid && screen.window_id > 0 && Date.now() < release);
    idle = { pid: native.pid, window_id: screen.window_id, since: performance.now() };
    log("metal_quiet", { pid: idle.pid, window_id: idle.window_id, today: screen.today });
  }

  // GET is read-only. Wait for the regular Core heartbeat to release the card.
  await until(release);
  await wait_for_for_tests(() => saved().checked_at_ms! >= release, 36_000);
  const released = view.parse(await request_for_tests(today));
  const catchup = released.notices[0]!;
  assert.deepEqual(released.notices.map(({ id, kind }) => [id, kind]), [[3, "catchup"], [2, "update"], [1, "update"]]);
  assert.match(catchup.summary, /早间简报 1 次 · 晚间回顾 1 次/);
  assert.equal(catchup.source_index, undefined);
  assert.equal(released.notices[1]?.feedback, "irrelevant");
  assert.equal(released.through, 1);
  const saved_release = saved();
  log("released_state", { checked_at_ms: saved_release.checked_at_ms, latest: saved_release.latest,
    deferred: saved_release.deferred, notice: saved_release.notices.at(-1) });
  assert.deepEqual(saved_release.notices.at(-1)?.missed, counts);
  assert.equal(saved_release.backlog, undefined);
  assert.deepEqual(saved_release.deferred, []);
  if (native) {
    assert.ok(idle);
    await setTimeout(Math.max(0, 30_001 - (performance.now() - idle.since)));
    const idle_ms = performance.now() - idle.since;
    assert.ok(idle_ms > 30_000, `Native window must be idle longer than one Core heartbeat (${idle_ms}ms)`);
    const screen = await native.until(s => s.today.open && s.today.notices?.[0]?.[0] === 3 &&
      s.today.controls.includes("today-close"), "Catchup painted in the idle Today panel");
    assert.equal(native.pid, idle.pid);
    assert.equal(screen.window_id, idle.window_id);
    log("metal_released", { pid: native.pid, window_id: screen.window_id, idle_ms, today: screen.today });
    assert.deepEqual(screen.today.notices, [[3, null, []], [2, "irrelevant", [0]], [1, null, []]]);
    assert.equal(screen.today.through, 1);
    await native.inspect("shot,released-catchup");
    await native.show_controls("today-useful-3");
    await native.inspect("button,today-useful-3");
    await native.until(s => s.today.notices?.[0]?.[1] === "useful", "Feedback from Core");
    await native.inspect("scroll,520,280,240");
    await native.show_controls("today-read");
    await native.inspect("button,today-read");
    await wait_for_for_tests(() => saved().through === 3);
    await native.until(s => s.today.open && s.today.through === 3, "Read cursor from Core");
    const saved_screen = await native.inspect("no-button,today-read", "shot,feedback-and-read");
    assert.equal(native.pid, idle.pid);
    assert.equal(saved_screen.window_id, idle.window_id);
    assert.equal(saved_screen.today.notices?.[0]?.[1], "useful");
    log("metal_feedback_and_read", { pid: native.pid, window_id: saved_screen.window_id, today: saved_screen.today });
  } else {
    await request_for_tests(today, { action: "feedback", id: 3, feedback: "useful" });
    await request_for_tests(today, { action: "read", through: 3 });
  }
  const feedback = view.parse(await request_for_tests(today));
  assert.equal(feedback.notices[0]?.feedback, "useful");
  assert.equal(feedback.through, 3);
  await stop();

  stop = await start_core_for_tests();
  await wait_for_for_tests(() => saved().checked_at_ms! > released.checked_at_ms!, 8_000);
  const restored = view.parse(await request_for_tests(today));
  assert.deepEqual(restored.notices, feedback.notices);
  assert.deepEqual(restored.items, released.items);
  assert.equal(restored.through, 3);
  if (native) {
    await native.restart();
    const screen = await native.open_today();
    assert.ok(idle && native.pid && native.pid !== idle.pid);
    assert.deepEqual(screen.today.notices, [[3, "useful", []], [2, "irrelevant", [0]], [1, null, []]]);
    assert.equal(screen.today.through, 3);
    await native.inspect("no-button,today-read", "shot,feedback-and-read-restored");
    log("metal_restored", { pid: native.pid, window_id: screen.window_id, today: screen.today });
    await native.stop();
  }
  await stop();
  using db = new DatabaseSync(f.db, { readOnly: true });
  const watches = db.prepare("SELECT count(*) n FROM watches").get()?.n;
  const order_attempts = db.prepare("SELECT count(*) n FROM order_attempts").get()?.n;
  const non_http_outbox = db.prepare("SELECT count(*) n FROM outbox_messages WHERE target_snapshot_json<>'{\"channel\":\"http\"}'").get()?.n;
  log("sqlite", { watches, order_attempts, non_http_outbox });
  assert.deepEqual({ watches, order_attempts, non_http_outbox }, { watches: 0, order_attempts: 0, non_http_outbox: 0 });
});

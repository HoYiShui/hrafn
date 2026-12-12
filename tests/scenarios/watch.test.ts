import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { z } from "zod";
import { create_core_fixture_for_tests, wait_for_for_tests } from "./core-fixture.js";

const root = "/v1/sessions";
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
    condition: "下探收回", purpose: "讨论止盈", trigger: { kind: "mark_replay" } };
  const db = new DatabaseSync(f.db, { readOnly: true });
  t.after(() => db.close());
  const watch = (id: string) => db.prepare("SELECT * FROM watches WHERE id=?").get(id);
  return { ...f, core, post, session_ref, url, draft, db, watch };
}

test("core recovers an overdue timer and a review once without opening an order", async t => {
  const f = await setup_for_tests(t);
  const { db, post, draft, watch } = f;
  const proposal_ref = await defer_for_tests(post);
  const due_at_ms = Date.now() + 1200;
  const display = await post({ kind: "discussion_timer", proposal_ref, time_zone: "UTC", due_at_ms, purpose: "复议原安排" });
  const timer = await post(z.looseObject({}).parse(display.approve));
  const review = { ...draft, trigger: { kind: "review", due_at_ms } };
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
    assert.match(String(event.text), /分析暂停/);
    assert.equal(watch(String(event.id))?.trigger_generation, 1);
  }
  assert.equal(watch(cancelled)?.trigger_generation, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM order_attempts").get()?.n, 0);
});

const register = (draft: object) => ({ kind: "register_watch", args: { kind: "create", draft } });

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

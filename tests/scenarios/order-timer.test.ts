import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { z } from "zod";
import { create_core_fixture_for_tests, wait_for_for_tests } from "./core-fixture.js";

const system = { kind: "system_version", content: { trading_logic: "synthetic", entry_exit_conditions: "synthetic",
  position_management: "synthetic" } };
const display = z.object({ state: z.literal("presented"), text: z.string(),
  approve: z.object({ kind: z.string(), args: z.looseObject({ view_ref: z.uuid() }) }) });
const order_display = display.extend({ proposal_ref: z.uuid(), approve: z.object({ kind: z.literal("record_order_confirmation"),
  args: z.object({ view_ref: z.uuid(), item_refs: z.tuple([z.uuid(), z.uuid()]), decision: z.literal("approve") }) }) });
type OrderDisplay = z.infer<typeof order_display>;

async function setup_for_tests(t: TestContext) {
  const app = await create_core_fixture_for_tests(t);
  await app.start();
  async function send(path: string, body: object, id: string = randomUUID()) {
    const response = await app.api(path, { method: "POST", id, body });
    const result = z.looseObject({}).parse(await response.json());
    assert.equal(response.status, 200, JSON.stringify(result));
    return result;
  }
  const session_ref = z.uuid().parse((await send("/v1/sessions", { name: "Order timer replay" })).session_ref);
  const post = (body: object, id?: string) => send(`/v1/sessions/${session_ref}`, body, id);
  const version = z.uuid().parse((await post(display.parse(await post(system)).approve)).version_ref);
  const binding_ref = z.uuid().parse((await post(display.parse(await post({ kind: "account_bind", account_ref: "demo-open" })).approve)).binding_ref);
  const order = (market: string, side = "buy", system_version_ref = version) => ({ action: "place", account_ref: "demo-open",
    binding_ref, system_version_ref, market, side, position_effect: "reduce", quantity: { kind: "absolute", quantity: "0.125", unit: "base" },
    method: { kind: "market" }, protections: [], account_impact: "未知" });
  const first = order_display.parse(await post({ kind: "order", items: [order("BTC"), order("ETH")] }));
  const decide = (view: OrderDisplay, item_ref: string, decision: string) => post({ kind: view.approve.kind,
    args: { view_ref: view.approve.args.view_ref, item_refs: [item_ref], decision } });
  const [btc, eth] = first.approve.args.item_refs;
  assert.equal((await decide(first, btc, "defer")).state, "deferred");
  const replace = async (old_item: string, retained: string, market: string) => order_display.parse(await post({
    kind: "replace_proposal_items", args: { proposal_ref: first.proposal_ref, expected_view_ref: first.approve.args.view_ref,
      retained_item_refs: [retained], replacements: [{ kind: "replace", old_item_refs: [old_item], new_items: [order(market, "sell")] }] },
  }));
  const request_timer = (due_at_ms: number) => post({ kind: "discussion_timer", proposal_ref: first.proposal_ref,
    due_at_ms, time_zone: "UTC", purpose: "复议合成 BTC" });
  const timer = async (due_at_ms: number) => {
    const result = await request_timer(due_at_ms);
    assert.equal(result.state, "presented", JSON.stringify(result));
    return display.parse(result);
  };
  const db = new DatabaseSync(app.db, { readOnly: true });
  t.after(() => db.close());
  const status = (ref: string) => db.prepare("SELECT status FROM proposal_items WHERE id=?").get(ref)?.status;
  const watch = (ref: string) => db.prepare("SELECT status,next_due_at,trigger_generation FROM watches WHERE id=?").get(ref);
  const follow_ups = () => db.prepare(`SELECT e.id,e.payload_json,json_extract(o.content_json,'$.text') text
    FROM inbox_events e JOIN outbox_messages o ON o.dedupe_key='follow:'||e.id WHERE e.source='core:follow'`).all();
  return { app, db, post, session_ref, version, first, btc, eth, decide, replace, request_timer, timer, status, watch, follow_ups };
}

test("a partial order deferral independently schedules a discussion and survives replacing ETH", async t => {
  const f = await setup_for_tests(t);
  assert.equal(f.status(f.btc), "deferred");
  assert.equal(f.status(f.eth), "proposed");
  const due_at_ms = Date.now() + 2000;
  const card = await f.timer(due_at_ms);
  const duplicate = await f.timer(due_at_ms);
  assert.equal(card.approve.kind, "record_timer_confirmation");
  assert.ok(card.text.includes(f.btc));
  assert.ok(!card.text.includes(f.eth));
  assert.equal(f.db.prepare("SELECT count(*) n FROM watches").get()?.n, 0);
  const request_id = randomUUID();
  const scheduled = await f.post(card.approve, request_id);
  assert.equal(scheduled.state, "scheduled");
  const watch_ref = z.uuid().parse(scheduled.watch_ref);
  assert.equal(f.watch(watch_ref)?.next_due_at, due_at_ms);
  assert.equal((await f.post(duplicate.approve)).reason, "invalid_timer");
  const updated = await f.replace(f.eth, f.btc, "ETH");
  const [btc, eth] = updated.approve.args.item_refs;
  assert.equal(btc, f.btc);
  assert.notEqual(eth, f.eth);
  assert.equal((await f.decide(f.first, f.btc, "approve")).reason, "stale_view");
  assert.deepEqual(await f.post(card.approve, request_id), scheduled);
  await wait_for_for_tests(() => f.watch(watch_ref)?.status === "completed");
  const follow_ups = f.follow_ups();
  assert.equal(follow_ups.length, 1);
  assert.equal(JSON.parse(String(follow_ups[0]?.payload_json)).watch_ref, watch_ref);
  t.diagnostic(String(follow_ups[0]?.text));
  assert.equal(follow_ups[0]?.text, `复议时间已到（UTC ${new Date(due_at_ms).toISOString()}）。复议合成 BTC。\n`
    + `预约涉及的提案项仍暂缓，交易须另行确认。\n/discuss ${follow_ups[0]?.id} <回复>`);
  assert.equal(f.watch(watch_ref)?.trigger_generation, 1);
  assert.equal(f.status(f.btc), "deferred");
  assert.equal(f.status(eth), "proposed");
  assert.equal(f.db.prepare("SELECT count(*) n FROM jobs WHERE kind='submit_order'").get()?.n, 0);
  assert.equal(f.db.prepare("SELECT count(*) n FROM order_attempts").get()?.n, 0);
});

test("a timer displayed before replacing ETH can still be independently confirmed", async t => {
  const f = await setup_for_tests(t);
  const card = await f.timer(Date.now() + 60_000);
  const updated = await f.replace(f.eth, f.btc, "ETH");
  assert.equal(updated.approve.args.item_refs[0], f.btc);
  assert.equal((await f.post(card.approve)).state, "scheduled");
});

for (const change of ["replace", "reject", "approve"] as const) {
  test(`the original BTC timer expires when BTC changes by ${change}, even with another deferral`, async t => {
    const f = await setup_for_tests(t);
    const card = await f.timer(Date.now() + 60_000);
    const pending = await f.timer(Date.now() + 60_000);
    const request_id = randomUUID();
    const scheduled = await f.post(card.approve, request_id);
    assert.equal(scheduled.state, "scheduled");
    const watch_ref = z.uuid().parse(scheduled.watch_ref);
    if (change === "replace") {
      const updated = await f.replace(f.btc, f.eth, "BTC");
      const [replacement] = updated.approve.args.item_refs;
      assert.notEqual(replacement, f.btc);
      assert.equal((await f.decide(updated, replacement, "defer")).state, "deferred");
    } else {
      assert.equal((await f.decide(f.first, f.eth, "defer")).state, "deferred");
      assert.equal((await f.decide(f.first, f.btc, change)).state, change === "reject" ? "rejected" : "approved");
    }
    await wait_for_for_tests(() => f.watch(watch_ref)?.status === "cancelled");
    assert.equal(f.watch(watch_ref)?.next_due_at, null);
    assert.equal(f.watch(watch_ref)?.trigger_generation, 0);
    assert.deepEqual(f.follow_ups(), []);
    if (change === "approve") {
      assert.equal((await f.decide(f.first, f.btc, "defer")).state, "deferred");
    }
    assert.equal((await f.post(pending.approve)).reason, "invalid_timer");
    assert.deepEqual(await f.post(card.approve, request_id), scheduled);
    assert.equal(f.db.prepare("SELECT count(*) n FROM watches").get()?.n, 1);
    assert.equal(f.db.prepare("SELECT count(*) n FROM order_attempts").get()?.n, 0);
  });
}

test("a system upgrade invalidates the original BTC timer and prevents a new timer for the obsolete order", async t => {
  const f = await setup_for_tests(t);
  const card = await f.timer(Date.now() + 60_000);
  const pending = await f.timer(Date.now() + 60_000);
  const watch_ref = z.uuid().parse((await f.post(card.approve)).watch_ref);
  const episode = randomUUID();
  const started_at = Date.now();
  using writer = new DatabaseSync(f.app.db, { timeout: 2000 });
  const add_record = writer.prepare(`INSERT INTO context_records
    (id,kind,session_id,scope_json,source,revision,content_json,schema_version,created_at) VALUES (?,?,?,'{}','synthetic',1,'{}',1,?)`);
  const opened = randomUUID(), closed = randomUUID();
  add_record.run(opened, "attribution", f.session_ref, started_at);
  add_record.run(closed, "receipt", f.session_ref, started_at);
  writer.prepare(`INSERT INTO trading_episodes
    (id,session_id,system_id,pinned_version_id,status,attribution_record_id,closure_record_id,started_at,finished_at)
    SELECT ?,id,system_id,default_version_id,'ended',?,?,?,? FROM trading_sessions WHERE id=?`)
    .run(episode, opened, closed, started_at, started_at, f.session_ref);
  const upgrade = display.parse(await f.post({ ...system, completed_episode_refs: [episode] }));
  const new_version = z.uuid().parse((await f.post(upgrade.approve)).version_ref);
  assert.notEqual(new_version, f.version);
  await wait_for_for_tests(() => f.watch(watch_ref)?.status === "cancelled");
  assert.equal(f.status(f.btc), "deferred");
  assert.equal((await f.post(pending.approve)).reason, "invalid_timer");
  assert.equal((await f.request_timer(Date.now() + 60_000)).reason, "invalid_timer");
  assert.deepEqual(f.follow_ups(), []);
});

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { z } from "zod";
import { session_navigation_listing } from "../../src/contracts/session-dialogue.js";
import { create_core_fixture_for_tests, wait_for_for_tests } from "./core-fixture.js";
import { create_telegram_fixture_for_tests, telegram_callback_for_tests, telegram_message_for_tests,
  topic_id, user_id } from "./telegram-fixture.js";

const system = { kind: "system_version", content: { trading_logic: "synthetic", entry_exit_conditions: "synthetic",
  position_management: "synthetic" } };
const display = z.object({ state: z.literal("presented"), text: z.string(), approve: z.object({ kind: z.string(), args: z.looseObject({
  view_ref: z.uuid() }) }) });
const order_display = display.extend({ proposal_ref: z.uuid(), approve: z.object({ kind: z.literal("record_order_confirmation"),
  args: z.object({ view_ref: z.uuid(), item_refs: z.array(z.uuid()), decision: z.literal("approve") }) }) });
const confirm = (view_ref: string, item_refs: string[], decision = "approve") => ({
  kind: "record_order_confirmation", args: { view_ref, item_refs, decision },
});

async function post(app: Awaited<ReturnType<typeof create_core_fixture_for_tests>>, session: string, body: object, id: string = randomUUID()) {
  const response = await app.api(`/v1/sessions${session && `/${session}`}`, { method: "POST", id, body });
  return { status: response.status, body: z.looseObject({}).parse(await response.json()) };
}

const quantity = { kind: "absolute", quantity: "0.1234567890123456789", unit: "base" };
const order = (account_ref: string, binding_ref: string, system_version_ref: string, market: string) => ({
  action: "place", account_ref, binding_ref, system_version_ref, market, side: "buy", position_effect: "reduce",
  quantity, method: { kind: "market" }, protections: [], account_impact: "未知",
});

test("HTTP seals specific orders and refuses a retained item from the preceding display", async t => {
  const app = await create_core_fixture_for_tests(t);
  await app.start();
  const created = await post(app, "", { name: "order proposal" });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const session = z.uuid().parse(created.body.session_ref);
  const version = z.uuid().parse((await post(app, session, display.parse((await post(app, session, system)).body).approve)).body.version_ref);
  const binding = z.uuid().parse((await post(app, session, display.parse((await post(app, session, {
    kind: "account_bind", account_ref: "demo-open",
  })).body).approve)).body.binding_ref);
  const draft = await post(app, session, { kind: "order", items: [order("demo-open", binding, version, "BTC"),
    order("demo-open", binding, version, "ETH")] });
  assert.equal(draft.status, 200, "the current Session should publish the requested order display");
  const navigation = await app.api("/v1/sessions?navigation=1");
  assert.equal(navigation.status, 200);
  const { sessions } = z.object({ sessions: z.array(session_navigation_listing) }).parse(await navigation.json());
  assert.equal(sessions.find(row => row.session_ref === session)?.activity.awaiting_confirmation, true);
  const first = display.parse(draft.body);
  assert.match(first.text, /BTC.*买入.*减仓/u);
  assert.match(first.text, /0\.1234567890123456789/u);
  const [btc, eth] = z.tuple([z.uuid(), z.uuid()]).parse(first.approve.args.item_refs);
  const proposal_ref = z.uuid().parse(draft.body.proposal_ref);
  const change = (replacements: object[], retained_item_refs: string[]) => ({ kind: "replace_proposal_items", args: {
    proposal_ref, expected_view_ref: first.approve.args.view_ref, replacements, retained_item_refs,
  } });
  const removal = await post(app, session, change([{ kind: "remove", old_item_refs: [btc, eth] }], []));
  assert.equal(removal.body.state, "refused");
  const scope = `session:${session}`;
  const rejected_id = randomUUID();
  const pending = await app.api(`/v1/messages?scope=${scope}`, { method: "POST", id: randomUUID(), body: { text: "修改 ETH" } });
  assert.equal(pending.status, 201);
  const pending_ref = z.object({ event_ref: z.uuid() }).parse(await pending.json()).event_ref;
  const blocked = await post(app, session, confirm(first.approve.args.view_ref, [btc]), rejected_id);
  assert.equal(blocked.body.pending_input_ref, pending_ref);
  assert.equal((await post(app, session, { kind: "withdraw_text", input_ref: pending_ref })).body.state, "withdrawn");
  const second = display.parse((await post(app, session, change([{ kind: "replace", old_item_refs: [eth],
    new_items: [{ ...order("demo-open", binding, version, "ETH"), side: "sell" }] }], [btc]))).body);
  const [retained, replacement] = z.tuple([z.uuid(), z.uuid()]).parse(second.approve.args.item_refs);
  assert.equal(retained, btc);
  assert.notEqual(replacement, eth);
  assert.deepEqual(await post(app, session, confirm(first.approve.args.view_ref, [btc]), rejected_id), blocked);
  assert.equal((await post(app, session, confirm(first.approve.args.view_ref, [eth]), rejected_id)).status, 409);
  assert.equal((await post(app, session, confirm(first.approve.args.view_ref, [btc]))).body.reason, "stale_view");
  const read = await app.api(`/v1/sessions/${session}/views/${first.approve.args.view_ref}`);
  assert.equal(read.status, 200);
  const historical = z.looseObject({ text: z.string(), current: z.boolean(), actionable_item_refs: z.array(z.uuid()) }).parse(await read.json());
  assert.equal(historical.text, first.text);
  assert.equal(historical.current, false);
  assert.equal(historical.approve, undefined);
  assert.deepEqual(historical.actionable_item_refs, []);
  const accepted = await post(app, session, confirm(second.approve.args.view_ref, [btc]));
  assert.equal(accepted.body.state, "approved");
  const latest = await app.api(`/v1/sessions/${session}/views/${second.approve.args.view_ref}`);
  assert.equal(latest.status, 200);
  assert.partialDeepStrictEqual(await latest.json(), { current: true, actionable_item_refs: [replacement],
    approve: confirm(second.approve.args.view_ref, [replacement]), items: [{ status: "approved" }, { status: "proposed" }] });
  using db = new DatabaseSync(app.db, { readOnly: true });
  assert.deepEqual(db.prepare("SELECT item_id,status,payload_json FROM jobs WHERE kind='submit_order'").all().map(row => ({ ...row })),
    [{ item_id: btc, status: "queued", payload_json: "{}" }]);
  assert.equal(db.prepare("SELECT count(*) n FROM order_attempts").get()?.n, 0);
  assert.equal((await post(app, session, confirm(second.approve.args.view_ref, [btc, replacement]))).body.reason, "already_decided");
  assert.equal(db.prepare("SELECT count(*) n FROM jobs WHERE kind='submit_order'").get()?.n, 1);
});

const observer = `--import=${new URL("./order-transaction-observer.mjs", import.meta.url).href}`;

async function setup_orders_for_tests(t: TestContext, topic = false, extra: NodeJS.ProcessEnv = {}) {
  const app = await create_core_fixture_for_tests(t);
  const tg = topic ? await create_telegram_fixture_for_tests(t) : null;
  const env = { ...tg?.env_for_database(app.db), ...extra };
  const core = await app.start(env, extra.NODE_OPTIONS ? "src/bootstrap/role-process.ts" : undefined);
  const db = new DatabaseSync(app.db, { timeout: 500 });
  t.after(() => db.close());
  let session: string;
  if (tg) {
    tg.hooks.set("getUpdates", (call, response) => {
      response.end(JSON.stringify({ ok: true, result: tg.updates.filter(update => update.update_id >= Number(call.args.offset ?? 0)).slice(0, 100) }));
      return true;
    });
    tg.updates.push(telegram_message_for_tests(1, "/session order replay", { thread: topic_id }));
    await wait_for_for_tests(() => !!db.prepare("SELECT 1 FROM trading_sessions").get());
    session = z.uuid().parse(db.prepare("SELECT id FROM trading_sessions").get()?.id);
  } else {
    session = z.uuid().parse((await post(app, "", { name: "order replay" })).body.session_ref);
  }
  const send = (body: object, id?: string) => post(app, session, body, id);
  const version = z.uuid().parse((await send(display.parse((await send(system)).body).approve)).body.version_ref);
  const binding = z.uuid().parse((await send(display.parse((await send({ kind: "account_bind", account_ref: "demo-open" })).body).approve)).body.binding_ref);
  const intent = (market: string, binding_ref = binding) => order("demo-open", binding_ref, version, market);
  const propose = async (items = [intent("BTC"), intent("ETH")]) =>
    order_display.parse((await send({ kind: "order", items })).body);
  const propose_timed = async (items: object[]) => order_display.parse((await send({ kind: "order", items })).body);
  const delivery = db.prepare(`SELECT result_remote_message_id remote FROM outbox_messages WHERE view_id=? AND status='sent'
    AND result_remote_message_id IS NOT NULL AND json_extract(target_snapshot_json,'$.channel')='telegram'`);
  async function remote(view_ref: string) {
    await wait_for_for_tests(() => !!delivery.get(view_ref), 20_000);
    return Number(delivery.get(view_ref)?.remote);
  }
  return { app, tg, core, db, session, version, binding, send, intent, propose, propose_timed, remote, env };
}

test("proportional reduction requires a complete positive observation at a valid past time", async t => {
  const f = await setup_orders_for_tests(t);
  const markets = ["BTC", "ETH", "SOL"];
  const scope = JSON.stringify({ binding_ref: f.binding, generation: 1 });
  const observation = (observed_at: number, quantity: string, partial = false, supersedes: string | null = null) => {
    const record_ref = randomUUID();
    const value = markets.map(market => ({ market, side: "short", quantity }));
    const content = { positions: partial ? { kind: "partial", value, missing: ["more_positions"] } : { kind: "known", value } };
    f.db.prepare(`INSERT INTO context_records (id,kind,session_id,account_id,scope_json,source,revision,content_json,
      supersedes_id,schema_version,observed_at,created_at) VALUES (?,'observation',?,'demo-open',?,'synthetic',?,?,?,1,?,?)`)
      .run(record_ref, f.session, scope, supersedes ? 2 : 1, JSON.stringify(content), supersedes, observed_at, Date.now());
    return { record_ref, revision: supersedes ? 2 : 1 };
  };
  const orders = (basis: ReturnType<typeof observation>) => markets.map(market => ({ ...f.intent(market), quantity: {
    kind: "proportion", ratio: "0.5", basis, basis_description: "约一半", rounding_policy: "向下按合成市场步长" },
  }));
  const now = Date.now();
  for (const [name, basis] of [
    ["zero", observation(now, "0.0")],
    ["future", observation(now + 600_000, "2.5")],
    ["invalid date", observation(9_000_000_000_000_000, "2.5")],
    ["partial", observation(now, "2.5", true)],
  ] as const) {
    await t.test(name, async () => {
      const result = await f.send({ kind: "order", items: orders(basis) });
      assert.equal(result.status, 200);
      assert.equal(result.body.reason, "invalid_order_basis");
    });
  }
  const basis = observation(now, "2.500000000000000001");
  const valid = await f.propose_timed(orders(basis));
  for (const market of markets) assert.match(valid.text, new RegExp(`${market} 买入减仓`, "u"));
  assert.equal(valid.text.match(/比例 0\.5 × 空仓 2\.500000000000000001/gu)?.length, 3);
  observation(now, "0.0", false, basis.record_ref);
  const blocked = await f.send(valid.approve);
  assert.equal(blocked.body.reason, "binding_or_basis_changed");
  assert.equal(f.db.prepare("SELECT count(*) n FROM jobs WHERE kind='submit_order'").get()?.n, 0);
});

test("deferral retires a recorded Job and fresh confirmation requires a new ItemRef", async t => {
  const f = await setup_orders_for_tests(t);
  const draft = await f.propose();
  const { view_ref, item_refs } = draft.approve.args;
  const [first, second] = z.tuple([z.uuid(), z.uuid()]).parse(item_refs);
  const approval = confirm(view_ref, [first]);
  const old = await f.send(approval, "approval-before-deferral");
  assert.equal(old.body.state, "approved");
  assert.equal((await f.send(confirm(view_ref, [first], "defer"))).body.state, "deferred");
  assert.equal(f.db.prepare("SELECT count(*) n FROM watches").get()?.n, 0);
  assert.deepEqual(await f.send(approval, "approval-before-deferral"), old);
  assert.equal((await f.send(approval)).body.reason, "needs_new_item");
  const revision = order_display.parse((await f.send({ kind: "replace_proposal_items", args: {
    proposal_ref: draft.proposal_ref, expected_view_ref: view_ref, retained_item_refs: [second],
    replacements: [{ kind: "replace", old_item_refs: [first], new_items: [f.intent("BTC")] }],
  } })).body);
  const replacement = z.uuid().parse(revision.approve.args.item_refs.find(ref => ref !== second));
  assert.notEqual(replacement, first);
  assert.equal((await f.send(confirm(revision.approve.args.view_ref, [replacement]))).body.state, "approved");
  assert.deepEqual(f.db.prepare("SELECT item_id,status FROM jobs WHERE kind='submit_order' ORDER BY status").all().map(row => ({ ...row })),
    [{ item_id: first, status: "cancelled" }, { item_id: replacement, status: "queued" }]);
});

function callback_for_tests(update: number, view: string, message: number, ordinal: number, user = user_id, thread = topic_id) {
  const callback = telegram_callback_for_tests(update, user);
  callback.callback_query.data = `session:approve:${view}:${ordinal}`;
  callback.callback_query.message.message_id = message;
  callback.callback_query.message.message_thread_id = thread;
  return callback;
}

function get_native_receipt(db: DatabaseSync, update: number) {
  const row = db.prepare("SELECT processing_json FROM inbox_events WHERE source LIKE 'telegram:%' AND source_event_id=?")
    .get(String(update));
  return row ? z.object({ result: z.looseObject({ state: z.string(), reason: z.string().optional() }) })
    .parse(JSON.parse(z.string().parse(row.processing_json))).result : null;
}

test("the original Topic selects explicit items and preserves a blocked callback across core restart", { timeout: 30_000 }, async t => {
  const f = await setup_orders_for_tests(t, true);
  assert.ok(f.tg);
  const tg = f.tg;
  const original = await f.propose([f.intent("BTC"), f.intent("ETH"), f.intent("SOL")]);
  assert.match(original.text, /确认只登记待办。.*\/choose approve 1,2/u);
  const { view_ref, item_refs } = original.approve.args;
  const [btc, eth, sol] = z.tuple([z.uuid(), z.uuid(), z.uuid()]).parse(item_refs);
  const remote = await f.remote(view_ref);
  tg.updates.push(callback_for_tests(2, view_ref, remote, 1, 999), callback_for_tests(3, view_ref, remote, 1, user_id, topic_id + 1),
    callback_for_tests(4, view_ref, remote + 9999, 1));
  await wait_for_for_tests(() => get_native_receipt(f.db, 4)?.reason === "invalid_display");
  assert.equal(get_native_receipt(f.db, 2), null);
  assert.equal(get_native_receipt(f.db, 3), null);
  tg.updates.push(telegram_message_for_tests(5, "改 ETH 的参数，先等等", { thread: topic_id }), callback_for_tests(6, view_ref, remote, 1));
  await wait_for_for_tests(() => get_native_receipt(f.db, 6)?.reason === "pending_text");
  const refused = get_native_receipt(f.db, 6);
  const pending = z.uuid().parse(refused?.pending_input_ref);
  tg.updates.push(telegram_message_for_tests(7, `/withdraw ${pending}`, { thread: topic_id }));
  await wait_for_for_tests(() => get_native_receipt(f.db, 7)?.state === "withdrawn");
  const replacement = order_display.parse((await f.send({ kind: "replace_proposal_items", args: {
    proposal_ref: original.proposal_ref, expected_view_ref: view_ref, retained_item_refs: [btc, sol],
    replacements: [{ kind: "remove", old_item_refs: [eth] }],
  } })).body);
  const new_view = replacement.approve.args.view_ref;
  const new_remote = await f.remote(new_view);
  f.core.child.kill("SIGTERM");
  assert.equal((await f.core.finished).status, 0);
  await f.app.start(f.env);
  await wait_for_for_tests(() => tg.calls.some(call => call.method === "getUpdates" && call.args.offset === 8));
  assert.deepEqual(get_native_receipt(f.db, 6), refused);
  tg.updates.push(callback_for_tests(8, view_ref, remote, 1));
  await wait_for_for_tests(() => get_native_receipt(f.db, 8)?.reason === "stale_view");
  const choose = telegram_message_for_tests(9, "/choose approve 1,2", { thread: topic_id });
  const replying = { ...choose, message: { ...choose.message, reply_to_message: {
    chat: choose.message.chat, message_id: new_remote, is_topic_message: true, message_thread_id: topic_id,
    from: { id: 781, is_bot: true }, date: 1, text: "本字段不会替换已封存原文",
  } } };
  tg.updates.push(replying);
  await wait_for_for_tests(() => get_native_receipt(f.db, 9)?.state === "approved");
  const result = get_native_receipt(f.db, 9);
  assert.deepEqual(result?.item_refs, [btc, sol]);
  assert.equal(result?.view_ref, new_view);
  assert.deepEqual(f.db.prepare("SELECT item_id FROM jobs WHERE kind='submit_order' ORDER BY rowid").all().map(row => row.item_id), [btc, sol]);
  assert.equal(f.db.prepare("SELECT status FROM proposal_items WHERE id=?").get(eth)?.status, "superseded");
});

test("order, system, binding and timer choices stay separate across release and rebind", async t => {
  const f = await setup_orders_for_tests(t);
  const first = await f.propose();
  const { view_ref, item_refs } = first.approve.args;
  const [btc, eth] = z.tuple([z.uuid(), z.uuid()]).parse(item_refs);
  for (const kind of ["record_binding_confirmation", "record_timer_confirmation"]) {
    const result = await f.send({ kind, args: { view_ref, item_refs: [btc], decision: "approve" } });
    assert.equal(result.body.reason, "invalid_selection");
  }
  assert.equal((await f.send({ kind: "record_system_confirmation", args: { view_ref, decision: "approve",
    items: [{ kind: "arrangement", item_ref: btc }] } })).body.reason, "invalid_selection");
  assert.equal((await f.send(confirm(view_ref, [btc], "approve"))).body.state, "approved");
  const deferred = await f.propose([f.intent("SOL")]);
  const timer = { kind: "discussion_timer", proposal_ref: deferred.proposal_ref, due_at_ms: Date.now() + 800,
    time_zone: "UTC", purpose: "复查合成算例" };
  assert.equal((await f.send(confirm(deferred.approve.args.view_ref, deferred.approve.args.item_refs, "defer"))).body.state, "deferred");
  assert.equal(f.db.prepare("SELECT count(*) n FROM watches").get()?.n, 0);
  const timer_display = display.parse((await f.send(timer)).body);
  const timer_refs = z.array(z.uuid()).parse(timer_display.approve.args.item_refs);
  assert.equal((await f.send(confirm(timer_display.approve.args.view_ref, timer_refs))).status, 400);
  assert.equal((await f.send(timer_display.approve)).body.state, "scheduled");
  await wait_for_for_tests(() => !!f.db.prepare("SELECT 1 FROM inbox_events WHERE kind='watch'").get());
  assert.equal(f.db.prepare("SELECT count(*) n FROM jobs WHERE kind='submit_order'").get()?.n, 1);

  const reject = await f.propose([f.intent("ETH")]);
  assert.equal((await f.send(confirm(reject.approve.args.view_ref, reject.approve.args.item_refs, "reject"))).body.state, "rejected");
  assert.equal((await f.send(reject.approve)).body.reason, "already_decided");
  const unbind = display.parse((await f.send({ kind: "account_unbind", binding_ref: f.binding })).body);
  assert.equal((await f.send(unbind.approve)).body.state, "closing");
  await wait_for_for_tests(() => f.db.prepare("SELECT status FROM account_bindings WHERE id=?").get(f.binding)?.status === "closed");
  assert.equal(f.db.prepare("SELECT status FROM jobs WHERE kind='submit_order' AND item_id=?").get(btc)?.status, "cancelled");
  const bind = display.parse((await f.send({ kind: "account_bind", account_ref: "demo-open" })).body);
  const rebound = await f.send(bind.approve);
  assert.equal(rebound.body.generation, 2);
  assert.equal((await f.send(confirm(view_ref, [eth]))).body.reason, "binding_or_basis_changed");
  const fresh = await f.propose([f.intent("ETH", z.uuid().parse(rebound.body.binding_ref))]);
  assert.match(fresh.text, /第 2 代/);
  assert.equal((await f.send(fresh.approve)).body.state, "approved");
  assert.equal(f.db.prepare("SELECT count(*) n FROM jobs WHERE kind='submit_order' AND status='queued'").get()?.n, 1);
});

function stats(values: number[]) {
  const ordered = values.toSorted((a, b) => a - b);
  const min = ordered[0];
  const max = ordered.at(-1);
  const lower = ordered[Math.floor((ordered.length - 1) / 2)];
  const upper = ordered[Math.floor(ordered.length / 2)];
  assert.ok(min !== undefined && max !== undefined && lower !== undefined && upper !== undefined);
  return { median: (lower + upper) / 2, min, max };
}

test("native callbacks and HTTP race for the same selected ItemRef", { timeout: 150_000 }, async t => {
  const f = await setup_orders_for_tests(t, true, { NODE_OPTIONS: observer });
  assert.ok(f.tg);
  const { tg, db } = f;
  const rounds = process.argv.includes("--five-rounds") ? 5 : 1;
  const size = rounds === 5 ? 100 : 4;
  const timing = z.object({ kind: z.literal("order_transaction"), channel: z.enum(["http", "telegram"]), request: z.string(), ms: z.number() });
  const end_to_end = { http: [] as number[], telegram: [] as number[] };
  let first_update = 1000;
  const selected_all: string[] = [];
  for (let index = 0; index < rounds; index++) {
    const drafts = await Promise.all(Array.from({ length: size }, () => f.propose()));
    const pairs = await Promise.all(drafts.map(async (draft, i) => {
      const { view_ref, item_refs } = draft.approve.args;
      const selected = z.uuid().parse(item_refs[0]);
      return { view_ref, selected, unselected: z.uuid().parse(item_refs[1]), remote: await f.remote(view_ref), update: first_update + i };
    }));
    first_update += size;
    const round_start = performance.now();
    tg.updates.push(...pairs.map(pair => callback_for_tests(pair.update, pair.view_ref, pair.remote, 1)));
    const http_requests = pairs.map(async pair => {
      const started = performance.now();
      const receipt = await f.send(confirm(pair.view_ref, [pair.selected]), `order-race-${pair.update}`);
      assert.equal(receipt.status, 200);
      return { ...z.object({ state: z.string(), reason: z.string().optional() }).parse(receipt.body), elapsed: performance.now() - started };
    });
    const telegram_requests = pairs.map(async pair => {
      await wait_for_for_tests(() => !!get_native_receipt(db, pair.update), 20_000);
      const receipt = get_native_receipt(db, pair.update);
      assert.ok(receipt);
      return { ...receipt, elapsed: performance.now() - round_start };
    });
    const [http, telegram] = await Promise.all([Promise.all(http_requests), Promise.all(telegram_requests)]);
    const keys = new Set(pairs.flatMap(pair => [String(pair.update), `order-race-${pair.update}`]));
    const read_samples = () => f.core.stdout.split("\n").slice(0, -1).filter(line => line.startsWith('{"kind":"order_transaction"'))
      .map(line => timing.parse(JSON.parse(line))).filter(row => keys.has(row.request));
    await wait_for_for_tests(() => read_samples().length >= size * 2);
    const samples = read_samples();
    assert.deepEqual(samples.map(sample => sample.request).toSorted(), [...keys].toSorted());
    let http_wins = 0;
    let telegram_wins = 0;
    for (const [i, pair] of pairs.entries()) {
      const left = http[i];
      const right = telegram[i];
      assert.ok(left && right);
      assert.deepEqual([left.state, right.state].sort(), ["approved", "refused"]);
      http_wins += Number(left.state === "approved");
      telegram_wins += Number(right.state === "approved");
      const rejected = left.state === "refused" ? left : right;
      assert.equal(rejected.reason, "already_decided");
      const rows = db.prepare(`SELECT i.status,(SELECT count(*) FROM jobs j WHERE j.kind='submit_order' AND j.item_id=i.id) jobs
        FROM proposal_items i WHERE i.id=? OR i.id=? ORDER BY i.id=? DESC`).all(pair.selected, pair.unselected, pair.selected);
      assert.deepEqual(rows.map(row => ({ ...row })), [{ status: "approved", jobs: 1 }, { status: "proposed", jobs: 0 }]);
      selected_all.push(pair.selected);
    }
    for (const [channel, replies] of Object.entries({ http, telegram })) {
      const latency = replies.map(reply => reply.elapsed);
      end_to_end[channel === "http" ? "http" : "telegram"].push(...latency);
      t.diagnostic(JSON.stringify({ round: index + 1, pairs: size, channel, approvals: channel === "http" ? http_wins : telegram_wins,
        transaction_ms: stats(samples.filter(sample => sample.channel === channel).map(sample => sample.ms)), end_to_end_ms: stats(latency) }));
    }
  }
  const jobs = db.prepare("SELECT item_id FROM jobs WHERE kind='submit_order' AND status='queued'").all().map(row => row.item_id);
  assert.deepEqual(jobs.toSorted(), selected_all.toSorted());
  assert.equal(db.prepare(`SELECT count(*) n FROM proposal_decisions d JOIN proposal_items i ON i.id=d.first_selected_item_id
    WHERE i.kind='order' AND d.outcome='accepted' AND d.action='approve'`).get()?.n, selected_all.length);
  assert.equal(db.prepare("SELECT count(*) n FROM order_attempts").get()?.n, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM orders").get()?.n, 0);
  assert.equal(db.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok");
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  t.diagnostic(JSON.stringify({ pairs: selected_all.length, approvals: selected_all.length, jobs: jobs.length,
    selected_ids_verified: jobs.length, order_attempts: 0, http_end_to_end_ms: stats(end_to_end.http),
    telegram_end_to_end_ms: stats(end_to_end.telegram) }));
});

test("both channels can commit first and the later choice leaves the same single job", { timeout: 150_000 }, async t => {
  const f = await setup_orders_for_tests(t, true);
  const { tg, db } = f;
  assert.ok(tg);
  const rounds = process.argv.includes("--five-rounds") ? 5 : 1;
  const size = rounds === 5 ? 100 : 4;
  const selected: string[] = [];
  for (let round = 0; round < rounds; round++) {
    const views = await Promise.all(Array.from({ length: size }, () => f.propose()));
    const pairs = await Promise.all(views.map(async ({ approve }, index) => {
      const { view_ref, item_refs } = approve.args;
      const update = 2000 + round * size + index;
      const position = index % 2;
      const item = z.uuid().parse(item_refs[position]);
      const callback = callback_for_tests(update, view_ref, await f.remote(view_ref), position + 1);
      return { item, update, callback, choose: () => f.send(confirm(view_ref, [item]), `mixed-${update}`) };
    }));
    const native_first = pairs.slice(0, size / 2);
    const http_first = pairs.slice(size / 2);
    tg.updates.push(...native_first.map(pair => pair.callback));
    const [approved] = await Promise.all([
      Promise.all(http_first.map(pair => pair.choose())),
      wait_for_for_tests(() => native_first.every(pair => !!get_native_receipt(db, pair.update)), 20_000),
    ]);
    for (const { body } of approved) assert.equal(body.state, "approved");
    for (const pair of native_first) assert.equal(get_native_receipt(db, pair.update)?.state, "approved");
    tg.updates.push(...http_first.map(pair => pair.callback));
    const [refused] = await Promise.all([
      Promise.all(native_first.map(pair => pair.choose())),
      wait_for_for_tests(() => http_first.every(pair => !!get_native_receipt(db, pair.update)), 20_000),
    ]);
    for (const { body } of refused) assert.equal(body.reason, "already_decided");
    for (const pair of http_first) assert.equal(get_native_receipt(db, pair.update)?.reason, "already_decided");
    selected.push(...pairs.map(pair => pair.item));
    const jobs = db.prepare("SELECT item_id,status FROM jobs WHERE kind='submit_order' ORDER BY item_id").all();
    const items = db.prepare("SELECT id FROM proposal_items WHERE kind='order' AND status='approved' ORDER BY id").all();
    const decisions = db.prepare(`SELECT d.first_selected_item_id id FROM proposal_decisions d
      JOIN proposal_items i ON i.id=d.first_selected_item_id WHERE i.kind='order' AND d.action='approve'
      AND d.outcome='accepted' ORDER BY d.first_selected_item_id`).all();
    const expected = selected.toSorted();
    assert.deepEqual(jobs.map(row => row.item_id), expected);
    assert.ok(jobs.every(row => row.status === "queued"));
    assert.deepEqual(items.map(row => row.id), expected);
    assert.deepEqual(decisions.map(row => row.id), expected);
    t.diagnostic(JSON.stringify({ round: round + 1, native_first: native_first.length, http_first: http_first.length, verified_jobs: jobs.length }));
  }
  assert.equal(db.prepare("SELECT count(*) n FROM order_attempts").get()?.n, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM orders").get()?.n, 0);
});

for (const cut of ["before_commit", "after_commit"]) {
  test(`SIGKILL at ${cut} preserves one approval after explicit redelivery`, { timeout: 30_000 }, async t => {
    const f = await setup_orders_for_tests(t);
    const proposal = await f.propose();
    const { view_ref, item_refs } = proposal.approve.args;
    const [selected, other] = z.tuple([z.uuid(), z.uuid()]).parse(item_refs);
    const request_id = `crash-${cut}`;
    const command = confirm(view_ref, [selected]);
    f.core.child.kill("SIGTERM");
    assert.equal((await f.core.finished).status, 0);
    const cut_core = await f.app.start({ NODE_OPTIONS: observer, HRAFN_TEST_ORDER_CUT: cut, HRAFN_TEST_ORDER_CUT_REQUEST: request_id },
      "src/bootstrap/role-process.ts");
    const lost = await f.send(command, request_id).catch(() => null);
    assert.equal(lost, null);
    const interrupted = await cut_core.finished;
    assert.equal(interrupted.signal, "SIGKILL");
    assert.ok(interrupted.stdout.split("\n").includes(`order_cut ${cut} ${request_id}`));
    const saved = () => f.db.prepare(`SELECT id,processing_json FROM inbox_events WHERE source='http' AND source_event_id=?`).get(request_id);
    const jobs = () => f.db.prepare("SELECT item_id FROM jobs WHERE kind='submit_order'").all().map(row => row.item_id);
    const before_restart = saved();
    const committed = cut === "after_commit";
    assert.equal(!!before_restart, committed);
    assert.deepEqual(jobs(), committed ? [selected] : []);
    await f.app.start();
    const recovered = await f.send(command, request_id);
    assert.equal(recovered.body.state, "approved");
    if (committed) assert.deepEqual(saved(), before_restart);
    assert.deepEqual(await f.send(command, request_id), recovered);
    assert.equal((await f.send(confirm(view_ref, [other]), request_id)).status, 409);
    assert.deepEqual(jobs(), [selected]);
    assert.equal(f.db.prepare("SELECT count(*) n FROM order_attempts").get()?.n, 0);
  });
}

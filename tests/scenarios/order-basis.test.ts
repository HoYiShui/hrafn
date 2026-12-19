import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { z } from "zod";
import { create_core_fixture_for_tests, wait_for_for_tests } from "./core-fixture.js";
import { create_telegram_fixture_for_tests, telegram_callback_for_tests, telegram_message_for_tests,
  topic_id, user_id } from "./telegram-fixture.js";

const command = z.object({ kind: z.string(), args: z.looseObject({ view_ref: z.uuid() }) });
const publication = z.object({ proposal_ref: z.uuid(), text: z.string(), approve: command.extend({
  args: z.object({ view_ref: z.uuid(), item_refs: z.array(z.uuid()) }),
}) });
const ref = z.uuid();
const confirm = (view_ref: string, item_refs: string[], decision = "approve") => ({
  kind: "record_order_confirmation", args: { view_ref, item_refs, decision },
});

async function setup_orders_for_tests(t: TestContext, topic = false) {
  const app = await create_core_fixture_for_tests(t);
  const tg = topic ? await create_telegram_fixture_for_tests(t) : undefined;
  await app.start(tg?.env_for_database(app.db));
  const db = new DatabaseSync(app.db, { timeout: 500 });
  db.exec("PRAGMA foreign_keys=ON");
  t.after(() => db.close());
  async function post(path: string, body: object) {
    const response = await app.api(path, { method: "POST", id: randomUUID(), body });
    assert.equal(response.status, 200);
    return z.looseObject({}).parse(await response.json());
  }
  let session: string;
  if (tg) {
    tg.updates.push(telegram_message_for_tests(1, "/session order basis", { thread: topic_id }));
    await wait_for_for_tests(() => !!db.prepare("SELECT 1 FROM trading_sessions").get());
    session = ref.parse(db.prepare("SELECT id FROM trading_sessions").get()?.id);
  } else {
    session = ref.parse((await post("/v1/sessions", { name: "order basis" })).session_ref);
  }
  const send = (body: object) => post(`/v1/sessions/${session}`, body);
  async function confirm_display(draft: object) {
    return send(z.object({ approve: command }).parse(await send(draft)).approve);
  }
  const version = ref.parse((await confirm_display({ kind: "system_version", content: {
    trading_logic: "synthetic", entry_exit_conditions: "synthetic", position_management: "synthetic",
  } })).version_ref);
  const bind = () => confirm_display({ kind: "account_bind", account_ref: "demo-open" });
  const binding = ref.parse((await bind()).binding_ref);
  const intent = (market: string, binding_ref = binding) => ({ action: "place", account_ref: "demo-open", binding_ref,
    system_version_ref: version, market, side: "buy", position_effect: "reduce", quantity: { kind: "absolute", quantity: "5", unit: "base" },
    method: { kind: "market" }, protections: [], account_impact: "未知" });
  const propose = (items: object[]) => send({ kind: "order", items });
  const choose = (view: z.infer<typeof publication>, item_refs = view.approve.args.item_refs, decision = "approve") =>
    send(confirm(view.approve.args.view_ref, item_refs, decision));
  const remove = (view: z.infer<typeof publication>, retained_item_refs: string[], removed: string) =>
    send({ kind: "replace_proposal_items", args: { proposal_ref: view.proposal_ref, expected_view_ref: view.approve.args.view_ref,
      retained_item_refs, replacements: [{ kind: "remove", old_item_refs: [removed] }] } });
  const jobs = () => db.prepare("SELECT item_id,status FROM jobs WHERE kind='submit_order' ORDER BY rowid")
    .all().map(row => ({ ...row }));
  return { app, db, tg, session, binding, bind, confirm_display, intent, propose, choose, remove, jobs };
}

function insert_observation_for_tests(db: DatabaseSync, session: string | null, scope: object) {
  const record_ref = randomUUID();
  const now = Date.now();
  db.prepare(`INSERT INTO context_records (id,kind,session_id,account_id,scope_json,source,revision,content_json,schema_version,observed_at,created_at)
    VALUES (?,'observation',?,'demo-open',?,'synthetic',1,?,1,?,?)`).run(record_ref, session, JSON.stringify(scope),
    JSON.stringify({ positions: [{ market: "BTC", side: "short", quantity: "5.000000000000000001" }] }), now, now);
  return { record_ref, revision: 1 };
}

test("a rebound synthetic account requires observations scoped to its current binding", async t => {
  const f = await setup_orders_for_tests(t);
  const first = insert_observation_for_tests(f.db, f.session, { binding_ref: f.binding, generation: 1 });
  const baseline = insert_observation_for_tests(f.db, null, {});
  const missing_binding = insert_observation_for_tests(f.db, f.session, { generation: 1 });
  const proportion = (binding_ref: string, basis: typeof first) => ({ ...f.intent("BTC", binding_ref), quantity: {
    kind: "proportion", ratio: "0.5", basis, basis_description: "半仓", rounding_policy: "向下",
  } });
  assert.equal((await f.propose([proportion(f.binding, first)])).state, "presented");
  assert.equal((await f.confirm_display({ kind: "account_unbind", binding_ref: f.binding })).state, "closing");
  await wait_for_for_tests(() => f.db.prepare("SELECT status FROM account_bindings WHERE id=?").get(f.binding)?.status === "closed");
  const rebound = await f.bind();
  assert.equal(rebound.generation, 2);
  const binding = ref.parse(rebound.binding_ref);
  const second = insert_observation_for_tests(f.db, f.session, { binding_ref: binding, generation: 2 });
  const current = publication.parse(await f.propose([proportion(binding, second)]));
  const generic = publication.parse(await f.propose([proportion(binding, baseline)]));
  assert.match(generic.text, /第 2 代/u);
  assert.match(generic.text, /5\.000000000000000001/u);
  assert.equal((await f.choose(generic)).state, "approved");
  for (const [name, basis] of [["old binding", first], ["incomplete scope", missing_binding]] as const) {
    await t.test(`display rejects ${name}`, async () => {
      assert.equal((await f.propose([proportion(binding, basis)])).reason, "invalid_order_basis");
    });
  }
  await t.test("approval refuses a legacy second-generation view that used the first-generation observation", async () => {
    const { view_ref, item_refs: [item_ref] } = current.approve.args;
    assert.ok(item_ref);
    const legacy_view = randomUUID();
    const legacy_item = randomUUID();
    f.db.prepare(`INSERT INTO proposal_items (id,proposal_id,session_id,system_id,pinned_version_id,account_id,kind,
      intent_json,schema_version,status,created_at)
      SELECT ?,proposal_id,session_id,system_id,pinned_version_id,account_id,kind,replace(intent_json,?,?),schema_version,status,created_at
      FROM proposal_items WHERE id=?`).run(legacy_item, second.record_ref, first.record_ref, item_ref);
    f.db.prepare(`INSERT INTO proposal_views (id,proposal_id,session_id,revision,display_json,calculation_basis_json,
      replacement_map_json,schema_version,created_at)
      SELECT ?,proposal_id,session_id,revision+1,replace(replace(replace(display_json,?,?),?,?),?,?),
      replace(replace(calculation_basis_json,?,?),?,?),replacement_map_json,schema_version,created_at
      FROM proposal_views WHERE id=?`).run(legacy_view, view_ref, legacy_view, item_ref, legacy_item,
        second.record_ref, first.record_ref, item_ref, legacy_item, second.record_ref, first.record_ref, view_ref);
    f.db.prepare(`INSERT INTO proposal_view_items (view_id,item_id,proposal_id,session_id,ordinal) VALUES (?,?,?,?,0)`)
      .run(legacy_view, legacy_item, current.proposal_ref, f.session);
    f.db.prepare("UPDATE proposal_views SET sealed_at=created_at WHERE id=?").run(legacy_view);
    assert.equal((await f.choose(publication.parse({ ...current, approve: confirm(legacy_view, [legacy_item]) }))).reason,
      "binding_or_basis_changed");
    assert.deepEqual(f.jobs(), [{ item_id: generic.approve.args.item_refs[0], status: "queued" }]);
  });
});

test("cancellation approval compares the sealed quantity, price and open status", async t => {
  const f = await setup_orders_for_tests(t);
  const observation = insert_observation_for_tests(f.db, f.session, { binding_ref: f.binding, generation: 1 });
  const order_ref = randomUUID();
  f.db.prepare(`INSERT INTO orders (id,account_id,exchange_namespace,exchange_order_id,origin_session_id,attribution_source,status,
    quantity,price,last_observation_id,schema_version,recorded_at) VALUES (?,'demo-open','demo','order-5',?,'user','open','5','100',?,1,?)`)
    .run(order_ref, f.session, observation.record_ref, Date.now());
  const cancel = { action: "cancel", account_ref: "demo-open", binding_ref: f.binding, order_ref, reason: "合成撤单" };
  const original = publication.parse(await f.propose([cancel]));
  assert.match(original.text, /数量 5 价格 100（open）/u);
  for (const [status, quantity, price] of [["partially_filled", "6", "101"], ["open", "6", "100"],
    ["open", "5", "101"], ["partially_filled", "5", "100"]] as const) {
    await t.test(`${status} ${quantity}@${price} requires a new display`, async () => {
      f.db.prepare("UPDATE orders SET status=?,quantity=?,price=?,revision=revision+1 WHERE id=?").run(status, quantity, price, order_ref);
      assert.equal((await f.choose(original)).reason, "binding_or_basis_changed");
      assert.deepEqual(f.jobs(), []);
    });
  }
  f.db.prepare("UPDATE orders SET status='partially_filled',quantity='6',price='101',revision=revision+1 WHERE id=?").run(order_ref);
  const current = publication.parse(await f.propose([cancel]));
  assert.match(current.text, /数量 6 价格 101（partially_filled）/u);
  assert.equal((await f.choose(current)).state, "approved");
  assert.deepEqual(f.jobs(), [{ item_id: current.approve.args.item_refs[0], status: "queued" }]);
});

test("retained decisions keep their members and basis without offering another approval", async t => {
  const f = await setup_orders_for_tests(t, true);
  assert.ok(f.tg);
  const tg = f.tg;
  const original = publication.parse(await f.propose(["BTC", "ETH", "SOL", "ADA"].map(market => f.intent(market))));
  const [rejected, deferred, available, removed] = z.tuple([ref, ref, ref, ref]).parse(original.approve.args.item_refs);
  assert.equal((await f.choose(original, [rejected], "reject")).state, "rejected");
  assert.equal((await f.choose(original, [deferred])).state, "approved");
  assert.equal((await f.choose(original, [deferred], "defer")).state, "deferred");
  const next = publication.parse(await f.remove(original, [available, rejected, deferred], removed));
  const read = await f.app.api(`/v1/sessions/${f.session}/views/${next.approve.args.view_ref}`);
  assert.equal(read.status, 200);
  const view = z.object({ items: z.array(z.object({ item_ref: ref, status: z.string() })),
    actionable_item_refs: z.array(ref), calculation_basis: z.object({ items: z.array(z.record(z.string(), z.unknown())) }) }).parse(await read.json());
  assert.deepEqual(view.actionable_item_refs, [available]);
  await t.test("retained members copy exactly their original sealed basis", () => {
    const old_read = f.db.prepare("SELECT calculation_basis_json FROM proposal_views WHERE id=?").get(original.approve.args.view_ref);
    const old = z.object({ items: z.array(z.record(z.string(), z.unknown())) })
      .parse(JSON.parse(z.string().parse(old_read?.calculation_basis_json)));
    assert.deepEqual(view.items, [{ item_ref: rejected, status: "rejected" }, { item_ref: deferred, status: "deferred" },
      { item_ref: available, status: "proposed" }]);
    assert.deepEqual(view.calculation_basis.items, old.items.slice(0, 3));
  });
  await t.test("retained statuses replace the former prompts", () => {
    assert.match(next.text, /1\. BTC[^\n]*已拒绝/u);
    assert.match(next.text, /2\. ETH[^\n]*已暂缓[^\n]*不可再次批准/u);
    assert.doesNotMatch(next.text, /BTC 买入|ETH 买入/u);
    assert.match(next.text, /3\. SOL 买入/u);
  });
  const keyboard = z.object({ inline_keyboard: z.array(z.array(z.object({ callback_data: z.string() }))) });
  async function delivery(view_ref: string) {
    const sent = f.db.prepare("SELECT result_remote_message_id remote,content_json FROM outbox_messages WHERE view_id=? AND status='sent'");
    await wait_for_for_tests(() => typeof sent.get(view_ref)?.remote === "string", 10_000);
    const row = sent.get(view_ref);
    const message = Number(row?.remote);
    const selection = z.object({ order_labels: z.array(z.string()), actionable_order_labels: z.array(z.string()) })
      .parse(JSON.parse(z.string().parse(row?.content_json)));
    return { message, args: tg.messages.get(message), selection };
  }
  const view_ref = next.approve.args.view_ref;
  await t.test("Telegram gives only the actionable original ordinal a confirmation button", async () => {
    const { message, args, selection } = await delivery(view_ref);
    assert.deepEqual(selection, { order_labels: ["1", "2", "3"], actionable_order_labels: ["3"] });
    const approve = keyboard.parse(args?.reply_markup).inline_keyboard.flat()
      .map(button => button.callback_data).filter(data => data.startsWith("session:approve:"));
    assert.deepEqual(approve, [`session:approve:${view_ref}:3`]);
    const callback = telegram_callback_for_tests(2, user_id);
    callback.callback_query.data = z.string().parse(approve[0]);
    callback.callback_query.message.message_id = message;
    tg.updates.push(callback);
    await wait_for_for_tests(() => f.jobs().some(job => job.item_id === available));
    assert.deepEqual(f.jobs(), [{ item_id: deferred, status: "cancelled" }, { item_id: available, status: "queued" }]);
  });
  await t.test("a history-only revision delivers without a keyboard", async () => {
    const history = publication.parse(await f.remove(next, [rejected, deferred], available));
    const { args, selection } = await delivery(history.approve.args.view_ref);
    assert.deepEqual(selection, { order_labels: ["1", "2"], actionable_order_labels: [] });
    assert.ok(args);
    assert.equal(args.reply_markup, undefined);
    assert.doesNotMatch(history.text, /\/choose approve|确认只登记/u);
    assert.equal((await f.choose(history, [rejected])).reason, "already_decided");
    assert.equal((await f.choose(history, [deferred])).reason, "needs_new_item");
  });
  assert.equal(f.db.prepare("SELECT count(*) n FROM order_attempts").get()?.n, 0);
});

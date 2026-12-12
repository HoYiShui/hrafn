import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { z } from "zod";
import { session_confirmation } from "../../src/contracts/session.js";
import { create_core_fixture_for_tests, wait_for_for_tests } from "./core-fixture.js";

const content = { trading_logic: "趋势回撤", entry_exit_conditions: "收回前低后观察，跌破退出", position_management: "分批" };
const bind = (account_ref = "demo-open") => ({ kind: "account_bind", account_ref });
const unbind = (binding_ref: string) => ({ kind: "account_unbind", binding_ref });
const system = { kind: "system_version", content };
const root = "/v1/sessions";

async function setup_for_tests(t: TestContext) {
  const f = await create_core_fixture_for_tests(t);
  const core = await f.start();
  const post = async (session: string, body: object, id: string = randomUUID(), status = 200) => {
    const reply = await f.api(session ? `${root}/${session}` : root, { method: "POST", id, body });
    assert.equal(reply.status, status, JSON.stringify(await reply.clone().json()));
    return z.looseObject({}).parse(await reply.json());
  };
  const create = async (name: string) => {
    const created = await post("", { name });
    assert.match(z.string().parse(created.text), /选择.*账户/);
    return z.uuid().parse(created.session_ref);
  };
  const history = async (session: string) => z.object({
    bindings: z.array(z.object({ status: z.string() })), versions: z.array(z.object({ content: z.unknown() })),
  }).parse(await (await f.api(`${root}/${session}`)).json());
  const approve = (session: string, display: Record<string, unknown>, id?: string) =>
    post(session, session_confirmation.parse(display.approve), id);
  const release = async (session: string, value: unknown) => {
    const binding = z.uuid().parse(value);
    const closing = await approve(session, await post(session, unbind(binding)));
    assert.equal(closing.state, "closing");
    using db = new DatabaseSync(f.db, { readOnly: true });
    await wait_for_for_tests(() => db.prepare("SELECT status FROM account_bindings WHERE id=?").get(binding)?.status === "closed");
    return closing;
  };
  return { ...f, core, post, create, history, approve, release };
}

test("core preserves separate confirmations and invalidates both sides of a delayed binding", async (t) => {
  const f = await setup_for_tests(t);
  const a = await f.create("A");
  const b = await f.create("B");
  const draft = await f.post(a, system);
  using audit = new DatabaseSync(f.db, { readOnly: true });
  const observation = audit.prepare(`SELECT content_json FROM context_records WHERE account_id='demo-open' AND kind='observation'`);
  const before = observation.all();
  assert.equal(before.length, 1);
  const facts = JSON.parse(z.string().parse(before[0]?.content_json));
  assert.equal(facts.positions.length, 1);
  assert.equal(facts.open_orders.length, 1);
  const old_account = await f.post(b, bind());
  const old_session = await f.post(a, bind("demo-empty"));
  const display = await f.post(a, bind());
  assert.match(z.string().parse(display.text), /持仓.*挂单/);
  const active = await f.approve(a, display, "winner");
  assert.equal(active.state, "active");
  assert.equal(active.generation, 1);
  assert.equal((await f.history(a)).versions.length, 0);
  const confirmed = await f.approve(a, draft);
  assert.equal(confirmed.state, "confirmed");
  assert.deepEqual((await f.history(a)).versions[0]?.content, content);
  const occupied = await f.approve(b, old_account, "occupied");
  assert.equal(occupied.reason, "account_occupied");
  assert.equal(occupied.owner_session_ref, a);
  await f.release(a, active.binding_ref);
  assert.equal((await f.approve(b, old_account)).reason, "account_changed");
  assert.equal((await f.approve(a, old_session)).reason, "session_changed");
  const rebound = await f.approve(b, await f.post(b, bind()));
  assert.equal(rebound.generation, 2);
  f.core.child.kill("SIGTERM");
  await f.core.finished;
  await f.start();
  assert.deepEqual(await f.approve(a, display, "winner"), active);
  assert.deepEqual(await f.approve(b, old_account, "occupied"), occupied);
  await f.post(a, session_confirmation.parse(draft.approve), "winner", 409);
  assert.equal((await f.history(a)).bindings[0]?.status, "closed");
  assert.equal((await f.history(b)).bindings[0]?.status, "active");
  using db = new DatabaseSync(f.db, { readOnly: true });
  assert.equal(db.prepare("SELECT count(*) n FROM order_attempts").get()?.n, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM account_bindings WHERE closed_at IS NULL").get()?.n, 1);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  assert.deepEqual(observation.all(), before);
  assert.equal(db.prepare(`SELECT count(*) n FROM jobs WHERE kind='submit_order'`).get()?.n, 0);
});

test("HTTP verifies authority, complete selection, stable rejection and the Session text barrier", async t => {
  const f = await setup_for_tests(t);
  const a = await f.create("A");
  const b = await f.create("B");
  const display = await f.post(a, bind());
  const approval = session_confirmation.parse(display.approve);
  const args = { method: "POST", id: "unauthorized", authorized: false, body: approval };
  assert.equal((await f.api(`${root}/${a}`, args)).status, 401);
  assert.equal((await f.api(`${root}/${a}`, { authorized: false })).status, 401);
  await f.post("general", approval, "general", 404);
  await f.post(a, { ...approval, principal: "user" }, "forged", 400);
  await f.post(a, { ...approval, kind: "record_order_confirmation" }, "trade", 400);
  await f.post(a, { kind: "account_bind", account_ref: "external" }, "unknown", 400);
  const refused = await f.post(b, approval, "other");
  assert.equal(refused.reason, "invalid_selection");
  await f.post(a, approval, "other", 409);
  assert.deepEqual(await f.post(b, approval, "other"), refused);
  const draft = await f.post(b, { ...system, arrangement: { judgment: "回撤", capital: "试验", risk: "中止" } });
  const combined = session_confirmation.parse(draft.approve);
  assert.equal(combined.kind, "record_system_confirmation");
  const partial = { ...combined, args: { ...combined.args, items: combined.args.items.slice(0, 1) } };
  assert.equal((await f.post(b, partial)).reason, "invalid_selection");
  assert.equal((await f.post(b, combined)).state, "confirmed");
  const later = { ...approval, args: { ...approval.args, decision: "defer" } };
  assert.equal((await f.post(a, later, "later")).state, "deferred");
  await f.post(a, approval, "later", 409);
  const cli = await f.cli(["send", "--request-id", "pending", "--scope", `session:${a}`], JSON.stringify(approval));
  assert.equal(cli.status, 0, cli.stderr);
  const blocked = await f.post(a, approval, "blocked");
  assert.equal(blocked.reason, "pending_text");
  assert.deepEqual(await f.post(a, approval, "blocked"), blocked);
  const rejected = await f.post(b, bind());
  const reject = session_confirmation.parse(rejected.approve);
  reject.args.decision = "reject";
  assert.equal((await f.post(b, reject)).state, "rejected");
  assert.equal((await f.approve(b, rejected)).reason, "already_decided");
  using db = new DatabaseSync(f.db, { readOnly: true });
  assert.equal(db.prepare("SELECT count(*) n FROM account_bindings").get()?.n, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM proposal_items WHERE approval_decision_id IS NOT NULL").get()?.n, 2);
  assert.equal(db.prepare("SELECT count(*) n FROM inbox_events WHERE source_event_id='unauthorized'").get()?.n, 0);
  const result = await f.cli(["result", "--request-id", "blocked", "--scope", `session:${a}`]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).text, blocked.text);
});

test("new versions need completed episode evidence and leave old content intact", async t => {
  const f = await setup_for_tests(t);
  const id = await f.create("versioned");
  const stale = await f.post(id, system);
  const v1 = await f.approve(id, await f.post(id, system));
  assert.equal((await f.approve(id, stale)).reason, "version_changed");
  assert.equal((await f.post(id, system)).reason, "invalid_basis");
  const episode = randomUUID();
  const upgrade = { ...system, completed_episode_refs: [episode], content: { ...content, position_management: "调整" } };
  assert.equal((await f.post(id, upgrade)).reason, "invalid_basis");
  using db = new DatabaseSync(f.db);
  db.exec("PRAGMA foreign_keys=ON");
  assert.throws(() => db.prepare(`INSERT INTO trading_sessions (id,system_id,status,route_json,schema_version,created_at)
    SELECT ?,system_id,'active','{}',1,created_at FROM trading_sessions WHERE id=?`).run(randomUUID(), id), /UNIQUE/);
  const record = db.prepare(`INSERT INTO context_records
    (id,kind,session_id,scope_json,source,revision,content_json,schema_version,created_at) VALUES (?,?,?,'{}','synthetic',1,'{}',1,?)`);
  record.run("opened", "attribution", id, Date.now());
  record.run("ended", "receipt", id, Date.now());
  db.prepare(`INSERT INTO trading_episodes (id,session_id,system_id,pinned_version_id,status,attribution_record_id,
    closure_record_id,started_at,finished_at) SELECT ?,id,system_id,default_version_id,'ended','opened','ended',?,?
    FROM trading_sessions WHERE id=?`).run(episode, Date.now(), Date.now(), id);
  const v2 = await f.approve(id, await f.post(id, upgrade));
  assert.equal(v2.state, "confirmed");
  assert.notEqual(v1.version_ref, v2.version_ref);
  assert.equal(db.prepare("SELECT pinned_version_id FROM trading_episodes").get()?.pinned_version_id, v1.version_ref);
  assert.deepEqual((await f.history(id)).versions.map(item => item.content), [content, upgrade.content]);
  assert.throws(() => db.exec("UPDATE system_versions SET definition_json='{}'"), /immutable/);
});

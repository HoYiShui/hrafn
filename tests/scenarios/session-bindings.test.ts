import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { z } from "zod";
import { advance_run } from "../../src/agent/loop.js";
import { preference_preview, preference_state } from "../../src/contracts/preferences.js";
import { session_confirmation } from "../../src/contracts/session.js";
import { session_navigation_listing } from "../../src/contracts/session-dialogue.js";
import { open_database } from "../../src/store/db.js";
import { create_stepper_for_tests, reply } from "../recovery/run-fixtures.js";
import { create_core_fixture_for_tests, wait_for_for_tests } from "./core-fixture.js";

const content = { trading_logic: "趋势回撤", entry_exit_conditions: "收回前低后观察，跌破退出", position_management: "分批" };
const bind = (account_ref = "demo-open") => ({ kind: "account_bind", account_ref });
const unbind = (binding_ref: string) => ({ kind: "account_unbind", binding_ref });
const system = { kind: "system_version", content };
const root = "/v1/sessions";

async function setup_for_tests(t: TestContext, env?: NodeJS.ProcessEnv) {
  const f = await create_core_fixture_for_tests(t);
  const core = await f.start(env);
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

test("default connection preselection follows inheritance without changing AccountBinding or authorization", { timeout: 45_000 }, async t => {
  const env = { CONFIG_AUTH_TOKEN: randomUUID() };
  const f = await setup_for_tests(t, env);
  const a = await f.create("A");
  const b = await f.create("B");
  const active = await f.approve(a, await f.post(a, bind()), "bind-original");
  assert.equal(active.state, "active");
  using sql = new DatabaseSync(f.db, { readOnly: true });
  function protected_rows() {
    return ["accounts", "account_bindings", "proposal_decisions", "proposal_decision_items", "order_attempts"]
      .map(table => sql.prepare(`SELECT * FROM ${table}`).all());
  }
  const before = protected_rows();
  async function manage(path: string, body?: object) {
    const response = await fetch(`http://127.0.0.1:${f.port}/v1/preferences/${path}`, {
      headers: { authorization: `Bearer ${env.CONFIG_AUTH_TOKEN}`, "content-type": "application/json", "idempotency-key": randomUUID() },
      ...(body && { method: "POST", body: JSON.stringify(body) }), signal: AbortSignal.timeout(6000),
    });
    return { status: response.status, body: await response.json() };
  }
  const preview_response = preference_preview.extend({ schema_version: z.literal(1) });
  const state_response = preference_state.extend({ schema_version: z.literal(1) });
  const preselect = (value: string) => ({ action: "set", key: "default_connection", value });
  async function confirm(path: string, edit: object, preview?: { expected_version: number; preview_id: string }) {
    const { expected_version, preview_id } = preview ?? preview_response.parse((await manage(`${path}/preview`, edit)).body);
    return manage(path, { ...edit, expected_version, preview_id, confirmed: true });
  }
  assert.equal((await confirm("global", preselect("connection-1"))).status, 200);
  assert.equal((await confirm(`session/${b}`, preselect("connection-2"))).status, 200);
  const clear = { action: "clear", key: "default_connection" };
  const stale = preview_response.parse((await manage(`session/${b}/preview`, clear)).body);
  assert.equal(stale.impact, "CONNECTION_PRESELECTION_ONLY");
  assert.equal(stale.proposed.effective.default_connection.value, "connection-1");
  assert.equal((await confirm("global", preselect("connection-3"))).status, 200);
  assert.deepEqual((await confirm(`session/${b}`, clear, stale)).body, { schema_version: 1, error: { code: "PREVIEW_CONFLICT" } });
  const read = async (id: string) => state_response.parse((await manage(`session/${id}`)).body);
  assert.deepEqual((await read(a)).effective.default_connection, { value: "connection-3", source: "global", source_version: 2 });
  assert.deepEqual((await read(b)).effective.default_connection, { value: "connection-2", source: "session", source_version: 1 });
  assert.equal((await confirm(`session/${b}`, clear)).status, 200);
  f.core.child.kill("SIGTERM");
  assert.equal((await f.core.finished).status, 0);
  await f.start(env);
  const direct = await read(b);
  assert.equal(direct.explicit.default_connection, null);
  assert.deepEqual(direct.effective.default_connection, (await read(a)).effective.default_connection);
  const cli = await f.cli(["preferences", `session:${b}`], "", env);
  assert.equal(cli.status, 0, cli.stderr);
  assert.deepEqual(JSON.parse(cli.stdout), direct);
  assert.deepEqual(protected_rows(), before);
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

test("only explicit withdrawal of one mistaken text permits a fresh unbind confirmation after restart", async t => {
  const f = await setup_for_tests(t);
  const a = await f.create("A");
  const b = await f.create("B");
  const active = await f.approve(a, await f.post(a, bind()));
  const send = async (id: string) => {
    const response = await f.api(`/v1/messages?scope=session:${a}`, { method: "POST", id, body: { text: "我选 demo-open" } });
    assert.equal(response.status, 201);
    const receipt = z.object({ event_ref: z.uuid(), notice: z.string() }).parse(await response.json());
    assert.ok(receipt.notice.includes(receipt.event_ref));
    assert.match(receipt.notice, /withdraw_text/);
    return receipt.event_ref;
  };
  const first = await send("first");
  const second = await send("second");
  const draft = unbind(z.uuid().parse(active.binding_ref));
  const original = await f.post(a, draft);
  const refusal = await f.approve(a, original, "refused");
  assert.equal(refusal.reason, "pending_text");
  f.core.child.kill("SIGTERM");
  await f.core.finished;
  await f.start();
  const fresh = await f.post(a, draft);
  assert.equal((await f.approve(a, fresh)).reason, "pending_text");
  const withdraw = (input_ref: string) => ({ kind: "withdraw_text", input_ref });
  await f.post(a, { kind: "withdraw_text", input_refs: [first, second] }, "batch", 400);
  await f.post(a, { ...withdraw(first), decision: "approve" }, "conflated", 400);
  const general = await f.api("/v1/messages", { method: "POST", id: "general", body: { text: JSON.stringify(withdraw(first)) } });
  const general_ref = z.object({ event_ref: z.uuid() }).parse(await general.json()).event_ref;
  assert.equal((await f.post(a, withdraw(general_ref))).reason, "not_withdrawable");
  const withdrawn = await f.post(a, withdraw(first), "withdraw");
  assert.equal(withdrawn.state, "withdrawn");
  assert.equal(refusal.pending_input_ref, first);
  assert.match(z.string().parse(refusal.text), /withdraw_text/);
  assert.deepEqual(await f.post(a, withdraw(first), "withdraw"), withdrawn);
  await f.post(a, withdraw(second), "withdraw", 409);
  assert.equal((await f.post(b, withdraw(second))).reason, "not_withdrawable");
  assert.equal((await f.post(a, withdraw(first))).reason, "not_withdrawable");
  assert.equal((await f.approve(a, fresh)).pending_input_ref, second);
  assert.equal((await f.post(a, withdraw(second))).state, "withdrawn");
  assert.deepEqual(await f.approve(a, original, "refused"), refusal);
  assert.equal((await f.history(a)).bindings[0]?.status, "active");
  assert.equal(await send("first"), first);
  assert.equal((await f.approve(a, fresh)).state, "closing");
  using db = new DatabaseSync(f.db, { readOnly: true });
  await wait_for_for_tests(() => db.prepare("SELECT status FROM account_bindings").get()?.status === "closed");
  const event = db.prepare("SELECT * FROM inbox_events WHERE id=?").get(first);
  assert.equal(event?.semantic_status, "processed");
  assert.equal(JSON.parse(z.string().parse(event?.payload_json)).text, "我选 demo-open");
  assert.equal(JSON.parse(z.string().parse(event?.processing_json)).withdrawn_by_input_ref, withdrawn.input_ref);
  assert.equal(db.prepare("SELECT count(*) n FROM proposal_decisions WHERE outcome='accepted'").get()?.n, 2);
});

test("withdrawal retires only the idle Session wakeup in scan_ready_scopes and CLI inspect", async t => {
  const f = await setup_for_tests(t);
  const id = await f.create("idle");
  const send = async (key: string) => {
    const response = await f.api(`/v1/messages?scope=session:${id}`, { method: "POST", id: key, body: { text: "我选 demo-open" } });
    return z.object({ scope_ref: z.uuid(), event_ref: z.uuid() }).parse(await response.json());
  };
  const first = await send("first");
  const { scope_ref, event_ref } = await send("second");
  const db = await open_database(f.db);
  t.after(() => db.close());
  const check = async (ready: boolean, queued: number, running: number) => {
    const scopes = await db.execute("scan_ready_scopes", undefined);
    const inspect = await f.cli(["inspect", "--db", f.db, "--scope", scope_ref]);
    assert.equal(inspect.status, 0, inspect.stderr);
    const { jobs } = z.object({ jobs: z.object({ counts: z.object({ queued: z.int(), running: z.int() }) }) }).parse(JSON.parse(inspect.stdout));
    assert.deepEqual({ ready: scopes.some(scope => scope === scope_ref), ...jobs.counts }, { ready, queued, running });
  };
  const draft = await f.post(id, bind());
  const original = await f.approve(id, draft, "blocked");
  assert.equal(original.reason, "pending_text");
  const withdraw = async (input_ref: string) => {
    assert.equal((await f.post(id, { kind: "withdraw_text", input_ref })).state, "withdrawn");
  };
  await withdraw(first.event_ref);
  await check(true, 1, 0);
  await withdraw(event_ref);
  await check(false, 0, 0);
  assert.deepEqual(await f.approve(id, draft, "blocked"), original);
  assert.deepEqual((await f.history(id)).bindings, []);
  assert.equal((await f.approve(id, draft)).state, "active");
  const next = await send("third");
  await check(true, 1, 0);
  const claim = await db.execute("claim_scope_work", { scope_ref, lease_owner: "offline", lease_ms: 30000 });
  assert.ok(claim);
  await withdraw(next.event_ref);
  await check(false, 0, 1);
  assert.equal(await db.execute("finalize_run_if_idle", claim), "succeeded");
  await check(false, 0, 0);
});

test("Session result distinguishes queued text from a failed Run and preserves the original refusal", async t => {
  const f = await setup_for_tests(t);
  const session = await f.create("offline");
  const draft = await f.post(session, bind());
  const args = ["--scope", `session:${session}`, "--request-id", "offline"];
  const sent = await f.cli(["send", ...args], "question");
  assert.equal(sent.status, 0);
  const { scope_ref, event_ref } = z.object({ scope_ref: z.uuid(), event_ref: z.uuid() }).parse(JSON.parse(sent.stdout));
  const result = () => f.cli(["result", ...args]);
  assert.equal((await result()).status, 9);
  const db = await open_database(f.db);
  try {
    const claim = await db.execute("claim_scope_work", { scope_ref, lease_owner: "offline", lease_ms: 30000 });
    assert.ok(claim);
    const step = await db.execute("prepare_run_step", { claim, model: { provider: "offline", model: "test", request_json: "{}" } });
    assert.equal(step.kind, "model");
    assert.equal(JSON.parse((await result()).stdout).state, "pending");
    await db.execute("record_model_failure", { claim, model_call_ref: step.model_call_ref, status: "max_tokens" });
  } finally { await db.close(); }
  assert.equal(JSON.parse((await result()).stdout).state, "failed");
  const refused = await f.approve(session, draft, "blocked");
  assert.equal(refused.reason, "pending_text");
  assert.equal(refused.pending_input_ref, event_ref);
  assert.equal((await f.post(session, { kind: "withdraw_text", input_ref: event_ref })).state, "withdrawn");
  assert.equal(JSON.parse((await result()).stdout).state, "no_reply");
  assert.deepEqual(await f.approve(session, draft, "blocked"), refused);
  assert.equal((await f.approve(session, draft, "new")).state, "active");
});

test("withdrawal cannot resolve an incorporated blocking clarification", async t => {
  const f = await setup_for_tests(t);
  const id = await f.create("clarification");
  const display = await f.post(id, bind());
  const response = await f.api(`/v1/messages?scope=session:${id}`, { method: "POST", id: "ambiguous", body: { text: "等等" } });
  const { scope_ref, event_ref } = z.object({ scope_ref: z.uuid(), event_ref: z.uuid() }).parse(await response.json());
  using sql = new DatabaseSync(f.db);
  const db = await open_database(f.db);
  try {
    const claim = await db.execute("claim_scope_work", { scope_ref, lease_owner: "offline", lease_ms: 30000 });
    assert.ok(claim);
    const target = sql.prepare("SELECT id FROM proposals").get()?.id;
    await advance_run(db, claim, { ...create_stepper_for_tests(sql), async request_model() {
      const incorporated = sql.prepare("SELECT run_id,semantic_status FROM inbox_events WHERE id=?").get(event_ref);
      assert.equal(incorporated?.run_id, claim.run_ref);
      assert.equal(incorporated?.semantic_status, "pending");
      assert.equal((await f.post(id, { kind: "withdraw_text", input_ref: event_ref })).reason, "not_withdrawable");
      return { ...reply, tools: reply.tools.map(tool => ({ ...tool,
        args_json: JSON.stringify({ kind: "blocking_clarification", targets: [target] }) })) };
    } });
  } finally { await db.close(); }
  const row = sql.prepare("SELECT * FROM inbox_events WHERE id=?");
  const before = row.get(event_ref);
  assert.equal(before?.semantic_status, "needs_clarification");
  assert.equal((await f.post(id, { kind: "withdraw_text", input_ref: event_ref })).reason, "not_withdrawable");
  assert.deepEqual(row.get(event_ref), before);
  assert.equal((await f.approve(id, display)).reason, "pending_text");
});

test("new versions need completed episode evidence and leave old content intact", async t => {
  const f = await setup_for_tests(t);
  const id = await f.create("versioned");
  const awaiting_confirmation = async () => {
    const response = await f.api(`${root}?navigation=1`);
    assert.equal(response.status, 200);
    const { sessions } = z.object({ sessions: z.array(session_navigation_listing) }).parse(await response.json());
    return sessions.find(session => session.session_ref === id)?.activity.awaiting_confirmation;
  };
  const stale = await f.post(id, system);
  assert.equal(await awaiting_confirmation(), true);
  const arrangement = await f.post(id, { kind: "arrangement", arrangement: { judgment: "回撤", capital: "试验", risk: "中止" } });
  const v1 = await f.approve(id, await f.post(id, system));
  assert.equal(v1.state, "confirmed");
  assert.equal(await awaiting_confirmation(), true, "the separate arrangement can still be approved");
  assert.equal((await f.approve(id, arrangement)).state, "confirmed");
  assert.equal(await awaiting_confirmation(), false, "the remaining version proposal is already stale");
  assert.equal((await f.approve(id, stale)).reason, "version_changed");
  assert.equal(await awaiting_confirmation(), false);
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

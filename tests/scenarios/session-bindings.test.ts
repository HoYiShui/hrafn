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
});

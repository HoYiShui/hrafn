import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { setTimeout } from "node:timers/promises";
import { z } from "zod";
import type { demo_account } from "../../src/contracts/session.js";
import { create_core_fixture_for_tests, wait_for_for_tests } from "./core-fixture.js";
import { create_simulator_for_tests } from "./simulator/fixture.js";
import type { ledger_snapshot } from "./simulator/protocol.js";

type Ledger = z.infer<typeof ledger_snapshot>;

async function open_session_for_tests(app: Awaited<ReturnType<typeof create_core_fixture_for_tests>>,
  account_ref: z.infer<typeof demo_account>) {
  async function post(path: string, body: unknown) {
    const response = await app.api(path, { method: "POST", id: randomUUID(), body: z.looseObject({}).parse(body) });
    assert.equal(response.status, 200);
    return z.looseObject({ state: z.string() }).parse(await response.json());
  }
  const session = await post("/v1/sessions", { name: account_ref });
  const path = `/v1/sessions/${z.uuid().parse(session.session_ref)}`;
  const decide = async (body: object) => post(path, (await post(path, body)).approve);
  const system = await decide({ kind: "system_version", content: { trading_logic: "synthetic",
    entry_exit_conditions: "synthetic", position_management: "synthetic" } });
  const binding = await decide({ kind: "account_bind", account_ref });
  assert.equal(binding.state, "active");
  const intent = { action: "place", account_ref, binding_ref: z.uuid().parse(binding.binding_ref),
    system_version_ref: z.uuid().parse(system.version_ref), market: "BTC", side: "buy", position_effect: "increase",
    quantity: { kind: "absolute", unit: "base", quantity: "0.01" }, method: { kind: "market" }, protections: [],
    account_impact: "synthetic" };
  return async () => {
    const approval = await decide({ kind: "order", items: [intent] });
    assert.equal(approval.state, "approved");
    const [item_ref] = z.tuple([z.uuid()]).parse(approval.item_refs);
    return item_ref;
  };
}

async function start_fixture_for_tests(t: TestContext, fault: "normal" | "defer_acceptance") {
  const app = await create_core_fixture_for_tests(t);
  const simulator = await create_simulator_for_tests();
  t.after(() => simulator.dispose());
  const { send_access } = await simulator.start();
  const core = await app.start({ HRAFN_SIM_SEND_PORT: String(send_access.port), HRAFN_SIM_SEND_TOKEN: send_access.token,
    HRAFN_SIM_FAULT: fault });
  const [approve_empty, approve_open] = await Promise.all([
    open_session_for_tests(app, "demo-empty"), open_session_for_tests(app, "demo-open"),
  ]);
  return { app, simulator, core, approve_empty, approve_open };
}

async function wait_for_ledger_for_tests(simulator: Awaited<ReturnType<typeof create_simulator_for_tests>>,
  ready: (ledger: Ledger) => boolean, message: string) {
  const deadline = performance.now() + 5000;
  for (;;) {
    const ledger = await simulator.inspect();
    if (ready(ledger)) return ledger;
    assert.ok(performance.now() < deadline, message);
    await setTimeout(20);
  }
}

test("two Sessions send normally through their own demo accounts", async t => {
  const f = await start_fixture_for_tests(t, "normal");
  using db = new DatabaseSync(f.app.db, { readOnly: true, timeout: 1000 });
  const [empty, open] = await Promise.all([f.approve_empty(), f.approve_open()]);
  const attempt = db.prepare("SELECT status FROM order_attempts WHERE item_id=?");
  await wait_for_for_tests(() => [empty, open].every(item => attempt.get(item)?.status === "succeeded"));
  f.core.child.kill("SIGTERM");
  const stopped = await f.core.finished;
  assert.equal(stopped.status, 0, stopped.stderr);
  const ledger = await f.simulator.inspect();
  assert.deepEqual(ledger.receipts.map(({ request }) => request.account_id).sort(), ["sim-demo-empty", "sim-demo-open"]);
  assert.equal(ledger.orders.length, 2);
});

test("a deferred demo account keeps its next item queued while the other account sends", async t => {
  const f = await start_fixture_for_tests(t, "defer_acceptance");
  using db = new DatabaseSync(f.app.db, { readOnly: true, timeout: 1000 });
  const attempt = db.prepare("SELECT status,client_order_id FROM order_attempts WHERE item_id=?");
  const first_item = await f.approve_empty();
  const held = await wait_for_ledger_for_tests(f.simulator, ledger => ledger.receipts.length > 0,
    "the simulator never received the first demo-empty request");
  const [first] = held.receipts;
  assert.ok(first);
  assert.equal(first.request.account_id, "sim-demo-empty");
  assert.equal(first.request.client_order_id, attempt.get(first_item)?.client_order_id);
  assert.equal(first.peer_closed_at_ms, null);
  assert.equal(held.orders.length, 0);
  assert.equal(attempt.get(first_item)?.status, "running");

  const queued = await f.approve_empty();
  const other = await f.approve_open();
  const overlap = await wait_for_ledger_for_tests(f.simulator, ledger => ledger.receipts.length > 1,
    "demo-open did not reach the simulator while demo-empty was held");
  const [, second] = overlap.receipts;
  assert.ok(second);
  assert.equal(overlap.receipts[0]?.peer_closed_at_ms, null);
  assert.equal(overlap.orders.length, 0);
  assert.equal(second.request.account_id, "sim-demo-open");
  assert.equal(second.request.client_order_id, attempt.get(other)?.client_order_id);
  const { account_id, client_order_id } = second.request;
  await f.simulator.release({ account_id, client_order_id });
  await wait_for_for_tests(() => attempt.get(other)?.status === "succeeded");
  const progressed = await f.simulator.inspect();
  assert.equal(progressed.receipts.length, 2);
  assert.equal(progressed.receipts[0]?.peer_closed_at_ms, null);
  assert.equal(attempt.get(first_item)?.status, "running");
  assert.equal(attempt.get(queued), undefined);
  assert.equal(db.prepare("SELECT status FROM jobs WHERE kind='submit_order' AND item_id=?").get(queued)?.status, "queued");

  const first_ref = { account_id: first.request.account_id, client_order_id: first.request.client_order_id };
  await f.simulator.release(first_ref);
  const resumed = await wait_for_ledger_for_tests(f.simulator, ledger => ledger.receipts.length > 2,
    "the next demo-empty request did not follow the first reply");
  const [, , last] = resumed.receipts;
  assert.ok(last);
  assert.equal(last.request.account_id, "sim-demo-empty");
  assert.equal(last.request.client_order_id, attempt.get(queued)?.client_order_id);
  assert.equal(last.peer_closed_at_ms, null);
  assert.equal(attempt.get(first_item)?.status, "succeeded");

  f.core.child.kill("SIGTERM");
  const stopped = await f.core.finished;
  assert.equal(stopped.status, 0, stopped.stderr);
  const closed = await wait_for_ledger_for_tests(f.simulator, ledger => ledger.receipts[2]?.peer_closed_at_ms != null,
    "shutdown did not close the held simulator request");
  assert.equal(attempt.get(queued)?.status, "response_lost");
  assert.equal(closed.receipts.length, 3);
  assert.equal(closed.submissions.length, 3);
  assert.equal(closed.orders.length, 2);
});

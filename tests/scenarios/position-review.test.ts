import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { z } from "zod";
import { session_facts } from "../../src/contracts/facts.js";
import { session_command, session_confirmation } from "../../src/contracts/session.js";
import { initialize_connection, run_transaction } from "../../src/store/db-connection.js";
import { session_operations, type SessionRequest } from "../../src/tool_runtime/session.js";
import { record_synthetic_execution_observation } from "../../src/trading/synthetic-execution-facts.js";
import { create_core_fixture_for_tests, wait_for_for_tests } from "./core-fixture.js";
import { create_sender_for_tests, create_simulator_for_tests } from "./simulator/fixture.js";

async function start_review_fixture(t: TestContext) {
  const app = await create_core_fixture_for_tests(t);
  const simulator = await create_simulator_for_tests();
  t.after(() => simulator.dispose());
  const { send_access } = await simulator.start();
  await app.start({ HRAFN_SIM_SEND_PORT: String(send_access.port), HRAFN_SIM_SEND_TOKEN: send_access.token,
    HRAFN_SIM_FAULT: "partial_fill", HRAFN_SIM_FILL_QUANTITIES: "0.1,0.1" }, "src/bootstrap/role-process.ts");
  const audit = new DatabaseSync(app.db, { readOnly: true });
  t.after(() => audit.close());
  const root = "/v1/sessions";
  async function post(path: string, body: object) {
    const response = await app.api(path, { method: "POST", id: randomUUID(), body });
    assert.equal(response.status, 200);
    return response.json();
  }
  const create = async () => z.object({ session_ref: z.uuid() }).parse(await post(root, { name: "Position review" })).session_ref;
  const confirm = async (session: string, draft: object) => {
    const path = `${root}/${session}`;
    const { approve } = z.object({ approve: z.looseObject({}) }).parse(await post(path, draft));
    return post(path, approve);
  };
  async function positions(session: string) {
    const response = await app.api(`${root}/${session}/facts?refresh=1`);
    assert.equal(response.status, 200);
    const { account } = session_facts.extend({ schema_version: z.literal(1) }).parse(await response.json());
    assert.ok("positions" in account && account.positions.kind === "known");
    return account.positions.value.map(({ market, side, quantity }) => ({ market, side, quantity }));
  }
  async function reviews(session: string) {
    const response = await app.api(`${root}/${session}`);
    assert.equal(response.status, 200);
    const history = z.object({ context: z.object({ records: z.array(z.object({ source: z.string(), content: z.unknown() })) }) })
      .parse(await response.json());
    return history.context.records.filter(record => record.source === "position_review");
  }
  const outbox = () => audit.prepare(`SELECT s.session_id,m.status,m.content_json,m.target_snapshot_json FROM outbox_messages m
    JOIN conversation_scopes s ON s.id=m.scope_id WHERE m.dedupe_key LIKE 'position-review:%'`).all().map(row => ({ ...row }));
  return { create, confirm, positions, reviews, outbox, audit, simulator,
    simulate_external_order: create_sender_for_tests(send_access).submit_order };
}

test("nonempty onboarding shows exposure and an unexplained change asks once in the original Session", async t => {
  const f = await start_review_fixture(t);
  const session = await f.create();
  const other = await f.create();
  await f.confirm(session, { kind: "account_bind", account_ref: "demo-open" });
  assert.deepEqual(await f.positions(session), [{ market: "BTC", side: "long", quantity: "1" }]);
  assert.deepEqual(await f.reviews(session), []);
  assert.deepEqual(f.outbox(), []);

  const external_ref = `synthetic-${randomUUID()}`;
  assert.equal((await f.simulate_external_order({ account_id: "sim-demo-open", client_order_id: external_ref, fault: "partial_fill",
    quantity: "0.5", fill_quantities: ["0.1", "0.15"], trade: { market: "BTC", side: "sell", position_effect: "reduce" } })).kind,
    "accepted");
  const automatic = f.audit.prepare(`SELECT count(*) n FROM context_records WHERE session_id=? AND source='position_review'`);
  await wait_for_for_tests(() => automatic.get(session)?.n === 1, 25_000);
  assert.equal(f.outbox().length, 1);
  const remaining = [{ market: "BTC", side: "long", quantity: "0.75" }];
  assert.deepEqual(await f.positions(session), remaining);
  assert.deepEqual(await f.positions(session), remaining);
  const records = await f.reviews(session);
  assert.equal(records.length, 1);
  const content = z.strictObject({ kind: z.literal("position_review"), text: z.string() }).parse(records[0]?.content);
  assert.match(content.text, /待核对/);
  assert.match(content.text, /请.*轮次/);
  assert.doesNotMatch(content.text, /用户操作|demo-open|0\.75|BTC/);
  assert.deepEqual(await f.reviews(other), []);
  assert.deepEqual(f.outbox(), [{ session_id: session, status: "sent", content_json: JSON.stringify({ text: content.text }),
    target_snapshot_json: '{"channel":"http"}' }]);
  for (const table of ["orders", "fills", "order_attempts", "trading_episodes"]) {
    assert.equal(f.audit.prepare(`SELECT count(*) n FROM ${table}`).get()?.n, 0);
  }
});

test("a normal partial fill is explained before the reconciler writes any fills", async t => {
  const f = await start_review_fixture(t);
  const session = await f.create();
  const { version_ref } = z.object({ version_ref: z.uuid() }).parse(await f.confirm(session, { kind: "system_version", content: {
    trading_logic: "synthetic", entry_exit_conditions: "synthetic", position_management: "synthetic",
  } }));
  const { binding_ref } = z.object({ binding_ref: z.uuid() }).parse(await f.confirm(session, { kind: "account_bind", account_ref: "demo-open" }));
  assert.deepEqual(await f.positions(session), [{ market: "BTC", side: "long", quantity: "1" }]);
  await f.confirm(session, { kind: "order", items: [{ action: "place", account_ref: "demo-open", binding_ref,
    system_version_ref: version_ref, market: "BTC", side: "sell", position_effect: "reduce",
    quantity: { kind: "absolute", quantity: "0.5", unit: "base" }, method: { kind: "market" },
    protections: [], account_impact: "Synthetic partial reduction" }] });
  const accepted = f.audit.prepare("SELECT client_order_id FROM order_attempts WHERE status='succeeded'");
  await wait_for_for_tests(() => !!accepted.get());
  assert.deepEqual(await f.positions(session), [{ market: "BTC", side: "long", quantity: "0.8" }]);
  const { client_order_id } = z.object({ client_order_id: z.string() }).parse(accepted.get());
  await f.simulator.fill_next({ account_id: "sim-demo-open", client_order_id }, { sequence: 3, quantity: "0.1" });
  assert.deepEqual(await f.positions(session), [{ market: "BTC", side: "long", quantity: "0.7" }]);
  assert.equal(f.audit.prepare("SELECT count(*) n FROM fills").get()?.n, 0);
  assert.deepEqual(await f.reviews(session), []);
  assert.deepEqual(f.outbox(), []);
});

test("a synthetic topic gets a readable review without creating a deliverable message", async t => {
  const dir = mkdtempSync(join(tmpdir(), "hrafn-review-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  using db = new DatabaseSync(join(dir, "review.sqlite"));
  await initialize_connection(db, 500);
  const write = <T>(op: () => T) => run_transaction(db, "write", 1, undefined, op);
  const origin: SessionRequest["origin"] = { channel: "telegram", source: "telegram:7", user_id: "8", raw: "synthetic",
    target: { channel: "telegram", chat_id: "-9", topic: { kind: "topic", topic_id: "10" } } };
  let now = Date.now();
  function command(operation: SessionRequest["operation"]) {
    const receipt = write(() => session_operations.record_session_command.run(db,
      { operation, origin, request_id: randomUUID(), now: now++, simulate: true }));
    assert.equal(receipt.kind, "receipt");
    return z.object({ result: z.looseObject({}) }).parse(JSON.parse(receipt.json)).result;
  }
  const session_ref = z.uuid().parse(command({ kind: "create", args: { name: "Synthetic topic" } }).session_ref);
  const account_ref = "demo-open";
  const display = command({ kind: "command", session_ref, command: session_command.parse({ kind: "account_bind", account_ref }) });
  const { args: { view_ref } } = session_confirmation.parse(display.approve);
  assert.equal(write(() => db.prepare(`UPDATE outbox_messages SET status='sent',finished_at=?,result_remote_message_id='42',
    delivery_result_json='{"kind":"sent"}' WHERE view_id=? AND status='queued'`).run(now, view_ref)).changes, 1);
  const confirmed = command({ kind: "button", session_ref, view_ref, decision: "approve", message_id: 42 });
  assert.equal(confirmed.state, "active", JSON.stringify(confirmed));
  const { binding_ref, generation } = z.object({ binding_ref: z.uuid(), generation: z.int().positive() }).parse(confirmed);
  const scope = { session_ref, account_ref, binding_ref, generation };
  function record(quantity: string, observed_at = now) {
    const positions = [{ market: "BTC", side: "long", quantity }];
    return write(() => record_synthetic_execution_observation(db, { ...scope, now: now++, observed_at,
      content: { positions, margin: { kind: "known", value: { asset: "USDC", available: "50000" } },
        execution: { frozen: false, combination: "independent", reducible: positions } } }));
  }
  assert.equal(record("1").kind, "recorded");
  assert.equal(record("1.0000").kind, "recorded");
  assert.equal(record("0.5", now - 31_000).kind, "blocked");
  const read = () => z.array(z.object({ source: z.string() }))
    .parse(session_operations.get_session_history.run(db, session_ref)?.context.records)
    .filter(row => row.source === "position_review");
  assert.deepEqual(read(), []);
  assert.equal(record("0.5").kind, "recorded");
  assert.equal(record("0.5").kind, "recorded");
  assert.equal(read()?.length, 1);
  assert.equal(db.prepare(`SELECT count(*) n FROM outbox_messages WHERE dedupe_key LIKE 'position-review:%'`).get()?.n, 0);
});

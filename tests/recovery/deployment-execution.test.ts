import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { z } from "zod";
import { session_facts } from "../../src/contracts/facts.js";
import { create_core_fixture_for_tests, run_entry_for_tests, wait_for_for_tests } from "../scenarios/core-fixture.js";
import { create_simulator_for_tests } from "../scenarios/simulator/fixture.js";

const display = z.object({ approve: z.looseObject({ kind: z.string() }) });
const subprocess_env = { TMPDIR: process.env.TMPDIR, TSX_DISABLE_CACHE: "1" };

test("takeover reconciles the original unknown order with core and agent offline and sends no duplicate", { timeout: 30_000 }, async t => {
  const f = await create_core_fixture_for_tests(t);
  const simulator = await create_simulator_for_tests();
  t.after(() => simulator.dispose());
  const { send_access, read_access } = await simulator.start();
  const core = await f.start({ ...subprocess_env, HRAFN_SIM_SEND_PORT: String(send_access.port), HRAFN_SIM_SEND_TOKEN: send_access.token,
    HRAFN_SIM_FAULT: "drop_reply" });

  async function post(path: string, body: object) {
    const res = await f.api(path, { method: "POST", id: randomUUID(), body });
    assert.equal(res.status, 200);
    return res.json();
  }
  const { session_ref } = z.object({ session_ref: z.uuid() }).parse(await post("/v1/sessions", { name: "offline takeover" }));
  const path = `/v1/sessions/${session_ref}`;
  async function decide(body: object) {
    return post(path, display.parse(await post(path, body)).approve);
  }
  const { version_ref } = z.object({ version_ref: z.uuid() }).parse(await decide({ kind: "system_version",
    content: { trading_logic: "synthetic", entry_exit_conditions: "synthetic", position_management: "synthetic" } }));
  const { binding_ref, generation } = z.object({ binding_ref: z.uuid(), generation: z.int().positive() })
    .parse(await decide({ kind: "account_bind", account_ref: "demo-empty" }));
  const checked = await f.cli(["facts", session_ref, "--refresh"], "", subprocess_env);
  assert.equal(checked.status, 0, checked.stderr);
  const { account } = session_facts.extend({ schema_version: z.literal(1) }).parse(JSON.parse(checked.stdout));
  assert.equal(account.status, "current");
  assert.ok("binding_ref" in account);
  assert.equal(account.account_ref, "demo-empty");
  assert.equal(account.binding_ref, binding_ref);
  assert.equal(account.generation, generation);
  assert.ok(account.source_time_us);
  assert.ok(BigInt(account.source_time_us) <= BigInt(account.observed_at_ms) * 1000n);

  const approved = await decide({ kind: "order", items: [{ action: "place", account_ref: "demo-empty", binding_ref,
    system_version_ref: version_ref, market: "BTC", side: "buy", position_effect: "increase",
    quantity: { kind: "absolute", quantity: "0.01", unit: "base" }, method: { kind: "market" },
    protections: [], account_impact: "synthetic" }] });
  const { item_refs: [item_ref] } = z.object({ state: z.literal("approved"), item_refs: z.tuple([z.uuid()]) }).parse(approved);
  using db = new DatabaseSync(f.db, { readOnly: true, timeout: 1000 });
  const attempt = db.prepare("SELECT id, client_order_id, binding_id, status FROM order_attempts WHERE item_id=?");
  await wait_for_for_tests(() => attempt.get(item_ref)?.status === "response_lost", 8000);
  assert.ok(core.child.kill("SIGTERM"));
  assert.equal((await core.finished).status, 0);
  await assert.rejects(f.api("/v1/health"), /fetch failed/);

  const original = z.object({ id: z.uuid(), client_order_id: z.string(), binding_id: z.literal(binding_ref),
    status: z.literal("response_lost") }).parse(attempt.get(item_ref));
  const before = await simulator.inspect();
  assert.equal(before.receipts.length, 1);
  assert.equal(before.receipts[0]?.request.client_order_id, original.client_order_id);
  const ref = { account_id: "sim-demo-empty", client_order_id: original.client_order_id };
  await simulator.fill_next(ref, { sequence: 1, quantity: "0.004" });
  await simulator.cancel_remaining(ref);

  const reconciler = run_entry_for_tests("src/bootstrap/main.ts", ["--roles=reconciler"], {
    ...subprocess_env, HRAFN_DB_PATH: f.db, HRAFN_SIM_READ_PORT: String(read_access.port), HRAFN_SIM_READ_TOKEN: read_access.token,
  });
  t.after(async () => {
    if (reconciler.child.exitCode !== null || reconciler.child.signalCode !== null) return;
    reconciler.child.kill("SIGTERM");
    const timer = setTimeout(() => reconciler.child.kill("SIGKILL"), 4000);
    try { await reconciler.finished; } finally { clearTimeout(timer); }
  });
  await wait_for_for_tests(() => reconciler.stdout.includes('"kind":"reconciler_ready"'), 7000);
  const job = db.prepare("SELECT status FROM jobs WHERE kind='reconcile_order' AND attempt_id=?");
  await wait_for_for_tests(() => job.get(original.id)?.status === "succeeded", 8000);
  await assert.rejects(f.api("/v1/health"), /fetch failed/);
  const order = db.prepare("SELECT id, status FROM orders WHERE attempt_id=?").get(original.id);
  assert.equal(order?.status, "cancelled");
  assert.equal(db.prepare("SELECT quantity FROM fills WHERE order_id=?").get(z.string().parse(order?.id))?.quantity, "0.004");
  assert.deepEqual({ ...attempt.get(item_ref) }, { ...original, status: "succeeded" });
  assert.deepEqual((await simulator.inspect()).receipts, before.receipts);
  assert.ok(reconciler.child.kill("SIGTERM"));
  const exited = await reconciler.finished;
  assert.equal(exited.status, 0, exited.stderr);

  await f.start(subprocess_env);
  assert.equal((await f.api("/v1/health")).status, 200);
  const history = await f.api(path);
  assert.equal(history.status, 200);
  const restored = z.object({ session_ref: z.uuid(), orders: z.array(z.object({ status: z.string() })),
    fills: z.array(z.object({ quantity: z.string() })) }).parse(await history.json());
  assert.equal(restored.session_ref, session_ref);
  assert.deepEqual(restored.orders, [{ status: "cancelled" }]);
  assert.deepEqual(restored.fills, [{ quantity: "0.004" }]);
  assert.deepEqual({ ...attempt.get(item_ref) }, { ...original, status: "succeeded" });
  assert.deepEqual((await simulator.inspect()).receipts, before.receipts);
});

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { z } from "zod";
import { simulator_account } from "../../src/adapters/exchanges/simulator/protocol.js";
import { order_publication } from "../../src/contracts/order-proposals.js";
import { session_command, session_confirmation } from "../../src/contracts/session.js";
import { initialize_connection, run_transaction } from "../../src/store/db-connection.js";
import { session_operations, type SessionRequest } from "../../src/tool_runtime/session.js";
import { binding_identity } from "../../src/trading/bindings.js";
import { execution_operations } from "../../src/trading/execution.js";

async function setup_impact_for_tests(t: TestContext) {
  const dir = mkdtempSync(join(import.meta.dirname, ".impact-"));
  const db = new DatabaseSync(join(dir, "impact.sqlite"));
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await initialize_connection(db, 500);
  let now = Date.now();
  t.mock.method(Date, "now", () => ++now);
  const write = <T>(operation: () => T) => run_transaction(db, "write", 1, undefined, operation);
  function command_for_tests(operation: SessionRequest["operation"]) {
    const reply = write(() => session_operations.record_session_command.run(db, {
      operation, origin: { channel: "http" }, request_id: randomUUID(), now: Date.now(), simulate: true,
    }));
    assert.equal(reply.kind, "receipt");
    return z.object({ result: z.looseObject({}) }).parse(JSON.parse(reply.json)).result;
  }
  const created = command_for_tests({ kind: "create", args: { name: "Synthetic execution impact" } });
  const session_ref = z.uuid().parse(created.session_ref);
  const command = (input: unknown) => command_for_tests({ kind: "command", session_ref, command: session_command.parse(input) });
  const confirm = (draft: object) => command(session_confirmation.parse(command(draft).approve));
  const system_version_ref = z.uuid().parse(confirm({ kind: "system_version", content: {
    trading_logic: "synthetic", entry_exit_conditions: "synthetic", position_management: "synthetic",
  } }).version_ref);
  const account_ref = "demo-empty";
  const { binding_ref, generation } = z.object({ binding_ref: z.uuid(), generation: z.int() })
    .parse(confirm({ kind: "account_bind", account_ref }));
  const binding = binding_identity.parse({ account_ref, session_ref, binding_ref, generation });
  const empty = simulator_account.parse({ account_id: "sim-demo-empty", observed_at_ms: Date.now(), positions: [],
    margin: { kind: "known", value: { asset: "USDC", available: "50000" } },
    execution: { frozen: false, combination: "independent", reducible: [], accounted_attempt_refs: [] },
  });
  assert.equal(write(() => execution_operations.record_simulated_account.run(db, { binding, account: empty })), true);

  function approve_order_for_tests(market: "BTC" | "ETH") {
    const order = { action: "place", account_ref, binding_ref, system_version_ref, market, side: "buy",
      position_effect: "increase", quantity: { kind: "absolute", quantity: "0.01", unit: "base" }, method: { kind: "market" },
      protections: [], account_impact: `Synthetic ${market} market buy` };
    const { approve } = z.object({ approve: order_publication.shape.approve }).parse(command({ kind: "order", items: [order] }));
    assert.equal(command(approve).state, "approved");
    const [item_ref] = approve.args.item_refs;
    assert.ok(item_ref);
    return item_ref;
  }
  function prepare_order_for_tests(item_ref: ReturnType<typeof approve_order_for_tests>, account: typeof empty) {
    return write(() => execution_operations.prepare_submission.run(db, {
      item_ref, binding, owner: randomUUID(), account, fault: "drop_reply",
    }));
  }
  return { db, empty, approve_order_for_tests, prepare_order_for_tests, write };
}

test("an accounted ETH hold cannot authorize an external BTC increase", async t => {
  const f = await setup_impact_for_tests(t);
  const btc = f.approve_order_for_tests("BTC");
  const eth = f.approve_order_for_tests("ETH");
  const local = f.prepare_order_for_tests(eth, { ...f.empty, observed_at_ms: Date.now() });
  assert.equal(local?.kind, "prepared");
  assert.equal(f.write(() => execution_operations.start_submission.run(f.db, local.claim))?.kind, "dispatch");

  const positions = [{ market: "BTC", side: "long", quantity: "0.5" }] satisfies typeof f.empty.positions;
  const current = { ...f.empty, observed_at_ms: Date.now(), positions,
    margin: { ...f.empty.margin, value: { asset: "USDC", available: "24975" } },
    execution: { ...f.empty.execution, reducible: positions, accounted_attempt_refs: [local.claim.attempt_ref] },
  } satisfies typeof f.empty;
  assert.equal(f.prepare_order_for_tests(btc, current)?.kind, "blocked");
  assert.equal(f.db.prepare("SELECT 1 FROM order_attempts WHERE item_id=?").get(btc), undefined);
});

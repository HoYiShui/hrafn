import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { create_simulator_sender } from "../../src/adapters/exchanges/simulator/client.js";
import { create_simulator_for_tests } from "./simulator/fixture.js";

test("the sender can initiate a request before the deadline and sends nothing at the deadline or after cancellation", async t => {
  const simulator = await create_simulator_for_tests();
  t.after(() => simulator.dispose());
  const { send_access } = await simulator.start();
  const sender = create_simulator_sender(send_access);
  const request = { account_id: "sim-demo-empty", client_order_id: `synthetic-${randomUUID()}`,
    quantity: "0.01", fault: "normal" } as const;
  const expires_at = Date.now();
  const clock = t.mock.method(Date, "now", () => expires_at);
  const expired = await sender.submit_order(request, undefined, expires_at).catch(() => null);
  const cancelled = await sender.submit_order(request, AbortSignal.abort(), expires_at + 1).catch(() => null);
  assert.deepEqual((await simulator.inspect()).receipts, []);
  assert.equal(expired, null);
  assert.equal(cancelled, null);

  clock.mock.mockImplementation(() => expires_at - 1);
  assert.equal((await sender.submit_order(request, undefined, expires_at)).kind, "accepted");
  assert.equal((await simulator.inspect()).receipts.length, 1);
});

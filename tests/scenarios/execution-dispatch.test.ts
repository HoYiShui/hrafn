import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { create_simulator_sender, SimulatorCapacityError } from "../../src/adapters/exchanges/simulator/client.js";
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

test("only the complete simulator 422 capacity response proves rejection", async t => {
  const rejected = { kind: "rejected", reason: "insufficient_account_capacity", http_status: 422 };
  const responses = [
    { status: 422, body: "{}" },
    { status: 422, body: '{"unrelated":true}' },
    { status: 422, body: "{", content_length: "2" },
    { status: 200, body: JSON.stringify(rejected) },
    { status: 409, body: "{}" },
    { status: 503, body: "{}" },
  ];
  const server = createServer((req, res) => {
    const reply = responses.shift();
    assert.ok(reply);
    req.resume();
    req.on("end", () => {
      res.writeHead(reply.status, { "content-type": "application/json", connection: "close",
        ...(reply.content_length && { "content-length": reply.content_length }) });
      res.end(reply.body);
    });
  });
  t.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const sender = create_simulator_sender({ port: address.port, token: randomUUID() });
  const request = { account_id: "sim-demo-empty", client_order_id: `synthetic-${randomUUID()}`,
    quantity: "0.01", trade: { market: "BTC", side: "buy", position_effect: "increase" }, fault: "normal" } as const;
  await assert.rejects(sender.submit_order(request), error => {
    assert.ok(error instanceof SimulatorCapacityError);
    assert.deepEqual(error.rejection, rejected);
    return true;
  });
  while (responses.length > 0) await assert.rejects(sender.submit_order(request), error => !(error instanceof SimulatorCapacityError));
});

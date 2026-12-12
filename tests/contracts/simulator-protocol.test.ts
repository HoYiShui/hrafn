import assert from "node:assert/strict";
import { test } from "node:test";
import { history } from "../../src/adapters/exchanges/simulator/protocol.js";

test("simulator history preserves fills after the remaining order is cancelled", () => {
  const cancelled = {
    kind: "found",
    observed_at_ms: 1236,
    visible_at_ms: 1234,
    order: {
      account_id: "sim-demo-open",
      client_order_id: "synthetic-cancelled",
      order_id: 1,
      accepted_at_ms: 1234,
      status: "cancelled",
      quantity: "8.00",
      cumulative_filled: "3.25",
      remaining_quantity: "0",
      protection: "failed",
    },
    fills: [
      { fill_id: "1-1", quantity: "1.25", price: "100.00", executed_at_ms: 1234 },
      { fill_id: "1-2", quantity: "2.00", price: "101.00", executed_at_ms: 1234 },
    ],
  };
  assert.deepEqual(history.parse(cancelled), cancelled);
});

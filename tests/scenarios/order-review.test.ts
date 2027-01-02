import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { test } from "node:test";
import type { DecisionReviewEntry } from "../../src/context/decision-review.js";
import { build_order_reviews } from "../../src/context/order-review.js";
import { entry_review, type OrderReview } from "../../src/contracts/entry-review.js";

const start = Date.UTC(2025, 6, 8, 10);
for (const scenario of ["multicoin", "delayed"]) test(`offline order review ${scenario}`, async t => {
  const session = randomUUID();
  const entries: DecisionReviewEntry[] = [];
  const reports = new Map<string, Omit<NonNullable<OrderReview["cancellation"]>, "fills_match_report">>();
  function add_order_for_tests(market: string, side: string, target: string, limit: string | null,
    fills: string[][], cancelled?: string) {
    const refs = { view_ref: randomUUID(), item_ref: randomUUID(), decision_ref: randomUUID() };
    const order = { order_ref: randomUUID(), attempt_ref: randomUUID() };
    const common = { refs, item_kind: "order", episode_ref: null, mode: "simulated", at_ms: start, known_at_ms: start };
    entries.push({ ...common, kind: "proposal", view_revision: 1, text: `${market} 减仓`, plan: {
      market, side, position_effect: "reduce", system_version_ref: randomUUID(), account_impact: `减少 ${market} 敞口`,
      method: limit ? { kind: "limit", price: limit, time_in_force: "GTC" } : { kind: "market" },
      quantity: { kind: "absolute", quantity: target, unit: "base" }, protections: [] } },
    { ...common, kind: "decision", action: "approve", outcome: "accepted", text: "批准减仓" });
    fills.forEach(([quantity, price], i) => entries.push({ ...common, kind: "fill", market, side, quantity: quantity!, price: price!,
      refs: { ...refs, ...order, fill_ref: randomUUID() }, text: "模拟成交", submitted_parent: true, attribution_source: "submission",
      at_ms: start + 1000 + i * 1000, known_at_ms: start + 1100 + i * (scenario === "delayed" ? 3000 : 1000) }));
    if (cancelled) reports.set(refs.item_ref, { refs: { ...order, record_ref: randomUUID() }, observed_at_ms: start + 3000,
      known_at_ms: start + 3100, submitted_base_quantity: target, cancelled_base_quantity: cancelled,
      reported_filled_base_quantity: scenario === "delayed" ? "0.005" : "0.7" });
  }
  if (scenario === "multicoin") {
    add_order_for_tests("BTC", "sell", "0.01", "60000", [["0.01", "60015"]]);
    add_order_for_tests("ETH", "buy", "0.1", null, [["0.1", "2998.7"]]);
    add_order_for_tests("SOL", "buy", "1", "150", [["0.4", "148.5"], ["0.3", "149.2"]], "0.3");
    add_order_for_tests("SOL", "sell", "0.2", "151", [["0.2", "150.8"]]);
  } else add_order_for_tests("BTC", "sell", "0.01", "60000", [["0.003", "60010"], ["0.002", "60035"]], "0.005");
  const review = (ms: number) => entry_review.shape.order_reviews.unwrap().parse(build_order_reviews(session, ms, entries, reports));
  assert.equal(review(start - 1).length, 0);
  assert.ok(review(start).every(row => !row.executions.length && !row.cancellation));
  const compare = (offset: number, index = 0) => review(start + offset)[index]!.execution_comparison;
  assert.deepEqual(compare(0), { planned_limit: "60000", visible_average: null, adverse_delta: null, unfilled_base_quantity: null });
  if (scenario === "multicoin") {
    assert.deepEqual(compare(3100), { planned_limit: "60000", visible_average: "60015", adverse_delta: "-15", unfilled_base_quantity: "0" });
    assert.deepEqual(compare(3100, 1), { planned_limit: null, visible_average: "2998.7", adverse_delta: null, unfilled_base_quantity: "0" });
    assert.deepEqual(compare(1100, 2), { planned_limit: "150", visible_average: "148.5", adverse_delta: "-1.5", unfilled_base_quantity: "0.6" });
    assert.deepEqual(compare(3100, 2), { planned_limit: "150", visible_average: "148.8", adverse_delta: "-1.2", unfilled_base_quantity: "0.3" });
    assert.equal(compare(3100, 3)?.adverse_delta, "0.2");
  } else {
    assert.equal(review(start + 3099)[0]!.cancellation, null);
    assert.deepEqual(compare(3100), { planned_limit: "60000", visible_average: "60010", adverse_delta: "-10", unfilled_base_quantity: "0.005" });
    assert.deepEqual(compare(4099), compare(3100));
    assert.equal(review(start + 4099)[0]!.cancellation?.fills_match_report, false);
    assert.equal(review(start + 4100)[0]!.cancellation?.fills_match_report, true);
    assert.deepEqual(compare(4100), { planned_limit: "60000", visible_average: "60020", adverse_delta: "-20", unfilled_base_quantity: "0.005" });
    const last = entries.at(-1)!;
    const duplicate = build_order_reviews(session, start + 4100, [...entries, last], reports)[0]!;
    assert.equal(duplicate.executions.length, 2);
    const missing = build_order_reviews(session, start + 4100, [...entries.slice(0, -1), { ...last, price: null }], reports)[0]!;
    assert.equal(missing.execution_comparison?.visible_average, null);
    assert.equal(missing.execution_comparison?.adverse_delta, null);
    assert.equal(missing.visible_base_quantity, "0.005");
  }
  const evidence = process.env.HRAFN_ORDER_REVIEW_FRAMES;
  if (!evidence) return;
  const token = randomUUID();
  const server = createServer((req, res) => {
    if (req.method !== "GET" || req.headers.authorization !== `Bearer ${token}`) return res.writeHead(401).end('{}');
    const as_of_ms = Number(new URL(req.url!, "http://localhost").searchParams.get("as_of_ms"));
    res.end(JSON.stringify({ session_ref: session, as_of_ms, episodes: [], timeline: [], order_reviews: review(as_of_ms) }));
  });
  server.listen(0, "127.0.0.1");
  t.after(() => { server.close(); server.closeAllConnections(); });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const child = spawn(process.execPath, ["scripts/replay-order-review.mjs", scenario, resolve(evidence)], {
    cwd: "desktop", stdio: "inherit", env: { ...process.env, API_PORT: String(address.port), API_AUTH_TOKEN: token,
      HRAFN_DESKTOP_SESSIONS: session, HRAFN_ORDER_REVIEW_CU: "0" } });
  assert.equal((await once(child, "exit"))[0], 0);
});

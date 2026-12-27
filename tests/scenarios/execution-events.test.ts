import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { z } from "zod";
import { entry_review, order_item_review } from "../../src/contracts/entry-review.js";
import { connect_database } from "../../src/store/db-client.js";
import type { reconciliation_operations } from "../../src/trading/reconciliation.js";
import { create_core_fixture_for_tests, replay_order_review_for_tests, run_entry_for_tests, wait_for_for_tests } from "./core-fixture.js";
import { create_reader_for_tests, create_simulator_for_tests } from "./simulator/fixture.js";
import type { Event } from "./simulator/protocol.js";

const confirmations = z.object({ approve: z.looseObject({ kind: z.string() }) });

async function submit_for_tests(t: TestContext, fault: "normal" | "partial_fill" | "hide_filled_history", objective?: string) {
  const app = await create_core_fixture_for_tests(t);
  const simulator = await create_simulator_for_tests();
  t.after(() => simulator.dispose());
  const { send_access, read_access } = await simulator.start();
  const core = await app.start({ HRAFN_SIM_SEND_PORT: String(send_access.port), HRAFN_SIM_SEND_TOKEN: send_access.token,
    HRAFN_SIM_FAULT: fault, ...(fault === "partial_fill" && { HRAFN_SIM_FILL_QUANTITIES: "0.002,0.003" }) });
  const created = await app.cli(["session", "new", "--request-id", randomUUID()], JSON.stringify({ name: "execution events" }));
  assert.equal(created.status, 0, created.stderr);
  const { session_ref } = z.object({ session_ref: z.uuid() }).parse(JSON.parse(created.stdout));
  async function post(body: object) {
    const response = await app.api(`/v1/sessions/${session_ref}`, { method: "POST", id: randomUUID(), body });
    assert.equal(response.status, 200);
    return response.json();
  }
  async function approve(draft: object) {
    return post(confirmations.parse(await post(draft)).approve);
  }
  const { version_ref } = z.object({ version_ref: z.uuid() }).parse(await approve({ kind: "system_version", content: {
    trading_logic: "synthetic", entry_exit_conditions: "synthetic", position_management: "synthetic",
  } }));
  const { binding_ref } = z.object({ binding_ref: z.uuid() }).parse(await approve({ kind: "account_bind", account_ref: "demo-empty" }));
  const approved = await approve({ kind: "order", items: [{ action: "place", account_ref: "demo-empty", binding_ref,
    system_version_ref: version_ref, market: "BTC", side: "buy", position_effect: "increase",
    quantity: { kind: "absolute", quantity: "0.01", unit: "base" }, method: { kind: "market" }, protections: [],
    account_impact: "synthetic event replay", ...(objective && { decision_plan: { objective } }) }] });
  assert.equal(z.object({ state: z.string() }).parse(approved).state, "approved");
  const db = new DatabaseSync(app.db, { readOnly: true });
  t.after(() => db.close());
  const attempt = db.prepare("SELECT client_order_id,status FROM order_attempts");
  await wait_for_for_tests(() => attempt.get()?.status === (fault === "hide_filled_history" ? "response_lost" : "succeeded"));
  assert.ok(core.child.kill("SIGTERM"));
  const stopped = await core.finished;
  assert.equal(stopped.status, 0, stopped.stderr);
  const ref = { account_id: "sim-demo-empty", client_order_id: z.string().parse(attempt.get()?.client_order_id) };
  return { app, session_ref, path: app.db, db, attempt, ref, simulator, reader: create_reader_for_tests(read_access),
    fills: db.prepare("SELECT exchange_fill_id,quantity FROM fills ORDER BY exchange_fill_id"),
    order: db.prepare("SELECT status,filled_quantity,revision FROM orders"),
    job: db.prepare("SELECT status,claim_generation,error_json FROM jobs WHERE kind='reconcile_order'") };
}

type Fixture = Awaited<ReturnType<typeof submit_for_tests>>;

type ReadRoute = (path: string, res: ServerResponse) => void | Promise<void>;

async function start_reader_endpoint_for_tests(t: TestContext, ref: Fixture["ref"], route: ReadRoute) {
  const token = randomUUID();
  const requests: string[] = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    requests.push(`${req.method} ${url.pathname}`);
    if (req.headers.authorization !== `Bearer ${token}` || req.method !== "GET"
      || url.search !== `?${new URLSearchParams(ref)}`) {
      res.writeHead(403).end();
      return;
    }
    void Promise.resolve(route(url.pathname, res)).catch(() => res.destroy());
  });
  const listening = once(server, "listening");
  server.listen(0, "127.0.0.1");
  await listening;
  t.after(() => { server.closeAllConnections(); return server[Symbol.asyncDispose](); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return { token, port: address.port, requests };
}

function start_reconciler_for_tests(t: TestContext, path: string, access: { port: number; token: string }) {
  const run = run_entry_for_tests("src/bootstrap/main.ts", ["--roles=reconciler"], {
    HRAFN_DB_PATH: path, HOME: dirname(path), HRAFN_SIM_READ_PORT: String(access.port), HRAFN_SIM_READ_TOKEN: access.token,
  });
  async function stop() {
    if (run.child.exitCode !== null || run.child.signalCode !== null) return;
    run.child.kill("SIGTERM");
    const timeout = setTimeout(() => run.child.kill("SIGKILL"), 3000);
    try {
      const result = await run.finished;
      assert.equal(result.status, 0, result.stderr);
    } finally {
      clearTimeout(timeout);
    }
  }
  t.after(stop);
  return { stop };
}

function reply(res: ServerResponse, body: unknown) {
  res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
}

function is_first_reconciliation_requeued_for_tests(f: Fixture) {
  // A claim can commit between reads, so check both fields from the same row.
  const job = f.job.get();
  return job?.status === "queued" && job.claim_generation === 1;
}

function assert_no_resend(f: Fixture) {
  const send = f.db.prepare("SELECT status,claim_generation FROM jobs WHERE kind='submit_order'").get();
  assert.deepEqual({ ...send }, { status: "succeeded", claim_generation: 1 });
}

test("standalone reconciler discovers a filled order through events after the simulator reveals it", { timeout: 20_000 }, async t => {
  const f = await submit_for_tests(t, "hide_filled_history");
  const access = await start_reader_endpoint_for_tests(t, f.ref, async (path, res) => {
    if (path === "/events") reply(res, await f.reader.list_events(f.ref));
    else res.writeHead(404).end();
  });
  assert.equal((await f.reader.get_history(f.ref)).kind, "unknown");
  assert.deepEqual(await f.reader.list_events(f.ref), []);
  const run = start_reconciler_for_tests(t, f.path, access);
  await wait_for_for_tests(() => is_first_reconciliation_requeued_for_tests(f));
  assert.equal(f.attempt.get()?.status, "response_lost");
  assert.equal(f.order.get(), undefined);
  assert.deepEqual(f.fills.all(), []);
  await f.simulator.release(f.ref);
  await wait_for_for_tests(() => f.job.get()?.status === "succeeded");
  await run.stop();
  assert.ok(access.requests.includes("GET /events"));
  assert.ok(access.requests.every(request => request === "GET /history" || request === "GET /events"));
  assert.deepEqual({ ...f.order.get() }, { status: "filled", filled_quantity: "0.01", revision: 1 });
  assert.equal(f.db.prepare(`SELECT c.source FROM orders o JOIN context_records c ON c.id=o.last_observation_id`).get()?.source,
    "simulator:order_event");
  assert.equal(f.attempt.get()?.status, "succeeded");
  const venue = await f.simulator.inspect();
  assert.equal(venue.receipts.length, 1);
  assert.deepEqual(f.fills.all().map(row => ({ ...row })), venue.fills.map(fill => ({
    exchange_fill_id: fill.fill_id, quantity: fill.quantity,
  })));
  assert_no_resend(f);
});

test("merge a fill before its snapshot across restart and add a late fill after cancellation", {
  timeout: process.env.HRAFN_ORDER_REVIEW_FRAMES ? 65_000 : 25_000,
}, async t => {
  const f = await submit_for_tests(t, "partial_fill", "Replay a partially filled order against its plan");
  await f.simulator.cancel_remaining(f.ref);
  const events = await f.reader.list_events(f.ref);
  const [first, late] = events.filter(event => event.kind === "fill");
  const old = events.find(event => event.kind === "order_snapshot" && event.order.status === "open");
  const cancelled = events.find(event => event.kind === "order_snapshot" && event.order.status === "cancelled");
  assert.ok(first && late && old && cancelled?.kind === "order_snapshot");
  assert.notEqual(first.fill.fill_id, late.fill.fill_id);
  let delivery: Event[] = [first, first];
  const access = await start_reader_endpoint_for_tests(t, f.ref, (path, res) => {
    if (path === "/events") reply(res, delivery);
    else reply(res, { kind: "unknown", observed_at_ms: Date.now() });
  });
  const first_run = start_reconciler_for_tests(t, f.path, access);
  await wait_for_for_tests(() => is_first_reconciliation_requeued_for_tests(f));
  assert.deepEqual(f.fills.all(), []);
  assert.equal(f.order.get()?.status, "unknown");
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM context_records WHERE source='simulator:fill_event'").get()?.n, 1);
  await first_run.stop();
  delivery = [cancelled, old, cancelled];
  const resumed = start_reconciler_for_tests(t, f.path, access);
  await wait_for_for_tests(() => f.order.get()?.status === "cancelled" && f.job.get()?.status === "queued");
  const terminal = f.order.get();
  assert.equal(terminal?.filled_quantity, cancelled.order.cumulative_filled);
  assert.deepEqual(f.fills.all().map(row => ({ ...row })), [{ exchange_fill_id: first.fill.fill_id, quantity: first.fill.quantity }]);
  const terminal_known_at = z.int().parse(f.db.prepare(`SELECT max(r.created_at,r.observed_at) known_at_ms
    FROM orders o JOIN context_records r ON r.id=o.last_observation_id`).get()?.known_at_ms);
  delivery = [late, old, late];
  await wait_for_for_tests(() => f.job.get()?.status === "succeeded");
  await resumed.stop();
  assert.deepEqual(f.order.get(), terminal);
  assert.deepEqual(f.fills.all().map(row => ({ ...row })), [first.fill, late.fill]
    .sort((a, b) => a.fill_id.localeCompare(b.fill_id)).map(fill => ({ exchange_fill_id: fill.fill_id, quantity: fill.quantity })));
  assert.equal((await f.simulator.inspect()).receipts.length, 1);
  assert_no_resend(f);

  await f.app.start();
  async function review(through_ms: number) {
    const response = await f.app.api(`/v1/personal/entry-review?through_ms=${through_ms}`);
    assert.equal(response.status, 200);
    const { order_reviews: [row] } = z.object({ order_reviews: z.tuple([entry_review.shape.order_reviews.unwrap().element]) })
      .parse(await response.json());
    return row;
  }
  const at_cancel = await review(terminal_known_at);
  assert.equal(at_cancel.visible_base_quantity, first.fill.quantity);
  assert.equal(at_cancel.quantity_delta, first.fill.quantity === "0.003" ? "-0.007" : "-0.008");
  assert.equal(at_cancel.executions.length, 1);
  assert.partialDeepStrictEqual(at_cancel.cancellation, { reported_filled_base_quantity: "0.005",
    cancelled_base_quantity: "0.005", known_at_ms: terminal_known_at, fills_match_report: false });
  assert.ok(at_cancel.unknown.includes("execution_coverage"));
  const settled = await review(Date.now());
  assert.equal(settled.visible_base_quantity, "0.005");
  assert.equal(settled.quantity_delta, "-0.005");
  assert.deepEqual(settled.executions.map(fill => fill.quantity).sort(), ["0.002", "0.003"]);
  assert.deepEqual(settled.cancellation, { ...at_cancel.cancellation, fills_match_report: true });
  assert.ok(!settled.unknown.includes("execution_coverage"));
  async function review_item(as_of_ms: number) {
    const response = await f.app.api(`/v1/sessions/${f.session_ref}/review?as_of_ms=${as_of_ms}`);
    assert.equal(response.status, 200);
    const { order_item_reviews: [row] } = z.object({ order_item_reviews: z.tuple([order_item_review]) }).parse(await response.json());
    return row;
  }
  assert.partialDeepStrictEqual(await review_item(terminal_known_at), { execution_state: "observed",
    visible_base_quantity: first.fill.quantity, actual_base_quantity: null, actual_quantity_delta: null,
    terminal_order: { reported_filled_base_quantity: "0.005", fills_match_report: false } });
  assert.partialDeepStrictEqual(await review_item(Date.now()), { execution_state: "confirmed",
    visible_base_quantity: "0.005", actual_base_quantity: "0.005", actual_quantity_delta: "-0.005",
    terminal_order: { reported_filled_base_quantity: "0.005", fills_match_report: true } });
  t.diagnostic(`Core API cancellation replay: reported ${at_cancel.cancellation?.reported_filled_base_quantity}, visible at cutoff ${terminal_known_at} was ${at_cancel.visible_base_quantity}, settled visible ${settled.visible_base_quantity} across ${settled.executions.length} fills.`);
  await replay_order_review_for_tests("delayed", f.app, f.session_ref);
});

test("order item review confirms zero only after a reconciled zero-fill cancellation", { timeout: 20_000 }, async t => {
  const f = await submit_for_tests(t, "normal", "Verify the cancelled order's actual quantity");
  await f.app.start();
  const path = `/v1/sessions/${f.session_ref}/review`;
  async function read_item() {
    const response = await f.app.api(path);
    assert.equal(response.status, 200);
    return z.object({ order_item_reviews: z.tuple([order_item_review]) }).parse(await response.json()).order_item_reviews[0];
  }
  assert.partialDeepStrictEqual(await read_item(), { submission: { state: "accepted" }, execution_state: "unknown",
    visible_base_quantity: null, actual_base_quantity: null, actual_quantity_delta: null });
  await f.simulator.cancel_remaining(f.ref);
  const access = await start_reader_endpoint_for_tests(t, f.ref, async (path, res) => {
    if (path === "/events") reply(res, await f.reader.list_events(f.ref));
    else reply(res, await f.reader.get_history(f.ref));
  });
  start_reconciler_for_tests(t, f.path, access);
  await wait_for_for_tests(() => f.job.get()?.status === "succeeded");
  assert.partialDeepStrictEqual(await read_item(), { execution_state: "confirmed", executions: [], visible_base_quantity: null,
    actual_base_quantity: "0", actual_quantity_delta: "-0.01", terminal_order: { status: "cancelled", fills_match_report: true } });
  assert.equal((await f.simulator.inspect()).fills.length, 0);
  assert_no_resend(f);
});

for (const unavailable of ["/events", "/history"]) {
  test(`complete feedback settles a lost reply when ${unavailable} returns 503`, { timeout: 20_000 }, async t => {
    const f = await submit_for_tests(t, "hide_filled_history");
    await f.simulator.release(f.ref);
    const access = await start_reader_endpoint_for_tests(t, f.ref, async (path, res) => {
      if (path === unavailable) res.writeHead(503).end();
      else if (path === "/history") reply(res, await f.reader.get_history(f.ref));
      else reply(res, await f.reader.list_events(f.ref));
    });
    const run = start_reconciler_for_tests(t, f.path, access);
    await wait_for_for_tests(() => {
      const job = f.job.get();
      return job?.claim_generation === 1 && job.status !== "running";
    });
    await run.stop();
    assert.equal(f.job.get()?.status, "succeeded");
    assert.deepEqual(access.requests, ["GET /history", "GET /events"]);
    assert.equal(f.attempt.get()?.status, "succeeded");
    assert.equal(f.order.get()?.status, "filled");
    const venue = await f.simulator.inspect();
    assert.equal(venue.receipts.length, 1);
    assert.equal(venue.fills.length, 1);
    assert.deepEqual(f.fills.all().map(row => ({ ...row })), venue.fills.map(fill => ({
      exchange_fill_id: fill.fill_id, quantity: fill.quantity,
    })));
    assert.equal(f.db.prepare("SELECT manual_review_requested_at FROM order_attempts").get()?.manual_review_requested_at, null);
    assert_no_resend(f);
  });
}

test("history settles the order when events are empty or unsupported", { timeout: 20_000 }, async t => {
  const f = await submit_for_tests(t, "partial_fill");
  let supported = true;
  const access = await start_reader_endpoint_for_tests(t, f.ref, async (path, res) => {
    if (path === "/history") reply(res, await f.reader.get_history(f.ref));
    else if (supported) reply(res, []);
    else res.writeHead(404).end();
  });
  const run = start_reconciler_for_tests(t, f.path, access);
  await wait_for_for_tests(() => f.order.get()?.status === "partially_filled");
  assert.ok(access.requests.includes("GET /events"));
  supported = false;
  await f.simulator.cancel_remaining(f.ref);
  await wait_for_for_tests(() => f.job.get()?.status === "succeeded");
  await run.stop();
  assert.equal(f.order.get()?.status, "cancelled");
  assert.equal(f.fills.all().length, 2);
  assert_no_resend(f);
});

test("the restricted Worker validates identity and shares one fill ledger across history and events", { timeout: 20_000 }, async t => {
  const f = await submit_for_tests(t, "partial_fill");
  const partial = await f.reader.get_history(f.ref);
  assert.equal(partial.kind, "found");
  const events = await f.reader.list_events(f.ref);
  const old = events.find(event => event.kind === "order_snapshot" && event.order.status === "open");
  const early = events.find(event => event.kind === "fill" && event.fill.fill_id === partial.fills[0]?.fill_id);
  const overlapping = events.find(event => event.kind === "fill" && event.fill.fill_id === partial.fills[1]?.fill_id);
  assert.ok(old?.kind === "order_snapshot" && early?.kind === "fill" && overlapping?.kind === "fill");
  const worker = new URL("../../src/bootstrap/reconcile-worker.ts", import.meta.url);
  const db = await connect_database<typeof reconciliation_operations>(worker, f.path, {});
  t.after(() => db.close());
  const owner = randomUUID();
  let now = Date.now();
  async function apply(history: typeof partial, events: Event[]) {
    const claim = await db.execute("claim_reconciliation", { owner, now });
    assert.ok(claim);
    await db.execute("apply_reconciliation", { attempt_ref: claim.attempt_ref, generation: claim.generation,
      owner, now, history, events: { observed_at_ms: now, events } });
    const due = f.db.prepare("SELECT available_at FROM jobs WHERE kind='reconcile_order'").get()?.available_at;
    now = z.int().parse(due);
  }

  await apply(partial, [{ ...early, client_order_id: "synthetic-other-order" }]);
  assert.match(String(f.job.get()?.error_json), /order_identity_conflict/);
  assert.deepEqual({ ...f.db.prepare("SELECT content_json FROM context_records WHERE source='simulator:manual_review'").get() },
    { content_json: '{"reason":"order_identity_conflict"}' });
  assert.equal(f.order.get()?.status, "unknown");
  assert.deepEqual(f.fills.all(), []);
  await apply({ ...partial, order: old.order, fills: [] }, [early, early]);
  assert.equal(f.order.get()?.status, "open");
  assert.deepEqual(f.fills.all(), []);
  await f.simulator.cancel_remaining(f.ref);
  const final = await f.reader.get_history(f.ref);
  assert.equal(final.kind, "found");
  now = Math.max(now, final.observed_at_ms);
  await apply({ ...final, fills: [overlapping.fill] }, [overlapping, old, overlapping]);
  assert.equal(f.job.get()?.status, "succeeded");
  assert.equal(f.order.get()?.status, "cancelled");
  assert.equal(f.order.get()?.filled_quantity, final.order.cumulative_filled);
  assert.deepEqual(f.fills.all().map(row => ({ ...row })), final.fills.map(fill => ({ exchange_fill_id: fill.fill_id, quantity: fill.quantity })));
  assert_no_resend(f);
});

test("wrong event identities cannot write facts, and shutdown cancels an in-flight events read", { timeout: 20_000 }, async t => {
  const f = await submit_for_tests(t, "partial_fill");
  const events = await f.reader.list_events(f.ref);
  const snapshot = events.find(event => event.kind === "order_snapshot");
  assert.ok(snapshot);
  const close = Promise.withResolvers<void>();
  const open = Promise.withResolvers<void>();
  let event_reads = 0;
  const access = await start_reader_endpoint_for_tests(t, f.ref, (path, res) => {
    if (path === "/history") return reply(res, { kind: "unknown", observed_at_ms: Date.now() });
    event_reads++;
    if (event_reads === 1) return reply(res, [{ ...snapshot, account_id: "sim-demo-open" }]);
    if (event_reads === 2) return reply(res, [{ ...snapshot, order: { ...snapshot.order, order_id: snapshot.order_id + 1 } }]);
    res.once("close", () => close.resolve());
    open.resolve();
  });
  const run = start_reconciler_for_tests(t, f.path, access);
  await wait_for_for_tests(() => event_reads >= 3);
  await open.promise;
  await run.stop();
  await close.promise;
  assert.equal(f.order.get()?.status, "unknown");
  assert.deepEqual(f.fills.all(), []);
  assert.equal(event_reads, 3);
  assert.equal((await f.simulator.inspect()).receipts.length, 1);
  assert_no_resend(f);
});

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { z } from "zod";
import { order_publication, order_receipt } from "../../src/contracts/order-proposals.js";
import { run_transaction } from "../../src/store/db-connection.js";
import { session_operations } from "../../src/tool_runtime/session.js";
import { complete_backpack_items, submit_backpack_offline, type BackpackOfflineWriter } from "../../src/trading/backpack-execution.js";
import { list_pending_backpack_attempts, reconcile_backpack_offline } from "../../src/trading/backpack-reconciliation.js";
import type { BackpackOfflineReader } from "../../src/adapters/exchanges/backpack/offline.js";
import { demo_empty_btc_execution_facts, record_execution_observation_for_tests } from "./execution-sizing-fixture.js";

const symbol = "BTC_USDC_PERP";
const market_json = JSON.stringify({ symbol, marketType: "PERP", filters: {
  price: { tickSize: "0.1", minPrice: "0.1" }, quantity: { stepSize: "0.001", minQuantity: "0.001" },
} });
const offline = { network: "synthetic", account_ref: "demo-empty", market_json } as const;

function create_database_for_tests(t: TestContext) {
  const directory = mkdtempSync(join(process.cwd(), ".backpack-"));
  const file = join(directory, "offline.sqlite");
  t.after(() => rmSync(directory, { recursive: true }));
  const connect = () => {
    const db = new DatabaseSync(file);
    db.exec("PRAGMA foreign_keys=ON; PRAGMA recursive_triggers=ON");
    t.after(() => { if (db.isOpen) db.close(); });
    return db;
  };
  const db = connect();
  db.exec(readFileSync(new URL("../../src/store/schema.sql", import.meta.url), "utf8"));
  return { db, connect, file };
}

function create_session_for_tests(db: DatabaseSync, account_ref: "demo-empty" | "demo-open" = "demo-empty", simulate = true) {
  function record(operation: object) {
    const receipt = run_transaction(db, "write", 1, undefined, () => session_operations.record_session_command.run(db, {
      origin: { channel: "http" }, operation, request_id: randomUUID(), now: Date.now(), simulate,
    }));
    assert.equal(receipt.kind, "receipt");
    return z.looseObject({ state: z.string(), session_ref: z.uuid() }).parse(JSON.parse(receipt.json).result);
  }
  const { session_ref } = record({ kind: "create", args: { name: `offline-${account_ref}` } });
  const send = (command: unknown) => record({ kind: "command", session_ref, command });
  const version = send(send({ kind: "system_version", content: { trading_logic: "synthetic",
    entry_exit_conditions: "synthetic", position_management: "synthetic" } }).approve);
  const binding = send(send({ kind: "account_bind", account_ref }).approve);
  const binding_ref = z.uuid().parse(binding.binding_ref);
  const observe = (content: object) => record_execution_observation_for_tests(db, { account_ref, session_ref, binding_ref,
    generation: z.int().parse(binding.generation), observed_at: Date.now(), content });
  observe(demo_empty_btc_execution_facts);
  const place = { action: "place", account_ref, binding_ref, system_version_ref: version.version_ref, market: "BTC",
    side: "buy", position_effect: "increase", quantity: { kind: "absolute", unit: "base", quantity: "0.010" },
    method: { kind: "market" }, protections: [], account_impact: "synthetic" };
  function present(intent: object = place) {
    const { approve } = z.object(order_publication.shape).parse(send({ kind: "order", items: [intent] }));
    const [item_ref] = z.tuple([z.uuid()]).parse(approve.args.item_refs);
    return { item_ref, decide(decision: "approve" | "reject" | "defer" = "approve") {
      const result = z.object(order_receipt.shape).parse(send({ ...approve, args: { ...approve.args, decision } }));
      assert.deepEqual(result.item_refs, [item_ref]);
      return item_ref;
    } };
  }
  return { present, place, observe, session_ref, binding_ref,
    unbind: () => send(send({ kind: "account_unbind", binding_ref }).approve) };
}

test("only an independent simulation approval can commit one immutable request before transport", t => {
  const { db, connect } = create_database_for_tests(t);
  const inspect = connect();
  const session = create_session_for_tests(db);
  const item = session.present();
  const sent: object[] = [];
  const observed: object[] = [];
  const writer: BackpackOfflineWriter = { ...offline, send(request) {
    sent.push(request);
    observed.push({ in_transaction: db.isTransaction, ...inspect.prepare(`SELECT a.status,a.client_order_id,a.request_json,r.kind,j.status job
      FROM order_attempts a JOIN context_records r ON r.id=a.calculation_record_id
      JOIN jobs j ON j.attempt_id=a.id AND j.kind='reconcile_order' WHERE a.item_id=?`).get(item.item_ref) });
    throw new Error("synthetic lost response");
  } };
  assert.equal(submit_backpack_offline(db, item.item_ref, writer).kind, "blocked");
  item.decide();
  assert.equal(submit_backpack_offline(db, item.item_ref, { ...writer, account_ref: "demo-open" }).kind, "blocked");
  assert.equal(sent.length, 0);
  const result = submit_backpack_offline(db, item.item_ref, writer);
  assert.equal(result.kind, "unknown");
  const before = inspect.prepare("SELECT * FROM order_attempts").get();
  assert.equal(before?.status, "response_lost");
  assert.equal(before.reconciliation_outcome, "unknown");
  assert.deepEqual(observed, [{ in_transaction: false, status: "running", client_order_id: before.client_order_id,
    request_json: JSON.stringify(sent[0]), kind: "calculation", job: "queued" }]);
  assert.deepEqual(sent, [{ method: "POST", path: "/api/v1/order", instruction: "orderExecute",
    body: { symbol, side: "Bid", clientId: Number(before.client_order_id), orderType: "Market", quantity: "0.01", reduceOnly: false } }]);
  assert.throws(() => db.exec("UPDATE order_attempts SET revision=revision+1,request_json='{}'"), /immutable/);
  assert.throws(() => db.exec("UPDATE order_attempts SET revision=revision+1,client_order_id='other'"), /immutable/);
  db.close();
  const restart = connect();
  assert.equal(submit_backpack_offline(restart, item.item_ref, writer).kind, "blocked");
  assert.deepEqual(inspect.prepare("SELECT * FROM order_attempts").all(), [before]);
  assert.equal(sent.length, 1);
  assert.equal(inspect.prepare("SELECT count(*) n FROM orders").get()?.n, 0);
});

const trade_id = String(2n ** 63n - 1n);
const order_id = "native-order";
const price = "50000.00000000000000000001";
const stop_terms = { stopLossTriggerPrice: "48000", stopLossTriggerBy: "MarkPrice" };
const profit_terms = { takeProfitTriggerPrice: "52000" };

function native_pair(client: number, id = order_id, trade = trade_id) {
  const order = { id, clientId: client, symbol, side: "Bid", quantity: "0.01", executedQuantity: "0", status: "New" };
  const fill = JSON.stringify({ orderId: id, clientId: String(client), symbol, side: "Bid", price, quantity: "0.010",
    timestamp: "2025-01-01T00:00:00.123456Z", fee: "-0.000000000000001", feeSymbol: "USDC" });
  const event = JSON.stringify({ stream: "account.orderUpdate", data: { e: "orderFill", i: id, s: symbol, S: "Bid", c: client,
    q: "0.01", z: "0.01", X: "Filled", T: 1735689600123456, E: 1735689600123500, l: "0.01", L: price } });
  return { order, rest: `[${fill.slice(0, -1)},"tradeId":${trade}}]`, ws: `${event.slice(0, -2)},"t":${trade}}}` };
}

function reader_for_tests(data: { orders?: object[]; fills?: string; updates?: string[] } = {}) {
  const queries: Parameters<BackpackOfflineReader["query"]>[0][] = [];
  const reader: BackpackOfflineReader = { network: "synthetic", account_ref: "demo-empty", query(request) {
    queries.push(request);
    if (request.instruction === "orderQuery") return { status: 404, body: "" };
    if (request.instruction === "fillHistoryQueryAll") return { status: 200, body: data.fills ?? "[]" };
    const { offset, limit } = Object.fromEntries(request.query);
    return { status: 200, body: JSON.stringify((data.orders ?? []).slice(Number(offset), Number(offset) + Number(limit))) };
  }, updates: () => data.updates ?? [] };
  return { reader, queries };
}

function submit_lost_for_tests(db: DatabaseSync, item_ref: string, account_ref: BackpackOfflineWriter["account_ref"] = "demo-empty") {
  const sent: Parameters<BackpackOfflineWriter["send"]>[0][] = [];
  const writer: BackpackOfflineWriter = { ...offline, account_ref, send(request) {
    sent.push(request);
    return { status: null, body: "" };
  } };
  const result = submit_backpack_offline(db, item_ref, writer);
  assert.equal(result.kind, "unknown");
  assert.equal(sent.length, 1);
  const client = z.int().nonnegative().max(4_294_967_295).parse(sent[0]?.body.clientId);
  return { client, attempt: result.attempt_ref, writer, sent };
}

test("a read-only reconciler restores the original order and one int64 fill after core exits", t => {
  const { db, connect } = create_database_for_tests(t);
  const session = create_session_for_tests(db);
  const item = session.present().decide();
  const { attempt, client, writer, sent } = submit_lost_for_tests(db, item);
  session.unbind();
  db.close();
  const recovery = connect();
  assert.deepEqual(list_pending_backpack_attempts(recovery, "demo-empty"), [attempt]);
  const empty = reader_for_tests();
  assert.equal(reconcile_backpack_offline(recovery, attempt, { ...empty.reader, account_ref: "demo-open" }).kind, "blocked");
  assert.equal(empty.queries.length, 0);
  assert.equal(reconcile_backpack_offline(recovery, attempt, empty.reader).kind, "unknown");
  assert.equal(empty.queries.every(request => request.method === "GET"), true);
  assert.deepEqual(empty.queries.map(request => request.instruction), ["orderQuery", "orderHistoryQueryAll", "fillHistoryQueryAll"]);
  assert.deepEqual(empty.queries[0]?.query, [["symbol", symbol], ["clientId", String(client)]]);
  assert.equal(recovery.prepare("SELECT count(*) n FROM orders").get()?.n, 0);
  const { order, rest, ws } = native_pair(client);
  const old = Array.from({ length: 100 }, (_, i) => ({ ...order, id: `irrelevant-${i}`, clientId: i + 100 }));
  const history = reader_for_tests({ orders: [...old, order], fills: rest });
  assert.equal(reconcile_backpack_offline(recovery, attempt, history.reader).kind, "observed");
  assert.ok(history.queries.some(q => Object.fromEntries(q.query).offset === "100"));
  recovery.close();
  const restart = connect();
  const replay = reader_for_tests({ orders: [order], fills: rest, updates: [ws, ws] });
  assert.equal(reconcile_backpack_offline(restart, attempt, replay.reader).kind, "observed");
  const facts = () => restart.prepare(`SELECT a.status submission,o.status,o.filled_quantity,o.exchange_order_id,o.origin_session_id,
      o.revision,f.exchange_fill_id,f.price,f.quantity,f.fee,f.fee_asset,f.executed_at,r.source,r.kind
    FROM order_attempts a JOIN orders o ON o.attempt_id=a.id JOIN fills f ON f.order_id=o.id
    JOIN context_records r ON r.id=o.last_observation_id WHERE a.id=?`).all(attempt).map(row => ({ ...row }));
  const before = facts();
  assert.deepEqual(before, [{ submission: "succeeded", status: "filled", filled_quantity: "0.01", exchange_order_id: order_id,
    origin_session_id: session.session_ref, revision: 2, exchange_fill_id: trade_id, quantity: "0.01", price,
    fee: "-0.000000000000001", fee_asset: "USDC", executed_at: 1735689600123, source: "backpack:offline:reconciliation", kind: "observation" }]);
  assert.deepEqual(list_pending_backpack_attempts(restart, "demo-empty"), []);
  const records = () => restart.prepare("SELECT count(*) n FROM context_records").get()?.n;
  const count = records();
  reconcile_backpack_offline(restart, attempt, replay.reader);
  reconcile_backpack_offline(restart, attempt, empty.reader);
  assert.equal(records(), count);
  assert.deepEqual(facts(), before);
  assert.equal(submit_backpack_offline(restart, item, writer).kind, "blocked");
  assert.equal(sent.length, 1);
  assert.deepEqual(restart.prepare("PRAGMA foreign_key_check").all(), []);
});

test("the persisted execution receipt requires independent evidence for the same native order", t => {
  const { db, connect } = create_database_for_tests(t);
  const item = create_session_for_tests(db).present().decide();
  let sends = 0;
  const writer: BackpackOfflineWriter = { ...offline, send(request) {
    sends++;
    const { order } = native_pair(z.int().parse(request.body.clientId));
    return { status: 200, body: JSON.stringify({ ...order, ...stop_terms, status: "Filled", executedQuantity: "0.01" }) };
  } };
  const result = submit_backpack_offline(db, item, writer);
  assert.equal(result.kind, "pending");
  const client = Number(db.prepare("SELECT client_order_id FROM order_attempts").get()?.client_order_id);
  db.close();
  const restart = connect();
  const empty = reader_for_tests().reader;
  assert.equal(reconcile_backpack_offline(restart, result.attempt_ref, empty).kind, "unknown");
  const changed = reader_for_tests({ updates: [native_pair(client, "changed").ws] });
  for (let i = 0; i < 2; i++) assert.equal(reconcile_backpack_offline(restart, result.attempt_ref, changed.reader).kind, "unknown");
  assert.equal(restart.prepare("SELECT count(*) n FROM orders").get()?.n, 0);
  assert.equal(restart.prepare("SELECT count(*) n FROM fills").get()?.n, 0);
  assert.deepEqual(list_pending_backpack_attempts(restart, "demo-empty"), [result.attempt_ref]);
  assert.equal(complete_backpack_items(restart, "demo-empty"), 0);
  assert.equal(submit_backpack_offline(restart, item, writer).kind, "blocked");
  assert.equal(sends, 1);
});

test("a receipt above the approved quantity cannot validate a partially filled order", t => {
  for (const status of ["New", null]) {
    const { db, connect } = create_database_for_tests(t);
    const item = create_session_for_tests(db).present().decide();
    let sends = 0;
    let client = 0;
    const writer: BackpackOfflineWriter = { ...offline, send(request) {
      sends++;
      client = z.int().parse(request.body.clientId);
      return { status: 200, body: JSON.stringify({ ...native_pair(client).order, status, executedQuantity: "0.02" }) };
    } };
    const result = submit_backpack_offline(db, item, writer);
    assert.equal(result.kind, "pending");
    db.close();
    const restart = connect();
    const { reader } = reader_for_tests({ orders: [
      { ...native_pair(client).order, status: "PartiallyFilled", executedQuantity: "0.005" },
    ] });
    assert.equal(reconcile_backpack_offline(restart, result.attempt_ref, reader).kind, "unknown");
    assert.deepEqual(list_pending_backpack_attempts(restart, "demo-empty"), [result.attempt_ref]);
    assert.equal(complete_backpack_items(restart, "demo-empty"), 0);
    assert.equal(restart.prepare("SELECT count(*) n FROM orders").get()?.n, 0);
    assert.equal(submit_backpack_offline(restart, item, writer).kind, "blocked");
    assert.equal(sends, 1);
  }
});

test("conflicting client, trade, quantity or terminal evidence stays unresolved across polls", t => {
  const { db } = create_database_for_tests(t);
  const session = create_session_for_tests(db);
  for (const conflict of ["duplicate-id", "quantity", "side", "trade", "terminal", "terminal-quantity"]) {
    const { attempt, client } = submit_lost_for_tests(db, session.present().decide());
    const { order, rest, ws } = native_pair(client, conflict);
    const extra = conflict === "duplicate-id" ? { ...order, id: "other" } : conflict === "quantity" ? { ...order, quantity: "0.02" }
      : conflict === "side" ? { ...order, side: "Ask" } : conflict === "terminal" ? { ...order, status: "Cancelled" }
      : conflict === "terminal-quantity" ? { ...order, status: "Filled", executedQuantity: "0.005" } : order;
    const first = reader_for_tests({ orders: [order, extra], fills: conflict === "trade" ? rest.replace(price, "50100") : rest, updates: [ws] });
    assert.equal(reconcile_backpack_offline(db, attempt, first.reader).kind, "unknown", conflict);
    assert.equal(reconcile_backpack_offline(db, attempt, reader_for_tests({ updates: [ws] }).reader).kind, "unknown", conflict);
    assert.ok(list_pending_backpack_attempts(db, "demo-empty").includes(attempt));
  }
  assert.equal(db.prepare("SELECT count(*) n FROM fills").get()?.n, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM orders").get()?.n, 0);
});

test("cancellation needs separate approval and independent Cancelled evidence after 202 or a timeout", t => {
  const { db, connect } = create_database_for_tests(t);
  const session = create_session_for_tests(db);
  for (const status of [202, null]) {
    const { attempt, client } = submit_lost_for_tests(db, session.present().decide());
    const id = `cancel-${client}`;
    const { order } = native_pair(client, id);
    const partial = { ...order, status: "PartiallyFilled", executedQuantity: "0.003" };
    reconcile_backpack_offline(db, attempt, reader_for_tests({ orders: [partial] }).reader);
    const stored = () => db.prepare("SELECT id,status,filled_quantity FROM orders WHERE attempt_id=?").get(attempt);
    const order_ref = z.uuid().parse(stored()?.id);
    const cancel = () => session.present({ action: "cancel", account_ref: "demo-empty", binding_ref: session.binding_ref,
      order_ref, reason: "synthetic remainder" });
    const selection = cancel();
    const sent: object[] = [];
    const writer: BackpackOfflineWriter = { ...offline, send(request) { sent.push(request); return { status, body: "" }; } };
    assert.equal(submit_backpack_offline(db, selection.item_ref, writer).kind, "blocked");
    const action = submit_backpack_offline(db, selection.decide(), writer);
    assert.notEqual(action.kind, "blocked");
    if (action.kind === "blocked") assert.fail("approved cancellation was not sent");
    assert.equal(action.kind, status === 202 ? "pending" : "unknown");
    const again = connect();
    assert.equal(submit_backpack_offline(again, selection.item_ref, writer).kind, "blocked");
    assert.equal(submit_backpack_offline(again, cancel().decide(), writer).kind, "blocked");
    assert.deepEqual(sent, [{ method: "DELETE", path: "/api/v1/order", instruction: "orderCancel", body: { symbol, orderId: id } }]);
    const miss = reader_for_tests({ orders: [{ ...partial, id: "wrong", clientId: null, status: "Cancelled" }] });
    assert.equal(reconcile_backpack_offline(again, action.attempt_ref, miss.reader).kind, "unknown");
    assert.deepEqual(miss.queries[0]?.query, [["symbol", symbol], ["orderId", id]]);
    assert.equal(stored()?.status, "partially_filled");
    assert.ok(list_pending_backpack_attempts(again, "demo-empty").includes(action.attempt_ref));
    const matched = reader_for_tests({ orders: [{ ...partial, clientId: null, status: "Cancelled" }, order] });
    assert.equal(reconcile_backpack_offline(again, action.attempt_ref, matched.reader).kind, "cancelled");
    assert.deepEqual({ ...stored() }, { id: order_ref, status: "cancelled", filled_quantity: "0.003" });
    assert.equal(list_pending_backpack_attempts(again, "demo-empty").includes(action.attempt_ref), false);
    assert.equal(db.prepare("SELECT status FROM order_attempts WHERE id=?").get(action.attempt_ref)?.status, "succeeded");
    assert.equal(db.prepare("SELECT count(*) n FROM orders WHERE attempt_id=?").get(action.attempt_ref)?.n, 0);
    assert.equal(db.prepare("SELECT count(*) n FROM fills").get()?.n, 0);
  }
});

test("related protection snapshots survive restart without asserting position coverage", t => {
  const { db, connect } = create_database_for_tests(t);
  const session = create_session_for_tests(db);
  const { attempt, client } = submit_lost_for_tests(db, session.present().decide());
  const { order } = native_pair(client);
  const orders = [{ ...order, status: "PartiallyFilled", executedQuantity: "0.005", stopLossTriggerPrice: "48000" }];
  const child = { s: symbol, i: "child", S: "Ask", r: true, I: order_id, P: "48000", Y: "0.005", E: 101 };
  const event = (e: string, X: string, T: number) => JSON.stringify({ stream: "account.orderUpdate", data: { ...child, e, X, T } });
  const armed = event("triggerPlaced", "TriggerPending", 100);
  const failed = event("triggerFailed", "TriggerFailed", 101);
  const inspect = connect();
  const protection = () => inspect.prepare(`SELECT json_extract(r.content_json,'$.protection.stop_loss.state') state,
    json_extract(r.content_json,'$.protection.stop_loss.armed_quantity') quantity,
    json_extract(r.content_json,'$.protection.stop_loss.coverage_quantity') coverage
    FROM orders o JOIN context_records r ON r.id=o.last_observation_id WHERE o.attempt_id=?`).get(attempt);
  reconcile_backpack_offline(db, attempt, reader_for_tests({ orders }).reader);
  assert.equal(protection()?.state, null);
  reconcile_backpack_offline(db, attempt, reader_for_tests({ updates: [armed] }).reader);
  assert.deepEqual({ ...protection() }, { state: "armed", quantity: "0.005", coverage: null });
  db.close();
  reconcile_backpack_offline(inspect, attempt, reader_for_tests({ updates: [failed, armed] }).reader);
  assert.deepEqual({ ...protection() }, { state: "trigger_failed", quantity: null, coverage: null });
});

test("an early child failure survives restart and overrides an older armed update", t => {
  const { db, connect } = create_database_for_tests(t);
  const { attempt, client } = submit_lost_for_tests(db, create_session_for_tests(db).present().decide());
  const { order } = native_pair(client);
  const orders = [{ ...order, status: "PartiallyFilled", executedQuantity: "0.005", stopLossTriggerPrice: "48000" }];
  const child = { s: symbol, i: "child", c: client + 10, S: "Ask", E: 101 };
  const failed = JSON.stringify({ stream: "account.orderUpdate", data: { ...child, e: "triggerFailed", X: "TriggerFailed", T: 101 } });
  const armed = JSON.stringify({ stream: "account.orderUpdate", data: { ...child, I: order_id, r: true, P: "48000",
    Y: "0.005", e: "triggerPlaced", X: "TriggerPending", T: 100 } });
  const early = reader_for_tests({ updates: [failed, failed] });
  assert.equal(reconcile_backpack_offline(db, attempt, early.reader).kind, "unknown");
  assert.equal(db.prepare("SELECT count(*) n FROM orders").get()?.n, 0);
  db.close();
  const resumed = connect();
  const read_order = () => ({ ...resumed.prepare(`SELECT o.revision,r.content_json->>'$.protection.stop_loss.state' state,
    r.content_json->>'$.protection.stop_loss.armed_quantity' armed_quantity,
    r.content_json->>'$.protection.stop_loss.coverage_quantity' coverage_quantity
    FROM orders o JOIN context_records r ON r.id=o.last_observation_id WHERE o.attempt_id=?`).get(attempt) });
  reconcile_backpack_offline(resumed, attempt, reader_for_tests({ orders, updates: [armed] }).reader);
  const before = read_order();
  const count = resumed.prepare("SELECT count(*) n FROM context_records").get()?.n;
  reconcile_backpack_offline(resumed, attempt, reader_for_tests({ updates: [armed, failed, failed] }).reader);
  const expected = { revision: 1, state: "trigger_failed", armed_quantity: null, coverage_quantity: null };
  assert.deepEqual([before, read_order()], [expected, expected]);
  assert.equal(resumed.prepare("SELECT count(*) n FROM context_records").get()?.n, count);
  assert.equal(resumed.prepare("SELECT count(*) n FROM orders").get()?.n, 1);
  assert.equal(resumed.prepare("SELECT count(*) n FROM fills").get()?.n, 0);
});

test("unassigned child updates require matching account, market, native order and parent evidence", t => {
  const { db, connect } = create_database_for_tests(t);
  const first = submit_lost_for_tests(db, create_session_for_tests(db).present().decide());
  const other = submit_lost_for_tests(db, create_session_for_tests(db, "demo-open").present().decide(), "demo-open");
  const { order, ws } = native_pair(first.client);
  const child = { s: symbol, i: "child", c: first.client + 10, S: "Ask", E: 101 };
  const update = (data: object) => JSON.stringify({ stream: "account.orderUpdate", data: { ...child, ...data } });
  const failure = { e: "triggerFailed", X: "TriggerFailed", T: 101 };
  const other_account = reader_for_tests({ updates: [update(failure)] }).reader;
  assert.equal(reconcile_backpack_offline(db, other.attempt, { ...other_account, account_ref: "demo-open" }).kind, "unknown");
  const unrelated = [update({ ...failure, s: "ETH_USDC_PERP" }), update({ ...failure, i: "other-child" })];
  assert.equal(reconcile_backpack_offline(db, first.attempt, reader_for_tests({ updates: unrelated }).reader).kind, "unknown");
  db.close();
  const resumed = connect();
  const orders = [{ ...order, stopLossTriggerPrice: "48000" }];
  const placed = { r: true, P: "48000", e: "triggerPlaced", X: "TriggerPending", T: 100 };
  const poll = (updates: string[], history?: object[]) => reconcile_backpack_offline(resumed, first.attempt,
    reader_for_tests({ orders: history ?? [], updates }).reader);
  const unlinked = poll([ws, update(placed)], orders);
  assert.equal(unlinked.kind, "observed");
  assert.equal(unlinked.protection?.stop_loss, null);
  assert.deepEqual(list_pending_backpack_attempts(resumed, "demo-empty"), [first.attempt]);
  const linked = poll([update({ ...placed, I: order_id })]);
  assert.equal(linked.kind, "observed");
  assert.equal(linked.protection?.stop_loss?.state, "armed");
  assert.equal(linked.protection?.stop_loss?.coverage_quantity, null);
  assert.ok(linked.evidence.every(row => row.symbol === symbol && row.account_ref === "demo-empty"
    && (row.order_id === order_id || row.order_id === "child")));
  const conflict = poll([update({ ...failure, I: "other-parent" })]);
  assert.equal(conflict.kind, "observed");
  assert.equal(conflict.protection?.stop_loss, null);
  assert.deepEqual(list_pending_backpack_attempts(resumed, "demo-empty"), [first.attempt]);
  assert.deepEqual(list_pending_backpack_attempts(resumed, "demo-open"), [other.attempt]);
  assert.equal(resumed.prepare("SELECT count(*) n FROM orders").get()?.n, 1);
  assert.equal(resumed.prepare("SELECT count(*) n FROM fills").get()?.n, 1);
});

test("a fill without a client id waits for its parent and is persisted once across batches", t => {
  const { db, connect } = create_database_for_tests(t);
  const { attempt, client } = submit_lost_for_tests(db, create_session_for_tests(db).present().decide());
  const { order, rest } = native_pair(client);
  const fills = rest.replace(`"clientId":"${client}",`, "");
  assert.notEqual(fills, rest);
  assert.equal(reconcile_backpack_offline(db, attempt, reader_for_tests({ fills }).reader).kind, "unknown");
  assert.equal(db.prepare("SELECT count(*) n FROM fills").get()?.n, 0);
  db.close();
  const resumed = connect();
  const orders = [{ ...order, status: "Filled", executedQuantity: "0.01" }];
  reconcile_backpack_offline(resumed, attempt, reader_for_tests({ orders }).reader);
  assert.equal(resumed.prepare("SELECT count(*) n FROM fills").get()?.n, 1);
  assert.deepEqual(list_pending_backpack_attempts(resumed, "demo-empty"), []);
  reconcile_backpack_offline(resumed, attempt, reader_for_tests({ orders, fills }).reader);
  assert.equal(resumed.prepare("SELECT count(*) n FROM fills").get()?.n, 1);
});

test("buffered fills stay isolated by account, market and native order until identity is known", t => {
  const { db } = create_database_for_tests(t);
  const first = submit_lost_for_tests(db, create_session_for_tests(db).present().decide());
  const other = submit_lost_for_tests(db, create_session_for_tests(db, "demo-open").present().decide(), "demo-open");
  const { order, rest } = native_pair(first.client);
  const fills = rest.replace(`"clientId":"${first.client}",`, "");
  const other_reader = { ...reader_for_tests({ fills }).reader, account_ref: "demo-open" as const };
  assert.equal(reconcile_backpack_offline(db, other.attempt, other_reader).kind, "unknown");
  for (const unrelated of [fills.replace(symbol, "ETH_USDC_PERP"), fills.replace(order_id, "another-order")]) {
    const { reader } = reader_for_tests({ fills: unrelated });
    assert.equal(reconcile_backpack_offline(db, first.attempt, reader).kind, "unknown");
  }
  const orders = [{ ...order, status: "Filled", executedQuantity: "0.01" }];
  reconcile_backpack_offline(db, first.attempt, reader_for_tests({ orders }).reader);
  assert.equal(db.prepare("SELECT count(*) n FROM fills").get()?.n, 0);
  assert.deepEqual(list_pending_backpack_attempts(db, "demo-empty"), [first.attempt]);
  const unassigned = db.prepare(`SELECT account_id,session_id,scope_json->>'$.order_id' oid FROM context_records
    WHERE source='backpack:offline:unassigned' ORDER BY account_id`).all();
  assert.deepEqual(unassigned.map(row => [row.account_id, row.session_id, row.oid]),
    [["demo-empty", null, "another-order"], ["demo-open", null, order_id]]);
  reconcile_backpack_offline(db, first.attempt, reader_for_tests({ fills }).reader);
  assert.deepEqual(list_pending_backpack_attempts(db, "demo-empty"), []);
  assert.deepEqual(list_pending_backpack_attempts(db, "demo-open"), [other.attempt]);
  assert.equal(db.prepare("SELECT account_id FROM fills").get()?.account_id, "demo-empty");
});

for (const status of ["Cancelled", "Expired"]) {
  test(`${status} without a final quantity cannot reuse a previous zero`, t => {
    const { db } = create_database_for_tests(t);
    const { attempt, client } = submit_lost_for_tests(db, create_session_for_tests(db).present().decide());
    const { order } = native_pair(client);
    const poll = (snapshot: object) => reconcile_backpack_offline(db, attempt, reader_for_tests({ orders: [snapshot] }).reader);
    poll(order);
    poll({ ...order, status, executedQuantity: undefined });
    assert.deepEqual(list_pending_backpack_attempts(db, "demo-empty"), [attempt]);
    const read = db.prepare("SELECT status,filled_quantity FROM orders WHERE attempt_id=?");
    assert.deepEqual({ ...read.get(attempt) }, { status: status.toLowerCase(), filled_quantity: null });
    poll({ ...order, status, executedQuantity: "0" });
    assert.deepEqual(list_pending_backpack_attempts(db, "demo-empty"), []);
    assert.equal(read.get(attempt)?.filled_quantity, "0");
  });
}

test("an execution receipt and history cannot assert different terminal states for the same order", t => {
  const { db } = create_database_for_tests(t);
  const item = create_session_for_tests(db).present().decide();
  const result = submit_backpack_offline(db, item, { ...offline, send(request) {
    const { order } = native_pair(z.int().parse(request.body.clientId));
    return { status: 200, body: JSON.stringify({ ...order, status: "Cancelled" }) };
  } });
  assert.equal(result.kind, "pending");
  const { ws } = native_pair(Number(db.prepare("SELECT client_order_id FROM order_attempts").get()?.client_order_id));
  assert.equal(reconcile_backpack_offline(db, result.attempt_ref, reader_for_tests({ updates: [ws] }).reader).kind, "unknown");
  assert.equal(db.prepare("SELECT count(*) n FROM orders").get()?.n, 0);
  assert.equal(complete_backpack_items(db, "demo-empty"), 0);
});

for (const arrival of ["same batch", "parent first", "child first"] as const) {
  test(`a filled parent keeps protection pending until the child is terminal (${arrival})`, t => {
    const { db, connect } = create_database_for_tests(t);
    const { attempt, client } = submit_lost_for_tests(db, create_session_for_tests(db).present().decide());
    const { order, ws } = native_pair(client);
    const child = { s: symbol, i: "child", c: client + 10, S: "Ask", r: true, I: order_id, P: "48000", Y: "0.01", E: 101 };
    const update = (X: string, e: string, T: number) => JSON.stringify({ stream: "account.orderUpdate", data: { ...child, X, e, T } });
    const orders = [{ ...order, stopLossTriggerPrice: "48000" }];
    const armed = update("TriggerPending", "triggerPlaced", 100);
    if (arrival === "parent first") {
      const result = reconcile_backpack_offline(db, attempt, reader_for_tests({ orders, updates: [ws] }).reader);
      assert.equal(result.kind, "observed");
      assert.equal(result.protection?.stop_loss, null);
      assert.equal(result.order.status, "Filled");
      assert.equal(result.order.unique_fill_quantity, "0.01");
      assert.deepEqual(list_pending_backpack_attempts(db, "demo-empty"), [attempt]);
    } else if (arrival === "child first") {
      assert.equal(reconcile_backpack_offline(db, attempt, reader_for_tests({ updates: [armed] }).reader).kind, "unknown");
      assert.deepEqual(list_pending_backpack_attempts(db, "demo-empty"), [attempt]);
    }
    db.close();
    const resumed = connect();
    const pending = list_pending_backpack_attempts(resumed, "demo-empty");
    assert.deepEqual(pending, [attempt]);
    const next = arrival === "parent first" ? { updates: [armed] }
      : { orders, updates: arrival === "child first" ? [ws] : [ws, armed] };
    const result = reconcile_backpack_offline(resumed, attempt, reader_for_tests(next).reader);
    assert.equal(result.kind, "observed");
    assert.equal(result.protection?.stop_loss?.state, "armed");
    assert.deepEqual(list_pending_backpack_attempts(resumed, "demo-empty"), [attempt]);
    const cancel = update("Cancelled", "orderCancelled", 101);
    const terminal = reconcile_backpack_offline(resumed, attempt, reader_for_tests({ updates: [cancel] }).reader);
    assert.equal(terminal.kind, "observed");
    assert.equal(terminal.protection?.stop_loss?.state, "cancelled");
    assert.deepEqual(list_pending_backpack_attempts(resumed, "demo-empty"), []);
    assert.equal(resumed.prepare("SELECT count(*) n FROM fills").get()?.n, 1);
  });
}

test("each declared protection needs its own terminal evidence", t => {
  const { db } = create_database_for_tests(t);
  const { attempt, client } = submit_lost_for_tests(db, create_session_for_tests(db).present().decide());
  const { order, ws } = native_pair(client);
  const orders = [{ ...order, stopLossTriggerPrice: "48000", takeProfitTriggerPrice: "52000" }];
  const child = { s: symbol, S: "Ask", r: true, I: order_id, E: 101, T: 101 };
  const stop = JSON.stringify({ stream: "account.orderUpdate", data: { ...child, i: "stop", P: "48000",
    e: "triggerFailed", X: "TriggerFailed" } });
  const profit = JSON.stringify({ stream: "account.orderUpdate", data: { ...child, i: "profit", P: "52000",
    e: "orderExpired", X: "Expired" } });
  const result = reconcile_backpack_offline(db, attempt, reader_for_tests({ orders, updates: [ws, stop] }).reader);
  assert.equal(result.kind, "observed");
  assert.equal(result.protection?.stop_loss?.state, "trigger_failed");
  assert.equal(result.protection?.take_profit, null);
  assert.deepEqual(list_pending_backpack_attempts(db, "demo-empty"), [attempt]);
  const terminal = reconcile_backpack_offline(db, attempt, reader_for_tests({ updates: [profit] }).reader);
  assert.equal(terminal.kind, "observed");
  assert.equal(terminal.protection?.take_profit?.state, "expired");
  assert.deepEqual(list_pending_backpack_attempts(db, "demo-empty"), []);
});

test("persisted protection receipts and child evidence stay isolated between accounts sharing order IDs", t => {
  const { db, connect } = create_database_for_tests(t);
  const submit = (account_ref: BackpackOfflineWriter["account_ref"], terms: object) => {
    const item = create_session_for_tests(db, account_ref).present().decide();
    const receipt = submit_backpack_offline(db, item, { ...offline, account_ref, send(request) {
      const { order } = native_pair(z.int().parse(request.body.clientId));
      return { status: 200, body: JSON.stringify({ ...order, ...terms, executedQuantity: "0.01" }) };
    } });
    assert.equal(receipt.kind, "pending");
    const client = Number(db.prepare("SELECT client_order_id FROM order_attempts WHERE id=?").get(receipt.attempt_ref)?.client_order_id);
    return { attempt: receipt.attempt_ref, client };
  };
  const first = submit("demo-empty", stop_terms);
  const other = submit("demo-open", { status: "Filled" });
  assert.equal(first.client, other.client);
  const { order, rest } = native_pair(first.client);
  const parent = { ...order, status: "Filled", executedQuantity: "0.01" };
  const child = JSON.stringify({ stream: "account.orderUpdate", data: { i: "stop", s: symbol, S: "Ask", I: order_id,
    r: true, P: "48000", B: "MarkPrice", e: "triggerFailed", X: "TriggerFailed", E: 101, T: 101 } });
  db.close();
  const restart = connect();
  const { reader, queries } = reader_for_tests({ orders: [parent], updates: [child] });
  const other_reader = { ...reader, account_ref: "demo-open" } as const;
  assert.equal(reconcile_backpack_offline(restart, first.attempt, other_reader).kind, "blocked");
  assert.deepEqual(queries, []);
  assert.equal(reconcile_backpack_offline(restart, other.attempt, other_reader).kind, "observed");
  assert.deepEqual(list_pending_backpack_attempts(restart, "demo-open"), [other.attempt]);
  assert.equal(restart.prepare("SELECT count(*) n FROM fills").get()?.n, 0);
  const open = reconcile_backpack_offline(restart, first.attempt, reader_for_tests({ orders: [order] }).reader);
  assert.equal(open.kind, "observed");
  assert.equal(open.order.status, "New");
  assert.equal(open.order.executed_quantity, "0");
  const fills = reader_for_tests({ orders: [parent], fills: rest }).reader;
  assert.equal(reconcile_backpack_offline(restart, other.attempt, { ...fills, account_ref: "demo-open" }).kind, "observed");
  assert.deepEqual(list_pending_backpack_attempts(restart, "demo-open"), []);
  const protected_order = reconcile_backpack_offline(restart, first.attempt, fills);
  assert.equal(protected_order.kind, "observed");
  assert.equal(protected_order.order.unique_fill_quantity, "0.01");
  assert.equal(protected_order.protection?.stop_loss, null);
  assert.deepEqual(list_pending_backpack_attempts(restart, "demo-empty"), [first.attempt]);
  assert.deepEqual(restart.prepare("SELECT account_id FROM fills ORDER BY account_id").all().map(row => row.account_id),
    ["demo-empty", "demo-open"]);
});

type NativeProtectionTerms = Partial<typeof stop_terms & typeof profit_terms>;
const protection_cases: { name: string; receipt?: NativeProtectionTerms; history?: NativeProtectionTerms;
  stop?: "matched" | "conflict"; profit?: true }[] = [
  { name: "no protection terms" },
  { name: "receipt only", receipt: stop_terms, stop: "matched" },
  { name: "history only", history: stop_terms, stop: "matched" },
  { name: "agreement", receipt: stop_terms, history: { ...stop_terms, stopLossTriggerPrice: "48000.00" }, stop: "matched" },
  { name: "price conflict", receipt: stop_terms, history: { ...stop_terms, stopLossTriggerPrice: "47000" }, stop: "conflict" },
  { name: "trigger reference conflict", receipt: stop_terms, history: { ...stop_terms, stopLossTriggerBy: "LastPrice" }, stop: "conflict" },
  { name: "both protections in the receipt", receipt: { ...stop_terms, ...profit_terms }, stop: "matched", profit: true },
  { name: "protections across both sources", receipt: stop_terms, history: profit_terms, stop: "matched", profit: true },
];

for (const { name, receipt, history, stop, profit } of protection_cases) {
  test(`persisted protection with ${name} follows independent child evidence after restart`, t => {
    const { db, connect } = create_database_for_tests(t);
    const item = create_session_for_tests(db).present().decide();
    const result = submit_backpack_offline(db, item, { ...offline, send(request) {
      const { order } = native_pair(z.int().parse(request.body.clientId));
      return { status: 200, body: JSON.stringify({ ...order, ...receipt }) };
    } });
    assert.equal(result.kind, "pending");
    const attempt = result.attempt_ref;
    const { order, rest } = native_pair(Number(db.prepare("SELECT client_order_id FROM order_attempts WHERE id=?").get(attempt)?.client_order_id));
    assert.equal(db.prepare(`SELECT content_json->>'$.order.stop_loss_price' stop FROM context_records
      WHERE kind='receipt' AND source='backpack:offline:submission'`).get()?.stop, receipt?.stopLossTriggerPrice ?? null);
    db.close();
    const resumed = connect();
    const parent = { ...order, ...history, status: "Filled", executedQuantity: "0.01" };
    const result_after_parent = reconcile_backpack_offline(resumed, attempt,
      reader_for_tests({ orders: [parent], fills: rest }).reader);
    assert.equal(result_after_parent.kind, "observed");
    assert.equal(result_after_parent.order.unique_fill_quantity, "0.01");
    assert.equal(result_after_parent.protection?.stop_loss, null);
    assert.equal(result_after_parent.protection?.take_profit, null);
    const assert_job = (database: DatabaseSync, pending: boolean) => {
      const status = database.prepare("SELECT status FROM jobs WHERE attempt_id=? AND kind='reconcile_order'").get(attempt)?.status;
      assert.deepEqual({ pending: list_pending_backpack_attempts(database, "demo-empty"), status },
        { pending: pending ? [attempt] : [], status: pending ? "queued" : "succeeded" });
    };
    assert_job(resumed, stop !== undefined);
    if (!stop) return;
    resumed.close();
    const restarted = connect();
    assert_job(restarted, true);
    const poll = (data: Parameters<typeof reader_for_tests>[0]) => {
      const polled = reconcile_backpack_offline(restarted, attempt, reader_for_tests(data).reader);
      assert.equal(polled.kind, "observed");
      return polled.protection;
    };
    const stored_stop = () => restarted.prepare(`SELECT r.content_json->>'$.protection.stop_loss.state' state
      FROM orders o JOIN context_records r ON r.id=o.last_observation_id WHERE o.attempt_id=?`).get(attempt)?.state;
    const stop_child = { i: "late-stop", s: symbol, S: "Ask", I: order_id, r: true, P: "48000", B: "MarkPrice", q: "0.01" };
    const update = (data: object) => JSON.stringify({ stream: "account.orderUpdate", data: { ...stop_child, ...data } });
    const filled = update({ e: "orderFill", X: "Filled", z: "0.01", E: 103, T: 103, t: 103, l: "0.007", L: "48000" });
    if (stop === "conflict") {
      assert.equal(poll({ updates: [filled] })?.stop_loss, null);
      const history_child = update({ i: "history-stop", P: history?.stopLossTriggerPrice, B: history?.stopLossTriggerBy,
        e: "orderFill", X: "Filled", z: "0.01", E: 104, T: 104 });
      assert.equal(poll({ updates: [history_child] })?.stop_loss, null);
      assert.equal(stored_stop(), null);
      assert_job(restarted, true);
      return;
    }
    const armed = poll({ updates: [update({ e: "triggerPlaced", X: "TriggerPending", Y: "0.01", E: 100, T: 100 })] });
    assert.equal(armed?.stop_loss?.state, "armed");
    assert.equal(armed?.stop_loss?.coverage_quantity, null);
    assert.equal(stored_stop(), "armed");
    assert_job(restarted, true);
    const triggered = poll({ orders: [{ id: "late-stop", symbol, side: "Ask", status: "New", triggeredAt: 101 }] });
    assert.equal(triggered?.stop_loss?.state, "triggered");
    assert.equal(stored_stop(), "triggered");
    assert_job(restarted, true);
    const partial = poll({ updates: [update({ e: "orderFill", X: "PartiallyFilled", z: "0.003", E: 102, T: 102,
      t: 102, l: "0.003", L: "48000" })] });
    assert.equal(partial?.stop_loss?.state, "partially_filled");
    assert.equal(stored_stop(), "partially_filled");
    assert_job(restarted, true);
    assert.equal(poll({ updates: [filled] })?.stop_loss?.state, "filled");
    assert.equal(stored_stop(), "filled");
    assert_job(restarted, profit === true);
    if (profit) {
      const expired = update({ i: "late-profit", P: "52000", B: undefined, e: "orderExpired", X: "Expired", E: 104, T: 104 });
      assert.equal(poll({ updates: [expired] })?.take_profit?.state, "expired");
      assert_job(restarted, false);
    }
    assert.equal(restarted.prepare("SELECT count(*) n FROM fills").get()?.n, 1);
    restarted.close();
    assert_job(connect(), false);
  });
}

function terminal_stop_for_tests(price = "48000") {
  return JSON.stringify({ stream: "account.orderUpdate", data: { i: "late-stop", s: symbol, S: "Ask", I: order_id,
    r: true, P: price, B: "MarkPrice", e: "triggerFailed", X: "TriggerFailed", E: 101, T: 101 } });
}

test("late Backpack receipts reconcile verified parents across restart", async t => {
  const cases = [
    { name: "missing stop", receipt: stop_terms, monitoring: true, stop: null },
    { name: "no protection", receipt: {}, unchanged: true },
    { name: "terminal stop", receipt: stop_terms, child: "48000", stop: "trigger_failed" },
    { name: "order identity conflict", receipt: { ...stop_terms, id: "different-order" }, conflict: true },
    { name: "history terms conflict", receipt: stop_terms, history: { ...stop_terms, stopLossTriggerPrice: "47000" },
      child: "47000", monitoring: true, stop: null },
    { name: "unknown response", receipt: null, unchanged: true },
    { name: "checked duplicate", receipt: stop_terms, history: stop_terms, child: "48000", unchanged: true },
  ];
  for (const scenario of cases) await t.test(scenario.name, t => {
    const { db, connect } = create_database_for_tests(t);
    const independent = connect();
    const session = create_session_for_tests(db);
    const item = session.present().decide();
    const read_job = (db: DatabaseSync, id: string) => db.prepare(`SELECT status,finished_at,error_json FROM jobs
      WHERE attempt_id=? AND kind='reconcile_order'`).get(id);
    const read_state = (db: DatabaseSync) => ({
      order: db.prepare("SELECT * FROM orders").get(), fills: db.prepare("SELECT * FROM fills").all(),
      attempt: db.prepare("SELECT * FROM order_attempts").get(),
      records: db.prepare("SELECT count(*) n FROM context_records").get()?.n,
    });
    const independent_read = (db: DatabaseSync, attempt_ref: string, client: number) => {
      const { order, rest } = native_pair(client);
      const parent = { ...order, ...scenario.history, status: "Filled", executedQuantity: "0.01" };
      return reconcile_backpack_offline(db, attempt_ref, reader_for_tests({ orders: [parent], fills: rest,
        updates: scenario.child ? [terminal_stop_for_tests(scenario.child)] : [] }).reader);
    };
    let sends = 0;
    let before: ReturnType<typeof read_state> | undefined;
    let prior_job: ReturnType<typeof read_job>;
    let prior_read: ReturnType<typeof independent_read> | undefined;
    let accepted_before: number | bigint = 0;
    let client = 0;
    const writer: BackpackOfflineWriter = { ...offline, send(request) {
      sends++;
      client = z.int().parse(request.body.clientId);
      const [attempt] = z.tuple([z.uuid()]).parse(list_pending_backpack_attempts(independent, "demo-empty"));
      prior_read = independent_read(independent, attempt, client);
      if (scenario.conflict) accepted_before = complete_backpack_items(independent, "demo-empty");
      prior_job = read_job(independent, attempt);
      before = read_state(independent);
      if (scenario.monitoring) session.unbind();
      const { order } = native_pair(client);
      return scenario.receipt === null ? { status: null, body: "" }
        : { status: 200, body: JSON.stringify({ ...order, ...scenario.receipt }) };
    } };
    const result = submit_backpack_offline(db, item, writer);
    assert.equal(result.kind, scenario.receipt === null ? "unknown" : "pending");
    assert.notEqual(result.kind, "blocked");
    assert.equal(prior_read?.kind, "observed");
    assert.equal(prior_read.order.status, "Filled");
    assert.equal(prior_read.order.unique_fill_quantity, "0.01");
    assert.equal(prior_job?.status, "succeeded");
    assert.equal(accepted_before, scenario.conflict ? 1 : 0);
    assert.equal(before?.fills.length, 1);
    db.close();
    independent.close();

    const restart = connect();
    const attempt = result.attempt_ref;
    const receipt = restart.prepare(`SELECT content_json->>'$.kind' kind,content_json->>'$.order.stop_loss_price' stop
      FROM context_records WHERE source='backpack:offline:submission'`).get();
    assert.deepEqual({ ...receipt }, {
      kind: scenario.receipt === null ? "unknown" : "observed",
      stop: scenario.receipt && "stopLossTriggerPrice" in scenario.receipt ? scenario.receipt.stopLossTriggerPrice : null,
    });
    const after = read_state(restart);
    assert.deepEqual(after.attempt, before.attempt);
    assert.deepEqual(after.fills, before.fills);
    assert.equal(after.order?.id, before.order?.id);
    assert.equal(after.order?.origin_session_id, session.session_ref);
    assert.equal(after.order?.status, "filled");
    assert.equal(after.order?.filled_quantity, "0.01");
    const pending = list_pending_backpack_attempts(restart, "demo-empty");
    assert.deepEqual(pending, scenario.monitoring || scenario.conflict ? [attempt] : []);
    assert.equal(read_job(restart, attempt)?.status, pending.length ? "queued" : "succeeded");
    assert.equal(read_job(restart, attempt)?.error_json, scenario.conflict ? '{"reason":"evidence_unknown"}' : null);
    assert.deepEqual(list_pending_backpack_attempts(restart, "demo-open"), []);
    if (scenario.unchanged || scenario.conflict) assert.deepEqual(after.order, before.order);
    if (scenario.unchanged) {
      assert.deepEqual(read_job(restart, attempt), prior_job);
      assert.equal(after.records, Number(before.records) + 1);
    }
    if (scenario.stop !== undefined) {
      const protection = restart.prepare(`SELECT r.content_json->>'$.protection.stop_loss.state' stop,
        r.content_json->>'$.protection.requires_monitoring' monitoring FROM orders o
        JOIN context_records r ON r.id=o.last_observation_id WHERE o.attempt_id=?`).get(attempt);
      assert.deepEqual({ ...protection }, { stop: scenario.stop, monitoring: scenario.monitoring ? 1 : 0 });
    }
    assert.equal(complete_backpack_items(restart, "demo-open"), 0);
    assert.equal(complete_backpack_items(restart, "demo-empty"), scenario.conflict ? 0 : 1);
    const approved = restart.prepare("SELECT status,execution_json FROM proposal_items WHERE id=?").get(item);
    assert.deepEqual({ ...approved }, { status: "completed", execution_json: JSON.stringify({ attempt_ref: attempt, state: "accepted" }) });
    if (scenario.monitoring) {
      const [queued] = z.tuple([z.uuid()]).parse(pending);
      const { reader } = reader_for_tests({ updates: [terminal_stop_for_tests()] });
      const protection = reconcile_backpack_offline(restart, queued, reader);
      assert.equal(protection.kind, "observed");
      assert.equal(protection.protection?.stop_loss?.state ?? null, scenario.history ? null : "trigger_failed");
      assert.deepEqual(list_pending_backpack_attempts(restart, "demo-empty"), scenario.history ? [attempt] : []);
    }
    assert.equal(independent_read(restart, attempt, client).kind, scenario.conflict ? "unknown" : "observed");
    const checked = read_state(restart);
    const checked_job = read_job(restart, attempt);
    independent_read(restart, attempt, client);
    assert.deepEqual(read_state(restart), checked);
    assert.deepEqual(read_job(restart, attempt), checked_job);
    assert.deepEqual(checked.fills, before.fills);
    assert.equal(submit_backpack_offline(restart, item, writer).kind, "blocked");
    assert.equal(sends, 1);
  });
});

test("a checked duplicate receipt keeps an incomplete fill pending", t => {
  const { db, connect } = create_database_for_tests(t);
  const independent = connect();
  const item = create_session_for_tests(db).present().decide();
  let before: unknown;
  let count: unknown;
  let data: Parameters<typeof reader_for_tests>[0];
  const result = submit_backpack_offline(db, item, { ...offline, send(request) {
    const { order, rest } = native_pair(z.int().parse(request.body.clientId));
    const parent = { ...order, ...stop_terms, status: "Filled", executedQuantity: "0.01" };
    data = { orders: [parent], fills: rest.replace('"timestamp":"2025-01-01T00:00:00.123456Z",', ""),
      updates: [terminal_stop_for_tests()] };
    const [attempt] = z.tuple([z.uuid()]).parse(list_pending_backpack_attempts(independent, "demo-empty"));
    before = reconcile_backpack_offline(independent, attempt, reader_for_tests(data).reader);
    count = independent.prepare("SELECT count(*) n FROM context_records").get()?.n;
    return { status: 200, body: JSON.stringify(parent) };
  } });
  assert.equal(result.kind, "pending");
  db.close();
  independent.close();
  const restart = connect();
  assert.deepEqual(list_pending_backpack_attempts(restart, "demo-empty"), [result.attempt_ref]);
  assert.equal(restart.prepare("SELECT count(*) n FROM fills").get()?.n, 0);
  const repeated = reconcile_backpack_offline(restart, result.attempt_ref, reader_for_tests(data).reader);
  assert.equal(repeated.kind, "observed");
  assert.equal(repeated.order.unique_fill_quantity, "0.01");
  assert.equal(repeated.protection?.requires_monitoring, false);
  assert.deepEqual(repeated, before);
  assert.deepEqual(list_pending_backpack_attempts(restart, "demo-empty"), [result.attempt_ref]);
  assert.equal(restart.prepare("SELECT count(*) n FROM context_records").get()?.n, Number(count) + 1);
});

test("an in-flight Backpack read uses the newly committed receipt", async t => {
  const { db, connect, file } = create_database_for_tests(t);
  const item = create_session_for_tests(db).present().decide();
  const signal = new Int32Array(new SharedArrayBuffer(4));
  let worker: Worker | undefined;
  let ready: string | undefined;
  const result = submit_backpack_offline(db, item, { ...offline, send(request) {
    const { order, rest } = native_pair(z.int().parse(request.body.clientId));
    const parent = { ...order, status: "Filled", executedQuantity: "0.01" };
    const reconciliation = fileURLToPath(new URL("../../src/trading/backpack-reconciliation.ts", import.meta.url));
    worker = new Worker(`
      const { DatabaseSync } = require("node:sqlite");
      const { parentPort, workerData: { file, reconciliation, parent, rest, signal } } = require("node:worker_threads");
      require("tsx/cjs");
      const { list_pending_backpack_attempts, reconcile_backpack_offline } = require(reconciliation);
      const db = new DatabaseSync(file);
      db.exec("PRAGMA foreign_keys=ON; PRAGMA recursive_triggers=ON");
      const [attempt] = list_pending_backpack_attempts(db, "demo-empty");
      const result = reconcile_backpack_offline(db, attempt, { network: "synthetic", account_ref: "demo-empty", query(request) {
        if (request.instruction === "orderQuery") return { status: 404, body: "" };
        if (request.instruction === "orderHistoryQueryAll") return { status: 200, body: JSON.stringify([parent]) };
        Atomics.store(signal, 0, 1);
        Atomics.notify(signal, 0);
        if (Atomics.wait(signal, 0, 1, 10000) === "timed-out") throw new Error("receipt did not commit");
        return { status: 200, body: rest };
      } });
      db.close();
      parentPort.postMessage(result);`, { eval: true, workerData: { file, reconciliation, parent, rest, signal } });
    t.after(() => worker?.terminate());
    ready = Atomics.wait(signal, 0, 0, 10_000);
    return { status: 200, body: JSON.stringify({ ...order, ...stop_terms }) };
  } });
  assert.ok(worker);
  const message = once(worker, "message");
  db.close();
  const reader_started = Atomics.exchange(signal, 0, 2);
  Atomics.notify(signal, 0);
  assert.notEqual(ready, "timed-out");
  assert.equal(reader_started, 1);
  assert.equal(result.kind, "pending");
  const [observed] = await message;
  assert.equal(observed.kind, "observed");
  assert.equal(observed.order.unique_fill_quantity, "0.01");
  assert.equal(observed.protection.requires_monitoring, true);
  const restart = connect();
  assert.deepEqual(list_pending_backpack_attempts(restart, "demo-empty"), [result.attempt_ref]);
  assert.equal(complete_backpack_items(restart, "demo-empty"), 1);
  assert.equal(restart.prepare("SELECT count(*) n FROM fills").get()?.n, 1);
});

test("a killed sender leaves a running attempt that only read reconciliation can settle", t => {
  const { db, connect, file } = create_database_for_tests(t);
  const item = create_session_for_tests(db).present().decide();
  db.close();
  const child = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", `
    import { writeSync } from "node:fs";
    import { DatabaseSync } from "node:sqlite";
    import { submit_backpack_offline } from "./src/trading/backpack-execution.ts";
    const [file, item, writer] = process.argv.slice(1);
    submit_backpack_offline(new DatabaseSync(file), item, { ...JSON.parse(writer), send(request) {
      writeSync(1, JSON.stringify(request));
      process.kill(process.pid, "SIGKILL");
    } });`, file, item, JSON.stringify(offline)], { encoding: "utf8", env: {}, timeout: 10_000 });
  assert.equal(child.signal, "SIGKILL", child.stderr);
  const restart = connect();
  const row = restart.prepare("SELECT id,status,request_json,client_order_id FROM order_attempts WHERE item_id=?").get(item);
  assert.equal(row?.status, "running");
  assert.equal(row.request_json, child.stdout);
  const sent: object[] = [];
  submit_backpack_offline(restart, item, { ...offline, send(request) { sent.push(request); return { status: null, body: "" }; } });
  assert.deepEqual(sent, []);
  const attempt = z.uuid().parse(row.id);
  const { ws } = native_pair(Number(row.client_order_id));
  const result = reconcile_backpack_offline(restart, attempt, reader_for_tests({ updates: [ws] }).reader);
  assert.equal(result.kind, "observed");
  assert.equal(restart.prepare("SELECT status FROM order_attempts WHERE id=?").get(attempt)?.status, "succeeded");
  assert.equal(restart.prepare("SELECT count(*) n FROM fills WHERE exchange_fill_id=?").get(trade_id)?.n, 1);
});

test("an unavailable or misrouted reader cannot settle an order, and incomplete fills remain pending", t => {
  const { db } = create_database_for_tests(t);
  const item = create_session_for_tests(db).present().decide();
  const { attempt, client, writer } = submit_lost_for_tests(db, item);
  const { reader, queries } = reader_for_tests();
  const mixed = { ...reader, ...writer };
  assert.equal(reconcile_backpack_offline(db, attempt, mixed).kind, "blocked");
  assert.equal(queries.length, 0);
  const wrong = native_pair(client).ws.replace(symbol, "SOL_USDC_PERP");
  const result = reconcile_backpack_offline(db, attempt, { ...reader, query() { throw new Error("offline"); }, updates: () => ["{", wrong] });
  assert.equal(result.kind, "unknown");
  const { rest, order, ws } = native_pair(client);
  const untimed = rest.replace(/,"timestamp":"[^"]+"/, "");
  const partial = reader_for_tests({ orders: [{ ...order, status: "Filled", executedQuantity: "0.01" }], fills: untimed });
  reconcile_backpack_offline(db, attempt, partial.reader);
  assert.equal(db.prepare("SELECT count(*) n FROM fills").get()?.n, 0);
  assert.deepEqual(list_pending_backpack_attempts(db, "demo-empty"), [attempt]);
  reconcile_backpack_offline(db, attempt, reader_for_tests({ updates: [ws] }).reader);
  assert.equal(db.prepare("SELECT count(*) n FROM fills").get()?.n, 1);
  assert.deepEqual(list_pending_backpack_attempts(db, "demo-empty"), []);
});

test("ordinary approval, withdrawal, changed facts, wrong increments and closing bindings never dispatch", t => {
  const { db } = create_database_for_tests(t);
  let sends = 0;
  const writer: BackpackOfflineWriter = { ...offline, send() { sends++; return { status: 200, body: "{}" }; } };
  const ordinary = create_session_for_tests(db, "demo-open", false);
  assert.equal(submit_backpack_offline(db, ordinary.present().decide(), { ...writer, account_ref: "demo-open" }).kind, "blocked");
  const session = create_session_for_tests(db);
  const deferred = session.present();
  deferred.decide();
  deferred.decide("defer");
  assert.equal(submit_backpack_offline(db, deferred.item_ref, writer).kind, "blocked");
  const item = session.present().decide();
  assert.equal(submit_backpack_offline(db, item, { ...writer, market_json: market_json.replace('"0.001"', '"0.003"') }).kind, "blocked");
  session.observe({ ...demo_empty_btc_execution_facts, execution: { ...demo_empty_btc_execution_facts.execution, frozen: true } });
  assert.equal(submit_backpack_offline(db, item, writer).kind, "blocked");
  session.observe(demo_empty_btc_execution_facts);
  session.unbind();
  assert.equal(submit_backpack_offline(db, item, writer).kind, "blocked");
  assert.equal(sends, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM order_attempts").get()?.n, 0);
});

function run_round_for_tests(t: TestContext, round: number, pairs: number) {
  const { db, connect } = create_database_for_tests(t);
  const accounts = ["demo-empty", "demo-open"] as const;
  const sessions = accounts.map(account => create_session_for_tests(db, account));
  const requests = Array.from({ length: pairs }, (_, index) => {
    const session = sessions[index % accounts.length];
    const account_ref = accounts[index % accounts.length];
    assert.ok(session && account_ref);
    const item = session.present().decide();
    const request = submit_lost_for_tests(db, item, account_ref);
    const id = `order-${Math.floor(index / 2)}`;
    const pair = native_pair(request.client, id);
    const rest = reader_for_tests({ orders: [pair.order], fills: pair.rest });
    const ws = reader_for_tests({ updates: [pair.ws, pair.ws] });
    return { ...request, item, account_ref, session_ref: session.session_ref, id,
      reads: (index + round) % 2 ? [ws, rest, ws] : [rest, ws, rest] };
  });
  db.close();
  const restart = connect();
  const inspect = connect();
  const started = performance.now();
  for (const { reads, account_ref, attempt } of requests) {
    for (const { reader } of reads) {
      const result = reconcile_backpack_offline(restart, attempt, { ...reader, account_ref });
      assert.equal(result.kind, "observed");
    }
  }
  const elapsed_ms = Number((performance.now() - started).toFixed(3));
  const facts = inspect.prepare(`SELECT a.id,a.account_id,a.item_id,a.client_order_id,o.exchange_order_id,o.origin_session_id,
    o.filled_quantity,f.quantity,f.exchange_fill_id,f.price,json_extract(r.content_json,'$.protection.stop_loss') stop_loss,
    json_extract(r.content_json,'$.protection.take_profit') take_profit,json_extract(r.content_json,'$.order.fills[0].sources') sources
    FROM order_attempts a JOIN orders o ON o.attempt_id=a.id JOIN fills f ON f.order_id=o.id
    JOIN context_records r ON r.id=o.last_observation_id WHERE a.status='succeeded' AND o.status='filled'
      AND f.account_id=a.account_id AND f.origin_session_id=a.session_id ORDER BY a.rowid`).all();
  assert.equal(facts.length, pairs);
  for (const [index, request] of requests.entries()) {
    const { attempt, account_ref, item, id, session_ref, client, writer } = request;
    assert.deepEqual({ ...facts[index] }, { id: attempt, account_id: account_ref, item_id: item, client_order_id: String(client),
      exchange_order_id: id, origin_session_id: session_ref, filled_quantity: "0.01", quantity: "0.01", exchange_fill_id: trade_id,
      price, stop_loss: null, take_profit: null, sources: '["fill_history","ws"]' });
    assert.equal(submit_backpack_offline(restart, item, writer).kind, "blocked");
  }
  assert.equal(inspect.prepare("SELECT count(*) n FROM proposal_items WHERE status='executing'").get()?.n, pairs);
  for (const account of accounts) {
    assert.equal(complete_backpack_items(restart, account), pairs / 2);
    assert.equal(complete_backpack_items(restart, account), 0);
  }
  assert.equal(inspect.prepare("SELECT count(*) n FROM proposal_items WHERE kind='order' AND status='completed'").get()?.n, pairs);
  const sent = requests.reduce((n, entry) => n + entry.sent.length, 0);
  const counts = inspect.prepare(`SELECT (SELECT count(*) FROM order_attempts) attempts,(SELECT count(*) FROM orders) orders,
    (SELECT count(*) FROM fills) fills,(SELECT count(*) FROM jobs WHERE kind='reconcile_order' AND status='queued') pending`).get();
  assert.deepEqual({ ...counts }, { attempts: pairs, orders: pairs, fills: pairs, pending: 0 });
  assert.equal(new Set(requests.map(row => `${row.account_ref}:${row.client}`)).size, pairs);
  assert.equal(sent, pairs);
  assert.deepEqual(inspect.prepare("PRAGMA foreign_key_check").all(), []);
  return { round, elapsed_ms, pairs: facts.length, sent, ...counts, resends: sent - pairs,
    protection_reports: facts.filter(row => row.stop_loss !== null || row.take_profit !== null).length };
}

test("persists out-of-order REST and WS pairs with overlapping account-scoped IDs", t => {
  const report = process.argv.includes("--five-rounds");
  for (let round = 1; round <= (report ? 5 : 1); round++) {
    const result = run_round_for_tests(t, round, report ? 100 : 4);
    if (report) process.stdout.write(`${JSON.stringify({ kind: "sqlite", ...result })}\n`);
  }
});

test("Backpack placement receipt cumulative quantity must agree with independent terminal evidence", async t => {
  const cases = [
    { name: "partial receipt above terminal", status: "PartiallyFilled", receipt: "0.005", final: "0", conflict: true },
    { name: "partial receipt below terminal", status: "PartiallyFilled", receipt: "0.003", final: "0.005", conflict: false },
    { name: "partial receipt equal to terminal", status: "PartiallyFilled", receipt: "0.0050", final: "0.005", conflict: false },
    { name: "new receipt with zero", status: "New", receipt: "0", final: "0", conflict: false },
    { name: "partial receipt without cumulative quantity", status: "PartiallyFilled", receipt: null, final: "0", conflict: true },
    { name: "partial receipt without cumulative quantity and positive terminal", status: "PartiallyFilled",
      receipt: null, final: "0.005", with_fill: true, conflict: false },
    { name: "statusless receipt above terminal", status: null, receipt: "0.005", final: "0", conflict: true },
  ];
  const terminals = [
    { terminal: "Cancelled", status: "cancelled", scenarios: cases },
    { terminal: "Expired", status: "expired", scenarios: cases },
    { terminal: "Filled", status: "filled", independent_conflict: true, scenarios: [
      { name: "filled receipt without cumulative quantity and terminal below order total", status: "Filled",
        receipt: null, final: "0.005", with_fill: true, conflict: true },
    ] },
  ];
  for (const { terminal, status, independent_conflict, scenarios } of terminals) {
    for (const scenario of scenarios) {
      for (const late of [false, true]) {
        await t.test(`${terminal}, ${scenario.name}, ${late ? "independent read first" : "receipt first"}`, t => {
          const { db, connect } = create_database_for_tests(t);
          const independent = connect();
          const item = create_session_for_tests(db).present().decide();
          const read_order = (db: DatabaseSync) => db.prepare("SELECT * FROM orders").get();
          let sends = 0;
          let client = 0;
          let prior_order: ReturnType<typeof read_order>;
          let prior_pending: string[] | undefined;
          const poll = (db: DatabaseSync, attempt: string) => {
            const { order, rest } = native_pair(client);
            const fills = scenario.with_fill ? rest.replace('"quantity":"0.010"', `"quantity":"${scenario.final}"`) : "[]";
            const { reader } = reader_for_tests({ orders: [{ ...order, status: terminal, executedQuantity: scenario.final }], fills });
            return reconcile_backpack_offline(db, attempt, reader);
          };
          const writer: BackpackOfflineWriter = { ...offline, send(request) {
            sends++;
            client = z.int().parse(request.body.clientId);
            if (late) {
              const [attempt] = z.tuple([z.uuid()]).parse(list_pending_backpack_attempts(independent, "demo-empty"));
              poll(independent, attempt);
              prior_order = read_order(independent);
              prior_pending = list_pending_backpack_attempts(independent, "demo-empty");
            }
            const { order } = native_pair(client);
            return { status: 200, body: JSON.stringify({ ...order, status: scenario.status, executedQuantity: scenario.receipt }) };
          } };
          const result = submit_backpack_offline(db, item, writer);
          assert.equal(result.kind, "pending");
          const attempt = result.attempt_ref;
          if (!late) assert.equal(read_order(independent), undefined);
          db.close();
          independent.close();
          const restart = connect();
          const outcome = scenario.conflict ? "unknown" : "observed";
          if (!late || independent_conflict) assert.equal(poll(restart, attempt).kind, outcome);
          const has_complete_fills = scenario.final === "0" || scenario.with_fill;
          const pending = scenario.conflict || !has_complete_fills;
          assert.deepEqual(list_pending_backpack_attempts(restart, "demo-empty"), pending ? [attempt] : []);
          const job = restart.prepare("SELECT status,error_json FROM jobs WHERE attempt_id=? AND kind='reconcile_order'").get(attempt);
          assert.deepEqual({ ...job }, { status: pending ? "queued" : "succeeded",
            error_json: scenario.conflict ? '{"reason":"evidence_unknown"}' : null });
          const order = read_order(restart);
          if (scenario.conflict && (!late || independent_conflict)) assert.equal(order, undefined);
          else assert.deepEqual([order?.status, order?.quantity, order?.filled_quantity], [status, "0.01", scenario.final]);
          if (late) {
            assert.deepEqual(prior_pending, has_complete_fills && !independent_conflict ? [] : [attempt]);
            assert.deepEqual(order, prior_order);
          }
          const receipt = restart.prepare(`SELECT content_json->>'$.order.executed_quantity' quantity FROM context_records
            WHERE source='backpack:offline:submission'`).get();
          assert.equal(receipt?.quantity, scenario.receipt);
          const read_fills = () => restart.prepare("SELECT quantity FROM fills").all().map(row => row.quantity);
          const fills = scenario.with_fill && !scenario.conflict ? [scenario.final] : [];
          assert.deepEqual(read_fills(), fills);
          assert.equal(poll(restart, attempt).kind, outcome);
          assert.deepEqual(list_pending_backpack_attempts(restart, "demo-empty"), pending ? [attempt] : []);
          assert.deepEqual(read_order(restart), order);
          assert.deepEqual(read_fills(), fills);
          assert.equal(complete_backpack_items(restart, "demo-empty"), scenario.conflict ? 0 : 1);
          assert.equal(submit_backpack_offline(restart, item, writer).kind, "blocked");
          assert.equal(sends, 1);
        });
      }
    }
  }
});

test("Backpack duplicate trade fees preserve conflicts across reconciliation batches", async t => {
  const fee = "-0.000000000000001";
  const fee_asset = "USDC";
  const cases = [
    { name: "complete duplicate", field: "fee", value: fee, conflict: false },
    { name: "conflicting fee", field: "fee", value: "-0.000000000000002", conflict: true },
    { name: "conflicting fee asset", field: "feeSymbol", value: "USDT", conflict: true },
    { name: "one missing fee", field: "fee", value: null, conflict: false },
    { name: "one missing fee asset", field: "feeSymbol", value: null, conflict: false },
  ];
  for (const scenario of cases) {
    for (const delivery of ["one batch", "original row first", "alternate row first"]) {
      await t.test(`${scenario.name}, ${delivery}`, t => {
        const { db, connect } = create_database_for_tests(t);
        const item = create_session_for_tests(db).present().decide();
        const { attempt, client, writer, sent } = submit_lost_for_tests(db, item);
        const { order, rest } = native_pair(client);
        const original = scenario.field === "fee" ? fee : fee_asset;
        const alternate = rest.replace(`"${scenario.field}":"${original}"`, `"${scenario.field}":${JSON.stringify(scenario.value)}`);
        const read_fill = (db: DatabaseSync) => db.prepare("SELECT * FROM fills").all();
        const read_order = (db: DatabaseSync) => db.prepare("SELECT * FROM orders").get();
        const poll = (db: DatabaseSync, fills: string) => reconcile_backpack_offline(db, attempt, reader_for_tests({
          orders: [{ ...order, status: "Filled", executedQuantity: "0.01" }], fills,
        }).reader);
        const split = delivery !== "one batch";
        const first = delivery === "alternate row first" ? alternate : rest;
        const second = delivery === "alternate row first" ? rest : alternate;
        if (split) {
          poll(db, first);
          assert.equal(read_fill(db).length, 1);
          assert.deepEqual(list_pending_backpack_attempts(db, "demo-empty"), []);
        }
        const before_fills = read_fill(db);
        const before_order = read_order(db);
        db.close();
        const restart = connect();
        const batch = split ? second : `[${rest.slice(1, -1)},${alternate.slice(1, -1)}]`;
        poll(restart, batch);
        assert.deepEqual(list_pending_backpack_attempts(restart, "demo-empty"), scenario.conflict ? [attempt] : []);
        const job = restart.prepare("SELECT status,error_json FROM jobs WHERE attempt_id=? AND kind='reconcile_order'").get(attempt);
        assert.deepEqual({ ...job }, scenario.conflict ? { status: "queued", error_json: '{"reason":"evidence_unknown"}' }
          : { status: "succeeded", error_json: null });
        const fills = read_fill(restart);
        const persisted_order = read_order(restart);
        if (scenario.conflict) {
          assert.deepEqual(fills, before_fills);
          assert.deepEqual(persisted_order, before_order);
          const evidence = restart.prepare(`SELECT json_extract(e.value, ?) value
            FROM context_records r, json_each(r.content_json, '$.evidence') e WHERE r.id=(SELECT id FROM context_records
              WHERE source='backpack:offline:reconciliation' ORDER BY rowid DESC LIMIT 1)
            AND e.value->>'$.trade_id'=? ORDER BY value`).all(scenario.field === "fee" ? "$.fee" : "$.fee_symbol", trade_id);
          assert.deepEqual(evidence.map(row => row.value), [original, scenario.value].sort());
        } else {
          assert.equal(fills.length, 1);
          const [fill] = fills;
          assert.deepEqual([fill?.exchange_fill_id, fill?.quantity, fill?.price, fill?.executed_at, fill?.fee, fill?.fee_asset],
            [trade_id, "0.01", price, Date.parse("2025-01-01T00:00:00.123Z"), fee, fee_asset]);
          if (split) assert.equal(fill?.id, before_fills[0]?.id);
          assert.deepEqual([persisted_order?.status, persisted_order?.filled_quantity], ["filled", "0.01"]);
        }
        poll(restart, batch);
        assert.deepEqual(read_fill(restart), fills);
        assert.deepEqual(read_order(restart), persisted_order);
        assert.deepEqual(list_pending_backpack_attempts(restart, "demo-empty"), scenario.conflict ? [attempt] : []);
        assert.equal(submit_backpack_offline(restart, item, writer).kind, "blocked");
        assert.equal(sent.length, 1);
      });
    }
  }
});

const protection_deliveries = ["one batch", "forward across restart", "reverse across restart"] as const;

test("Backpack protection waits for consistent terminal child quantities", async t => {
  const cases = [
    { name: "partial without cumulative then cancelled at zero", partial: null, final: "0", pending: true },
    { name: "partial above cancelled total", partial: "0.005", final: "0", pending: true },
    { name: "partial with no final cumulative", partial: "0.005", final: null, pending: true },
    { name: "partial with no fill details", partial: "0.003", final: "0.005", pending: true },
    { name: "partial then cancelled with complete fills", partial: "0.003", final: "0.005", fill: true, pending: false },
    { name: "partial without cumulative then cancelled with complete fills", partial: null, final: "0.005", fill: true, pending: false },
    { name: "terminal snapshot below another terminal snapshot", partial: "0.003", final: "0.005", fill: true,
      first_status: "Cancelled", pending: true },
    { name: "filled cumulative below the child order quantity", partial: "0.003", final: "0.005", fill: true,
      final_status: "Filled", pending: true },
    { name: "conflicting child order quantities", partial: "0.003", final: "0.005", fill: true,
      first_quantity: "0.006", pending: true },
    { name: "filled cumulative supplied by complete trade evidence", partial: "0.003", final: null,
      fill: true, final_status: "Filled", final_quantity: "0.005", pending: false },
  ];
  for (const scenario of cases) {
    for (const delivery of protection_deliveries) {
      await t.test(`child ${scenario.name}, ${delivery}`, t => {
        const { db, connect } = create_database_for_tests(t);
        const item = create_session_for_tests(db).present().decide();
        const { attempt, client, sent, writer } = submit_lost_for_tests(db, item);
        const { order, rest } = native_pair(client);
        const parent = { ...order, stopLossTriggerPrice: "48000", status: "Filled", executedQuantity: "0.01" };
        const child = { id: "stop", symbol, side: "Ask", quantity: scenario.final_quantity ?? "0.01", relatedOrderId: order_id,
          reduceOnly: true, triggerPrice: "48000" };
        const partial = { ...child, status: scenario.first_status ?? "PartiallyFilled", executedQuantity: scenario.partial,
          quantity: scenario.first_quantity ?? child.quantity };
        const final = { ...child, status: scenario.final_status ?? "Cancelled", executedQuantity: scenario.final };
        const child_fill = rest.replace(order_id, child.id).replace(`"clientId":"${client}",`, "")
          .replace('"side":"Bid"', '"side":"Ask"').replace('"quantity":"0.010"', '"quantity":"0.005"');
        const parent_fills = scenario.fill ? `[${rest.slice(1, -1)},${child_fill.slice(1, -1)}]` : rest;
        const [first, second] = delivery === "reverse across restart" ? [final, partial] : [partial, final];
        if (delivery !== "one batch") {
          const first_poll = reader_for_tests({ orders: [parent, first], fills: rest });
          assert.equal(reconcile_backpack_offline(db, attempt, first_poll.reader).kind, "observed");
        }
        db.close();
        const resumed = connect();
        const poll = reader_for_tests(delivery === "one batch" ? { orders: [parent, first, second], fills: parent_fills }
          : { orders: [second], fills: scenario.fill ? child_fill : "[]" });
        const result = reconcile_backpack_offline(resumed, attempt, poll.reader);
        assert.equal(result.kind, "observed");
        assert.equal(result.order.executed_quantity, "0.01");
        assert.equal(result.protection?.stop_loss?.state, final.status.toLowerCase());
        assert.equal(result.protection?.requires_monitoring, scenario.pending);
        assert.deepEqual(list_pending_backpack_attempts(resumed, "demo-empty"), scenario.pending ? [attempt] : []);
        const persisted = () => resumed.prepare(`SELECT o.*,r.content_json FROM orders o
          JOIN context_records r ON r.id=o.last_observation_id WHERE o.attempt_id=?`).get(attempt);
        const before = persisted();
        assert.deepEqual([before?.status, before?.filled_quantity], ["filled", "0.01"]);
        const quantities = resumed.prepare(`SELECT e.value->>'$.executed_quantity' quantity FROM json_each(?, '$.evidence') e
          WHERE e.value->>'$.order_id'=? AND e.value->>'$.kind'='order' ORDER BY quantity`)
          .all(z.string().parse(before?.content_json), child.id);
        assert.deepEqual(quantities.map(row => row.quantity), [scenario.partial, scenario.final].sort((a, b) =>
          (a ?? "").localeCompare(b ?? "")));
        const fills = () => resumed.prepare("SELECT * FROM fills").all();
        const before_fills = fills();
        assert.deepEqual(before_fills.map(row => [row.order_id, row.exchange_fill_id, row.quantity]), [[before?.id, trade_id, "0.01"]]);
        reconcile_backpack_offline(resumed, attempt, poll.reader);
        assert.deepEqual(persisted(), before);
        assert.deepEqual(fills(), before_fills);
        assert.deepEqual(list_pending_backpack_attempts(resumed, "demo-empty"), scenario.pending ? [attempt] : []);
        assert.equal(submit_backpack_offline(resumed, item, writer).kind, "blocked");
        assert.equal(sent.length, 1);
      });
    }
  }
});

test("Backpack protection retains child fill conflicts without losing the verified parent", async t => {
  const fee = "-0.000000000000001";
  const cases = [
    { name: "complete repeated fill", field: "fee", original: fee, alternate: fee, pending: false },
    { name: "conflicting fee", field: "fee", original: fee, alternate: "-0.000000000000002", pending: true },
    { name: "conflicting fee asset", field: "feeSymbol", original: "USDC", alternate: "USDT", pending: true },
    { name: "conflicting fill quantity", field: "quantity", original: "0.010", alternate: "0.005", pending: true },
    { name: "conflicting fill price", field: "price", original: price, alternate: "48000", pending: true },
    { name: "one missing fee", field: "fee", original: fee, alternate: null, pending: false },
    { name: "one missing fee asset", field: "feeSymbol", original: "USDC", alternate: null, pending: false },
    { name: "one missing fill price", field: "price", original: price, alternate: null, pending: false },
    { name: "both fills missing price", field: "price", original: null, alternate: null, pending: true },
  ] as const;
  const evidence_field = { fee: "$.fee", feeSymbol: "$.fee_symbol", quantity: "$.quantity", price: "$.price" };
  for (const scenario of cases) {
    const path = evidence_field[scenario.field];
    for (const delivery of [...protection_deliveries, "fill before child link"] as const) {
      await t.test(`child ${scenario.name}, ${delivery}`, t => {
        const { db, connect } = create_database_for_tests(t);
        const item = create_session_for_tests(db).present().decide();
        const { attempt, client, sent, writer } = submit_lost_for_tests(db, item);
        const { order, rest } = native_pair(client);
        const parent = { ...order, stopLossTriggerPrice: "48000", status: "Filled", executedQuantity: "0.01" };
        const child = { ...order, id: "stop", clientId: client + 10, side: "Ask", relatedOrderId: order_id,
          reduceOnly: true, triggerPrice: "48000", status: "Filled", executedQuantity: "0.01" };
        const child_trade = String(BigInt(trade_id) - 1n);
        const fill = { orderId: child.id, clientId: String(child.clientId), symbol, side: "Ask", quantity: "0.010", price,
          fee, feeSymbol: "USDC", timestamp: "2025-01-01T00:00:00.123456Z" };
        const row = (value: string | null) => `${JSON.stringify({ ...fill, [scenario.field]: value }).slice(0, -1)},"tradeId":${child_trade}}`;
        const original = row(scenario.original);
        const alternate = row(scenario.alternate);
        const [first, second] = delivery === "reverse across restart" ? [alternate, original] : [original, alternate];
        const orders = [parent, child];
        const before_link = delivery === "fill before child link";
        let before_fill;
        if (delivery !== "one batch") {
          const first_poll = reader_for_tests({ orders: before_link ? [parent] : orders, fills: `[${rest.slice(1, -1)},${first}]` });
          assert.equal(reconcile_backpack_offline(db, attempt, first_poll.reader).kind, "observed");
          before_fill = db.prepare("SELECT * FROM fills").get();
          const incomplete = before_link || (scenario.field === "price" && first === row(null))
            || (scenario.field === "quantity" && first === row("0.005"));
          assert.deepEqual(list_pending_backpack_attempts(db, "demo-empty"), incomplete ? [attempt] : []);
        }
        db.close();
        const resumed = connect();
        const poll = reader_for_tests(delivery === "one batch" ? { orders, fills: `[${rest.slice(1, -1)},${first},${second}]` }
          : { orders: before_link ? [child] : [], fills: `[${second}]` });
        const result = reconcile_backpack_offline(resumed, attempt, poll.reader);
        assert.equal(result.kind, "observed");
        assert.equal(result.protection?.stop_loss?.state, "filled");
        assert.equal(result.protection?.requires_monitoring, scenario.pending);
        assert.deepEqual(list_pending_backpack_attempts(resumed, "demo-empty"), scenario.pending ? [attempt] : []);
        const persisted = () => resumed.prepare(`SELECT o.*,r.content_json FROM orders o
          JOIN context_records r ON r.id=o.last_observation_id WHERE o.attempt_id=?`).get(attempt);
        const before = persisted();
        assert.deepEqual([before?.status, before?.filled_quantity], ["filled", "0.01"]);
        const values = resumed.prepare(`SELECT json_extract(e.value, ?) value FROM json_each(?, '$.evidence') e
          WHERE e.value->>'$.trade_id'=? ORDER BY value`)
          .all(path, z.string().parse(before?.content_json), child_trade);
        assert.deepEqual(values.map(value => value.value), [...new Set([scenario.original, scenario.alternate])].sort((a, b) =>
          (a ?? "").localeCompare(b ?? "")));
        const fills = () => resumed.prepare("SELECT * FROM fills").all();
        const before_fills = fills();
        assert.deepEqual(before_fills.map(row => [row.order_id, row.exchange_fill_id, row.quantity]), [[before?.id, trade_id, "0.01"]]);
        if (before_fill) assert.deepEqual(before_fills, [before_fill]);
        reconcile_backpack_offline(resumed, attempt, poll.reader);
        assert.deepEqual(persisted(), before);
        assert.deepEqual(fills(), before_fills);
        assert.deepEqual(list_pending_backpack_attempts(resumed, "demo-empty"), scenario.pending ? [attempt] : []);
        assert.equal(submit_backpack_offline(resumed, item, writer).kind, "blocked");
        assert.equal(sent.length, 1);
      });
    }
  }
});

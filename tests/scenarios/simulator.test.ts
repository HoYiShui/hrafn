import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { request } from "node:http";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { create_simulator_reader, create_simulator_sender,
  SimulatorHttpError as AdapterHttpError,
} from "../../src/adapters/exchanges/simulator/client.js";
import { simulator_account, submission, type SimulatorAccount } from "../../src/adapters/exchanges/simulator/protocol.js";
import { quantity_units } from "./simulator/protocol.js";
import { create_reader_for_tests, create_sender_for_tests, create_simulator_for_tests, SimulatorHttpError,
  type Access, type SimOrderRef, type Submission,
} from "./simulator/fixture.js";

const first = { account_id: "sim-alpha", client_order_id: "synthetic-shared" } satisfies SimOrderRef;
const second = { ...first, account_id: "sim-beta" } satisfies SimOrderRef;
const normal = { ...first, quantity: "10.000", fault: "normal" } satisfies Submission;

async function start_fixture(t: TestContext) {
  const fixture = await create_simulator_for_tests();
  t.after(() => fixture.dispose());
  const access = await fixture.start();
  return { fixture, access, sender: create_sender_for_tests(access.send_access), reader: create_reader_for_tests(access.read_access) };
}

function request_status(access: Access<"send" | "read">, method: "GET" | "POST", path: string, body?: string) {
  return new Promise<number | undefined>((resolve, reject) => {
    const req = request({
      hostname: "127.0.0.1", port: access.port, path, method, agent: false,
      headers: { authorization: `Bearer ${access.token}` }, signal: AbortSignal.timeout(5_000),
    }, res => {
      res.on("error", reject);
      res.resume();
      res.once("end", () => resolve(res.statusCode));
    });
    req.on("error", reject);
    req.end(body);
  });
}

async function wait_until(predicate: () => Promise<boolean>) {
  const end = performance.now() + 5_000;
  while (performance.now() < end) {
    if (await predicate()) return;
    await delay(10);
  }
  assert.fail("Simulator did not record the expected fact");
}

test("record valid requests before deduplication and scope order identity to the account", async t => {
  const { fixture, sender, reader } = await start_fixture(t);
  const [one, duplicate, two] = await Promise.all([
    sender.submit_order(normal),
    sender.submit_order(normal),
    sender.submit_order({ ...normal, ...second }),
  ]);
  assert.equal(one.kind, "accepted");
  assert.equal(duplicate.kind, "accepted");
  assert.equal(two.kind, "accepted");
  assert.equal(one.order_id, duplicate.order_id);
  assert.notEqual(one.duplicate, duplicate.duplicate);
  assert.notEqual(one.order_id, two.order_id);
  assert.equal(two.duplicate, false);
  await assert.rejects(sender.submit_order({ ...normal, quantity: "11.000" }),
    error => error instanceof SimulatorHttpError && error.status === 409);

  const frozen = await fixture.inspect();
  assert.equal(frozen.receipts.length, 4);
  assert.equal(frozen.receipts.filter(row => row.request.account_id === first.account_id).length, 3);
  assert.equal(frozen.receipts.at(-1)?.request.quantity, "11.000");
  assert.equal(frozen.submissions.length, 2);
  assert.equal(frozen.orders.length, 2);
  assert.equal(frozen.fills.length, 0);
  const one_open = await reader.get_open_order(first);
  const two_open = await reader.get_open_order(second);
  assert.equal(one_open?.order_id, one.order_id);
  assert.equal(two_open?.order_id, two.order_id);
  assert.equal(one_open?.quantity, "10.000");
  assert.equal(one_open?.remaining_quantity, "10.000");
  assert.equal((await reader.get_history(first)).kind, "found");
  assert.equal((await reader.get_history({ ...first, account_id: "sim-other" })).kind, "unknown");
  assert.deepEqual(await fixture.inspect(), frozen);
});

test("enforce distinct HTTP capabilities and reject invalid inputs before recording receipts", async t => {
  const { access, fixture, reader, sender } = await start_fixture(t);
  const query = new URLSearchParams(first);
  assert.equal(await request_status(access.read_access, "POST", "/submit", JSON.stringify(normal)), 403);
  for (const path of ["/history", "/open", "/events"]) {
    assert.equal(await request_status(access.send_access, "GET", `${path}?${query}`), 403);
  }
  assert.equal("submit_order" in reader, false);
  assert.equal("get_history" in sender, false);
  assert.equal(await request_status(access.send_access, "POST", "/release", JSON.stringify(first)), 404);
  assert.equal(await request_status(access.read_access, "GET", "/inspect"), 404);
  for (const path of ["/fill_next", "/cancel_remaining"]) {
    for (const capability of [access.send_access, access.read_access]) {
      assert.equal(await request_status(capability, "POST", path, JSON.stringify(first)), 404);
    }
  }

  for (const body of ["{", JSON.stringify({ ...normal, account_id: "actual" }),
    JSON.stringify({ ...normal, client_order_id: "external-id" }),
    JSON.stringify({ ...normal, quantity: 10 }), JSON.stringify({ ...normal, quantity: "0.000" }),
    JSON.stringify({ ...normal, quantity: "1e-20" }), JSON.stringify({ ...normal, quantity: `0.${"1".repeat(81)}` }),
    JSON.stringify({ ...normal, upstream: "http://127.0.0.1" }), JSON.stringify({ ...normal, fault: "unknown" }),
    JSON.stringify({ ...normal, fault: "partial_fill", fill_quantities: ["x", "1"] }),
    JSON.stringify({ ...normal, fault: "partial_fill", fill_quantities: ["4", "6"] }),
    JSON.stringify({ ...normal, fault: "fail_protection", fill_quantities: ["4", "7"] }),
    JSON.stringify({ ...normal, fault: "partial_fill", fill_quantities: ["0", "1"] }),
    JSON.stringify({ ...normal, fault: "partial_fill" }), " ".repeat(2_049)]) {
    assert.equal(await request_status(access.send_access, "POST", "/submit", body), 400, body.slice(0, 200));
  }
  assert.equal(await request_status(access.read_access, "GET", `/history?${query}&account_id=sim-beta`), 400);
  await assert.rejects(fixture.release(first), /No simulator submission/);
  assert.deepEqual(await fixture.inspect(), { receipts: [], submissions: [], orders: [], fills: [] });
  assert.equal((await sender.submit_order(normal)).kind, "accepted");
  assert.equal((await reader.get_history(first)).kind, "found");
});

test("isolate ledger data and access across simultaneous fixtures", async t => {
  const [left, right] = await Promise.all([start_fixture(t), start_fixture(t)]);
  assert.notEqual(left.access.send_access.port, right.access.send_access.port);
  assert.equal((await left.sender.submit_order(normal)).kind, "accepted");
  assert.equal((await left.reader.get_history(first)).kind, "found");
  assert.equal((await right.reader.get_history(first)).kind, "unknown");
  assert.equal(await request_status({ ...left.access.send_access, port: right.access.send_access.port }, "POST",
    "/submit", JSON.stringify(normal)), 403);
  assert.equal((await right.fixture.inspect()).receipts.length, 0);
  await left.fixture.dispose();
  await assert.rejects(left.fixture.start(), /Simulator is disposed/);
  assert.equal((await right.sender.submit_order(normal)).kind, "accepted");
});

test("commit acceptance before dropping the response", async t => {
  const { fixture, reader, sender } = await start_fixture(t);
  const dropped = { ...normal, fault: "drop_reply" } satisfies Submission;
  await assert.rejects(sender.submit_order(dropped), { code: "ECONNRESET" });
  const committed = await fixture.inspect();
  assert.deepEqual(committed.receipts.map(row => row.reply_dropped), [true]);
  assert.equal(committed.orders.length, 1);
  const history = await reader.get_history(first);
  assert.equal(history.kind, "found");
  assert.deepEqual(await sender.submit_order(dropped), { kind: "accepted", order_id: history.order.order_id, duplicate: true });
  const replayed = await fixture.inspect();
  assert.equal(replayed.receipts.length, 2);
  assert.deepEqual(replayed.orders, committed.orders);
});

test("accept an already received request after the client closes and the simulator restarts", async t => {
  const { fixture, reader, sender } = await start_fixture(t);
  const controller = new AbortController();
  const lost = assert.rejects(sender.submit_order({ ...normal, fault: "defer_acceptance" }, controller.signal), { code: "ABORT_ERR" });
  await Promise.all([lost, (async () => {
    try {
      await wait_until(async () => (await fixture.inspect()).receipts.length === 1);
      assert.equal((await reader.get_history(first)).kind, "unknown");
      assert.equal(await reader.get_open_order(first), null);
      assert.deepEqual(await sender.submit_order({ ...normal, fault: "defer_acceptance" }), { kind: "pending" });
    } finally {
      controller.abort();
    }
  })()]);
  await wait_until(async () => typeof (await fixture.inspect()).receipts[0]?.peer_closed_at_ms === "number");
  const received = await fixture.inspect();
  assert.equal(received.receipts.length, 2);
  assert.equal(received.submissions.length, 1);
  assert.equal(received.orders.length, 0);
  await fixture.stop("SIGKILL");
  const { read_access, send_access } = await fixture.start();
  assert.deepEqual(await fixture.inspect(), received);
  const restarted_reader = create_reader_for_tests(read_access);
  assert.equal((await restarted_reader.get_history(first)).kind, "unknown");
  await fixture.release(first);
  const accepted = await restarted_reader.get_history(first);
  assert.equal(accepted.kind, "found");
  assert.equal(accepted.order.quantity, normal.quantity);
  const final = await fixture.inspect();
  assert.deepEqual(final.receipts, received.receipts);
  assert.equal(final.orders.length, 1);

  await Promise.all([
    create_sender_for_tests(send_access).submit_order({ ...normal, ...second, fault: "defer_acceptance" }).then(result => {
      assert.equal(result.kind, "accepted");
      assert.equal(result.duplicate, false);
    }),
    (async () => {
      await wait_until(async () => (await fixture.inspect()).receipts.length === 3);
      assert.equal((await restarted_reader.get_history(second)).kind, "unknown");
      await fixture.release(second);
    })(),
  ]);
  assert.equal((await restarted_reader.get_history(second)).kind, "found");
});

test("retain exact quantities and replay duplicate and out-of-order observations", async t => {
  const { fixture, sender, reader } = await start_fixture(t);
  const fill_quantities: [string, string] = ["9007199254740992.00000000000000000001", "0.000000000000000000020"];
  const quantity = "9007199254740993.0000000000000000000700";
  await sender.submit_order({ ...first, quantity, fill_quantities, fault: "fail_protection" });
  await sender.submit_order({ ...second, quantity, fill_quantities, fault: "partial_fill" });
  const history = await reader.get_history(first);
  assert.equal(history.kind, "found");
  assert.equal(history.order.status, "partially_filled");
  assert.equal(history.order.protection, "failed");
  assert.equal(history.order.quantity, quantity);
  assert.equal(history.order.cumulative_filled, "9007199254740992.00000000000000000003");
  assert.equal(history.order.remaining_quantity, "1.00000000000000000004");
  assert.deepEqual(await reader.get_open_order(first), history.order);
  assert.equal((await reader.get_open_order(second))?.protection, "not_requested");
  assert.deepEqual(history.fills.map(fill => fill.quantity), fill_quantities);
  const [fill_one, fill_two] = history.fills;
  assert.ok(fill_one && fill_two);
  assert.notEqual(fill_one.fill_id, fill_two.fill_id);
  assert.deepEqual(history.fills.map(fill => fill.price), ["100.00", "101.00"]);
  for (const fill of history.fills) {
    assert.ok(Number.isInteger(fill.executed_at_ms) && fill.executed_at_ms >= 0);
    assert.equal(fill.executed_at_ms, history.order.accepted_at_ms);
  }

  const replay = await reader.list_events(first);
  assert.deepEqual(replay.flatMap(event => event.kind === "order_snapshot" ? [event.revision] : []), [2, 2, 1]);
  assert.deepEqual(replay.flatMap(event => event.kind === "fill" ? [event.fill] : []),
    [fill_two, fill_one, fill_two, fill_one]);
  const [latest, , repeated, old] = replay;
  assert.equal(latest?.kind, "order_snapshot");
  assert.deepEqual(latest.order, history.order);
  assert.deepEqual(latest, repeated);
  assert.equal(old?.kind, "order_snapshot");
  assert.equal(old.order.cumulative_filled, "0");
  assert.notEqual(old.event_id, latest.event_id);
  const facts = await fixture.inspect();
  assert.deepEqual(facts.fills.filter(fill => fill.order_id === history.order.order_id),
    history.fills.map(fill => ({ ...fill, order_id: history.order.order_id })));
  await fixture.stop("SIGKILL");
  const restarted_reader = create_reader_for_tests((await fixture.start()).read_access);
  const restarted_history = await restarted_reader.get_history(first);
  assert.equal(restarted_history.kind, "found");
  assert.deepEqual(restarted_history.fills, history.fills);
  assert.deepEqual(await restarted_reader.list_events(first), replay);
  assert.deepEqual(await fixture.inspect(), facts);
});

test("apply and replay a controlled fill and cancellation exactly once across a restart", async t => {
  const { fixture, sender, reader } = await start_fixture(t);
  const next = { sequence: 3, quantity: "1.00000000000000000001" };
  await assert.rejects(fixture.fill_next(first, next), /missing/);
  await assert.rejects(fixture.cancel_remaining(first), /missing/);
  await sender.submit_order({ ...normal, fault: "fail_protection", fill_quantities: ["2", "3"] });
  const initial = await reader.get_history(first);
  assert.equal(initial.kind, "found");
  const initial_events = await reader.list_events(first);
  await assert.rejects(fixture.fill_next(first, { ...next, sequence: 2 }), /unexpected_sequence/);
  await assert.rejects(fixture.fill_next(first, { ...next, sequence: 4 }), /unexpected_sequence/);
  await assert.rejects(fixture.fill_next(first, { ...next, quantity: "5.00000000000000000001" }), /excess_quantity/);
  await assert.rejects(fixture.fill_next(first, { ...next, quantity: "0" }));
  assert.deepEqual(await reader.list_events(first), initial_events);

  const [fill, duplicate] = await Promise.all([fixture.fill_next(first, next), fixture.fill_next(first, next)]);
  assert.deepEqual(duplicate, fill);
  assert.equal(fill.price, "102.00");
  assert.equal(fill.quantity, next.quantity);
  assert.ok(Number.isInteger(fill.executed_at_ms) && fill.executed_at_ms >= initial.order.accepted_at_ms);
  const partial = await reader.get_history(first);
  assert.equal(partial.kind, "found");
  assert.deepEqual(partial.fills, [...initial.fills, fill]);
  assert.equal(partial.order.status, "partially_filled");
  assert.equal(partial.order.cumulative_filled, "6.00000000000000000001");
  assert.equal(partial.order.remaining_quantity, "3.99999999999999999999");
  assert.deepEqual(await reader.get_open_order(first), partial.order);

  const [cancelled, duplicate_cancel] = await Promise.all([fixture.cancel_remaining(first), fixture.cancel_remaining(first)]);
  assert.deepEqual(duplicate_cancel, cancelled);
  assert.deepEqual(cancelled, { ...partial.order, status: "cancelled", remaining_quantity: "0" });
  assert.equal(await reader.get_open_order(first), null);
  const replay = await reader.list_events(first);
  assert.deepEqual(replay.slice(0, initial_events.length), initial_events);
  const ref = { ...first, order_id: initial.order.order_id };
  assert.deepEqual(replay.slice(initial_events.length), [
    { ...ref, kind: "fill", event_id: fill.fill_id, fill },
    { ...ref, kind: "order_snapshot", event_id: `${ref.order_id}-snapshot-3`, revision: 3, order: partial.order },
    { ...ref, kind: "order_snapshot", event_id: `${ref.order_id}-snapshot-4`, revision: 4, order: cancelled },
  ]);
  const snapshot = await fixture.inspect();
  assert.deepEqual(snapshot.orders, [{ ...cancelled, visible_at_ms: initial.visible_at_ms }]);
  assert.deepEqual(snapshot.fills, partial.fills.map(item => ({ ...item, order_id: ref.order_id })));
  assert.equal(snapshot.receipts.length, 1);

  await fixture.stop("SIGKILL");
  const restarted_reader = create_reader_for_tests((await fixture.start()).read_access);
  assert.deepEqual(await fixture.fill_next(first, next), fill);
  assert.deepEqual(await fixture.cancel_remaining(first), cancelled);
  await assert.rejects(fixture.fill_next(first, { ...next, quantity: "1.00" }), /quantity_conflict/);
  await assert.rejects(fixture.fill_next(first, { ...next, sequence: 4 }), /closed/);
  const restarted = await restarted_reader.get_history(first);
  assert.equal(restarted.kind, "found");
  assert.deepEqual(restarted.order, cancelled);
  assert.deepEqual(restarted.fills, partial.fills);
  assert.equal(await restarted_reader.get_open_order(first), null);
  assert.deepEqual(await restarted_reader.list_events(first), replay);
  assert.deepEqual(await fixture.inspect(), snapshot);
});

test("fill the exact remaining quantity after restart and refuse cancellation of a filled order", async t => {
  const { fixture, sender, reader } = await start_fixture(t);
  await sender.submit_order(normal);
  const [opening] = await reader.list_events(first);
  const first_fill = await fixture.fill_next(first, { sequence: 1, quantity: "0.001" });
  await fixture.stop("SIGKILL");
  const restarted_reader = create_reader_for_tests((await fixture.start()).read_access);
  const last_fill = await fixture.fill_next(first, { sequence: 2, quantity: "9.999" });
  await assert.rejects(fixture.cancel_remaining(first), /closed/);
  const history = await restarted_reader.get_history(first);
  assert.equal(history.kind, "found");
  assert.deepEqual(history.fills, [first_fill, last_fill]);
  assert.equal(history.order.status, "filled");
  assert.equal(history.order.cumulative_filled, "10");
  assert.equal(history.order.remaining_quantity, "0");
  assert.equal(await restarted_reader.get_open_order(first), null);
  const replay = await restarted_reader.list_events(first);
  assert.deepEqual(replay[0], opening);
  assert.deepEqual(replay.flatMap(event => event.kind === "order_snapshot" ? [event.revision] : []), [1, 2, 3]);
  assert.deepEqual(replay.flatMap(event => event.kind === "fill" ? [event.fill] : []), [first_fill, last_fill]);
});

test("recover 50 hidden fills after a process kill using read access alone", async t => {
  const started_at = performance.now();
  const { fixture, access, sender } = await start_fixture(t);
  const refs = Array.from({ length: 50 }, (_, index) => ({
    account_id: index % 2 === 0 ? first.account_id : second.account_id,
    client_order_id: `synthetic-${Math.floor(index / 2)}`,
  }));
  await Promise.all(refs.map(ref => assert.rejects(sender.submit_order({
    ...ref, quantity: "0.00000000000000000000001", fault: "hide_filled_history",
  }), { code: "ECONNRESET" })));
  const hidden = await fixture.inspect();
  assert.equal(hidden.receipts.length, 50);
  assert.equal(hidden.submissions.length, 50);
  assert.equal(hidden.orders.length, 50);
  assert.equal(hidden.fills.length, 50);
  assert.ok(hidden.receipts.every(row => row.reply_dropped));
  assert.ok(hidden.orders.every(row => row.visible_at_ms === null));
  await fixture.stop("SIGKILL");
  const restarted = await fixture.start();
  const reader = create_reader_for_tests(restarted.read_access);
  assert.equal(await request_status({ ...access.read_access, port: restarted.read_access.port }, "GET",
    `/history?${new URLSearchParams(refs[0])}`), 403);
  assert.deepEqual(await fixture.inspect(), hidden);
  await Promise.all(refs.map(async ref => {
    assert.equal((await reader.get_history(ref)).kind, "unknown");
    assert.deepEqual(await reader.list_events(ref), []);
  }));
  await Promise.all(refs.map(ref => fixture.release(ref)));
  const visible = await fixture.inspect();
  for (const row of visible.orders) assert.equal(typeof row.visible_at_ms, "number");
  assert.deepEqual(visible.orders.map(row => ({ ...row, visible_at_ms: null })), hidden.orders);
  const by_ref = new Map(hidden.orders.map(row => [`${row.account_id}/${row.client_order_id}`, row]));
  const fills_by_order = new Map(hidden.fills.map(({ order_id, ...fill }) => [order_id, fill]));
  await Promise.all(refs.map(async ref => {
    const history = await reader.get_history(ref);
    assert.equal(history.kind, "found");
    const expected = by_ref.get(`${ref.account_id}/${ref.client_order_id}`);
    assert.ok(expected);
    assert.equal(history.order.order_id, expected.order_id);
    assert.equal(history.order.status, "filled");
    assert.equal(history.order.cumulative_filled, "0.00000000000000000000001");
    const fill = fills_by_order.get(expected.order_id);
    assert.equal(fill?.quantity, "0.00000000000000000000001");
    assert.equal(fill.price, "100.00");
    assert.equal(fill.executed_at_ms, expected.accepted_at_ms);
    assert.deepEqual(history.fills, [fill]);
    assert.equal(await reader.get_open_order(ref), null);
    await fixture.release(ref);
  }));
  assert.deepEqual(visible.receipts, hidden.receipts);
  assert.deepEqual(visible.submissions, hidden.submissions);
  assert.deepEqual(visible.fills, hidden.fills);
  assert.deepEqual(await fixture.inspect(), visible);
  t.diagnostic(`50-intent fixture round: ${Math.round(performance.now() - started_at)} ms`);
});

const empty_account = "sim-demo-empty";
const open_account = "sim-demo-open";

function create_trade_order(account_id: string, quantity: string, trade: NonNullable<Submission["trade"]>) {
  const ref = randomUUID();
  const order_ref = { account_id, client_order_id: `synthetic-${ref}` };
  const order = { ...order_ref, quantity, trade, fault: "normal" } satisfies Submission;
  return { ref, order, order_ref };
}

function assert_account(
  { observed_at_ms, ...account }: SimulatorAccount, account_id: string, available: string,
  positions: SimulatorAccount["positions"], reducible: SimulatorAccount["positions"], accounted_attempt_refs: string[],
  open_orders: NonNullable<SimulatorAccount["open_orders"]> = [],
) {
  assert.ok(Number.isSafeInteger(observed_at_ms) && observed_at_ms > 0);
  const { order_impacts } = account.execution;
  assert.ok(order_impacts);
  assert.equal(new Set(order_impacts.map(order => order.client_order_id)).size, order_impacts.length);
  const accounted = order_impacts.filter(order => quantity_units(order.cumulative_filled) + quantity_units(order.remaining_quantity) > 0n);
  assert.deepEqual(accounted.map(order => order.client_order_id), accounted_attempt_refs.map(ref => `synthetic-${ref}`));
  let balance = quantity_units("50000");
  for (const impact of order_impacts) {
    assert.ok(impact.accepted_at_ms <= observed_at_ms);
    const increase = impact.trade.position_effect === "increase";
    const rate = { BTC: 50_000n, ETH: 2500n, SOL: 100n }[impact.trade.market];
    const base = quantity_units(impact.cumulative_filled) + (increase ? quantity_units(impact.remaining_quantity) : 0n);
    assert.equal(quantity_units(impact.collateral), base * rate);
    balance += increase ? -base * rate : base * rate;
  }
  assert.equal(balance, quantity_units(available));
  assert.deepEqual(account, { account_id, positions, open_orders, margin: { kind: "known", value: { asset: "USDC", available } },
    execution: { frozen: false, combination: "independent", reducible, accounted_attempt_refs, order_impacts } });
}

function is_account_capacity_error(error: unknown) {
  return error instanceof AdapterHttpError && error.status === 422;
}

const btc_long = { market: "BTC", side: "long", quantity: "1" } as const;
const btc_buy = { market: "BTC", side: "buy", position_effect: "increase" } as const;
const btc_reduce = { market: "BTC", side: "sell", position_effect: "reduce" } as const;

test("read only the two demo accounts through the production sender", async t => {
  const { fixture, access } = await start_fixture(t);
  const sender = create_simulator_sender(access.send_access);
  const reader = create_simulator_reader(access.read_access);
  const endpoint = `/account?account_id=${empty_account}`;
  assert.equal("get_account" in reader, false);
  assert.equal("submit_order" in reader, false);
  assert.equal(await request_status(access.read_access, "GET", endpoint), 403);
  assert.equal(await request_status(access.send_access, "POST", endpoint), 404);
  for (const path of ["/account", "/account?account_id=sim-alpha", `${endpoint}&account_id=${open_account}`,
    `${endpoint}&client_order_id=synthetic-shared`]) {
    assert.equal(await request_status(access.send_access, "GET", path), 400);
  }
  await assert.rejects(sender.get_account("sim-alpha"), { name: "ZodError" });
  await assert.rejects(sender.get_account(empty_account, AbortSignal.abort()), { code: "ABORT_ERR" });

  const empty = await sender.get_account(empty_account);
  assert_account(empty, empty_account, "50000", [], [], []);
  assert_account(await sender.get_account(open_account), open_account, "50000", [btc_long], [btc_long], []);
  const { open_orders: _, ...legacy } = empty;
  assert.deepEqual(simulator_account.parse(legacy), legacy);
  assert.equal(simulator_account.safeParse({ ...empty, orders: [] }).success, false);
  assert.equal(simulator_account.safeParse({ ...empty, execution: { ...empty.execution, fill_ids: [] } }).success, false);
  assert.equal(simulator_account.safeParse({ ...empty, positions: [{ ...btc_long, quantity: 1 }] }).success, false);

  const { order } = create_trade_order(empty_account, "1", btc_buy);
  for (const trade of [{ ...btc_buy, market: "DOGE" }, { ...btc_buy, side: "long" },
    { ...btc_buy, position_effect: "close" }, { ...btc_buy, price: "1" }, null]) {
    const invalid = { ...order, trade };
    assert.equal(submission.safeParse(invalid).success, false);
    assert.equal(await request_status(access.send_access, "POST", "/submit", JSON.stringify(invalid)), 400);
  }
  assert.deepEqual(await fixture.inspect(), { receipts: [], submissions: [], orders: [], fills: [] });
  assert.equal((await sender.submit_order({ ...normal, account_id: open_account })).kind, "accepted");
  assert_account(await sender.get_account(open_account), open_account, "50000", [btc_long], [btc_long], []);
});

test("hold margin once for increases and release only the cancelled remainder", async t => {
  const { fixture, access } = await start_fixture(t);
  const sender = create_simulator_sender(access.send_access);
  const trade = create_trade_order(empty_account, "4", { market: "ETH", side: "sell", position_effect: "increase" });
  const partial = { ...trade.order, fault: "partial_fill", fill_quantities: ["0.5", "0.25"] } satisfies Submission;
  const result = await sender.submit_order(partial);
  assert.equal(result.kind, "accepted");
  assert.deepEqual(await sender.submit_order(partial), { ...result, duplicate: true });
  const eth_short = { market: "ETH", side: "short", quantity: "0.75" } as const;
  const remainder = { exchange_order_id: String(result.order_id), market: "ETH", side: "sell", remaining_quantity: "3.25" } as const;
  assert_account(await sender.get_account(empty_account), empty_account, "40000", [eth_short], [eth_short], [trade.ref], [remainder]);

  await fixture.fill_next(trade.order_ref, { sequence: 3, quantity: "0.1250000000000000000001" });
  const filled = { ...eth_short, quantity: "0.8750000000000000000001" };
  assert_account(await sender.get_account(empty_account), empty_account, "40000", [filled], [filled], [trade.ref],
    [{ ...remainder, remaining_quantity: "3.1249999999999999999999" }]);
  await fixture.cancel_remaining(trade.order_ref);
  const available = "47812.49999999999999999975";
  assert_account(await sender.get_account(empty_account), empty_account, available, [filled], [filled], [trade.ref]);
  await assert.rejects(sender.submit_order(create_trade_order(empty_account, "0.96", btc_buy).order), is_account_capacity_error);

  const other = create_trade_order(empty_account, "1", { market: "SOL", side: "buy", position_effect: "increase" });
  const other_result = await sender.submit_order(other.order);
  assert.equal(other_result.kind, "accepted");
  assert_account(await sender.get_account(empty_account), empty_account, "47712.49999999999999999975",
    [filled], [filled], [trade.ref, other.ref],
    [{ exchange_order_id: String(other_result.order_id), market: "SOL", side: "buy", remaining_quantity: "1" }]);
  await fixture.cancel_remaining(other.order_ref);
  assert_account(await sender.get_account(empty_account), empty_account, available, [filled], [filled], [trade.ref]);
  assert_account(await sender.get_account(open_account), open_account, "50000", [btc_long], [btc_long], []);
});

test("accept only one of two concurrent orders competing for the same margin", async t => {
  const { fixture, access } = await start_fixture(t);
  const sender = create_simulator_sender(access.send_access);
  const orders = [create_trade_order(empty_account, "1", btc_buy), create_trade_order(empty_account, "1", btc_buy)];
  const results = await Promise.allSettled(orders.map(({ order }) => sender.submit_order(order)));
  const [first_result, second_result] = results;
  assert.ok(first_result && second_result);
  assert.notEqual(first_result.status, second_result.status);
  const accepted = results.find(result => result.status === "fulfilled");
  const rejected = results.find(result => result.status === "rejected");
  assert.ok(accepted?.value.kind === "accepted");
  assert.ok(is_account_capacity_error(rejected?.reason));
  const { receipts, orders: recorded } = await fixture.inspect();
  assert.equal(receipts.length, 2);
  assert.equal(recorded.length, 1);
  const refs = orders.filter(({ order }) => order.client_order_id === recorded[0]?.client_order_id).map(({ ref }) => ref);
  assert.equal(refs.length, 1);
  assert_account(await sender.get_account(empty_account), empty_account, "0", [], [], refs,
    [{ exchange_order_id: String(accepted.value.order_id), market: "BTC", side: "buy", remaining_quantity: "1" }]);
});

test("freeze only the open reduction and release its unfilled quantity on cancellation", async t => {
  const { fixture, access } = await start_fixture(t);
  const sender = create_simulator_sender(access.send_access);
  const trade = create_trade_order(open_account, "0.8", btc_reduce);
  const result = await sender.submit_order({ ...trade.order, fault: "partial_fill", fill_quantities: ["0.1", "0.2"] });
  assert.equal(result.kind, "accepted");
  const held = { ...btc_long, quantity: "0.2" };
  const remainder = { exchange_order_id: String(result.order_id), market: "BTC", side: "sell", remaining_quantity: "0.5" } as const;
  assert_account(await sender.get_account(open_account), open_account, "65000", [{ ...btc_long, quantity: "0.7" }],
    [held], [trade.ref], [remainder]);
  const excess = create_trade_order(open_account, "0.3", btc_reduce);
  await assert.rejects(sender.submit_order(excess.order), is_account_capacity_error);

  await fixture.fill_next(trade.order_ref, { sequence: 3, quantity: "0.125" });
  const residual = { ...btc_long, quantity: "0.575" };
  assert_account(await sender.get_account(open_account), open_account, "71250", [residual], [held], [trade.ref],
    [{ ...remainder, remaining_quantity: "0.375" }]);
  await fixture.cancel_remaining(trade.order_ref);
  assert_account(await sender.get_account(open_account), open_account, "71250", [residual], [residual], [trade.ref]);
  await assert.rejects(sender.submit_order(excess.order), is_account_capacity_error);
  assert.equal((await sender.submit_order(create_trade_order(open_account, "0.575", btc_reduce).order)).kind, "accepted");
  const current = await sender.get_account(open_account);
  assert.deepEqual(current.positions, [residual]);
  assert.deepEqual(current.execution.reducible, []);
});

test("account for hidden fills and delay accounting until acceptance, including after restart", async t => {
  const { fixture, access } = await start_fixture(t);
  const sender = create_simulator_sender(access.send_access);
  const deferred = create_trade_order(empty_account, "0.3", btc_buy);
  const controller = new AbortController();
  const lost = assert.rejects(sender.submit_order({ ...deferred.order, fault: "defer_acceptance" }, controller.signal),
    { code: "ABORT_ERR" });
  try {
    await wait_until(async () => (await fixture.inspect()).receipts.length === 1);
    assert_account(await sender.get_account(empty_account), empty_account, "50000", [], [], []);
  } finally {
    controller.abort();
    await lost;
  }

  const hidden = create_trade_order(empty_account, "0.8", btc_buy);
  await assert.rejects(sender.submit_order({ ...hidden.order, fault: "hide_filled_history" }), { code: "ECONNRESET" });
  const position = { ...btc_long, quantity: "0.8" };
  assert_account(await sender.get_account(empty_account), empty_account, "10000", [position], [position], [hidden.ref]);
  await fixture.stop("SIGKILL");
  const restarted = await fixture.start();
  const reader = create_simulator_reader(restarted.read_access);
  const restarted_sender = create_simulator_sender(restarted.send_access);
  assert.equal((await reader.get_history(hidden.order_ref)).kind, "unknown");
  assert_account(await restarted_sender.get_account(empty_account), empty_account, "10000", [position], [position], [hidden.ref]);
  await assert.rejects(fixture.release(deferred.order_ref), /insufficient_account_capacity/);
  assert.equal((await reader.get_history(deferred.order_ref)).kind, "unknown");
  await fixture.release(hidden.order_ref);
  assert.equal((await reader.get_history(hidden.order_ref)).kind, "found");
  assert_account(await restarted_sender.get_account(empty_account), empty_account, "10000", [position], [position], [hidden.ref]);

  const reduction = create_trade_order(empty_account, "0.2", btc_reduce);
  await assert.rejects(restarted_sender.submit_order({ ...reduction.order, fault: "hide_filled_history" }), { code: "ECONNRESET" });
  await fixture.release(deferred.order_ref);
  const deferred_history = await reader.get_history(deferred.order_ref);
  assert.equal(deferred_history.kind, "found");
  const residual = { ...btc_long, quantity: "0.6" };
  assert_account(await restarted_sender.get_account(empty_account), empty_account, "5000",
    [residual], [residual], [hidden.ref, reduction.ref, deferred.ref],
    [{ exchange_order_id: String(deferred_history.order.order_id), market: "BTC", side: "buy", remaining_quantity: "0.3" }]);
  assert.equal((await fixture.inspect()).receipts.length, 3);
});

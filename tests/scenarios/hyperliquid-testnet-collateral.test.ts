import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { z } from "zod";
import { account_scope } from "../../src/adapters/exchanges/hyperliquid/scope.js";
import { get_testnet_increase_capacity, read_testnet_fills, read_testnet_order, read_testnet_snapshot, testnet_origin } from "../../src/adapters/exchanges/hyperliquid/testnet-info.js";

const user = `0x${"a".repeat(40)}`;
const signer = `0x${"b".repeat(40)}`;
const scope = account_scope.parse({ account_id: randomUUID(), external_account_id: user, exchange: "hyperliquid", network: "testnet" });
const now = 1_800_000_000_000;
const spot_for_tests = () => ({ balances: [{ coin: "USDC", token: 0, total: "100", hold: "10" }],
  tokenToAvailableAfterMaintenance: [[0, "80"]] });
const active_for_tests = () => ({ user, coin: "BTC", leverage: { type: "cross", value: 1 },
  availableToTrade: ["70", "60"], maxTradeSzs: ["1.4", "1.2"], markPx: "50" });

function create_reader_for_tests(t: TestContext, overrides: Record<string, unknown> = {}) {
  t.mock.method(Date, "now", () => now);
  const queries: Record<string, unknown>[] = [];
  const bodies: Record<string, unknown> = {
    userAbstraction: "unifiedAccount",
    metaAndAssetCtxs: [{ collateralToken: 0, universe: [{ name: "BTC", szDecimals: 4 }] }, [{ markPx: "50" }]],
    clearinghouseState: { time: now, withdrawable: "0", assetPositions: [] },
    l2Book: { time: now, coin: "BTC", levels: [[{ px: "50", sz: "1" }], [{ px: "51", sz: "1" }]] },
    openOrders: [], extraAgents: [{ address: signer, validUntil: now + 60_000 }], userFillsByTime: [],
    spotClearinghouseState: spot_for_tests(), activeAssetData: active_for_tests(), ...overrides,
  };
  let origin = testnet_origin;
  let fail: ((type: string, init: RequestInit) => void | Promise<void>) | undefined;
  t.mock.method(globalThis, "fetch", async (input: string, init: RequestInit) => {
    assert.equal(input, `${testnet_origin}/info`);
    assert.equal(init.redirect, "error");
    const query = z.record(z.string(), z.unknown()).parse(JSON.parse(String(init.body)));
    const type = z.string().parse(query.type);
    queries.push(query);
    if (!["metaAndAssetCtxs", "l2Book"].includes(type)) assert.equal(query.user, user);
    if (type === "activeAssetData") assert.equal(query.coin, "BTC");
    if (["metaAndAssetCtxs", "clearinghouseState", "openOrders"].includes(type)) assert.equal(query.dex, "");
    await fail?.(type, init);
    const response = new Response(JSON.stringify(bodies[type] ?? null), { status: 200 });
    Object.defineProperty(response, "url", { value: `${origin}/info` });
    return response;
  });
  return { bodies, queries, read: () => read_testnet_snapshot(scope, "BTC", signer, new AbortController().signal),
    set_origin(value: string) { origin = value; },
    set_failure(value: typeof fail) { fail = value; } };
}

test("Testnet unified collateral uses all four conservative bounds despite zero withdrawable", async t => {
  const f = create_reader_for_tests(t);
  const facts = await f.read();
  assert.equal(facts.available, "60");
  const evidence = z.object({ collateral: z.object({ mode: z.literal("unifiedAccount"), origin: z.literal(testnet_origin),
    user: z.literal(user), coin: z.literal("BTC"), observed_at: z.literal(now),
    spot: z.object({ text: z.string(), observed_at: z.literal(now) }),
    active: z.object({ text: z.string(), observed_at: z.literal(now) }) }) }).parse(facts).collateral;
  assert.deepEqual(JSON.parse(evidence.spot.text), spot_for_tests());
  assert.deepEqual(JSON.parse(evidence.active.text), active_for_tests());
  assert.equal("time" in JSON.parse(evidence.spot.text), false, "do not invent exchange timestamps");
  assert.equal(f.queries.filter(q => q.type === "userAbstraction").length, 1);
  f.bodies.userAbstraction = "portfolioMargin";
  await assert.rejects(f.read(), "a later round must not reuse collateral or infer a mode from zero");
});

for (const [label, patch, expected] of [
  ["free USDC", { spotClearinghouseState: { ...spot_for_tests(), balances: [{ coin: "USDC", token: 0, total: "100", hold: "99" }] } }, "1"],
  ["maintenance tuple selected by token", { spotClearinghouseState: { ...spot_for_tests(), tokenToAvailableAfterMaintenance: [[9, "9000"], [0, "2"]] } }, "2"],
  ["buy", { activeAssetData: { ...active_for_tests(), availableToTrade: ["3", "60"] } }, "3"],
  ["sell", { activeAssetData: { ...active_for_tests(), availableToTrade: ["70", "4"] } }, "4"],
  ["exact subtraction", { spotClearinghouseState: { ...spot_for_tests(), balances: [{ coin: "USDC", token: 0,
    total: "9007199254740993.000000000000000001", hold: "9007199254740993" }] } }, "0.000000000000000001"],
] as const) test(`Testnet collateral minimum: ${label}`, async t => {
  const f = create_reader_for_tests(t, patch);
  assert.equal((await f.read()).available, expected);
});

for (const mode of [null, "portfolioMargin", "unknown", {}, false]) {
  test(`Testnet refuses unsupported or missing abstraction ${JSON.stringify(mode)}`, async t => {
    const f = create_reader_for_tests(t, { userAbstraction: mode,
      clearinghouseState: { time: now, withdrawable: "1000", assetPositions: [] } });
    await assert.rejects(f.read());
  });
}

for (const mode of ["default", "dexAbstraction"]) test(`Testnet explicitly traditional ${mode} uses withdrawable only`, async t => {
  const f = create_reader_for_tests(t, { userAbstraction: mode,
    clearinghouseState: { time: now, withdrawable: "17.5", assetPositions: [] } });
  assert.equal((await f.read()).available, "17.5");
  assert.equal(f.queries.some(q => ["spotClearinghouseState", "activeAssetData"].includes(String(q.type))), false);
});

const invalid: [string, Record<string, unknown>][] = [
  ["missing spot", { spotClearinghouseState: null }],
  ["missing maintenance", { spotClearinghouseState: { balances: spot_for_tests().balances } }],
  ["duplicate token", { spotClearinghouseState: { ...spot_for_tests(), tokenToAvailableAfterMaintenance: [[0, "80"], [0, "90"]] } }],
  ["missing token zero", { spotClearinghouseState: { ...spot_for_tests(), tokenToAvailableAfterMaintenance: [[1, "80"]] } }],
  ["wrong token", { spotClearinghouseState: { ...spot_for_tests(), balances: [{ coin: "USDC", token: 1, total: "100", hold: "0" }] } }],
  ["wrong coin", { spotClearinghouseState: { ...spot_for_tests(), balances: [{ coin: "OTHER", token: 0, total: "100", hold: "0" }] } }],
  ["duplicate USDC", { spotClearinghouseState: { ...spot_for_tests(), balances: [...spot_for_tests().balances, ...spot_for_tests().balances] } }],
  ["hold exceeds total", { spotClearinghouseState: { ...spot_for_tests(), balances: [{ coin: "USDC", token: 0, total: "10", hold: "11" }] } }],
  ["negative maintenance", { spotClearinghouseState: { ...spot_for_tests(), tokenToAvailableAfterMaintenance: [[0, "-1"]] } }],
  ["wrong user", { activeAssetData: { ...active_for_tests(), user: signer } }],
  ["wrong active coin", { activeAssetData: { ...active_for_tests(), coin: "ETH" } }],
  ["missing active data", { activeAssetData: null }],
  ["one sided", { activeAssetData: { ...active_for_tests(), availableToTrade: ["70"] } }],
  ["numeric money", { activeAssetData: { ...active_for_tests(), availableToTrade: [70, 60] } }],
  ["negative capacity", { activeAssetData: { ...active_for_tests(), availableToTrade: ["-1", "60"] } }],
  ["negative max size", { activeAssetData: { ...active_for_tests(), maxTradeSzs: ["-1", "1"] } }],
  ["stale spot time", { spotClearinghouseState: { ...spot_for_tests(), time: now - 10_001 } }],
  ["future active time", { activeAssetData: { ...active_for_tests(), time: now + 1 } }],
];
for (const [label, overrides] of invalid) test(`Testnet rejects ${label}`, async t => {
  const f = create_reader_for_tests(t, overrides);
  await assert.rejects(f.read());
});

test("Testnet preflight rejects a response from another origin", async t => {
  const f = create_reader_for_tests(t);
  f.set_origin("https://api.hyperliquid.xyz");
  await assert.rejects(f.read());
});

for (const token of [undefined, null, "0", false, {}, 1, -1, 0.5]) {
  test(`Testnet unified metadata collateral ${JSON.stringify(token)} blocks token zero funds`, async t => {
    const f = create_reader_for_tests(t, {
      metaAndAssetCtxs: [{ collateralToken: token, universe: [{ name: "BTC", szDecimals: 4 }] }, [{ markPx: "50" }]],
    });
    await assert.rejects(f.read());
  });
}

for (const mode of ["default", "dexAbstraction"]) {
  for (const token of [undefined, 0, 1, "0", null]) test(`Testnet traditional ${mode} metadata collateral ${JSON.stringify(token)}`, async t => {
    const f = create_reader_for_tests(t, { userAbstraction: mode,
      clearinghouseState: { time: now, withdrawable: "17.5", assetPositions: [] },
      metaAndAssetCtxs: [{ collateralToken: token, universe: [{ name: "BTC", szDecimals: 4 }] }, [{ markPx: "50" }]],
    });
    if (token === undefined || token === 0) assert.equal((await f.read()).available, "17.5");
    else await assert.rejects(f.read());
  });
}

for (const effect of ["reduce", "cancel"] as const) test(`Testnet ${effect} ignores conflicting collateral metadata`, async t => {
  const f = create_reader_for_tests(t, {
    metaAndAssetCtxs: [{ collateralToken: 1, universe: [{ name: "BTC", szDecimals: 4 }] }, [{ markPx: "50" }]],
  });
  const facts = await read_testnet_snapshot(scope, "BTC", signer, new AbortController().signal, effect);
  assert.equal(facts.collateral, undefined);
  assert.equal(f.queries.length, effect === "reduce" ? 6 : 5);
  assert.deepEqual(f.queries.filter(query => query.type === "userFillsByTime"), effect === "reduce"
    ? [{ type: "userFillsByTime", user, startTime: now, endTime: now, aggregateByTime: false }] : []);
});

test("Testnet registration revalidates raw collateral metadata", async t => {
  const f = create_reader_for_tests(t);
  const facts = await f.read();
  assert.ok(get_testnet_increase_capacity(facts, now));
  const evidence = z.record(z.string(), z.json()).parse(facts.collateral);
  for (const token of [undefined, null, "0", 1]) {
    const meta = { text: JSON.stringify([{ collateralToken: token, universe: [{ name: "BTC", szDecimals: 4 }] }, [{ markPx: "50" }]]), observed_at: now };
    assert.equal(get_testnet_increase_capacity({ ...facts, collateral: { ...evidence, meta } }, now), undefined);
  }
  delete evidence.meta;
  assert.equal(get_testnet_increase_capacity({ ...facts, collateral: evidence }, now), undefined);
});

test("Testnet preflight retries a reset once within bounded concurrency", async t => {
  const f = create_reader_for_tests(t);
  let reset = false;
  let in_flight = 0;
  let peak = 0;
  f.set_failure(async type => {
    peak = Math.max(peak, ++in_flight);
    assert.ok(in_flight <= 3, "preflight must cap concurrent reads at three");
    await Promise.resolve();
    in_flight--;
    if (type === "activeAssetData" && !reset) {
      reset = true;
      throw new TypeError("fetch failed", { cause: Object.assign(new Error("reset"), { code: "ECONNRESET" }) });
    }
  });
  assert.equal((await f.read()).available, "60");
  assert.equal(f.queries.filter(q => q.type === "activeAssetData").length, 2);
  assert.ok(peak >= 2, "serial reads exhaust the freshness budget");
});

test("Testnet preflight bounds reset retries and never retries non-reset errors", async t => {
  const f = create_reader_for_tests(t);
  for (const code of ["ECONNRESET", "ENOTFOUND", "ETIMEDOUT"]) {
    f.queries.length = 0;
    f.set_failure(() => { throw Object.assign(new Error("synthetic transport"), { code }); });
    await assert.rejects(f.read());
    const types = new Set(f.queries.map(query => query.type));
    assert.equal(types.size, 3, "only the first bounded wave should start");
    for (const type of types) assert.equal(f.queries.filter(query => query.type === type).length, code === "ECONNRESET" ? 2 : 1);
  }
});

test("Testnet failed preflight cancels sibling reads without aborting the caller", async t => {
  const f = create_reader_for_tests(t);
  let cancelled = 0;
  f.set_failure(async (type, init) => {
    if (type === "userAbstraction") throw Object.assign(new Error("unavailable"), { code: "ENOTFOUND" });
    const signal = init.signal;
    assert.ok(signal);
    await new Promise<void>((_resolve, reject) => {
      signal.addEventListener("abort", () => { cancelled++; reject(signal.reason); }, { once: true });
    });
  });
  const caller = new AbortController();
  await assert.rejects(read_testnet_snapshot(scope, "BTC", signer, caller.signal), /unavailable/);
  assert.equal(cancelled, 2);
  assert.equal(f.queries.length, 3);
  assert.equal(caller.signal.aborted, false);
});

test("Testnet aborted preflight does not retry a reset", async t => {
  const f = create_reader_for_tests(t);
  const controller = new AbortController();
  f.set_failure(() => { controller.abort(); throw Object.assign(new Error("reset"), { code: "ECONNRESET" }); });
  await assert.rejects(read_testnet_snapshot(scope, "BTC", signer, controller.signal));
  assert.equal(f.queries.length, 1);
});

for (const effect of ["reduce", "cancel"] as const) test(`Testnet ${effect} skips all added collateral reads`, async t => {
  const f = create_reader_for_tests(t, { userAbstraction: "portfolioMargin", spotClearinghouseState: null, activeAssetData: null });
  f.set_failure(type => { assert.ok(!["userAbstraction", "spotClearinghouseState", "activeAssetData"].includes(type)); });
  const facts = await read_testnet_snapshot(scope, "BTC", signer, new AbortController().signal, effect);
  assert.equal(facts.collateral, undefined);
  assert.equal(facts.available, "0");
  assert.equal(f.queries.length, effect === "reduce" ? 6 : 5);
  assert.equal(f.queries.filter(query => query.type === "userFillsByTime").length, effect === "reduce" ? 1 : 0);
});

test("Testnet unified collateral supports only a verified default DEX BTC", async t => {
  const f = create_reader_for_tests(t, {
    metaAndAssetCtxs: [{ universe: [{ name: "ETH", szDecimals: 4 }] }, [{ markPx: "50" }]],
    l2Book: { time: now, coin: "ETH", levels: [[{ px: "50", sz: "1" }], [{ px: "51", sz: "1" }]] },
  });
  await assert.rejects(read_testnet_snapshot(scope, "ETH", signer, new AbortController().signal));
  assert.equal(f.queries.some(q => q.type === "spotClearinghouseState"), false);
});

test("Testnet collateral permits absent source times and optional size limits without inventing them", async t => {
  const { maxTradeSzs: _sizes, ...active } = active_for_tests();
  const f = create_reader_for_tests(t, { activeAssetData: active });
  assert.equal((await f.read()).available, "60");
  f.bodies.spotClearinghouseState = { ...spot_for_tests(), user: signer };
  await assert.rejects(f.read());
});

test("Testnet reset retry shares the original deadline and preserves the caller signal", async t => {
  const f = create_reader_for_tests(t);
  const deadlines: AbortController[] = [];
  t.mock.method(AbortSignal, "timeout", (ms: number) => {
    assert.equal(ms, 4000);
    const controller = new AbortController();
    deadlines.push(controller);
    return controller.signal;
  });
  let original_signal: AbortSignal | undefined;
  f.set_failure((type, init) => {
    if (type !== "userAbstraction") return;
    assert.ok(init.signal);
    if (!original_signal) {
      original_signal = init.signal;
      throw Object.assign(new Error("reset"), { code: "ECONNRESET" });
    }
    deadlines[0]?.abort(new DOMException("synthetic deadline", "TimeoutError"));
    assert.equal(original_signal.aborted, true);
    assert.equal(init.signal.aborted, true);
    init.signal.throwIfAborted();
  });
  const caller = new AbortController();
  await assert.rejects(read_testnet_snapshot(scope, "BTC", signer, caller.signal), { name: "TimeoutError" });
  assert.equal(f.queries.filter(query => query.type === "userAbstraction").length, 2);
  assert.equal(caller.signal.aborted, false);
});

test("Testnet order and fill reconciliation reads keep single request behavior", async t => {
  const f = create_reader_for_tests(t);
  f.set_failure(() => { throw Object.assign(new Error("reset"), { code: "ECONNRESET" }); });
  await assert.rejects(read_testnet_order(scope, "BTC", { kind: "oid", value: "1" }, new AbortController().signal));
  await assert.rejects(read_testnet_fills(scope, "BTC", { start_ms: now - 10, end_ms: now }, new AbortController().signal));
  assert.equal(f.queries.length, 2);
});

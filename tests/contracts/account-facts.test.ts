import assert from "node:assert/strict";
import { generateKeyPairSync, verify } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { parse_clearinghouse, read_account } from "../../src/adapters/exchanges/account.js";

const time = 1797080011000;
const amount = "123456789012345678901234567890.123456789000";

test("clearinghouse snapshots distinguish known empty, partial rows and missing financial fields", () => {
  const empty = parse_clearinghouse(`{"time":${time},"assetPositions":[]}`);
  assert.deepEqual(empty.positions, { kind: "known", value: [] });
  assert.equal(empty.balances.kind, "unknown");
  assert.equal(empty.margin.kind, "unknown");
  assert.equal(parse_clearinghouse("{}").positions.kind, "unknown");
  const partial = parse_clearinghouse(`{"time":${time},"assetPositions":[{"position":{"coin":"BTC","szi":-${amount},"entryPx":null,"unrealizedPnl":-0.00}},{"position":{"coin":"ETH"}}]}`);
  assert.equal(partial.source_time_us, String(time) + "000");
  assert.equal(partial.positions.kind, "partial");
  assert.deepEqual(partial.positions.value, [{ market: "BTC", side: "short", quantity: amount,
    entry_price: { kind: "unknown", reason: "missing" }, unrealized_pnl: { kind: "known", value: "-0.00" } }]);
  assert.throws(() => parse_clearinghouse(`{"time":${time}000}`));
});

test("Hyperliquid mainnet resolves the account mode and reports venue-available USDC", async t => {
  const user = `0x${"a1".repeat(20)}`;
  const spot = { balances: [{ coin: "USDC", token: 0, total: "100.25", hold: "10" }],
    tokenToAvailableAfterMaintenance: [[9, "301"], [0, "30.000000000000000001"]] };
  const calls: string[] = [];
  let mode: unknown = "unifiedAccount", spot_reply: unknown = spot;
  const server = createServer(async (req, res) => {
    assert.equal(req.method, "POST");
    assert.equal(req.url, "/info");
    let body = "";
    for await (const chunk of req) body += chunk;
    const query = JSON.parse(body);
    assert.deepEqual(query, { type: query.type, user });
    calls.push(query.type);
    if (query.type === "userAbstraction") return res.end(JSON.stringify(mode));
    if (query.type === "clearinghouseState") {
      return res.end(JSON.stringify({ time, user, withdrawable: "0", assetPositions: [] }));
    }
    if (query.type === "openOrders") return res.end('[{"oid":9007199254740993,"coin":"@107","side":"B","sz":"0.5","limitPx":"2"}]');
    assert.equal(query.type, "spotClearinghouseState");
    if (spot_reply === undefined) return res.writeHead(503).end();
    res.end(JSON.stringify(spot_reply));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const read = (network: "MAINNET" | "TESTNET" = "MAINNET") => read_account({ kind: "replay", port: address.port, network },
    { exchange: "hyperliquid", address: user }, AbortSignal.timeout(1500));
  const data = await read();
  assert.deepEqual(calls.splice(0).sort(), ["clearinghouseState", "openOrders", "spotClearinghouseState", "userAbstraction"]);
  assert.equal(data.reported?.withdrawable, "0");
  assert.deepEqual(data.balances, { kind: "known", value: [{ asset: "USDC", total: "100.25", available: "30.000000000000000001" }] });
  assert.deepEqual(data.margin, { kind: "unknown", reason: "incomplete_margin" });
  assert.deepEqual(data.positions, { kind: "known", value: [] });
  assert.deepEqual(data.open_orders, { kind: "known", value: [{ exchange_order_id: "9007199254740993", market: "@107",
    side: "buy", remaining_quantity: "0.5", price: { kind: "known", value: "2" } }] });
  assert.equal(data.additional?.source_time_us, null);
  assert.equal(data.hyperliquid_mainnet?.spot?.source_time_us, null);

  for (const reply of [
    { balances: spot.balances },
    { ...spot, tokenToAvailableAfterMaintenance: [[9, "301"]] },
    { ...spot, tokenToAvailableAfterMaintenance: [["0", "30"]] },
    { ...spot, tokenToAvailableAfterMaintenance: [[0, "30"], [0, "31"]] },
    { ...spot, balances: [{ ...spot.balances[0], token: 1 }] },
    { ...spot, user: `0x${"b2".repeat(20)}` },
    undefined,
  ]) {
    spot_reply = reply;
    const result = await read();
    assert.deepEqual(result.balances, { kind: "unknown", reason: reply ? "invalid_spot_state" : "request_failed" });
    assert.deepEqual(result.positions, data.positions);
    assert.deepEqual(result.open_orders, data.open_orders);
  }
  spot_reply = { ...spot, tokenToAvailableAfterMaintenance: [[0, "0"]] };
  assert.deepEqual((await read()).balances, { kind: "known", value: [{ asset: "USDC", total: "100.25", available: "0" }] });

  for (const [account_mode, reason] of [["default", "not_reported"], ["dexAbstraction", "not_reported"],
    ["portfolioMargin", "account_mode_unavailable"], [null, "account_mode_unavailable"]]) {
    mode = account_mode;
    calls.length = 0;
    assert.deepEqual((await read()).balances, { kind: "unknown", reason });
    assert.deepEqual(calls.sort(), ["clearinghouseState", "openOrders", "userAbstraction"]);
  }
  calls.length = 0;
  mode = "unifiedAccount";
  assert.deepEqual((await read("TESTNET")).balances, { kind: "unknown", reason: "not_reported" });
  assert.deepEqual(calls.sort(), ["clearinghouseState", "openOrders"]);
});

test("Backpack signs only two read routes and never invents a snapshot time for undated data", async t => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const key = publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("base64");
  const secret = privateKey.export({ type: "pkcs8", format: "der" }).subarray(-32).toString("base64");
  const paths: string[] = [];
  const server = createServer((req, res) => {
    const balance = req.url === "/api/v1/capital";
    paths.push(`${req.method} ${req.url}`);
    assert.equal(req.headers["x-api-key"], key);
    const instruction = balance ? "balanceQuery" : "positionQuery";
    const payload = `instruction=${instruction}&timestamp=${req.headers["x-timestamp"]}&window=5000`;
    assert.equal(req.headers["x-window"], "5000");
    assert.ok(verify(null, Buffer.from(payload), publicKey, Buffer.from(String(req.headers["x-signature"]), "base64")));
    res.end(balance ? `{"USDC":{"available":${amount},"locked":"0.0001","staked":"0"}}` : "[]");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.close(); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const fact = await read_account({ kind: "replay", port: address.port }, { exchange: "backpack", key, secret }, AbortSignal.timeout(1500));
  assert.deepEqual(paths.sort(), ["GET /api/v1/capital", "GET /api/v1/position"]);
  assert.equal(fact.source_time_us, null);
  assert.equal(fact.balances.kind, "known");
  assert.equal(fact.balances.value[0]?.available, amount);
  assert.equal(fact.balances.value[0]?.total, "123456789012345678901234567890.123556789");
  assert.deepEqual(fact.positions, { kind: "known", value: [] });
  for (const value of [key, secret]) assert.ok(!JSON.stringify(fact).includes(value));
});

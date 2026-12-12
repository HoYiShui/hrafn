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

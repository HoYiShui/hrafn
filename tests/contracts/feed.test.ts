import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type { Socket } from "node:net";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocketServer, type WebSocket } from "ws";
import { MarketFeed } from "../../src/adapters/exchanges/feed.js";
import { depth_stream } from "../../src/adapters/exchanges/market.js";
import { read_exchange } from "../../src/adapters/exchanges/transport.js";

async function loopback(t: TestContext) {
  const server = createServer();
  const sockets = new Set<Socket>();
  server.on("connection", socket => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    server.close();
  });
  return { server, target: { kind: "replay" as const, port: address.port } };
}

const market = { kind: "market", exchange: "hyperliquid" } as const;

test("one HTTP deadline covers headers and trickling body, cancellation reaches the peer, failures never retry", async t => {
  const { server, target } = await loopback(t);
  let requests = 0, closed = 0;
  const received = Promise.withResolvers<void>();
  server.on("request", (req, res) => {
    assert.equal(req.url, "/info");
    assert.equal(req.method, "POST");
    requests++;
    req.resume();
    if (requests === 1) { res.writeHead(503).end(); return; }
    if (requests === 2) { res.writeHead(307, { location: "/other" }).end(); return; }
    const timer = setInterval(() => { if (requests !== 3) res.write(" "); }, 15);
    if (requests === 5) { res.write("{"); received.resolve(); }
    res.on("close", () => { clearInterval(timer); closed++; });
  });
  const call = (signal: AbortSignal) => read_exchange(target, market, signal);
  await assert.rejects(call(AbortSignal.abort()));
  assert.equal(requests, 0);
  for (let i = 0; i < 2; i++) await assert.rejects(call(AbortSignal.timeout(1000)), /status/);
  for (let i = 0; i < 2; i++) {
    const before = performance.now();
    await assert.rejects(call(AbortSignal.timeout(150)));
    assert.ok(performance.now() - before < 700);
  }
  const controller = new AbortController();
  const pending = call(controller.signal);
  await received.promise;
  controller.abort();
  await assert.rejects(pending);
  await delay(100);
  assert.deepEqual({ requests, closed }, { requests: 5, closed: 3 });
});

test("a cancelled or stalled WebSocket upgrade cannot subscribe or start a late REST read", async t => {
  const { server, target } = await loopback(t);
  let upgrades = 0, requests = 0;
  server.on("upgrade", () => { upgrades++; });
  server.on("request", () => { requests++; });
  const feed = new MarketFeed("hyperliquid", target);
  t.after(() => feed.stop());
  await feed.connect(AbortSignal.abort());
  assert.equal(upgrades, 0);
  const controller = new AbortController();
  const dialing = feed.connect(controller.signal);
  await once(server, "upgrade");
  controller.abort();
  await dialing;
  await feed.connect(AbortSignal.timeout(150));
  await delay(80);
  assert.deepEqual({ upgrades, requests }, { upgrades: 2, requests: 0 });
  assert.equal(feed.get().status, "unknown");
});

const precise = "1.123456789012345678901234567890123456789000";
function snapshot(time: number, price: string) {
  return `{"coin":"BTC","time":${time},"levels":[[{"px":${price},"sz":0.0100}],[{"px":"5","sz":"2"}]]}`;
}

async function wait_until(condition: () => boolean) {
  for (let i = 0; i < 500; i++) {
    if (condition()) return;
    await delay(5);
  }
  assert.fail("loopback event not received");
}

test("five interrupted feeds recover the newest snapshot after 1000 out-of-order and repeated messages each", async t => {
  const { server, target } = await loopback(t);
  const wss = new WebSocketServer({ server });
  const peers: WebSocket[] = [];
  const results: number[] = [];
  const now = Date.now() - 5000;
  let requests = 0;
  wss.on("connection", peer => peer.on("message", data => {
    assert.deepEqual(JSON.parse(data.toString()), { method: "subscribe", subscription: { type: "l2Book", coin: "BTC" } });
    peers.push(peer);
  }));
  server.on("request", (req, res) => {
    req.resume();
    requests++;
    res.end(snapshot(now, "2"));
  });
  for (let round = 0; round < 5; round++) {
    let frames = 0, obsolete = 0, loss = 0, recovered = 0;
    const feed = new MarketFeed("hyperliquid", target, () => {
      frames++;
      const view = feed.get();
      if (view.status === "current" && view.source_time_us !== String(now + 1) + "000") obsolete++;
      if (view.status === "current" && (view.quote?.bid.price !== precise || view.quote.bid.quantity !== "0.0100")) loss++;
      if (view.status === "current" && !recovered) recovered = performance.now();
    });
    t.after(() => feed.stop());
    await feed.connect(AbortSignal.timeout(2000));
    await wait_until(() => peers.length === round * 2 + 1);
    assert.equal(feed.get().quote?.bid.price, "2");
    const start = performance.now();
    peers.at(-1)!.terminate();
    await wait_until(() => feed.get().status === "stale");
    await feed.connect(AbortSignal.timeout(2000));
    await wait_until(() => peers.length === round * 2 + 2);
    assert.equal(feed.get().status, "stale");
    const peer = peers.at(-1)!;
    for (let i = 1; i <= 1000; i++) {
      const data = i === 999 ? snapshot(now + 1, precise) : i % 5 === 0 ? snapshot(now, "2") : snapshot(now - i, "3");
      peer.send(`{"channel":"l2Book","data":${data}}`);
    }
    await wait_until(() => frames === 1000);
    assert.equal(feed.get().quote?.bid.price, precise);
    assert.ok(recovered > start);
    assert.deepEqual({ obsolete, loss }, { obsolete: 0, loss: 0 });
    results.push(recovered - start);
    t.diagnostic(JSON.stringify({ round, frames, obsolete, loss, recovery_ms: recovered - start }));
    feed.stop();
    assert.equal(feed.get().status, "stale");
  }
  assert.deepEqual({ requests, subscriptions: peers.length }, { requests: 10, subscriptions: 10 });
  const [min, , median, , max] = results.sort((a, b) => a - b);
  t.diagnostic(JSON.stringify({ exchange: "hyperliquid", min, median, max }));
});

test("Backpack MarketFeed replays ascending REST bids and asks and replaces deleted best levels", async t => {
  const { server, target } = await loopback(t);
  const wss = new WebSocketServer({ server });
  let peer: WebSocket | undefined;
  t.after(() => wss.close());
  wss.once("connection", socket => { peer = socket; });
  const source_ms = Date.now() - 1000;
  const snapshot_id = 9007199254740993n;
  server.once("request", (req, res) => {
    assert.equal(req.method, "GET");
    assert.equal(req.url, "/api/v1/depth?symbol=BTC_USDC&limit=5");
    req.resume();
    res.end(`{"timestamp":${source_ms}000,"lastUpdateId":${snapshot_id},
      "bids":[["0.90","1"],["1.000","1"],["1.01","1"],["1.120","0.1100"],["${precise}","0.0100"]],
      "asks":[["1.12400","0.0200"],["1.130","0.200"],["1.14","1"],["1.15","1"],["1.16","1"]]}`);
  });
  const feed = new MarketFeed("backpack", target);
  t.after(() => feed.stop());
  await feed.connect(AbortSignal.timeout(2000));
  const snapshot = feed.get();
  assert.equal(snapshot.status, "current");
  assert.equal(snapshot.transport, "rest");
  assert.equal(snapshot.update_id, String(snapshot_id));
  assert.deepEqual(snapshot.quote, {
    bid: { price: precise, quantity: "0.0100" },
    ask: { price: "1.12400", quantity: "0.0200" },
  });

  const update_id = snapshot_id + 1n;
  assert.ok(peer);
  peer.send(`{"stream":"${depth_stream}","data":{"s":"BTC_USDC","e":"depth","T":${source_ms + 1}000,
    "U":${update_id},"u":${update_id},"b":[["${precise}","0.0000"]],"a":[["1.124","0"]]}}`);
  await wait_until(() => feed.get().update_id === String(update_id));
  const updated = feed.get();
  assert.equal(updated.status, "current");
  assert.equal(updated.transport, "ws");
  assert.deepEqual(updated.quote, {
    bid: { price: "1.120", quantity: "0.1100" },
    ask: { price: "1.130", quantity: "0.200" },
  });
});

test("five Backpack feeds recover from a gap after 1000 repeated and out-of-order deltas each", async t => {
  const { server, target } = await loopback(t);
  const wss = new WebSocketServer({ server });
  const peers: WebSocket[] = [];
  const results: number[] = [];
  const now = Date.now() - 5000;
  const snapshot_id = 9007199254740993n;
  let requests = 0;
  t.after(() => wss.close());
  wss.on("connection", peer => peer.on("message", data => {
    assert.deepEqual(JSON.parse(data.toString()), { method: "SUBSCRIBE", params: [depth_stream] });
    peers.push(peer);
  }));
  server.on("request", (req, res) => {
    req.resume();
    const offset = requests++ % 3;
    const price = offset === 2 ? precise : "2";
    res.end(`{"timestamp":${now + offset}000,"lastUpdateId":${snapshot_id + BigInt(offset)},"bids":[[${price},0.0100],["1","1"]],"asks":[["5","2"]]}`);
  });
  function delta(id: bigint) {
    return `{"stream":"${depth_stream}","data":{"s":"BTC_USDC","e":"depth","T":${now + 1}000,"U":${id},"u":${id},"b":[["2","0"]],"a":[]}}`;
  }
  for (let round = 0; round < 5; round++) {
    let frames = 0, obsolete = 0;
    const feed = new MarketFeed("backpack", target, () => {
      frames++;
      if (feed.get().status === "current") obsolete++;
    });
    t.after(() => feed.stop());
    const reconnect = async (connections: number) => {
      await feed.connect(AbortSignal.timeout(2000));
      await wait_until(() => peers.length === round * 3 + connections);
    };
    await reconnect(1);
    assert.equal(feed.get().quote?.bid.price, "2");
    peers.at(-1)!.send(delta(snapshot_id + 2n));
    await wait_until(() => feed.get().reason === "gap");
    frames = 0;
    const start = performance.now();
    peers.at(-1)!.terminate();
    await wait_until(() => feed.get().reason === "disconnected");
    await reconnect(2);
    if (feed.get().status === "current") obsolete++;
    const peer = peers.at(-1)!;
    for (let i = 1; i <= 1000; i++) {
      peer.send(delta(i % 5 === 0 ? snapshot_id + 2n : snapshot_id - BigInt(i)));
    }
    await wait_until(() => frames === 1000);
    assert.equal(feed.get().quote, null);
    await reconnect(3);
    const restored = feed.get();
    const elapsed = performance.now() - start;
    const loss = Number(restored.quote?.bid.price !== precise) + Number(restored.quote?.bid.quantity !== "0.0100")
      + Number(restored.update_id !== String(snapshot_id + 2n));
    assert.equal(restored.status, "current");
    assert.deepEqual({ obsolete, loss }, { obsolete: 0, loss: 0 });
    results.push(elapsed);
    t.diagnostic(JSON.stringify({ exchange: "backpack", round, frames, obsolete, loss, recovery_ms: elapsed }));
    feed.stop();
    assert.equal(feed.get().status, "stale");
  }
  assert.deepEqual({ requests, subscriptions: peers.length }, { requests: 15, subscriptions: 15 });
  const [min, , median, , max] = results.sort((a, b) => a - b);
  t.diagnostic(JSON.stringify({ exchange: "backpack", min, median, max }));
});

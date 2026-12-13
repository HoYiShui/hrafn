import assert from "node:assert/strict";
import { spawn } from "node:child_process";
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

test("a stopped, cancelled, or stalled Hyperliquid upgrade closes without starting REST", async t => {
  const { server, target } = await loopback(t);
  let upgrades = 0, closed = 0, requests = 0;
  server.on("upgrade", (_req, socket) => {
    upgrades++;
    socket.on("close", () => { closed++; });
    socket.on("end", () => socket.end());
    socket.resume();
  });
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
  const stopping = feed.connect(AbortSignal.timeout(2000));
  await once(server, "upgrade");
  feed.stop();
  await stopping;
  await feed.connect(AbortSignal.timeout(150));
  await wait_until(() => closed === 3);
  assert.deepEqual({ upgrades, requests }, { upgrades: 3, requests: 0 });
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

test("the same Hyperliquid feed stops with code 1000 twice and subscribes once per connection", async t => {
  const { server, target } = await loopback(t);
  const wss = new WebSocketServer({ server });
  const connections: { peer: WebSocket; messages: unknown[] }[] = [];
  const queries: unknown[] = [];
  const now = Date.now() - 5000;
  wss.on("connection", peer => {
    const messages: unknown[] = [];
    connections.push({ peer, messages });
    peer.on("message", data => messages.push(JSON.parse(data.toString())));
  });
  server.on("request", async (req, res) => {
    assert.equal(req.method, "POST");
    assert.equal(req.url, "/info");
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    queries.push(JSON.parse(Buffer.concat(chunks).toString()));
    res.end(snapshot(now, "2"));
  });
  let frames = 0;
  const feed = new MarketFeed("hyperliquid", target, () => { frames++; });
  t.after(() => feed.stop());
  for (let round = 0; round < 2; round++) {
    await feed.connect(AbortSignal.timeout(2000));
    assert.equal(feed.get().status, round === 0 ? "current" : "stale");
    const connection = connections[round];
    assert.ok(connection);
    const { peer, messages } = connection;
    peer.send(`{"channel":"l2Book","data":${snapshot(now + round + 1, "3")}}`);
    await wait_until(() => frames === round + 1);
    assert.equal(feed.get().quote?.bid.price, "3");

    const closed = once(peer, "close", { signal: AbortSignal.timeout(2000) });
    feed.stop();
    feed.stop();
    assert.equal(feed.get().reason, "disconnected");
    assert.equal(feed.get().quote, null);
    const [code] = await closed;
    assert.equal(code, 1000);
    assert.deepEqual(messages, [{ method: "subscribe", subscription: { type: "l2Book", coin: "BTC" } }]);
  }
  assert.equal(connections.length, 2);
  assert.deepEqual(queries, [{ type: "l2Book", coin: "BTC" }, { type: "l2Book", coin: "BTC" }]);
});

test("Hyperliquid reconnect cancels the old REST read while its socket closes", async t => {
  const { server, target } = await loopback(t);
  const wss = new WebSocketServer({ server });
  const peers: WebSocket[] = [];
  let requests = 0;
  let cancelled = false;
  let frames = 0;
  const now = Date.now() - 5000;
  wss.on("connection", peer => {
    peers.push(peer);
    if (peers.length === 1) peer.once("message", () => peer.pause());
  });
  server.on("request", (req, res) => {
    req.resume();
    if (++requests === 1) {
      res.once("close", () => { cancelled = true; });
      res.write("{");
    } else res.end(snapshot(now, "2"));
  });
  const feed = new MarketFeed("hyperliquid", target, () => { frames++; });
  t.after(() => feed.stop());
  const first = feed.connect(AbortSignal.timeout(2000));
  await wait_until(() => peers[0]?.isPaused === true && requests === 1);
  const old_peer = peers[0];
  assert.ok(old_peer);
  const old_closed = once(old_peer, "close", { signal: AbortSignal.timeout(2000) });
  const second = feed.connect(AbortSignal.timeout(2000));
  old_peer.send(`{"channel":"l2Book","data":${snapshot(now + 1, "4")}}`);
  await Promise.all([first, second]);
  await wait_until(() => cancelled);
  assert.equal(feed.get().quote?.bid.price, "2");
  old_peer.resume();
  assert.equal((await old_closed)[0], 1000);
  assert.equal(frames, 0);
  assert.equal(feed.get().quote?.bid.price, "2");

  const active_peer = peers[1];
  assert.ok(active_peer);
  const active_closed = once(active_peer, "close", { signal: AbortSignal.timeout(2000) });
  active_peer.send(Buffer.from([0]));
  assert.equal((await active_closed)[0], 1006);
  assert.equal(feed.get().reason, "disconnected");
});

test("a Hyperliquid peer withholding its close reply cannot keep the process alive", async t => {
  const { server, target } = await loopback(t);
  const wss = new WebSocketServer({ server });
  const subscribed = Promise.withResolvers<WebSocket>();
  wss.on("connection", peer => peer.once("message", () => {
    peer.pause();
    subscribed.resolve(peer);
  }));
  server.on("request", async (req, res) => {
    req.resume();
    await subscribed.promise;
    res.end(snapshot(Date.now(), "2"));
  });
  const entry = new URL("../../src/adapters/exchanges/feed.ts", import.meta.url);
  const child = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), "--input-type=module", "--eval", `
    import assert from "node:assert/strict";
    import { MarketFeed } from ${JSON.stringify(entry.href)};
    const feed = new MarketFeed("hyperliquid", { kind: "replay", port: ${target.port} });
    await feed.connect(AbortSignal.timeout(2000));
    assert.equal(feed.get().status, "current");
    const stopped_at = performance.now();
    process.once("exit", () => {
      assert.ok(performance.now() - stopped_at >= 400, "the peer got no grace period to respond");
    });
    feed.stop();
  `], { env: { TSX_DISABLE_CACHE: "1" }, stdio: ["ignore", "ignore", "inherit"] });
  t.after(() => child.kill("SIGKILL"));
  assert.deepEqual(await once(child, "exit", { signal: AbortSignal.timeout(2500) }), [0, null]);
  const peer = await subscribed.promise;
  const closed = once(peer, "close", { signal: AbortSignal.timeout(2000) });
  peer.resume();
  assert.equal((await closed)[0], 1000);
});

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

import assert from "node:assert/strict";
import { once } from "node:events";
import { test, type TestContext } from "node:test";
import { WebSocketServer, type WebSocket } from "ws";
import { start_account_stream, type AccountStreamOptions } from "../../src/adapters/exchanges/hyperliquid/account-stream.js";

const user = `0x${"ab".repeat(20)}`;
const other_user = `0x${"cd".repeat(20)}`;
const fills_subscription = { method: "subscribe", subscription: { type: "userFills", user, aggregateByTime: false } };
const orders_subscription = { method: "subscribe", subscription: { type: "orderUpdates", user } };

async function open_account_server_for_tests(t: TestContext) {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  const controller = new AbortController();
  t.after(async () => {
    controller.abort();
    for (const peer of server.clients) peer.terminate();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return { server, controller, url: `ws://127.0.0.1:${address.port}/ws` };
}

function send_ack_for_tests(peer: WebSocket, data: unknown) {
  peer.send(JSON.stringify({ channel: "subscriptionResponse", data }));
}

function next_peer_for_tests(server: WebSocketServer) {
  return once(server, "connection").then(([peer]) => peer as WebSocket);
}

function read_subscriptions_for_tests(peer: WebSocket) {
  const requests: unknown[] = [];
  const subscribed = Promise.withResolvers<unknown[]>();
  peer.on("message", data => {
    requests.push(JSON.parse(data.toString()));
    if (requests.length === 2) subscribed.resolve(requests);
  });
  return subscribed.promise;
}

test("the Hyperliquid account stream verifies both ACKs and preserves snapshots and updates across reconnects", { timeout: 5_000 }, async t => {
  const { server, controller, url } = await open_account_server_for_tests(t);
  const snapshot = `{ "channel": "userFills", "data": { "isSnapshot": true, "user": "${user}", "fills": [{ "tid": 9007199254740995 }] } }`;
  const fills_update = `{"channel":"userFills","data":{"user":"${user}","fills":[{"tid":9007199254740997}]}}`;
  const orders_update = '{"channel":"orderUpdates","data":[{"order":{"oid":9007199254740999},"status":"open"}]}';
  const seen: unknown[] = [];
  const first_ready = Promise.withResolvers<void>();
  const second_ready = Promise.withResolvers<void>();
  const received_update = Promise.withResolvers<void>();
  let ready_count = 0;
  const first_peer = next_peer_for_tests(server);
  const closed = start_account_stream({
    url, user: `0x${user.slice(2).toUpperCase()}`, signal: controller.signal,
    on_event(channel, raw) {
      seen.push([channel, raw]);
      if (raw === fills_update) received_update.resolve();
    },
    on_ready() {
      seen.push("ready");
      if (++ready_count === 1) first_ready.resolve();
      else second_ready.resolve();
    },
  });
  const first = await first_peer;
  const first_requests = await read_subscriptions_for_tests(first);
  assert.deepEqual(first_requests, [fills_subscription, orders_subscription]);
  send_ack_for_tests(first, { ...orders_subscription, method: "unsubscribe" });
  send_ack_for_tests(first, { ...orders_subscription, subscription: { type: "orderUpdates", user: other_user } });
  send_ack_for_tests(first, fills_subscription);
  send_ack_for_tests(first, fills_subscription);
  first.send(JSON.stringify({ channel: "userFills", data: { user: other_user, fills: [] } }));
  first.send(snapshot);
  first.send(orders_update);
  const processed = once(first, "pong");
  first.ping();
  await processed;
  assert.deepEqual(seen, []);

  send_ack_for_tests(first, orders_subscription);
  await first_ready.promise;
  assert.deepEqual(seen, [["userFills", snapshot], ["orderUpdates", orders_update], "ready"]);

  const second_peer = next_peer_for_tests(server);
  first.terminate();
  const second = await second_peer;
  const second_requests = await read_subscriptions_for_tests(second);
  assert.deepEqual(second_requests, [fills_subscription, orders_subscription]);
  send_ack_for_tests(second, orders_subscription);
  send_ack_for_tests(second, fills_subscription);
  send_ack_for_tests(second, orders_subscription);
  await second_ready.promise;
  second.send(fills_update);
  await received_update.promise;
  assert.deepEqual(seen, [["userFills", snapshot], ["orderUpdates", orders_update], "ready", "ready", ["userFills", fills_update]]);
  assert.deepEqual(first_requests, [fills_subscription, orders_subscription]);
  assert.deepEqual(second_requests, [fills_subscription, orders_subscription]);
  const peer_closed = once(second, "close");
  controller.abort();
  await Promise.all([closed, peer_closed]);
  assert.equal(server.clients.size, 0);
});

test("the Hyperliquid account stream reconnects after missing ACK and pong deadlines", { timeout: 6_000 }, async t => {
  const { server, controller, url } = await open_account_server_for_tests(t);
  const real_timeout = globalThis.setTimeout;
  const real_interval = globalThis.setInterval;
  t.mock.method(globalThis, "setTimeout", (fn: () => void, ms?: number) => real_timeout(fn, ms === 10_000 ? 180 : ms));
  t.mock.method(globalThis, "setInterval", (fn: () => void, ms?: number) => real_interval(fn, ms === 30_000 ? 90 : ms));
  let connection_count = 0;
  let ready_count = 0;
  const pings_by_connection: number[] = [];
  const third_ready = Promise.withResolvers<void>();
  server.on("connection", peer => {
    const index = connection_count++;
    let pings = 0;
    pings_by_connection.push(0);
    peer.on("message", data => {
      const request = JSON.parse(data.toString());
      if (request.method === "subscribe") {
        if (index !== 0 || request.subscription.type === "userFills") send_ack_for_tests(peer, request);
      } else {
        assert.deepEqual(request, { method: "ping" });
        pings_by_connection[index] = ++pings;
        if (index !== 1 || pings === 1) peer.send('{"channel":"pong"}');
      }
    });
  });
  const closed = start_account_stream({
    url, user, signal: controller.signal,
    on_event: () => assert.fail("control frames are not account events"),
    on_ready() { if (++ready_count === 2) third_ready.resolve(); },
  });
  await third_ready.promise;
  assert.equal(connection_count, 3);
  assert.equal(pings_by_connection[1], 2);
  controller.abort();
  await closed;
});

test("the Hyperliquid account stream rejects an invalid address and skips an already aborted start", async t => {
  const { server, controller, url } = await open_account_server_for_tests(t);
  const options: AccountStreamOptions = {
    url, user, signal: controller.signal,
    on_event: () => assert.fail("unexpected account event"),
    on_ready: () => assert.fail("unexpected readiness"),
  };
  await assert.rejects(start_account_stream({ ...options, user: "not-an-address" }), /Invalid Hyperliquid account address/);
  controller.abort();
  await start_account_stream(options);
  assert.equal(server.clients.size, 0);
});

import assert from "node:assert/strict";
import { createConnection, type Socket } from "node:net";
import { createServer } from "node:http";
import { setTimeout } from "node:timers/promises";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { once } from "node:events";
import { max_body_bytes } from "../../src/adapters/http/protocol.js";
import { create_core_fixture_for_tests } from "./core-fixture.js";

function assert_error(result: { status: number | null; stdout: string; stderr: string }, status: number, code: string) {
  assert.equal(result.status, status, result.stderr);
  assert.equal(result.stdout, "");
  assert.deepEqual(JSON.parse(result.stderr), { schema_version: 1, error: { code } });
}

async function socket_response(socket: Socket): Promise<string> {
  let response = "";
  socket.setEncoding("utf8").on("data", (chunk: string) => { response += chunk; });
  socket.setTimeout(6500, () => socket.destroy(new Error("test socket deadline")));
  await once(socket, "close");
  return response;
}

test("CLI sends, recovers and exposes redacted machine-readable output and exit codes", { timeout: 25_000 }, async (t) => {
  const f = await create_core_fixture_for_tests(t);
  const running = await f.start();
  const content = "synthetic message should never appear in output";
  const sends = ["send", "--request-id", "cli-1"];
  const receipts = ["receipt", "--request-id", "cli-1"];
  for (const command of [undefined, "inspect", "send", "receipt", "health", "health-pin"]) {
    const help = await f.cli(command ? [command, "--help"] : ["--help"]);
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /Usage:/);
    assert.equal(help.stderr, "");
  }
  const sent = await f.cli(sends, content);
  assert.equal(sent.status, 0, sent.stderr);
  assert.equal(sent.stderr, "");
  assert.equal(JSON.parse(sent.stdout).kind, "accepted");
  assert.ok(!sent.stdout.includes(content));
  assert.equal((await f.cli(sends, content)).stdout, sent.stdout);
  assert.equal((await f.cli(receipts)).stdout, sent.stdout);
  assert.equal(JSON.parse((await f.cli(["health"])).stdout).core, "ready");
  assert_error(await f.cli([...sends, "--token", content]), 2, "INVALID_ARGUMENTS");
  assert_error(await f.cli(sends, ""), 2, "INVALID_ARGUMENTS");
  assert_error(await f.cli(receipts, "", { API_AUTH_TOKEN: undefined }), 7, "API_CONFIG");
  assert_error(await f.cli(receipts, "", { API_AUTH_TOKEN: "wrong-credential" }), 8, "UNAUTHORIZED");
  assert_error(await f.cli(["receipt", "--request-id", "missing"]), 9, "NOT_FOUND");
  assert_error(await f.cli(sends, "changed"), 10, "IDEMPOTENCY_CONFLICT");
  running.child.kill("SIGTERM");
  assert.equal((await running.finished).status, 0);
  assert_error(await f.cli(receipts), 11, "API_UNAVAILABLE");
  const disabled = await f.start({ API_AUTH_TOKEN: undefined });
  assert.match(disabled.stdout, /"api_enabled":false/);
  assert_error(await f.cli(receipts), 11, "API_UNAVAILABLE");
});

test("CLI rejects dot segments and round-trips valid request IDs", { timeout: 20_000 }, async (t) => {
  const f = await create_core_fixture_for_tests(t);
  await f.start();
  for (const id of [".", ".."]) {
    await t.test(id, async () => {
      const args = ["--request-id", id];
      const sent = await f.cli(["send", ...args], "synthetic");
      const found = await f.cli(["receipt", ...args]);
      assert.deepEqual([sent.status, found.status], [2, 2]);
      assert_error(sent, 2, "INVALID_ARGUMENTS");
      assert_error(found, 2, "INVALID_ARGUMENTS");
    });
  }
  const args = ["--request-id=-.cli:receipt_"];
  const sent = await f.cli(["send", ...args], `synthetic with braces and a quote: {"`);
  assert.equal(sent.status, 0, sent.stderr);
  assert.deepEqual(await f.cli(["receipt", ...args]), sent);
  using sql = new DatabaseSync(f.db, { readOnly: true });
  assert.equal(sql.prepare("SELECT count(*) AS n FROM inbox_events").get()?.n, 1);
});

test("HTTP rejects dot segments and round-trips valid request IDs", { timeout: 10_000 }, async (t) => {
  const f = await create_core_fixture_for_tests(t);
  await f.start();
  const send = (id: string) => f.api("/v1/messages", { method: "POST", body: { text: "synthetic" }, id });
  for (const id of [".", "..", "%2e", "a/b", "a?b", "a#b", "a".repeat(129)]) {
    await t.test(id, async () => {
      const result = await send(id);
      assert.equal(result.status, 400);
      assert.deepEqual(await result.json(), { schema_version: 1, error: { code: "INVALID_REQUEST_ID" } });
    });
  }
  for (const id of [".", "..", "%2e", ".%2E"]) {
    const socket = createConnection(f.port, "127.0.0.1");
    const response = socket_response(socket);
    socket.write(`GET /v1/receipts/${id} HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${f.token}\r\nConnection: close\r\n\r\n`);
    assert.match(await response, /^HTTP\/1.1 400/);
  }
  const valid = ["...", ".leading", "trailing.", "AZaz09_:-.test".padEnd(128, "a")];
  for (const id of valid) {
    const sent = await send(id);
    assert.equal(sent.status, 201);
    const found = await f.api(`/v1/receipts/${id}`);
    assert.equal(found.status, 200);
    assert.deepEqual(await found.json(), await sent.json());
  }
  using sql = new DatabaseSync(f.db, { readOnly: true });
  assert.equal(sql.prepare("SELECT count(*) AS n FROM inbox_events").get()?.n, valid.length);
});

test("HTTP rejects duplicate JSON fields and self-reported identities without a receipt", { timeout: 10_000 }, async (t) => {
  const f = await create_core_fixture_for_tests(t);
  await f.start();
  const inputs: readonly [string, string][] = [
    ['{"text":"one","text":"two"}', "INVALID_JSON"],
    [String.raw`{"\u0074ext":"one","text":"one"}`, "INVALID_JSON"],
    ['{"text":"synthetic","principal":{"kind":"user","id":"claimed"}}', "INVALID_MESSAGE"],
  ];
  for (const [index, [body, code]] of inputs.entries()) {
    await t.test(code, async () => {
      const id = `invalid-${index}`;
      const result = await f.api("/v1/messages", { method: "POST", id, body });
      assert.equal(result.status, 400);
      assert.deepEqual(await result.json(), { schema_version: 1, error: { code } });
      assert.equal((await f.api(`/v1/receipts/${id}`)).status, 404);
    });
  }
  using sql = new DatabaseSync(f.db, { readOnly: true });
  assert.equal(sql.prepare("SELECT count(*) AS n FROM inbox_events").get()?.n, 0);
  assert.equal(sql.prepare("SELECT count(*) AS n FROM jobs").get()?.n, 0);
});

test("HTTP limits and cancellation apply before effects and authorization precedes body reads", { timeout: 20_000 }, async (t) => {
  const f = await create_core_fixture_for_tests(t);
  await f.start();
  const base = "POST /v1/messages HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\n";
  const with_auth = `${base}Authorization: Bearer ${f.token}\r\n`;
  async function raw(headers: string, body = "") {
    const socket = createConnection(f.port, "127.0.0.1");
    const response = socket_response(socket);
    socket.write(headers + body);
    return response;
  }
  const oversized = `Idempotency-Key: oversized\r\nExpect: 100-continue\r\nContent-Length: ${max_body_bytes + 1}\r\n\r\n`;
  const denied = await raw(base + oversized);
  assert.match(denied, /^HTTP\/1.1 401/);
  assert.doesNotMatch(denied, /100 Continue/);
  const over = await raw(with_auth + oversized);
  assert.match(over, /^HTTP\/1.1 413/);
  assert.doesNotMatch(over, /100 Continue/);
  const chunk = "x".repeat(max_body_bytes + 1);
  assert.match(await raw(`${with_auth}Idempotency-Key: chunked\r\nTransfer-Encoding: chunked\r\n\r\n`,
    `${chunk.length.toString(16)}\r\n${chunk}\r\n0\r\n\r\n`), /^HTTP\/1.1 413/);
  assert.match(await raw(`${base}x-long: ${"x".repeat(9000)}\r\n\r\n`), /^HTTP\/1.1 431/);
  assert.match(await raw(`${base}x-incomplete: `), /^HTTP\/1.1 408/);
  const slow = createConnection(f.port, "127.0.0.1");
  const timed_out = socket_response(slow);
  // Leave one tick before Core's 3 s deadline. A delayed write after its FIN can reset the response.
  const drip_ms = 80;
  const stop_writing_at = performance.now() + 3000 - drip_ms;
  slow.write(`${with_auth}Idempotency-Key: slow\r\nContent-Length: 100\r\n\r\n`);
  const drip = setInterval(() => {
    if (!slow.destroyed && performance.now() < stop_writing_at) slow.write(" ");
  }, drip_ms);
  try {
    const response = await timed_out;
    assert.match(response, /^HTTP\/1.1 408/);
    assert.deepEqual(JSON.parse(response.split("\r\n\r\n")[1]!), { schema_version: 1, error: { code: "REQUEST_TIMEOUT" } });
  } finally {
    clearInterval(drip);
    slow.destroy();
  }
  const cut = createConnection(f.port, "127.0.0.1");
  await once(cut, "connect");
  const cut_closed = once(cut, "close");
  cut.write(`${with_auth}Idempotency-Key: cut\r\nContent-Length: 90\r\n\r\n{"text":"cut`, () => cut.destroy());
  await cut_closed;
  assert.equal((await f.api("/v1/health", { authorized: false })).status, 401);
  using sql = new DatabaseSync(f.db, { readOnly: true });
  assert.equal(sql.prepare("SELECT count(*) AS n FROM inbox_events").get()?.n, 0);
  const payload = '{"text":"valid"}'.padEnd(max_body_bytes, " ");
  assert.match(await raw(`${with_auth}Idempotency-Key: exact-limit\r\nContent-Length: ${payload.length}\r\nConnection: close\r\n\r\n`,
    payload), /^HTTP\/1.1 201/);
});

test("loopback replay confirms 100 authorized and rejects 100 unauthorized, then recovers every receipt", { timeout: 20_000 }, async (t) => {
  const f = await create_core_fixture_for_tests(t);
  const running = await f.start();
  const begin = performance.now();
  const latencies: number[] = [];
  const accepted = new Map<string, unknown>();
  for (let batch = 0; batch < 10; batch++) {
    await Promise.all(Array.from({ length: 20 }, async (_, i) => {
      const authorized = i < 10;
      const id = `replay-${batch}-${i}`;
      const start = performance.now();
      const response = await f.api("/v1/messages", { method: "POST", body: { text: "synthetic" }, id, authorized });
      const result = await response.json();
      assert.equal(response.status, authorized ? 201 : 401);
      if (authorized) { accepted.set(id, result); latencies.push(performance.now() - start); }
      else assert.deepEqual(result, { schema_version: 1, error: { code: "UNAUTHORIZED" } });
    }));
  }
  const elapsed = performance.now() - begin;
  running.child.kill("SIGKILL");
  assert.equal((await running.finished).signal, "SIGKILL");
  await f.start();
  for (const [id, receipt] of accepted) {
    const response = await f.api(`/v1/receipts/${id}`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), receipt);
  }
  assert.equal(accepted.size, 100);
  using sql = new DatabaseSync(f.db, { readOnly: true });
  assert.equal(sql.prepare("SELECT count(*) AS n FROM inbox_events").get()?.n, 100);
  assert.equal(sql.prepare("SELECT count(*) AS n FROM jobs").get()?.n, 1);
  latencies.sort((a, b) => a - b);
  t.diagnostic(JSON.stringify({ accepted: 100, denied: 100, recovered: 100,
    replay_ms: Math.round(elapsed), p50_confirm_ms: ((Number(latencies[49]) + Number(latencies[50])) / 2).toFixed(2) }));
});

test("a disconnected client can recover a committed receipt and a cancelled SQLite write stays absent", { timeout: 12_000 }, async (t) => {
  const f = await create_core_fixture_for_tests(t);
  await f.start();
  const forwarded = Promise.withResolvers<unknown>();
  const proxy = createServer(async (_req, res) => {
    try {
      const upstream = await f.api("/v1/messages", { method: "POST", id: "lost-http-response", body: { text: "synthetic" } });
      assert.equal(upstream.status, 201);
      forwarded.resolve(await upstream.json());
    } catch (error) {
      forwarded.reject(error);
    } finally {
      res.destroy();
    }
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  t.after(async () => {
    proxy.closeAllConnections();
    await new Promise<void>((resolve) => proxy.close(() => resolve()));
  });
  const address = proxy.address();
  assert.ok(address && typeof address !== "string");
  await assert.rejects(fetch(`http://127.0.0.1:${address.port}`, { method: "POST", signal: AbortSignal.timeout(5000) }));
  const receipt = await forwarded.promise;
  assert.deepEqual(await (await f.api("/v1/receipts/lost-http-response")).json(), receipt);
  assert.deepEqual(await (await f.api("/v1/messages", {
    method: "POST", id: "lost-http-response", body: { text: "synthetic" },
  })).json(), receipt);

  using writer = new DatabaseSync(f.db, { timeout: 1000 });
  writer.exec("BEGIN IMMEDIATE");
  try {
    const socket = createConnection(f.port, "127.0.0.1");
    await once(socket, "connect");
    const closed = once(socket, "close");
    const body = '{"text":"synthetic"}';
    socket.write(`POST /v1/messages HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${f.token}\r\n`
      + `Idempotency-Key: cancelled-write\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n${body}`);
    await setTimeout(150);
    socket.destroy();
    await closed;
    await setTimeout(50);
  } finally {
    writer.exec("ROLLBACK");
  }
  const cancelled = await f.api("/v1/receipts/cancelled-write");
  assert.equal(cancelled.status, 404);
  assert.equal(writer.prepare("SELECT count(*) AS n FROM inbox_events").get()?.n, 1);
});

test("a second core cannot take over the same database until the original exits", { timeout: 12_000 }, async (t) => {
  const f = await create_core_fixture_for_tests(t);
  const first = await f.start();
  const second = await f.launch({ API_AUTH_TOKEN: undefined }).finished;
  assert.equal(second.status, 1);
  assert.match(second.stderr, /core: service unavailable/);
  first.child.kill("SIGTERM");
  assert.equal((await first.finished).status, 0);
  await f.start();
});

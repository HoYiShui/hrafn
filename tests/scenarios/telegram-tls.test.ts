import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer as create_https_server } from "node:https";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout } from "node:timers/promises";
import { create_telegram_client } from "../../src/adapters/telegram/client.js";

const post = { chat_id: 42, text: "offline TLS test" };
const receipt = { message_id: 1 };

type Connection = "reset" | "stall" | "tls";

async function start_telegram_tls_for_tests(t: TestContext, options: {
  connections?: Connection[];
  response?: "drop" | "redirect";
  san?: string;
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), "hrafn-tls-"));
  const key_file = join(dir, "key.pem");
  const cert_file = join(dir, "cert.pem");
  const credentials = (() => {
    try {
      execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256",
        "-nodes", "-days", "1", "-subj", "/CN=telegram-tls-test",
        "-addext", `subjectAltName=${options.san ?? "IP:127.0.0.1"}`,
        "-keyout", key_file, "-out", cert_file], { stdio: "ignore" });
      return { key: readFileSync(key_file), cert: readFileSync(cert_file) };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  })();
  const sockets = new Set<Socket>();
  const requests: { method: string | undefined; body: unknown }[] = [];
  const counts = { attempts: 0, resets: 0, handshakes: 0, http_requests: 0 };
  const tls_server = create_https_server(credentials, async (request, response) => {
    counts.http_requests++;
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk);
      requests.push({ method: request.method, body: JSON.parse(Buffer.concat(chunks).toString()) });
      if (options.response === "drop") {
        response.destroy();
      } else if (options.response === "redirect" && requests.length === 1) {
        response.writeHead(307, { Location: "/redirected" }).end();
      } else {
        response.end(JSON.stringify({ ok: true, result: receipt }));
      }
    } catch {
      response.destroy();
    }
  });
  tls_server.on("secureConnection", () => { counts.handshakes++; });
  const server = createServer((socket) => {
    const connection = options.connections?.[counts.attempts] ?? "tls";
    counts.attempts++;
    sockets.add(socket);
    socket.on("error", () => {});
    socket.once("close", () => { sockets.delete(socket); });
    if (connection === "reset") {
      counts.resets++;
      socket.resetAndDestroy();
    } else if (connection === "stall") {
      socket.resume();
    } else {
      tls_server.emit("connection", socket);
    }
  });
  server.listen(0, "127.0.0.1");
  t.after(async () => {
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    for (const socket of sockets) socket.destroy();
    await closed;
  });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const origin = `https://127.0.0.1:${address.port}`;
  return { server, sockets, requests, counts, client: (trust = true) =>
    create_telegram_client("synthetic", origin, trust ? { ca: credentials.cert } : undefined) };
}

test("Telegram reconnects after three pre-TLS resets and sends one complete POST", { timeout: 15_000 }, async (t) => {
  const fixture = await start_telegram_tls_for_tests(t, { connections: ["reset", "reset", "reset"] });
  const client = fixture.client();
  const signal = new AbortController().signal;
  assert.deepEqual(await client.request("sendMessage", post, signal), { kind: "ok", value: receipt });
  assert.deepEqual(fixture.counts, { attempts: 4, resets: 3, handshakes: 1, http_requests: 1 });
  assert.deepEqual(fixture.requests, [{ method: "POST", body: post }]);
  assert.deepEqual(await client.request("sendMessage", post, signal), { kind: "ok", value: receipt });
  assert.deepEqual(fixture.counts, { attempts: 4, resets: 3, handshakes: 1, http_requests: 2 });
  assert.deepEqual(fixture.requests, Array(2).fill({ method: "POST", body: post }));
});

test("Telegram stops after four pre-TLS resets with no POST", { timeout: 15_000 }, async (t) => {
  const fixture = await start_telegram_tls_for_tests(t, { connections: Array<Connection>(4).fill("reset") });
  assert.deepEqual(await fixture.client().request("sendMessage", post, new AbortController().signal), { kind: "unknown" });
  assert.deepEqual(fixture.counts, { attempts: 4, resets: 4, handshakes: 0, http_requests: 0 });
  assert.deepEqual(fixture.requests, []);
});

test("Telegram bounds four stalled TLS handshakes within 15 seconds", { timeout: 15_000 }, async (t) => {
  const fixture = await start_telegram_tls_for_tests(t, { connections: Array<Connection>(4).fill("stall") });
  const start = performance.now();
  assert.deepEqual(await fixture.client().request("sendMessage", post, new AbortController().signal), { kind: "unknown" });
  const elapsed = performance.now() - start;
  assert.ok(elapsed >= 10_000 && elapsed < 15_000, `TLS handshake budget took ${Math.round(elapsed)} ms`);
  assert.deepEqual(fixture.counts, { attempts: 4, resets: 0, handshakes: 0, http_requests: 0 });
  assert.deepEqual(fixture.requests, []);
});

test("Telegram returns unknown when the server drops the receipt after reading the POST", { timeout: 15_000 }, async (t) => {
  const fixture = await start_telegram_tls_for_tests(t, { response: "drop" });
  assert.deepEqual(await fixture.client().request("sendMessage", post, new AbortController().signal), { kind: "unknown" });
  assert.deepEqual(fixture.counts, { attempts: 1, resets: 0, handshakes: 1, http_requests: 1 });
  assert.deepEqual(fixture.requests, [{ method: "POST", body: post }]);
});

test("Telegram cancellation closes a pending handshake and leaves no retries", { timeout: 5000 }, async (t) => {
  const fixture = await start_telegram_tls_for_tests(t, { connections: ["stall"] });
  const abort = new AbortController();
  const pending = fixture.client().request("sendMessage", post, abort.signal);
  const [socket] = await once(fixture.server, "connection");
  const closed = once(socket, "close");
  abort.abort();
  assert.deepEqual(await pending, { kind: "unknown" });
  await closed;
  await setTimeout(750);
  assert.equal(fixture.sockets.size, 0);
  assert.deepEqual(fixture.counts, { attempts: 1, resets: 0, handshakes: 0, http_requests: 0 });
  assert.deepEqual(fixture.requests, []);
});

test("Telegram cancellation during reconnect backoff leaves no retries", { timeout: 5000 }, async (t) => {
  const fixture = await start_telegram_tls_for_tests(t, { connections: ["reset"] });
  const abort = new AbortController();
  const pending = fixture.client().request("sendMessage", post, abort.signal);
  await once(fixture.server, "connection");
  await setTimeout(25);
  abort.abort();
  assert.deepEqual(await pending, { kind: "unknown" });
  await setTimeout(750);
  assert.equal(fixture.sockets.size, 0);
  assert.deepEqual(fixture.counts, { attempts: 1, resets: 1, handshakes: 0, http_requests: 0 });
  assert.deepEqual(fixture.requests, []);
});

test("Telegram rejects an untrusted certificate without retrying", { timeout: 5000 }, async (t) => {
  const fixture = await start_telegram_tls_for_tests(t);
  assert.deepEqual(await fixture.client(false).request("sendMessage", post, new AbortController().signal), { kind: "unknown" });
  assert.equal(fixture.counts.attempts, 1);
  assert.equal(fixture.counts.http_requests, 0);
  assert.deepEqual(fixture.requests, []);
});

test("Telegram rejects a trusted certificate for the wrong host without retrying", { timeout: 5000 }, async (t) => {
  const fixture = await start_telegram_tls_for_tests(t, { san: "DNS:telegram-tls-test.invalid" });
  assert.deepEqual(await fixture.client().request("sendMessage", post, new AbortController().signal), { kind: "unknown" });
  assert.equal(fixture.counts.attempts, 1);
  assert.equal(fixture.counts.http_requests, 0);
  assert.deepEqual(fixture.requests, []);
});

test("Telegram does not follow a redirect after the POST", { timeout: 5000 }, async (t) => {
  const fixture = await start_telegram_tls_for_tests(t, { response: "redirect" });
  assert.deepEqual(await fixture.client().request("sendMessage", post, new AbortController().signal), { kind: "unknown" });
  assert.deepEqual(fixture.counts, { attempts: 1, resets: 0, handshakes: 1, http_requests: 1 });
  assert.deepEqual(fixture.requests, [{ method: "POST", body: post }]);
});

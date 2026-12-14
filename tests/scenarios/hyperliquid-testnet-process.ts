import assert from "node:assert/strict";

const fixture = process.env.HL_TESTNET_FIXTURE_URL;
assert.match(fixture ?? "", /^http:\/\/127\.0\.0\.1:\d{1,5}$/u);
const system_fetch = globalThis.fetch;
globalThis.fetch = (async (input, init) => {
  const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
  if (url.protocol === "http:" && url.hostname === "127.0.0.1") return system_fetch(input, init);
  assert.equal(init?.redirect, "error");
  if (url.origin === "https://api.hyperliquid.xyz") {
    assert.equal(url.pathname, "/info");
    assert.equal(init?.method, "POST");
    assert.equal(init.credentials, "omit");
    assert.deepEqual(init.headers, { "content-type": "application/json" });
    return system_fetch(`${fixture}/mainnet/info`, init);
  }
  assert.equal(url.origin, "https://api.hyperliquid-testnet.xyz");
  assert.ok(url.pathname === "/info" || url.pathname === "/exchange");
  if (url.pathname === "/exchange" && process.env.HL_TESTNET_FIXTURE_PAUSE_BEFORE_REQUEST === "true") {
    process.stdout.write("testnet_before_request\n");
    return new Promise<Response>(() => {});
  }
  const response = await system_fetch(`${fixture}${url.pathname}`, init);
  Object.defineProperty(response, "url", { value: url.href });
  return response;
}) satisfies typeof fetch;

await import("../../src/bootstrap/role-process.js");

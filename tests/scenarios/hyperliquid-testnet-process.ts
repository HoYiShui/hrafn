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

if (process.env.HL_C3_FIXTURE_CORE === "true") {
  const { parse_role_config_for_startup } = await import("../../src/bootstrap/config.js");
  const { start_core } = await import("../../src/bootstrap/core.js");
  const config = parse_role_config_for_startup("core", process.env);
  if (config.kind !== "ok" || config.value.kind !== "core") throw new Error("Invalid C3 fixture config");
  const port = Number(new URL(fixture!).port);
  await start_core(config.value, { accounts: [], hyperliquid_target: network => {
    assert.equal(network, "TESTNET");
    return { kind: "replay", port };
  } }, undefined, process.env.HL_C3_FIXTURE_PERMISSIONS === "true" ? async (scope, signal) => {
    const response = await globalThis.fetch(`${fixture}/permissions`, { method: "POST", body: JSON.stringify(scope), signal });
    assert.equal(response.status, 200);
    return response.json();
  } : undefined);
} else await import("../../src/bootstrap/role-process.js");

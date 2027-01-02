import assert from "node:assert/strict";
import { start_core } from "../../src/bootstrap/core.js";
import { parse_role_config } from "../../src/bootstrap/config.js";

const port = process.env.HL_MARKET_FIXTURE_PORT;
assert.match(port ?? "", /^\d+$/);
const fetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.protocol === "http:" && url.hostname === "127.0.0.1") return fetch(input, init);
  assert.equal(url.href, "https://api.hyperliquid.xyz/info");
  assert.equal(init?.method, "POST");
  assert.equal(init?.redirect, "error");
  assert.equal(init?.credentials, "omit");
  assert.deepEqual(init?.headers, { "content-type": "application/json" });
  return fetch(`http://127.0.0.1:${port}/info`, init);
};

const config = parse_role_config("core", process.env);
assert.ok(config.kind === "ok" && config.value.kind === "core");
await start_core(config.value, undefined, undefined, undefined, "minute");

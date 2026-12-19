import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { seed_model_for_tests } from "./model-fixture.js";
import { create_core_fixture_for_tests } from "./core-fixture.js";

const path = "/v1/config/status/model";
const args = ["config", "status", "model"];
const status = {
  schema_version: 1, kind: "model_config_status", resource: "global_messages_model", owner_role: "core",
  version: 0, effective_version: 0, selection: null, parameters: null,
  state: "unavailable", failure_reason: "NO_MODEL_SELECTED",
};

test("model status CLI validates Core's synchronous response", { timeout: 30000 }, async t => {
  const core = await create_core_fixture_for_tests(t);
  let body: object = status;
  const server = createServer((request, response) => {
    assert.equal(request.method, "GET");
    assert.equal(request.url, path);
    assert.equal(request.headers["x-hrafn-model-status"], undefined);
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify(body));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise<void>(done => {
    server.close(() => done());
    server.closeAllConnections();
  }));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const env = { CONFIG_AUTH_TOKEN: randomUUID(), API_PORT: String(address.port) };
  const current = await core.cli(args, "", env);
  assert.equal(current.status, 0, current.stderr);
  assert.deepEqual(JSON.parse(current.stdout), status);

  const { selection: _selection, ...incomplete } = status;
  for (const malformed of [incomplete, { ...status, apply_state: "pending" }, { ...status, schema_version: 2 }]) {
    body = malformed;
    const result = await core.cli(args, "", env);
    assert.equal(result.status, 11, result.stderr);
    assert.equal(result.stdout, "");
    assert.equal(JSON.parse(result.stderr).error.code, "API_UNAVAILABLE");
  }
});

test("a migrated reference keeps the original omitted output limit dispatchable", async t => {
  const core = await create_core_fixture_for_tests(t);
  const env = { CONFIG_AUTH_TOKEN: randomUUID() };
  seed_model_for_tests(core.db, { TEST_MODEL: "legacy", TEST_MODEL_URL: "http://127.0.0.1:8100", TEST_MODEL_KEY: randomUUID() });
  await core.start(env);
  const result = await core.cli(args, "", env);
  assert.equal(result.status, 0);
  const status = JSON.parse(result.stdout);
  assert.equal(status.state, "ready_for_new_runs");
  assert.equal(status.parameters.max_tokens, null);
});

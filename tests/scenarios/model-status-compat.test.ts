import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { create_core_fixture_for_tests, run_entry_for_tests } from "./core-fixture.js";

const path = "/v1/config/status/model";
const args = ["config", "status", "model"];
const legacy_status = {
  schema_version: 1, kind: "model_config_status", resource: "global_messages_model", owner_role: "agent",
  source: "agent_startup", desired_version: 0, effective_version: null, selection: null,
  state: "unavailable", failure_reason: "AGENT_UNAVAILABLE",
};
const candidate_status = { ...legacy_status, effective_selection: null, apply_state: "startup", apply_failure_reason: null };
const old_root = process.env.HRAFN_TEST_MODEL_STATUS_OLD_TREE;
const old_cli = old_root && resolve(old_root, "src/cli/main.ts");

for (const { name, core_entry, supports_candidate } of [
  { name: "current", core_entry: "src/bootstrap/main.ts", supports_candidate: true },
  { name: "#66", core_entry: old_root && resolve(old_root, "src/bootstrap/main.ts"), supports_candidate: false },
]) {
  test(`model status from ${name} Core serves direct callers and compatible CLI versions`, {
    skip: !core_entry, timeout: 30000,
  }, async t => {
    const core = await create_core_fixture_for_tests(t);
    const management = { CONFIG_AUTH_TOKEN: randomUUID(), TSX_DISABLE_CACHE: "1" };
    await core.start(management, core_entry);
    const expected_candidate = supports_candidate ? candidate_status : legacy_status;

    for (const [header, expected] of [[undefined, legacy_status], ["unknown", legacy_status], ["candidate", expected_candidate]] as const) {
      const response = await fetch(`http://127.0.0.1:${core.port}${path}`, {
        headers: { authorization: `Bearer ${management.CONFIG_AUTH_TOKEN}`, ...(header && { "x-hrafn-model-status": header }) },
        signal: AbortSignal.timeout(4500),
      });
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), expected);
    }

    const current = await core.cli(args, "", management);
    assert.equal(current.status, 0, current.stderr);
    assert.deepEqual(JSON.parse(current.stdout), expected_candidate);
    if (old_cli) {
      const home = dirname(core.db);
      const old = await run_entry_for_tests(old_cli, args, {
        ...management, API_PORT: String(core.port), HOME: home, TMPDIR: home,
      }).finished;
      assert.equal(old.status, 0, old.stderr);
      assert.deepEqual(JSON.parse(old.stdout), legacy_status);
    }
  });
}

test("model status CLI rejects incomplete and mixed responses", { timeout: 30000 }, async t => {
  const core = await create_core_fixture_for_tests(t);
  let body: object;
  let request: { method: string | undefined; url: string | undefined; version: string | string[] | undefined } | undefined;
  const server = createServer((incoming, response) => {
    request = { method: incoming.method, url: incoming.url, version: incoming.headers["x-hrafn-model-status"] };
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify(body));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise<void>((done) => {
    server.close(() => done());
    server.closeAllConnections();
  }));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const env = { CONFIG_AUTH_TOKEN: randomUUID(), API_PORT: String(address.port) };
  const { effective_version: _version, ...without_effective_version } = legacy_status;
  const { apply_failure_reason: _reason, ...without_apply_reason } = candidate_status;

  for (const [label, malformed] of [
    ["missing effective version", without_effective_version],
    ["partially upgraded shape", without_apply_reason],
    ["unknown field", { ...legacy_status, extra: null }],
    ["wrong schema version", { ...candidate_status, schema_version: 2 }],
  ] as const) {
    body = malformed;
    const result = await core.cli(args, "", env);
    assert.deepEqual(request, { method: "GET", url: path, version: "candidate" });
    assert.equal(result.status, 11, label);
    assert.equal(result.stdout, "", label);
    assert.equal(JSON.parse(result.stderr).error.code, "API_UNAVAILABLE", label);
  }
});

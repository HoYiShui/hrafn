import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { z } from "zod";
import { build_role_env } from "../../src/bootstrap/config.js";
import { session_confirmation } from "../../src/contracts/session.js";
import { create_core_fixture_for_tests } from "../scenarios/core-fixture.js";

test("legacy exchange keys are omitted from each role's environment", () => {
  const source = { HRAFN_CONFIG_DIR: "/synthetic/private", HRAFN_HL_READ_REF: randomUUID(), HYPERLIQUID_ACCOUNT_ADDRESS: randomUUID(),
    HYPERLIQUID_NETWORK: "TESTNET", HRAFN_MARKET: "backpack" };
  const legacy = { HRAFN_BP_READ_REF: randomUUID(), BACKPACK_ACCOUNT_ID: randomUUID(),
    BACKPACK_API_KEY: randomUUID(), BACKPACK_API_SECRET: randomUUID(), HYPERLIQUID_AGENT_PRIVATE_KEY: randomUUID(),
    RECONCILER_BACKPACK_API_KEY: randomUUID(), RECONCILER_BACKPACK_API_SECRET: randomUUID(), HRAFN_HL_TESTNET_SIGNING_KEY: randomUUID() };
  const env = { ...source, ...legacy, HRAFN_HL_TESTNET_EXECUTE: "true" };
  assert.deepEqual(build_role_env("core", env), { ...source, HRAFN_HL_TESTNET_EXECUTE: "true" });
  assert.deepEqual(build_role_env("agent", env), {});
  const reconciler = build_role_env("reconciler", env);
  assert.ok(Object.keys(legacy).every(key => !Object.hasOwn(reconciler, key)));
});

test("an authenticated Session can read gaps without creating account facts, granting access or accepting a URL", async t => {
  const f = await create_core_fixture_for_tests(t);
  await f.start();
  const root = "/v1/sessions";
  const create = await f.api(root, { method: "POST", id: randomUUID(), body: { name: "facts" } });
  const id = z.object({ session_ref: z.uuid() }).parse(await create.json()).session_ref;
  const path = `${root}/${id}/facts`;
  assert.equal((await f.api(path, { authorized: false })).status, 401);
  assert.equal((await f.api(`${path}?url=http://127.0.0.1`)).status, 400);
  assert.equal((await f.api(`${path}?account_ref=demo-open`)).status, 400);
  assert.equal((await f.api(`${root}/${randomUUID()}/facts`)).status, 404);
  const query = await f.cli(["facts", id, "--refresh"]);
  assert.equal(query.status, 0, query.stderr);
  const response = JSON.parse(query.stdout);
  assert.deepEqual(response.account, { status: "unknown", reason: "no_active_binding" });
  assert.deepEqual(response.market, { status: "unknown", reason: "not_configured" });
  const draft = await f.api(`${root}/${id}`, { method: "POST", id: randomUUID(), body: { kind: "account_bind", account_ref: "demo-open" } });
  const { approve } = z.object({ approve: session_confirmation }).parse(await draft.json());
  const approval = await f.api(`${root}/${id}`, { method: "POST", id: randomUUID(), body: approve });
  assert.equal(approval.status, 200);
  const refresh = await f.api(`${path}?refresh=1`);
  assert.equal(refresh.status, 200);
  assert.deepEqual(z.object({ account: z.unknown() }).parse(await refresh.json()).account, { status: "unknown", reason: "no_read_authorization" });
  using audit = new DatabaseSync(f.db, { readOnly: true });
  assert.equal(audit.prepare("SELECT count(*) n FROM context_records WHERE kind='observation' AND source<>'synthetic'").get()?.n, 0);
});

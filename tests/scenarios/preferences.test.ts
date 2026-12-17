import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { z } from "zod";
import { preference_receipt, preference_state } from "../../src/contracts/preferences.js";
import { database_operations } from "../../src/store/db-operations.js";
import { create_core_fixture_for_tests, reserve_port_for_tests } from "./core-fixture.js";

const global_path = "/v1/preferences/global";
const state_response = preference_state.extend({ schema_version: z.literal(1) });
const receipt_response = preference_receipt.extend({ schema_version: z.literal(1) });
const change = { action: "set", key: "language", value: "fr-FR", expected_version: 0, confirmed: true } as const;

function request(port: number, path: string, token?: string, body?: unknown, id?: string) {
  return fetch(`http://127.0.0.1:${port}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { ...(token && { Authorization: `Bearer ${token}` }), ...(id && { "Idempotency-Key": id }),
      ...(body !== undefined && { "Content-Type": "application/json" }) },
    ...(body !== undefined && { body: typeof body === "string" ? body : JSON.stringify(body) }),
    signal: AbortSignal.timeout(6000),
  });
}

async function assert_http_error(response: Response, status: number, code: string) {
  assert.equal(response.status, status);
  assert.deepEqual(await response.json(), { schema_version: 1, error: { code } });
}

test("the real CLI resolves defaults, overrides and inheritance and recovers a write after core restarts", { timeout: 45_000 }, async t => {
  const f = await create_core_fixture_for_tests(t);
  const token = randomUUID();
  const env = { CONFIG_AUTH_TOKEN: token };
  const running = await f.start(env);
  const create = await f.api("/v1/sessions", { method: "POST", id: "create", body: { name: "Synthetic preferences" } });
  assert.equal(create.status, 200);
  const { session_ref } = z.object({ session_ref: z.uuid() }).parse(await create.json());
  const session = `session:${session_ref}`;
  const cli = async (args: string[], status = 0, code?: string) => {
    const result = await f.cli(["preferences", ...args], "", env);
    assert.equal((result.stdout + result.stderr).includes(token), false);
    assert.equal(result.status, status, result.stderr);
    if (status !== 0) {
      assert.equal(result.stdout, "");
      assert.deepEqual(JSON.parse(result.stderr), { schema_version: 1, error: { code } });
      return;
    }
    assert.equal(result.stderr, "");
    return JSON.parse(result.stdout);
  };
  const initial = await cli([session]);
  assert.deepEqual(initial, { schema_version: 1, kind: "preferences", scope: { kind: "session", session_ref }, version: 0, global_version: 0,
    explicit: { language: null, timezone: null }, effective: {
      language: { source: "default", value: "auto", source_version: 0 },
      timezone: { source: "default", value: "Asia/Shanghai", source_version: 0 },
    } });
  const set = ["global", "set", "language", "fr-FR", "--expected-version", "0", "--request-id", "global-language", "--confirm"];
  await cli(set.slice(0, -1), 2, "INVALID_ARGUMENTS");
  const receipt = await cli(set);
  assert.deepEqual(receipt, { schema_version: 1, kind: "applied", scope: { kind: "global" }, version: 1 });
  const inherited = await cli([session]);
  assert.equal(inherited.version, 0);
  assert.equal(inherited.global_version, 1);
  assert.deepEqual(inherited.effective.language, { source: "global", value: "fr-FR", source_version: 1 });
  assert.equal((await cli([session, "set", "language", "ja", "--expected-version", "0", "--request-id", "local-language", "--confirm"])).version, 1);
  const overridden = await cli([session]);
  assert.deepEqual(overridden.effective.language, { source: "session", value: "ja", source_version: 1 });
  assert.equal(overridden.explicit.language, "ja");
  const second = await f.api("/v1/sessions", { method: "POST", id: "create-second", body: { name: "Synthetic inheritor" } });
  assert.equal(second.status, 200);
  const second_ref = z.object({ session_ref: z.uuid() }).parse(await second.json()).session_ref;
  const second_path = `/v1/preferences/session/${second_ref}`;
  const changed_global = await request(f.port, global_path, token, { ...change, value: "de", expected_version: 1 }, "global-next");
  assert.equal(changed_global.status, 200);
  const direct_state = await request(f.port, second_path, token);
  assert.equal(direct_state.status, 200);
  const following = state_response.parse(await direct_state.json());
  assert.deepEqual(await cli([`session:${second_ref}`]), following);
  assert.equal(following.version, 0);
  assert.equal(following.global_version, 2);
  assert.deepEqual(following.effective.language, { source: "global", value: "de", source_version: 2 });
  const still_overridden = await cli([session]);
  assert.equal(still_overridden.version, 1);
  assert.equal(still_overridden.global_version, 2);
  assert.deepEqual(still_overridden.effective.language, overridden.effective.language);
  await cli([session, "clear", "language", "--expected-version", "0", "--request-id", "clear", "--confirm"], 10, "REVISION_CONFLICT");
  assert.equal((await cli([session, "clear", "language", "--expected-version", "1", "--request-id", "clear", "--confirm"])).version, 2);
  assert.deepEqual((await cli([session])).effective.language, following.effective.language);
  await cli(["global", "clear", "language", "--expected-version", "2", "--request-id", "clear-global", "--confirm"]);
  assert.deepEqual((await cli([session])).effective.language, initial.effective.language);
  running.child.kill("SIGTERM");
  const stopped = await running.finished;
  assert.equal(stopped.status, 0, stopped.stderr);
  assert.equal((stopped.stdout + stopped.stderr).includes(token), false);
  await f.start(env);
  assert.deepEqual(await cli(set), receipt);
  assert.equal((await cli(["global"])).version, 3);
  for (const selector of [session, `session:${second_ref}`]) {
    assert.deepEqual((await cli([selector])).effective.language, initial.effective.language);
  }
  await cli(set.map(arg => arg === "fr-FR" ? "de" : arg), 10, "IDEMPOTENCY_CONFLICT");
  using sql = new DatabaseSync(f.db, { readOnly: true });
  assert.equal(sql.prepare("SELECT count(*) AS n FROM preference_requests").get()?.n, 5);
  assert.deepEqual({ ...sql.prepare("SELECT version, language FROM preferences WHERE session_id = ?").get(session_ref) },
    { version: 2, language: null });
});

test("management authorization is opt-in and isolated from both ordinary and tool credentials", { timeout: 30_000 }, async t => {
  const f = await create_core_fixture_for_tests(t);
  const management = randomUUID();
  const tools = randomUUID();
  const tool_port = await reserve_port_for_tests();
  const disabled = await f.start();
  await assert_http_error(await request(f.port, global_path, management), 401, "UNAUTHORIZED");
  await assert_http_error(await request(f.port, global_path, f.token, change, "denied"), 401, "UNAUTHORIZED");
  const missing_config = await f.cli(["preferences", "global"]);
  assert.equal(missing_config.status, 7);
  assert.deepEqual(JSON.parse(missing_config.stderr), { schema_version: 1, error: { code: "API_CONFIG" } });
  disabled.child.kill("SIGTERM");
  assert.equal((await disabled.finished).status, 0);
  await f.start({ API_AUTH_TOKEN: undefined, CONFIG_AUTH_TOKEN: management, TOOL_RUNTIME_PORT: String(tool_port), TOOL_RUNTIME_TOKEN: tools });
  for (const token of [undefined, f.token, tools]) {
    await assert_http_error(await request(f.port, global_path, token), 401, "UNAUTHORIZED");
    await assert_http_error(await request(f.port, global_path, token, change, "denied"), 401, "UNAUTHORIZED");
  }
  await assert_http_error(await request(f.port, "/v1/health", management), 401, "UNAUTHORIZED");
  await assert_http_error(await request(tool_port, global_path, tools, change, "denied"), 401, "UNAUTHORIZED");
  await assert_http_error(await request(tool_port, "/v1/tools", management, {}), 401, "UNAUTHORIZED");
  const allowed = await request(f.port, global_path, management);
  assert.equal(allowed.status, 200);
  const text = await allowed.text();
  assert.equal(JSON.parse(text).version, 0);
  for (const token of [management, tools, f.token]) assert.equal(text.includes(token), false);
  for (const name of ["get_preferences", "update_preference"]) assert.equal(Object.hasOwn(database_operations, name), false);
});

test("HTTP validates the write contract and admits one writer per scope version", { timeout: 25_000 }, async t => {
  const f = await create_core_fixture_for_tests(t);
  const management = randomUUID();
  await f.start({ CONFIG_AUTH_TOKEN: management });
  const read = (path = global_path) => request(f.port, path, management);
  const write = (body: unknown, id?: string, path = global_path) => request(f.port, path, management, body, id);
  const create = await f.api("/v1/sessions", { method: "POST", id: "archive-fixture", body: { name: "Synthetic Session" } });
  assert.equal(create.status, 200);
  const { session_ref } = z.object({ session_ref: z.uuid() }).parse(await create.json());
  const session_path = `/v1/preferences/session/${session_ref}`;
  using sql = new DatabaseSync(f.db, { timeout: 1000 });
  const activity = sql.prepare("SELECT (SELECT count(*) FROM inbox_events) AS inbox, (SELECT count(*) FROM agent_runs) AS runs");
  const before = activity.get();
  await assert_http_error(await read("/v1/preferences/session/invalid"), 400, "INVALID_SCOPE");
  const missing_path = `/v1/preferences/session/${randomUUID()}`;
  await assert_http_error(await read(missing_path), 404, "NOT_FOUND");
  await assert_http_error(await write(change, "missing", missing_path), 404, "NOT_FOUND");
  await assert_http_error(await read(`${global_path}?scope=session`), 400, "INVALID_QUERY");
  await assert_http_error(await write(change), 400, "INVALID_REQUEST_ID");
  await assert_http_error(await write(change, ".."), 400, "INVALID_REQUEST_ID");
  await assert_http_error(await write('{"confirmed":true,"confirmed":false}', "duplicate-key"), 400, "INVALID_JSON");
  for (const invalid of [
    { ...change, confirmed: undefined }, { ...change, confirmed: false }, { ...change, expected_version: undefined },
    { ...change, expected_version: -1 }, { ...change, expected_version: Number.MAX_SAFE_INTEGER + 1 },
    { ...change, key: "model" }, { ...change, scope: { kind: "global" } }, { ...change, telegram: true },
    { ...change, value: "bad locale" }, { ...change, key: "timezone", value: "Mars/Olympus" },
    { ...change, key: "timezone", value: "+09:00" }, { ...change, action: "clear" },
  ]) await assert_http_error(await write(invalid, "reusable"), 400, "INVALID_PREFERENCE_CHANGE");
  const valid_change = { ...change, key: "timezone", value: "Europe/Paris" };
  const results = await Promise.all([write(valid_change, "reusable"), write(valid_change, "other")]);
  assert.deepEqual(results.map(result => result.status).sort(), [200, 409]);
  const winner = results[0]?.status === 200 ? "reusable" : "other";
  const accepted = results.find(result => result.status === 200);
  const stale = results.find(result => result.status === 409);
  assert.ok(accepted && stale);
  assert.equal(receipt_response.parse(await accepted.json()).version, 1);
  await assert_http_error(stale, 409, "REVISION_CONFLICT");
  await assert_http_error(await write(valid_change, winner, session_path), 409, "IDEMPOTENCY_CONFLICT");
  const applied = await write({ ...valid_change, value: "UTC" }, "session-timezone", session_path);
  assert.equal(applied.status, 200);
  const state = state_response.parse(await (await read(session_path)).json());
  assert.deepEqual(state.effective.timezone, { value: "UTC", source: "session", source_version: 1 });
  sql.prepare("UPDATE trading_sessions SET status = 'archived', archived_at = created_at WHERE id = ?").run(session_ref);
  await assert_http_error(await read(session_path), 409, "SESSION_ARCHIVED");
  await assert_http_error(await write({ ...valid_change, value: "UTC" }, "session-timezone", session_path), 409, "SESSION_ARCHIVED");
  await assert_http_error(await write({ ...valid_change, expected_version: 1 }, "archived", session_path), 409, "SESSION_ARCHIVED");
  assert.equal(sql.prepare("SELECT count(*) AS n FROM preference_requests").get()?.n, 2);
  assert.deepEqual(activity.get(), before);
});

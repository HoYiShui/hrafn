import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { get_config_directory, open_private_json } from "../../src/config/private-json.js";
import { create_core_fixture_for_tests, reserve_port_for_tests, run_entry_for_tests, wait_for_for_tests } from "./core-fixture.js";

test("private configuration follows the host and rejects shared files and links", async t => {
  const core = await create_core_fixture_for_tests(t);
  const HOME = dirname(core.db);
  const directory = join(HOME, "server");
  const env = { HOME, XDG_CONFIG_HOME: join(HOME, "xdg") };
  assert.equal(get_config_directory(env, "linux"), join(HOME, "xdg/hrafn"));
  assert.equal(get_config_directory({ HOME, XDG_CONFIG_HOME: "relative" }, "linux"), join(HOME, ".config/hrafn"));
  assert.equal(get_config_directory(env, "darwin"), join(HOME, "Library/Application Support/Hrafn"));
  assert.equal(get_config_directory({ ...env, HRAFN_CONFIG_DIR: directory }, "darwin"), directory);
  const files = open_private_json(directory, "provider");
  const path = join(directory, "provider", "sample.json");
  assert.throws(() => files.create("../escape", {}));
  files.create("sample", { value: 1 });
  assert.throws(() => files.create("sample", {}));
  assert.equal(lstatSync(directory).mode & 0o777, 0o700);
  assert.equal(lstatSync(dirname(path)).mode & 0o777, 0o700);
  assert.equal(lstatSync(path).mode & 0o777, 0o600);
  const link = join(directory, "link");
  linkSync(path, link);
  assert.throws(() => files.get("sample"));
  unlinkSync(link);
  chmodSync(path, 0o640);
  assert.throws(() => files.get("sample"));
  assert.throws(() => files.update("sample", {}));
  chmodSync(path, 0o600);
  writeFileSync(path, '{"duplicate":1,"duplicate":2}');
  assert.throws(() => files.get("sample"));
  unlinkSync(path);
  symlinkSync(core.db, path);
  assert.throws(() => files.get("sample"));
  assert.throws(() => files.delete("sample"));
  mkdirSync(join(directory, "other"), { mode: 0o700 });
  symlinkSync(join(directory, "other"), join(directory, "exchange"));
  assert.throws(() => open_private_json(directory, "exchange").create("sample", {}));
  chmodSync(directory, 0o755);
  assert.throws(() => files.list());
});

async function start_management_for_tests(t: TestContext) {
  const f = await create_core_fixture_for_tests(t);
  const management = { CONFIG_AUTH_TOKEN: randomUUID() };
  const tools = { TOOL_RUNTIME_TOKEN: randomUUID(), TOOL_RUNTIME_PORT: String(await reserve_port_for_tests()) };
  const secrets: string[] = [management.CONFIG_AUTH_TOKEN, tools.TOOL_RUNTIME_TOKEN, f.token];
  const core = await f.start({ ...management, ...tools });
  function check(output: string | Buffer) {
    assert.ok(!secrets.some(secret => output.includes(secret)), "private value in public output");
  }
  async function cli(args: string[], value?: object | string, expected = 0) {
    const stdin = typeof value === "string" ? value : value && JSON.stringify(value);
    const result = await f.cli(stdin ? [...args, "--stdin"] : args, stdin, management);
    check(result.stdout + result.stderr);
    assert.equal(result.status, expected, args.join(" "));
    assert.equal(expected ? result.stdout : result.stderr, "");
    const receipt = JSON.parse(expected ? result.stderr : result.stdout);
    assert.equal(receipt.schema_version, 1);
    if (expected) assert.ok(receipt.error.code);
    return receipt;
  }
  t.after(async () => {
    for (const suffix of ["", "-wal", "-shm"]) if (existsSync(f.db + suffix)) check(readFileSync(f.db + suffix));
    core.child.kill("SIGTERM");
    const result = await core.finished;
    check(result.stdout + result.stderr);
  });
  return { ...f, tools, secrets, check, cli };
}

test("only management can add, inspect, update, rotate and delete business credentials", { timeout: 60000 }, async t => {
  const f = await start_management_for_tests(t);
  const pair = () => ({ api_key: randomBytes(32).toString("base64"), api_secret: randomBytes(32).toString("base64") });
  const original = pair();
  const replacement = pair();
  const token = "123:" + randomUUID();
  const rotated = "123:" + randomUUID();
  f.secrets.push(...Object.values(original), ...Object.values(replacement), token, rotated);
  const action = { purpose: "telegram", action: "list" };
  const path = "/v1/config/credentials";
  assert.equal((await f.api(path, { method: "POST", body: action })).status, 401);
  assert.equal((await fetch(`http://127.0.0.1:${f.port}${path}`, { method: "POST", body: JSON.stringify(action),
    headers: { authorization: "Bearer " + f.tools.TOOL_RUNTIME_TOKEN, "content-type": "application/json" } })).status, 401);
  for (const [purpose, value, next] of [
    ["exchange", { kind: "backpack_read", external_account_id: "synthetic", ...original }, replacement],
    ["telegram", { token }, { token: rotated }],
  ] as const) {
    const cmd = ["credential", purpose];
    const supplied = purpose === "exchange" ? [randomUUID()] : [];
    const added = await f.cli([...cmd, "add", ...supplied], value);
    const id = added.records[0].id;
    assert.match(id, /^[a-f0-9-]{36}$/);
    assert.deepEqual(added.records, [{ id, status: "configured", ...(purpose === "exchange" ?
      { kind: "backpack_read" } : { kind: "telegram", bot_id: "123" }) }]);
    await f.cli([...cmd, "add", id], value, 10);
    assert.deepEqual(await f.cli([...cmd, "list"]), added);
    assert.deepEqual(await f.cli([...cmd, "get", id]), added);
    await f.cli([...cmd, "update", id], purpose === "exchange" ? { external_account_id: "different" } : { token: "456:" + randomUUID() }, 2);
    await f.cli([...cmd, "update", id], value);
    await f.cli([...cmd, "rotate", id], next);
    const record = JSON.parse(readFileSync(join(f.db + ".config", purpose, id + ".json"), "utf8"));
    for (const [field, key] of Object.entries(next)) assert.ok(record[field] === key);
    await f.cli([...cmd, "delete", id], undefined, 2);
    assert.equal((await f.cli([...cmd, "delete", id, "--confirm"])).records[0].status, "deleted");
    await f.cli([...cmd, "get", id], undefined, 9);
    assert.deepEqual((await f.cli([...cmd, "list"])).records, []);
  }
});

test("one Core uses the next key on every call, rejects unbound IPC and contains upstream echoes", { timeout: 60000 }, async t => {
  const f = await start_management_for_tests(t);
  const [initial, denied, echoed, fixed] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()] as const;
  const after_tool = randomUUID();
  f.secrets.push(initial, after_tool, denied, echoed, fixed);
  const model = "magpie/codex/synthetic-model-id";
  const calls: { key: unknown; body: string; url: string | undefined }[] = [];
  const held = Promise.withResolvers<void>();
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const key = req.headers["x-api-key"];
    calls.push({ key, body: Buffer.concat(chunks).toString(), url: req.url });
    const first = calls.length === 1;
    if (first) await Promise.all([held.promise, delay(6000)]);
    if (key === denied) return void res.writeHead(401).end(JSON.stringify({ error: denied }));
    const text = key === echoed || key === "model" ? key : "synthetic answer";
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: "msg_synthetic", type: "message",
      role: "assistant", model, content: first ? [{ type: "tool_use", id: "read", name: "get_health_status", input: {} }]
        : [{ type: "text", text }], stop_reason: first ? "tool_use" : "end_turn", stop_sequence: null,
      usage: { input_tokens: 2, output_tokens: 2 } }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { held.resolve(); server.close(); server.closeAllConnections(); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base_url = `http://127.0.0.1:${address.port}/local`;
  const provider = { api_key: initial, base_url, protocol: "messages", models: [{ model, max_tokens: 512 }], timeout_ms: 15000 };
  await f.cli(["provider", "add", "local"], '{"api_key":"' + initial + '","api_key":"other"}', 2);
  await f.cli(["provider", "add", "local"], { ...provider, base_url: base_url + "/" + initial }, 2);
  await f.cli(["provider", "add", "local"], { ...provider, base_url: "not a URL" }, 2);
  await f.cli(["provider", "add", "local"], provider);
  await f.cli(["provider", "update", "local"], { base_url: base_url + "/changed" }, 2);
  await f.cli(["provider", "update", "local"], { models: [{ model, max_tokens: 256 }] });
  const info = await f.cli(["provider", "get", "local"]);
  assert.deepEqual(info.records, [{ id: "local", kind: "messages", status: "configured", version: 2 }]);
  assert.deepEqual(await f.cli(["credential", "provider", "list"]), info);
  const select = ["model", "use", "local", model];
  const preview = await f.cli([...select, "--dry-run"]);
  await f.cli([...select, "--confirm", "--preview-id", preview.preview_id, "--expected-version",
    String(preview.expected_version), "--request-id", randomUUID()]);
  assert.equal(calls.length, 0);
  const agent = run_entry_for_tests("src/bootstrap/main.ts", ["--roles=agent"], { ...f.tools, HRAFN_DB_PATH: f.db });
  t.after(async () => {
    agent.child.kill("SIGTERM");
    const exit = await agent.finished;
    f.check(exit.stdout + exit.stderr);
  });
  using db = new DatabaseSync(f.db, { readOnly: true, timeout: 1000 });
  for (const key of [initial, denied, echoed, "model", fixed]) {
    const id = randomUUID();
    if (key !== initial) await f.cli(["provider", "rotate", "local"], { api_key: key });
    const submitted = await f.api("/v1/messages", { method: "POST", id, body: { text: "Synthetic question" } });
    assert.equal(submitted.status, 201);
    if (key === initial) {
      await wait_for_for_tests(() => calls.length === 1, 8000);
      const row = db.prepare(`SELECT id AS run_ref, scope_id, lease_owner, claim_generation, lease_expires_at AS lease_expires_at_ms
        FROM agent_runs WHERE status='running'`).get()!;
      const { scope_id, ...rest } = row;
      const claim = { ...rest, scope: { kind: "general", scope_ref: scope_id } };
      const core_instance = readdirSync(dirname(f.db)).find(name => name.includes(".core-"))!.split(".core-")[1];
      const model_call_ref = db.prepare("SELECT id FROM model_calls WHERE status='running'").get()!.id;
      const invocation = { claim, core_instance, model_call_ref };
      for (const [patch, status] of [[{ base_url }, 400], [{ api_key: "forged" }, 400], [{ request_json: "{}" }, 400],
        [{ model_call_ref: randomUUID() }, 403], [{ core_instance: randomUUID() }, 403],
        [{ claim: { ...claim, claim_generation: 999 } }, 403]] as const) {
        const response = await fetch(`http://127.0.0.1:${f.tools.TOOL_RUNTIME_PORT}/v1/model/invoke`, {
          method: "POST", headers: { authorization: "Bearer " + f.tools.TOOL_RUNTIME_TOKEN, "content-type": "application/json" },
          body: JSON.stringify({ ...invocation, ...patch }), signal: AbortSignal.timeout(1500),
        });
        assert.equal(response.status, status);
        f.check(await response.text());
      }
      assert.equal(calls.length, 1);
      await f.cli(["provider", "rotate", "local"], { api_key: after_tool });
      held.resolve();
    }
    await wait_for_for_tests(() => !!db.prepare(`SELECT 1 FROM inbox_events e JOIN agent_runs r ON r.id=e.run_id
      WHERE e.source_event_id=? AND r.status IN ('succeeded','failed')`).get(id), 8000);
    const output = await (await f.api("/v1/results/" + id)).text();
    f.check(output);
    assert.equal(JSON.parse(output).state, key === initial || key === fixed ? "reply" : "failed");
    assert.ok(calls.at(-1)?.key === (key === initial ? after_tool : key));
    if (key === initial) {
      assert.ok(calls[0]?.key === initial);
      assert.equal(calls.length, 2);
      assert.ok(calls[1]?.body.includes("tool_result"));
      assert.equal(db.prepare("SELECT count(*) AS n FROM agent_runs").get()?.n, 1);
    }
  }
  assert.equal(calls.length, 6);
  for (const call of calls) {
    assert.equal(call.url, "/local/v1/messages");
    assert.equal(JSON.parse(call.body).model, model);
    assert.equal(JSON.parse(call.body).max_tokens, 256);
    f.check(call.body);
  }
  await f.cli(["provider", "delete", "local", "--confirm"]);
  assert.deepEqual((await f.cli(["provider", "list"])).records, []);
});

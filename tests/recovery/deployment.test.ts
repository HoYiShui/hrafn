import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempDisposableSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { parseEnv } from "node:util";
import { z } from "zod";
import { build_role_env, parse_role_config_for_startup } from "../../src/bootstrap/config.js";
import { create_core_fixture_for_tests, reserve_port_for_tests, wait_for_for_tests } from "../scenarios/core-fixture.js";
import { chat_id, create_telegram_fixture_for_tests } from "../scenarios/telegram-fixture.js";

const samples = new URL("../../ops/systemd/", import.meta.url);
const receipt = z.object({ kind: z.literal("accepted"), event_ref: z.string(), scope_ref: z.string() });
// Let isolated Core restarts reuse the test runner's TypeScript transforms.
const subprocess_env = { TMPDIR: tmpdir() };

function read_sample_for_tests(name: string) {
  return readFileSync(new URL(name, samples), "utf8");
}

test("offline units use the dispatcher and keep role configuration and activation independent", () => {
  const roles = ["core", "agent", "reconciler"] as const;
  for (const role of roles) {
    const unit = read_sample_for_tests(`hrafn-${role}.service`);
    for (const setting of ["Type=exec", "User=hrafn", "Group=hrafn", "Restart=no", "KillMode=mixed",
      "WorkingDirectory=/opt/hrafn/app", `EnvironmentFile=/etc/hrafn/${role}.env`,
      `ExecStart=/opt/hrafn/node/bin/node --import tsx src/bootstrap/main.ts --roles=${role}`,
      "IPAddressDeny=any", "IPAddressAllow=localhost"]) {
      assert.ok(unit.split("\n").includes(setting), `${role}: missing ${setting}`);
    }
    assert.doesNotMatch(unit, /^(?:Wants=|Requires=|\[Install\])/m);
  }

  const api = randomUUID(), tools = randomUUID(), query = randomUUID();
  const core: NodeJS.ProcessEnv = { ...parseEnv(read_sample_for_tests("core.env.example")), API_AUTH_TOKEN: api, CONFIG_AUTH_TOKEN: randomUUID(), TOOL_RUNTIME_TOKEN: tools };
  const agent: NodeJS.ProcessEnv = { ...parseEnv(read_sample_for_tests("agent.env.example")), TOOL_RUNTIME_TOKEN: tools };
  const reconciler = parseEnv(read_sample_for_tests("reconciler.env.example"));
  assert.equal(core.HRAFN_DB_PATH, "/var/lib/hrafn/hrafn.sqlite");
  assert.equal(agent.HRAFN_DB_PATH, core.HRAFN_DB_PATH);
  assert.equal(reconciler.HRAFN_DB_PATH, core.HRAFN_DB_PATH);
  assert.equal(agent.TOOL_RUNTIME_PORT, core.TOOL_RUNTIME_PORT);
  assert.notEqual(core.API_PORT, core.TOOL_RUNTIME_PORT);
  assert.equal(core.API_HOST, "127.0.0.1");
  assert.equal(core.HRAFN_CONFIG_DIR, "/var/lib/hrafn/config");
  assert.equal(agent.HRAFN_CONFIG_DIR, undefined);
  assert.equal(parse_role_config_for_startup("reconciler", reconciler).kind, "error");
  const configured = { core, agent, reconciler: { ...reconciler, HRAFN_SIM_READ_PORT: "8003", HRAFN_SIM_READ_TOKEN: query } };
  for (const role of roles) {
    const env = configured[role];
    assert.deepEqual(build_role_env(role, env), env);
    assert.equal(parse_role_config_for_startup(role, env).kind, "ok");
  }
});

test("core health requires authorization, a live core excludes an alias, and SIGTERM releases both listeners", { timeout: 20_000 }, async t => {
  const f = await create_core_fixture_for_tests(t);
  const tool_port = await reserve_port_for_tests();
  const core = await f.start({ ...subprocess_env, TOOL_RUNTIME_PORT: String(tool_port), TOOL_RUNTIME_TOKEN: randomUUID() });
  const health = await f.api("/v1/health");
  assert.equal(health.status, 200);
  assert.deepEqual(z.object({ kind: z.string(), core: z.string(),
    telegram: z.strictObject({ enabled: z.boolean(), connected: z.boolean(), last_poll_at: z.null() }), pin: z.null() })
    .parse(await health.json()), {
    kind: "health", core: "ready", telegram: { enabled: false, connected: false, last_poll_at: null }, pin: null,
  });
  const denied = await fetch(`http://127.0.0.1:${f.port}/v1/health`, { signal: AbortSignal.timeout(3000) });
  assert.equal(denied.status, 401);
  assert.deepEqual(await denied.json(), { schema_version: 1, error: { code: "UNAUTHORIZED" } });
  const pin = await f.api("/v1/health/pin", { method: "POST", id: "offline-pin", body: { expected_revision: 0, enabled: true } });
  assert.equal(pin.status, 404);

  const tools = `http://127.0.0.1:${tool_port}`;
  assert.equal((await fetch(tools, { signal: AbortSignal.timeout(3000) })).status, 401);
  const alias = join(dirname(f.db), "alias.sqlite");
  symlinkSync(f.db, alias);
  const other_port = await reserve_port_for_tests();
  const second = await f.launch({ ...subprocess_env, HRAFN_DB_PATH: alias, API_PORT: String(other_port) }).finished;
  assert.equal(second.status, 1);
  assert.match(second.stderr, /core: service unavailable/);
  assert.doesNotMatch(second.stdout, /core_ready/);
  assert.equal((await f.api("/v1/health")).status, 200);

  assert.ok(core.child.kill("SIGTERM"));
  const stopped = await core.finished;
  assert.equal(stopped.signal, null);
  assert.equal(stopped.status, 0, stopped.stderr);
  await assert.rejects(f.api("/v1/health"), /fetch failed/);
  await assert.rejects(fetch(tools, { signal: AbortSignal.timeout(3000) }), /fetch failed/);
  await f.start({ ...subprocess_env, HRAFN_DB_PATH: alias });
  assert.equal((await f.api("/v1/health")).status, 200);
  await assert.rejects(fetch(tools, { signal: AbortSignal.timeout(3000) }), /fetch failed/);
});

test("a stalled poll retains its last success until restart while the Telegram pin remains", { timeout: 20_000 }, async t => {
  const f = await create_core_fixture_for_tests(t);
  const tg = await create_telegram_fixture_for_tests(t);
  const first_poll = Promise.withResolvers<void>();
  t.after(() => first_poll.resolve());
  const poll_calls = () => tg.calls.filter(call => call.method === "getUpdates").length;
  tg.hooks.set("getUpdates", async (_call, response) => {
    if (poll_calls() === 1) {
      await first_poll.promise;
      return false;
    }
    response.writeHead(503).end();
    return true;
  });
  const env = { ...subprocess_env, ...tg.env_for_database(f.db), TELEGRAM_HEALTH_CHAT_ID: String(chat_id) };
  const core = await f.start(env);
  const health_schema = z.object({ telegram: z.object({ connected: z.boolean(), last_poll_at: z.int().nullable() }),
    pin: z.object({ enabled: z.literal(true), actual: z.array(z.object({ state: z.string() })) }) });
  async function query_health_for_tests() {
    const res = await f.api("/v1/health");
    assert.equal(res.status, 200);
    return health_schema.parse(await res.json());
  }
  assert.deepEqual((await query_health_for_tests()).telegram, { connected: false, last_poll_at: null });
  const released_at = Date.now();
  first_poll.resolve();
  await wait_for_for_tests(() => poll_calls() >= 3 && tg.pins.has(String(chat_id)));
  const health = await query_health_for_tests();
  assert.equal(health.telegram.connected, false);
  const last_poll_at = z.int().parse(health.telegram.last_poll_at);
  assert.ok(last_poll_at >= released_at && last_poll_at <= Date.now());
  assert.deepEqual(health.pin.actual, [{ state: "pinned" }]);
  const remote_pin = z.int().parse(tg.pins.get(String(chat_id)));
  assert.equal(tg.messages.get(remote_pin)?.text, "想检查服务状态，直接在这里问「现在服务正常吗？」。");

  assert.ok(core.child.kill("SIGTERM"));
  assert.equal((await core.finished).status, 0);
  await assert.rejects(f.api("/v1/health"), /fetch failed/);
  assert.equal(tg.pins.get(String(chat_id)), remote_pin);
  await f.start(env);
  const restarted = await query_health_for_tests();
  assert.deepEqual(restarted.telegram, { connected: false, last_poll_at: null });
  assert.deepEqual(restarted.pin.actual, [{ state: "pinned" }]);
  assert.equal(tg.pins.get(String(chat_id)), remote_pin);
});

test("Core startup reports a rejected configuration as an exit before readiness", async t => {
  const f = await create_core_fixture_for_tests(t);
  await assert.rejects(f.start({ API_PORT: "invalid" }), {
    message: 'Core exited before signaling readiness ({"exitCode":1,"signalCode":null,"codes":[]})',
  });
});

test("a private SQLite backup restores a receipt but inspect omits identifying data and old API authorization fails", { timeout: 20_000 }, async t => {
  const f = await create_core_fixture_for_tests(t);
  const core = await f.start();
  const request_id = randomUUID();
  const text = `synthetic private message ${randomUUID()}`;
  const written = await f.api("/v1/messages", { method: "POST", body: { text }, id: request_id });
  assert.equal(written.status, 201);
  const original = receipt.parse(await written.json());
  assert.ok(core.child.kill("SIGTERM"));
  assert.equal((await core.finished).status, 0);

  const backup_dir = join(dirname(f.db), "backup");
  mkdirSync(backup_dir, { mode: 0o700 });
  const snapshot = join(backup_dir, "snapshot.sqlite");
  const restore_dir = join(dirname(f.db), "restore");
  mkdirSync(restore_dir, { mode: 0o700 });
  const restored = join(restore_dir, "restored.sqlite");
  const confirmed = join(dirname(f.db), "confirmed.json");
  chmodSync(f.db, 0o600);
  const run = (...args: string[]) => spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning",
    "ops/sqlite-recovery.ts", ...args], {
    env: { TMPDIR: subprocess_env.TMPDIR, NODE_V8_COVERAGE: undefined }, encoding: "utf8", timeout: 8000,
  });
  const saved = run("backup", "--db", f.db, "--output", snapshot);
  assert.equal(saved.status, 0, saved.stderr);
  const restore = () => run("restore", "--backup", snapshot, "--confirmed-ids", confirmed, "--output", restored);
  writeFileSync(confirmed, JSON.stringify([randomUUID()]), { mode: 0o600 });
  const missing = restore();
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /confirmed_id_missing/u);
  assert.equal(existsSync(restored), false);
  writeFileSync(confirmed, JSON.stringify([original.event_ref]), { mode: 0o600 });
  const restored_copy = restore();
  assert.equal(restored_copy.status, 0, restored_copy.stderr);
  assert.equal(JSON.parse(restored_copy.stdout).confirmed_ids_checked, 1);
  const saved_bytes = readFileSync(snapshot);
  const restored_bytes = readFileSync(restored);
  assert.equal(restored_bytes.length, saved_bytes.length);
  for (const image of [saved_bytes, restored_bytes]) {
    const change_counter = image.readUInt32BE(24);
    const version_valid_for = image.readUInt32BE(92);
    assert.equal(change_counter, version_valid_for);
    assert.ok(change_counter > 0);
  }
  for (const [start, end] of [[0, 24], [28, 92], [96, saved_bytes.length]] as const) {
    assert.deepEqual(restored_bytes.subarray(start, end), saved_bytes.subarray(start, end));
  }
  for (const path of [snapshot, restored]) {
    assert.equal(statSync(path).mode & 0o777, 0o600);
    using db = new DatabaseSync(path, { readOnly: true });
    assert.deepEqual(db.prepare("PRAGMA integrity_check").all().map(row => row.integrity_check), ["ok"]);
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
    const row = db.prepare("SELECT payload_json FROM inbox_events WHERE id=?").get(original.event_ref);
    assert.equal(z.object({ text: z.string() }).parse(JSON.parse(z.string().parse(row?.payload_json))).text, text);
  }
  const inspect = (directory: string) => f.cli(["inspect", "--execution", "--db", restored, "--scope", original.scope_ref],
    "", { ...subprocess_env, TMPDIR: directory });
  const blocked = await inspect(confirmed);
  assert.equal(blocked.status, 4, blocked.stderr);
  assert.deepEqual(JSON.parse(blocked.stderr).error, { code: "DATABASE_SNAPSHOT_UNAVAILABLE" });

  using scratch = mkdtempDisposableSync(join(tmpdir(), "hrafn-recovery-inspect-"));
  const inspected = await inspect(scratch.path);
  assert.equal(inspected.status, 0, inspected.stderr);
  assert.deepEqual(readdirSync(scratch.path), []);
  assert.match(inspected.stdout, /"user_message"/);
  for (const value of [text, f.token, request_id, original.event_ref, original.scope_ref]) {
    assert.ok(!inspected.stdout.includes(value), "diagnostic exposed a protected value");
  }

  const new_token = randomUUID();
  await f.start({ ...subprocess_env, HRAFN_DB_PATH: restored, API_AUTH_TOKEN: new_token });
  const receipt_path = `/v1/receipts/${request_id}`;
  const denied = await f.api(receipt_path);
  assert.equal(denied.status, 401);
  assert.deepEqual(await denied.json(), { schema_version: 1, error: { code: "UNAUTHORIZED" } });
  assert.equal((await f.api("/v1/messages", { method: "POST", id: randomUUID(), body: { text } })).status, 401);
  const ref = randomUUID();
  assert.equal((await f.api(`/v1/sessions/${ref}`, { method: "POST", id: randomUUID(), body: {
    kind: "record_order_confirmation", args: { view_ref: ref, item_refs: [ref], decision: "approve" },
  } })).status, 401);
  const url = `http://127.0.0.1:${f.port}${receipt_path}`;
  const headers = { Authorization: `Bearer ${new_token}` };
  const recovered = await fetch(url, { headers, signal: AbortSignal.timeout(3000) });
  assert.equal(recovered.status, 200);
  assert.deepEqual(receipt.parse(await recovered.json()), original);
  assert.equal((await fetch(`${url}?scope=session:${ref}`, { headers, signal: AbortSignal.timeout(3000) })).status, 404);
  using db = new DatabaseSync(restored, { readOnly: true });
  assert.equal(db.prepare("SELECT count(*) AS n FROM inbox_events").get()?.n, 1);
  assert.equal(db.prepare("SELECT count(*) AS n FROM proposal_decisions").get()?.n, 0);
});

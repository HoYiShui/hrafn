import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { open_agent_secret_store } from "../../src/adapters/llm/model-credentials.js";
import { create_core_fixture_for_tests, reserve_port_for_tests, run_entry_for_tests, wait_for_for_tests } from "./core-fixture.js";

async function serve_messages_for_tests(t: TestContext, name: string, hold_first = false) {
  const key = randomUUID();
  const calls: { path: string | undefined; auth: string | string[] | undefined; body: string }[] = [];
  let held_response: ServerResponse | undefined;
  function reply(response: ServerResponse) {
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ id: `msg_${name}`, type: "message", role: "assistant", model: name,
      usage: { input_tokens: 2, output_tokens: 2 }, content: [{ type: "text", text: `Reply from ${name}` }],
      stop_reason: "end_turn", stop_sequence: null }));
  }
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    calls.push({ path: request.url, auth: request.headers["x-api-key"], body: Buffer.concat(chunks).toString() });
    if (hold_first && calls.length === 1) held_response = response;
    else reply(response);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  t.after(async () => {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  });
  return { name, key, calls, base_url: `http://127.0.0.1:${address.port}/${name}/`, reply_first() {
    assert.ok(held_response);
    reply(held_response);
  } };
}

test("imports registered Agent startup configuration and keeps recovered Runs on their recorded Messages target", { timeout: 60000 }, async t => {
  const core = await create_core_fixture_for_tests(t);
  const a = await serve_messages_for_tests(t, "model-a", true);
  const b = await serve_messages_for_tests(t, "model-b");
  const directory = mkdtempSync(join(realpathSync(tmpdir()), "hrafn-model-import-"));
  const secret_env = { HRAFN_AGENT_SECRET_DIR: directory };
  const management = randomUUID();
  const cli_env = { CONFIG_AUTH_TOKEN: management };
  const shared = { HRAFN_DB_PATH: core.db, HRAFN_AGENT_CONFIG_PORT: String(await reserve_port_for_tests()),
    TOOL_RUNTIME_PORT: String(await reserve_port_for_tests()), TOOL_RUNTIME_TOKEN: randomUUID(), TSX_DISABLE_CACHE: "1" };
  const children = new Set<ReturnType<typeof run_entry_for_tests>>();
  t.after(async () => {
    for (const child of children) child.child.kill("SIGTERM");
    await Promise.all([...children].map(child => child.finished));
    rmSync(directory, { recursive: true, force: true });
  });

  async function credential(args: string[], input = "") {
    const result = await run_entry_for_tests("src/bootstrap/agent-credentials.ts", args, secret_env, input).finished;
    assert.equal(result.status, 0, result.stderr);
    assert.ok(!result.stdout.includes(a.key) && !result.stdout.includes(b.key));
    return JSON.parse(result.stdout);
  }
  async function start_agent(env: NodeJS.ProcessEnv) {
    const agent = run_entry_for_tests("src/bootstrap/main.ts", ["--roles=agent"], { ...shared, ...env });
    children.add(agent);
    await wait_for_for_tests(() => agent.stdout.includes('"kind":"agent_ready"') || agent.child.exitCode !== null, 12000);
    if (agent.child.exitCode !== null) assert.fail((await agent.finished).stderr);
    return async () => {
      agent.child.kill("SIGTERM");
      const result = await agent.finished;
      children.delete(agent);
      assert.equal(result.status, 0, result.stderr);
      assert.ok(!result.stdout.includes(a.key) && !result.stdout.includes(b.key));
    };
  }
  async function manage(path: string, change?: object, id?: string) {
    const response = await fetch(`http://127.0.0.1:${core.port}/v1/config/${path}`, { method: change ? "POST" : "GET",
      headers: { authorization: `Bearer ${management}`, ...(change && { "content-type": "application/json" }),
        ...(id && { "idempotency-key": id }) }, ...(change && { body: JSON.stringify(change) }),
      signal: AbortSignal.timeout(4500) });
    const output = await response.text();
    assert.ok(!output.includes(a.key) && !output.includes(b.key));
    return { status: response.status, body: JSON.parse(output) };
  }
  async function cli(args: string[]) {
    const result = await core.cli(["config", ...args], "", cli_env);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(!result.stdout.includes(a.key) && !result.stdout.includes(b.key));
    return JSON.parse(result.stdout);
  }
  async function send(id: string) {
    const response = await core.api("/v1/messages", { method: "POST", id, body: { text: id } });
    assert.equal(response.status, 201);
    return JSON.parse(await response.text()).event_ref as string;
  }

  const first_core = await core.start({ ...shared, ...cli_env });
  using db = new DatabaseSync(core.db, { readOnly: true, timeout: 1000 });
  const run = db.prepare(`SELECT r.status, b.binding_json FROM inbox_events e JOIN agent_runs r ON r.id=e.run_id
    JOIN run_model_bindings b ON b.run_id=r.id WHERE e.id=?`);
  const changes = db.prepare("SELECT count(*) AS count FROM model_config_changes");
  assert.equal((await core.api("/v1/config/import")).status, 401);
  assert.equal((await manage("status/model")).body.failure_reason, "AGENT_UNAVAILABLE");

  const stop_legacy = await start_agent({ LLM_MODEL: a.name, ANTHROPIC_BASE_URL: a.base_url, ANTHROPIC_API_KEY: a.key });
  const legacy = await cli(["import", "--dry-run"]);
  assert.deepEqual([legacy.source, legacy.conflicts, legacy.preview_id, legacy.selection],
    ["agent_startup_plaintext", ["CONVERT_PLAINTEXT_ON_AGENT"], null, null]);
  assert.deepEqual(legacy.excluded_resources, ["trading", "channels"]);
  await stop_legacy();

  const ref_a = (await credential(["register"], JSON.stringify({ purpose: "messages", base_url: a.base_url, api_key: a.key }))).credential_ref;
  const ref_b = (await credential(["register"], JSON.stringify({ purpose: "messages", base_url: b.base_url, api_key: b.key }))).credential_ref;
  const startup_a = { ...secret_env, LLM_MODEL: a.name, HRAFN_MODEL_CREDENTIAL_REF: ref_a, ANTHROPIC_MAX_TOKENS: "111", LLM_TIMEOUT_MS: "6000" };
  const startup_b = { ...secret_env, LLM_MODEL: b.name, HRAFN_MODEL_CREDENTIAL_REF: ref_b, ANTHROPIC_MAX_TOKENS: "222", LLM_TIMEOUT_MS: "1700" };
  const stop_a = await start_agent(startup_a);
  const preview_a = await cli(["import", "--dry-run"]);
  assert.deepEqual(preview_a, (await manage("import")).body);
  assert.deepEqual(preview_a.pending_confirmation, ["GLOBAL_MODEL_FOR_NEW_RUNS_WITH_AUTHORIZED_CONVERSATION_CONTEXT"]);
  assert.equal(preview_a.selection.credential_ref, ref_a);
  assert.equal(changes.get()?.count, 0);
  assert.equal(a.calls.length + b.calls.length, 0);
  assert.equal(db.prepare("SELECT count(*) AS n FROM run_model_bindings").get()?.n, 0);

  const old_event = await send("old-run");
  await wait_for_for_tests(() => a.calls.length === 1);
  await stop_a();
  const stop_b = await start_agent(startup_b);
  const stale = await manage("import", { confirmed: true, expected_version: 0, preview_id: preview_a.preview_id }, "stale");
  assert.deepEqual([stale.status, stale.body.error.code], [409, "PREVIEW_CONFLICT"]);
  const preview_b = (await manage("import")).body;
  assert.equal(preview_b.selection.credential_ref, ref_b);
  assert.equal(preview_b.selection.timeout_ms, 1700);
  const confirmation = { confirmed: true, expected_version: 0, preview_id: preview_b.preview_id };
  const command = ["import", "--confirm", "--expected-version", "0", "--preview-id", preview_b.preview_id, "--request-id", "confirm-b"];
  const selection = await cli(command);
  assert.deepEqual(selection, (await manage("import", confirmation, "confirm-b")).body);
  assert.equal(selection.version, 1);
  assert.equal((await manage("import", confirmation, "stale-version")).body.error.code, "REVISION_CONFLICT");
  assert.equal((await manage("import", { ...confirmation, preview_id: preview_a.preview_id }, "confirm-b")).body.error.code, "IDEMPOTENCY_CONFLICT");
  assert.equal((await manage("import")).body.conflicts[0], "MODEL_ALREADY_MANAGED");
  assert.equal(changes.get()?.count, 1);
  assert.equal(b.calls.length, 0);
  assert.deepEqual(await cli(["status", "model"]), (await manage("status/model")).body);
  assert.equal((await manage("status/model")).body.effective_version, 1);

  await wait_for_for_tests(() => run.get(old_event)?.status === "succeeded", 17000);
  assert.equal(a.calls.length, 2);
  assert.equal(a.calls[0]?.body, a.calls[1]?.body);
  assert.equal(JSON.parse(String(run.get(old_event)?.binding_json)).selection.credential_ref, ref_a);
  const new_event = await send("new-run");
  await wait_for_for_tests(() => run.get(new_event)?.status === "succeeded");
  assert.equal(JSON.parse(String(run.get(new_event)?.binding_json)).version, 1);
  assert.ok(b.calls[0]?.body.includes("new-run"));

  await stop_b();
  first_core.child.kill("SIGTERM");
  assert.equal((await first_core.finished).status, 0);
  await core.start({ ...shared, ...cli_env });
  assert.deepEqual((await manage("import", confirmation, "confirm-b")).body, selection);
  assert.equal((await manage("status/model")).body.failure_reason, "AGENT_UNAVAILABLE");
  const stop_managed = await start_agent(secret_env);
  const resumed = await send("after-restart");
  await wait_for_for_tests(() => run.get(resumed)?.status === "succeeded");
  assert.ok(b.calls[1]?.body.includes("after-restart"));
  for (const [target, max] of [[a, 111], [b, 222]] as const) {
    for (const call of target.calls) {
      assert.equal(call.auth, target.key);
      assert.ok(!call.body.includes(a.key) && !call.body.includes(b.key));
      const body = JSON.parse(call.body);
      assert.deepEqual([call.path, body.model, body.max_tokens], [`/${target.name}/v1/messages`, target.name, max]);
    }
  }

  await credential(["revoke", ref_b]);
  const revoked = (await manage("status/model")).body;
  assert.deepEqual([revoked.desired_version, revoked.effective_version, revoked.failure_reason], [1, null, "AGENT_CREDENTIAL_UNAVAILABLE"]);
  await stop_managed();
  const stop_with_old_env = await start_agent(startup_a);
  const unavailable = await send("after-revoke");
  await wait_for_for_tests(() => run.get(unavailable)?.status === "failed");
  const disabled = await cli(["disable", "model", "--confirm", "--expected-version", "1", "--request-id", "disable-b"]);
  assert.deepEqual(disabled, (await manage("model/disable", { confirmed: true, expected_version: 1 }, "disable-b")).body);
  assert.equal((await manage("status/model")).body.state, "disabled");
  const inactive = await send("after-disable");
  await wait_for_for_tests(() => run.get(inactive)?.status === "failed");
  await stop_with_old_env();
  assert.deepEqual([a.calls.length, b.calls.length], [2, 2]);
  assert.equal(changes.get()?.count, 2);
  for (const path of [core.db, `${core.db}-wal`]) {
    const stored = readFileSync(path);
    assert.ok(!stored.includes(a.key) && !stored.includes(b.key));
  }
});

async function start_model_dispatch_for_tests(t: TestContext, mode: "fetch" | "begin" | "legacy") {
  const core = await create_core_fixture_for_tests(t);
  const target = await serve_messages_for_tests(t, "race-model", mode === "fetch");
  const directory = mkdtempSync(join(realpathSync(tmpdir()), "hrafn-model-race-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const resume_path = join(directory, "resume");
  const management = randomUUID();
  const shared = { HRAFN_DB_PATH: core.db, TOOL_RUNTIME_PORT: String(await reserve_port_for_tests()), TOOL_RUNTIME_TOKEN: randomUUID(),
    ...(mode !== "legacy" && { HRAFN_AGENT_CONFIG_PORT: String(await reserve_port_for_tests()) }) };
  await core.start({ ...shared, CONFIG_AUTH_TOKEN: management });
  const auth_config = mode === "legacy" ? { ANTHROPIC_BASE_URL: target.base_url, ANTHROPIC_API_KEY: target.key } : {
    HRAFN_AGENT_SECRET_DIR: directory,
    HRAFN_MODEL_CREDENTIAL_REF: open_agent_secret_store(directory).register_credential({
      purpose: "messages", base_url: target.base_url, api_key: target.key,
    }).credential_ref,
  };
  const agent = run_entry_for_tests("tests/scenarios/model-config-dispatch-agent.ts",
    [`${target.base_url}v1/messages`, mode === "fetch" ? "fetch" : "begin", resume_path],
    { ...shared, ...auth_config, LLM_MODEL: target.name, LLM_TIMEOUT_MS: "12000" });
  t.after(async () => { agent.child.kill("SIGKILL"); await agent.finished; });
  await wait_for_for_tests(() => agent.stdout.includes('"kind":"agent_ready"'), 10000);

  async function manage(path: string, change?: object) {
    const response = await fetch(`http://127.0.0.1:${core.port}/v1/config/${path}`, {
      headers: { authorization: `Bearer ${management}`, "content-type": "application/json", "idempotency-key": path.replaceAll("/", "-") },
      ...(change && { method: "POST", body: JSON.stringify(change) }), signal: AbortSignal.timeout(5000),
    });
    const body = await response.text();
    assert.ok(!body.includes(target.key));
    return { status: response.status, body: JSON.parse(body) };
  }
  if (mode !== "legacy") {
    const { body: preview } = await manage("import");
    assert.equal((await manage("import", { confirmed: true, expected_version: 0, preview_id: preview.preview_id })).status, 200);
  }
  async function send(id: string) {
    const response = await core.api("/v1/messages", { method: "POST", id, body: { text: id } });
    assert.equal(response.status, 201);
    return JSON.parse(await response.text()).event_ref as string;
  }
  return { core, agent, target, send, resume: () => writeFileSync(resume_path, ""),
    disable: () => manage("model/disable", { confirmed: true, expected_version: 1 }) };
}

function get_run_status_for_tests(db: DatabaseSync, event_ref: string) {
  return db.prepare("SELECT r.status FROM inbox_events e JOIN agent_runs r ON r.id=e.run_id WHERE e.id=?").get(event_ref)?.status;
}

test("Core cannot commit disable before a handoff holding the write lock, and can disable while its response is pending", { timeout: 25000 }, async t => {
  const race = await start_model_dispatch_for_tests(t, "fetch");
  using db = new DatabaseSync(race.core.db, { readOnly: true, timeout: 500 });
  const event = await race.send("handoff-first");
  await wait_for_for_tests(() => race.agent.stdout.includes("paused\n"));
  const blocked = await race.disable();
  assert.deepEqual([blocked.status, blocked.body.error?.code], [503, "CORE_UNAVAILABLE"]);
  assert.equal(db.prepare("SELECT max(version) AS version FROM model_config_changes").get()?.version, 1);
  assert.equal(race.target.calls.length, 0);

  race.resume();
  await wait_for_for_tests(() => race.target.calls.length === 1);
  assert.ok(race.agent.stdout.includes("native_fetch\n"));
  assert.equal(race.target.calls[0]?.auth, race.target.key);
  assert.equal(get_run_status_for_tests(db, event), "running");
  const disabled = await race.disable();
  assert.deepEqual([disabled.status, disabled.body.version], [200, 2]);
  race.target.reply_first();
  await wait_for_for_tests(() => get_run_status_for_tests(db, event) === "succeeded");
  const later = await race.send("disabled-later");
  await wait_for_for_tests(() => get_run_status_for_tests(db, later) === "failed");
  assert.equal(race.target.calls.length, 1);
});

test("Core disable committed before the final handoff blocks a prepared request in another process", { timeout: 25000 }, async t => {
  const race = await start_model_dispatch_for_tests(t, "begin");
  using db = new DatabaseSync(race.core.db, { readOnly: true, timeout: 500 });
  const event = await race.send("disable-first");
  await wait_for_for_tests(() => race.agent.stdout.includes("paused\n"));
  assert.equal(get_run_status_for_tests(db, event), "running");
  const disabled = await race.disable();
  assert.deepEqual([disabled.status, disabled.body.version], [200, 2]);
  race.resume();
  await wait_for_for_tests(() => get_run_status_for_tests(db, event) === "failed");
  assert.ok(!race.agent.stdout.includes("native_fetch\n"));
  assert.equal(race.target.calls.length, 0);
});

test("legacy model dispatch survives transient write contention without a management listener", { timeout: 25000 }, async t => {
  const race = await start_model_dispatch_for_tests(t, "legacy");
  using db = new DatabaseSync(race.core.db, { timeout: 500 });
  const event = await race.send("legacy-busy");
  await wait_for_for_tests(() => race.agent.stdout.includes("paused\n"));
  db.exec("BEGIN IMMEDIATE");
  try {
    race.resume();
    await wait_for_for_tests(() => race.agent.stdout.includes("busy\n"));
    assert.equal(race.target.calls.length, 0);
  } finally {
    db.exec("ROLLBACK");
  }
  await wait_for_for_tests(() => get_run_status_for_tests(db, event) === "succeeded");
  assert.equal(race.target.calls.length, 1);
  assert.equal(race.target.calls[0]?.auth, race.target.key);
  const calls = db.prepare(`SELECT m.status, m.error_json FROM model_calls m
    JOIN agent_steps s ON s.id=m.step_id JOIN inbox_events e ON e.run_id=s.run_id WHERE e.id=?`).all(event);
  assert.deepEqual(calls.map(call => [call.status, call.error_json]), [["succeeded", null]]);
});

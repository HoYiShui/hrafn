import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { once } from "node:events";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { create_agent_model_probe } from "../../src/adapters/http/model-config.js";
import { reject_http, start_http, type ApiRequest, type ApiResponse } from "../../src/adapters/http/server.js";
import { open_agent_secret_store } from "../../src/adapters/llm/model-credentials.js";
import { open_database } from "../../src/store/db.js";
import { record_model_config_result_if_current } from "../../src/store/model-config.js";
import { record_session_model_result_if_current } from "../../src/store/session-model-config.js";
import { create_core_fixture_for_tests, reserve_port_for_tests, run_entry_for_tests, wait_for_for_tests } from "./core-fixture.js";

async function serve_messages_for_tests(t: TestContext, name: string, hold_first = false, key: string = randomUUID()) {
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
  const legacy_target = await serve_messages_for_tests(t, "legacy-model", true);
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
        ...(id && { "idempotency-key": id }), ...(path === "status/model" && { "x-hrafn-model-status": "candidate" }) },
      ...(change && { body: JSON.stringify(change) }),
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
  const changes = db.prepare("SELECT count(*) AS count FROM model_config_history");
  assert.equal((await core.api("/v1/config/import")).status, 401);
  assert.equal((await manage("status/model")).body.failure_reason, "AGENT_UNAVAILABLE");

  const stop_legacy = await start_agent({ LLM_MODEL: legacy_target.name, ANTHROPIC_BASE_URL: legacy_target.base_url,
    ANTHROPIC_API_KEY: legacy_target.key });
  const legacy = await cli(["import", "--dry-run"]);
  assert.deepEqual([legacy.source, legacy.conflicts, legacy.preview_id, legacy.selection],
    ["agent_startup_plaintext", ["CONVERT_PLAINTEXT_ON_AGENT"], null, null]);
  assert.deepEqual(legacy.excluded_resources, ["trading", "channels"]);
  const legacy_event = await send("legacy-run-before-import");
  await wait_for_for_tests(() => legacy_target.calls.length === 1);
  assert.equal(JSON.parse(String(run.get(legacy_event)?.binding_json)).kind, "legacy");
  const blocked = await cli(["import", "--dry-run"]);
  assert.deepEqual(blocked.conflicts, ["CONVERT_PLAINTEXT_ON_AGENT", "ACTIVE_MODEL_RUNS_WITHOUT_REFERENCE"]);
  assert.match(blocked.hint, /Resolve the cause of any paused model Run.*rerun config import --dry-run/);
  assert.equal(blocked.preview_id, null);
  legacy_target.reply_first();
  await wait_for_for_tests(() => run.get(legacy_event)?.status === "succeeded");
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
  assert.equal(db.prepare("SELECT count(*) AS n FROM run_model_bindings").get()?.n, 1);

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
  const applied_version = db.prepare("SELECT apply_state FROM model_config_history WHERE version=1");
  await wait_for_for_tests(() => applied_version.get()?.apply_state === "applied");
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

async function assert_bound_run_recovery_for_tests(t: TestContext, scope: "general" | "session") {
  const core = await create_core_fixture_for_tests(t);
  const target = await serve_messages_for_tests(t, "recorded-model", true);
  const directory = mkdtempSync(join(realpathSync(tmpdir()), "hrafn-model-recover-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const { credential_ref } = open_agent_secret_store(directory).register_credential({
    purpose: "messages", base_url: target.base_url, api_key: target.key,
  });
  const shared = { HRAFN_DB_PATH: core.db, TOOL_RUNTIME_PORT: String(await reserve_port_for_tests()),
    TOOL_RUNTIME_TOKEN: randomUUID(), HRAFN_AGENT_SECRET_DIR: directory };
  await core.start(shared);
  let messages_path = "/v1/messages";
  if (scope === "session") {
    const session = await core.api("/v1/sessions", { method: "POST", id: "session", body: { name: "Recovery" } });
    assert.equal(session.status, 200);
    const { session_ref } = await session.json() as { session_ref: string };
    messages_path += `?scope=session:${session_ref}`;
  }
  async function send(id: string) {
    const response = await core.api(messages_path, { method: "POST", id, body: { text: id } });
    assert.equal(response.status, 201);
    return (await response.json() as { event_ref: string }).event_ref;
  }
  function start_agent(overrides: NodeJS.ProcessEnv = {}) {
    const agent = run_entry_for_tests("src/bootstrap/main.ts", ["--roles=agent"], { ...shared, ...overrides });
    t.after(async () => { agent.child.kill("SIGKILL"); await agent.finished; });
    return agent;
  }

  const old_event = await send("recorded-input");
  const follower = scope === "session" ? await send("bound-follower") : undefined;
  const original = start_agent({ HRAFN_MODEL_CREDENTIAL_REF: credential_ref, LLM_MODEL: target.name,
    ANTHROPIC_MAX_TOKENS: "123", LLM_TIMEOUT_MS: "5000" });
  await wait_for_for_tests(() => target.calls.length === 1);
  original.child.kill("SIGKILL");
  await original.finished;

  using sql = new DatabaseSync(core.db, { timeout: 1000 });
  const input = sql.prepare("SELECT run_id, semantic_status FROM inbox_events WHERE id=?");
  const run = sql.prepare(`SELECT r.status, r.claim_generation, b.binding_json FROM agent_runs r
    JOIN run_model_bindings b ON b.run_id=r.id WHERE r.id=?`);
  const run_ref = String(input.get(old_event)?.run_id);
  const before = run.get(run_ref);
  assert.equal(before?.status, "running");
  assert.equal(JSON.parse(String(before?.binding_json)).selection.credential_ref, credential_ref);
  if (follower) assert.deepEqual({ ...input.get(follower) }, { run_id: run_ref, semantic_status: "pending" });
  const queued = await send("new-input");
  // Make the lost claim immediately recoverable without waiting for its lease deadline.
  sql.prepare("UPDATE agent_runs SET lease_expires_at=started_at+1 WHERE id=?").run(run_ref);

  start_agent();
  await wait_for_for_tests(() => target.calls.length > 1);
  await wait_for_for_tests(() => run.get(run_ref)?.status === "succeeded");
  assert.deepEqual({ ...run.get(run_ref) }, { ...before, status: "succeeded", claim_generation: 2 });
  assert.deepEqual({ ...input.get(old_event) }, { run_id: run_ref, semantic_status: "processed" });
  if (follower) assert.deepEqual({ ...input.get(follower) }, { run_id: run_ref, semantic_status: "processed" });
  assert.deepEqual({ ...input.get(queued) }, { run_id: null, semantic_status: "pending" });
  assert.equal(sql.prepare("SELECT count(*) AS count FROM agent_runs").get()?.count, 1);
  assert.equal(sql.prepare("SELECT count(*) AS count FROM model_config_history").get()?.count, 0);
  assert.equal(target.calls.length, follower ? 3 : 2);
  assert.deepEqual(target.calls[1], target.calls[0]);
  assert.ok(target.calls.every(call => call.auth === target.key && !call.body.includes("new-input")));
}

for (const scope of ["general", "session"] as const) {
  test(`a credential-only Agent recovers a recorded ${scope} Run before import and leaves new input queued`,
    { timeout: 25000 }, t => assert_bound_run_recovery_for_tests(t, scope));
}

test("a restored pre-import database preserves pending work and rejects rebinding a started Run", { timeout: 25000 }, async t => {
  const core = await create_core_fixture_for_tests(t);
  const target = await serve_messages_for_tests(t, "restored-model");
  const directory = mkdtempSync(join(realpathSync(tmpdir()), "hrafn-model-restore-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const { credential_ref } = open_agent_secret_store(directory).register_credential({
    purpose: "messages", base_url: target.base_url, api_key: target.key,
  });
  const original = await core.start();
  const response = await core.api("/v1/messages", { method: "POST", id: "before-import", body: { text: "Pending work" } });
  assert.equal(response.status, 201);
  const { event_ref } = await response.json() as { event_ref: string };
  const restored_path = join(dirname(core.db), "restored.sqlite");
  {
    using source = new DatabaseSync(core.db, { readOnly: true });
    await backup(source, restored_path);
  }
  original.child.kill("SIGTERM");
  assert.equal((await original.finished).status, 0);

  const shared = { HRAFN_DB_PATH: restored_path, TOOL_RUNTIME_PORT: String(await reserve_port_for_tests()),
    TOOL_RUNTIME_TOKEN: randomUUID(), HRAFN_AGENT_SECRET_DIR: directory };
  await core.start(shared);
  const db = await open_database(restored_path);
  t.after(() => db.close());
  using sql = new DatabaseSync(restored_path, { readOnly: true, timeout: 1000 });
  const ready = await db.execute("scan_ready_scopes", undefined);
  assert.equal(ready.length, 1);
  const request = { scope_ref: ready[0]!, lease_owner: randomUUID(), lease_ms: 1000 };
  const pending = sql.prepare(`SELECT e.semantic_status, e.run_id, j.status AS job_status
    FROM inbox_events e JOIN jobs j ON j.scope_id=e.scope_id AND j.kind='session_driver' WHERE e.id=?`);
  assert.equal(await db.execute("claim_model_scope_work", { ...request, startup: { kind: "unavailable" } }), null);
  assert.deepEqual({ ...pending.get(event_ref) }, { semantic_status: "pending", run_id: null, job_status: "queued" });
  assert.equal(sql.prepare("SELECT count(*) AS count FROM agent_runs").get()?.count, 0);

  const legacy_claim = await db.execute("claim_scope_work", request);
  assert.ok(legacy_claim);
  assert.equal(sql.prepare("SELECT count(*) AS count FROM run_model_bindings").get()?.count, 0);
  const agent = run_entry_for_tests("src/bootstrap/main.ts", ["--roles=agent"], { ...shared,
    HRAFN_MODEL_CREDENTIAL_REF: credential_ref, LLM_MODEL: target.name, LLM_TIMEOUT_MS: "1500" });
  t.after(async () => { agent.child.kill("SIGTERM"); await agent.finished; });
  await wait_for_for_tests(() => sql.prepare("SELECT status FROM agent_runs WHERE id=?").get(legacy_claim.run_ref)?.status === "failed");
  const binding = sql.prepare("SELECT binding_json FROM run_model_bindings WHERE run_id=?").get(legacy_claim.run_ref);
  assert.deepEqual(JSON.parse(String(binding?.binding_json)), { kind: "unavailable" });
  assert.equal(target.calls.length, 0);
  assert.equal(sql.prepare("SELECT count(*) AS count FROM model_config_history").get()?.count, 0);
});

test("import rechecks Run safety during confirmation and preserves preview and receipt checks", { timeout: 25000 }, async t => {
  const core = await create_core_fixture_for_tests(t);
  const management = randomUUID();
  const probe_port = await reserve_port_for_tests();
  const tool_token = randomUUID();
  await core.start({ CONFIG_AUTH_TOKEN: management, HRAFN_AGENT_CONFIG_PORT: String(probe_port),
    TOOL_RUNTIME_PORT: String(await reserve_port_for_tests()), TOOL_RUNTIME_TOKEN: tool_token });
  const db = await open_database(core.db);
  t.after(() => db.close());
  const copy_path = join(dirname(core.db), "copy.sqlite");
  {
    using source = new DatabaseSync(core.db, { readOnly: true });
    await backup(source, copy_path);
  }
  const copy = await open_database(copy_path);
  t.after(() => copy.close());
  const selection = { protocol: "messages", model: "synthetic", base_url: "http://127.0.0.1:1/",
    credential_ref: randomUUID(), timeout_ms: 1000, max_tokens: null } as const;
  const foreign_preview_id = await copy.execute("get_model_import_preview_id", selection);
  const probe = create_agent_model_probe(db, core.db, () => ({ kind: "reference", selection }), () => true, () => selection);
  let next_probe: ((request: ApiRequest) => Promise<ApiResponse>) | undefined;
  const stop = await start_http({ kind: "enabled", host: "127.0.0.1", port: probe_port, config_auth_token: tool_token },
    request => {
      const reply = next_probe ?? probe;
      next_probe = undefined;
      return reply(request);
    }, new AbortController().signal);
  t.after(stop);
  async function confirm(change?: object, id = "same-confirmation") {
    const response = await fetch(`http://127.0.0.1:${core.port}/v1/config/import`, {
      headers: { authorization: `Bearer ${management}`, "content-type": "application/json", "idempotency-key": id },
      ...(change && { method: "POST", body: JSON.stringify(change) }), signal: AbortSignal.timeout(4000),
    });
    return { status: response.status, body: JSON.parse(await response.text()) };
  }
  const { body: preview } = await confirm();
  assert.deepEqual(preview.selection, selection);
  assert.notEqual(preview.preview_id, foreign_preview_id);
  const change = { confirmed: true, expected_version: 0, preview_id: preview.preview_id };
  next_probe = async request => {
    const result = await probe(request);
    return { ...result, body: { ...result.body, preview_id: foreign_preview_id } };
  };
  const foreign = await confirm({ ...change, preview_id: foreign_preview_id }, "foreign-preview");
  assert.deepEqual([foreign.status, foreign.body.error?.code], [409, "PREVIEW_CONFLICT"]);

  const incoming = await core.api("/v1/messages", { method: "POST", id: "pre-import-input", body: { text: "Queued input" } });
  assert.equal(incoming.status, 201);
  const { event_ref } = await incoming.json() as { event_ref: string };
  const [scope_ref] = await db.execute("scan_ready_scopes", undefined);
  assert.ok(scope_ref);
  using sql = new DatabaseSync(core.db, { timeout: 1000 });
  const now = Date.now();
  sql.prepare(`INSERT INTO jobs (id, kind, scope_id, dedupe_key, payload_json, schema_version, status, available_at, max_attempts, created_at)
    VALUES ('background', 'context_compaction', ?, 'background', '{"product_kind":"summary"}', 1, 'queued', ?, 1, ?)`).run(scope_ref, now, now);
  assert.deepEqual((await confirm()).body, preview);

  next_probe = async request => {
    const result = await probe(request);
    // Commit an old-style claim after the confirmation precheck and Agent preview.
    assert.ok(await db.execute("claim_scope_work", { scope_ref, lease_owner: "pre-import-agent", lease_ms: 30000 }));
    return result;
  };
  const conflict = "ACTIVE_MODEL_RUNS_WITHOUT_REFERENCE";
  const raced = await confirm(change);
  assert.deepEqual([raced.status, raced.body.error?.code], [409, conflict]);
  const hint = raced.body.error.hint;
  assert.match(hint, /Resolve the cause of any paused model Run.*finished, rerun config import --dry-run/);
  const unbound = sql.prepare("SELECT id, status FROM agent_runs WHERE scope_id=?").get(scope_ref);
  assert.equal(unbound?.status, "running");
  const changes = sql.prepare("SELECT count(*) AS count FROM model_config_history");
  assert.equal(changes.get()?.count, 0);

  const cli_env = { CONFIG_AUTH_TOKEN: management };
  const blocked = await core.cli(["config", "import", "--dry-run"], "", cli_env);
  assert.equal(blocked.status, 0, blocked.stderr);
  assert.deepEqual(JSON.parse(blocked.stdout), { ...preview, preview_id: null, conflicts: [conflict], pending_confirmation: [], hint });
  const rejected = await core.cli(["config", "import", "--confirm", "--expected-version", "0", "--preview-id", preview.preview_id,
    "--request-id", "same-confirmation"], "", cli_env);
  assert.equal(rejected.status, 10, rejected.stderr);
  assert.deepEqual(JSON.parse(rejected.stderr).error, { code: conflict, hint });
  assert.equal(changes.get()?.count, 0);

  const run_ref = String(unbound?.id);
  sql.prepare("INSERT INTO run_model_bindings VALUES (?,?)").run(run_ref, JSON.stringify({ kind: "unavailable" }));
  sql.prepare("UPDATE agent_runs SET status='queued', lease_owner=NULL, lease_expires_at=NULL WHERE id=?").run(run_ref);
  assert.deepEqual((await confirm()).body.conflicts, [conflict]);
  assert.deepEqual(await confirm(change), raced);
  sql.prepare("UPDATE agent_runs SET status='cancelled', finished_at=max(?, created_at) WHERE id=?").run(Date.now(), run_ref);
  assert.deepEqual((await confirm()).body, preview);

  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  next_probe = async request => {
    entered.resolve();
    await Promise.race([release.promise, once(request.signal, "abort")]);
    reject_http(503, "AGENT_UNAVAILABLE");
  };
  const retry = confirm(change);
  let applied;
  try {
    await Promise.race([entered.promise, retry.then(() => assert.fail("confirmation did not call the Agent probe"))]);
    applied = await confirm(change);
  } finally {
    release.resolve();
  }
  assert.deepEqual([applied.status, applied.body.version], [200, 1]);
  assert.deepEqual(await retry, applied);
  assert.equal(changes.get()?.count, 1);
  assert.equal(sql.prepare("SELECT status FROM jobs WHERE id='background'").get()?.status, "queued");
  assert.deepEqual({ ...sql.prepare("SELECT semantic_status, run_id FROM inbox_events WHERE id=?").get(event_ref) },
    { semantic_status: "pending", run_id: null });
});

test("applies only the current confirmed Messages candidate and preserves authorized service on failure", { timeout: 45000 }, async t => {
  const core = await create_core_fixture_for_tests(t);
  const a = await serve_messages_for_tests(t, "current-model");
  const b = await serve_messages_for_tests(t, "candidate-model");
  const directory = mkdtempSync(join(realpathSync(tmpdir()), "hrafn-model-candidate-"));
  const store = open_agent_secret_store(directory);
  const selection_for_tests = ({ name, base_url, key }: typeof a) => ({ protocol: "messages", model: name, base_url,
    credential_ref: store.register_credential({ purpose: "messages", base_url, api_key: key }).credential_ref,
    timeout_ms: 2000, max_tokens: 100 });
  const current = selection_for_tests(a);
  const candidate = selection_for_tests(b);
  const management = { CONFIG_AUTH_TOKEN: randomUUID() };
  const shared = { HRAFN_DB_PATH: core.db, HRAFN_AGENT_CONFIG_PORT: String(await reserve_port_for_tests()),
    TOOL_RUNTIME_PORT: String(await reserve_port_for_tests()), TOOL_RUNTIME_TOKEN: randomUUID(), TSX_DISABLE_CACHE: "1" };
  let agent: ReturnType<typeof run_entry_for_tests> | undefined;
  t.after(async () => {
    agent?.child.kill("SIGKILL");
    await agent?.finished;
    rmSync(directory, { recursive: true, force: true });
  });
  async function start_agent_for_tests(startup: NodeJS.ProcessEnv = {}) {
    agent = run_entry_for_tests("src/bootstrap/main.ts", ["--roles=agent"], { ...shared, ...startup, HRAFN_AGENT_SECRET_DIR: directory });
    await wait_for_for_tests(() => agent!.stdout.includes('"kind":"agent_ready"') || agent!.child.exitCode !== null, 12000);
    if (agent.child.exitCode !== null) assert.fail((await agent.finished).stderr);
  }
  async function stop_agent_for_tests() {
    assert.ok(agent);
    agent.child.kill("SIGTERM");
    const result = await agent.finished;
    assert.equal(result.status, 0, result.stderr);
    agent = undefined;
  }
  function assert_redacted_for_tests(output: string) {
    assert.ok(![a.key, b.key, management.CONFIG_AUTH_TOKEN].some(key => output.includes(key)));
  }
  async function manage(path: string, body?: object, id?: string, headers?: Record<string, string>) {
    const response = await fetch(`http://127.0.0.1:${core.port}/v1/config/${path}`, {
      headers: { authorization: `Bearer ${management.CONFIG_AUTH_TOKEN}`, "content-type": "application/json",
        ...(id && { "idempotency-key": id }), ...headers },
      ...(body && { method: "POST", body: JSON.stringify(body) }), signal: AbortSignal.timeout(4500),
    });
    const output = await response.text();
    assert_redacted_for_tests(output);
    return { status: response.status, body: JSON.parse(output) };
  }
  async function read_status_for_tests() {
    const result = await manage("status/model", undefined, undefined, { "x-hrafn-model-status": "candidate" });
    assert.equal(result.status, 200);
    return result.body;
  }
  async function read_legacy_status_for_tests() {
    const result = await manage("status/model");
    assert.equal(result.status, 200);
    for (const field of ["apply_state", "apply_failure_reason", "effective_selection"]) assert.ok(!(field in result.body));
    return result.body;
  }
  async function cli(args: string[], input?: object) {
    const result = await core.cli(["config", ...args], input && JSON.stringify(input), management);
    assert.equal(result.status, 0, result.stderr);
    assert_redacted_for_tests(result.stdout);
    return JSON.parse(result.stdout);
  }
  const preview_path = "model/apply/preview";
  const apply_path = "model/apply";
  async function get_change_for_tests(selection: typeof candidate) {
    const preview = await manage(preview_path, { selection });
    assert.equal(preview.status, 200);
    const { expected_version, preview_id } = preview.body;
    assert.ok(preview_id);
    return { confirmed: true, expected_version, preview_id, selection };
  }
  const first_core = await core.start({ ...shared, ...management });
  using sql = new DatabaseSync(core.db, { timeout: 1000 });
  const changes = sql.prepare("SELECT apply_state FROM model_config_history WHERE version=?");
  const wait_for_application = (version: number, state: string) => wait_for_for_tests(() => changes.get(version)?.apply_state === state);
  async function assert_run_for_tests(id: string, state: "succeeded" | "failed") {
    const response = await core.api("/v1/messages", { method: "POST", id, body: { text: id } });
    assert.equal(response.status, 201);
    const { event_ref } = await response.json() as { event_ref: string };
    await wait_for_for_tests(() => get_run_status_for_tests(sql, event_ref) === state);
  }

  assert.equal((await core.api(`/v1/config/${preview_path}`, { method: "POST", body: { selection: current } })).status, 401);
  assert.deepEqual((await manage(preview_path, { selection: current })).body.conflicts, ["MODEL_NOT_MANAGED"]);
  await start_agent_for_tests({ LLM_MODEL: a.name, HRAFN_MODEL_CREDENTIAL_REF: current.credential_ref,
    LLM_TIMEOUT_MS: String(current.timeout_ms), ANTHROPIC_MAX_TOKENS: String(current.max_tokens) });
  const imported = (await manage("import")).body;
  assert.equal((await manage("import", { confirmed: true, expected_version: 0, preview_id: imported.preview_id }, "import-current")).status, 200);
  await wait_for_application(1, "applied");
  await stop_agent_for_tests();

  const mismatch = { ...candidate, base_url: current.base_url };
  const preview = await cli(["apply", "model", "--dry-run"], mismatch);
  assert.deepEqual(preview, (await manage(preview_path, { selection: mismatch })).body);
  assert.deepEqual([preview.resource, preview.owner_role, preview.expected_version], ["global_messages_model", "agent", 1]);
  assert.equal(changes.get(2), undefined);
  assert.deepEqual([a.calls.length, b.calls.length], [0, 0]);
  const change = { confirmed: true, expected_version: 1, preview_id: preview.preview_id, selection: mismatch };
  assert.equal((await manage(apply_path, { ...change, confirmed: false }, "unconfirmed")).status, 400);
  assert.equal((await manage(apply_path, { ...change, selection: { ...mismatch, api_key: b.key } }, "with-secret")).status, 400);
  assert.equal((await manage(apply_path, { ...change, selection: candidate }, "edited-after-preview")).body.error.code, "PREVIEW_CONFLICT");
  const receipt = await cli(["apply", "model", "--confirm", "--expected-version", "1", "--preview-id", preview.preview_id,
    "--request-id", "mismatch"], mismatch);
  assert.deepEqual(receipt, { schema_version: 1, kind: "model_config_applied", action: "apply", version: 2 });
  assert.equal((await manage(apply_path, change, "stale-version")).body.error.code, "REVISION_CONFLICT");
  assert.equal((await manage(apply_path, { ...change, selection: candidate }, "mismatch")).body.error.code, "IDEMPOTENCY_CONFLICT");

  first_core.child.kill("SIGTERM");
  assert.equal((await first_core.finished).status, 0);
  await core.start({ ...shared, ...management });
  assert.deepEqual((await manage(apply_path, change, "mismatch")).body, receipt);
  const offline = await read_status_for_tests();
  assert.deepEqual(offline, await cli(["status", "model"]));
  assert.deepEqual([offline.desired_version, offline.effective_version, offline.apply_state, offline.failure_reason],
    [2, 1, "pending", "AGENT_UNAVAILABLE"]);
  assert.deepEqual([offline.selection, offline.effective_selection], [mismatch, current]);
  const legacy_pending = await read_legacy_status_for_tests();
  assert.deepEqual([legacy_pending.desired_version, legacy_pending.effective_version, legacy_pending.state,
    legacy_pending.failure_reason, legacy_pending.selection], [2, 1, "unavailable", "AGENT_UNAVAILABLE", current]);
  await start_agent_for_tests();
  await wait_for_application(2, "failed");
  const failed = await read_status_for_tests();
  assert.deepEqual([failed.desired_version, failed.effective_version, failed.apply_state, failed.apply_failure_reason, failed.state],
    [2, 1, "failed", "AGENT_CREDENTIAL_UNAVAILABLE", "ready_for_new_runs"]);
  const legacy_failed = await read_legacy_status_for_tests();
  assert.deepEqual([legacy_failed.desired_version, legacy_failed.effective_version, legacy_failed.state,
    legacy_failed.failure_reason, legacy_failed.selection], [2, 1, "ready_for_new_runs", null, current]);
  assert.deepEqual([a.calls.length, b.calls.length], [0, 0]);
  await assert_run_for_tests("still-authorized", "succeeded");
  assert.equal(a.calls.length, 1);
  assert.equal(b.calls.length, 0);
  store.revoke_credential(current.credential_ref);
  assert.equal((await read_status_for_tests()).effective_version, null);
  const legacy_revoked = await read_legacy_status_for_tests();
  assert.deepEqual([legacy_revoked.effective_version, legacy_revoked.selection, legacy_revoked.failure_reason],
    [null, null, "AGENT_CREDENTIAL_UNAVAILABLE"]);
  await assert_run_for_tests("revoked-current", "failed");
  assert.equal(a.calls.length, 1);
  await stop_agent_for_tests();
  const offline_failure = await read_status_for_tests();
  assert.deepEqual([offline_failure.failure_reason, offline_failure.apply_failure_reason], ["AGENT_UNAVAILABLE", "AGENT_CREDENTIAL_UNAVAILABLE"]);

  assert.equal((await manage(apply_path, await get_change_for_tests({ ...candidate, max_tokens: 90 }), "superseded")).body.version, 3);
  assert.equal((await manage(apply_path, await get_change_for_tests(candidate), "newest")).body.version, 4);
  assert.equal(record_model_config_result_if_current(sql, 3, "applied"), false);
  assert.equal(record_model_config_result_if_current(sql, 3, "failed"), false);
  assert.equal(changes.get(3)?.apply_state, "pending");
  await start_agent_for_tests();
  await wait_for_application(4, "applied");
  assert.equal(record_model_config_result_if_current(sql, 4, "failed"), false);
  const applied = await read_status_for_tests();
  assert.deepEqual([applied.desired_version, applied.effective_version, applied.apply_state, applied.effective_selection], [4, 4, "applied", candidate]);
  const legacy_applied = await read_legacy_status_for_tests();
  assert.deepEqual([legacy_applied.desired_version, legacy_applied.effective_version, legacy_applied.state, legacy_applied.selection],
    [4, 4, "ready_for_new_runs", candidate]);
  assert.equal(b.calls.length, 0);
  await assert_run_for_tests("newly-applied", "succeeded");
  assert.equal(b.calls.length, 1);
  assert.equal(JSON.parse(b.calls[0]!.body).max_tokens, candidate.max_tokens);

  await stop_agent_for_tests();
  assert.equal((await manage(apply_path, await get_change_for_tests({ ...candidate, timeout_ms: 3000 }), "before-disable")).body.version, 5);
  const stop_preview = await cli(["disable", "model", "--dry-run"]);
  assert.deepEqual(stop_preview, (await manage("model/disable/preview")).body);
  assert.deepEqual(stop_preview.pending_confirmation, ["STOP_MESSAGES_DISPATCH_IN_ALL_SCOPES"]);
  const disable_change = { confirmed: true, expected_version: 5, preview_id: stop_preview.preview_id };
  assert.equal((await manage("model/disable", { ...disable_change, preview_id: "0".repeat(64) }, "wrong-stop-preview")).body.error.code,
    "PREVIEW_CONFLICT");
  const disable = await manage("model/disable", disable_change, "disable-pending");
  assert.equal(disable.body.version, 6);
  assert.deepEqual(await manage("model/disable", disable_change, "disable-pending"), disable);
  const legacy = sql.prepare("SELECT version, action, selection_json FROM model_config_changes ORDER BY version DESC LIMIT 1").get();
  assert.deepEqual({ ...legacy }, { version: 2, action: "disable", selection_json: null });
  assert.equal(record_model_config_result_if_current(sql, 5, "applied"), false);
  assert.deepEqual((await manage(preview_path, { selection: candidate })).body.conflicts, ["MODEL_DISABLED"]);
  assert.equal((await manage(apply_path, { ...change, expected_version: 6 }, "after-disable")).body.error.code, "REVISION_CONFLICT");
  await start_agent_for_tests({ LLM_MODEL: b.name, HRAFN_MODEL_CREDENTIAL_REF: candidate.credential_ref });
  const disabled = await read_status_for_tests();
  assert.deepEqual([disabled.state, disabled.desired_version, disabled.effective_version, disabled.effective_selection], ["disabled", 6, 6, null]);
  const legacy_disabled = await read_legacy_status_for_tests();
  assert.deepEqual([legacy_disabled.state, legacy_disabled.desired_version, legacy_disabled.effective_version, legacy_disabled.selection],
    ["disabled", 6, 6, null]);
  await assert_run_for_tests("disabled-candidate", "failed");
  assert.deepEqual([a.calls.length, b.calls.length], [1, 1]);
  assert_redacted_for_tests(readFileSync(core.db).toString());
  assert_redacted_for_tests(readFileSync(`${core.db}-wal`).toString());
  await stop_agent_for_tests();
});

async function start_model_dispatch_for_tests(t: TestContext, mode: "fetch" | "begin" | "legacy") {
  const core = await create_core_fixture_for_tests(t);
  const target = await serve_messages_for_tests(t, "race-model", mode === "fetch", mode === "legacy" ? "model" : undefined);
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

test("Session Messages selection and field overrides survive an offline candidate, restart and revocation", { timeout: 60_000 }, async t => {
  const core = await create_core_fixture_for_tests(t);
  const global = await serve_messages_for_tests(t, "session-global");
  const alternate = await serve_messages_for_tests(t, "session-alternate");
  const directory = mkdtempSync(join(realpathSync(tmpdir()), "hrafn-session-model-"));
  const store = open_agent_secret_store(directory);
  const selection = (target: typeof global) => ({ protocol: "messages", model: target.name, base_url: target.base_url,
    credential_ref: store.register_credential({ purpose: "messages", base_url: target.base_url, api_key: target.key }).credential_ref,
    timeout_ms: 4000, max_tokens: 100 });
  const original = selection(global);
  const override = selection(alternate);
  const management = { CONFIG_AUTH_TOKEN: randomUUID() };
  const shared = { HRAFN_DB_PATH: core.db, TOOL_RUNTIME_PORT: String(await reserve_port_for_tests()), TOOL_RUNTIME_TOKEN: randomUUID(),
    HRAFN_AGENT_CONFIG_PORT: String(await reserve_port_for_tests()), TSX_DISABLE_CACHE: "1" };
  let agent: ReturnType<typeof run_entry_for_tests> | undefined;
  t.after(async () => {
    agent?.child.kill("SIGKILL");
    await agent?.finished;
    rmSync(directory, { recursive: true, force: true });
  });
  async function start_agent() {
    agent = run_entry_for_tests("src/bootstrap/main.ts", ["--roles=agent"], { ...shared, HRAFN_AGENT_SECRET_DIR: directory,
      LLM_MODEL: original.model, HRAFN_MODEL_CREDENTIAL_REF: original.credential_ref, ANTHROPIC_MAX_TOKENS: "100" });
    await wait_for_for_tests(() => agent!.stdout.includes('"kind":"agent_ready"') || agent!.child.exitCode !== null, 12_000);
    if (agent.child.exitCode !== null) assert.fail((await agent.finished).stderr);
  }
  function assert_redacted(output: string) {
    for (const token of [global.key, alternate.key, management.CONFIG_AUTH_TOKEN, shared.TOOL_RUNTIME_TOKEN]) assert.ok(!output.includes(token));
  }
  async function manage(path: string, body?: object, id: string = randomUUID()) {
    const response = await fetch(`http://127.0.0.1:${core.port}/v1/${path}`, {
      headers: { authorization: `Bearer ${management.CONFIG_AUTH_TOKEN}`, "content-type": "application/json", "idempotency-key": id },
      ...(body && { method: "POST", body: JSON.stringify(body) }), signal: AbortSignal.timeout(6000),
    });
    const output = await response.text();
    assert_redacted(output);
    return { status: response.status, body: JSON.parse(output) };
  }
  async function cli(args: string[], input?: object) {
    const result = await core.cli(args, input && JSON.stringify(input), management);
    assert_redacted(result.stdout + result.stderr);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  }
  async function create_session(name: string) {
    const result = await core.api("/v1/sessions", { method: "POST", id: randomUUID(), body: { name } });
    assert.equal(result.status, 200);
    return z.object({ session_ref: z.uuid() }).parse(await result.json()).session_ref;
  }
  const running = await core.start({ ...shared, ...management });
  const a = await create_session("Inheriting Session");
  const b = await create_session("Explicit Session");
  const target = `model:session:${b}`;
  const path = `config/model/session/${b}`;
  const status_path = `config/status/model/session/${b}`;
  const status = async () => (await manage(status_path)).body;
  const confirmation = ({ expected_version, preview_id }: { expected_version: number; preview_id: string }) =>
    ({ expected_version, preview_id, confirmed: true });
  async function update_pref(path: string, edit: object) {
    const { body } = await manage(`${path}/preview`, edit);
    const response = await manage(path, { ...edit, ...confirmation(body) });
    assert.equal(response.status, 200, JSON.stringify(response.body));
    return body;
  }
  const pref = `preferences/session/${b}`;
  const max_tokens = { action: "set", key: "max_tokens", value: 65 };
  const timeout = { action: "set", key: "timeout_ms", value: 5100 };
  await update_pref("preferences/global", timeout);
  const preview_pref = await cli(["preferences", `session:${b}`, "set", "max_tokens", "65", "--dry-run"]);
  assert.deepEqual(preview_pref, (await manage(`${pref}/preview`, max_tokens)).body);
  assert.equal((await manage(pref, { ...max_tokens, confirmed: true, expected_version: 0 })).body.error.code, "PREVIEW_CONFLICT");
  await cli(["preferences", `session:${b}`, "set", "max_tokens", "65", "--confirm", "--expected-version", "0", "--preview-id",
    preview_pref.preview_id, "--request-id", "b-max-tokens"]);

  const mismatch = { ...override, base_url: original.base_url };
  assert.equal((await core.api(`/v1/${path}/preview`, { method: "POST", body: { selection: mismatch } })).status, 401);
  const preview = await cli(["config", "apply", target, "--dry-run"], mismatch);
  assert.deepEqual(preview, (await manage(`${path}/preview`, { selection: mismatch })).body);
  assert.deepEqual(preview.parameters.timeout_ms, { value: 5100, source: "global", source_version: 1 });
  assert.deepEqual(preview.parameters.max_tokens, { value: 65, source: "session", source_version: 1 });
  assert.equal(preview.pending_confirmation[0], "SESSION_MODEL_FOR_NEW_RUNS_WITH_AUTHORIZED_CONVERSATION_CONTEXT");
  const change = { ...confirmation(preview), selection: mismatch };
  assert.equal((await manage(path, { ...change, selection: override })).body.error.code, "PREVIEW_CONFLICT");
  assert.equal((await manage(path, { ...change, selection: { ...mismatch, api_key: alternate.key } })).status, 400);
  const receipt = await cli(["config", "apply", target, "--confirm", "--expected-version", "0", "--preview-id", preview.preview_id,
    "--request-id", "mismatched-target"], mismatch);
  assert.deepEqual((await manage(path, change, "mismatched-target")).body, receipt);
  assert.equal((await manage(path, { ...change, selection: override }, "mismatched-target")).body.error.code, "IDEMPOTENCY_CONFLICT");
  assert.equal((await manage(path, change)).body.error.code, "REVISION_CONFLICT");
  assert.deepEqual([global.calls.length, alternate.calls.length], [0, 0]);
  running.child.kill("SIGTERM");
  assert.equal((await running.finished).status, 0);
  await core.start({ ...shared, ...management });
  assert.deepEqual((await manage(path, change, "mismatched-target")).body, receipt);
  const offline = await status();
  assert.deepEqual(offline, await cli(["config", "status", target]));
  assert.deepEqual([offline.desired_version, offline.effective_version, offline.apply_state, offline.failure_reason],
    [1, 0, "pending", "AGENT_UNAVAILABLE"]);

  using sql = new DatabaseSync(core.db, { timeout: 1000 });
  const changes = sql.prepare("SELECT apply_state FROM session_model_config_changes WHERE session_id=? AND version=?");
  const await_application = (version: number, state: string) => wait_for_for_tests(() => changes.get(b, version)?.apply_state === state);
  async function send(session_ref: string, expected: string) {
    const response = await core.api(`/v1/messages?scope=session:${session_ref}`, { method: "POST", id: randomUUID(), body: { text: "Synthetic input" } });
    assert.equal(response.status, 201);
    const { event_ref } = await response.json() as { event_ref: string };
    await wait_for_for_tests(() => get_run_status_for_tests(sql, event_ref) === expected);
    const row = sql.prepare(`SELECT b.binding_json FROM inbox_events e JOIN run_model_bindings b ON b.run_id=e.run_id WHERE e.id=?`).get(event_ref);
    return JSON.parse(String(row?.binding_json));
  }
  async function apply(candidate: object | null) {
    const { body } = await manage(`${path}/preview`, { selection: candidate });
    const result = await manage(path, { ...confirmation(body), selection: candidate });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    return result.body.version as number;
  }
  await start_agent();
  await await_application(1, "failed");
  let current = await status();
  assert.deepEqual([current.apply_failure_reason, current.state, current.effective.source, current.effective.value.model],
    ["AGENT_CREDENTIAL_UNAVAILABLE", "ready_for_new_runs", "default", original.model]);
  assert.equal((await send(b, "succeeded")).selection.max_tokens, 65);
  assert.equal((await send(a, "succeeded")).selection.max_tokens, 100);
  const startup_target = (await manage(`${path}/preview`, { selection: null })).body.target;
  assert.deepEqual([startup_target.source, startup_target.source_version, startup_target.value.credential_ref],
    ["default", 0, original.credential_ref]);
  const startup = (await manage("config/import")).body;
  assert.equal((await manage("config/import", confirmation(startup))).status, 200);
  const global_version = sql.prepare("SELECT apply_state FROM model_config_history WHERE version=?");
  await wait_for_for_tests(() => global_version.get(1)?.apply_state === "applied");

  agent!.child.kill("SIGTERM");
  assert.equal((await agent!.finished).status, 0);
  const superseded = await apply(mismatch);
  const selected = await apply(override);
  record_session_model_result_if_current(sql, b, superseded, "applied");
  assert.equal(changes.get(b, superseded)?.apply_state, "pending");
  const next_global = { ...original, max_tokens: 120 };
  const global_preview = (await manage("config/model/apply/preview", { selection: next_global })).body;
  assert.equal((await manage("config/model/apply", { ...confirmation(global_preview), selection: next_global })).status, 200);
  await start_agent();
  await wait_for_for_tests(() => global_version.get(2)?.apply_state === "applied");
  await await_application(selected, "applied");
  assert.equal((await send(a, "succeeded")).selection.max_tokens, 120);
  const bound = await send(b, "succeeded");
  assert.deepEqual(bound, { kind: "managed", scope: { kind: "session", session_ref: b }, version: selected,
    selection: { ...override, timeout_ms: 5100, max_tokens: 65 } });
  assert.equal(JSON.parse(alternate.calls[0]!.body).model, override.model);
  assert.equal(JSON.parse(alternate.calls[0]!.body).max_tokens, 65);
  assert.equal(alternate.calls[0]?.path, "/session-alternate/v1/messages");
  assert.equal(JSON.parse(global.calls[2]!.body).max_tokens, 120);
  assert.deepEqual([global.calls.length, alternate.calls.length], [3, 1]);

  agent!.child.kill("SIGTERM");
  assert.equal((await agent!.finished).status, 0);
  await start_agent();
  assert.deepEqual(await cli(["config", "status", target]), await status());
  store.revoke_credential(override.credential_ref);
  current = await status();
  assert.deepEqual([current.explicit, current.effective.source, current.state, current.failure_reason],
    [override, "session", "unavailable", "AGENT_CREDENTIAL_UNAVAILABLE"]);
  assert.deepEqual(await send(b, "failed"), bound);
  assert.deepEqual([global.calls.length, alternate.calls.length], [3, 1]);

  await update_pref(pref, { action: "clear", key: "max_tokens" });
  agent!.child.kill("SIGTERM");
  assert.equal((await agent!.finished).status, 0);
  const clear = await cli(["config", "clear", target, "--dry-run"]);
  assert.deepEqual(clear, (await manage(`${path}/preview`, { selection: null })).body);
  assert.deepEqual(clear.target, { value: next_global, source: "global", source_version: 2 });
  await cli(["config", "clear", target, "--confirm", "--expected-version", String(selected), "--preview-id", clear.preview_id,
    "--request-id", "clear-session-model"]);
  await start_agent();
  current = await status();
  assert.equal(current.explicit, null);
  assert.equal(current.effective.source, "global");
  assert.equal(current.effective.source_version, 2);
  assert.equal(current.parameters.max_tokens.value, 120);
  assert.equal(current.parameters.timeout_ms.value, 5100);
  assert.equal((await send(b, "succeeded")).selection.model, original.model);
  assert.deepEqual([global.calls.length, alternate.calls.length], [4, 1]);
});

test("Session model clear binds the visible legacy startup target and blocks an unknown target", { timeout: 35_000 }, async t => {
  const core = await create_core_fixture_for_tests(t);
  const startup_a = await serve_messages_for_tests(t, "legacy-a");
  const startup_b = await serve_messages_for_tests(t, "legacy-b");
  const directory = mkdtempSync(join(realpathSync(tmpdir()), "hrafn-session-clear-"));
  const credential_ref = open_agent_secret_store(directory).register_credential({ purpose: "messages",
    base_url: startup_a.base_url, api_key: startup_a.key }).credential_ref;
  const management = { CONFIG_AUTH_TOKEN: randomUUID() };
  const shared = { HRAFN_DB_PATH: core.db, TOOL_RUNTIME_PORT: String(await reserve_port_for_tests()), TOOL_RUNTIME_TOKEN: randomUUID(),
    HRAFN_AGENT_CONFIG_PORT: String(await reserve_port_for_tests()), TSX_DISABLE_CACHE: "1" };
  const model = "legacy-model";
  let agent: ReturnType<typeof run_entry_for_tests> | undefined;
  t.after(async () => {
    agent?.child.kill("SIGKILL");
    await agent?.finished;
    rmSync(directory, { recursive: true, force: true });
  });
  function get_legacy_startup_for_tests(target: typeof startup_a, base_url = target.base_url) {
    return { ANTHROPIC_BASE_URL: base_url, ANTHROPIC_API_KEY: target.key };
  }
  async function start_agent_for_tests(startup: NodeJS.ProcessEnv) {
    agent = run_entry_for_tests("src/bootstrap/main.ts", ["--roles=agent"], { ...shared, ...startup,
      LLM_MODEL: model, ANTHROPIC_MAX_TOKENS: "100", LLM_TIMEOUT_MS: "4000" });
    await wait_for_for_tests(() => agent!.stdout.includes('"kind":"agent_ready"') || agent!.child.exitCode !== null, 7000);
    if (agent.child.exitCode !== null) assert.fail((await agent.finished).stderr);
  }
  async function stop_agent_for_tests() {
    agent!.child.kill("SIGTERM");
    assert.equal((await agent!.finished).status, 0);
    agent = undefined;
  }
  function assert_redacted(output: string) {
    for (const { key } of [startup_a, startup_b]) {
      assert.ok(!output.includes(key));
      assert.ok(!output.includes(createHash("sha256").update(key).digest("hex")));
    }
  }
  await core.start({ ...shared, ...management });
  const created = await core.api("/v1/sessions", { method: "POST", id: randomUUID(), body: { name: "Startup target review" } });
  assert.equal(created.status, 200);
  const { session_ref } = z.object({ session_ref: z.uuid() }).parse(await created.json());
  const target = `model:session:${session_ref}`;
  const path = `/v1/config/model/session/${session_ref}`;
  async function manage(body: object, preview = false, id: string = randomUUID()) {
    const response = await fetch(`http://127.0.0.1:${core.port}${path}${preview ? "/preview" : ""}`, {
      method: "POST", headers: { authorization: `Bearer ${management.CONFIG_AUTH_TOKEN}`, "content-type": "application/json",
        "idempotency-key": id }, body: JSON.stringify(body), signal: AbortSignal.timeout(5000),
    });
    const output = await response.text();
    assert_redacted(output);
    return { status: response.status, body: JSON.parse(output) };
  }
  async function preview_clear_for_tests() {
    const response = await manage({ selection: null }, true);
    const cli = await core.cli(["config", "clear", target, "--dry-run"], "", management);
    assert_redacted(cli.stdout + cli.stderr);
    assert.equal(cli.status, 0, cli.stderr);
    assert.equal(response.status, 200);
    assert.deepEqual(JSON.parse(cli.stdout), response.body);
    return response.body;
  }
  const selection = { protocol: "messages", model, base_url: startup_a.base_url, credential_ref, timeout_ms: 6000, max_tokens: 120 };
  const override = (await manage({ selection }, true)).body;
  assert.equal((await manage({ selection, confirmed: true, preview_id: override.preview_id, expected_version: 0 })).status, 200);
  using sql = new DatabaseSync(core.db, { readOnly: true, timeout: 1000 });
  const changes = sql.prepare("SELECT version, apply_state FROM session_model_config_changes WHERE session_id=? ORDER BY version");
  const versions = () => changes.all(session_ref).map(row => [row.version, row.apply_state]);
  const confirm = (preview: { expected_version: number; preview_id: string }) => ({ selection: null, confirmed: true,
    expected_version: preview.expected_version, preview_id: preview.preview_id });

  await start_agent_for_tests({ HRAFN_AGENT_SECRET_DIR: directory, HRAFN_MODEL_CREDENTIAL_REF: credential_ref });
  await wait_for_for_tests(() => changes.get(session_ref)?.apply_state === "applied");
  await stop_agent_for_tests();
  await start_agent_for_tests(get_legacy_startup_for_tests(startup_a));
  const preview_a = await preview_clear_for_tests();
  await stop_agent_for_tests();
  await start_agent_for_tests(get_legacy_startup_for_tests(startup_b));
  const preview_b = await preview_clear_for_tests();
  const stale = await manage(confirm(preview_a));
  assert.deepEqual(
    { a: preview_a.target.value?.base_url ?? null, b: preview_b.target.value?.base_url ?? null,
      same_id: preview_a.preview_id === preview_b.preview_id, status: stale.status },
    { a: startup_a.base_url, b: startup_b.base_url, same_id: false, status: 409 });
  assert.equal(stale.body.error.code, "PREVIEW_CONFLICT");
  assert.deepEqual(versions(), [[1, "applied"]]);
  assert.deepEqual(preview_b.target, { value: { protocol: "messages", model, base_url: startup_b.base_url,
    credential_ref: null, timeout_ms: 4000, max_tokens: 100 }, source: "default", source_version: 0 });
  assert.deepEqual(preview_b.parameters, { timeout_ms: { value: 4000, source: "default", source_version: 0 },
    max_tokens: { value: 100, source: "default", source_version: 0 } });
  assert.deepEqual(preview_b.pending_confirmation, ["SESSION_MODEL_FOR_NEW_RUNS_WITH_AUTHORIZED_CONVERSATION_CONTEXT"]);
  await stop_agent_for_tests();

  const encoded_key = startup_b.key.replace(/^./, first => `%${first.charCodeAt(0).toString(16)}`);
  for (const unsafe of [false, true]) {
    if (unsafe) await start_agent_for_tests(get_legacy_startup_for_tests(startup_b, `${startup_b.base_url}${encoded_key}/`));
    const blocked = await preview_clear_for_tests();
    assert.deepEqual([blocked.target.value, blocked.preview_id, blocked.conflicts, blocked.pending_confirmation],
      [null, null, ["STARTUP_TARGET_UNAVAILABLE"], []]);
    const refused = await manage(confirm(preview_b));
    assert.deepEqual([refused.status, refused.body.error.code], [409, "STARTUP_TARGET_UNAVAILABLE"]);
    assert.deepEqual(versions(), [[1, "applied"]]);
    if (unsafe) await stop_agent_for_tests();
  }
  const refused_cli = await core.cli(["config", "clear", target, "--confirm", "--expected-version", "1", "--preview-id",
    preview_b.preview_id, "--request-id", "unverified-legacy-target"], "", management);
  assert_redacted(refused_cli.stdout + refused_cli.stderr);
  assert.equal(refused_cli.status, 10);
  assert.equal(JSON.parse(refused_cli.stderr).error.code, "STARTUP_TARGET_UNAVAILABLE");

  await start_agent_for_tests(get_legacy_startup_for_tests(startup_b));
  const receipt = await manage(confirm(preview_b), false, "clear-visible-legacy-target");
  assert.equal(receipt.status, 200);
  assert.deepEqual(versions(), [[1, "applied"], [2, "applied"]]);
  await stop_agent_for_tests();
  assert.deepEqual(await manage(confirm(preview_b), false, "clear-visible-legacy-target"), receipt);
  assert.deepEqual([startup_a.calls.length, startup_b.calls.length], [0, 0]);
});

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
  assert.equal(db.prepare("SELECT max(version) AS version FROM model_config_history").get()?.version, 1);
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

test("legacy Magpie accepts the model field after transient write contention without a management listener", { timeout: 25000 }, async t => {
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

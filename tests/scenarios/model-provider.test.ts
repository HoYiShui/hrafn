import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { setTimeout } from "node:timers/promises";
import { z } from "zod";
import { open_agent_secret_store } from "../../src/adapters/llm/model-credentials.js";
import { model_config_receipt, model_config_status, session_model_receipt, session_model_status } from "../../src/contracts/model-config.js";
import { provider_receipt } from "../../src/contracts/model-provider.js";
import { create_core_fixture_for_tests, reserve_port_for_tests, run_entry_for_tests, wait_for_for_tests } from "./core-fixture.js";

async function start_target_for_tests(t: TestContext, name: string) {
  const calls: { path: string | undefined; key: string | string[] | undefined; body: string }[] = [];
  let holds = 0;
  let pending: ServerResponse | undefined;
  function reply(response: ServerResponse) {
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ id: `msg_${name}`, type: "message", role: "assistant", model: "shared",
      usage: { input_tokens: 2, output_tokens: 1 }, content: [{ type: "text", text: `Reply from ${name}` }],
      stop_reason: "end_turn", stop_sequence: null }));
  }
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    calls.push({ path: request.url, key: request.headers["x-api-key"], body: Buffer.concat(chunks).toString() });
    if (holds > 0) { holds--; pending = response; }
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
  return { name, key: randomUUID(), calls, base_url: `http://127.0.0.1:${address.port}/${name}/`,
    hold_next(count = 1) { holds = count; }, release() { assert.ok(pending); reply(pending); pending = undefined; } };
}

test("named Messages targets share C1 selection, retain Run bindings, and stop on disable or revocation", { timeout: 120_000 }, async t => {
  const core = await create_core_fixture_for_tests(t);
  const a = await start_target_for_tests(t, "alpha");
  const b = await start_target_for_tests(t, "beta");
  const directory = mkdtempSync(join(realpathSync(tmpdir()), "hrafn-provider-"));
  const store = open_agent_secret_store(directory);
  const management = { CONFIG_AUTH_TOKEN: randomUUID() };
  const shared = { HRAFN_DB_PATH: core.db, TOOL_RUNTIME_PORT: String(await reserve_port_for_tests()), TOOL_RUNTIME_TOKEN: randomUUID(),
    HRAFN_AGENT_CONFIG_PORT: String(await reserve_port_for_tests()), TMPDIR: tmpdir() };
  const agent_env = { ...shared, HRAFN_AGENT_SECRET_DIR: directory };
  let agent: ReturnType<typeof run_entry_for_tests> | undefined;
  t.after(async () => {
    agent?.child.kill("SIGKILL");
    await agent?.finished;
    rmSync(directory, { recursive: true, force: true });
  });
  async function wait_for_role(proc: ReturnType<typeof run_entry_for_tests>, role: "core" | "agent") {
    await wait_for_for_tests(() => proc.stdout.includes(`"kind":"${role}_ready"`) ||
      proc.child.exitCode !== null || proc.child.signalCode !== null, 30_000);
    if (!proc.stdout.includes(`"kind":"${role}_ready"`)) {
      const { stdout, stderr } = await proc.finished;
      assert_redacted(stdout + stderr);
      assert.fail(`${role} exited before readiness: ${stderr}`);
    }
    return proc;
  }
  async function start_agent() {
    agent = run_entry_for_tests("src/bootstrap/main.ts", ["--roles=agent"], agent_env);
    return wait_for_role(agent, "agent");
  }
  const assert_redacted = (output: string) => {
    for (const token of [a.key, b.key, management.CONFIG_AUTH_TOKEN, shared.TOOL_RUNTIME_TOKEN]) assert.ok(!output.includes(token));
  };
  async function api(path: string, body?: object, id: string = randomUUID(), authorized = true) {
    const pathname = path.startsWith("/") ? path : `/v1/config/${path}`;
    const response = await fetch(`http://127.0.0.1:${core.port}${pathname}`, {
      headers: { authorization: `Bearer ${authorized ? management.CONFIG_AUTH_TOKEN : core.token}`, "content-type": "application/json",
        "idempotency-key": id, "x-hrafn-model-status": "candidate" },
      ...(body && { method: "POST", body: JSON.stringify(body) }), signal: AbortSignal.timeout(5000),
    });
    const output = await response.text();
    assert_redacted(output);
    return { status: response.status, body: JSON.parse(output) };
  }
  async function cli(args: string[], input?: object, expected = 0) {
    const result = await core.cli(args, input && JSON.stringify(input), management);
    assert_redacted(result.stdout + result.stderr);
    assert.equal(result.status, expected, result.stderr);
    return JSON.parse(expected === 0 ? result.stdout : result.stderr);
  }
  function confirmation(preview: { expected_version: number; preview_id: string }) {
    assert.match(preview.preview_id, /^[0-9a-f]{64}$/);
    return { expected_version: preview.expected_version, preview_id: preview.preview_id, confirmed: true };
  }
  function flags(preview: { expected_version: number; preview_id: string }, id: string) {
    return ["--confirm", "--expected-version", String(preview.expected_version), "--preview-id", preview.preview_id, "--request-id", id];
  }
  async function create_session(name: string) {
    const response = await core.api("/v1/sessions", { method: "POST", id: randomUUID(), body: { name } });
    assert.equal(response.status, 200);
    return (await response.json() as { session_ref: string }).session_ref;
  }
  function provider(target: typeof a, max_tokens: number) {
    const { credential_ref } = store.register_credential({ purpose: "messages", base_url: target.base_url, api_key: target.key });
    return { name: target.name, protocol: "messages", base_url: target.base_url, credential_ref, timeout_ms: 8000,
      models: [{ model: "shared", max_tokens, default_max_tokens: max_tokens - 10, max_timeout_ms: 10000 }] };
  }
  const alpha = provider(a, 100);
  const beta = provider(b, 200);
  const core_process = await wait_for_role(core.launch({ ...shared, ...management }), "core");
  const initial_agent = await start_agent();
  const sa = await create_session("Session one");
  const sb = await create_session("Session two");
  using sql = new DatabaseSync(core.db, { timeout: 1000 });
  const runs = sql.prepare(`SELECT r.id, r.status, r.claim_generation, r.error_json, b.binding_json FROM inbox_events e
    JOIN agent_runs r ON r.id=e.run_id JOIN run_model_bindings b ON r.id=b.run_id WHERE e.id=?`);
  const global_change = sql.prepare("SELECT apply_state FROM model_config_history WHERE version=?");
  const session_change = sql.prepare("SELECT apply_state FROM session_model_config_changes WHERE session_id=? AND version=?");
  const session_status = async () => (await api(`status/model/session/${sb}`)).body;
  async function send(session: string, text: string) {
    const response = await core.api(`/v1/messages?scope=session:${session}`, { method: "POST", id: randomUUID(), body: { text } });
    assert.equal(response.status, 201);
    return (await response.json() as { event_ref: string }).event_ref;
  }
  async function finish(event: string, status = "succeeded") {
    await wait_for_for_tests(() => runs.get(event)?.status === status);
    return JSON.parse(String(runs.get(event)?.binding_json));
  }
  function assert_call(target: typeof a, index: number, text: string, tokens: number) {
    const call = target.calls[index];
    assert.ok(call);
    assert.equal(call.path, `/${target.name}/v1/messages`);
    assert.ok(call.key === target.key);
    const request = JSON.parse(call.body);
    assert.equal(request.model, "shared");
    assert.equal(request.max_tokens, tokens);
    assert.ok(call.body.includes(text));
  }
  async function apply(provider: string, session?: string, parameters?: { timeout_ms?: number; max_tokens?: number }) {
    const scope = session ? { kind: "session", session_ref: session } : { kind: "global" };
    const input = { scope, choice: { name: provider, model: "shared", ...parameters } };
    const preview = (await api("models/use/preview", input)).body;
    const result = await api("models/use", { ...input, ...confirmation(preview) });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    const version = result.body.version;
    await wait_for_for_tests(() => (session ? session_change.get(session, version) : global_change.get(version))?.apply_state === "applied");
    return version;
  }

  const queued = await send(sa, "before-first-choice");
  assert.equal((await api("status/model")).body.failure_reason, "NO_STARTUP_MODEL");
  assert.equal((await api("providers", undefined, randomUUID(), false)).status, 401);
  assert.equal((await api("providers/add/preview", alpha, randomUUID(), false)).status, 401);
  const mismatch = { ...alpha, credential_ref: beta.credential_ref };
  assert.equal((await api("providers/add/preview", mismatch)).body.error.code, "AGENT_CREDENTIAL_UNAVAILABLE");
  assert.equal((await api("providers/add/preview", { ...alpha, models: [alpha.models[0], alpha.models[0]] })).status, 400);
  for (const target of [alpha, beta]) {
    const request_id = `add-${target.name}`;
    const preview = await cli(["provider", "add", "--dry-run"], target);
    assert.deepEqual(preview, (await api("providers/add/preview", target)).body);
    const receipt = await cli(["provider", "add", ...flags(preview, request_id)], target);
    assert.deepEqual(receipt, (await api("providers/add", { ...target, ...confirmation(preview) }, request_id)).body);
    assert.equal((await api("providers/add", { ...target, ...confirmation(preview) })).body.error.code, "REVISION_CONFLICT");
  }
  assert.deepEqual(await cli(["provider", "list"]), (await api("providers")).body);
  assert.deepEqual((await cli(["model", "list"])).models.map((entry: { provider: string; model: string }) => [entry.provider, entry.model]),
    [["alpha", "shared"], ["beta", "shared"]]);
  const test_input = { name: "alpha", model: "shared" };
  const probe = await cli(["provider", "test", "alpha", "shared", "--dry-run"]);
  assert.equal((await api("providers/test", test_input)).status, 400);
  assert.equal((await api("providers/test", { ...test_input, ...confirmation(probe) }, randomUUID(), false)).status, 401);
  const agent_header = { authorization: `Bearer ${shared.TOOL_RUNTIME_TOKEN}`, "content-type": "application/json" };
  const wrong_instance = await fetch(`http://127.0.0.1:${shared.HRAFN_AGENT_CONFIG_PORT}/v1/config/providers/test`, {
    method: "POST", headers: agent_header, body: JSON.stringify({ ...test_input, ...confirmation(probe) }),
  });
  assert.equal(wrong_instance.status, 404);
  await wrong_instance.body?.cancel();
  assert.deepEqual([a.calls.length, b.calls.length], [0, 0]);
  const tested = await cli(["provider", "test", "alpha", "shared", ...flags(probe, "test-alpha")]);
  assert.equal(tested.outcome, "passed");
  assert.deepEqual((await api("providers/test", { ...test_input, ...confirmation(probe) }, "test-alpha")).body, tested);
  assert.equal(a.calls.length, 1);
  assert.deepEqual(JSON.parse(a.calls[0]!.body), { model: "shared", max_tokens: 1, messages: [{ role: "user", content: "Ping" }] });
  assert_call(a, 0, "Ping", 1);

  const global_input = { scope: { kind: "global" }, choice: test_input };
  const choice = await cli(["model", "use", "alpha", "shared", "--dry-run"]);
  assert.deepEqual(choice, (await api("models/use/preview", global_input)).body);
  assert.match(choice.context_notice, /New Runs inheriting this choice/);
  assert.deepEqual(choice.parameters, { timeout_ms: 8000, max_tokens: 90 });
  assert.equal(choice.selection.credential_ref, alpha.credential_ref);
  assert.equal((await cli(["model", "use", "alpha", "shared", "--max-tokens", "101", "--dry-run"], undefined, 2)).error.code,
    "UNSUPPORTED_MODEL_PARAMETERS");
  assert.equal((await api("models/use/preview", { ...global_input, choice: { ...test_input, timeout_ms: 10001 } })).body.error.code,
    "UNSUPPORTED_MODEL_PARAMETERS");
  const first = await cli(["model", "use", "alpha", "shared", ...flags(choice, "initial-model")]);
  assert.deepEqual(first, { schema_version: 1, kind: "model_config_applied", version: 1, action: "apply" });
  assert.equal((await finish(queued)).selection.provider.name, "alpha");
  assert_call(a, 1, "before-first-choice", 90);

  await apply("alpha", sb, { max_tokens: 71 });
  a.hold_next();
  const in_flight = await send(sa, "in-flight-alpha");
  await wait_for_for_tests(() => a.calls.length === 3);
  await apply("beta");
  await finish(await send(sb, "explicit-alpha"));
  assert_call(a, 3, "explicit-alpha", 71);
  a.release();
  const in_flight_binding = await finish(in_flight);
  assert.deepEqual([in_flight_binding.version, in_flight_binding.selection.credential_ref], [1, alpha.credential_ref]);
  assert_call(a, 2, "in-flight-alpha", 90);
  await finish(await send(sa, "inherits-beta"));
  assert_call(b, 0, "inherits-beta", 190);
  assert.equal(agent!.child.pid, initial_agent.child.pid);
  assert.equal(core_process.child.exitCode, null);

  const clear_args = ["model", "clear", "--scope", `session:${sb}`];
  const recovery_start = a.calls.length;
  a.hold_next();
  const recovery = await send(sb, "recover-original-alpha");
  await wait_for_for_tests(() => a.calls.length === recovery_start + 1);
  const binding_before = runs.get(recovery)?.binding_json;
  const clear = await cli([...clear_args, "--dry-run"]);
  assert.match(clear.context_notice, /prior discussion and memory/);
  assert.equal(clear.target.value.provider.name, "beta");
  await cli([...clear_args, ...flags(clear, "clear-session")]);
  initial_agent.child.kill("SIGKILL");
  await initial_agent.finished;
  sql.prepare("UPDATE agent_runs SET lease_expires_at=started_at+1 WHERE id=?").run(String(runs.get(recovery)?.id));
  const restarted_agent = await start_agent();
  await finish(recovery);
  assert.equal(runs.get(recovery)?.binding_json, binding_before);
  assert.equal(runs.get(recovery)?.claim_generation, 2);
  assert.deepEqual(a.calls[recovery_start + 1], a.calls[recovery_start]);
  await finish(await send(sb, "clear-inherits-beta"));
  assert_call(b, 1, "clear-inherits-beta", 190);

  await apply("alpha", sb, { timeout_ms: 250, max_tokens: 65 });
  a.hold_next(3);
  const timeout_index = a.calls.length;
  const timed = await finish(await send(sb, "timeout-alpha"), "failed");
  assert.equal(timed.selection.timeout_ms, 250);
  assert.equal(a.calls.length, timeout_index + 3);
  for (const index of [timeout_index, timeout_index + 1, timeout_index + 2]) assert_call(a, index, "timeout-alpha", 65);
  assert.equal(b.calls.length, 2);

  const preference = { action: "set", key: "max_tokens", value: 101 };
  const pref_path = `/v1/preferences/session/${sb}`;
  const pref_preview = await api(`${pref_path}/preview`, preference);
  assert.equal(pref_preview.status, 200, JSON.stringify(pref_preview.body));
  assert.equal((await api(pref_path, { ...preference, ...confirmation(pref_preview.body) })).status, 200);
  assert.equal((await session_status()).failure_reason, "UNSUPPORTED_MODEL_PARAMETERS");
  await finish(await send(sb, "invalid-parameters"), "failed");
  assert.equal(a.calls.length, timeout_index + 3);
  const clear_preference = { action: "clear", key: "max_tokens" };
  const clear_preference_preview = (await api(`${pref_path}/preview`, clear_preference)).body;
  assert.equal((await api(pref_path, { ...clear_preference, ...confirmation(clear_preference_preview) })).status, 200);
  assert.equal((await session_status()).state, "ready_for_new_runs");

  b.hold_next();
  const unaffected = await send(sa, "beta-stays-connected");
  await wait_for_for_tests(() => b.calls.length === 3);
  const disable = await cli(["provider", "disable", "alpha", "--dry-run"]);
  await cli(["provider", "disable", "alpha", ...flags(disable, "disable-alpha")]);
  const disabled = await session_status();
  assert.deepEqual([disabled.explicit.provider.name, disabled.state, disabled.failure_reason], ["alpha", "unavailable", "PROVIDER_DISABLED"]);
  await finish(await send(sb, "disabled-alpha"), "failed");
  assert.equal(a.calls.length, timeout_index + 3);
  assert.equal(b.calls.length, 3);
  b.release();
  await finish(unaffected);
  assert_call(b, 2, "beta-stays-connected", 190);
  assert.equal(restarted_agent.child.exitCode, null);
  assert.equal(core_process.child.exitCode, null);
  assert.equal((await api("providers/test", { ...test_input, ...confirmation(probe) })).body.error.code, "PROVIDER_DISABLED");

  const beta_input = { name: "beta", model: "shared" };
  const beta_test = (await api("providers/test/preview", beta_input)).body;
  store.revoke_credential(beta.credential_ref);
  assert.equal((await api("providers/test", { ...beta_input, ...confirmation(beta_test) })).body.outcome, "unavailable");
  assert.equal((await api("status/model")).body.failure_reason, "AGENT_CREDENTIAL_UNAVAILABLE");
  await finish(await send(sa, "revoked-beta"), "failed");
  await setTimeout(100);
  assert.equal(b.calls.length, 3);
  restarted_agent.child.kill("SIGTERM");
  const stopped = await restarted_agent.finished;
  assert.equal(stopped.status, 0, stopped.stderr);
  assert_redacted(stopped.stdout + stopped.stderr);
});

test("Agent recovery preserves global and Session selections when the pending provider is disabled", { timeout: 30_000 }, async t => {
  const core = await create_core_fixture_for_tests(t);
  const alpha = await start_target_for_tests(t, "alpha");
  const beta = await start_target_for_tests(t, "beta");
  const directory = mkdtempSync(join(realpathSync(tmpdir()), "hrafn-provider-recovery-"));
  const store = open_agent_secret_store(directory);
  const token = randomUUID();
  const shared = { HRAFN_DB_PATH: core.db, TOOL_RUNTIME_PORT: String(await reserve_port_for_tests()), TOOL_RUNTIME_TOKEN: randomUUID(),
    HRAFN_AGENT_CONFIG_PORT: String(await reserve_port_for_tests()) };
  let agent: ReturnType<typeof run_entry_for_tests> | undefined;
  t.after(async () => {
    agent?.child.kill("SIGKILL");
    await agent?.finished;
    rmSync(directory, { recursive: true, force: true });
  });
  async function start_agent_for_tests() {
    agent = run_entry_for_tests("src/bootstrap/main.ts", ["--roles=agent"], { ...shared, HRAFN_AGENT_SECRET_DIR: directory });
    await wait_for_for_tests(() => agent!.stdout.includes('"kind":"agent_ready"') || agent!.child.exitCode !== null);
    if (agent.child.exitCode !== null) assert.fail((await agent.finished).stderr);
    return agent;
  }
  const versioned = { schema_version: z.literal(1) };
  async function config<T>(schema: z.ZodType<T>, path: string, input?: object) {
    const response = await fetch(`http://127.0.0.1:${core.port}/v1/config/${path}`, {
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "idempotency-key": randomUUID(),
        "x-hrafn-model-status": "candidate" },
      ...(input && { method: "POST", body: JSON.stringify(input) }), signal: AbortSignal.timeout(6000),
    });
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    return schema.parse(body);
  }
  const preview = z.object({ expected_version: z.int(), preview_id: z.string().regex(/^[0-9a-f]{64}$/) });
  async function change<T>(receipt: z.ZodType<T>, path: string, input: object) {
    const { expected_version, preview_id } = await config(preview, `${path}/preview`, input);
    return config(receipt, path, { ...input, expected_version, preview_id, confirmed: true });
  }
  await core.start({ ...shared, CONFIG_AUTH_TOKEN: token });
  const first_agent = await start_agent_for_tests();
  for (const { name, base_url, key } of [alpha, beta]) {
    const { credential_ref } = store.register_credential({ purpose: "messages", base_url, api_key: key });
    await change(provider_receipt.extend(versioned), "providers/add", { name, protocol: "messages", base_url, credential_ref, timeout_ms: 8000,
      models: [{ model: "shared", max_tokens: 100 }] });
  }
  async function create_session(name: string) {
    const response = await core.api("/v1/sessions", { method: "POST", id: randomUUID(), body: { name } });
    assert.equal(response.status, 200);
    return (await response.json() as { session_ref: string }).session_ref;
  }
  const inherited = await create_session("Inherited model");
  const explicit = await create_session("Explicit model");
  const use_receipt = model_config_receipt.extend(versioned).or(session_model_receipt.extend(versioned));
  const use = (name: string, session_ref?: string) => change(use_receipt, "models/use", { choice: { name, model: "shared" },
    scope: session_ref ? { kind: "session", session_ref } : { kind: "global" } });
  async function send(session: string, text: string) {
    const response = await core.api(`/v1/messages?scope=session:${session}`, { method: "POST", id: randomUUID(), body: { text } });
    assert.equal(response.status, 201);
    return (await response.json() as { event_ref: string }).event_ref;
  }
  using sql = new DatabaseSync(core.db, { readOnly: true, timeout: 1000 });
  const global = sql.prepare("SELECT apply_state FROM model_config_history WHERE version=?");
  const session = sql.prepare("SELECT apply_state FROM session_model_config_changes WHERE session_id=? AND version=?");
  const runs = sql.prepare(`SELECT r.status FROM inbox_events e JOIN agent_runs r ON r.id=e.run_id WHERE e.id=?`);
  async function finish(event: string) {
    await wait_for_for_tests(() => ["succeeded", "failed"].includes(String(runs.get(event)?.status)));
    assert.equal(runs.get(event)?.status, "succeeded");
  }
  assert.equal((await use(alpha.name)).version, 1);
  assert.equal((await use(alpha.name, explicit)).version, 1);
  await wait_for_for_tests(() => global.get(1)?.apply_state === "applied" && session.get(explicit, 1)?.apply_state === "applied");
  await finish(await send(inherited, "alpha before the switch"));
  assert.equal(alpha.calls.length, 1);

  first_agent.child.kill("SIGTERM");
  assert.equal((await first_agent.finished).status, 0);
  assert.equal((await use(beta.name)).version, 2);
  assert.equal((await use(beta.name, explicit)).version, 2);
  await change(provider_receipt.extend(versioned), "providers/disable", { name: beta.name });
  const candidate_states = () => [global.get(2)?.apply_state, session.get(explicit, 2)?.apply_state];
  assert.deepEqual(candidate_states(), ["pending", "pending"]);
  await start_agent_for_tests();
  await wait_for_for_tests(() => candidate_states().every(state => state !== "pending"));
  assert.deepEqual(candidate_states(), ["failed", "failed"]);

  const global_status = await config(model_config_status.extend(versioned), "status/model");
  const session_status = session_model_status.extend(versioned);
  const inherited_status = await config(session_status, `status/model/session/${inherited}`);
  const explicit_status = await config(session_status, `status/model/session/${explicit}`);
  assert.deepEqual([global_status.desired_version, global_status.effective_version, global_status.apply_state,
    global_status.effective_selection?.provider?.name, global_status.state], [2, 1, "failed", alpha.name, "ready_for_new_runs"]);
  assert.deepEqual([inherited_status.effective.source, inherited_status.effective.source_version, inherited_status.state],
    ["global", 1, "ready_for_new_runs"]);
  assert.deepEqual([explicit_status.desired_version, explicit_status.effective_version, explicit_status.apply_state,
    explicit_status.effective.source, explicit_status.effective.value?.provider?.name, explicit_status.state],
    [2, 1, "failed", "session", alpha.name, "ready_for_new_runs"]);
  await finish(await send(inherited, "inherited alpha after recovery"));
  await finish(await send(explicit, "explicit alpha after recovery"));
  assert.equal(alpha.calls.length, 3);
  assert.equal(beta.calls.length, 0);
});

test("global model status keeps the startup reference effective after the first named candidate fails", { timeout: 60_000 }, async t => {
  const core = await create_core_fixture_for_tests(t);
  const startup = await start_target_for_tests(t, "startup");
  const candidate = await start_target_for_tests(t, "candidate");
  const directory = mkdtempSync(join(realpathSync(tmpdir()), "hrafn-provider-fallback-"));
  const store = open_agent_secret_store(directory);
  const startup_ref = store.register_credential({ purpose: "messages", base_url: startup.base_url, api_key: startup.key }).credential_ref;
  const candidate_ref = store.register_credential({ purpose: "messages", base_url: candidate.base_url, api_key: candidate.key }).credential_ref;
  const management = { CONFIG_AUTH_TOKEN: randomUUID() };
  const shared = { HRAFN_DB_PATH: core.db, TOOL_RUNTIME_PORT: String(await reserve_port_for_tests()), TOOL_RUNTIME_TOKEN: randomUUID(),
    HRAFN_AGENT_CONFIG_PORT: String(await reserve_port_for_tests()) };
  const agent_env = { ...shared, HRAFN_AGENT_SECRET_DIR: directory, HRAFN_MODEL_CREDENTIAL_REF: startup_ref, LLM_MODEL: "shared" };
  let agent: ReturnType<typeof run_entry_for_tests> | undefined;
  t.after(async () => {
    agent?.child.kill("SIGKILL");
    await agent?.finished;
    rmSync(directory, { recursive: true, force: true });
  });
  async function start_agent_for_tests() {
    const proc = run_entry_for_tests("src/bootstrap/main.ts", ["--roles=agent"], agent_env);
    agent = proc;
    await wait_for_for_tests(() => proc.stdout.includes('"kind":"agent_ready"') || proc.child.exitCode !== null, 15_000);
    if (proc.child.exitCode !== null) assert.fail((await proc.finished).stderr);
    return proc;
  }
  async function cli(args: string[], input?: object) {
    const result = await core.cli(args, input && JSON.stringify(input), management);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  }
  function confirmation_flags(preview: { expected_version: number; preview_id: string }) {
    return ["--confirm", "--expected-version", String(preview.expected_version), "--preview-id", preview.preview_id, "--request-id", randomUUID()];
  }
  await core.start({ ...shared, ...management });
  const first_agent = await start_agent_for_tests();
  const provider = { name: candidate.name, protocol: "messages", base_url: candidate.base_url, credential_ref: candidate_ref,
    timeout_ms: 8000, models: [{ model: "shared", max_tokens: 100 }] };
  const add = ["provider", "add"];
  await cli([...add, ...confirmation_flags(await cli([...add, "--dry-run"], provider))], provider);
  const use = ["model", "use", candidate.name, "shared"];
  const preview = await cli([...use, "--dry-run"]);
  first_agent.child.kill("SIGTERM");
  assert.equal((await first_agent.finished).status, 0);
  await cli([...use, ...confirmation_flags(preview)]);
  store.revoke_credential(candidate_ref);
  await start_agent_for_tests();

  using sql = new DatabaseSync(core.db, { readOnly: true, timeout: 1000 });
  const applied = sql.prepare("SELECT apply_state FROM model_config_history WHERE version=1");
  await wait_for_for_tests(() => applied.get()?.apply_state === "failed");
  assert.equal((await core.api("/v1/messages", { method: "POST", id: randomUUID(), body: { text: "startup still serving" } })).status, 201);
  await wait_for_for_tests(() => startup.calls.length === 1);
  assert.equal(candidate.calls.length, 0);

  const status = await cli(["config", "status", "model"]);
  const response = await fetch(`http://127.0.0.1:${core.port}/v1/config/status/model`, {
    headers: { authorization: `Bearer ${management.CONFIG_AUTH_TOKEN}`, "x-hrafn-model-status": "candidate" },
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), status);
  assert.deepEqual([status.desired_version, status.effective_version, status.apply_state, status.apply_failure_reason, status.state, status.failure_reason],
    [1, 0, "failed", "AGENT_CREDENTIAL_UNAVAILABLE", "ready_for_new_runs", null]);
  assert.equal(status.selection.credential_ref, candidate_ref);
  assert.equal(status.effective_selection.credential_ref, startup_ref);
});

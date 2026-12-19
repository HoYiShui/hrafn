import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { open_private_json } from "../../src/config/private-json.js";
import { create_core_fixture_for_tests, reserve_port_for_tests, run_entry_for_tests, wait_for_for_tests } from "./core-fixture.js";

const full_model_id = "magpie/codex/full-model";

async function start_target_for_tests(t: TestContext, name: string) {
  const calls: { path: string | undefined; key: string | string[] | undefined; body: string }[] = [];
  let holds = 0;
  function reply(response: ServerResponse) {
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ id: `msg_${name}`, type: "message", role: "assistant", model: full_model_id,
      usage: { input_tokens: 2, output_tokens: 1 }, content: [{ type: "text", text: `Reply from ${name}` }],
      stop_reason: "end_turn", stop_sequence: null }));
  }
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    calls.push({ path: request.url, key: request.headers["x-api-key"], body: Buffer.concat(chunks).toString() });
    if (holds > 0) holds--;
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
    hold_next(count = 1) { holds = count; } };
}

test("confirmed choices take effect immediately for new Runs and recovery retains the original target", { timeout: 60_000 }, async t => {
  const core = await create_core_fixture_for_tests(t);
  const alpha = await start_target_for_tests(t, "alpha");
  const beta = await start_target_for_tests(t, "beta");
  const rotated_key = randomUUID();
  const HRAFN_CONFIG_DIR = mkdtempSync(join(realpathSync(tmpdir()), "hrafn-model-provider-"));
  t.after(() => rmSync(HRAFN_CONFIG_DIR, { force: true, recursive: true }));
  const shared = { HRAFN_DB_PATH: core.db, TOOL_RUNTIME_PORT: String(await reserve_port_for_tests()), TOOL_RUNTIME_TOKEN: randomUUID() };
  const management = { CONFIG_AUTH_TOKEN: randomUUID() };
  const registry = open_private_json(HRAFN_CONFIG_DIR, "provider");
  for (const [target, max_tokens] of [[alpha, 100], [beta, 200]] as const) {
    registry.create(target.name, { name: target.name, protocol: "messages", base_url: target.base_url, credential_ref: randomUUID(),
      api_key: target.key, timeout_ms: 2400, version: 1, enabled: true,
      models: [{ model: full_model_id, max_tokens, default_max_tokens: max_tokens - 10 }] });
  }

  function assert_redacted(output: string | Buffer) {
    for (const token of [alpha.key, beta.key, rotated_key, shared.TOOL_RUNTIME_TOKEN, management.CONFIG_AUTH_TOKEN]) {
      assert.equal(output.includes(token), false, "secret leaked");
    }
  }

  async function cli(args: string[], expected = 0) {
    const result = await core.cli(args, "", management);
    assert_redacted(result.stdout + result.stderr);
    assert.equal(result.status, expected, result.stderr);
    return JSON.parse(expected === 0 ? result.stdout : result.stderr);
  }

  async function select(args: string[], request_id: string) {
    const preview = await cli([...args, "--dry-run"]);
    assert.match(preview.preview_id, /^[\da-f]{64}$/);
    const confirmed = [...args, "--confirm", "--expected-version", String(preview.expected_version),
      "--preview-id", preview.preview_id, "--request-id", request_id];
    return { confirmed, receipt: await cli(confirmed) };
  }

  async function api(path: string, body?: object, id: string = randomUUID()) {
    const response = await fetch(`http://127.0.0.1:${core.port}${path}`, {
      headers: { Authorization: `Bearer ${management.CONFIG_AUTH_TOKEN}`, "Idempotency-Key": id, "Content-Type": "application/json" },
      ...(body && { method: "POST", body: JSON.stringify(body) }), signal: AbortSignal.timeout(6000),
    });
    const output = await response.text();
    assert_redacted(output);
    return { status: response.status, body: JSON.parse(output) };
  }

  let agent: ReturnType<typeof run_entry_for_tests> | undefined;
  t.after(async () => {
    agent?.child.kill("SIGKILL");
    await agent?.finished;
  });
  async function start_agent() {
    const worker = run_entry_for_tests("src/bootstrap/main.ts", ["--roles=agent"], { ...shared, HOME: dirname(core.db) });
    agent = worker;
    await wait_for_for_tests(() => worker.stdout.includes('"kind":"agent_ready"') || worker.child.exitCode !== null, 10_000);
    if (worker.child.exitCode !== null) {
      const stopped = await worker.finished;
      assert_redacted(stopped.stdout + stopped.stderr);
      assert.fail(stopped.stderr);
    }
    return worker;
  }

  await core.start({ ...shared, ...management, HRAFN_CONFIG_DIR });
  assert.equal((await cli(["config", "status", "model"])).failure_reason, "NO_MODEL_SELECTED");
  assert.deepEqual((await cli(["model", "list"])).models.map(({ provider, model }: { provider: string; model: string }) => [provider, model]),
    [["alpha", full_model_id], ["beta", full_model_id]]);
  assert.equal(alpha.calls.length + beta.calls.length, 0);

  const test_args = ["provider", "test", "alpha", full_model_id];
  const test_result = await select(test_args, "test-alpha");
  assert.equal(test_result.receipt.outcome, "passed");
  assert.deepEqual(await cli(test_result.confirmed), test_result.receipt);
  assert.equal(alpha.calls.length, 1);
  assert.equal(alpha.calls[0]?.key === alpha.key, true);
  assert.deepEqual(JSON.parse(alpha.calls[0]!.body), { model: full_model_id, max_tokens: 1, messages: [{ role: "user", content: "Ping" }] });

  const global_args = ["model", "use", "alpha", full_model_id];
  const first = await select(global_args, "global-alpha");
  const first_status = await cli(["config", "status", "model"]);
  assert.deepEqual([first_status.owner_role, first_status.state, first_status.version, first_status.effective_version], ["core", "ready_for_new_runs", 1, 1]);
  assert.deepEqual(await cli(first.confirmed), first.receipt);
  const stale_model = { scope: { kind: "global" }, choice: { name: "alpha", model: full_model_id }, confirmed: true,
    expected_version: 0, preview_id: first.confirmed[first.confirmed.indexOf("--preview-id") + 1] };
  assert.equal((await api("/v1/config/models/use", stale_model)).body.error.code, "REVISION_CONFLICT");
  assert.equal((await api("/v1/config/models/use", { ...stale_model, choice: { ...stale_model.choice, name: "beta" } }, "global-alpha"))
    .body.error.code, "IDEMPOTENCY_CONFLICT");
  assert.equal(alpha.calls.length + beta.calls.length, 1);

  const session = await core.api("/v1/sessions", { method: "POST", id: randomUUID(), body: { name: "Synthetic session" } });
  assert.equal(session.status, 200);
  const { session_ref } = await session.json() as { session_ref: string };
  const scope = ["--scope", `session:${session_ref}`];
  const session_status = () => cli(["config", "status", `model:session:${session_ref}`]);
  const override = await select([...global_args, ...scope, "--max-tokens", "71"], "session-alpha");
  const overridden = await session_status();
  assert.deepEqual([overridden.version, overridden.effective_version, overridden.effective.source, overridden.parameters.max_tokens.value],
    [1, 1, "session", 71]);

  const preference = { action: "set", key: "max_tokens", value: 78 };
  const pref_path = `/v1/preferences/session/${session_ref}`;
  const pref = await api(`${pref_path}/preview`, preference);
  assert.equal(pref.status, 200);
  assert.equal((await api(pref_path, { ...preference, confirmed: true,
    expected_version: pref.body.expected_version, preview_id: pref.body.preview_id })).status, 200);

  const original_worker = await start_agent();
  using sql = new DatabaseSync(core.db, { timeout: 1000 });
  const runs = sql.prepare(`SELECT r.id,r.status,r.claim_generation,b.binding_json FROM inbox_events e
    JOIN agent_runs r ON r.id=e.run_id JOIN run_model_bindings b ON b.run_id=r.id WHERE e.id=?`);
  async function send(text: string, session_scope = true) {
    const response = await core.api(session_scope ? `/v1/messages?scope=session:${session_ref}` : "/v1/messages?scope=general",
      { method: "POST", id: randomUUID(), body: { text } });
    assert.equal(response.status, 201);
    return (await response.json() as { event_ref: string }).event_ref;
  }
  async function finish(event: string) {
    await wait_for_for_tests(() => runs.get(event)?.status === "succeeded", 10_000);
    return runs.get(event);
  }

  alpha.hold_next();
  const running = await send("resume original Alpha");
  await wait_for_for_tests(() => alpha.calls.length === 2);
  const binding = runs.get(running)?.binding_json;
  assert.equal(JSON.parse(alpha.calls[1]!.body).max_tokens, 78);
  assert.equal(alpha.calls[1]!.path, "/alpha/v1/messages");

  async function apply_choice(selection: object) {
    const path = "/v1/config/models/use";
    const preview = await api(`${path}/preview`, selection);
    assert.equal(preview.status, 200);
    const applied = await api(path, { ...selection, confirmed: true, expected_version: preview.body.expected_version,
      preview_id: preview.body.preview_id });
    assert.equal(applied.status, 200);
    assert.equal(applied.body.version, 2);
  }
  await apply_choice({ scope: { kind: "global" }, choice: { name: "beta", model: full_model_id } });
  await apply_choice({ scope: { kind: "session", session_ref }, choice: null });
  const rotated = await api("/v1/config/credentials", { purpose: "provider", action: "rotate", id: "alpha",
    value: { api_key: rotated_key } });
  assert.equal(rotated.status, 200);
  original_worker.child.kill("SIGKILL");
  await original_worker.finished;
  sql.prepare("UPDATE agent_runs SET lease_expires_at=started_at+1 WHERE id=?").run(String(runs.get(running)?.id));
  await start_agent();
  const inherited = await session_status();
  assert.deepEqual([inherited.version, inherited.explicit, inherited.effective.source, inherited.parameters.max_tokens.value],
    [2, null, "global", 78]);
  const recovered = await finish(running);
  assert.equal(recovered?.binding_json, binding);
  assert.equal(recovered?.claim_generation, 2);
  assert.equal(alpha.calls.at(-1)?.body, alpha.calls[1]?.body);
  assert.ok(alpha.calls[1]?.key === alpha.key);
  assert.ok(alpha.calls.at(-1)?.key === rotated_key);

  await finish(await send("inherit Beta"));
  assert.equal(JSON.parse(beta.calls[0]!.body).model, full_model_id);
  assert.equal(JSON.parse(beta.calls[0]!.body).max_tokens, 78);
  await finish(await send("General uses Beta", false));
  assert.equal(JSON.parse(beta.calls[1]!.body).max_tokens, 190);
  assert.deepEqual(await cli(override.confirmed), override.receipt);
  const disabled = await api("/v1/config/credentials", { purpose: "provider", action: "update", id: "beta", value: { enabled: false } });
  assert.equal(disabled.status, 200);
  assert.equal((await session_status()).failure_reason, "PROVIDER_DISABLED");
  const blocked = await send("do not switch to Alpha");
  await wait_for_for_tests(() => runs.get(blocked)?.status === "failed");
  assert.deepEqual([alpha.calls.length, beta.calls.length], [3, 2]);
  const stopped = await select(["config", "disable", "model"], "global-stop");
  assert.equal(stopped.receipt.version, 3);
  assert.equal((await session_status()).state, "disabled");
  assert.equal((await cli([...global_args, "--dry-run"])).preview_id, null);
  assert_redacted(readFileSync(core.db));
  assert_redacted(readFileSync(`${core.db}-wal`));
});

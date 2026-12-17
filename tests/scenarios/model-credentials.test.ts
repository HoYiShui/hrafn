import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { build_role_env, parse_role_config } from "../../src/bootstrap/config.js";
import { create_core_fixture_for_tests, reserve_port_for_tests, run_entry_for_tests, wait_for_for_tests } from "./core-fixture.js";

function create_credential_directory_for_tests(t: TestContext) {
  const parent = mkdtempSync(join(realpathSync(tmpdir()), "hrafn-model-credential-"));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const directory = join(parent, "secrets");
  mkdirSync(directory, { mode: 0o700 });
  return directory;
}

function run_credential_admin_for_tests(directory: string, args: string[], input = "") {
  return run_entry_for_tests("src/bootstrap/agent-credentials.ts", args, { HRAFN_AGENT_SECRET_DIR: directory }, input).finished;
}

test("the Agent deployment accepts one model credential source and allowlists the reference pair only for Agent", () => {
  const LLM_MODEL = "synthetic-model";
  const HRAFN_MODEL_CREDENTIAL_REF = randomUUID();
  const HRAFN_AGENT_SECRET_DIR = "/synthetic/agent-secrets";
  const config = { LLM_MODEL, HRAFN_MODEL_CREDENTIAL_REF, HRAFN_AGENT_SECRET_DIR };
  assert.deepEqual(parse_role_config("agent", config), { kind: "ok", value: { kind: "agent", ...config } });
  assert.deepEqual(build_role_env("agent", config), config);
  for (const role of ["core", "reconciler"] as const) assert.deepEqual(build_role_env(role, config), {});
  for (const overrides of [
    { ANTHROPIC_API_KEY: randomUUID() }, { ANTHROPIC_AUTH_TOKEN: randomUUID() },
    { ANTHROPIC_BASE_URL: "https://example.invalid" },
    { HRAFN_MODEL_CREDENTIAL_REF: "../escape" }, { HRAFN_MODEL_CREDENTIAL_REF: undefined },
    { HRAFN_AGENT_SECRET_DIR: undefined }, { HRAFN_AGENT_SECRET_DIR: "/synthetic/../escape" },
  ]) assert.equal(parse_role_config("agent", { ...config, ...overrides }).kind, "error");
  const ANTHROPIC_API_KEY = randomUUID();
  assert.deepEqual(parse_role_config("agent", { LLM_MODEL, ANTHROPIC_API_KEY }),
    { kind: "ok", value: { kind: "agent", LLM_MODEL, ANTHROPIC_API_KEY } });
});

test("local credential administration returns metadata and rejects unsafe paths, links, permissions and input", { timeout: 25_000 }, async t => {
  const directory = create_credential_directory_for_tests(t);
  const key = randomUUID();
  const base_url = "https://model.example.invalid/gateway";
  const registration = { purpose: "messages", base_url: "https://MODEL.Example.invalid/gateway", api_key: key };
  const hostname_key = `model-${randomUUID()}`;
  const escaped_key = `%${key.charCodeAt(0).toString(16)}${key.slice(1)}`;
  const admin = (args: string[], input?: string) => run_credential_admin_for_tests(directory, args, input);
  const registered = await admin(["register"], JSON.stringify(registration));
  assert.equal(registered.status, 0, registered.stderr);
  assert.ok(!registered.stdout.includes(key));
  const { credential_ref } = JSON.parse(registered.stdout);
  assert.match(credential_ref, /^[0-9a-f-]{36}$/);
  assert.deepEqual(JSON.parse(registered.stdout), { credential_ref, purpose: "messages", base_url });
  const path = join(directory, credential_ref);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal((await admin(["get", credential_ref])).stdout, registered.stdout);
  const interactive_without_terminal = await admin(["register", "--interactive"], JSON.stringify(registration));
  assert.equal(interactive_without_terminal.status, 1);
  assert.equal(interactive_without_terminal.stdout, "");
  assert.equal(interactive_without_terminal.stderr, "Agent model credential operation failed\n");
  assert.deepEqual(readdirSync(directory), [credential_ref]);

  const sibling = join(dirname(directory), "sibling");
  linkSync(path, sibling);
  const hardlink_get = await admin(["get", credential_ref]);
  unlinkSync(sibling);
  chmodSync(path, 0o640);
  const open_file_get = await admin(["get", credential_ref]);
  chmodSync(path, 0o600);
  chmodSync(directory, 0o750);
  const open_directory_get = await admin(["get", credential_ref]);
  chmodSync(directory, 0o700);
  chmodSync(dirname(directory), 0o777);
  const writable_ancestor_get = await admin(["get", credential_ref]);
  chmodSync(dirname(directory), 0o700);
  const link_ref = randomUUID();
  symlinkSync(path, join(directory, link_ref));
  symlinkSync(dirname(directory), sibling);
  const stored = readFileSync(path, "utf8");
  writeFileSync(path, JSON.stringify({ ...JSON.parse(stored), base_url: `${base_url}/${key}` }));
  const embedded_key_get = await admin(["get", credential_ref]);
  writeFileSync(path, stored);
  const invalid = await Promise.all([
    admin(["register"], JSON.stringify({ ...registration, purpose: "other" })),
    admin(["register"], JSON.stringify({ ...registration, base_url: "http://model.example.invalid" })),
    admin(["register"], JSON.stringify({ ...registration, base_url: "https://model.example.invalid/?token=hidden" })),
    admin(["register"], JSON.stringify({ ...registration, base_url: `${base_url}/${key}/..` })),
    admin(["register"], JSON.stringify({ ...registration, base_url: `${base_url}/%invalid/${escaped_key}` })),
    admin(["register"], JSON.stringify({ ...registration, base_url: `https://${hostname_key.toUpperCase()}.example.invalid`, api_key: hostname_key })),
    admin(["register"], JSON.stringify({ ...registration, api_key: `${key}\n` })),
    admin(["register"], JSON.stringify({ ...registration, api_key: key.repeat(500) })),
    admin(["get", `../${credential_ref}`]), admin(["revoke", `../${credential_ref}`]),
    admin(["get", link_ref]), admin(["revoke", link_ref]),
    run_credential_admin_for_tests(join(sibling, "secrets"), ["get", credential_ref]),
  ]);
  for (const result of [hardlink_get, open_file_get, open_directory_get, writable_ancestor_get, embedded_key_get, ...invalid]) {
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr, "Agent model credential operation failed\n");
  }
  assert.equal((await admin(["get", credential_ref])).stdout, registered.stdout);
  const revoked = await Promise.all([admin(["revoke", credential_ref]), admin(["revoke", credential_ref])]);
  for (const result of revoked) {
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { credential_ref, status: "revoked" });
  }
  assert.equal((await admin(["get", credential_ref])).status, 1);
});

async function start_credential_dispatch_for_tests(t: TestContext, pause_at: "fetch" | "request") {
  const directory = create_credential_directory_for_tests(t);
  const key = randomUUID();
  const requests: { has_key: boolean; response: ServerResponse }[] = [];
  const server = createServer((req, response) => {
    req.resume();
    req.on("end", () => requests.push({ has_key: req.headers["x-api-key"] === key, response }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    const closed = new Promise<void>(resolve => server.close(() => resolve()));
    server.closeAllConnections();
    return closed;
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base_url = `http://127.0.0.1:${address.port}`;
  const registered = await run_credential_admin_for_tests(directory, ["register"], JSON.stringify({
    purpose: "messages", base_url, api_key: key,
  }));
  assert.equal(registered.status, 0, registered.stderr);
  const { credential_ref: ref } = JSON.parse(registered.stdout) as { credential_ref: string };
  const resume_path = join(dirname(directory), "resume");
  const proc = run_entry_for_tests("tests/scenarios/model-credential-dispatch.ts", [directory, ref, base_url, pause_at, resume_path], {});
  t.after(async () => { proc.child.kill("SIGKILL"); await proc.finished; });
  await wait_for_for_tests(() => proc.stdout === "paused\n");
  return { directory, ref, key, proc, requests, resume: () => writeFileSync(resume_path, ""),
    revoke: () => run_credential_admin_for_tests(directory, ["revoke", ref]) };
}

test("credential revocation and native fetch handoff are serialized across processes", { timeout: 20_000 }, async t => {
  const fixture = await start_credential_dispatch_for_tests(t, "fetch");
  const { directory, ref, key, proc, requests } = fixture;
  const attempted = await fixture.revoke();
  fixture.resume();
  await wait_for_for_tests(() => requests.length > 0 || proc.stdout.includes("first:"));
  if (attempted.status === 0) {
    assert.equal(requests.filter(request => request.has_key).length, 0,
      "loopback received the old key after the independent revocation reported success");
  }
  assert.equal(attempted.status, 1);
  assert.equal(attempted.stdout, "");
  assert.equal(attempted.stderr, "Agent model credential operation failed\n");
  const lock_name = ".messages-lock.sqlite";
  assert.deepEqual(readdirSync(directory).sort(), [lock_name, ref]);
  const lock = statSync(join(directory, lock_name));
  assert.equal(lock.size, 0);
  assert.equal(lock.mode & 0o7777, 0o600);
  assert.equal(requests.length, 1);
  assert.ok(requests[0]!.has_key);

  const revoked = await fixture.revoke();
  assert.equal(revoked.status, 0, revoked.stderr);
  assert.deepEqual(JSON.parse(revoked.stdout), { credential_ref: ref, status: "revoked" });
  assert.equal(proc.stdout, "paused\nnative_fetch\n");
  requests[0]!.response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
    id: "msg_synthetic", type: "message", role: "assistant", model: "synthetic-model",
    content: [{ type: "text", text: "Synthetic answer" }], stop_reason: "end_turn", stop_sequence: null,
    usage: { input_tokens: 10, output_tokens: 5 },
  }));
  const finished = await proc.finished;
  assert.equal(finished.status, 0, finished.stderr);
  assert.equal(finished.stdout, "paused\nnative_fetch\nfirst:reply\nsecond:unavailable\n");
  assert.ok(!(finished.stdout + finished.stderr + revoked.stdout + revoked.stderr).includes(key));
  assert.deepEqual(readdirSync(directory), [lock_name]);
  assert.equal(requests.length, 1);
});

test("successful revocation before handoff blocks an already initialized Messages client", { timeout: 15_000 }, async t => {
  const fixture = await start_credential_dispatch_for_tests(t, "request");
  const revoked = await fixture.revoke();
  assert.equal(revoked.status, 0, revoked.stderr);
  fixture.resume();
  const finished = await fixture.proc.finished;
  assert.equal(finished.status, 0, finished.stderr);
  assert.equal(finished.stdout, "paused\nfirst:unavailable\n");
  assert.equal(fixture.requests.length, 0);
});

test("credential revocation recovers after the process at handoff is killed", { timeout: 15_000 }, async t => {
  const fixture = await start_credential_dispatch_for_tests(t, "fetch");
  using probe = new DatabaseSync(join(fixture.directory, ".messages-lock.sqlite"), { timeout: 0 });
  assert.throws(() => probe.exec("BEGIN IMMEDIATE"), { errcode: 5 });
  fixture.proc.child.kill("SIGKILL");
  assert.equal((await fixture.proc.finished).signal, "SIGKILL");
  const revoked = await fixture.revoke();
  assert.equal(revoked.status, 0, revoked.stderr);
  assert.deepEqual(JSON.parse(revoked.stdout), { credential_ref: fixture.ref, status: "revoked" });
  assert.ok(!existsSync(join(fixture.directory, fixture.ref)));
  assert.equal(fixture.requests.length, 0);
});

test("revocation reports failure if the credential deletion cannot be synchronized", { timeout: 15_000 }, async t => {
  const directory = create_credential_directory_for_tests(t);
  const registered = await run_credential_admin_for_tests(directory, ["register"], JSON.stringify({
    purpose: "messages", base_url: "http://127.0.0.1:1", api_key: randomUUID(),
  }));
  assert.equal(registered.status, 0, registered.stderr);
  const { credential_ref: ref } = JSON.parse(registered.stdout) as { credential_ref: string };
  const fail_directory_sync = `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const fsync = fs.fsyncSync;
    fs.fsyncSync = fd => {
      if (fs.fstatSync(fd).isDirectory()) throw Object.assign(new Error("Synthetic fsync failure"), { code: "EIO" });
      fsync(fd);
    };
    syncBuiltinESMExports();
  `;
  const failed = await run_entry_for_tests("src/bootstrap/agent-credentials.ts", ["revoke", ref], {
    HRAFN_AGENT_SECRET_DIR: directory, NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(fail_directory_sync)}`,
  }).finished;
  assert.equal(failed.status, 1);
  assert.equal(failed.stdout, "");
  assert.equal(failed.stderr, "Agent model credential operation failed\n");
  assert.ok(!existsSync(join(directory, ref)));
  const retried = await run_credential_admin_for_tests(directory, ["revoke", ref]);
  assert.equal(retried.status, 0, retried.stderr);
  assert.deepEqual(JSON.parse(retried.stdout), { credential_ref: ref, status: "revoked" });
});

test("Messages checks an Agent credential up to dispatch and fails closed on target changes and revocation", { timeout: 40_000 }, async t => {
  const app = await create_core_fixture_for_tests(t);
  const directory = create_credential_directory_for_tests(t);
  const key = randomUUID();
  const model = "synthetic-credential-model";
  const pending: { path: string | undefined; body: string; key: string | undefined; authorization: string | undefined;
    response: import("node:http").ServerResponse }[] = [];
  const server = createServer((req, response) => {
    let body = "";
    req.setEncoding("utf8").on("data", chunk => { body += chunk; });
    req.on("end", () => pending.push({ path: req.url, body, response, key: req.headers["x-api-key"] as string | undefined,
      authorization: req.headers.authorization }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    const closed = new Promise<void>(resolve => server.close(() => resolve()));
    server.closeAllConnections();
    return closed;
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base_url = `http://127.0.0.1:${address.port}/gateway/`;
  const registered = await run_credential_admin_for_tests(directory, ["register"], JSON.stringify({ purpose: "messages", base_url, api_key: key }));
  assert.equal(registered.status, 0, registered.stderr);
  const ref: string = JSON.parse(registered.stdout).credential_ref;
  const env = { HRAFN_DB_PATH: app.db, API_PORT: String(app.port), API_AUTH_TOKEN: app.token,
    TOOL_RUNTIME_PORT: String(await reserve_port_for_tests()), TOOL_RUNTIME_TOKEN: randomUUID(), LLM_MODEL: model,
    HRAFN_AGENT_SECRET_DIR: directory, HRAFN_MODEL_CREDENTIAL_REF: ref, LLM_TIMEOUT_MS: "4000" };
  const entry = "src/bootstrap/main.ts";
  const proc = run_entry_for_tests(entry, ["--roles=core,agent"], env);
  t.after(async () => { proc.child.kill("SIGTERM"); await proc.finished; });
  await wait_for_for_tests(() => proc.stdout.includes("core_ready") && proc.stdout.includes("agent_ready"), 10_000);
  assert.equal(pending.length, 0);
  using sql = new DatabaseSync(app.db, { readOnly: true, timeout: 1000 });
  const run = sql.prepare(`SELECT r.status, json_extract(r.error_json,'$.kind') AS error
    FROM agent_runs r JOIN inbox_events e ON e.run_id=r.id WHERE e.id=?`);
  const failures = sql.prepare(`SELECT json_extract(c.state_json,'$.kind') AS kind FROM checkpoints c
    JOIN inbox_events e ON e.run_id=c.run_id WHERE e.id=?
      AND json_extract(c.state_json,'$.kind') IN ('failed','response_lost') ORDER BY c.sequence`);
  async function send(text: string) {
    const response = await app.api("/v1/messages", { method: "POST", id: randomUUID(), body: { text } });
    assert.equal(response.status, 201);
    const receipt = await response.json() as { event_ref: string };
    return receipt.event_ref;
  }
  async function get_request(index: number) {
    await wait_for_for_tests(() => pending[index] !== undefined);
    const request = pending[index]!;
    assert.equal(request.path, "/gateway/v1/messages");
    assert.ok(request.key === key);
    assert.equal(request.authorization, undefined);
    assert.ok(!request.body.includes(key) && !request.body.includes(ref));
    return request.response;
  }
  function reply(content: object[], stop_reason = "end_turn") {
    return JSON.stringify({ id: "msg_synthetic", type: "message", role: "assistant", model, content, stop_reason,
      stop_sequence: null, usage: { input_tokens: 10, output_tokens: 5 } });
  }

  const first = await send("Synthetic request before revocation");
  (await get_request(0)).writeHead(307, { location: "/redirected" }).end();
  const echoed = reply([{ type: "text", text: key }]).replace(key, `\\u00${key.charCodeAt(0).toString(16)}${key.slice(1)}`);
  (await get_request(1)).writeHead(200, { "content-type": "application/json" }).end(echoed);
  (await get_request(2)).writeHead(200, { "content-type": "application/json" }).end(reply([{ type: "text", text: "Synthetic answer" }]));
  await wait_for_for_tests(() => run.get(first)?.status === "succeeded");
  assert.deepEqual(failures.all(first).map(row => row.kind), ["response_lost", "failed"]);

  const credential_path = join(directory, ref);
  const original = readFileSync(credential_path, "utf8");
  for (const changed of [{ base_url: `${base_url}other/` }, { purpose: "other" }]) {
    writeFileSync(credential_path, JSON.stringify({ ...JSON.parse(original), ...changed }));
    const blocked = await send("Synthetic request against a changed credential");
    await wait_for_for_tests(() => run.get(blocked)?.error === "model_unavailable");
    assert.equal(pending.length, 3);
  }
  writeFileSync(credential_path, original);
  const followup = await send("Synthetic request with another Messages step");
  const in_flight = await get_request(3);
  const revoked = await run_credential_admin_for_tests(directory, ["revoke", ref]);
  assert.equal(revoked.status, 0, revoked.stderr);
  in_flight.writeHead(200, { "content-type": "application/json" }).end(reply([
    { type: "tool_use", id: "synthetic_health", name: "get_health_status", input: {} },
  ], "tool_use"));
  await wait_for_for_tests(() => run.get(followup)?.error === "model_unavailable");
  const after = await send("Synthetic request after revocation");
  await wait_for_for_tests(() => run.get(after)?.error === "model_unavailable");
  assert.equal(pending.length, 4);

  const cli = await app.cli(["inspect", "--db", app.db]);
  assert.equal(cli.status, 0, cli.stderr);
  assert.ok(!(cli.stdout + cli.stderr).includes(key) && !cli.stdout.includes(ref));
  const admin_in_cli = await app.cli(["agent:credential", "get", ref]);
  assert.equal(admin_in_cli.status, 2);
  for (const table of ["agent_runs", "model_calls", "checkpoints", "inbox_events"]) {
    const contents = JSON.stringify(sql.prepare(`SELECT * FROM ${table}`).all());
    assert.ok(!contents.includes(key) && !contents.includes(ref));
  }
  const bindings = sql.prepare("SELECT binding_json FROM run_model_bindings").all();
  assert.ok(bindings.length > 0);
  for (const binding of bindings) {
    assert.equal(JSON.parse(String(binding.binding_json)).selection.credential_ref, ref);
  }
  for (const suffix of ["", "-wal"]) {
    const bytes = readFileSync(app.db + suffix);
    assert.ok(!bytes.includes(key));
  }

  const unused_db = join(dirname(directory), "no-db.sqlite");
  for (const process_entry of [entry, "src/bootstrap/role-process.ts"]) {
    const missing = await run_entry_for_tests(process_entry, ["--roles=agent"], { ...env, HRAFN_DB_PATH: unused_db }).finished;
    assert.equal(missing.status, 1);
    assert.equal(missing.stdout, "");
    assert.match(missing.stderr, /^agent: service unavailable$/m);
    assert.ok(!missing.stderr.includes(key) && !missing.stderr.includes(ref) && !existsSync(unused_db));
    const mixed = await run_entry_for_tests(process_entry, ["--roles=agent"], {
      ...env, HRAFN_DB_PATH: unused_db, ANTHROPIC_API_KEY: key,
    }).finished;
    assert.equal(mixed.status, 1);
    assert.equal(mixed.stdout, "");
    assert.equal(mixed.stderr, "agent: HRAFN_MODEL_CREDENTIAL_REF: invalid configuration\n");
  }
  proc.child.kill("SIGTERM");
  const stopped = await proc.finished;
  assert.equal(stopped.status, 0, stopped.stderr);
  assert.ok(!(stopped.stdout + stopped.stderr).includes(key) && !stopped.stdout.includes(ref));
});

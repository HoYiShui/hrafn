import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { z } from "zod";
import { create_core_fixture_for_tests, reserve_port_for_tests, run_entry_for_tests, wait_for_for_tests } from "../scenarios/core-fixture.js";

const model = "synthetic-session-scheduling";
const work = z.object({ scope: z.object({ scope_ref: z.uuid() }), run_ref: z.uuid(), claim_generation: z.int() });

async function serve_for_tests(t: TestContext, reply: (req: IncomingMessage, res: ServerResponse, body: string) => void | Promise<void>) {
  const errors: unknown[] = [];
  const server = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      await reply(req, res, Buffer.concat(chunks).toString());
    } catch (error) { errors.push(error); res.destroy(); }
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
    assert.deepEqual(errors, []);
  });
  return address.port;
}

type AccessFault = number | "timeout";

async function setup_scheduling_for_tests(t: TestContext, session_access_fault: (scope_ref: string) => AccessFault | undefined) {
  const core = await create_core_fixture_for_tests(t);
  const tools = { TOOL_RUNTIME_PORT: String(await reserve_port_for_tests()), TOOL_RUNTIME_TOKEN: randomUUID() };
  let core_process = await core.start(tools);
  async function restart_core() {
    core_process.child.kill("SIGTERM");
    const stopped = await core_process.finished;
    assert.equal(stopped.status, 0, stopped.stderr);
    core_process = await core.start(tools);
  }
  const sql = new DatabaseSync(core.db, { readOnly: true, timeout: 1000 });
  t.after(() => sql.close());
  const requests: string[] = [];
  const model_port = await serve_for_tests(t, (req, res, body) => {
    assert.equal(req.url, "/v1/messages");
    requests.push(body);
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ id: randomUUID(), role: "assistant", type: "message", model, stop_reason: "end_turn",
      usage: { input_tokens: 42, output_tokens: 12 }, content: [{ type: "text", text: "synthetic reply" }] }));
  });
  const attempts: z.infer<typeof work>[] = [];
  const authorized = new Set<string>();
  const tool_port = await serve_for_tests(t, async (req, res, body) => {
    assert.equal(req.headers.authorization, `Bearer ${tools.TOOL_RUNTIME_TOKEN}`);
    const access = req.url === "/v1/session/access" ? work.parse(JSON.parse(body)) : undefined;
    if (access) {
      attempts.push(access);
      const fault = session_access_fault(access.scope.scope_ref);
      if (fault === "timeout") return;
      if (fault) {
        res.writeHead(fault, { "content-type": "application/json" }).end('{"error":"synthetic access failure"}');
        return;
      }
    }
    assert.ok(req.url === "/v1/session/access" || req.url === "/v1/general/access" || req.url === "/v1/tools" || req.url === "/v1/model/invoke");
    const response = await fetch(`http://127.0.0.1:${tools.TOOL_RUNTIME_PORT}${req.url}`, {
      method: "POST", headers: { authorization: `Bearer ${tools.TOOL_RUNTIME_TOKEN}`, "content-type": "application/json" },
      body, signal: AbortSignal.timeout(4000),
    });
    const data = await response.text();
    if (access && response.ok) authorized.add(access.scope.scope_ref);
    res.writeHead(response.status, { "content-type": "application/json" }).end(data);
  });
  async function start_agent() {
    const agent = run_entry_for_tests("src/bootstrap/main.ts", ["--roles=agent"], { ...tools, HRAFN_DB_PATH: core.db,
      TOOL_RUNTIME_PORT: String(tool_port), TEST_MODEL_KEY: randomUUID(), TEST_MODEL: model,
      TEST_MODEL_URL: `http://127.0.0.1:${model_port}`, TEST_MODEL_TIMEOUT: "2000" });
    t.after(async () => { agent.child.kill("SIGTERM"); await agent.finished; });
    await wait_for_for_tests(() => agent.stdout.includes("agent_ready"));
  }
  async function send(id: string, query = "") {
    const response = await core.api(`/v1/messages${query}`, { method: "POST", id, body: { text: `synthetic ${id}` } });
    assert.equal(response.status, 201);
    const { event_ref, scope_ref } = z.object({ event_ref: z.uuid(), scope_ref: z.uuid() }).parse(await response.json());
    return { id, query, event_ref, scope_ref };
  }
  async function send_session(id: string) {
    const response = await core.api("/v1/sessions", { method: "POST", id: `create-${id}`, body: { name: id } });
    assert.equal(response.status, 200);
    const { session_ref } = z.object({ session_ref: z.uuid() }).parse(await response.json());
    return send(id, `?scope=session:${session_ref}`);
  }
  function state(event_ref: string) {
    return sql.prepare("SELECT semantic_status,run_id FROM inbox_events WHERE id=?").get(event_ref);
  }
  function get_run(scope_ref: string) {
    return sql.prepare("SELECT id,status,claim_generation,lease_expires_at FROM agent_runs WHERE scope_id=?").get(scope_ref);
  }
  return { ...core, sql, requests, attempts, authorized, restart_core, start_agent, send, send_session, state, get_run };
}

test("four Sessions on a core without Session access leave room for late General and resume on upgrade", { timeout: 25_000 }, async t => {
  let upgraded = false;
  const app = await setup_scheduling_for_tests(t, () => upgraded ? undefined : 404);
  const sessions = await Promise.all(Array.from({ length: 4 }, (_, i) => app.send_session(`session-${i}`)));
  await app.start_agent();
  await wait_for_for_tests(() => new Set(app.attempts.map(attempt => attempt.scope.scope_ref)).size === sessions.length);
  const original = sessions.map(({ scope_ref }) => app.get_run(scope_ref));
  const general = await app.send("late-general");
  try {
    await wait_for_for_tests(() => app.get_run(general.scope_ref)?.status === "succeeded", 4500);
  } finally {
    t.diagnostic(`404 responses=${app.attempts.length}, General state=${app.get_run(general.scope_ref)?.status ?? "unclaimed"}, model requests=${app.requests.length}`);
  }
  assert.equal(app.requests.length, 1);
  assert.ok(app.requests[0]?.includes(general.event_ref));
  for (const [i, { scope_ref, event_ref }] of sessions.entries()) {
    assert.deepEqual({ ...app.state(event_ref) }, { semantic_status: "pending", run_id: null });
    assert.deepEqual(app.get_run(scope_ref), original[i], "access rejection must not renew the claim");
  }

  await wait_for_for_tests(() => sessions.every(({ scope_ref }, i) =>
    Number(app.get_run(scope_ref)?.claim_generation) > Number(original[i]?.claim_generation)), 9000);
  assert.equal(app.requests.length, 1, "Session must not dispatch while the access route is absent");
  for (const { scope_ref } of sessions) {
    const attempts = app.attempts.filter(attempt => attempt.scope.scope_ref === scope_ref);
    assert.ok(attempts.length <= 4, "two generations must not spin on rejected access");
  }
  await app.restart_core();
  upgraded = true;
  await wait_for_for_tests(() => sessions.every(({ scope_ref }) => app.get_run(scope_ref)?.status === "succeeded"), 9000);

  assert.equal(app.requests.length, sessions.length + 1);
  for (const [i, { id, query, scope_ref, event_ref }] of [...sessions, general].entries()) {
    const run = app.get_run(scope_ref);
    if (i < sessions.length) assert.equal(run?.id, original[i]?.id);
    assert.deepEqual({ ...app.state(event_ref) }, { semantic_status: "processed", run_id: run?.id });
    assert.equal(app.requests.filter(body => body.includes(event_ref)).length, 1);
    const result = await app.api(`/v1/results/${id}${query}`);
    assert.equal(result.status, 200);
    assert.equal(z.object({ text: z.string() }).parse(await result.json()).text, "synthetic reply");
  }
  assert.equal(app.sql.prepare("SELECT count(*) n FROM tool_calls WHERE status='succeeded'").get()?.n, sessions.length + 1);
  t.diagnostic(`upgrade kept ${sessions.length} original Runs and processed ${sessions.length + 1} inputs once each`);
});

test("a ready Session gets a turn ahead of repeated claims whose access times out", { timeout: 20_000 }, async t => {
  let healthy_scope: string | undefined;
  const app = await setup_scheduling_for_tests(t, scope_ref => scope_ref === healthy_scope ? undefined : "timeout");
  const sessions = await Promise.all(Array.from({ length: 9 }, (_, i) => app.send_session(`session-${i}`)));
  const healthy = sessions.reduce((last, session) => session.scope_ref > last.scope_ref ? session : last);
  healthy_scope = healthy.scope_ref;
  await app.start_agent();
  await wait_for_for_tests(() => app.get_run(healthy.scope_ref)?.status === "succeeded", 11000);
  const first_healthy_attempt = app.attempts.findIndex(attempt => attempt.scope.scope_ref === healthy.scope_ref);
  const earlier = app.attempts.slice(0, first_healthy_attempt);
  assert.equal(new Set(earlier.map(attempt => attempt.scope.scope_ref)).size, 8);
  assert.ok(earlier.filter(attempt => attempt.claim_generation > 1).length < 4);
  assert.equal(app.requests.length, 1);
  assert.ok(app.requests[0]?.includes(healthy.event_ref));
  for (const { scope_ref, event_ref } of sessions) {
    if (scope_ref !== healthy.scope_ref) assert.equal(app.state(event_ref)?.semantic_status, "pending");
  }
  t.diagnostic(`eight stalled scopes probed, healthy scope dispatched before four reclaims filled the worker slots`);
});

test("four Sessions with stalled access yield to late General", async t => {
  const app = await setup_scheduling_for_tests(t, () => "timeout");
  const sessions = await Promise.all(Array.from({ length: 4 }, (_, i) => app.send_session(`session-${i}`)));
  await app.start_agent();
  await wait_for_for_tests(() => new Set(app.attempts.map(attempt => attempt.scope.scope_ref)).size === sessions.length);
  const general = await app.send("late-general");
  await wait_for_for_tests(() => app.get_run(general.scope_ref)?.status === "succeeded");

  assert.equal(app.requests.length, 1);
  assert.ok(app.requests[0]?.includes(general.event_ref));
  for (const { event_ref } of sessions) {
    assert.deepEqual({ ...app.state(event_ref) }, { semantic_status: "pending", run_id: null });
  }
});

test("renewal errors yield the slot after authorization and leave the input recoverable", { timeout: 15_000 }, async t => {
  const app = await setup_scheduling_for_tests(t, () => undefined);
  await app.start_agent();
  using faults = new DatabaseSync(app.db, { timeout: 1000 });
  faults.exec(`CREATE TRIGGER inject_session_renewal_failure BEFORE UPDATE OF lease_expires_at ON agent_runs
    WHEN NEW.claim_generation=OLD.claim_generation
      AND (SELECT kind FROM conversation_scopes WHERE id=OLD.scope_id)='session'
      AND NEW.lease_expires_at>OLD.lease_expires_at
    BEGIN SELECT RAISE(ABORT, 'synthetic renewal failure'); END`);
  const sessions = await Promise.all(Array.from({ length: 4 }, (_, i) => app.send_session(`session-${i}`)));
  await wait_for_for_tests(() => app.authorized.size === sessions.length);
  const general = await app.send("late-general");
  await wait_for_for_tests(() => app.get_run(general.scope_ref)?.status === "succeeded", 2500);
  assert.equal(app.requests.length, 1);
  assert.ok(app.requests[0]?.includes(general.event_ref));
  for (const session of sessions) {
    assert.equal(app.state(session.event_ref)?.semantic_status, "pending");
    assert.equal(app.attempts.filter(attempt => attempt.scope.scope_ref === session.scope_ref).length, 1);
  }
  const initial = sessions.map(({ scope_ref }) => z.object({ id: z.string(), claim_generation: z.int(), lease_expires_at: z.int() })
    .parse(app.get_run(scope_ref)));
  const last_expiry = Math.max(...initial.map(run => run.lease_expires_at));
  faults.exec("DROP TRIGGER inject_session_renewal_failure");
  await wait_for_for_tests(() => sessions.every(({ scope_ref }) => app.get_run(scope_ref)?.status === "succeeded"),
    Math.max(0, last_expiry - Date.now()) + 2500);
  for (const [index, { scope_ref, event_ref }] of sessions.entries()) {
    const run = app.get_run(scope_ref);
    const previous = initial[index];
    assert.ok(previous && run);
    assert.equal(run.id, previous.id);
    assert.equal(run.claim_generation, previous.claim_generation + 1);
    assert.deepEqual({ ...app.state(event_ref) }, { semantic_status: "processed", run_id: previous.id });
    assert.equal(app.requests.filter(body => body.includes(event_ref)).length, 1);
  }
  assert.equal(app.requests.length, sessions.length + 1);
  t.diagnostic(`four original Runs reclaimed and completed ${Date.now() - last_expiry} ms after the last lease expired`);
});

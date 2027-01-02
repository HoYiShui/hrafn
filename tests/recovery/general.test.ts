import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempDisposableSync, readFileSync, readlinkSync, renameSync, symlinkSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test, type TestContext } from "node:test";
import { setTimeout } from "node:timers/promises";
import { z } from "zod";
import { build_role_env } from "../../src/bootstrap/config.js";
import { parse_general_reply } from "../../src/contracts/general.js";
import { create_core_fixture_for_tests, reserve_port_for_tests, run_entry_for_tests, wait_for_for_tests } from "../scenarios/core-fixture.js";
import { register_http_cleanup_for_tests, start_http_fixture_for_tests } from "../scenarios/http-fixture.js";
import { create_telegram_fixture_for_tests, telegram_message_for_tests } from "../scenarios/telegram-fixture.js";

// Keep the transform cache private to this suite and available to replacement Core processes.
const role_tmp = mkdtempDisposableSync(join(tmpdir(), "hrafn-general-roles-"));
after(() => role_tmp.remove());

const model = "synthetic-messages";
const usage = { input_tokens: 23, output_tokens: 17, cache_creation_input_tokens: 5, cache_read_input_tokens: 7 };
const answer = "账户和行情尚未接入。";
const reads = ["first", "second"].map(id => ({ type: "tool_use", name: "get_health_status", input: {}, id }));
const completion = { type: "tool_use", name: "record_general_input_processing", id: "done", input: {
  basis: "Answered the question", outcome: { kind: "reply", reply: { content: answer } },
} };
const text = { type: "text", text: answer };
const private_marker = "synthetic-private-";
const thinking = { type: "thinking", thinking: `${private_marker}block`, signature: ` ${private_marker}signature+/==\n` };
const redacted = { type: "redacted_thinking", data: `${private_marker}data+/==` };
const request = z.object({ model: z.literal(model), max_tokens: z.int().positive().exactOptional(), stream: z.boolean(),
  messages: z.array(z.object({ role: z.string(), content: z.unknown() })), tools: z.array(z.object({ name: z.string() })) });
const tool_request = z.object({ host: z.object({ tool_call_ref: z.string(), input_ref: z.string(), claim_generation: z.int() }).passthrough(),
  tool_name: z.string(), args: z.object({}).passthrough() }).passthrough();

type Child = ReturnType<typeof run_entry_for_tests>;
async function stop_for_tests(child: Child) {
  child.child.kill("SIGTERM");
  const exit = await child.finished;
  assert.equal(exit.status, 0, exit.stderr);
}

async function wait_for_child_ready_for_tests(proc: Child, ...markers: string[]) {
  const exited = () => proc.child.exitCode !== null || proc.child.signalCode !== null;
  await wait_for_for_tests(() => exited() || markers.every(marker => proc.stdout.includes(`"kind":"${marker}"`)), 9000);
  if (exited()) assert.fail((await proc.finished).stderr);
}

async function kill_worker_for_tests(agent: Child) {
  const child = execFileSync("pgrep", ["-P", String(agent.child.pid), "-f", "role-process[.]ts"], { encoding: "utf8" }).trim();
  assert.match(child, /^\d+$/);
  process.kill(Number(child), "SIGKILL");
  assert.equal((await agent.finished).status, 1);
}

async function wait_for_stage_for_tests(stage: string, test: () => boolean, snapshot: () => object, deadline_ms = 5000) {
  const started = performance.now();
  try {
    await wait_for_for_tests(test, deadline_ms);
  } catch (cause) {
    const elapsed_ms = Math.round(performance.now() - started);
    throw new Error(`${stage} (${elapsed_ms}ms elapsed, ${deadline_ms}ms deadline) ${JSON.stringify(snapshot())}`, { cause });
  }
}

async function wait_for_child_markers_for_tests(proc: Child, stage: string, markers: string[]) {
  const snapshot = () => ({
    expected: markers, seen: markers.filter(marker => proc.stdout.includes(`"kind":"${marker}"`)),
    exit_code: proc.child.exitCode, signal: proc.child.signalCode,
  });
  await wait_for_stage_for_tests(stage, () => {
    const state = snapshot();
    assert.ok(state.exit_code === null && state.signal === null, "child exited before reporting readiness");
    return state.seen.length === markers.length;
  }, snapshot, 9000);
}

async function serve_for_tests(t: TestContext, reply: (body: string, path: string, res: ServerResponse) => Promise<void>,
  errors: unknown[] = [],
) {
  const server = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      await reply(Buffer.concat(chunks).toString(), req.url ?? "", res);
    } catch (error) { errors.push(error); res.destroy(); }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  register_http_cleanup_for_tests(t, server, errors);
  return String(address.port);
}

async function create_general_for_tests(t: TestContext, replay: (index: number, res: ServerResponse) => object[] | void) {
  const children = new Set<Child>();
  let connection: DatabaseSync | undefined;
  t.after(async () => {
    for (const proc of children) proc.child.kill("SIGTERM");
    for (const proc of children) {
      const { stderr, stdout } = await proc.finished;
      for (const secret of [env.TOOL_RUNTIME_TOKEN, env.TEST_MODEL_KEY, core.token, private_marker]) {
        assert.ok(!(stderr + stdout).includes(secret));
      }
    }
    connection?.close();
  });
  const core = await create_core_fixture_for_tests(t);
  const requests: z.infer<typeof request>[] = [];
  const port = await start_http_fixture_for_tests(t, async (body, { url: path = "" }, res) => {
    assert.equal(path, "/v1/messages");
    const stored = sql().prepare(`SELECT m.request_json, (SELECT count(*) FROM checkpoints c
      WHERE c.run_id=s.run_id AND c.step_id=m.step_id AND c.state_json->>'$.model_call_ref'=m.id
        AND c.state_json->>'$.kind'='model_stream_dispatch' AND c.sequence>coalesce((SELECT max(r.sequence)
          FROM checkpoints r WHERE r.run_id=s.run_id AND r.step_id=m.step_id AND r.state_json->>'$.model_call_ref'=m.id
            AND r.state_json->>'$.kind'='model_retry_dispatch'),0)) AS streamed
      FROM model_calls m JOIN agent_steps s ON s.id=m.step_id WHERE m.status='running' ORDER BY m.rowid DESC LIMIT 1`).get();
    const saved = JSON.parse(String(stored?.request_json));
    assert.equal(saved.stream, false);
    assert.ok(stored?.streamed === 0 || stored?.streamed === 1);
    assert.deepEqual({ ...saved, stream: stored.streamed === 1 }, JSON.parse(body));
    for (const secret of [env.TOOL_RUNTIME_TOKEN, env.TEST_MODEL_KEY, core.token]) assert.ok(!body.includes(secret));
    const parsed = request.parse(JSON.parse(body));
    assert.deepEqual(parsed.tools.map(tool => tool.name).sort(),
      ["get_candles", "get_health_status", "get_market_snapshot", "record_general_input_processing"]);
    requests.push(parsed);
    const content = replay(requests.length, res);
    if (!content) return;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ id: `msg_${requests.length}`, role: "assistant", type: "message", model, usage, content,
      stop_reason: content.some(block => "id" in block) ? "tool_use" : "end_turn", stop_sequence: null }));
  });
  const env = { HRAFN_DB_PATH: core.db, HRAFN_CONFIG_DIR: `${core.db}.config`,
    API_PORT: String(core.port), API_AUTH_TOKEN: core.token,
    TOOL_RUNTIME_PORT: String(await reserve_port_for_tests()), TOOL_RUNTIME_TOKEN: randomUUID(),
    TEST_MODEL: model, TEST_MODEL_URL: `http://127.0.0.1:${port}`, TEST_MODEL_KEY: randomUUID(), TEST_MODEL_TIMEOUT: "1500" };
  function sql() { return connection ??= new DatabaseSync(core.db, { timeout: 1000 }); }
  async function start(selection: string, extra: NodeJS.ProcessEnv = {}) {
    // Reuse tsx's transforms across real process restarts inside this fixture's temporary directory.
    const proc = run_entry_for_tests("src/bootstrap/main.ts", [`--roles=${selection}`], {
      TMPDIR: role_tmp.path, ...env, ...extra,
    });
    children.add(proc);
    await wait_for_child_markers_for_tests(proc, `start General ${selection}`, selection.split(",").map(role => `${role}_ready`));
    return proc;
  }
  async function prepare_core_for_tests(extra: NodeJS.ProcessEnv) {
    const proc = run_entry_for_tests("tests/recovery/general-core-process.ts", ["--roles=core"], {
      ...build_role_env("core", { ...env, ...extra }), TMPDIR: dirname(core.db),
    }, null);
    children.add(proc);
    await wait_for_child_markers_for_tests(proc, "load replacement Core modules", ["core_prepared"]);
    return async () => {
      proc.child.stdin.end("start");
      await wait_for_child_markers_for_tests(proc, "start replacement Core after shutdown", ["core_ready"]);
    };
  }
  async function send(id: string) {
    const response = await core.api("/v1/messages", { method: "POST", id, body: { text: `question ${id}` } });
    assert.equal(response.status, 201);
    return z.object({ event_ref: z.uuid() }).parse(await response.json()).event_ref;
  }
  function invoke(body: object, token: string = env.TOOL_RUNTIME_TOKEN, path = "/v1/tools") {
    return fetch(`http://127.0.0.1:${env.TOOL_RUNTIME_PORT}${path}`, { method: "POST", redirect: "error",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(4000) });
  }
  async function interrupt_model_replies_for_tests() {
    let seen = 0;
    const errors: unknown[] = [];
    const port = await serve_for_tests(t, async (body, path, res) => {
      const response = await invoke(JSON.parse(body), env.TOOL_RUNTIME_TOKEN, path);
      const receipt = await response.text();
      if (path === "/v1/model/invoke") {
        assert.equal(response.status, 200);
        assert.equal(JSON.parse(receipt).kind, "reply");
        seen++;
        if (seen < 3) return void res.destroy();
        assert.equal(seen, 3);
        return;
      }
      res.writeHead(response.status).end(receipt);
    }, errors);
    return { port, errors, get seen() { return seen; } };
  }
  const recovered: unknown[] = [];
  function proxy_tools(on_tool: (body: string, res: ServerResponse) => Promise<void>, offline = () => false) {
    return start_http_fixture_for_tests(t, async (body, { url: path = "" }, res) => {
      if (path === "/v1/tools") return on_tool(body, res);
      if (path === "/v1/model/invoke") {
        const result = await invoke(JSON.parse(body), env.TOOL_RUNTIME_TOKEN, path);
        return void res.writeHead(result.status).end(await result.text());
      }
      assert.equal(path, "/v1/general/access");
      const work = z.strictObject({ run_ref: z.uuid(), claim_generation: z.int().positive(),
        scope: z.strictObject({ kind: z.literal("general"), scope_ref: z.uuid() }),
        bound_inputs_only: z.literal(true).optional() }).parse(JSON.parse(body));
      if (offline()) return void res.writeHead(503).end();
      const response = await invoke(work, env.TOOL_RUNTIME_TOKEN, path);
      const data = await response.text();
      if (response.ok) recovered.push(...z.object({ receipts: z.array(z.unknown()) }).parse(JSON.parse(data)).receipts);
      res.writeHead(response.status).end(data);
    });
  }
  return { ...core, requests, sql, start, prepare_core_for_tests, send, invoke, proxy_tools, recovered, env, interrupt_model_replies_for_tests };
}

test("the running core and agent children have independent allowlisted environments", async t => {
  const app = await create_general_for_tests(t, () => [text]);
  const telegram = await create_telegram_fixture_for_tests(t);
  const unrelated = randomUUID();
  const exchange = randomUUID();
  const launcher = await app.start("core,agent", { ...telegram.env_for_database(app.db), UNRELATED_SECRET: unrelated,
    BACKPACK_API_SECRET: exchange, BACKPACK_API_KEY: randomUUID() });
  const pids = execFileSync("pgrep", ["-P", String(launcher.child.pid), "-f", "role-process[.]ts"],
    { encoding: "utf8" }).trim().split(/\s+/);
  assert.equal(pids.length, 2);
  const environments = pids.map(pid => process.platform === "linux"
    ? readFileSync(`/proc/${pid}/environ`, "utf8")
    : execFileSync("ps", ["eww", "-p", pid, "-o", "command="], { encoding: "utf8" }));
  const agent = environments.find(env => !env.includes(app.token));
  const core = environments.find(env => env.includes(app.token));
  assert.ok(agent && core && agent !== core);
  assert.ok(!core.includes(app.env.TEST_MODEL_KEY) && !core.includes(telegram.token));
  assert.ok(!agent.includes(app.env.TEST_MODEL_KEY) && !agent.includes("HRAFN_CONFIG_DIR"));
  assert.ok(!core.includes(exchange), "06 does not need exchange credentials in either child");
  assert.ok(!agent.includes(app.token) && !agent.includes(telegram.token) && !agent.includes(exchange));
  for (const env of environments) {
    assert.ok(env.includes(app.env.TOOL_RUNTIME_TOKEN) && env.includes(app.db));
    assert.ok(!env.includes(unrelated));
  }
});

test("General uses the original tool IDs, saves usage and publishes only the request's own result", async t => {
  const app = await create_general_for_tests(t, n => n === 1 ? reads : [text]);
  await app.start("agent,core");
  assert.equal((await app.invoke({}, app.token)).status, 401);
  assert.equal((await app.api("/v1/tools", { method: "POST", body: {} })).status, 404);
  const ref = await app.send("mine");
  const db = app.sql();
  await wait_for_for_tests(() => !!db.prepare("SELECT 1 FROM agent_runs WHERE status='succeeded'").get());
  assert.equal(app.requests.length, 2);
  assert.deepEqual(app.requests.map(request => request.stream), [true, true]);
  assert.ok(JSON.stringify(app.requests[0]).includes("question mine"));
  assert.ok(JSON.stringify(app.requests[0]).includes(ref));
  assert.deepEqual(app.requests[1]?.messages.at(-2), { role: "assistant", content: reads });
  const results = z.array(z.object({ type: z.literal("tool_result"), tool_use_id: z.string(), content: z.string() }))
    .parse(app.requests[1]?.messages.at(-1)?.content);
  assert.deepEqual(results.map(item => item.tool_use_id), ["first", "second"]);
  for (const item of results) assert.deepEqual(JSON.parse(item.content), {
    core: "ready", accounts: "not_connected", market_data: "not_connected", desired: null, pending: [],
  });
  for (const row of db.prepare("SELECT * FROM model_calls").all()) {
    assert.deepEqual(JSON.parse(String(row.response_json)).usage, usage);
    assert.deepEqual([row.input_tokens, row.output_tokens, row.cached_tokens], [23, 17, 7]);
  }
  const result = await app.cli(["result", "--request-id", "mine"]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).text, answer);
  assert.equal(JSON.parse(result.stdout).delivery.status, "available");
  assert.ok(!result.stdout.includes("question mine"));
  assert.equal((await app.cli(["result", "--request-id", "other"])).status, 9);
  assert.equal((await app.api("/v1/results/mine", { authorized: false })).status, 401);
  assert.equal((await app.api("/v1/results/mine?telegram_user_id=42")).status, 404);
});

function assert_private_blocks_confined_for_tests(db: DatabaseSync) {
  for (const table of ["agent_runs", "agent_steps", "checkpoints", "run_events", "jobs", "tool_calls", "inbox_events", "outbox_messages"]) {
    assert.ok(!JSON.stringify(db.prepare(`SELECT * FROM ${table}`).all()).includes(private_marker), table);
  }
  assert.ok(!JSON.stringify(db.prepare("SELECT error_json FROM model_calls").all()).includes(private_marker));
}

test("General replays signed blocks only in the same input's assistant turns", async t => {
  const first = [thinking, ...reads.slice(0, 1)];
  const second = [{ ...thinking, thinking: "" }, redacted, { type: "text", text: "Checking", citations: null },
    { ...reads[1], caller: { type: "direct" } }];
  const app = await create_general_for_tests(t, n => n === 1 ? first : n === 2 ? second : n === 3 ? [thinking, redacted, text] : [text]);
  await app.start("core");
  const calls: z.infer<typeof tool_request>[] = [];
  const proxy = await app.proxy_tools(async (body, res) => {
    assert.ok(!body.includes(private_marker));
    const call = tool_request.parse(JSON.parse(body));
    calls.push(call);
    const response = await app.invoke(call);
    res.writeHead(response.status).end(await response.text());
  });
  await app.start("agent", { TOOL_RUNTIME_PORT: proxy });
  const sent = await app.cli(["send", "--request-id", "signed"], "question signed");
  assert.equal(sent.status, 0);
  const db = app.sql();
  await wait_for_for_tests(() => !!db.prepare("SELECT 1 FROM agent_runs WHERE status IN ('succeeded','failed')").get());
  assert.equal(db.prepare("SELECT status FROM agent_runs").get()?.status, "succeeded");
  assert.equal(app.requests.length, 3);
  const result = (id: string) => ({ role: "user", content: [{ type: "tool_result", tool_use_id: id, content: JSON.stringify({
    core: "ready", accounts: "not_connected", market_data: "not_connected", desired: null, pending: [],
  }) }] });
  const replay = [{ role: "assistant", content: first }, result("first")];
  assert.deepEqual(app.requests[1]?.messages.slice(1), replay);
  assert.deepEqual(app.requests[2]?.messages.slice(1), [...replay, { role: "assistant", content: second }, result("second")]);
  assert.deepEqual(calls.map(call => call.tool_name), ["get_health_status", "get_health_status", completion.name]);
  assert.deepEqual(calls.slice(0, 2).map(call => call.args), [{}, {}]);
  assert.deepEqual(db.prepare("SELECT content_json FROM outbox_messages").all().map(row => JSON.parse(String(row.content_json))),
    [{ text: answer }]);
  const reply = await app.cli(["result", "--request-id", "signed"]);
  assert.equal(reply.status, 0);
  assert.equal(JSON.parse(reply.stdout).text, answer);
  const report = await app.cli(["inspect", "--db", app.db], "", { TMPDIR: process.env.TMPDIR, TSX_DISABLE_CACHE: "1" });
  assert.equal(report.status, 0);
  assert.ok(!JSON.stringify([sent, reply, report]).includes(private_marker));
  await app.send("later");
  await wait_for_for_tests(() => db.prepare("SELECT count(*) AS n FROM outbox_messages").get()?.n === 2);
  assert.equal(app.requests.length, 4);
  assert.deepEqual(app.requests[3]?.messages.slice(0, -1), [
    { role: "user", content: "question signed" }, { role: "assistant", content: answer },
  ]);
  assert.ok(!JSON.stringify(app.requests[3]).includes(private_marker));
  assert_private_blocks_confined_for_tests(db);
});

test("General rejects metadata-only replies without registering tools or publishing a result", async t => {
  const app = await create_general_for_tests(t, () => [thinking, redacted]);
  await app.start("core,agent");
  const ref = await app.send("metadata");
  const db = app.sql();
  await wait_for_for_tests(() => !!db.prepare("SELECT 1 FROM agent_runs WHERE status='failed'").get());
  assert.equal(app.requests.length, 3);
  assert.deepEqual(app.requests.slice(1), [app.requests[0], app.requests[0]]);
  assert.deepEqual(db.prepare(`SELECT state_json->>'$.attempt' attempt, state_json->>'$.retry_at_ms' IS NULL stopped
    FROM checkpoints WHERE state_json->>'$.kind'='model_retry' AND state_json->>'$.layer'='empty_stream'
    ORDER BY sequence`).all().map(row => [row.attempt, row.stopped]), [[1, 0], [2, 0], [3, 1]]);
  assert.ok(!JSON.stringify(app.requests).includes(private_marker));
  assert.equal(db.prepare("SELECT count(*) AS n FROM tool_calls").get()?.n, 0);
  assert.equal(db.prepare("SELECT count(*) AS n FROM outbox_messages").get()?.n, 0);
  assert.equal(db.prepare("SELECT semantic_status FROM inbox_events WHERE id=?").get(ref)?.semantic_status, "pending");
  const result = await app.cli(["result", "--request-id", "metadata"]);
  assert.equal(result.status, 0);
  const { notice, ...failed } = JSON.parse(result.stdout);
  assert.deepEqual(failed, { schema_version: 1, kind: "result", state: "failed", event_ref: ref });
  assert.match(notice, /模型分析已暂停.*重新发送问题/u);
  assert.ok(!(result.stdout + result.stderr).includes(private_marker));
  assert_private_blocks_confined_for_tests(db);
});

test("General rejects unusable content and invalid batches even alongside signed blocks", () => {
  function parse(content: object[], stop_reason = "end_turn") {
    return parse_general_reply(JSON.stringify({ id: "msg_test", role: "assistant", type: "message", usage, content, stop_reason }));
  }
  for (const content of [[], [thinking], [redacted], [thinking, { ...text, text: " \n" }], [text, { type: "unknown" }],
    [text, { ...thinking, signature: 1 }], [text, { ...redacted, data: null }], [thinking, ...reads]]) {
    assert.throws(() => parse(content));
  }
  for (const content of [[thinking, text], [thinking, ...reads, { type: "server_tool_use" }],
    [thinking, { ...completion, caller: { type: "code_execution_20260120", tool_id: "other" } }],
    [thinking, { ...completion, caller: { type: "direct", extra: true } }],
    [thinking, { ...completion, caller: { type: "unknown" } }],
    [thinking, ...reads, { ...completion, name: "unknown" }], [thinking, ...reads, { ...reads[0], id: "duplicate" }, { ...reads[1], id: "duplicate" }],
    [thinking, ...reads, { ...reads[0], id: "extra", caller: { type: "direct" }, input: { signature: "extra" } }],
    [thinking, ...reads, { ...completion, input: { ...completion.input, extra: true } }],
    [thinking, completion, { ...completion, id: "other", input: { ...completion.input, basis: "different" } }]]) {
    assert.throws(() => parse(content, "tool_use"));
  }
});

test("max_tokens continues plain text and publishes only the complete answer", async t => {
  const prefix = { type: "text", text: "账户和行情" };
  const app = await create_general_for_tests(t, (n, res) => {
    if (n > 1) return [{ type: "text", text: "尚未接入。" }];
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ id: "msg_cut", role: "assistant", type: "message", usage, stop_reason: "max_tokens",
      content: [prefix] }));
  });
  await app.start("core,agent");
  const ref = await app.send("partial");
  const db = app.sql();
  await wait_for_for_tests(() => !!db.prepare("SELECT 1 FROM inbox_events WHERE id=? AND semantic_status='processed'").get(ref));
  assert.equal(app.requests.length, 2);
  const messages = app.requests[1]!.messages;
  assert.deepEqual(messages.slice(0, -2), app.requests[0]?.messages);
  assert.deepEqual(messages.at(-2), { role: "assistant", content: [prefix] });
  assert.equal(messages.at(-1)?.role, "user");
  assert.match(z.string().parse(messages.at(-1)?.content), /continue.*remaining text/i);
  assert.deepEqual(db.prepare("SELECT tool_name FROM tool_calls").all().map(row => row.tool_name), [completion.name]);
  assert.deepEqual(db.prepare("SELECT content_json FROM outbox_messages").all().map(row => JSON.parse(String(row.content_json))),
    [{ text: answer }]);
});

test("max_tokens gives feedback twice without executing any part of a truncated batch", async t => {
  const batch = [{ ...completion, caller: { type: "direct" } }, { ...reads[0], input: null }];
  const app = await create_general_for_tests(t, (n, res) => {
    if (n > 3) return [text];
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ id: `msg_cut_${n}`, role: "assistant", type: "message", usage, stop_reason: "max_tokens",
      content: [thinking, redacted, ...batch] }));
  });
  await app.start("core,agent");
  const first = await app.send("truncated");
  const next = await app.send("after-truncation");
  const db = app.sql();
  await wait_for_for_tests(() => !!db.prepare("SELECT 1 FROM inbox_events WHERE id=? AND semantic_status='processed'").get(next));
  assert.equal(app.requests.length, 4);
  for (const index of [1, 2]) {
    const messages = app.requests[index]!.messages;
    assert.deepEqual(messages.slice(0, -2), app.requests[index - 1]?.messages);
    const feedback = messages.at(-2)!;
    assert.equal(feedback.role, "assistant");
    const blocks = z.array(z.unknown()).parse(feedback.content);
    assert.deepEqual(blocks.slice(0, 2), [thinking, redacted]);
    const fragments = z.array(z.strictObject({ type: z.literal("text"), text: z.string() })).parse(blocks.slice(2));
    assert.deepEqual(fragments.map(block => JSON.parse(block.text)), batch);
    assert.equal(messages.at(-1)?.role, "user");
    const instruction = z.string().parse(messages.at(-1)?.content);
    assert.match(instruction, /truncated.*No tools ran/i);
    assert.ok(!instruction.includes(private_marker));
  }
  assert.ok(JSON.stringify(app.requests[3]).includes(next));
  assert.ok(!JSON.stringify(app.requests[3]).includes(private_marker));
  assert.equal(db.prepare("SELECT count(*) AS n FROM tool_calls WHERE input_id=?").get(first)?.n, 0);
  assert.equal(db.prepare("SELECT count(*) AS n FROM outbox_messages").get()?.n, 1);
  assert.deepEqual(await (await app.api("/v1/results/truncated")).json(), {
    schema_version: 1, kind: "result", state: "failed", event_ref: first,
  });
  assert.equal(db.prepare("SELECT json_extract(error_json,'$.kind') AS kind FROM model_calls WHERE status='failed'").get()?.kind, "max_tokens");
  assert_private_blocks_confined_for_tests(db);
});

for (const restart of ["core", "agent"]) {
  test(`lost committed response, restart ${restart}, reject forged calls and finish unregistered sibling before new input`, async t => {
    const app = await create_general_for_tests(t, n => n === 1 ? [completion, ...reads.slice(1)] : [text]);
    const core = await app.start("core");
    const ref = await app.send("original");
    const db = app.sql();
    const calls: z.infer<typeof tool_request>[] = [];
    let lost = false;
    let release = false;
    let saved: unknown;
    const proxy = await app.proxy_tools(async (body, res) => {
      const call = tool_request.parse(JSON.parse(body));
      calls.push(call);
      if (lost && !release) {
        res.destroy();
        return;
      }
      const response = await app.invoke(call);
      const result: unknown = await response.json();
      assert.equal(response.status, 200);
      if (!lost) {
        saved = result;
        lost = true;
        res.destroy();
        return;
      }
      res.end(JSON.stringify(result));
    }, () => restart === "core" && lost && !release);
    const agent = await app.start("agent", { TOOL_RUNTIME_PORT: proxy });
    await wait_for_for_tests(() => lost);
    const first = calls[0];
    assert.ok(first);
    assert.equal(first.host.input_ref, ref);
    const later = await app.send("later");
    const { scope, run_ref, claim_generation } = first.host;
    const work = { scope, run_ref, claim_generation };
    const access = (identity: object, token: string = app.env.TOOL_RUNTIME_TOKEN) => app.invoke(identity, token, "/v1/general/access");
    assert.equal((await access(work, app.token)).status, 401);
    assert.equal((await access({ ...work, input_ref: later })).status, 400);
    assert.equal((await access({ ...work, claim_generation: 999 })).status, 403);
    assert.equal((await app.api("/v1/general/access", { method: "POST", body: work })).status, 404);
    const decision = await (await access(work)).json();
    const instance = z.object({ core_instance: z.uuidv4() }).parse(decision);
    assert.deepEqual(decision, {
      schema_version: 1, kind: "general_access", ...instance, ...work, input_ref: ref, allowed: true, receipts: [saved],
      personal_memory: { memories: [], records: [], retrieval: "literal", more: false,
        coverage: { scoring: "unavailable", candidate_limit: false, more_matches: false } },
      study_summary: { studies: [], more: [] }, watch_summary: { observations: [], more: false },
    });
    const replay = await app.invoke(first);
    assert.deepEqual(await replay.json(), saved);
    for (const host of [{ input_ref: later }, { tool_call_ref: randomUUID() }, { claim_generation: 999 },
      { scope: { kind: "general", scope_ref: randomUUID() } }, { model_call_ref: randomUUID() }]) {
      assert.equal((await app.invoke({ ...first, host: { ...first.host, ...host } })).status, 403);
    }
    for (const forgery of [{ args: { ...completion.input, basis: "forged" } }, { tool_name: "trading.submit_approved_item" },
      { principal: { id: "fake" } }, { idempotency_key: "override" }]) {
      assert.ok([400, 403].includes((await app.invoke({ ...first, ...forgery })).status));
    }
    if (restart === "core") {
      await stop_for_tests(core);
      await app.start("core");
    } else {
      await stop_for_tests(agent);
      db.prepare("UPDATE agent_runs SET lease_expires_at=started_at+1 WHERE status='running'").run();
      await app.start("agent", { TOOL_RUNTIME_PORT: proxy });
      await wait_for_for_tests(() => calls.some(call => call.host.claim_generation > first.host.claim_generation));
      assert.equal((await app.invoke(first)).status, 403);
      assert.equal((await access(work)).status, 403);
    }
    assert.equal(db.prepare("SELECT count(*) AS n FROM tool_calls").get()?.n, 1);
    assert.equal(db.prepare("SELECT run_id FROM inbox_events WHERE id=?").get(later)?.run_id, null);
    assert.equal(app.requests.length, 1);
    release = true;
    await wait_for_for_tests(() => !!db.prepare(`SELECT 1 FROM inbox_events e JOIN agent_runs r ON r.id=e.run_id
      WHERE e.id=? AND r.status='succeeded'`).get(later), 9000);
    assert.equal(app.requests.length, 2);
    assert.deepEqual(db.prepare("SELECT status FROM agent_runs").all().map(row => row.status), ["succeeded", "succeeded"]);
    const rows = db.prepare("SELECT * FROM tool_calls WHERE input_id=? ORDER BY rowid").all(ref);
    assert.equal(rows.length, 2);
    assert.deepEqual(app.recovered.at(-1), saved);
    assert.equal(calls.filter(call => call.host.tool_call_ref === first.host.tool_call_ref).length, 1);
    assert.equal(rows[0]?.id, first.host.tool_call_ref);
    assert.equal(rows[0]?.idempotency_key, `general:${ref}`);
    assert.equal(rows[0]?.claim_generation, first.host.claim_generation);
    assert.equal(rows[1]?.claim_generation, first.host.claim_generation + Number(restart === "agent"));
    assert.equal(rows[1]?.idempotency_key, null);
    assert.equal(db.prepare("SELECT count(*) AS n FROM outbox_messages").get()?.n, 2);
    const checkpoints = db.prepare(`SELECT c.state_json FROM checkpoints c JOIN inbox_events e ON e.run_id=c.run_id
      WHERE e.id=? ORDER BY c.sequence`);
    const [original] = [ref, later].map(input => {
      const states = checkpoints.all(input).map(row => JSON.parse(String(row.state_json)));
      const tool = ["tool_started", "tool_finished"];
      assert.deepEqual(states.map(row => row.kind), ["run_input", "preference_adoption", "model_stream_dispatch", "model_result",
        ...tool, ...(input === ref ? tool : []), "tool_result"]);
      assert.equal(states[0].active_input_ref, input);
      assert.deepEqual(states[1], { version: 1, kind: "preference_adoption", applied_version: { scope_version: 0, global_version: 0 } });
      return states.at(-1).completed_tool_result;
    });
    assert.deepEqual(original, [
      { tool_call_ref: first.host.tool_call_ref, tool_use_id: "done", status: "succeeded" },
      { tool_call_ref: rows[1]?.id, tool_use_id: "second", status: "succeeded" },
    ]);
  });
}

for (const expire of [false, true]) {
  test(`an authorized General Run recovers after two access 503s across core restart (expire before renewal=${expire})`, async t => {
    const app = await create_general_for_tests(t, () => [completion, ...reads.slice(1)]);
    const core = await app.start("core");
    const ref = await app.send("temporary-outage");
    const db = app.sql();
    const get_lease = db.prepare("SELECT lease_expires_at FROM agent_runs WHERE id=?");
    const calls: z.infer<typeof tool_request>[] = [];
    let outage: { run_ref: string; expires: number; remaining: number } | undefined;
    let expired = false;
    const proxy = await start_http_fixture_for_tests(t, async (body, { url: path = "" }, res) => {
      const access = path === "/v1/general/access";
      if (access && outage && outage.remaining > 0) {
        assert.equal(get_lease.get(outage.run_ref)?.lease_expires_at, outage.expires, "503 must not renew the Run claim");
        outage.remaining--;
        return void res.writeHead(503).end();
      }
      if (path === "/v1/model/invoke") {
        const result = await app.invoke(JSON.parse(body), app.env.TOOL_RUNTIME_TOKEN, path);
        return void res.writeHead(result.status).end(await result.text());
      }
      assert.ok(access || path === "/v1/tools");
      const payload = z.record(z.string(), z.unknown()).parse(JSON.parse(body));
      const response = await app.invoke(payload, app.env.TOOL_RUNTIME_TOKEN, path);
      const data = await response.text();
      assert.equal(response.status, 200);
      if (access) {
        if (expire && outage && !expired) {
          const decision = z.object({ claim_generation: z.int(), allowed: z.literal(true) }).parse(JSON.parse(data));
          assert.equal(decision.claim_generation, calls[0]?.host.claim_generation);
          assert.equal(db.prepare("UPDATE agent_runs SET lease_expires_at=started_at+1 WHERE id=?").run(outage.run_ref).changes, 1);
          expired = true;
        }
        return void res.end(data);
      }
      const call = tool_request.parse(payload);
      calls.push(call);
      if (calls.length === 1) {
        const run_ref = z.uuid().parse(call.host.run_ref);
        const expires = z.int().parse(get_lease.get(run_ref)?.lease_expires_at);
        outage = { run_ref, expires, remaining: 2 };
        await stop_for_tests(core);
        await app.start("core");
        res.destroy();
        return;
      }
      res.end(data);
    });
    await app.start("agent", { TOOL_RUNTIME_PORT: proxy });
    await wait_for_for_tests(() => !!db.prepare("SELECT 1 FROM agent_runs WHERE status='succeeded'").get(), 9000);

    assert.equal(outage?.remaining, 0);
    assert.equal(expired, expire);
    const [first, resumed] = calls;
    assert.equal(calls.length, 2);
    assert.ok(first && resumed);
    assert.equal(resumed.host.claim_generation, first.host.claim_generation + Number(expire));
    assert.equal(resumed.host.run_ref, first.host.run_ref);
    assert.equal(resumed.host.input_ref, ref);
    assert.equal(app.requests.length, 1);
    assert.equal(db.prepare("SELECT count(*) AS n FROM outbox_messages").get()?.n, 1);
  });
}

test("two 3450ms receipts fit separate leases and leave a single batch checkpoint", async t => {
  const app = await create_general_for_tests(t, n => n === 1 ? [...reads.slice(0, 1), completion] : [text]);
  await app.start("core");
  const first = await app.send("slow");
  const later = await app.send("after-slow");
  const db = app.sql();
  const calls: string[] = [];
  const proxy = await app.proxy_tools(async (body, res) => {
    const call = tool_request.parse(JSON.parse(body));
    const response = await app.invoke(call);
    const receipt = await response.text();
    if (call.host.input_ref === first) {
      calls.push(call.host.tool_call_ref);
      assert.equal(response.status, 200);
      if (calls.length <= 2) await setTimeout(3450);
    }
    res.writeHead(response.status).end(receipt);
  });
  await app.start("agent", { TOOL_RUNTIME_PORT: proxy, TEST_MODEL_TIMEOUT: "500" });
  await wait_for_for_tests(() => !!db.prepare(`SELECT 1 FROM inbox_events e JOIN agent_runs r ON e.run_id=r.id
    WHERE e.id=? AND r.status='succeeded'`).get(later), 14000);
  const rows = db.prepare("SELECT id,claim_generation,status FROM tool_calls WHERE input_id=? ORDER BY rowid").all(first);
  assert.deepEqual(calls, rows.map(row => row.id));
  assert.deepEqual(rows.map(row => [row.claim_generation, row.status]), [[1, "succeeded"], [1, "succeeded"]]);
  assert.equal(db.prepare("SELECT max(claim_generation) AS generation FROM agent_runs").get()?.generation, 1);
  const saved = db.prepare(`SELECT e.id,json_array_length(c.state_json,'$.completed_tool_result') AS size FROM checkpoints c
    JOIN inbox_events e ON e.run_id=c.run_id WHERE c.state_json->>'$.kind'='tool_result' ORDER BY c.rowid`).all();
  assert.deepEqual(saved.map(row => [row.id, row.size]), [[first, 2], [later, 1]]);
  assert.equal(app.requests.length, 2);
  assert.equal(db.prepare("SELECT count(*) AS n FROM outbox_messages").get()?.n, 2);
});

for (const cut of ["registered", "committed"]) {
  test(`restart after the second tool is ${cut} resumes only missing results`, async t => {
    const app = await create_general_for_tests(t, n => n === 1 ? [...reads.slice(0, 1), completion] : [text]);
    await app.start("core");
    const db = app.sql();
    const calls: string[] = [];
    let stopped = false;
    let interrupted = false;
    const proxy = await app.proxy_tools(async (body, res) => {
      const call = tool_request.parse(JSON.parse(body));
      const response = await app.invoke(call);
      const receipt = await response.text();
      if (call.host.input_ref === first) {
        calls.push(call.host.tool_call_ref);
        if (!stopped && call.tool_name === completion.name) {
          assert.equal(response.status, cut === "registered" ? 503 : 200);
          interrupted = true;
          return;
        }
      }
      res.writeHead(response.status).end(receipt);
    });
    const agent = await app.start("agent", { TOOL_RUNTIME_PORT: proxy });
    if (cut === "registered") db.exec(`CREATE TRIGGER interrupt_completion BEFORE UPDATE OF result_json ON tool_calls
      WHEN NEW.tool_name='record_general_input_processing' BEGIN SELECT RAISE(ABORT,'interrupt'); END`);
    const first = await app.send("interrupted");
    const later = await app.send("after-restart");
    await wait_for_for_tests(() => interrupted);
    await stop_for_tests(agent);
    stopped = true;
    const rows = db.prepare("SELECT id,status FROM tool_calls WHERE input_id=? ORDER BY rowid").all(first);
    assert.deepEqual(rows.map(row => row.status), ["succeeded", cut === "registered" ? "running" : "succeeded"]);
    assert.equal(db.prepare("SELECT run_id FROM inbox_events WHERE id=?").get(later)?.run_id, null);
    assert.equal(db.prepare("SELECT count(*) AS n FROM checkpoints WHERE json_extract(state_json,'$.kind')='tool_result'").get()?.n, 0);
    if (cut === "registered") db.exec("DROP TRIGGER interrupt_completion");
    db.exec("UPDATE agent_runs SET lease_expires_at=started_at+1 WHERE status='running'");
    await app.start("agent", { TOOL_RUNTIME_PORT: proxy });
    await wait_for_for_tests(() => !!db.prepare(`SELECT 1 FROM inbox_events e JOIN agent_runs r ON r.id=e.run_id
      WHERE e.id=? AND r.status='succeeded'`).get(later));
    assert.equal(db.prepare("SELECT count(*) AS n FROM agent_runs WHERE status='succeeded'").get()?.n, 2);
    assert.deepEqual(calls, cut === "registered" ? [rows[0]?.id, rows[1]?.id, rows[1]?.id] : rows.map(row => row.id));
    const results = db.prepare("SELECT id,claim_generation FROM tool_calls WHERE input_id=? AND status='succeeded' ORDER BY rowid").all(first);
    assert.deepEqual(results.map(row => row.id), rows.map(row => row.id));
    assert.deepEqual(results.map(row => row.claim_generation), [1, cut === "registered" ? 2 : 1]);
    assert.equal(db.prepare("SELECT count(*) AS n FROM checkpoints WHERE json_array_length(state_json,'$.completed_tool_result')=2").get()?.n, 1);
    assert.equal(db.prepare("SELECT count(*) AS n FROM outbox_messages").get()?.n, 2);
    assert.equal(app.requests.length, 2);
  });
}

test("a failed result update rolls back the reply and input, then duplicate completions share one receipt", async t => {
  const app = await create_general_for_tests(t, () => [completion, { ...completion, id: "again" }]);
  await app.start("core");
  const db = app.sql();
  const responses: unknown[] = [];
  const proxy = await app.proxy_tools(async (body, res) => {
    const call = tool_request.parse(JSON.parse(body));
    const response = await app.invoke(call);
    const value: unknown = await response.json();
    responses.push(value);
    res.writeHead(response.status).end(JSON.stringify(value));
  });
  await app.start("agent", { TOOL_RUNTIME_PORT: proxy });
  db.exec(`CREATE TRIGGER reject_result BEFORE UPDATE OF result_json ON tool_calls
    WHEN NEW.status='succeeded' BEGIN SELECT RAISE(ABORT,'synthetic failure'); END`);
  const input_ref = await app.send("duplicate");
  await wait_for_for_tests(() => responses.length > 0);
  assert.equal(db.prepare("SELECT count(*) AS n FROM outbox_messages").get()?.n, 0);
  assert.equal(db.prepare("SELECT semantic_status FROM inbox_events").get()?.semantic_status, "pending");
  const intent = db.prepare("SELECT id,status FROM tool_calls").get();
  assert.equal(intent?.status, "running");
  db.exec("DROP TRIGGER reject_result");
  await wait_for_for_tests(() => !!db.prepare("SELECT 1 FROM agent_runs WHERE status='succeeded'").get());
  const outbox = db.prepare("SELECT id FROM outbox_messages").all();
  assert.equal(outbox.length, 1);
  const calls = db.prepare("SELECT * FROM tool_calls ORDER BY rowid").all();
  assert.equal(calls.length, 2);
  assert.equal(calls[0]?.id, intent.id);
  assert.equal(calls[1]?.canonical_call_id, intent.id);
  assert.equal(calls[1]?.result_json, null);
  const result = { kind: "accepted", value: { input_ref, message_refs: [outbox[0]?.id] } };
  const receipt = { schema_version: 1, kind: "general_tool", tool_name: completion.name };
  assert.deepEqual(responses.at(-2), { ...receipt, tool_call_ref: intent.id, outcome: result });
  assert.deepEqual(responses.at(-1), { ...receipt, tool_call_ref: calls[1]?.id, outcome: {
    kind: "duplicate", canonical_tool_call_ref: intent.id, result } });
  assert.equal(app.requests.length, 1);
});

test("a reasoned no_reply has no delivery and an invalid tool never registers", async t => {
  const app = await create_general_for_tests(t, n => n === 1 ? [{ ...completion, name: "record_order_confirmation" }]
    : [{ ...completion, input: { basis: "User requested silence", outcome: {
      kind: "no_reply", reason: "no_action_required", explanation: "No response requested" } } }]);
  await app.start("core,agent");
  const invalid = await app.send("invalid-tool");
  const db = app.sql();
  await wait_for_for_tests(() => !!db.prepare("SELECT 1 FROM agent_runs WHERE status='failed'").get());
  assert.equal(app.requests.length, 1);
  assert.equal(db.prepare("SELECT count(*) AS n FROM tool_calls WHERE input_id=?").get(invalid)?.n, 0);
  assert.deepEqual(await (await app.api("/v1/results/invalid-tool")).json(), {
    schema_version: 1, kind: "result", state: "failed", event_ref: invalid,
  });

  const ref = await app.send("silent");
  await wait_for_for_tests(() => !!db.prepare("SELECT 1 FROM agent_runs WHERE status='succeeded'").get());
  assert.equal(app.requests.length, 2);
  assert.equal(db.prepare("SELECT count(*) AS n FROM outbox_messages").get()?.n, 0);
  assert.equal(db.prepare("SELECT count(*) AS n FROM tool_calls").get()?.n, 1);
  assert.equal(db.prepare("SELECT tool_name FROM tool_calls WHERE input_id=?").get(ref)?.tool_name, completion.name);
  assert.deepEqual(await (await app.api("/v1/results/silent")).json(), {
    schema_version: 1, kind: "result", state: "no_reply", event_ref: ref,
  });
});

test("Core diagnoses nonstreamed model failures without logging inputs or replies", async t => {
  const provider_id = "untrusted-upstream-id";
  const provider_url = "https://untrusted.example/diagnostic";
  const content = (size: number) => `${private_marker}reply`.padEnd(size, "长");
  const app = await create_general_for_tests(t, (index, res) => {
    if (index <= 3) return [{ type: "text", text: content(4094 + index) }];
    if (index === 4) return void res.end(`{"id":"${provider_id}","url":"${provider_url}","content":`);
    res.end(JSON.stringify({ id: provider_id, type: "message", role: "assistant", usage, stop_reason: "end_turn",
      content: [{ type: "text", text: app.env.TEST_MODEL_KEY }] }));
  });
  const core = await app.start("core", { HRAFN_SESSION_MESSAGES_STREAM: "false" });
  await app.start("agent");
  const query = app.sql().prepare(`SELECT m.id AS model_call_ref, m.status, m.error_json, r.status AS run_status
    FROM model_calls m JOIN agent_steps s ON m.step_id=s.id JOIN agent_runs r ON r.id=s.run_id
    JOIN inbox_events e ON e.run_id=r.id WHERE e.id=?`);
  const diagnostics = [];
  for (const sample of [
    { length: 4095 }, { length: 4096 }, { reason: "response_too_long" }, { reason: "invalid_protocol" }, { reason: "invalid_protocol" },
  ]) {
    const id = `${private_marker}question-${app.requests.length}`;
    const input = await app.send(id);
    const succeeded = sample.length !== undefined;
    await wait_for_for_tests(() => query.get(input)?.run_status === (succeeded ? "succeeded" : "failed"));
    const call = query.get(input)!;
    assert.equal(call.status, succeeded ? "succeeded" : "failed");
    const result = await (await app.api(`/v1/results/${id}`)).json();
    if (sample.length !== undefined) {
      assert.equal(call.error_json, null);
      assert.partialDeepStrictEqual(result, { state: "reply", text: content(sample.length) });
    } else {
      assert.partialDeepStrictEqual(result, { state: "failed", event_ref: input });
      assert.equal(call.error_json, '{"kind":"failed"}');
      diagnostics.push({ kind: "model_invocation_error", model_call_ref: call.model_call_ref, scope: "general",
        reason: sample.reason, outcome: "failed", upstream_status: 200 });
    }
  }
  const lines = () => core.stderr.split("\n").filter(line => line.startsWith('{"kind":"model_invocation_error",'));
  await wait_for_for_tests(() => lines().length >= diagnostics.length);
  assert.deepEqual(lines().map(line => JSON.parse(line)), diagnostics);
  for (const value of [provider_id, provider_url, private_marker, app.env.TEST_MODEL_KEY, app.env.TEST_MODEL_URL, model]) {
    assert.ok(!(core.stderr + core.stdout).includes(value));
  }
  t.diagnostic("JSON 4095/4096 accepted; 4097, malformed JSON and credential echo rejected with allowlisted HTTP 200 diagnostics");
});

for (const [mode, error_kind, reason, upstream_status] of [
  ["HTTP 400", "failed", "upstream_http_status", 400], ["HTTP 429", "unavailable", "upstream_http_status", 429],
  ["HTTP 503", "unavailable", "upstream_http_status", 503],
  ["timeout", "response_lost", "timeout", undefined], ["disconnect", "response_lost", "transport_error", undefined],
  ["redirect", "response_lost", "transport_error", undefined],
] as const) {
  const permanent = mode === "HTTP 400";
  const failures = permanent ? 1 : mode === "HTTP 429" ? 3 : 2;
  test(`a downstream model ${mode} ${permanent ? "leaves retry to the user" : "recovers on the same request"}`, async t => {
    const app = await create_general_for_tests(t, (index, response) => {
      if (index > failures) return [text];
      if (mode === "disconnect") response.destroy();
      if (upstream_status !== undefined) response.writeHead(upstream_status).end("{}");
      if (mode === "redirect") response.writeHead(307, { location: "/forbidden" }).end();
    });
    const child = await app.start("core,agent", { TEST_MODEL_TIMEOUT: "300" });
    const original = await app.send("failure");
    const db = app.sql();
    const outcome = db.prepare(`SELECT e.semantic_status,r.status AS run,s.status AS step,j.status AS job,m.status AS model,
      m.error_json->>'$.kind' AS error_kind
      FROM inbox_events e JOIN agent_runs r ON e.run_id=r.id JOIN jobs j ON j.run_id=r.id
      JOIN agent_steps s ON s.run_id=r.id JOIN model_calls m ON m.step_id=s.id WHERE e.id=?`);
    await wait_for_for_tests(() => outcome.get(original)?.run === (permanent ? "failed" : "succeeded"));
    const calls = db.prepare("SELECT id FROM model_calls").all();
    assert.equal(calls.length, 1);
    const model_call_ref = calls[0]!.id;
    const lines = () => child.stderr.split("\n").filter(line => line.startsWith('{"kind":"model_invocation_error",'));
    await wait_for_for_tests(() => lines().length > 0);
    assert.deepEqual(lines().map(line => JSON.parse(line)), Array(failures).fill({ kind: "model_invocation_error", model_call_ref,
      scope: "general", reason, outcome: error_kind, ...(upstream_status === undefined ? {} : { upstream_status }) }));
    const retries = db.prepare(`SELECT state_json->>'$.layer' layer, state_json->>'$.attempt' attempt FROM checkpoints
      WHERE state_json->>'$.kind'='model_retry' ORDER BY sequence`).all().map(row => [row.layer, row.attempt]);
    assert.deepEqual(retries, permanent ? [] : [["request", 1], ["request", 2], ...(failures === 3 ? [["turn", 1]] : [])]);
    if (!permanent) {
      assert.deepEqual(app.requests, Array(failures + 1).fill(app.requests[0]));
      assert.partialDeepStrictEqual(outcome.get(original), { semantic_status: "processed", run: "succeeded", step: "succeeded",
        model: "succeeded", error_kind: null });
      assert.equal(db.prepare("SELECT count(*) AS n FROM outbox_messages").get()?.n, 1);
      const result = await app.api("/v1/results/failure");
      assert.equal(result.status, 200);
      assert.partialDeepStrictEqual(await result.json(), { state: "reply", event_ref: original, text: answer });
      return;
    }
    assert.deepEqual({ ...outcome.get(original) }, { semantic_status: "pending", run: "failed", step: "failed", job: "dead_letter",
      model: "failed", error_kind });
    assert.equal(db.prepare("SELECT count(*) AS n FROM outbox_messages").get()?.n, 0);
    assert.equal(app.requests.length, 1);
    const result = await app.api("/v1/results/failure");
    assert.equal(result.status, 200);
    assert.partialDeepStrictEqual(await result.json(), { state: "failed", event_ref: original });

    await stop_for_tests(child);
    await app.start("core,agent");
    const next = await app.send("retry-from-user");
    await wait_for_for_tests(() => outcome.get(next)?.run === "succeeded");
    assert.equal(outcome.get(original)?.semantic_status, "pending");
    assert.equal(app.requests.length, 2);
    assert.ok(JSON.stringify(app.requests[1]).includes(next));
    assert.ok(!JSON.stringify(app.requests[1]).includes(original));
    assert.equal(db.prepare("SELECT count(*) AS n FROM outbox_messages").get()?.n, 1);
  });
}

for (const saved_max_tokens of [undefined, 2048]) {
  test(`an interrupted nonstreamed AgentRun resumes its saved request across a max_tokens change (${saved_max_tokens})`, async t => {
    const app = await create_general_for_tests(t, index => index > 1 ? [text] : undefined);
    const nonstreamed = { HRAFN_SESSION_MESSAGES_STREAM: "false" };
    const core = await app.start("core", nonstreamed);
    const agent = await app.start("agent", { TEST_MODEL_TIMEOUT: "10000", TEST_MODEL_MAX: saved_max_tokens?.toString() });
    const original = await app.send("interrupted");
    const db = app.sql();
    await wait_for_for_tests(() => app.requests.length === 1);
    const before = db.prepare("SELECT id,step_id,request_json,status FROM model_calls").get();
    assert.equal(before?.status, "running");
    await kill_worker_for_tests(agent);
    await stop_for_tests(core);
    assert.equal(db.prepare("SELECT semantic_status FROM inbox_events WHERE id=?").get(original)?.semantic_status, "pending");
    assert.equal(db.prepare("SELECT count(*) AS n FROM outbox_messages").get()?.n, 0);
    db.exec("UPDATE agent_runs SET lease_expires_at=started_at+1 WHERE status='running'");
    await app.start("core", nonstreamed);
    await app.start("agent", { TEST_MODEL_MAX: saved_max_tokens === undefined ? "7351" : undefined });
    const resumed = db.prepare(`SELECT r.status,r.claim_generation,r.error_json,m.status AS model,m.error_json AS model_error
      FROM inbox_events e JOIN agent_runs r ON e.run_id=r.id JOIN agent_steps s ON s.run_id=r.id
      JOIN model_calls m ON m.step_id=s.id WHERE e.id=?`);
    await wait_for_for_tests(() => ["succeeded", "failed"].includes(String(resumed.get(original)?.status)));
    assert.partialDeepStrictEqual(resumed.get(original), { status: "succeeded", claim_generation: 2, model: "succeeded" });
    assert.equal(app.requests.length, 2);
    assert.deepEqual(app.requests[1], app.requests[0]);
    assert.equal(Object.hasOwn(app.requests[1]!, "max_tokens"), saved_max_tokens !== undefined);
    assert.equal(app.requests[1]?.max_tokens, saved_max_tokens);
    assert.deepEqual(db.prepare("SELECT id,step_id,request_json,status FROM model_calls").all().map(row => ({ ...row })),
      [{ ...before, status: "succeeded" }]);
    assert.equal(db.prepare("SELECT count(*) AS n FROM checkpoints WHERE state_json->>'$.kind'='response_lost'").get()?.n, 1);
    assert.equal(db.prepare("SELECT count(*) AS n FROM outbox_messages").get()?.n, 1);

    const next = await app.send("updated-config");
    await wait_for_for_tests(() => !!db.prepare("SELECT 1 FROM inbox_events WHERE id=? AND semantic_status='processed'").get(next));
    assert.equal(app.requests.length, 3);
    assert.equal(app.requests[2]?.max_tokens, saved_max_tokens === undefined ? 7351 : undefined);
  });
}

test("Telegram General delivers one reply and restricts result lookup to the original route and user", async t => {
  const telegram = await create_telegram_fixture_for_tests(t);
  const app = await create_general_for_tests(t, () => [text]);
  telegram.updates.push(telegram_message_for_tests(10, "/health"), telegram_message_for_tests(11, "/hrafn_receipt"),
    telegram_message_for_tests(12, "blocked", { user: 44 }), telegram_message_for_tests(13, "connected?"));
  await app.start("core,agent", telegram.env_for_database(app.db));
  await wait_for_for_tests(() => telegram.messages.size === 3, 9000);
  assert.equal(app.requests.length, 3);
  assert.match(JSON.stringify(app.requests), /\/health/);
  assert.match(JSON.stringify(app.requests), /\/hrafn_receipt/);
  assert.doesNotMatch(JSON.stringify(app.requests), /"blocked"/);
  assert.equal([...telegram.messages.values()].filter(message => message.text === answer).length, 3);
  const result = await app.cli(["result", "--request-id=-111:13", "--telegram-user", "42"]);
  assert.equal(result.status, 0, result.stderr);
  const response = JSON.parse(result.stdout);
  assert.equal(response.text, answer);
  assert.equal(response.delivery.status, "sent");
  assert.equal(response.event_ref, app.sql().prepare("SELECT id FROM inbox_events WHERE source_event_id='13'").get()?.id);
  for (const query of ["-111:13", "-111:13?telegram_user_id=43", "-222:13?telegram_user_id=42"]) {
    assert.equal((await app.api(`/v1/results/${query}`)).status, 404);
  }
});

test("a rate-limited General reply is cancelled if its original user is removed before restart", async t => {
  const tg = await create_telegram_fixture_for_tests(t);
  const app = await create_general_for_tests(t, () => [text]);
  tg.hooks.set("sendMessage", (_call, response) => {
    response.writeHead(429).end(JSON.stringify({ ok: false, error_code: 429, parameters: { retry_after: 10 } }));
    return true;
  });
  const core = await app.start("core", tg.env_for_database(app.db));
  await app.start("agent");
  tg.updates.push(telegram_message_for_tests(31, "status"));
  const db = app.sql();
  const original = db.prepare("SELECT status,attempts FROM outbox_messages WHERE dedupe_key LIKE 'telegram:reply:%'");
  await wait_for_for_tests(() => original.get()?.attempts === 1 && original.get()?.status === "queued");
  await stop_for_tests(core);
  tg.hooks.delete("sendMessage");
  db.exec("UPDATE outbox_messages SET next_attempt_at=created_at WHERE status='queued'");
  await app.start("core", { ...tg.env_for_database(app.db), TELEGRAM_ALLOWED_USER_IDS: "43" });
  await wait_for_for_tests(() => ["sent", "cancelled"].includes(String(original.get()?.status)));
  assert.equal(original.get()?.status, "cancelled");
  assert.equal(tg.calls.filter(call => call.method === "sendMessage").length, 1);
  assert.equal(tg.messages.size, 0);
});

test("General history follows the authenticated user and chat across runs", async t => {
  const telegram = await create_telegram_fixture_for_tests(t);
  const app = await create_general_for_tests(t, n => [{ type: "text", text: `answer ${n}` }]);
  await app.start("core", telegram.env_for_database(app.db));
  await app.start("agent");
  telegram.updates.push(telegram_message_for_tests(20, "original question"),
    telegram_message_for_tests(21, "other user", { user: 43 }),
    telegram_message_for_tests(22, "other chat", { chat: -222 }));
  await wait_for_for_tests(() => telegram.messages.size === 3);
  const http_ref = await app.send("http");
  const db = app.sql();
  const http_run = db.prepare(`SELECT r.status FROM inbox_events e JOIN agent_runs r ON r.id=e.run_id
    WHERE e.id=? AND e.semantic_status='processed'`);
  await wait_for_for_tests(() => http_run.get(http_ref)?.status === "succeeded");
  assert.equal(app.requests.length, 4);
  assert.equal(db.prepare("SELECT 1 FROM agent_runs WHERE status!='succeeded'").get(), undefined);
  telegram.updates.push(telegram_message_for_tests(23, "follow-up"));
  await wait_for_for_tests(() => telegram.messages.size === 4);
  const telegram_run = db.prepare("SELECT run_id FROM inbox_events WHERE source_event_id=?");
  assert.notEqual(z.uuid().parse(telegram_run.get("20")?.run_id), z.uuid().parse(telegram_run.get("23")?.run_id));
  assert.deepEqual(app.requests.map(request => request.messages.length), [1, 1, 1, 1, 3]);
  assert.deepEqual(app.requests[4]?.messages.slice(0, 2), [
    { role: "user", content: "original question" }, { role: "assistant", content: "answer 1" },
  ]);
});

for (const phase of ["queued", "retry", "tools"]) {
  test(`revocation at ${phase} keeps the input and history private and lets HTTP work advance`, async t => {
    const telegram = await create_telegram_fixture_for_tests(t);
    const app = await create_general_for_tests(t, () => [text]);
    const core = await app.start("core", telegram.env_for_database(app.db));
    const db = app.sql();
    let held = false;
    const proxy = await start_http_fixture_for_tests(t, async (body, { url: path = "" }, res) => {
      if (phase === "tools" && path === "/v1/tools" && app.requests.length === 2) {
        held = true;
        return void res.destroy();
      }
      const response = await app.invoke(JSON.parse(body), app.env.TOOL_RUNTIME_TOKEN, path);
      const receipt = await response.text();
      if (phase === "retry" && path === "/v1/model/invoke" && app.requests.length === 2) {
        assert.equal(response.status, 200);
        assert.equal(JSON.parse(receipt).kind, "reply");
        held = true;
        return void res.destroy();
      }
      res.writeHead(response.status).end(receipt);
    });
    const agent = await app.start("agent", { TOOL_RUNTIME_PORT: proxy });
    telegram.updates.push(telegram_message_for_tests(80, "private history"));
    await wait_for_for_tests(() => telegram.messages.size === 1 && !!db.prepare("SELECT 1 FROM agent_runs WHERE status='succeeded'").get());
    if (phase === "queued") await stop_for_tests(agent);
    telegram.updates.push(telegram_message_for_tests(81, "private follow-up"));
    await wait_for_for_tests(() => !!db.prepare("SELECT 1 FROM inbox_events WHERE source_event_id='81'").get());
    if (phase !== "queued") {
      await wait_for_for_tests(() => held);
      await stop_for_tests(agent);
      db.exec("UPDATE agent_runs SET lease_expires_at=started_at+1 WHERE status='running'");
    }
    await stop_for_tests(core);
    await app.start("core", { ...telegram.env_for_database(app.db), TELEGRAM_ALLOWED_USER_IDS: "43" });
    assert.equal((await app.api("/v1/results/-111:81?telegram_user_id=42")).status, 404);
    const before = app.requests.length;
    const next = await app.send("allowed");
    await app.start("agent");
    const finished = () => !!db.prepare("SELECT 1 FROM inbox_events WHERE id=? AND semantic_status='processed'").get(next);
    await wait_for_for_tests(() => finished() || JSON.stringify(app.requests.slice(before)).includes("private ") ||
      !!db.prepare("SELECT 1 FROM agent_runs WHERE claim_generation>2").get(), 9000);
    assert.ok(!JSON.stringify(app.requests.slice(before)).includes("private "), "revoked content reached Messages");
    assert.ok(finished());
    assert.equal(app.requests.length, before + 1);
    assert.equal(db.prepare("SELECT count(*) AS n FROM model_calls").get()?.n, before + 1);
    assert.equal(db.prepare("SELECT count(*) AS n FROM outbox_messages").get()?.n, 2);
    const denied = db.prepare(`SELECT e.semantic_status,r.status FROM inbox_events e JOIN agent_runs r ON r.id=e.run_id
      WHERE e.source_event_id='81'`).get();
    assert.deepEqual({ ...denied }, { semantic_status: "pending", status: "failed" });
  });
}

for (const phase of ["first", "retry", "continuation", "authorized restart"]) {
  test(`3450ms delayed General access across core restart (${phase})`, async t => {
    const telegram = await create_telegram_fixture_for_tests(t);
    const authorized = phase === "authorized restart";
    const before = phase === "first" ? 1 : 2;
    let refreshed = false;
    let dispatched_after_refresh = false;
    const app = await create_general_for_tests(t, n => {
      if (n === 2 && before === 2 && phase !== "retry") return reads;
      if (n === before + 1) dispatched_after_refresh = refreshed;
      return [text];
    });
    const started = performance.now();
    const milestones_ms: Record<string, number> = {};
    const mark = (step: string) => { milestones_ms[step] = Math.round(performance.now() - started); };
    const core = await app.start("core", telegram.env_for_database(app.db));
    mark("core_ready");
    const alias = `${app.db}.alias`;
    symlinkSync(app.db, alias);
    const db = app.sql();
    const start_replacement = await app.prepare_core_for_tests({ ...telegram.env_for_database(app.db),
      TELEGRAM_ALLOWED_USER_IDS: authorized ? "42" : "43" });
    mark("replacement_prepared");
    let replacement_instance: string | undefined;
    const errors: unknown[] = [];
    const snapshot = () => ({ milestones_ms, model_requests: app.requests.length, telegram_messages: telegram.messages.size,
      follow_up: db.prepare(`SELECT e.semantic_status,r.status,r.claim_generation FROM inbox_events e
        LEFT JOIN agent_runs r ON r.id=e.run_id WHERE e.source_event_id='91'`).get() });
    const wait = (stage: string, reached: () => boolean, deadline_ms?: number) => wait_for_stage_for_tests(stage, () => {
      assert.ok(milestones_ms.access_disconnected === undefined, "agent disconnected before the original General access could be released");
      if (errors.length) throw errors[0];
      return reached();
    }, snapshot, deadline_ms);
    const proxy = await serve_for_tests(t, async (body, path, res) => {
      const work = JSON.parse(body);
      const received_at_ms = Math.round(performance.now() - started);
      const invoke = () => app.invoke(work, app.env.TOOL_RUNTIME_TOKEN, path);
      const response = await invoke();
      const original = await response.text();
      if (path === "/v1/model/invoke" && phase === "retry" && app.requests.length === 2) {
        assert.equal(response.status, 200);
        assert.equal(JSON.parse(original).kind, "reply");
        mark("model_reply_lost");
        return void res.destroy();
      }
      if (path === "/v1/general/access" && app.requests.length === before && !refreshed) {
        assert.equal(response.status, 200);
        const access = z.object({ allowed: z.boolean(), input_ref: z.uuid(), core_instance: z.uuid() });
        const current = access.parse(JSON.parse(original));
        assert.equal(current.input_ref, db.prepare("SELECT id FROM inbox_events WHERE source_event_id='91'").get()?.id);
        if (milestones_ms.access_received === undefined) {
          milestones_ms.access_received = received_at_ms;
          mark("access_held");
          res.once("close", () => { if (!res.writableFinished) mark("access_disconnected"); });
          assert.equal(current.allowed, true);
          const delay = setTimeout(3450).then(() => mark("delay_elapsed"));
          await stop_for_tests(core);
          mark("core_stopped");
          await start_replacement();
          mark("replacement_ready");
          const replacement = await invoke();
          assert.equal(replacement.status, 200);
          const decision = access.parse(await replacement.json());
          assert.equal(decision.input_ref, current.input_ref);
          assert.equal(decision.allowed, authorized);
          assert.notEqual(decision.core_instance, current.core_instance);
          replacement_instance = decision.core_instance;
          mark("replacement_checked");
          await delay;
          assert.ok(!res.destroyed, "agent disconnected before the original General access could be released");
          res.writeHead(response.status).end(original);
          mark("access_released");
          return;
        }
        assert.ok(milestones_ms.access_released !== undefined, "agent requested access again before the held response was released");
        assert.equal(current.core_instance, replacement_instance);
        assert.equal(current.allowed, authorized);
        refreshed = true;
        mark("access_refreshed");
      }
      res.writeHead(response.status).end(original);
    }, errors);
    await app.start("agent", { HRAFN_DB_PATH: alias, TOOL_RUNTIME_PORT: proxy });
    mark("agent_ready");
    telegram.updates.push(telegram_message_for_tests(90, "private history"));
    await wait("deliver private history", () => telegram.messages.size === 1 && !!db.prepare("SELECT 1 FROM agent_runs WHERE status='succeeded'").get());
    telegram.updates.push(telegram_message_for_tests(91, "private follow-up"));
    await wait("release held General access after Core restart", () => milestones_ms.access_released !== undefined, 9000);
    const next = await app.send("public");
    await wait("process public input after General access refresh", () => !!db.prepare(`SELECT 1 FROM inbox_events e JOIN agent_runs r ON r.id=e.run_id
      WHERE e.id=? AND e.semantic_status='processed' AND r.status='succeeded'`).get(next), 9000);
    t.diagnostic(`General access milestones in ms ${JSON.stringify(milestones_ms)}`);
    const received = app.requests.slice(before).map(req => JSON.stringify(req.messages));
    const count = Number(authorized);
    assert.deepEqual(["private history", "private follow-up"].map(value => received.filter(body => body.includes(value)).length),
      [count, count], "Messages received history and current input after restart");
    assert.ok(dispatched_after_refresh, "agent must obtain a new decision before dispatch");
    assert.equal(app.requests.length, before + count + 1);
    assert.equal(db.prepare("SELECT count(*) AS n FROM outbox_messages").get()?.n, 2 + count);
    assert.equal(db.prepare("SELECT count(*) AS n FROM checkpoints WHERE json_extract(state_json,'$.kind')='response_lost'").get()?.n,
      Number(phase === "retry"));
    assert.equal(db.prepare("SELECT count(*) AS n FROM model_calls").get()?.n, before + count + 1);
    const row = db.prepare(`SELECT e.semantic_status,r.status FROM inbox_events e JOIN agent_runs r ON r.id=e.run_id
      WHERE e.source_event_id='91'`).get();
    assert.deepEqual({ ...row }, authorized ? { semantic_status: "processed", status: "succeeded" }
      : { semantic_status: "pending", status: "failed" });
  });
}

for (const stop of ["shutdown", "SIGKILL"]) {
  test(`General dispatch waits for a live core after ${stop}`, async t => {
    const app = await create_general_for_tests(t, () => [text]);
    const core = await app.start("core");
    const db = app.sql();
    const ref = await app.send("while-offline");
    let offline = false;
    let checked_again = false;
    const proxy = await start_http_fixture_for_tests(t, async (body, { url: path = "" }, res) => {
      if (offline) {
        checked_again = true;
        return void res.writeHead(503).end();
      }
      const response = await app.invoke(JSON.parse(body), app.env.TOOL_RUNTIME_TOKEN, path);
      const data = await response.text();
      if (checked_again) return void res.writeHead(response.status).end(data);
      assert.equal(path, "/v1/general/access");
      assert.equal(JSON.parse(data).allowed, true);
      offline = true;
      if (stop === "shutdown") {
        await stop_for_tests(core);
        res.end(data);
      } else {
        const child = execFileSync("pgrep", ["-P", String(core.child.pid), "-f", "role-process[.]ts"], { encoding: "utf8" }).trim();
        assert.match(child, /^\d+$/);
        db.exec("BEGIN IMMEDIATE");
        try {
          res.end(data);
          await setTimeout(150);
          process.kill(Number(child), "SIGKILL");
          assert.equal((await core.finished).status, 1);
        } finally {
          db.exec("ROLLBACK");
        }
      }
    });
    await app.start("agent", { TOOL_RUNTIME_PORT: proxy });
    await wait_for_for_tests(() => checked_again || app.requests.length > 0);
    assert.equal(app.requests.length, 0, "Messages reached while core was offline");
    const pending = db.prepare("SELECT json_extract(error_json,'$.kind') AS reason FROM model_calls").all();
    assert.deepEqual(pending.map(row => row.reason), stop === "SIGKILL" ? ["not_dispatched"] : []);
    await app.start("core");
    offline = false;
    await wait_for_for_tests(() => !!db.prepare("SELECT 1 FROM agent_runs WHERE status='succeeded'").get());
    assert.equal(app.requests.length, 1);
    assert.ok(JSON.stringify(app.requests[0]).includes(ref));
    assert.equal(db.prepare("SELECT count(*) AS n FROM model_calls").get()?.n, 1);
    assert.equal(db.prepare("SELECT count(*) AS n FROM checkpoints WHERE json_extract(state_json,'$.kind') IN ('failed','response_lost')").get()?.n, 0);
    assert.equal(db.prepare("SELECT count(*) AS n FROM outbox_messages").get()?.n, 1);
  });
}

test("General dispatch rejects a replaced instance file and leaves it intact", async t => {
  const app = await create_general_for_tests(t, () => [text]);
  const core = await app.start("core");
  const alias = `${app.db}.alias`;
  symlinkSync(app.db, alias);
  const other = app.launch({ HRAFN_DB_PATH: alias, API_AUTH_TOKEN: undefined });
  await wait_for_for_tests(() => other.child.exitCode !== null || other.stdout.includes("core_ready"));
  assert.equal(other.child.exitCode, 1);
  const user_file = `${app.db}.unrelated`;
  using unrelated = new DatabaseSync(user_file);
  unrelated.exec("BEGIN EXCLUSIVE");
  let marker = "";
  let attempts = 0;
  const proxy = await start_http_fixture_for_tests(t, async (body, { url: path = "" }, res) => {
    const response = await app.invoke(JSON.parse(body), app.env.TOOL_RUNTIME_TOKEN, path);
    const data = await response.text();
    if (path === "/v1/general/access" && ++attempts === 1) {
      const instance = z.uuidv4().parse(JSON.parse(data).core_instance);
      marker = `${app.db}.core-${instance}`;
      renameSync(marker, `${marker}.moved`);
      symlinkSync(user_file, marker);
    }
    res.writeHead(response.status).end(data);
  });
  const agent = await app.start("agent", { TOOL_RUNTIME_PORT: proxy });
  await app.send("replaced");
  await wait_for_for_tests(() => attempts >= 2 || app.requests.length > 0);
  assert.equal(app.requests.length, 0);
  await stop_for_tests(agent);
  await stop_for_tests(core);
  assert.equal(readlinkSync(marker), user_file);
  await app.start("core,agent");
  app.sql().exec("UPDATE agent_runs SET lease_expires_at=started_at+1 WHERE status='running'");
  await wait_for_for_tests(() => !!app.sql().prepare("SELECT 1 FROM agent_runs WHERE status='succeeded'").get());
  assert.equal(app.requests.length, 1);
  assert.equal(readlinkSync(marker), user_file);
});

for (const committed of [false, true]) {
  test(`a permanent tool denial respects the durable outcome (committed=${committed})`, async t => {
    const app = await create_general_for_tests(t, () => [text]);
    await app.start("core");
    const first = await app.send("denied");
    const next = await app.send("after-denial");
    let denied = 0;
    const proxy = await start_http_fixture_for_tests(t, async (body, { url: path = "" }, res) => {
      const payload = JSON.parse(body);
      if (path === "/v1/tools" && tool_request.parse(payload).host.input_ref === first) {
        denied++;
        if (committed && denied === 1) {
          assert.equal((await app.invoke(payload)).status, 200);
          res.destroy();
          return;
        }
        res.writeHead(403).end();
        return;
      }
      const response = await app.invoke(payload, app.env.TOOL_RUNTIME_TOKEN, path);
      res.writeHead(response.status).end(await response.text());
    });
    await app.start("agent", { TOOL_RUNTIME_PORT: proxy });
    const db = app.sql();
    const done = () => !!db.prepare(`SELECT 1 FROM inbox_events e JOIN agent_runs r ON e.run_id=r.id
      WHERE e.id=? AND e.semantic_status='processed' AND r.status='succeeded'`).get(next);
    await wait_for_for_tests(() => done() || denied >= 4, 8000);
    assert.ok(done(), "permanent denial blocked the next input");
    assert.ok(denied >= 1 && denied < 4);
    const original = db.prepare(`SELECT e.semantic_status,r.status FROM inbox_events e JOIN agent_runs r ON r.id=e.run_id
      WHERE e.id=?`).get(first);
    assert.deepEqual({ ...original }, committed ? { semantic_status: "processed", status: "succeeded" }
      : { semantic_status: "pending", status: "failed" });
    assert.equal(db.prepare("SELECT count(*) AS n FROM outbox_messages").get()?.n, committed ? 2 : 1);
    assert.equal(app.requests.length, 2);
  });
}

for (const kind of ["user_message", "user_callback"]) {
  for (const revoked of [false, true]) {
    test(`Telegram General model pause after takeover (${kind}, revoked=${revoked})`, async t => {
      const bot = 781;
      const tg = await create_telegram_fixture_for_tests(t, bot);
      const app = await create_general_for_tests(t, () => [text]);
      const proxy = await app.interrupt_model_replies_for_tests();
      if (revoked) {
        tg.hooks.set("sendMessage", (_call, response) => {
          response.writeHead(429).end(JSON.stringify({ ok: false, error_code: 429, parameters: { retry_after: 60 } }));
          return true;
        });
      }
      const core = await app.start("core", tg.env_for_database(app.db));
      const agent = await app.start("agent", { TOOL_RUNTIME_PORT: proxy.port, TEST_MODEL_TIMEOUT: "10000" });
      const db = app.sql();
      const original = db.prepare(`SELECT e.id,e.kind,e.semantic_status,e.source,e.principal_json,c.kind AS scope_kind,
        r.status,r.claim_generation FROM inbox_events e JOIN conversation_scopes c ON c.id=e.scope_id
        JOIN agent_runs r ON r.id=e.run_id WHERE e.source_event_id='91'`);
      const outbox = db.prepare(`SELECT id,status,attempts,json_extract(content_json,'$.text') AS text,
        json_extract(target_snapshot_json,'$.topic.kind') AS topic FROM outbox_messages WHERE dedupe_key=?`);
      const snapshot = () => {
        const { id, status, semantic_status, claim_generation } = original.get() ?? {};
        const notices = id ? outbox.all(`telegram:failed:${id}`).map(({ status, attempts }) => ({ status, attempts })) : [];
        return { status, semantic_status, claim_generation, notices, model_requests: app.requests.length, intercepted_model_replies: proxy.seen,
          telegram_messages: tg.messages.size, telegram_sends: tg.calls.filter(call => call.method === "sendMessage").length,
          callback_answers: tg.calls.filter(call => call.method === "answerCallbackQuery").length };
      };
      const wait = (stage: string, reached: () => boolean) => wait_for_stage_for_tests(stage, () => {
        if (proxy.errors.length) throw proxy.errors[0];
        return reached();
      }, snapshot);
      const update = kind === "user_message" ? telegram_message_for_tests(91, "status") : {
        update_id: 91, callback_query: { id: "synthetic-91", from: { id: 42, is_bot: false }, data: "status",
          message: { message_id: 1, date: 1, chat: { id: -111 }, from: { id: bot, is_bot: true } } },
      };
      tg.updates.push(update);
      await wait("intercept third General model reply before killing agent", () => proxy.seen === 3);
      assert.equal(app.requests.length, 3);
      const input = original.get();
      const id = z.uuid().parse(input?.id);
      assert.partialDeepStrictEqual(input, { kind, source: `telegram:${bot}`, principal_json: '{"kind":"user","id":"42"}',
        scope_kind: "general", status: "running", claim_generation: 1 });
      assert.partialDeepStrictEqual(db.prepare("SELECT status,error_json FROM model_calls").get(),
        { status: "running", error_json: '{"kind":"response_lost"}' });
      assert.deepEqual(db.prepare(`SELECT state_json->>'$.kind' AS kind FROM checkpoints
        WHERE state_json->>'$.kind' IN ('failed','response_lost') ORDER BY sequence`).all().map(row => row.kind), ["response_lost", "response_lost"]);
      await kill_worker_for_tests(agent);
      db.exec("UPDATE agent_runs SET lease_expires_at=started_at+1 WHERE status='running'");
      await app.start("agent");
      await wait("settle original General Run after agent restart", () => original.get()?.status === "failed");
      assert.partialDeepStrictEqual(original.get(), { semantic_status: "pending", claim_generation: 2 });
      assert.equal(db.prepare("SELECT error_json FROM model_calls").get()?.error_json, '{"kind":"response_lost"}');
      const result = await app.api("/v1/results/-111:91?telegram_user_id=42");
      assert.equal(result.status, 200);
      const paused = z.object({ state: z.literal("failed"), event_ref: z.literal(id), notice: z.string() }).parse(await result.json());
      assert.match(paused.notice, /模型分析已暂停.*重新发送问题/u);
      assert.equal((await app.api("/v1/results/-111:91?telegram_user_id=43")).status, 404);
      assert.equal(app.requests.length, 3);
      const key = `telegram:failed:${id}`;
      const expected_status = revoked ? "queued" : "sent";
      await wait(`settle first pause notice delivery as ${expected_status}`, () =>
        outbox.get(key)?.attempts === 1 && outbox.get(key)?.status === expected_status);
      assert.equal(outbox.all(key).length, 1, `Telegram Outbox pause count for ${kind}`);
      const notice = outbox.get(key);
      assert.partialDeepStrictEqual(notice, { text: paused.notice, topic: "general" });
      await stop_for_tests(core);
      tg.updates.push(update, telegram_message_for_tests(92, "recover", { user: 43 }));
      if (revoked) {
        tg.hooks.delete("sendMessage");
        db.prepare("UPDATE outbox_messages SET next_attempt_at=created_at WHERE dedupe_key=?").run(key);
      }
      await app.start("core", revoked ? { ...tg.env_for_database(app.db), TELEGRAM_ALLOWED_USER_IDS: "43" } : tg.env_for_database(app.db));
      if (revoked) {
        await wait("cancel revoked Telegram pause notice after Core restart", () => outbox.get(key)?.status === "cancelled");
        assert.equal((await app.api("/v1/results/-111:91?telegram_user_id=42")).status, 404);
      }
      await wait("deliver allowed Telegram input after Core restart", () => tg.messages.size >= (revoked ? 1 : 2));
      assert.deepEqual([...tg.messages.values()].map(message => [message.chat_id, message.message_thread_id, message.text]),
        (revoked ? [answer] : [paused.notice, answer]).map(content => ["-111", undefined, content]));
      assert.deepEqual(tg.calls.filter(call => call.method === "sendMessage").map(call => call.args.text), [paused.notice, answer]);
      assert.equal(outbox.get(key)?.id, notice?.id);
      assert.equal(db.prepare("SELECT count(*) AS n FROM inbox_events WHERE source_event_id='91'").get()?.n, 1);
      assert.equal(app.requests.length, 4);
    });
  }
}

test("a lost third nonstreamed model attempt exhausts the saved budget before dispatch on restart", async t => {
  const app = await create_general_for_tests(t, () => [text]);
  const proxy = await app.interrupt_model_replies_for_tests();
  await app.start("core", { HRAFN_SESSION_MESSAGES_STREAM: "false" });
  const agent = await app.start("agent", { TOOL_RUNTIME_PORT: proxy.port, TEST_MODEL_TIMEOUT: "10000" });
  const original = await app.send("third-attempt");
  const db = app.sql();
  await wait_for_stage_for_tests("intercept third General model reply before killing agent", () => {
    if (proxy.errors.length) throw proxy.errors[0];
    return proxy.seen === 3;
  }, () => ({ model_requests: app.requests.length, intercepted_model_replies: proxy.seen }));
  assert.equal(app.requests.length, 3);
  await kill_worker_for_tests(agent);
  assert.equal(db.prepare("SELECT status FROM model_calls").get()?.status, "running");
  db.exec("UPDATE agent_runs SET lease_expires_at=started_at+1 WHERE status='running'");
  const next = await app.send("after-crash");
  await app.start("agent");
  await wait_for_for_tests(() => !!db.prepare("SELECT 1 FROM inbox_events WHERE id=? AND semantic_status='processed'").get(next));
  const failures = db.prepare(`SELECT json_extract(state_json,'$.kind') AS kind FROM checkpoints
    WHERE kind IN ('failed','response_lost') ORDER BY sequence`).all();
  assert.deepEqual(failures.map(row => row.kind), ["response_lost", "response_lost", "response_lost"]);
  assert.equal(app.requests.filter(request => JSON.stringify(request).includes(original)).length, 3);
  const paused = await app.api("/v1/results/third-attempt");
  assert.equal(paused.status, 200);
  const reply = z.object({ state: z.literal("failed"), event_ref: z.literal(original), notice: z.string() });
  assert.match(reply.parse(await paused.json()).notice, /模型分析已暂停.*重新发送问题/u);
  assert.equal(app.requests.length, 4);
  assert.equal(db.prepare("SELECT count(*) AS n FROM outbox_messages").get()?.n, 1);
  const failed = db.prepare(`SELECT e.semantic_status,r.status AS run,s.status AS step,m.status AS model,j.status AS job
    FROM inbox_events e JOIN agent_runs r ON r.id=e.run_id JOIN jobs j ON j.run_id=r.id
    JOIN agent_steps s ON s.run_id=r.id JOIN model_calls m ON m.step_id=s.id WHERE e.id=?`).get(original);
  assert.deepEqual({ ...failed }, { semantic_status: "pending", run: "failed", step: "failed", model: "response_lost", job: "dead_letter" });
});

test("a queued General model pause from the previous version still reaches Telegram", async t => {
  const tg = await create_telegram_fixture_for_tests(t, 781);
  // Exhaust the empty-stream budget to enter model_unavailable while the legacy notice is queued.
  const app = await create_general_for_tests(t, (_, res) => { res.end(); });
  await app.start("core", tg.env_for_database(app.db));
  tg.updates.push(telegram_message_for_tests(91, "status"));
  const db = app.sql();
  const input = db.prepare(`SELECT id,scope_id,payload_json->'$.target' target FROM inbox_events
    WHERE source='telegram:781' AND source_event_id='91'`);
  await wait_for_for_tests(() => !!input.get());
  const { id, scope_id, target } = z.object({ id: z.uuid(), scope_id: z.uuid(), target: z.string() }).parse(input.get());
  const text = "模型分析已暂停，本条输入尚未完成。";
  const key = `telegram:failed:${id}`;
  const now = Date.now();
  db.prepare(`INSERT INTO outbox_messages (id,scope_id,dedupe_key,target_snapshot_json,content_json,schema_version,
      status,next_attempt_at,created_at) VALUES (?,?,?,?,?,1,'queued',?,?)`)
    .run(randomUUID(), scope_id, key, target, JSON.stringify({ text }), now + 60_000, now);
  await app.start("agent");
  const run = db.prepare(`SELECT r.error_json->>'$.kind' kind FROM agent_runs r JOIN inbox_events e ON e.run_id=r.id
    WHERE e.id=? AND r.status='failed'`);
  await wait_for_for_tests(() => run.get(id)?.kind === "model_unavailable", 8000);
  db.prepare("UPDATE outbox_messages SET next_attempt_at=created_at WHERE dedupe_key=?").run(key);
  await wait_for_for_tests(() => tg.messages.size === 1);
  assert.deepEqual([...tg.messages.values()].map(message => [message.chat_id, message.message_thread_id, message.text]),
    [["-111", undefined, text]]);
});

for (const batches of [0, 12]) {
  test(`model rejection after ${batches} tool batches leaves the input unprocessed and lets the next input finish`, async t => {
    const app = await create_general_for_tests(t, (n, res) => {
      if (n <= batches) return reads;
      if (n > batches + 1) return [text];
      res.writeHead(400).end("{}");
    });
    const tg = await create_telegram_fixture_for_tests(t, 781);
    await app.start("core,agent", tg.env_for_database(app.db));
    const db = app.sql();
    const blocked = db.prepare("SELECT id,semantic_status FROM inbox_events WHERE source='telegram:781' AND source_event_id='91'");
    tg.updates.push(telegram_message_for_tests(91, "blocked"));
    await wait_for_for_tests(() => !!blocked.get());
    const original = z.uuid().parse(blocked.get()?.id);
    const later = await app.send("next");
    await wait_for_for_tests(() => !!db.prepare("SELECT 1 FROM inbox_events WHERE id=? AND semantic_status='processed'").get(later), 8000);
    assert.equal(blocked.get()?.semantic_status, "pending");
    assert.equal(db.prepare("SELECT count(*) AS n FROM outbox_messages").get()?.n, 1);
    assert.equal(db.prepare("SELECT count(*) AS n FROM agent_runs WHERE status='failed'").get()?.n, 1);
    const failed = await app.api("/v1/results/-111:91?telegram_user_id=42");
    assert.equal(failed.status, 200);
    assert.deepEqual(await failed.json(), { schema_version: 1, kind: "result", state: "failed", event_ref: original });
    assert.equal(app.requests.length, batches + 2);
    assert.equal(db.prepare("SELECT count(*) AS n FROM tool_calls WHERE input_id=? AND status='succeeded'").get(original)?.n,
      batches * reads.length);
  });
}

for (const mode of ["read and complete", "two reads then text"]) {
  test(`20 fixed two-tool conversations each publish one effect (${mode})`, async t => {
    const direct = mode === "read and complete";
    const app = await create_general_for_tests(t, n => direct ? [...reads.slice(0, 1), completion] : n % 2 ? reads : [text]);
    await app.start("core,agent");
    const db = app.sql();
    const committed = db.prepare(`SELECT e.received_at, o.content_json FROM outbox_messages o JOIN inbox_events e
      ON json_extract(e.processing_json,'$.message_ref')=o.id WHERE e.id=? AND e.semantic_status='processed'`);
    const elapsed: number[] = [];
    for (let i = 0; i < 20; i++) {
      const ref = await app.send(`round-${i}`);
      const deadline = performance.now() + 5000;
      let row = committed.get(ref);
      while (!row) {
        assert.ok(performance.now() < deadline);
        await setTimeout(1);
        row = committed.get(ref);
      }
      elapsed.push(Date.now() - Number(row.received_at));
      assert.equal(JSON.parse(String(row.content_json)).text, answer);
      const calls = db.prepare("SELECT * FROM tool_calls WHERE input_id=? ORDER BY rowid").all(ref);
      const pair = calls.slice(0, 2);
      assert.equal(calls.length, direct ? 2 : 3);
      assert.equal(new Set(pair.map(call => call.id)).size, 2);
      assert.equal(new Set(pair.map(call => call.model_call_id)).size, 1);
      assert.ok(calls.every(call => call.status === "succeeded" && call.canonical_call_id === null));
      assert.ok(calls.slice(0, -1).every(call => call.tool_name === "get_health_status" && call.idempotency_key === null));
      assert.equal(calls.at(-1)?.tool_name, completion.name);
      assert.equal(calls.at(-1)?.idempotency_key, `general:${ref}`);
    }
    await wait_for_for_tests(() => !db.prepare("SELECT 1 FROM agent_runs WHERE status!='succeeded'").get());
    assert.equal(app.requests.length, direct ? 20 : 40);
    assert.equal(db.prepare("SELECT count(*) AS n FROM outbox_messages").get()?.n, 20);
    assert.equal(db.prepare("SELECT count(*) AS n FROM tool_calls WHERE idempotency_key IS NOT NULL").get()?.n, 20);
    t.diagnostic(`${mode}, 20 inputs, 20 replies, received to visible Outbox ms ${JSON.stringify(elapsed)}`);
  });
}

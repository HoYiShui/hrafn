import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { lstatSync, mkdirSync, mkdtempDisposableSync, readFileSync, renameSync, rmdirSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { loopback } from "../src/adapters/http/protocol.js";
import type { Role } from "../src/bootstrap/options.js";
import { get_private_path, run_recovery } from "./sqlite-recovery.js";

const usage = "Usage: ops/drill.ts --output NEW_DIRECTORY\n";
const bootstrap = fileURLToPath(new URL("../src/bootstrap/main.ts", import.meta.url));
const input_count = 9;
const input_text = "Synthetic recovery drill message.";
const reply_text = "Synthetic recovery drill reply.";
const model = "synthetic-recovery-drill";
const request_ids = Array.from({ length: input_count }, (_, index) => `drill-message-${index + 1}`);
const first_id = "drill-message-1";
const receipt = z.object({ event_ref: z.uuid(), scope_ref: z.uuid(), seq: z.int().positive() });
const reply = z.discriminatedUnion("state", [
  z.object({ state: z.literal("pending") }),
  z.object({ state: z.literal("reply"), text: z.literal(reply_text), delivery: z.object({
    status: z.literal("available"), attempts: z.literal(0),
  }) }),
]);
type Receipt = z.infer<typeof receipt>;

async function listen(server: Server): Promise<number> {
  server.listen(0, loopback);
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return address.port;
}

async function wait_for<T>(read: () => T | undefined | Promise<T | undefined>): Promise<T> {
  const deadline = performance.now() + 15_000;
  for (;;) {
    const value = await read();
    if (value !== undefined) return value;
    assert.ok(performance.now() < deadline, "Drill condition timed out");
    await delay(20);
  }
}

async function start_roles(roles: readonly Role[], env: DrillConfig) {
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "--import", import.meta.resolve("tsx"),
    bootstrap, `--roles=${roles.join(",")}`], { env: { ...env, NODE_V8_COVERAGE: undefined }, stdio: ["ignore", "pipe", "ignore"] });
  let output = "";
  child.stdout.setEncoding("utf8").on("data", chunk => { output += chunk; });
  let exited = false;
  const exit = new Promise<number | null>(resolve => {
    child.once("error", () => resolve(null));
    child.once("close", resolve);
  }).then(status => { exited = true; return status; });
  async function stop() {
    child.kill("SIGTERM");
    const kill = setTimeout(() => child.kill("SIGKILL"), 4000);
    try {
      assert.equal(await exit, 0, "Drill bootstrap did not exit cleanly");
    } finally {
      clearTimeout(kill);
    }
  }
  try {
    await wait_for(() => {
      assert.equal(exited, false, "Drill bootstrap exited during startup");
      if (roles.every(role => output.includes(`"kind":"${role}_ready"`))) return true;
    });
  } catch (error) {
    await stop().catch(() => {});
    throw error;
  }
  return { [Symbol.asyncDispose]: stop };
}

async function create_role_config(db: string, mock_port: number) {
  await using api_reservation = createServer();
  await using tools_reservation = createServer();
  return {
    // Share transforms across role restarts inside the disposable drill directory.
    TMPDIR: dirname(db),
    HRAFN_DB_PATH: db,
    API_PORT: String(await listen(api_reservation)), API_AUTH_TOKEN: randomUUID(),
    TOOL_RUNTIME_PORT: String(await listen(tools_reservation)), TOOL_RUNTIME_TOKEN: randomUUID(),
    HRAFN_CONFIG_DIR: join(dirname(db), "config"), CONFIG_AUTH_TOKEN: randomUUID(),
    HRAFN_SIM_READ_PORT: String(mock_port), HRAFN_SIM_READ_TOKEN: randomUUID(),
  };
}

type DrillConfig = Awaited<ReturnType<typeof create_role_config>>;

function create_drill_client(config: DrillConfig) {
  function request(path: string, init: RequestInit = {}, token = config.API_AUTH_TOKEN) {
    return fetch(`http://${loopback}:${config.API_PORT}${path}`, {
      ...init, headers: { authorization: `Bearer ${token}`, ...init.headers },
      redirect: "error", signal: AbortSignal.timeout(3000),
    });
  }
  async function read<T>(response: Response, status: number, schema: z.ZodType<T>) {
    assert.equal(response.status, status);
    return schema.parse(await response.json());
  }
  return {
    request,
    send: async (id: string) => read(await request("/v1/messages", { method: "POST",
      headers: { "idempotency-key": id, "content-type": "application/json" },
      body: JSON.stringify({ text: input_text }),
    }), 201, receipt),
    get_receipt: async (id: string) => read(await request(`/v1/receipts/${id}`), 200, receipt),
    get_reply: async (id: string) => read(await request(`/v1/results/${id}`), 200, reply),
  };
}

function count_active_jobs(db: DatabaseSync) {
  return db.prepare("SELECT count(*) AS n FROM jobs WHERE status IN ('queued', 'running')").get()?.n;
}

function inspect_drill_database(path: string, processed: number) {
  using db = new DatabaseSync(path, { readOnly: true, timeout: 1000 });
  assert.equal(db.prepare("SELECT count(*) AS n FROM inbox_events").get()?.n, input_count);
  assert.equal(db.prepare("SELECT count(*) AS n FROM inbox_events WHERE source = 'http' AND kind = 'user_message' AND payload_json = ?")
    .get(JSON.stringify({ text: input_text }))?.n, input_count);
  const count_inputs = db.prepare("SELECT count(*) AS n FROM inbox_events WHERE semantic_status = ?");
  assert.equal(count_inputs.get("processed")?.n, processed);
  assert.equal(count_inputs.get("pending")?.n, input_count - processed);
  assert.equal(db.prepare("SELECT count(*) AS n FROM outbox_messages").get()?.n, processed);
  assert.equal(db.prepare(`SELECT count(*) AS n FROM outbox_messages WHERE operation = 'send' AND attempts = 0
    AND json_extract(delivery_result_json, '$.kind') = 'api_available' AND json_extract(content_json, '$.text') = ?`).get(reply_text)?.n, processed);
  for (const table of ["trading_systems", "trading_sessions", "accounts", "account_bindings", "proposal_items", "proposal_decisions",
    "order_attempts", "orders", "fills", "watches", "health_settings"]) {
    assert.equal(db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get(), undefined, table);
  }
  assert.equal(count_active_jobs(db), processed === input_count ? 0 : 1);
}

async function record_drill_inputs(config: DrillConfig, api_key: string) {
  await using core = await start_roles(["core"], config);
  const client = create_drill_client(config);
  async function configure(path: string, body: object) {
    const response = await client.request(path, { method: "POST", body: JSON.stringify(body),
      headers: { "content-type": "application/json", "idempotency-key": randomUUID() } }, config.CONFIG_AUTH_TOKEN);
    assert.equal(response.status, 200, path);
    return response.json();
  }
  await configure("/v1/config/credentials", { purpose: "provider", action: "add", id: "drill", value: {
    protocol: "messages", base_url: `http://${loopback}:${config.HRAFN_SIM_READ_PORT}`, timeout_ms: 10000,
    api_key, models: [{ model, max_tokens: 1024 }],
  } });
  const selection = { scope: { kind: "global" }, choice: { name: "drill", model } };
  const preview = z.object({ preview_id: z.string(), expected_version: z.int() }).parse(
    await configure("/v1/config/models/use/preview", selection));
  await configure("/v1/config/models/use", { ...selection, ...preview, confirmed: true });
  const confirmed = new Map<string, Receipt>();
  {
    await using workers = await start_roles(["agent", "reconciler"], config);
    confirmed.set(first_id, await client.send(first_id));
    using db = new DatabaseSync(config.HRAFN_DB_PATH, { readOnly: true, timeout: 1000 });
    await wait_for(async () => {
      if ((await client.get_reply(first_id)).state === "reply" && count_active_jobs(db) === 0) return true;
    });
  }
  for (const id of request_ids.slice(1)) confirmed.set(id, await client.send(id));
  return confirmed;
}

async function verify_drill_restore(config: DrillConfig, confirmed: ReadonlyMap<string, Receipt>, old_token: DrillConfig["API_AUTH_TOKEN"]) {
  const started = performance.now();
  await using roles = await start_roles(["core", "agent", "reconciler"], config);
  const client = create_drill_client(config);
  assert.deepEqual(await client.get_receipt(first_id), confirmed.get(first_id));
  const startup_to_query_ms = Math.round(performance.now() - started);
  using db = new DatabaseSync(config.HRAFN_DB_PATH, { readOnly: true, timeout: 1000 });
  // Independent inputs can be between Runs with no active driver yet.
  const processed = db.prepare("SELECT count(*) AS n FROM inbox_events WHERE semantic_status='processed'");
  await wait_for(() => processed.get()?.n === confirmed.size && count_active_jobs(db) === 0 ? true : undefined);
  const startup_to_drain_ms = Math.round(performance.now() - started);
  const denied = await client.request(`/v1/receipts/${first_id}`, {}, old_token);
  assert.equal(denied.status, 401);
  await denied.body?.cancel();
  const health = await client.request("/v1/health");
  assert.equal(health.status, 200);
  z.object({ telegram: z.object({ enabled: z.literal(false), connected: z.literal(false) }), pin: z.null() })
    .parse(await health.json());
  for (const [id, expected] of confirmed) {
    assert.deepEqual(await client.get_receipt(id), expected);
    assert.equal((await client.get_reply(id)).state, "reply");
    assert.deepEqual(await client.send(id), expected);
  }
  return { startup_to_query_ms, startup_to_drain_ms };
}

class InvalidDrillArguments extends Error {}

export async function run_drill(args: readonly string[]) {
  const [option, output] = args;
  if (args.length !== 2 || option !== "--output" || !output || output.startsWith("-") || output.includes("\0")) {
    throw new InvalidDrillArguments();
  }
  const destination = get_private_path(output);
  assert.equal(lstatSync(destination, { throwIfNoEntry: false }), undefined, "Drill destination already exists");
  using scratch = mkdtempDisposableSync(join(dirname(destination), ".hrafn-drill-"));
  const bundle = join(scratch.path, "bundle");
  mkdirSync(bundle, { mode: 0o700 });
  let model_requests = 0;
  let other_requests = 0;
  await using mock = createServer((request, response) => {
    request.resume();
    if (request.method !== "POST" || request.url !== "/v1/messages") {
      other_requests++;
      response.writeHead(404).end();
      return;
    }
    model_requests++;
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
      id: `drill-reply-${model_requests}`, type: "message", role: "assistant", model,
      usage: { input_tokens: 23, output_tokens: 7 }, content: [{ type: "text", text: reply_text }],
      stop_reason: "end_turn", stop_sequence: null,
    }));
  });
  const mock_port = await listen(mock);
  const source = await create_role_config(join(scratch.path, "source.sqlite"), mock_port);
  const api_key = randomUUID();
  const confirmed = await record_drill_inputs(source, api_key);
  assert.equal(model_requests, 1);
  const ids = join(bundle, "confirmed-ids.json");
  const backup = join(bundle, "backup.sqlite");
  writeFileSync(ids, JSON.stringify([...confirmed.values()].map(value => value.event_ref)) + "\n", { mode: 0o600, flag: "wx" });
  await run_recovery(["backup", "--db", source.HRAFN_DB_PATH, "--output", backup]);
  inspect_drill_database(backup, 1);
  const target = await create_role_config(join(scratch.path, "restored.sqlite"), mock_port);
  await run_recovery(["restore", "--backup", backup, "--confirmed-ids", ids, "--output", target.HRAFN_DB_PATH]);
  const timings = await verify_drill_restore(target, confirmed, source.API_AUTH_TOKEN);
  inspect_drill_database(target.HRAFN_DB_PATH, input_count);
  assert.equal(model_requests, input_count);
  assert.equal(other_requests, 0);
  const bytes = readFileSync(backup);
  for (const config of [source, target]) {
    for (const token of [config.API_AUTH_TOKEN, config.TOOL_RUNTIME_TOKEN, api_key, config.CONFIG_AUTH_TOKEN, config.HRAFN_SIM_READ_TOKEN]) {
      assert.ok(!bytes.includes(token));
    }
  }
  const backup_sha256 = createHash("sha256").update(bytes).digest("hex");
  mkdirSync(destination, { mode: 0o700 });
  try {
    renameSync(bundle, destination);
  } catch (error) {
    rmdirSync(destination);
    throw error;
  }
  return { backup_bytes: bytes.length, backup_sha256, confirmed_inputs: confirmed.size, replayed_inputs: confirmed.size, ...timings };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === "--help") {
    process.stdout.write(usage);
  } else {
    try {
      process.stdout.write(JSON.stringify({ ok: true, ...await run_drill(args) }) + "\n");
    } catch (error) {
      const code = error instanceof InvalidDrillArguments ? "invalid_arguments" : "drill_failed";
      process.stderr.write(JSON.stringify({ ok: false, error: code }) + "\n");
      process.exitCode = error instanceof InvalidDrillArguments ? 2 : 1;
    }
  }
}

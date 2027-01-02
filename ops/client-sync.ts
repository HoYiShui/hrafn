import { fork, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { lstatSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

type RecordBody = Record<string, unknown>;
type Market = { now: number; bid: "3480" | "3460" };
const loopback = "127.0.0.1";
const minute = 60_000;
const hour = 60 * minute;
const price = "3470.5";
const root = fileURLToPath(new URL("../", import.meta.url));

class FixtureError extends Error {}

function require_fixture(condition: unknown, step: string): asserts condition {
  if (!condition) throw new FixtureError(step);
}

function emit(body: RecordBody) {
  process.stdout.write(`${JSON.stringify(body)}\n`);
}

function get_uuid(value: unknown, step: string) {
  require_fixture(typeof value === "string" && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value), step);
  return value;
}

async function reserve_ports() {
  const listeners = [createServer(), createServer()];
  try {
    const ports: number[] = [];
    for (const listener of listeners) {
      listener.listen(0, loopback);
      await once(listener, "listening");
      const address = listener.address();
      require_fixture(address && typeof address !== "string", "reserve loopback port");
      ports.push(address.port);
    }
    return { port: ports[0]!, tools: ports[1]! };
  } finally {
    await Promise.all(listeners.map(listener => new Promise<void>(resolve => listener.close(() => resolve()))));
  }
}

function create_run_directory() {
  process.umask(0o077);
  const local = join(root, ".local");
  const base = join(local, "client-sync");
  for (const directory of [local, base]) {
    if (!lstatSync(directory, { throwIfNoEntry: false })) {
      mkdirSync(directory, { mode: 0o700, recursive: true });
    }
    const stat = lstatSync(directory);
    require_fixture(stat.isDirectory() && (stat.mode & 0o022) === 0, "unsafe fixture directory");
  }
  return mkdtempSync(join(base, "run-"));
}

function write_private_json(path: string, body: RecordBody) {
  const temporary = `${path}.${randomUUID()}`;
  try {
    writeFileSync(temporary, `${JSON.stringify(body)}\n`, { flag: "wx", mode: 0o600 });
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

async function poll<T>(step: string, read: () => T | Promise<T>, signal: AbortSignal, timeout_ms = 18_000) {
  const deadline = performance.now() + timeout_ms;
  do {
    signal.throwIfAborted();
    const result = await read();
    if (result) return result;
    await delay(100, undefined, { signal });
  } while (performance.now() < deadline);
  throw new FixtureError(step);
}

async function serve() {
  const dir = create_run_directory();
  const db = join(dir, "core.sqlite");
  const config = join(dir, "config.json");
  const preview = join(dir, "preview.json");
  const config_dir = join(dir, "core-config");
  mkdirSync(config_dir, { mode: 0o700 });
  const { port, tools } = await reserve_ports();
  const config_token = randomUUID();
  const tools_token = randomUUID();
  const model_ref = randomUUID();
  let token = randomUUID();
  const market: Market = { now: Math.floor(Date.now() / minute) * minute - 5 * minute + 11_000, bid: "3480" };
  const as_of_ms = Math.floor(market.now / hour) * hour;
  const base = `http://${loopback}:${port}`;
  const stop = new AbortController();
  type Role = "core" | "agent";
  const runtimes = new Map<Role, { child: ChildProcess; finished: Promise<unknown>; stopping: boolean }>();
  let ready = false;
  let published = false;
  const request_stop = () => stop.abort();
  process.once("SIGINT", request_stop);
  process.once("SIGTERM", request_stop);

  async function fetch_api(path: string, body?: unknown, auth: string = token) {
    return fetch(`${base}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { Authorization: `Bearer ${auth}`, ...(body !== undefined && {
        "Content-Type": "application/json", "Idempotency-Key": randomUUID(),
      }) },
      ...(body !== undefined && { body: JSON.stringify(body) }),
      signal: AbortSignal.any([stop.signal, AbortSignal.timeout(4000)]), redirect: "error",
    });
  }

  async function get_response<T>(step: string, path: string, body?: unknown, auth?: string): Promise<T> {
    const response = await fetch_api(path, body, auth).catch(() => { throw new FixtureError(`${step}: connection failed`); });
    if (!response.ok) {
      await response.body?.cancel();
      throw new FixtureError(`${step}: HTTP ${response.status}`);
    }
    return response.json().catch(() => { throw new FixtureError(`${step}: invalid JSON`); }) as Promise<T>;
  }

  async function start_role(role: Role, api_token = token) {
    const child = fork(fileURLToPath(new URL("./client-sync-runtime.ts", import.meta.url)), [], {
      cwd: root, execArgv: ["--disable-warning=ExperimentalWarning", "--import", "tsx"],
      stdio: ["ignore", "pipe", "ignore", "ipc"],
      env: {
        HOME: dir, TMPDIR: dir, XDG_CACHE_HOME: dir, XDG_CONFIG_HOME: config_dir, TSX_DISABLE_CACHE: "1",
        HRAFN_DB_PATH: db, HRAFN_CONFIG_DIR: config_dir, HRAFN_MARKET: "hyperliquid",
        HRAFN_SESSION_MESSAGES_STREAM: "false", API_PORT: String(port), API_AUTH_TOKEN: api_token,
        CONFIG_AUTH_TOKEN: config_token, TOOL_RUNTIME_PORT: String(tools), TOOL_RUNTIME_TOKEN: tools_token,
        CLIENT_SYNC_CLOCK: JSON.stringify(market), CLIENT_SYNC_MODEL_REF: model_ref, CLIENT_SYNC_ROLE: role,
      },
    });
    let exited = false;
    let started = false;
    const finished = new Promise(resolve => {
      child.once("close", resolve);
      child.once("error", () => { exited = true; });
    });
    const current = { child, finished, stopping: false };
    runtimes.set(role, current);
    void finished.then(() => {
      exited = true;
      if (!current.stopping && ready) { process.exitCode = 1; request_stop(); }
    });
    const lines = createInterface({ input: child.stdout! });
    lines.on("line", line => { if (line.includes(`"kind":"${role}_ready"`)) started = true; });
    await poll(`${role} startup timed out`, () => {
      require_fixture(!exited, `${role} exited during startup`);
      return started;
    }, stop.signal, 30_000);
  }

  async function stop_role(role: Role) {
    const current = runtimes.get(role);
    if (!current) return;
    current.stopping = true;
    current.child.kill("SIGTERM");
    const kill = setTimeout(() => current.child.kill("SIGKILL"), 6000);
    try { await current.finished; } finally { clearTimeout(kill); runtimes.delete(role); }
  }

  async function advance_market(next: Market) {
    const child = runtimes.get("core")?.child;
    require_fixture(child?.connected, "market runtime unavailable");
    await new Promise<void>((resolve, reject) => {
      child.send(next, error => error ? reject(new FixtureError("advance controlled market")) : resolve());
    });
    Object.assign(market, next);
  }

  try {
    await start_role("core");
    const model_path = "/v1/config/models/use";
    const choice = { scope: { kind: "global" }, choice: { name: "client-sync", model: "scripted" } };
    const model = await get_response<RecordBody>("preview scripted model", `${model_path}/preview`, choice, config_token);
    await get_response("apply scripted model", model_path, { ...choice, confirmed: true,
      expected_version: model.expected_version, preview_id: model.preview_id }, config_token);
    await start_role("agent");

    const session = await get_response<RecordBody>("create Session", "/v1/sessions", { name: "Client sync · ETH" });
    const session_ref = get_uuid(session.session_ref, "Session receipt");
    const path = `/v1/sessions/${session_ref}`;
    const workspace = `${path}/workspace`;
    const messages = `${path}/messages?limit=50`;
    const proposal = await get_response<RecordBody>("propose System Version", path, { kind: "system_version", content: {
      trading_logic: "Isolated ETH observation", entry_exit_conditions: "No orders", position_management: "No position",
    } });
    require_fixture(proposal.approve, "System Version approval command");
    const approved = await get_response<RecordBody>("approve System Version", path, proposal.approve);
    const version_ref = get_uuid(approved.version_ref, "System Version approval receipt");

    const annotation = { kind: "horizontal_line", start_ms: as_of_ms - 8 * hour, price };
    const annotations = [annotation, { ...annotation, start_ms: annotation.start_ms + 2 * hour }];
    const discussion = { instrument: "ETH", instrument_type: "perpetual", venue: "hyperliquid", network: "MAINNET",
      interval: "1h", as_of_ms, annotations };
    const submitted = await get_response<RecordBody>("submit original discussion", `/v1/messages?scope=session:${session_ref}`, {
      text: "两条同价 ETH 1 小时支撑线。确认只观察第一条线的向下穿越。", discussion,
    });
    const event_ref = get_uuid(submitted.event_ref, "discussion receipt");
    const line = { event_ref, annotation_index: 0 };
    const registration = await get_response<RecordBody>("confirm Watch", path, { kind: "register_watch", args: { kind: "create", draft: {
      kind: "observation", system_version_ref: version_ref, scope: { kind: "session", session_ref },
      purpose: "ETH 跌破提醒", condition: "买一首次向下穿越 3470.5",
      trigger: { kind: "price_cross", instrument: "ETH", price, direction: "down", cooldown_ms: 0, once: true, line },
    } } });
    require_fixture(registration.state === "registered", "Watch registration refused");
    const watch_ref = get_uuid(registration.watch_ref, "Watch receipt");
    using read_db = new DatabaseSync(db, { readOnly: true, timeout: 1000 });
    const watch_state = read_db.prepare("SELECT status, trigger_generation FROM watches WHERE id=?");
    await poll("Watch did not activate", () => watch_state.get(watch_ref)?.status === "active", stop.signal);

    const annotation_ref = randomUUID();
    const edits = ["3469.5", "3471.5", "3472.5", "3473.5", "3474.5", "3475.5", price];
    let last_op = "";
    let cursor = 0;
    type Item = { op_id: string; annotation_ref: string; revision: number; cursor: number; deleted: boolean;
      value?: { annotation?: typeof annotation; submitted?: typeof line } };
    for (const [index, edit_price] of edits.entries()) {
      const op_id = randomUUID();
      const { item } = await get_response<{ item: Item }>(`workspace revision ${index + 1}`, `${workspace}/operations`, {
        op_id, annotation_ref, expected_revision: index, kind: "put", value: {
          instrument: "ETH", interval: "1h", as_of_ms,
          annotation: { ...annotation, price: edit_price }, ...(edit_price === price && { submitted: line }),
        },
      });
      require_fixture(item?.op_id === op_id && item.annotation_ref === annotation_ref && item.revision === index + 1 &&
        item.cursor > cursor && item.deleted === false && item.value?.annotation?.price === edit_price, "workspace operation receipt");
      last_op = op_id;
      cursor = item.cursor;
    }

    const watch_path = (index: number) => `${workspace}/watches?event_ref=${event_ref}&annotation_index=${index}`;
    const history_path = `${path}?limit=100`;
    const verify_history = async () => {
      const history = await get_response<{ messages: { event_ref: string; discussion?: typeof discussion }[] }>("read original discussion", messages);
      const original = history.messages?.find(message => message.event_ref === event_ref)?.discussion;
      require_fixture(original?.as_of_ms === as_of_ms && original.instrument === "ETH" && original.interval === "1h" &&
        original.annotations.length === 2 && original.annotations.every((mark, i) => mark.price === price &&
          mark.start_ms === annotations[i]?.start_ms), "original discussion did not round-trip");
    };
    const verify_watch = async (status: "active" | "completed") => {
      type Match = { watch_ref: string; revision: number; status: string; price: string; direction: string };
      const first = await get_response<{ watches: Match[] }>("lookup attachment 0", watch_path(0));
      const second = await get_response<{ watches: Match[] }>("lookup attachment 1", watch_path(1));
      const match = first.watches?.[0];
      require_fixture(first.watches?.length === 1 && match?.watch_ref === watch_ref && match.status === status &&
        match.price === price && match.direction === "down" && second.watches?.length === 0, "Watch line association");
      return match;
    };
    const snapshot = await get_response<{ cursor: number; items: Item[] }>("read workspace snapshot", workspace);
    const changes = await get_response<{ cursor: number; changes: Item[]; has_more: boolean }>("read workspace changes", `${workspace}/changes?after=0`);
    const receipt = await get_response<{ item: Item }>("recover workspace operation", `${workspace}/operations/${last_op}`);
    require_fixture(snapshot.cursor === cursor && snapshot.items?.length === 1 && snapshot.items[0]?.revision === 7 &&
      changes.cursor === cursor && changes.changes?.length === 7 && changes.has_more === false &&
      receipt.item?.revision === 7 && receipt.item.value?.submitted?.event_ref === event_ref &&
      receipt.item.value.submitted.annotation_index === 0, "workspace revision 7 replay");
    await verify_watch("active");
    await verify_history();
    for (const interval of ["1h", "15m"]) {
      const page = await get_response<{ status: string; candles: unknown[] }>(`controlled ${interval} candles`,
        `/v1/market/candles?instrument=ETH&interval=${interval}&limit=20`);
      require_fixture(page.status === "current" && page.candles?.length === 20, "controlled candle page");
    }
    const live = await get_response<{ status: string; candle: unknown }>("live-market isolation", "/v1/market/live?instrument=ETH&interval=1h");
    require_fixture(live.status === "disabled" && live.candle === null, "live market was enabled");

    function publish_credentials(api_token: string) {
      const connection = { port, token: api_token, session_ref };
      write_private_json(config, { ...connection, annotation_ref, ...line, watch_ref, as_of_ms, db });
      write_private_json(preview, connection);
    }

    const samples = read_db.prepare(`SELECT source_revision, content_json FROM context_records
      WHERE source='core:market-watch' AND scope_json->>'$.watch_ref'=? ORDER BY CAST(source_revision AS INTEGER)`);
    type Sample = { disposition: string; previous?: { price: string }; sample: { price: string } };
    function read_samples(): Sample[] {
      return samples.all(watch_ref).map(row => JSON.parse(String(row.content_json)) as Sample);
    }
    async function read_follow_up() {
      const history = await get_response<{ follow_up: { input_ref: string; message_ref: string; text: string;
        event: { kind: string; checks?: { watch_ref: string }[] } }[] }>("read Watch follow-up", history_path);
      return history.follow_up?.find(item => item.event?.kind === "market_observation" &&
        item.event.checks?.some(check => check.watch_ref === watch_ref));
    }
    function verify_no_orders() {
      const counts = read_db.prepare(`SELECT (SELECT count(*) FROM orders) + (SELECT count(*) FROM order_attempts)
        + (SELECT count(*) FROM jobs WHERE kind='submit_order') count`).get();
      require_fixture(counts?.count === 0, "unexpected order state");
    }
    async function cross() {
      if (market.bid === "3480") {
        if (!read_samples().length) await advance_market({ now: market.now + minute, bid: "3480" });
        await poll("Watch did not sample 3480", () => read_samples().some(check => check.sample.price === "3480"), stop.signal);
        await advance_market({ now: market.now + minute, bid: "3460" });
      }
      const trigger = await poll("Watch did not trigger on 3480 → 3460", () => read_samples().find(check => check.disposition === "triggered"), stop.signal);
      require_fixture(trigger.previous?.price === "3480" && trigger.sample.price === "3460" &&
        watch_state.get(watch_ref)?.trigger_generation === 1, "wrong crossing evidence");
      const follow_up = await poll("Watch follow-up unavailable", read_follow_up, stop.signal);
      await verify_history();
      await verify_watch("completed");
      verify_no_orders();
      return { watch_ref, trigger: { previous_price: trigger.previous.price, price: trigger.sample.price, direction: "down" },
        follow_up: { input_ref: follow_up.input_ref, message_ref: follow_up.message_ref } };
    }

    async function restart() {
      await stop_role("core");
      await start_role("core");
      await verify_history();
      const status = watch_state.get(watch_ref)?.status;
      require_fixture(status === "active" || status === "completed", "Watch missing after restart");
      await verify_watch(status);
      const saved = await get_response<{ item: Item }>("recover workspace operation after restart", `${workspace}/operations/${last_op}`);
      require_fixture(saved.item?.revision === 7, "workspace operation missing after restart");
      const follow_up = status === "completed" ? await read_follow_up() : undefined;
      require_fixture(status !== "completed" || follow_up, "Watch follow-up missing after restart");
      verify_no_orders();
      return { port, revision: saved.item.revision, ...(follow_up && { follow_up: { message_ref: follow_up.message_ref } }) };
    }

    async function revoke() {
      const previous = token;
      const replacement = randomUUID();
      await stop_role("core");
      await start_role("core", replacement);
      const rejected = await fetch_api(workspace, undefined, previous);
      await rejected.body?.cancel();
      require_fixture(rejected.status === 401, "previous API identity still authorized");
      await get_response("read workspace with replacement identity", workspace, undefined, replacement);
      token = replacement;
      publish_credentials(token);
      return { old_status: rejected.status };
    }

    verify_no_orders();
    publish_credentials(token);
    published = true;
    ready = true;
    emit({ ready: true, config });
    const stdin = createInterface({ input: process.stdin, terminal: false, signal: stop.signal });
    try {
      const commands = { cross, restart, revoke };
      for await (const input of stdin) {
        if (stop.signal.aborted) break;
        const command = input.trim();
        if (command === "quit") break;
        if (command !== "cross" && command !== "restart" && command !== "revoke") continue;
        try { emit({ command, ok: true, ...await commands[command]() }); }
        catch (error) {
          if (!stop.signal.aborted) emit({ command, ok: false, error: error instanceof FixtureError ? error.message : "fixture command failed" });
        }
      }
    } finally { stdin.close(); }
  } finally {
    ready = false;
    stop.abort();
    await stop_role("agent");
    await stop_role("core");
    process.off("SIGINT", request_stop);
    process.off("SIGTERM", request_stop);
    rmSync(config, { force: true });
    rmSync(preview, { force: true });
    if (!published) rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv.length !== 3 || process.argv[2] !== "serve") {
  process.stderr.write("Usage: mise exec -- node --import tsx ops/client-sync.ts serve\n");
  process.exitCode = 2;
} else {
  try { await serve(); }
  catch (error) {
    process.stderr.write(`client-sync: ${error instanceof FixtureError ? error.message : "fixture startup failed"}\n`);
    process.exitCode = 1;
  }
}

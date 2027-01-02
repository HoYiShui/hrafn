import { tmpdir } from "node:os";
import { seed_model_for_tests } from "./model-fixture.js";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { join, resolve, sep } from "node:path";
import type { TestContext } from "node:test";
import { randomUUID } from "node:crypto";
import { subprocess_tmp_for_tests, test_worktree_root as root } from "./prepare-subprocess-cache.js";

export async function reserve_port_for_tests(): Promise<number> {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  server.close();
  await once(server, "close");
  return address.port;
}

export function run_entry_for_tests(entry: string, args: string[], env: NodeJS.ProcessEnv, input: string | null = "", cwd = root) {
  const child_env = { ...env };
  if (cwd === root && resolve(cwd, entry).startsWith(root + sep) && child_env.TMPDIR === undefined && !child_env.TSX_DISABLE_CACHE) {
    // Bootstrap forwards TMPDIR to its roles. Keep their tsx cache with this worktree.
    mkdirSync(subprocess_tmp_for_tests, { recursive: true, mode: 0o700 });
    child_env.TMPDIR = subprocess_tmp_for_tests;
  }
  if (env.HRAFN_DB_PATH && args.some(arg => arg.startsWith("--roles="))) {
    child_env.HRAFN_CONFIG_DIR ??= env.HRAFN_DB_PATH + ".config";
    if (env.TEST_MODEL && args.some(arg => arg.includes("agent"))) seed_model_for_tests(env.HRAFN_DB_PATH, env);
    for (const key of Object.keys(child_env)) if (key.startsWith("TEST_MODEL")) delete child_env[key];
  }
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "--import", "tsx", entry, ...args], {
    cwd, env: { ...child_env, NODE_V8_COVERAGE: undefined }, stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdin.on("error", () => {});
  if (input !== null) child.stdin.end(input);
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
  const finished = new Promise<{ status: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }>(
    (resolve, reject) => {
      child.once("error", reject);
      child.once("close", (status, signal) => resolve({ status, signal, stdout, stderr }));
    },
  );
  return { child, finished, get stdout() { return stdout; }, get stderr() { return stderr; } };
}

export async function start_agent_for_tests(t: TestContext, env: NodeJS.ProcessEnv, ready_ms?: number) {
  const agent = run_entry_for_tests("src/bootstrap/main.ts", ["--roles=agent"], env);
  // A failed earlier fixture hook can skip the Agent's after hook.
  const stop = () => { if (!agent.child.killed) agent.child.kill("SIGTERM"); };
  t.signal.addEventListener("abort", stop, { once: true });
  t.after(async () => { stop(); await agent.finished; });
  await wait_for_for_tests(() => agent.stdout.includes("agent_ready"), ready_ms);
  return agent;
}

export async function create_core_fixture_for_tests(t: TestContext) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "hrafn-core-"));
  const token = randomUUID();
  const db = join(dir, "isolated.sqlite");
  const port = await reserve_port_for_tests();
  const env = { HRAFN_DB_PATH: db, API_AUTH_TOKEN: token, API_PORT: String(port), HOME: dir };
  const children = new Set<ReturnType<typeof run_entry_for_tests>>();
  t.after(async () => {
    for (const proc of children) proc.child.kill("SIGTERM");
    const kill = setTimeout(() => {
      for (const proc of children) proc.child.kill("SIGKILL");
    }, 4000);
    await Promise.allSettled([...children].map((proc) => proc.finished));
    clearTimeout(kill);
    rmSync(dir, { recursive: true, force: true });
  });

  function launch(extra: NodeJS.ProcessEnv = {}, entry = "src/bootstrap/main.ts", role: "core" | "agent" = "core") {
    const proc = run_entry_for_tests(entry, [`--roles=${role}`], { ...env, ...extra });
    children.add(proc);
    void proc.finished.then(() => children.delete(proc), () => children.delete(proc));
    return proc;
  }

  async function start(extra: NodeJS.ProcessEnv = {}, entry?: string) {
    const proc = launch(extra, entry);
    const is_ready = () => proc.stdout.includes('"kind":"core_ready"');
    let finished = false;
    const mark_finished = () => { finished = true; };
    void proc.finished.then(mark_finished, mark_finished);

    let cause: unknown;
    try {
      await wait_for_for_tests(() => is_ready() || finished, 7000);
    } catch (error) {
      cause = error;
    }
    if (is_ready()) return proc;
    const { exitCode, signalCode } = proc.child;
    const codes = [...new Set(proc.stderr.match(/\b(?:EADDRINUSE|EACCES|ECONNREFUSED|SQLITE_BUSY|ERR_SQLITE_ERROR)\b/g))];
    const message = finished ? "Core exited before signaling readiness" : "Core did not signal readiness";
    throw new Error(`${message} (${JSON.stringify({ exitCode, signalCode, codes })})`, { cause });
  }

  function api(path: string, options: { method?: string; body?: object | string; id?: string; authorized?: boolean; signal?: AbortSignal; order_cards?: boolean } = {}) {
    const { method = "GET", body, id, authorized = true, signal } = options;
    const deadline = AbortSignal.timeout(6000);
    return fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${authorized ? token : "invalid"}`,
        ...(id && { "Idempotency-Key": id }),
        ...(options.order_cards && { "Hrafn-Order-Cards": "1" }),
        ...(body !== undefined && { "Content-Type": "application/json" }),
      },
      ...(body !== undefined && { body: typeof body === "string" ? body : JSON.stringify(body) }),
      signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    });
  }

  function cli(args: string[], input = "", extra: NodeJS.ProcessEnv = {}) {
    // A caller-supplied scratch directory belongs to the CLI under test. It may be unusable by design.
    const transforms = extra.TMPDIR === undefined ? {} : { TSX_DISABLE_CACHE: "1" };
    const proc = run_entry_for_tests("src/cli/main.ts", args, { ...env, ...transforms, ...extra }, input);
    children.add(proc);
    return proc.finished.then((result) => {
      children.delete(proc);
      assert.ok(!(result.stdout + result.stderr).includes(token));
      return result;
    });
  }
  return { db, token, port, launch, start, api, cli };
}

export async function replay_order_review_for_tests(
  scenario: "multicoin" | "delayed",
  app: Awaited<ReturnType<typeof create_core_fixture_for_tests>>,
  session_ref: string,
) {
  const evidence = process.env.HRAFN_ORDER_REVIEW_FRAMES;
  if (!evidence) return;
  const child = spawn(process.execPath, ["scripts/replay-order-review.mjs", scenario, resolve(evidence)], {
    cwd: join(root, "desktop"), stdio: "inherit", signal: AbortSignal.timeout(50_000),
    env: { ...process.env, API_PORT: String(app.port), API_AUTH_TOKEN: app.token, HRAFN_DESKTOP_SESSIONS: session_ref },
  });
  const [code, signal] = await once(child, "exit");
  assert.equal(code, 0, String(signal));
}

export async function wait_for_for_tests(test: () => boolean, deadline_ms = 5000): Promise<void> {
  const deadline = performance.now() + deadline_ms;
  while (!test()) {
    assert.ok(performance.now() < deadline, "condition did not become true before the deadline");
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
  }
}

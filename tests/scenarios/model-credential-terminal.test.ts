import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { max_model_credential_bytes } from "../../src/adapters/llm/model-credentials.js";
import { wait_for_for_tests } from "./core-fixture.js";

const url_prompt = "Messages base URL (hidden, Ctrl-C to cancel): ";
const key_prompt = "Model API key (hidden): ";
const failure = "Agent model credential operation failed";
const base_url = "https://model.example.invalid/gateway";
// The standard-library PTY driver keeps the slave open to compare its actual modes after exit.
const terminal_driver = `
import os, pty, select, subprocess, sys, termios, time

master, slave = pty.openpty()
before = termios.tcgetattr(slave)
before[3] |= termios.ECHO
termios.tcsetattr(slave, termios.TCSANOW, before)
before = termios.tcgetattr(slave)
with open(sys.argv[1], 'wb') as output, subprocess.Popen(
    sys.argv[2:], stdin=slave, stderr=slave, stdout=output,
) as child:
    try:
        pending = b''
        deadline = time.monotonic() + 12
        while child.poll() is None and time.monotonic() < deadline:
            readers = [master] if pending else [master, 0]
            ready, writable, _ = select.select(readers, [master] if pending else [], [], 0.1)
            if master in ready:
                os.write(1, os.read(master, 65536))
            if 0 in ready:
                pending = os.read(0, 65536)
                if not pending:
                    break
            if master in writable:
                pending = pending[os.write(master, pending[:1024]):]
        while select.select([master], [], [], 0)[0]:
            os.write(1, os.read(master, 65536))
        assert child.returncode is not None, 'PTY driver stopped before CLI exit'
        assert termios.tcgetattr(slave) == before, 'CLI did not restore terminal mode'
        print(f'credential exit {child.returncode}', flush=True)
    finally:
        if child.poll() is None:
            child.kill()
`;

function start_credential_terminal_for_tests(t: TestContext, options: { interactive?: boolean; preload?: string } = {}) {
  const parent = mkdtempSync(join(realpathSync(tmpdir()), "hrafn-credential-terminal-"));
  const directory = join(parent, "secrets");
  const stdout_path = join(parent, "stdout");
  mkdirSync(directory, { mode: 0o700 });
  const preload = `data:text/javascript,${encodeURIComponent(options.preload ?? "")}`;
  const args = ["-c", terminal_driver, stdout_path, process.execPath,
    "--disable-warning=ExperimentalWarning", "--import", "tsx", "--import", preload,
    "src/bootstrap/agent-credentials.ts", "register"];
  if (options.interactive !== false) args.push("--interactive");
  const child = spawn("python3", args, {
    cwd: resolve(import.meta.dirname, "../.."),
    env: { PATH: process.env.PATH, HOME: parent, HRAFN_AGENT_SECRET_DIR: directory },
    stdio: ["pipe", "pipe", "pipe"],
  });
  child.stdin.on("error", () => {});
  let terminal = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => { terminal += chunk; });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
  const finished = new Promise<void>((done, reject) => {
    child.once("error", reject);
    child.once("close", status => {
      if (status === 0) done();
      else reject(new Error(`Pseudo-terminal exited with ${status}: ${stderr}`));
    });
  });
  // A spawn failure can arrive before the first prompt is checked.
  void finished.catch(() => {});
  t.after(async () => {
    child.stdin.end();
    await Promise.allSettled([finished]);
    rmSync(parent, { recursive: true, force: true });
  });

  return {
    directory,
    async wait_for_prompt(prompt: string) {
      await Promise.race([
        wait_for_for_tests(() => terminal.includes(prompt)),
        finished.then(() => assert.ok(terminal.includes(prompt), `Missing terminal prompt: ${prompt}`)),
      ]);
    },
    write(input: string | Buffer) { child.stdin.write(input); },
    async assert_waiting() {
      const exited = await Promise.race([finished.then(() => true), delay(100, false)]);
      assert.equal(exited, false, "credential input exited before Enter");
    },
    async read_result() {
      await finished;
      assert.equal(stderr, "");
      const status = /credential exit (\d+)\n$/.exec(terminal);
      assert.ok(status, "credential command exit status missing");
      return { status: Number(status[1]), terminal: terminal.slice(0, status.index).replaceAll("\r\n", "\n"),
        stdout: readFileSync(stdout_path, "utf8") };
    },
  };
}

const has_pty_driver = ["darwin", "linux"].includes(process.platform)
  && spawnSync("python3", ["-c", "import pty, termios"], { stdio: "ignore", timeout: 3_000 }).status === 0;
const pty_test_options = { timeout: 15_000, skip: has_pty_driver ? false : "requires a local Python 3 PTY" };

test("the Agent credential terminal hides both inputs and returns only Secret Store metadata", pty_test_options, async t => {
  const fixture = start_credential_terminal_for_tests(t);
  const key = randomUUID();
  await fixture.wait_for_prompt(url_prompt);
  fixture.write(`${base_url}é\x7f\r\n`);
  await fixture.wait_for_prompt(key_prompt);
  fixture.write(`${key}x\b\r`);
  const result = await fixture.read_result();
  assert.equal(result.status, 0);
  assert.equal(result.terminal, `${url_prompt}\n${key_prompt}\n`);
  assert.ok(!result.stdout.includes(key));
  const { credential_ref } = JSON.parse(result.stdout);
  assert.match(credential_ref, /^[0-9a-f-]{36}$/);
  assert.deepEqual(JSON.parse(result.stdout), { credential_ref, purpose: "messages", base_url });
  assert.deepEqual(readdirSync(fixture.directory), [credential_ref]);
  const path = join(fixture.directory, credential_ref);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(JSON.parse(readFileSync(path, "utf8")).api_key, key);
});

const terminal_failures = [
  { name: "Ctrl-C at the URL prompt", at_key: false, send: (value: string) => `${value}\x03` },
  { name: "Ctrl-D after a partial key", at_key: true, send: (value: string) => `${value}\x04` },
  { name: "overlong URL", at_key: false, send: (value: string) => `${value}${"x".repeat(max_model_credential_bytes)}${value}\n` },
  { name: "overlong key", at_key: true, send: (value: string) => `${value}${"x".repeat(max_model_credential_bytes)}${value}\n` },
  { name: "invalid UTF-8", at_key: true, send: (value: string) => Buffer.concat([Buffer.from(value), Buffer.of(0xff, 0x0a)]) },
  { name: "invalid credential", at_key: true, send: (value: string) => `${value} with spaces\r` },
  { name: "stream EOF", at_key: true, interrupt: 'process.stdin.push(null)' },
  { name: "stream error", at_key: true, interrupt: 'process.stdin.destroy(new Error("synthetic read failure"))' },
  { name: "SIGTERM", at_key: true, interrupt: 'process.kill(process.pid, "SIGTERM")' },
] as const;

for (const scenario of terminal_failures) {
  test(`the Agent credential terminal restores its mode and writes nothing on ${scenario.name}`, pty_test_options, async t => {
    const value = randomUUID();
    const preload = "interrupt" in scenario
      ? `process.stdin.on("data", function interrupt(chunk) {
          if (!chunk.includes(0x7e)) return;
          process.stdin.off("data", interrupt);
          ${scenario.interrupt};
        });`
      : "";
    const fixture = start_credential_terminal_for_tests(t, { preload });
    await fixture.wait_for_prompt(url_prompt);
    if (scenario.at_key) {
      fixture.write(`${base_url}\r`);
      await fixture.wait_for_prompt(key_prompt);
    }
    fixture.write("send" in scenario ? scenario.send(value) : `${value}~`);
    const result = await fixture.read_result();
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    const prompts = scenario.at_key ? `${url_prompt}\n${key_prompt}` : url_prompt;
    assert.equal(result.terminal, `${prompts}\n${failure}\n`);
    assert.deepEqual(readdirSync(fixture.directory), []);
  });
}

test("the Agent credential terminal keeps a split invalid paste hidden until Enter", pty_test_options, async t => {
  const fixture = start_credential_terminal_for_tests(t);
  await fixture.wait_for_prompt(url_prompt);
  fixture.write(`${base_url}\r`);
  await fixture.wait_for_prompt(key_prompt);
  fixture.write("\x1b[200~");
  await fixture.assert_waiting();
  fixture.write(`${randomUUID()}\x1b[201~\r`);
  const result = await fixture.read_result();
  assert.deepEqual(result, { status: 1, terminal: `${url_prompt}\n${key_prompt}\n${failure}\n`, stdout: "" });
  assert.deepEqual(readdirSync(fixture.directory), []);
});

test("the Agent credential terminal stops before prompting when raw mode setup fails", pty_test_options, async t => {
  const fixture = start_credential_terminal_for_tests(t, {
    preload: `process.stdin.setRawMode = () => process.stdin.emit("error", new Error("synthetic setup failure"));`,
  });
  const result = await fixture.read_result();
  assert.deepEqual(result, { status: 1, terminal: `\n${failure}\n`, stdout: "" });
  assert.deepEqual(readdirSync(fixture.directory), []);
});

test("plain Agent credential registration rejects a terminal without the interactive flag", pty_test_options, async t => {
  const fixture = start_credential_terminal_for_tests(t, { interactive: false });
  const result = await fixture.read_result();
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.ok(result.terminal.includes(failure));
  assert.ok(!result.terminal.includes(url_prompt));
  assert.deepEqual(readdirSync(fixture.directory), []);
});

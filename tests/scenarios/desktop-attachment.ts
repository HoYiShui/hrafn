import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import type { TestContext } from "node:test";

export async function start_attachment_window_for_tests(t: TestContext, core: { port: number; token: string }, session: string, other: string) {
  const root = await mkdtemp(resolve("desktop/target/fulltext-"));
  t.diagnostic(root);
  const writes: { raw: string; id: string; url: string; response?: Response }[] = [];
  const proxy = createServer(async (req, res) => {
    const url = req.url!;
    const parts: Buffer[] = [];
    for await (const part of req) parts.push(part);
    const raw = Buffer.concat(parts).toString();
    const id = String(req.headers["idempotency-key"]);
    assert.equal(req.headers.authorization, `Bearer ${core.token}`);
    if (req.method === "POST") {
      assert.equal(url, `/v1/messages?scope=session:${session}`);
      assert.ok(Buffer.byteLength(raw) <= 32768);
      writes.push({ raw, id, url });
      if (writes.length === 1) return res.writeHead(503).end();
    } else assert.equal(raw, "");
    const response = await fetch(`http://127.0.0.1:${core.port}${url}`, {
      method: req.method!, redirect: "error",
      headers: { Authorization: req.headers.authorization, ...(raw && { "Content-Type": "application/json", "Idempotency-Key": id }) },
      ...(raw && { body: raw }),
    });
    if (raw) {
      writes.at(-1)!.response = response.clone();
      // Lose the retry response after Core committed. Desktop must recover by receipt.
      if (writes.length === 2) {
        assert.equal(response.status, 201);
        await response.arrayBuffer();
        return res.writeHead(503).end();
      }
    }
    res.writeHead(response.status, { "Content-Type": "application/json" }).end(Buffer.from(await response.arrayBuffer()));
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  const address = proxy.address();
  assert.ok(address && typeof address === "object");
  const child = spawn("desktop/target/debug/examples/window", ["--watch", "--gpu", resolve(root, "frames"), "--stdin"], {
    stdio: ["pipe", "pipe", "inherit"], timeout: 60000,
    env: { PATH: process.env.PATH, HOME: root, API_PORT: String(address.port), API_AUTH_TOKEN: core.token,
      HRAFN_DESKTOP_SESSIONS: `${session},${other}`, HRAFN_DESKTOP_BACKGROUND: "1", HRAFN_DESKTOP_STATE_DIR: resolve(root, "state") },
  });
  t.after(() => { child.kill(); proxy.closeAllConnections(); proxy.close(); });
  const output = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  async function run(...commands: string[]) {
    child.stdin.write([...commands, "inspect-chart", ""].join("\n"));
    for (;;) {
      const { value, done } = await output.next();
      assert.ok(!done, commands.join(" "));
      if (value.startsWith("CHART ")) return JSON.parse(value.slice(6));
    }
  }
  async function wait_until(test: (state: {draft: string; ready: boolean}) => boolean) {
    for (let i = 0; i < 50; i++) if (test(await run("wait,120"))) return;
    assert.fail(String(test));
  }
  async function send_file(message: { text: string; attachment: { name: string; body: string } }) {
    await wait_until(s => s.ready);
    const file = resolve(root, message.attachment.name);
    const read = ["button,attachment", `commit,${file}`, "button,attachment-read", "wait,450"];
    await run("nav,active,重答原会话", "key,cmd-l", `commit,${message.text}`);
    // A valid UTF-8 file below 32 KiB whose JSON escapes exceed the request budget.
    await writeFile(file, ('"'.repeat(1000) + "\n").repeat(17));
    await run(...read, "button,attachment-mode", "no-button,attachment-full-confirm", "shot,oversize",
      "key,cmd-l", "key,enter", "wait,200", "button,attachment-mode", "button,attachment-confirm",
      "button,attachment-undo", "button,attachment-remove");
    await writeFile(file, message.attachment.body);
    await run(...read, "shot,excerpt", "button,attachment-mode", "shot,full", "key,cmd-l", "key,enter", "wait,200",
      "button,attachment-full-confirm", "button,attachment-full-undo", "key,enter", "wait,200");
    await run("button,attachment-full-confirm", "shot,confirmed", "key,cmd-k", "commit,独立会话", "key,enter", "wait,400", "nav,active,独立会话", "no-button,attachment-remove", "nav,draft,", "shot,other");
    await run("key,cmd-k", "commit,重答原会话", "key,enter", "wait,400", "nav,active,重答原会话", "key,cmd-l");
    assert.equal(writes.length, 0);
    await writeFile(file, "changed after confirmation");
    await run("key,enter", "wait,700", "shot,failed");
    assert.equal(writes.length, 1);
    const first = writes[0]!;
    assert.deepEqual(JSON.parse(first.raw), message);
    await run(`button,${first.id}`);
    await wait_until(s => !s.draft && writes.length === 2);
    const retry = writes[1]!;
    assert.equal(retry.raw, first.raw);
    assert.equal(retry.id, first.id);
    t.diagnostic(`POST ${Buffer.byteLength(first.raw)} B, identical retry ${first.id}`);
    return retry.response!;
  }
  async function follow(text: string) {
    await run("shot,history", "key,cmd-l", `commit,${text}`, "key,enter");
    await wait_until(s => !s.draft && writes.length === 3);
    const next = writes[2]!;
    assert.equal(JSON.parse(next.raw).text, text);
    assert.ok(!next.raw.includes("attachment"));
    return { id: next.id, response: next.response! };
  }
  async function finish() {
    await run("wait,1700", "shot,citation");
    assert.equal(writes.length, 3);
    child.stdin.end();
    await once(child, "exit");
  }
  return { send_file, follow, finish };
}

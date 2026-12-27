import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, resolve } from "node:path";
import { createInterface } from "node:readline";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import type { create_core_fixture_for_tests } from "./core-fixture.js";

const frame = z.object({ index: z.number(), ready: z.boolean(), watch_open: z.boolean(), watch_controls: z.array(z.string()),
  watch_control_notice: z.tuple([z.string(), z.boolean()]).nullable(), history: z.boolean(),
  chart: z.object({ history_mark: z.unknown() }).nullable(), dialogue_target: z.string().nullable() });
const command = z.object({ kind: z.enum(["pause_watch", "resume_watch"]), args: z.object({
  kind: z.literal("observation"), watch_ref: z.uuid(), expected_revision: z.int(), reason: z.string(),
}) });

export async function start_watch_control_replay_for_tests(t: TestContext,
  core: Awaited<ReturnType<typeof create_core_fixture_for_tests>>, sessions: string[], directory: string) {
  const output = resolve(directory);
  await mkdir(dirname(output), { recursive: true });
  await mkdir(output);
  const target = `/v1/sessions/${sessions[0]}`;
  const requests: { path: string; request_id: string; body: z.infer<typeof command>; receipt: unknown }[] = [];
  let held_response: ReturnType<typeof Promise.withResolvers<void>> | undefined;
  let revoked = false;
  let server_error: unknown;
  const server = createServer(async (req, res) => {
    try {
      assert.equal(req.headers.authorization, `Bearer ${core.token}`);
      const path = req.url!;
      if (revoked && path.startsWith(target)) { res.writeHead(403).end(); return; }
      if (req.method === "POST") {
        assert.equal(path, target);
        let text = "";
        for await (const chunk of req) text += String(chunk);
        const body = command.parse(JSON.parse(text));
        const request_id = z.uuid().parse(req.headers["idempotency-key"]);
        const response = await core.api(path, { method: "POST", body, id: request_id });
        const receipt: unknown = await response.json();
        requests.push({ path, request_id, body, receipt });
        await held_response?.promise;
        res.writeHead(response.status, { "Content-Type": "application/json" }).end(JSON.stringify(receipt));
        return;
      }
      assert.equal(req.method, "GET");
      const response = await core.api(path);
      res.writeHead(response.status, { "Content-Type": "application/json" }).end(await response.text());
    } catch (error) {
      server_error = error;
      res.writeHead(500).end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const child = spawn(resolve("desktop/target/debug/examples/window"), ["--watch", "--gpu", resolve(output, "frames"), "--stdin"], {
    env: { API_AUTH_TOKEN: core.token, API_PORT: String(address.port), HRAFN_DESKTOP_SESSIONS: sessions.join(","),
      HRAFN_DESKTOP_BACKGROUND: "1", HRAFN_DESKTOP_STATE_DIR: resolve(output, "state"), HOME: dirname(core.db), PATH: process.env.PATH },
    stdio: ["pipe", "pipe", "inherit"],
  });
  console.log(`Native Watch replay PID ${child.pid}`);
  const exit = once(child, "exit");
  const rows = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const transitions: { commands: string[]; state: z.infer<typeof frame> }[] = [];
  t.after(async () => {
    held_response?.resolve();
    child.kill();
    server.close();
    server.closeAllConnections();
    await writeFile(resolve(output, "requests.json"), JSON.stringify(requests, null, 2));
    await writeFile(resolve(output, "transitions.json"), JSON.stringify(transitions, null, 2));
  });
  child.stdin.on("error", () => {});
  async function inspect(...commands: string[]) {
    child.stdin.write([...commands, "inspect-chart", ""].join("\n"));
    for (;;) {
      const { done, value } = await rows.next();
      assert.ifError(server_error);
      assert.ok(!done, `Window closed during ${commands.join(" ")}`);
      if (value.startsWith("CHART ")) {
        const state = frame.parse(JSON.parse(value.slice(6)));
        if (commands.length) transitions.push({ commands, state });
        return state;
      }
    }
  }
  async function until(accept: (state: z.infer<typeof frame>) => boolean, label: string) {
    const deadline = performance.now() + 12_000;
    for (;;) {
      const state = await inspect();
      if (accept(state)) return state;
      assert.ok(performance.now() < deadline, `${label}: ${JSON.stringify(state)}`);
      await delay(120);
    }
  }
  return { requests, inspect, until, hold_response() {
    const gate = Promise.withResolvers<void>();
    held_response = gate;
    return () => { held_response = undefined; gate.resolve(); };
  }, revoke() { revoked = true; }, async finish() { child.stdin.end(); assert.deepEqual(await exit, [0, null]); } };
}

import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { createInterface } from "node:readline";
import { mkdirSync, mkdtempSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";
import { create_core_fixture_for_tests, reserve_port_for_tests, start_agent_for_tests, wait_for_for_tests } from "./core-fixture.js";
import { start_model_for_tests } from "./watch-model-fixture.js";

const inspect = z.object({ active_scope: z.string().nullish(), ready: z.boolean(), dock_tab: z.string(),
  draft: z.string(), chart: z.object({ interval_ms: z.number(), instrument: z.string() }).nullish() });

test("native Dock shows a connected Session and retains the private conversation across workspace tabs", {
  skip: process.env.HRAFN_DESKTOP_DOCK_REPLAY !== "1", timeout: 150_000,
}, async t => {
  const app = await create_core_fixture_for_tests(t);
  const model = await start_model_for_tests(t);
  const tools = { TOOL_RUNTIME_PORT: String(await reserve_port_for_tests()), TOOL_RUNTIME_TOKEN: randomUUID() };
  const publicMarket = process.env.HRAFN_TEST_PUBLIC_MARKET === "1";
  await app.start({ ...tools, ...(publicMarket && { HRAFN_MARKET: "hyperliquid" }) });
  const created = await app.api("/v1/sessions", { method: "POST", id: randomUUID(), body: { name: "BTC 趋势与就业数据" } });
  assert.equal(created.status, 200);
  const { session_ref } = z.object({ session_ref: z.uuid() }).parse(await created.json());
  await start_agent_for_tests(t, { ...tools, ...model.env, HRAFN_DB_PATH: app.db }, 8000);
  using db = new DatabaseSync(app.db, { readOnly: true });
  const main = `/v1/sessions/${session_ref}/messages?limit=10`;
  const side = `/v1/sessions/${session_ref}/side-chat`;
  const submit = async (url: string, text: string, answer: string, step: number) => {
    const result = await app.api(url, { method: "POST", id: randomUUID(), body: { text } });
    assert.equal(result.status, 201);
    const { event_ref } = z.object({ event_ref: z.uuid() }).parse(await result.json());
    (await model.next(step)).send([{ type: "text", text: answer }], "end_turn");
    await wait_for_for_tests(() => db.prepare("SELECT semantic_status FROM inbox_events WHERE id=?").get(event_ref)?.semantic_status === "processed", 8000);
  };
  await submit(`/v1/messages?scope=session:${session_ref}`, "这条 BTC 趋势线能说明什么？",
    "### 先看成交与收盘\n\n单次触碰不能确认突破。要比较两项证据。\n\n- **价格**　观察 15 分钟收盘。\n- **时间**　核对数据公布时点。\n\n可查阅 [就业报告馆藏](https://fraser.stlouisfed.org/)。", 0);
  const original = await (await app.api(main)).json();
  await submit(side, "把收盘确认放在旁聊里解释。", "等这根 K 线走完，再判断收盘位置。", 1);
  const root = process.env.HRAFN_DOCK_OUTPUT ? resolve(process.env.HRAFN_DOCK_OUTPUT) : mkdtempSync(resolve("desktop/target/connected-"));
  mkdirSync(root, { recursive: true });
  t.diagnostic(root);
  const child = spawn("target/debug/examples/window", ["--watch", "--gpu", resolve(root, "frames"), "--stdin"], {
    cwd: resolve("desktop"), stdio: ["pipe", "pipe", "inherit"], timeout: 105_000,
    env: { ...process.env, API_PORT: String(app.port), API_AUTH_TOKEN: app.token, HRAFN_DESKTOP_BACKGROUND: "1",
      HRAFN_DESKTOP_SESSIONS: session_ref, HRAFN_DESKTOP_STATE_DIR: resolve(root, "state") },
  });
  const exit = once(child, "exit");
  t.after(() => { if (child.exitCode === null) child.kill(); });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  async function read(...commands: string[]) {
    child.stdin.write([...commands, "inspect-chart", ""].join("\n"));
    for (;;) {
      const line = await lines.next();
      assert(!line.done, `window exited at ${commands[0]}`);
      if (line.value.startsWith("CHART ")) return inspect.parse(JSON.parse(line.value.slice(6)));
    }
  }
  await read("resize,1480,840");
  for (let i = 0; i < 40; ++i) {
    const state = await read("wait,250");
    if (state.ready && state.active_scope === `session:${session_ref}`) break;
  }
  await read("key,cmd-l", "commit,保留这份主对话草稿");
  for (const [id, name] of Object.entries({ "dock-chart": "Chart", "dock-research": "Research", "dock-browser": "Browser",
    "toggle-watch": "Watch", "dock-plans": "Plans", "dock-review": "Review", "dock-accounts": "Accounts",
    "dock-outputs": "Outputs", "dock-agents": "Agents", "dock-side-chat": "SideChat" })) {
    const state = await read(`button,${id}`, "wait,1450", `shot,${name}`);
    assert.equal(state.active_scope, `session:${session_ref}`);
    assert.equal(state.dock_tab, name);
  }
  const returned = await read("button,dock-chart", "key,cmd-l", "shot,return");
  assert.equal(returned.draft, "保留这份主对话草稿");
  if (publicMarket) {
    assert.equal(returned.chart?.interval_ms, 3600000);
    assert.match(returned.chart.instrument, /BTC|Bitcoin/);
  }
  const browser = await read("button,markdown-web-link", "wait,3200", "move,300,340", "shot,linked");
  assert.equal(browser.dock_tab, "Browser");
  assert.equal(browser.draft, returned.draft);
  child.stdin.end();
  assert.equal((await exit)[0], 0);
  assert.deepEqual(await (await app.api(main)).json(), original);
  const sideText = JSON.stringify(await (await app.api(side)).json());
  assert.match(sideText, /等这根 K 线走完/);
  assert.equal(db.prepare("SELECT count(*) n FROM orders").get()?.n, 0);
});

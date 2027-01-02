import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { read_schema_sql } from "../../src/store/schema-catalog.js";
import { create_core_fixture_for_tests, wait_for_for_tests } from "./core-fixture.js";
import { chat_id, create_telegram_fixture_for_tests, telegram_message_for_tests, user_id } from "./telegram-fixture.js";

type CoreFixture = Awaited<ReturnType<typeof create_core_fixture_for_tests>>;
const original = "甲会话的原问题";
const pending = "甲会话已提交的待处理消息";
const draft_a = "甲会话未发送草稿";
const draft_b = "乙会话未发送草稿";
const target_state = z.object({ active_conversation: z.uuid().nullable(), index: z.number(), personal: z.number().nullable(),
  ready: z.boolean(), messages: z.number(), pending_results: z.number(), reference: z.object({
    reference_controls: z.array(z.string()), reference_targets: z.array(z.string()),
  }) });
type WindowState = z.infer<typeof target_state>;

async function launch_native_window_for_tests(app: CoreFixture, state: string, frames: string) {
  const desktop = resolve(import.meta.dirname, "../../desktop");
  const child = spawn(join(desktop, "target/debug/examples/window"), ["--watch", "--gpu", frames, "--stdin"], {
    cwd: desktop, stdio: ["pipe", "pipe", "inherit"], timeout: 70_000,
    env: { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, HOME: state, API_PORT: String(app.port), API_AUTH_TOKEN: app.token,
      HRAFN_DESKTOP_BACKGROUND: "1", HRAFN_DESKTOP_STATE_DIR: state },
  });
  const exit = once(child, "exit");
  // Mark a spawn failure handled until inspect/close can report it to the test.
  void exit.catch(() => {});
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const inspect = async (...commands: string[]): Promise<WindowState> => {
    child.stdin.write([...commands, "inspect-chart", ""].join("\n"));
    for (;;) {
      const { done, value } = await lines.next();
      assert(!done, "native window closed before reporting state");
      if (value.startsWith("CHART ")) return target_state.parse(JSON.parse(value.slice(6)));
      if (value.endsWith(": ok")) console.log(value);
    }
  };
  async function until(predicate: (s: WindowState) => boolean, label: string) {
    const deadline = Date.now() + 18_000;
    let state: WindowState;
    do {
      state = await inspect();
      if (predicate(state)) return state;
      await delay(120);
    } while (Date.now() < deadline);
    assert.fail(`${label}: ${JSON.stringify(state)}`);
  }
  return { inspect, until, async close() {
    if (child.exitCode === null && child.signalCode === null) child.stdin.end();
    assert.deepEqual(await exit, [0, null]);
  } };
}

async function start_archive_fixture_for_tests(t: TestContext) {
  const telegram = await create_telegram_fixture_for_tests(t);
  const app = await create_core_fixture_for_tests(t);
  const env = { ...telegram.env_for_database(app.db), HRAFN_PERSONAL_TELEGRAM: `781:${chat_id}:${user_id}` };
  const a = randomUUID();
  {
    using old = new DatabaseSync(app.db);
    old.exec(read_schema_sql().replace(/-- Personal conversation migration[\s\S]+?(?=PRAGMA user_version = 1;)/, ""));
    old.prepare("INSERT INTO conversation_scopes (id,kind,created_at) VALUES (?,'general',1)").run(a);
  }
  const core = await app.start(env);
  const db = new DatabaseSync(app.db, { readOnly: true });
  t.after(() => db.close());
  return { app, telegram, core, db, env, a };
}

const navigation = z.object({ personal: z.object({ session_ref: z.uuid() }), personal_archives: z.array(z.object({ session_ref: z.uuid() })) });
const history = z.object({ session_ref: z.uuid(), messages: z.array(z.object({ text: z.string(), event_ref: z.uuid(),
  request_id: z.string(), reply_to: z.object({ event_ref: z.uuid(), part: z.string() }).optional(),
  result: z.object({ state: z.string() }),
})) });

// Configure a separate frames directory to drive native GPUI/Metal against these same live local endpoints.
test("Personal archives and restores the same conversation across Core, Telegram and Desktop restarts", { timeout: 100_000 }, async t => {
  const { app, telegram, core, db, env, a } = await start_archive_fixture_for_tests(t);
  const nav = async () => navigation.parse(await (await app.api("/v1/sessions?navigation=1")).json());
  const page = async (ref?: string) => history.parse(await (await app.api(`/v1/personal/messages?limit=50${ref ? `&conversation=${ref}` : ""}`)).json());
  const send = (ref: string, text: string, id: string = randomUUID()) =>
    app.api(`/v1/messages?scope=personal:${ref}`, { method: "POST", body: { text }, id });
  const restore = (active: string, target: string) =>
    app.api("/v1/personal/main", { method: "POST", body: { archive: active, restore: target } });
  const ingress = db.prepare("SELECT id,scope_id,source_event_id FROM inbox_events WHERE payload_json->>'text'=?");
  const active = db.prepare("SELECT scope_id FROM personal_main_conversation WHERE singleton=1");
  const receive = async (id: number, text: string) => {
    telegram.updates.push(telegram_message_for_tests(id, text));
    await wait_for_for_tests(() => telegram.calls.some(call => call.method === "getUpdates" && call.args.offset === id + 1), 12_000);
  };
  const frames = process.env.HRAFN_ARCHIVE_SWITCH_FRAMES;
  const state = frames && await mkdtemp(join(realpathSync(tmpdir()), "hrafn-archive-window-"));
  let window: Awaited<ReturnType<typeof launch_native_window_for_tests>> | undefined;
  if (state) t.after(() => rm(state, { recursive: true, force: true }));
  t.after(async () => { if (window) await window.close(); });
  const reopen = async (phase: string) => {
    if (!frames || !state) return;
    const output = resolve(frames, phase);
    await mkdir(resolve(frames), { recursive: true });
    return launch_native_window_for_tests(app, state, output);
  };
  const expect_window = (ref: string) => window!.until(s => s.ready && s.active_conversation === ref, `active and ready ${ref}`);

  assert.equal((await nav()).personal.session_ref, a, "old database keeps its General UUID");
  assert.deepEqual((await nav()).personal_archives, []);
  await receive(101, original);
  window = await reopen("01-live-switch");
  if (window) {
    await window.until(s => s.personal !== null, "Personal discovery");
    await window.inspect("button,personal-session");
    await expect_window(a);
    await window.inspect("nav,title,主会话", "key,cmd-l", `commit,${pending}`, "key,enter");
    await window.until(s => s.pending_results === 2, "two visible pending inputs in A");
    await window.inspect("key,cmd-l", `commit,${draft_a}`, `nav,draft,${draft_a}`, "shot,drafting-a");
  } else {
    assert.equal((await send(a, pending)).status, 201);
  }
  const old = z.object({ id: z.uuid(), source_event_id: z.string(), scope_id: z.uuid() }).parse(ingress.get(pending));
  assert.equal(old.scope_id, a);
  await receive(102, "/new");
  const b = (await nav()).personal.session_ref;
  assert.notEqual(a, b);
  assert.deepEqual((await nav()).personal_archives.map(item => item.session_ref), [a]);
  assert.deepEqual((await page()).messages, []);
  assert.equal((await send(a, "过期界面的发送")).status, 409);
  assert.equal((await restore(a, b)).status, 409);
  assert.equal((await send(a, pending, old.source_event_id)).status, 201);
  assert.equal((await send(b, pending, old.source_event_id)).status, 409);
  if (window) {
    await expect_window(b);
    await window.inspect("nav,draft,", "shot,empty-new-main", "key,cmd-l", `commit,${draft_b}`, `nav,draft,${draft_b}`);
  }

  const parent = z.object({ id: z.uuid() }).parse(ingress.get(original));
  const follow = telegram_message_for_tests(103, "引用归档会话里的原问题");
  const reply = { ...follow, message: { ...follow.message, reply_to_message: telegram_message_for_tests(101, original).message } };
  telegram.updates.push(reply);
  await wait_for_for_tests(() => !!ingress.get(follow.message.text), 12_000);
  const old_page = await page(a);
  assert.deepEqual(old_page.messages.map(row => row.text), [original, pending, follow.message.text]);
  assert.deepEqual(old_page.messages[2]?.reply_to, { event_ref: parent.id, part: "question" });
  assert.equal(old_page.messages[1]?.result.state, "pending");
  assert.equal((await page(b)).messages.length, 0);
  if (window) {
    await window.close();
    window = undefined;
  }
  assert.ok(core.child.kill("SIGTERM"));
  assert.equal((await core.finished).status, 0);
  const before_restart = telegram.calls.length;
  await app.start(env);
  await wait_for_for_tests(() => telegram.calls.slice(before_restart).some(call => call.method === "getUpdates" && call.args.offset === 104), 12_000);
  assert.equal((await nav()).personal.session_ref, b);
  assert.deepEqual(await page(a), old_page);
  assert.equal((await app.api(`/v1/receipts/${old.source_event_id}?scope=general`)).status, 200);
  assert.equal((await app.api(`/v1/receipts/${old.source_event_id}?scope=personal:${b}`)).status, 404);
  window = await reopen("02-restart-and-restore");
  if (window) {
    const main = await expect_window(b);
    const archived = main.index + 1;
    await window.inspect(`nav,draft,${draft_b}`, `nav,status,${main.index},false,false,0`, "button,session-archive-list",
      "nav,rows,归档会话 1", `nav,status,${archived},false,false,1`, "shot,archive-unread-after-restart",
      `button,session-open-${archived}`);
    await expect_window(a);
    await window.inspect("nav,title,归档会话 1", `nav,draft,${draft_a}`, `nav,status,${archived},false,false,0`, "shot,original-draft-pending");
    const control = `dialogue-reference-${old_page.messages[2]!.event_ref}`;
    await window.until(s => s.reference.reference_controls.includes(control), "original reference is painted");
    await window.inspect(`button,${control}`);
    await window.until(s => s.reference.reference_targets.includes(`reference-target-question-${parent.id}`), "revealed original question");
    await window.inspect("shot,original-reference", "button,personal-change-main");
    await wait_for_for_tests(() => active.get()?.scope_id === a, 12_000);
  } else {
    assert.equal((await restore(b, a)).status, 200);
  }
  await receive(104, "桌面恢复后 Telegram 发到甲");
  assert.equal(ingress.get("桌面恢复后 Telegram 发到甲")?.scope_id, a);
  await receive(105, `/switch ${b}`);
  if (window) {
    await expect_window(b);
    await window.inspect("nav,title,主会话", `nav,draft,${draft_b}`, "shot,telegram-restored-b");
  }
  await receive(106, "Telegram 切回后发到乙");
  assert.deepEqual((await page()).messages.map(row => row.text), ["Telegram 切回后发到乙"]);
  assert.equal(ingress.get(draft_a), undefined);
  assert.equal(ingress.get(draft_b), undefined);
  assert.equal(db.prepare("SELECT count(*) n FROM conversation_scopes WHERE kind='general'").get()?.n, 2);
  await wait_for_for_tests(() => telegram.messages.size === 2, 12_000);
  assert.ok([...telegram.messages.values()].every(message => String(message.text).startsWith("当前主会话：")
    && String(message.chat_id) === String(chat_id)));
});

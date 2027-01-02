import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { z } from "zod";
import { telegram_config_path, type TelegramChange } from "../../src/contracts/telegram-config.js";
import { create_core_fixture_for_tests, reserve_port_for_tests, run_entry_for_tests, wait_for_for_tests } from "./core-fixture.js";
import { chat_id, create_telegram_fixture_for_tests, telegram_callback_for_tests, telegram_message_for_tests,
  topic_id, user_id } from "./telegram-fixture.js";
import { start_model_for_tests } from "./watch-model-fixture.js";

const topic = (id: number, text: string, thread = topic_id) => telegram_message_for_tests(id, text, { thread });
function reply_for_tests(update: ReturnType<typeof topic>, parent: object) {
  return { ...update, message: { ...update.message, reply_to_message: parent } };
}

test("managed Telegram delivers the first Topic input once to Agent and accepts natural replies", { timeout: 30_000 }, async t => {
  const app = await create_core_fixture_for_tests(t);
  const tg = await create_telegram_fixture_for_tests(t);
  tg.hooks.set("getMe", (_, response) => {
    response.end(JSON.stringify({ ok: true, result: { id: 781, is_bot: true } }));
    return true;
  });
  const tools = { TOOL_RUNTIME_PORT: String(await reserve_port_for_tests()), TOOL_RUNTIME_TOKEN: randomUUID() };
  const env = { ...tools, ...tg.env_for_database(app.db), CONFIG_AUTH_TOKEN: randomUUID(),
    HRAFN_PERSONAL_TELEGRAM: `781:${chat_id}:${user_id}` };
  const core = await app.start(env);
  using db = new DatabaseSync(app.db, { timeout: 2000 });
  async function change(operation: TelegramChange) {
    async function post(path: string, body: object) {
      const response = await fetch(`http://127.0.0.1:${app.port}${telegram_config_path}${path}`, {
        method: "POST", headers: { authorization: `Bearer ${env.CONFIG_AUTH_TOKEN}`, "content-type": "application/json",
          "idempotency-key": randomUUID() }, body: JSON.stringify(body), signal: AbortSignal.timeout(5000),
      });
      assert.equal(response.status, 200);
      return response.json();
    }
    const { expected_version, preview_id } = z.object({ expected_version: z.int(), preview_id: z.string() })
      .parse(await post("/preview", operation));
    await post("", { operation, expected_version, preview_id });
    await wait_for_for_tests(() => !!db.prepare("SELECT 1 FROM telegram_config_changes WHERE version=? AND apply_state='applied'")
      .get(expected_version + 1));
    // The permission transaction commits before Core starts the new poller.
    if (operation.action === "allow") {
      const start = tg.calls.length;
      await wait_for_for_tests(() => tg.calls.slice(start).some(call => call.method === "getUpdates"));
    }
  }
  await change({ action: "import" });
  const model = "synthetic-first-text";
  const inputs: string[] = [];
  const server = createServer(async (req, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString();
    assert.ok(!body.includes("untrusted-parent"));
    const context = JSON.parse(JSON.parse(body).messages[0].content);
    const active = z.array(z.object({ active: z.boolean(), text: z.string().optional() })).parse(context.inputs).filter(i => i.active);
    inputs.push(z.string().parse(active[0]?.text));
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ model, role: "assistant", type: "message", id: randomUUID(), stop_reason: "end_turn",
      usage: { input_tokens: 40, output_tokens: 12 }, content: [{ type: "text", text: `收到第 ${inputs.length} 句。` }] }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const agent = run_entry_for_tests("src/bootstrap/main.ts", ["--roles=agent"], { ...tools, HRAFN_DB_PATH: app.db,
    TEST_MODEL: model, TEST_MODEL_KEY: randomUUID(), TEST_MODEL_URL: `http://127.0.0.1:${address.port}` });
  t.after(async () => {
    agent.child.kill("SIGTERM");
    server.close();
    server.closeAllConnections();
    await agent.finished;
  });
  await wait_for_for_tests(() => agent.stdout.includes("agent_ready"), 8000);
  const first = topic(101, "  看一下这个想法 🧭\n先别操作。  ");
  const root = { message_id: topic_id, date: 1, chat: first.message.chat, forum_topic_created: { name: "波动观察" } };
  const update = reply_for_tests(first, root);
  const receipt = Promise.withResolvers<void>();
  tg.hooks.set("sendMessage", async () => { await receipt.promise; return false; });
  tg.updates.push(update, update);
  try {
    await wait_for_for_tests(() => tg.calls.some(call => call.method === "sendMessage" && call.args.text === "收到第 1 句。"));
    const session = z.uuid().parse(db.prepare("SELECT id FROM trading_sessions").get()?.id);
    const pending = await app.api(`/v1/sessions/${session}/messages?limit=1`);
    assert.equal(pending.status, 200);
    const page = z.object({ messages: z.array(z.object({ text: z.string(), result: z.unknown() })) }).parse(await pending.json());
    assert.deepEqual(page.messages, [{ text: first.message.text, result: { state: "unavailable" } }]);
  } finally {
    receipt.resolve();
    tg.hooks.delete("sendMessage");
  }
  await wait_for_for_tests(() => tg.messages.size >= 1);
  const [remote, sent] = [...tg.messages][0]!;
  assert.equal(sent.text, "收到第 1 句。");
  assert.equal(sent.message_thread_id, topic_id);
  const next = topic(102, "再解释一下");
  const parent = { ...first.message, message_id: remote, from: { id: 781, is_bot: true }, text: "untrusted-parent" };
  tg.updates.push(reply_for_tests(next, parent));
  await wait_for_for_tests(() => tg.messages.size >= 2);
  const self = topic(103, "沿用我开头的条件");
  tg.updates.push(reply_for_tests(self, first.message));
  await wait_for_for_tests(() => tg.messages.size >= 3);
  const other = topic(104, "另一个话题", topic_id + 1);
  tg.updates.push(other);
  await wait_for_for_tests(() => tg.messages.size >= 4);
  assert.deepEqual(inputs, [first.message.text, next.message.text, self.message.text, other.message.text]);
  const sends = tg.calls.filter(call => call.method === "sendMessage");
  assert.deepEqual([...tg.messages.values()].map(m => m.message_thread_id), [topic_id, topic_id, topic_id, topic_id + 1]);
  assert.deepEqual(sends.map(call => call.args.reply_parameters), [undefined,
    { message_id: next.message.message_id, allow_sending_without_reply: true },
    { message_id: self.message.message_id, allow_sending_without_reply: true }, undefined]);
  t.diagnostic(JSON.stringify({ source: "telegram:781", inputs: [first, next, self, other].map(({ update_id, message }) =>
    ({ update_id, message_id: message.message_id })), parent_message_ids: [topic_id, remote, first.message.message_id, null], sends }));
  const rows = db.prepare(`SELECT e.seq,e.scope_id,e.payload_json->>'$.text' text,e.principal_json->>'$.id' principal,
    s.id,t.name FROM inbox_events e JOIN conversation_scopes c ON c.id=e.scope_id JOIN trading_sessions s ON s.id=c.session_id
    JOIN trading_systems t ON t.id=s.system_id WHERE e.source='telegram:781' ORDER BY e.source_event_id`).all();
  assert.deepEqual(rows.map(r => r.seq), [1, 2, 3, 1]);
  assert.equal(rows[0]?.principal, String(user_id));
  assert.equal(rows[0]?.name, root.forum_topic_created.name);
  assert.deepEqual(rows.map(r => r.text), inputs);
  assert.equal(rows[0]?.scope_id, rows[2]?.scope_id);
  assert.notEqual(rows[0]?.scope_id, rows[3]?.scope_id);
  const history = `/v1/sessions/${rows[0]?.id}/messages?limit=3`;
  const other_history = `/v1/sessions/${rows[3]?.id}/messages?limit=3`;
  await wait_for_for_tests(() => db.prepare(`SELECT count(*) n FROM outbox_messages
    WHERE dedupe_key LIKE 'telegram:reply:%' AND status='sent'`).get()?.n === 4);
  const delivered = z.object({ messages: z.array(z.object({ origin: z.literal("telegram"), text: z.string(),
    result: z.object({ state: z.literal("reply"), text: z.string(), delivery: z.object({ status: z.literal("sent") }) }) })) })
    .parse(await (await app.api(history)).json());
  assert.deepEqual(delivered.messages.map(m => [m.text, m.result.text]), inputs.slice(0, 3).map((text, i) => [text, `收到第 ${i + 1} 句。`]));
  const reply = db.prepare(`SELECT e.run_id, t.model_call_id FROM inbox_events e
    JOIN tool_calls t ON t.id=e.processing_json->>'$.tool_call_ref' WHERE e.source='telegram:781' AND e.source_event_id='103'`).get();
  assert.ok(reply);
  db.prepare("UPDATE agent_runs SET error_json=? WHERE id=?")
    .run(JSON.stringify({ kind: "access_denied", model_call_ref: reply.model_call_id }), reply.run_id ?? null);
  const revoked = z.object({ messages: z.array(z.object({ text: z.string(), result: z.unknown() })) })
    .parse(await (await app.api(history)).json());
  assert.deepEqual(revoked.messages.at(-1), { text: self.message.text, result: { state: "unavailable" } });
  await change({ action: "allow", users: ["43"], chats: [String(chat_id)] });
  assert.equal((await app.api(history)).status, 404);
  for (const query of ["", "?navigation=1"]) {
    const result = z.object({ schema_version: z.literal(1), sessions: z.array(z.unknown()),
      personal: z.object({ name: z.literal("个人助手"), session_ref: z.uuid() }).optional() })
      .parse(await (await app.api(`/v1/sessions${query}`)).json());
    assert.deepEqual(result.sessions, []);
    assert.equal(!!result.personal, !!query);
  }
  await change({ action: "allow", users: [String(user_id)], chats: [String(chat_id)] });
  assert.equal((await app.api(other_history)).status, 200);
  await change({ action: "unroute", session_ref: z.uuid().parse(rows[0]?.id) });
  await change({ action: "route", session_ref: z.uuid().parse(rows[3]?.id), chat_id: String(chat_id), topic_id: String(topic_id) });
  assert.equal((await app.api(other_history)).status, 404);
  core.child.kill("SIGTERM");
  await core.finished;
  tg.calls.length = 0;
  await app.start(env);
  await wait_for_for_tests(() => tg.calls.some(c => c.method === "getUpdates" && c.args.offset === 105));
  tg.updates.push(reply_for_tests(topic(105, "旧回答"), parent), reply_for_tests(topic(106, "旧输入"), first.message));
  await wait_for_for_tests(() => tg.calls.some(c => c.args.offset === 107));
  await change({ action: "allow", users: ["43"], chats: [String(chat_id)] });
  tg.updates.push(topic(107, "已撤权", topic_id + 2));
  await wait_for_for_tests(() => tg.calls.some(c => c.args.offset === 108));
  assert.equal(db.prepare("SELECT count(*) n FROM trading_sessions").get()?.n, 2);
  assert.equal(db.prepare("SELECT count(*) n FROM inbox_events WHERE source='telegram:781'").get()?.n, 4);
  assert.equal(tg.messages.size, 4);
});

test("Telegram final sends require both a verified ordinary reference and a current native message ID", { timeout: 30_000 }, async t => {
  const app = await create_core_fixture_for_tests(t);
  const tg = await create_telegram_fixture_for_tests(t);
  const model = await start_model_for_tests(t);
  const tools = { TOOL_RUNTIME_PORT: String(await reserve_port_for_tests()), TOOL_RUNTIME_TOKEN: randomUUID() };
  await app.start({ ...tg.env_for_database(app.db), ...tools });
  app.launch({ ...tools, ...model.env }, undefined, "agent");
  using db = new DatabaseSync(app.db, { readOnly: true, timeout: 2000 });
  const inbound = db.prepare(`SELECT e.id event_ref, e.payload_json->'dialogue_parent' dialogue_parent,
      e.payload_json->>'message_id' native_id, m.result_remote_message_id remote FROM inbox_events e
    LEFT JOIN outbox_messages m ON m.scope_id=e.scope_id AND m.dedupe_key='telegram:reply:'||e.id
    WHERE e.source='telegram:781' AND e.source_event_id=?`);
  let model_index = 0;
  async function finish_turn_for_tests(update: { update_id: number; message: unknown }, text: string, thread?: number) {
    tg.updates.push(update);
    (await model.next(model_index++)).send([{ type: "text", text }], "end_turn");
    const key = String(update.update_id);
    await wait_for_for_tests(() => typeof inbound.get(key)?.remote === "string");
    const row = inbound.get(key)!;
    const sends = tg.calls.filter(call => call.method === "sendMessage" && call.args.text === text);
    assert.deepEqual(sends, [{ method: "sendMessage", args: { chat_id: String(chat_id), text,
      ...(thread === undefined ? {} : { message_thread_id: thread }) } }]);
    t.diagnostic(JSON.stringify({ source: "telegram:781", update_id: update.update_id, inbound: row, sends }));
    return row;
  }
  for (const thread of [undefined, topic_id]) {
    const route = thread === undefined ? {} : { thread };
    const base = thread === undefined ? 401 : 405;
    const original = telegram_message_for_tests(base, "ordinary parent", route);
    const parent_turn = await finish_turn_for_tests(original, `ordinary answer ${base}`, thread);
    assert.equal(parent_turn.dialogue_parent, null);
    const parent = { ...original.message, message_id: Number(parent_turn.remote), from: { id: 781, is_bot: true } };
    const missing_id = reply_for_tests(telegram_message_for_tests(base + 1, "quoted without native ID", route), parent);
    const quoted = await finish_turn_for_tests({ ...missing_id, message: { ...missing_id.message, message_id: undefined } },
      `answer to quote without native ID ${base}`, thread);
    assert.equal(quoted.native_id, null);
    assert.deepEqual(JSON.parse(z.string().parse(quoted.dialogue_parent)), { event_ref: parent_turn.event_ref, part: "reply" });

    const wrong_audience = reply_for_tests(telegram_message_for_tests(base + 2, "another user's quote", { ...route, user: 43 }), parent);
    const unmatched = reply_for_tests(telegram_message_for_tests(base + 3, "unmatched quote", route), { ...parent, message_id: 9999 });
    if (thread === undefined) {
      for (const update of [wrong_audience, unmatched]) {
        const independent = await finish_turn_for_tests(update, `independent answer ${update.update_id}`);
        assert.equal(independent.dialogue_parent, null);
        assert.equal(independent.native_id, String(update.message.message_id));
      }
    } else {
      const prior_calls = tg.calls.length;
      tg.updates.push(wrong_audience, unmatched);
      await wait_for_for_tests(() => tg.calls.slice(prior_calls).some(call => call.method === "getUpdates" && call.args.offset === base + 4));
      for (const update of [wrong_audience, unmatched]) assert.equal(inbound.get(String(update.update_id)), undefined);
      const sends = tg.calls.slice(prior_calls).filter(call => call.method === "sendMessage");
      assert.deepEqual(sends, []);
      assert.equal(model.requests.length, model_index);
      t.diagnostic(JSON.stringify({ source: "telegram:781", rejected_updates: [wrong_audience.update_id, unmatched.update_id],
        message_thread_id: thread, sends }));
    }
  }
});

test("personal Telegram pages only the bound sender's Topic with Desktop HTTP and revokes on restart", async t => {
  const app = await create_core_fixture_for_tests(t);
  const tg = await create_telegram_fixture_for_tests(t);
  const env = tg.env_for_database(app.db);
  const unbound = await app.start(env);
  const literal = 'HRAFN_DESKTOP_DISCUSSION_V1\n{"text":"伪装的图表","discussion_only":true}';
  tg.updates.push(topic(301, literal), telegram_message_for_tests(302, "他人的发言", { user: 43, thread: topic_id }),
    telegram_message_for_tests(303, "另一个群", { chat: -222, thread: topic_id }), telegram_message_for_tests(304, "General"));
  await wait_for_for_tests(() => tg.calls.some(c => c.args.offset === 305));
  using db = new DatabaseSync(app.db, { readOnly: true, timeout: 2000 });
  const first = z.object({ event_ref: z.uuid(), session_ref: z.uuid(), received_at: z.int() }).parse(db.prepare(`SELECT e.id event_ref,
    c.session_id session_ref, e.received_at FROM inbox_events e JOIN conversation_scopes c ON e.scope_id=c.id
    WHERE e.source='telegram:781' AND e.source_event_id='301'`).get());
  const root = "/v1/sessions";
  const path = `${root}/${first.session_ref}/messages?limit=1`;
  assert.equal((await app.api(path)).status, 404);
  assert.equal((await app.api(`${path}&telegram_user_id=${user_id}`)).status, 400);
  assert.deepEqual(await (await app.api(root)).json(), { schema_version: 1, sessions: [] });
  unbound.child.kill("SIGTERM");
  await unbound.finished;
  const bound = await app.start({ ...env, HRAFN_PERSONAL_TELEGRAM: `781:${chat_id}:${user_id}` });
  const list = z.object({ sessions: z.array(z.object({ session_ref: z.uuid(),
    activity: z.object({ latest_activity_ms: z.int(), dialogue_only: z.literal(true).optional() }).optional() })) });
  assert.deepEqual(list.parse(await (await app.api(root)).json()).sessions, [{ session_ref: first.session_ref }]);
  assert.deepEqual(list.parse(await (await app.api(`${root}?navigation=1`)).json()).sessions,
    [{ session_ref: first.session_ref, activity: { latest_activity_ms: first.received_at, dialogue_only: true } }]);
  assert.equal((await app.api(`${root}/${first.session_ref}?limit=100&desktop=1`)).status, 404);
  const send = await app.api(`/v1/messages?scope=session:${first.session_ref}`, {
    method: "POST", id: "desktop-next", body: { text: "继续看 BTC" },
  });
  assert.equal(send.status, 201);
  const http = z.object({ seq: z.int(), event_ref: z.uuid() }).parse(await send.json());
  const page = z.object({ next_before: z.int().nullable(), messages: z.array(z.object({ event_ref: z.uuid(),
    request_id: z.string(), text: z.string(), origin: z.string().optional(), discussion: z.null(), discussion_only: z.never().optional() })) });
  const raw = await (await app.api(path)).json();
  const epoch = z.object({ binding_epoch: z.uuid() }).parse(raw).binding_epoch;
  const latest = page.parse(raw);
  assert.deepEqual(latest, { next_before: http.seq, messages: [{ event_ref: http.event_ref, request_id: "desktop-next",
    text: "继续看 BTC", discussion: null }] });
  const previous = `${path}&before=${latest.next_before}`;
  const earlier = await (await app.api(previous)).json();
  assert.equal(z.object({ binding_epoch: z.uuid() }).parse(earlier).binding_epoch, epoch);
  assert.deepEqual(page.parse(earlier), { next_before: null, messages: [{
    event_ref: first.event_ref, request_id: `tg-${first.event_ref}`, origin: "telegram", text: literal, discussion: null,
  }] });
  bound.child.kill("SIGTERM");
  await bound.finished;
  await app.start({ ...env, HRAFN_PERSONAL_TELEGRAM: `782:${chat_id}:${user_id}` });
  const revoked = await (await app.api(path)).json();
  z.object({ binding_epoch: z.never().optional() }).parse(revoked);
  assert.deepEqual(page.parse(revoked), { ...latest, next_before: null });
  assert.deepEqual(page.parse(await (await app.api(previous)).json()), { next_before: null, messages: [] });
});

test("startup Telegram creates only on eligible Topic text and treats former commands as text", async t => {
  const app = await create_core_fixture_for_tests(t);
  const tg = await create_telegram_fixture_for_tests(t);
  tg.hooks.set("answerCallbackQuery", (_, response) => {
    response.end(JSON.stringify({ ok: true, result: true }));
    return true;
  });
  await app.start(tg.env_for_database(app.db));
  using db = new DatabaseSync(app.db, { readOnly: true, timeout: 2000 });
  const invalid = topic(41, "cross chat");
  const unknown = topic(42, "unknown parent");
  const external = topic(43, "external");
  const external_reply = { ...external, message: { ...external.message, external_reply: { message_id: 38 } } };
  tg.updates.push(telegram_callback_for_tests(40, user_id),
    reply_for_tests(invalid, { ...invalid.message, chat: { id: -222 }, message_id: topic_id }),
    reply_for_tests(unknown, { ...topic(38, "missing").message, from: { id: 781, is_bot: true } }), external_reply,
    telegram_message_for_tests(44, "unlisted", { user: 900, thread: topic_id }),
    telegram_message_for_tests(45, "other group", { chat: -900, thread: topic_id }),
    telegram_message_for_tests(46, "/health"), telegram_message_for_tests(47, "/hrafn_receipt", { thread: 1 }));
  await wait_for_for_tests(() => tg.calls.some(c => c.args.offset === 48));
  assert.equal(db.prepare("SELECT count(*) n FROM trading_sessions").get()?.n, 0);
  const commands = ["/session old", "/choose approve 1", "/binding", "/bind demo-open", "/unbind demo-open", "/system {}",
    "/watch {}", "/watches", "/discuss hello", "/recap", `/withdraw ${randomUUID()}`, `/finish ${randomUUID()}`, "/hrafn_receipt", "/health"];
  tg.updates.push(...commands.map((text, index) => topic(50 + index, text)));
  await wait_for_for_tests(() => tg.calls.some(c => c.args.offset === 50 + commands.length));
  assert.equal(db.prepare("SELECT count(*) n FROM trading_sessions").get()?.n, 1);
  const events = db.prepare(`SELECT payload_json->>'$.text' text FROM inbox_events WHERE source='telegram:781'
    AND kind='user_message' AND semantic_status='pending' ORDER BY CAST(source_event_id AS INTEGER)`).all();
  assert.deepEqual(events.map(row => row.text), ["/health", "/hrafn_receipt", ...commands]);
  assert.equal(db.prepare("SELECT count(*) n FROM outbox_messages WHERE dedupe_key LIKE 'telegram:reply:%'").get()?.n, 0);
  const thread = topic_id + 8;
  const quoted = reply_for_tests(topic(70, "刚才那条你收到了吗", thread), topic(39, "这条未曾入库", thread).message);
  tg.updates.push(quoted, quoted);
  await wait_for_for_tests(() => tg.calls.some(c => c.args.offset === 71));
  assert.equal(db.prepare("SELECT count(*) n FROM trading_sessions").get()?.n, 2);
  const row = db.prepare("SELECT seq,payload_json FROM inbox_events WHERE source_event_id='70'").get();
  assert.equal(row?.seq, 1);
  assert.equal(JSON.parse(String(row?.payload_json)).text, quoted.message.text);
  assert.doesNotMatch(String(row?.payload_json), /这条未曾入库/);
  assert.equal(tg.calls.filter(c => c.method === "sendChatAction" && c.args.message_thread_id === thread).length, 1);
});

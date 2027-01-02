import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import { z } from "zod";
import { is_paired_history_current } from "../../src/context/paired-dialogue.js";
import { personal_context_current } from "../../src/context/personal.js";
import { create_core_fixture_for_tests, reserve_port_for_tests, run_entry_for_tests, start_agent_for_tests, wait_for_for_tests } from "./core-fixture.js";
import { chat_id, create_telegram_fixture_for_tests, telegram_message_for_tests, topic_id, user_id } from "./telegram-fixture.js";

const reference_frames = process.env.HRAFN_DIALOGUE_REFERENCE_FRAMES;

async function replay_reference_for_tests(app: Awaited<ReturnType<typeof create_core_fixture_for_tests>>,
  scope: string, part: "question" | "reply", original: string, reference: string, ...audience: string[]) {
  if (!reference_frames) return;
  const folder = resolve(reference_frames, `${scope === "general" ? "personal" : "topic"}-${part}`);
  const child = spawn(process.execPath, ["scripts/replay-dialogue-references.mjs", folder, scope, part, original, reference, ...audience], {
    cwd: resolve(import.meta.dirname, "../../desktop"), stdio: "inherit", signal: AbortSignal.timeout(40_000),
    env: { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, API_PORT: String(app.port), API_AUTH_TOKEN: app.token,
      HRAFN_REFERENCE_CAPTURE_WINDOW: process.env.HRAFN_REFERENCE_CAPTURE_WINDOW },
  });
  const [code, signal] = await once(child, "exit");
  assert.equal(code, 0, String(signal));
}

for (const general of [true, false]) test(`paired ${general ? "General" : "Topic"} keeps the original speaker, audience and reply through reconnect`,
  { timeout: reference_frames ? 115_000 : 45_000 }, async t => {
    const app = await create_core_fixture_for_tests(t);
    const tg = await create_telegram_fixture_for_tests(t);
    const tools = { TOOL_RUNTIME_PORT: String(await reserve_port_for_tests()), TOOL_RUNTIME_TOKEN: randomUUID() };
    const env = { ...tools, ...tg.env_for_database(app.db) };
    const paired = { ...env, HRAFN_PERSONAL_TELEGRAM: `781:${chat_id}:${user_id}` };
    let dropped_poll = false;
    tg.hooks.set("getUpdates", (_, response) => {
      if (!tg.updates.length) return false;
      dropped_poll = true;
      tg.hooks.delete("getUpdates");
      response.destroy();
      return true;
    });
    const core = await app.start(paired);
    using db = new DatabaseSync(app.db, { readOnly: true, timeout: 2000 });
    const model = "synthetic-dialogue";
    const requests: string[] = [];
    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const raw = Buffer.concat(chunks).toString();
      const { messages } = JSON.parse(raw);
      const envelope = JSON.parse((general ? messages.at(-1) : messages[0]).content);
      if (!general && requests.length === 2 && messages.length < 5) {
        const read = messages.length > 1;
        assert.doesNotMatch(raw, /private-cell/);
        const input = read ? { input_ref: envelope.inputs[0].input_ref, start_line: 1, limit: 2 } : { query: "附件" };
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ model, role: "assistant", type: "message", id: randomUUID(), stop_reason: "tool_use",
          usage: { input_tokens: 30, output_tokens: 10 }, content: [{ type: "tool_use", id: randomUUID(),
            name: read ? "read_attachment" : "tool_search", input }] }));
        return;
      }
      requests.push(raw);
      const paired = general ? envelope.personal_history : envelope.context.paired_history;
      const quote = requests.length === 3 ? paired?.find((turn: { origin: string }) => turn.origin === "telegram")?.question
        : requests.length === 5 ? paired?.[0]?.question : undefined;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ model, role: "assistant", type: "message", id: randomUUID(), stop_reason: "end_turn",
        usage: { input_tokens: 30, output_tokens: 10 },
        content: [{ type: "text", text: `answer-${requests.length}${quote ? `\n> ${quote}` : ""}` }] }));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const agent_env = { ...tools, HRAFN_DB_PATH: app.db, TEST_MODEL: model, TEST_MODEL_KEY: randomUUID(),
      TEST_MODEL_URL: `http://127.0.0.1:${address.port}` };
    let agent = run_entry_for_tests("src/bootstrap/main.ts", ["--roles=agent"], agent_env);
    t.after(async () => { agent.child.kill("SIGTERM"); server.close(); server.closeAllConnections(); await agent.finished; });
    await wait_for_for_tests(() => agent.stdout.includes("agent_ready"), 8000);
    const route = general ? {} : { thread: topic_id };
    const first = telegram_message_for_tests(501, "forum-marker", route);
    async function get_turn_for_tests(n: number) {
      await wait_for_for_tests(() => db.prepare(`SELECT count(*) n FROM outbox_messages WHERE status='sent'
        AND dedupe_key LIKE '%:reply:%'`).get()?.n === n, 8000);
      const raw = requests[n - 1]!;
      const stored = db.prepare("SELECT request_json FROM model_calls ORDER BY rowid DESC LIMIT 1").get();
      const saved = JSON.parse(String(stored?.request_json));
      assert.equal(saved.stream, false);
      assert.deepEqual(JSON.parse(raw), { ...saved, stream: n === 3 || n === 4 });
      const messages = JSON.parse(raw).messages;
      return JSON.parse((general ? messages.at(-1) : messages[0]).content);
    }
    tg.updates.push(first, first);
    await get_turn_for_tests(1);
    assert.ok(dropped_poll);
    assert.equal(db.prepare("SELECT count(*) n FROM inbox_events WHERE source='telegram:781' AND source_event_id='501'").get()?.n, 1);
    const origin = z.object({ id: z.uuid(), session: z.uuid().nullable(), remote: z.string() }).parse(db.prepare(`SELECT e.id,
      c.session_id session,o.result_remote_message_id remote FROM inbox_events e JOIN conversation_scopes c ON c.id=e.scope_id
      JOIN outbox_messages o ON o.id=e.processing_json->>'message_ref' WHERE e.source_event_id='501'`).get());
    const scope = general ? "general" : `session:${origin.session}`;
    const page = general ? "/v1/personal/messages?limit=10" : `/v1/sessions/${origin.session}/messages?limit=10`;
    const path = `/v1/messages?scope=${scope}`;
    const send = (id: string, text: string, share = false) => app.api(path, { method: "POST", id,
      body: { text, ...(share && { audience: "telegram" }) } });
    tg.updates.push(telegram_message_for_tests(502, "other-speaker", { ...route, user: 43 }));
    await get_turn_for_tests(2);
    const parent = { event_ref: origin.id, part: "reply" };
    const attachment = { name: "private-brief.csv", body: "private-cell\n42" };
    const follow = { text: "private-account-marker", reply_to: parent, ...(!general && { attachment }) };
    const history_ref = z.object({ session_ref: z.uuid() }).parse(await (await app.api(page)).json()).session_ref;
    const desktop_scope = general ? `personal:${history_ref}` : scope;
    const post = (id: string, body: object) => app.api(`/v1/messages?scope=${desktop_scope}`, { method: "POST", id, body });
    const local = await post("local", follow);
    t.diagnostic(JSON.stringify({ simulated: true, scope, follow, status: local.status }));
    assert.equal(local.status, 201);
    const local_ref = z.object({ event_ref: z.uuid() }).parse(await local.json()).event_ref;
    const desktop = await get_turn_for_tests(3);
    assert.equal(tg.calls.filter(call => call.method === "sendMessage").length, 2);
    assert.deepEqual((general ? desktop : desktop.inputs[0]).reply_to, parent);
    if (!general) {
      const result = JSON.parse(JSON.parse(requests[2]!).messages.at(-1).content[0].content);
      const file = JSON.parse(result.context_json);
      assert.equal(file.attachment.input_ref, local_ref);
      assert.deepEqual(file.lines, [{ line: 1, text: "private-cell" }, { line: 2, text: "42" }]);
      t.diagnostic(JSON.stringify({ file }));
    }
    const other = db.prepare("SELECT id FROM inbox_events WHERE source_event_id='502'").get()!.id;
    assert.equal((await post("other", { ...follow, reply_to: { ...parent, event_ref: other } })).status, 404);
    assert.equal((await post("local", { ...follow, reply_to: { ...parent, part: "question" } })).status, 409);
    assert.equal((await post("inject", { ...follow, reply_to: { ...parent, text: "fake" } })).status, 400);
    assert.equal((await post("share-file", { ...follow, attachment, audience: "telegram" })).status, 400);
    const history = general ? desktop.personal_history : desktop.context.paired_history;
    assert.deepEqual(history, [{ event_ref: origin.id, seq: 1, question: "forum-marker", reply: "answer-1",
      origin: "telegram", audience: "forum" }]);
    assert.doesNotMatch(requests[2]!, /other-speaker|answer-2/);
    const current = general ? personal_context_current : is_paired_history_current;
    const binding = { source: "telegram:781", chat_id: String(chat_id), user_id: String(user_id) };
    assert.ok(current(db, local_ref, requests[2]!, binding));
    assert.ok(!current(db, local_ref, requests[2]!));
    assert.ok(!current(db, local_ref, requests[2]!, { ...binding, user_id: "43" }));
    const watch_layer = { message_ref: randomUUID(), drawing_refs: [randomUUID()] };
    for (const extra of [{ watch_layer }, { audience: "telegram", watch_layer }]) {
      const invalid = await app.api(path, { method: "POST", id: "invalid-audience",
        body: { text: "invalid", ...extra } });
      assert.equal(invalid.status, 400);
      assert.equal(z.object({ error: z.object({ code: z.string() }) }).parse(await invalid.json()).error.code, "INVALID_MESSAGE");
    }
    const original_share = await send("shared", "shared-marker", true);
    assert.equal(original_share.status, 201);
    const shared_receipt = await original_share.json();
    assert.equal((await send("shared", "shared-marker")).status, 409);
    await get_turn_for_tests(4);
    assert.equal(tg.calls.filter(call => call.method === "sendMessage").length, 2);
    const back = telegram_message_for_tests(503, "resume", route);
    const reply = { ...back, message: { ...back.message, reply_to_message: { ...first.message,
      from: { id: 781, is_bot: true }, message_id: Number(origin.remote), text: "forged-parent" } } };
    tg.updates.push(reply);
    const forum = await get_turn_for_tests(5);
    assert.deepEqual((general ? forum : forum.inputs[0]).reply_to, parent);
    assert.equal(general ? forum.history_refs[0] : forum.context.history[0].input_ref, origin.id);
    assert.match(requests[4]!, /answer-1/);
    const shared = general ? forum.personal_history : forum.context.paired_history;
    assert.deepEqual(shared.map((turn: object) => ({ ...turn, event_ref: null })), [{ event_ref: null, seq: 4,
      question: "shared-marker", reply: null, origin: "desktop", audience: "forum" }]);
    const messages = z.object({ messages: z.array(z.object({ event_ref: z.uuid(), text: z.string(), reply_to: z.unknown().optional(),
      audience: z.string().optional(), result: z.object({ text: z.string() }) })) });
    const snapshot = await (await app.api(page)).json();
    const before = messages.parse(snapshot);
    assert.deepEqual(before.messages[1]?.reply_to, parent);
    if (!general) assert.deepEqual(z.object({ messages: z.array(z.object({ attachment: z.unknown().optional() })) })
      .parse(snapshot).messages[1]?.attachment, { name: attachment.name, line_count: 2 });
    t.diagnostic(JSON.stringify({ snapshot, desktop, forum, sent: [...tg.messages.values()] }));
    assert.deepEqual(before.messages.map(m => m.result.text), ["answer-1", "answer-3\n> forum-marker", "answer-4", "answer-5\n> shared-marker"]);
    assert.deepEqual(tg.messages.get(Number(origin.remote)), { chat_id: String(chat_id), text: "answer-1", ...(!general && { message_thread_id: topic_id }) });
    assert.notEqual(back.message.message_id, Number(origin.remote));
    assert.deepEqual([...tg.messages.values()].at(-1), { chat_id: String(chat_id), text: "answer-5\n> shared-marker",
      reply_parameters: { message_id: back.message.message_id, allow_sending_without_reply: true },
      ...(!general && { message_thread_id: topic_id }) });
    assert.deepEqual(before.messages.at(-1)?.reply_to, parent);
    assert.equal(before.messages[2]?.audience, "forum");
    assert.ok(!current(db, before.messages.at(-1)!.event_ref, requests[4]!));
    await replay_reference_for_tests(app, scope, "reply", origin.id, before.messages.at(-1)!.event_ref,
      before.messages[2]!.event_ref, local_ref);
    core.child.kill("SIGTERM");
    await core.finished;
    const restarted = await app.start(paired);
    tg.updates.push(reply, telegram_message_for_tests(504, "wrong-person", { ...route, user: 43 }));
    await get_turn_for_tests(6);
    assert.doesNotMatch(requests[5]!, /shared-marker|private-account-marker|forum-marker|answer-[1345]/);
    // The sending client never polled the result before the restart.
    const recovered = await app.api(`/v1/results/local?scope=${desktop_scope}`);
    assert.equal(recovered.status, 200);
    const recovered_receipt = await app.api(`/v1/receipts/local?scope=${desktop_scope}`);
    assert.equal(recovered_receipt.status, 200);
    assert.partialDeepStrictEqual(await recovered_receipt.json(), { event_ref: local_ref });
    const result = await recovered.json();
    assert.partialDeepStrictEqual(result, { event_ref: local_ref, state: "reply", text: "answer-3\n> forum-marker" });
    const repeated = await post("local", follow);
    assert.equal(repeated.status, 201);
    assert.partialDeepStrictEqual(await repeated.json(), { event_ref: local_ref });
    const restored = await (await app.api(page)).json();
    assert.deepEqual(z.object({ messages: z.unknown() }).parse(restored), z.object({ messages: z.unknown() }).parse(snapshot));
    t.diagnostic(JSON.stringify({ result, restored }));
    const replay = await send("shared", "shared-marker", true);
    assert.equal(replay.status, 201);
    assert.deepEqual(await replay.json(), shared_receipt);
    assert.deepEqual(messages.parse(await (await app.api(page)).json()), before);
    assert.equal(requests.length, 6);
    assert.equal(tg.calls.filter(call => call.method === "sendMessage").length, 4);
    tg.hooks.set("sendMessage", (_, response) => {
      response.writeHead(429).end(JSON.stringify({ ok: false, error_code: 429, parameters: { retry_after: 60 } }));
      return true;
    });
    const retry = telegram_message_for_tests(505, "retry-after-revoke", route);
    const self_reply = { ...retry, message: { ...retry.message, reply_to_message: first.message } };
    tg.updates.push(self_reply);
    const queued = db.prepare(`SELECT o.status FROM inbox_events e JOIN outbox_messages o ON o.id=e.processing_json->>'message_ref'
      WHERE e.source_event_id='505' AND o.attempts=1`);
    await wait_for_for_tests(() => queued.get()?.status === "queued", 8000);
    const pending = JSON.stringify(await (await app.api(page)).json());
    assert.match(pending, /retry-after-revoke/);
    assert.doesNotMatch(pending, /answer-7/);
    assert.deepEqual(JSON.parse(pending).messages.at(-1).reply_to, { event_ref: origin.id, part: "question" });
    assert.match(requests[6]!, /shared-marker/);
    const pending_ref = z.uuid().parse(JSON.parse(pending).messages.at(-1).event_ref);
    for (const part of ["question", "reply"]) {
      assert.equal((await post(`unsent-${part}`, { ...follow, reply_to: { event_ref: pending_ref, part } })).status, 404);
    }
    await replay_reference_for_tests(app, scope, "question", origin.id, pending_ref);
    restarted.child.kill("SIGTERM");
    await restarted.finished;
    tg.hooks.delete("sendMessage");
    using isolated = new DatabaseSync(app.db, { timeout: 2000 });
    isolated.exec("UPDATE outbox_messages SET next_attempt_at=created_at WHERE status='queued' AND dedupe_key LIKE 'telegram:reply:%'");
    await app.start(env);
    await wait_for_for_tests(() => !!db.prepare(`SELECT 1 FROM inbox_events e JOIN outbox_messages o ON o.id=e.processing_json->>'message_ref'
      WHERE e.source_event_id='505' AND o.status='cancelled'`).get(), 8000);
    assert.equal(tg.calls.filter(call => call.method === "sendMessage").length, 5);
    assert.equal((await send("revoked", "no-share", true)).status, 403);
    assert.equal((await send("shared", "shared-marker", true)).status, 403);
    assert.equal((await post("local", follow)).status, 404);
    const writes = db.prepare("SELECT source_event_id FROM inbox_events WHERE source='http' ORDER BY seq").all();
    assert.deepEqual(writes.map(row => row.source_event_id), ["local", "shared"]);
    const revoked_page = await (await app.api(page)).json();
    assert.deepEqual(messages.parse(revoked_page).messages.map(m => m.text), ["private-account-marker", "shared-marker"]);
    t.diagnostic(JSON.stringify({ revoked_page }));
    assert.doesNotMatch(JSON.stringify(revoked_page), /forum-marker|answer-[1345]|binding_epoch|reply_to/);
    assert.ok(!JSON.stringify(revoked_page).includes(origin.id));
    for (const id of ["local", "shared"]) {
      for (const progress of ["", "&progress=1"]) {
        const result = await app.api(`/v1/results/${id}?scope=${scope}${progress}`);
        assert.equal(result.status, 200);
        assert.doesNotMatch(await result.text(), /forum-marker|answer-[34]/);
      }
    }
    agent.child.kill("SIGTERM");
    await agent.finished;
    assert.equal((await send("after-revoke", "desktop-only-after-revoke")).status, 201);
    const sibling = { thread: topic_id + 1 };
    const foreign = telegram_message_for_tests(508, "cross-session-parent", sibling);
    const cross_session_reply = { ...foreign, message: { ...foreign.message, reply_to_message: { ...foreign.message,
      from: { id: 781, is_bot: true }, message_id: Number(origin.remote), text: "forged-parent-in-sibling" } } };
    tg.updates.push(telegram_message_for_tests(506, "telegram-only-after-revoke", route),
      telegram_message_for_tests(507, "sibling-session-marker", sibling), cross_session_reply);
    await wait_for_for_tests(() => tg.calls.some(call => call.method === "getUpdates" && call.args.offset === 509), 8000);
    assert.deepEqual(db.prepare(`SELECT source_event_id FROM inbox_events WHERE semantic_status='pending'
      AND kind='user_message' ORDER BY source_event_id`).all().map(row => row.source_event_id), ["506", "507", "after-revoke"]);
    agent = run_entry_for_tests("src/bootstrap/main.ts", ["--roles=agent"], agent_env);
    await wait_for_for_tests(() => agent.stdout.includes("agent_ready"), 8000);
    await wait_for_for_tests(() => db.prepare(`SELECT count(*) n FROM outbox_messages WHERE status='sent'
      AND dedupe_key LIKE '%:reply:%'`).get()?.n === 9, 8000);
    const after_revoke = requests.slice(7);
    assert.equal(after_revoke.length, 3);
    const same_route = after_revoke.find(raw => raw.includes("telegram-only-after-revoke"))!;
    const sibling_route = after_revoke.find(raw => raw.includes("sibling-session-marker"))!;
    const desktop_only = after_revoke.find(raw => raw.includes("desktop-only-after-revoke") && raw !== same_route)!;
    assert.doesNotMatch(same_route, /desktop-only-after-revoke|private-account-marker|answer-[34]|sibling-session-marker/);
    assert.doesNotMatch(sibling_route, /forum-marker|shared-marker|desktop-only-after-revoke|telegram-only-after-revoke|forged-parent/);
    assert.doesNotMatch(desktop_only, /forum-marker|answer-[1345]|telegram-only-after-revoke|sibling-session-marker/);
    for (const raw of [requests[4]!, requests[5]!, requests[6]!, same_route, sibling_route, JSON.stringify([...tg.messages.values()])]) {
      assert.doesNotMatch(raw, /private-account-marker|private-brief|private-cell/);
    }
    assert.equal(db.prepare("SELECT count(*) n FROM order_attempts").get()?.n, 0);
    t.diagnostic(`loopback ${general ? "General/Personal" : "Topic/Desktop"} quotes: "forum-marker" → HTTP answer; "shared-marker" → Telegram sendMessage`);
    assert.doesNotMatch(requests[4]!, /private-account-marker|answer-[234]|other-speaker|forged-parent|watch_summary|study_summary|personal_memory/);
  });

const desktop = resolve(import.meta.dirname, "../../desktop");
const run_native = process.env.HRAFN_DESKTOP_QUOTE_REPLAY === "1";
const reference = z.object({ event_ref: z.uuid(), part: z.enum(["question", "reply"]) });
const page = z.object({ session_ref: z.uuid(), messages: z.array(z.object({ event_ref: z.uuid(), text: z.string(),
  reply_to: reference.optional(), audience: z.string().optional(), result: z.object({ state: z.string(), text: z.string().optional() }) })) });
const receipt = z.object({ event_ref: z.uuid() });
const replay_frame = z.object({ active_scope: z.string(), index: z.number(), draft: z.string(), ready: z.boolean(),
  initial_discovery: z.boolean(), telegram: z.array(z.uuid()), reference: z.object({ draft_reply_to: reference.nullable(),
    pending_quotes: z.array(z.tuple([z.uuid(), z.boolean()])), reference_controls: z.array(z.string()),
    reference_targets: z.array(z.string()) }) });

async function listen_for_tests(t: TestContext, server: ReturnType<typeof createServer>) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.close(); server.closeAllConnections(); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return address.port;
}

function launch_window_for_tests(t: TestContext, root: string, port: number, token: string, topic: string) {
  const child = spawn("target/debug/examples/window", ["--watch", "--gpu", join(root, randomUUID()), "--stdin"], {
    cwd: desktop, stdio: ["pipe", "pipe", "inherit"], timeout: 110_000,
    env: { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, HRAFN_DESKTOP_BACKGROUND: "1",
      HRAFN_DESKTOP_STATE_DIR: root, HRAFN_DESKTOP_SESSIONS: topic, API_PORT: String(port), API_AUTH_TOKEN: token },
  });
  const exited = once(child, "exit");
  t.after(async () => { child.kill(); await exited; });
  child.stdin.on("error", () => {});
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  async function inspect(...commands: string[]) {
    child.stdin.write([...commands, "inspect-chart", ""].join("\n"));
    for (;;) {
      const { done, value } = await lines.next();
      assert.ok(!done, "Desktop replay closed before inspect-chart");
      if (value.startsWith("CHART ")) return replay_frame.parse(JSON.parse(value.slice(6)));
    }
  }
  async function until(predicate: (frame: z.infer<typeof replay_frame>) => boolean, label: string) {
    const deadline = Date.now() + 15_000;
    for (;;) {
      const frame = await inspect();
      if (predicate(frame)) return frame;
      assert.ok(Date.now() < deadline, `${label}: ${JSON.stringify(frame)}`);
      await delay(120);
    }
  }
  return { inspect, until, async close() { child.stdin.end(); assert.deepEqual(await exited, [0, null]); } };
}

for (const general of [true, false]) test(`native Desktop private follow-up to Telegram ${general ? "General" : "Topic"}`,
  { skip: !run_native, timeout: 120_000 }, async t => {
    const app = await create_core_fixture_for_tests(t);
    const tg = await create_telegram_fixture_for_tests(t);
    const sockets = { TOOL_RUNTIME_PORT: String(await reserve_port_for_tests()), TOOL_RUNTIME_TOKEN: randomUUID() };
    const env = { ...sockets, ...tg.env_for_database(app.db) };
    const core = await app.start({ ...env, HRAFN_PERSONAL_TELEGRAM: `781:${chat_id}:${user_id}` });
    const model = "quote-replay";
    const model_requests: string[] = [];
    const model_port = await listen_for_tests(t, createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      model_requests.push(Buffer.concat(chunks).toString());
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ model, role: "assistant", type: "message", id: randomUUID(), stop_reason: "end_turn",
        usage: { input_tokens: 10, output_tokens: 5 }, content: [{ type: "text", text: `quote-answer-${model_requests.length}` }] }));
    }));
    await start_agent_for_tests(t, { ...sockets, HRAFN_DB_PATH: app.db, TEST_MODEL: model, TEST_MODEL_KEY: randomUUID(),
      TEST_MODEL_URL: `http://127.0.0.1:${model_port}` });
    tg.updates.push(telegram_message_for_tests(801, "general-origin"), telegram_message_for_tests(802, "topic-origin", { thread: topic_id }));
    await wait_for_for_tests(() => tg.messages.size === 2, 8000);
    using db = new DatabaseSync(app.db, { readOnly: true });
    const topic = z.uuid().parse(db.prepare(`SELECT c.session_id FROM inbox_events e JOIN conversation_scopes c ON c.id=e.scope_id
      WHERE e.source='telegram:781' AND e.source_event_id='802'`).get()?.session_id);
    const topic_scope = `session:${topic}`;
    const scope = general ? "general" : topic_scope;
    const path = general ? "/v1/personal/messages?limit=10" : `/v1/sessions/${topic}/messages?limit=10`;
    const response = await app.api(path);
    assert.equal(response.status, 200);
    const initial = page.parse(await response.json());
    const original = initial.messages.find(row => row.text === (general ? "general-origin" : "topic-origin"));
    assert.ok(original?.result.text);
    const event_ref = original.event_ref;
    const wire_scope = general ? `personal:${initial.session_ref}` : scope;
    const post_path = `/v1/messages?scope=${wire_scope}`;
    const posts: { key: string; body: string; status: number; response: string }[] = [];
    const unexpected_writes: string[] = [];
    const port = await listen_for_tests(t, createServer(async (req, res) => {
      const url = req.url ?? "";
      const method = req.method ?? "";
      const reply = (status: number, body = "{}") => res.writeHead(status, { "Content-Type": "application/json" }).end(body);
      if (req.headers.authorization !== `Bearer ${app.token}`) return reply(401);
      if (method === "POST" && url.startsWith("/v1/messages?")) {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = Buffer.concat(chunks).toString();
        const key = String(req.headers["idempotency-key"]);
        if (url !== post_path) {
          unexpected_writes.push(url);
          return reply(400);
        }
        const index = posts.length;
        const post = { key, body, status: 0, response: "" };
        posts.push(post);
        if (index === 0 || index === 3) {
          post.status = 503;
          return reply(post.status);
        }
        try {
          const result = await app.api(url, { method, id: key, body });
          post.response = await result.text();
          post.status = result.status;
        } catch {
          post.status = 502;
        }
        return reply(post.status, post.response);
      }
      if (method !== "GET") unexpected_writes.push(`${method} ${url}`);
      if (method !== "GET" || !/^\/v1\/(?:sessions(?:\/[^/?]+(?:\/messages)?)?|personal\/messages|receipts\/[^/?]+|results\/[^/?]+)(?:\?|$)/.test(url)) return reply(404);
      try {
        const result = await app.api(url);
        return reply(result.status, await result.text());
      } catch {
        return reply(503);
      }
    }));
    const root = await mkdtemp(join(tmpdir(), "hrafn-desktop-quote-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const launch = () => launch_window_for_tests(t, root, port, app.token, topic);
    let window = launch();
    const open = (name: string) => window.until(s => s.active_scope === name && s.ready && !s.initial_discovery, name);
    const topic_window = await open(topic_scope);
    const topic_button = `button,session-open-${topic_window.index}`;
    const personal_button = "button,personal-session";
    if (general) await window.inspect(personal_button);
    await open(scope);
    const select = (part: "question" | "reply") => window.inspect(`button,${part}-${event_ref}`, `button,${part}-actions-quote-${event_ref}`);
    assert.deepEqual((await select("reply")).reference.draft_reply_to, { event_ref, part: "reply" });
    await window.inspect("commit,private-question");
    await window.inspect(general ? topic_button : personal_button);
    const sibling = await open(general ? topic_scope : "general");
    assert.equal(sibling.draft, "");
    assert.equal(sibling.reference.draft_reply_to, null);
    await window.inspect(general ? personal_button : topic_button);
    const restored = await open(scope);
    assert.equal(restored.draft, "private-question");
    assert.deepEqual(restored.reference.draft_reply_to, { event_ref, part: "reply" });
    const cancelled = await window.inspect("button,cancel-quote");
    assert.equal(cancelled.draft, "private-question");
    assert.equal(cancelled.reference.draft_reply_to, null);
    assert.equal(posts.length, 0);
    assert.deepEqual((await select("question")).reference.draft_reply_to, { event_ref, part: "question" });
    await window.inspect("key,enter");
    await wait_for_for_tests(() => posts[0]?.status === 503);
    await window.close();
    window = launch();
    const recovered = await window.until(s => !s.initial_discovery && s.active_scope === scope && s.ready && s.reference.pending_quotes.length === 1, "original conversation and pending quote restored together");
    const pending = z.uuid().parse(posts[0]?.key);
    assert.deepEqual(recovered.reference.pending_quotes, [[pending, false]]);
    assert.equal(posts.length, 1);
    await window.inspect(`button,${pending}`);
    await wait_for_for_tests(() => posts[1]?.status === 201);
    assert.equal(posts[1]?.key, pending);
    assert.equal(posts[1]?.body, posts[0]?.body);
    async function reach_original(post: (typeof posts)[number], part: "question" | "reply") {
      const { event_ref: accepted } = receipt.parse(JSON.parse(post.response));
      const link = `dialogue-reference-${accepted}`;
      await window.until(s => s.reference.reference_controls.includes(link) && s.draft === "", `receipt for ${part}`);
      await window.inspect(`button,${link}`);
      await window.until(s => s.reference.reference_targets.includes(`reference-target-${part}-${event_ref}`), `original ${part}`);
      return accepted;
    }
    const question = await reach_original(posts[1]!, "question");
    await select("reply");
    await window.inspect("commit,private-reply", "key,enter");
    await wait_for_for_tests(() => posts[2]?.status === 201);
    const reply = await reach_original(posts[2]!, "reply");
    await wait_for_for_tests(() => model_requests.length === 4);
    const before = page.parse(await (await app.api(path)).json());
    for (const [id, part] of [[question, "question"], [reply, "reply"]] as const) {
      const persisted = before.messages.find(row => row.event_ref === id);
      assert.equal(persisted?.text, `private-${part}`);
      assert.equal(persisted.audience, undefined);
      assert.deepEqual(persisted.reply_to, { event_ref, part });
      const raw = model_requests.find(request => request.includes(`private-${part}`));
      assert.ok(raw, `model received the private ${part} follow-up`);
      const { messages } = JSON.parse(raw);
      const envelope = JSON.parse((general ? messages.at(-1) : messages[0]).content);
      assert.deepEqual((general ? envelope : envelope.inputs[0]).reply_to, { event_ref, part });
      const paired = general ? envelope.personal_history : envelope.context.paired_history;
      // Personal history also includes completed private turns. Topic's paired history is forum-only.
      const previous = general && part === "reply" ? [{ event_ref: question, seq: 2,
        question: "private-question", reply: "quote-answer-3", origin: "desktop", audience: "private",
        reply_to: { event_ref, part: "question" } }] : [];
      assert.deepEqual(paired, [{ event_ref, seq: 1, question: original.text, reply: original.result.text,
        origin: "telegram", audience: "forum" }, ...previous]);
    }
    await select("reply");
    await window.inspect("commit,private-revoked", "key,enter");
    await wait_for_for_tests(() => posts[3]?.status === 503);
    core.child.kill("SIGTERM");
    await core.finished;
    await app.start(env);
    await window.until(s => s.ready && !s.telegram.includes(event_ref), "revoked archive disappears");
    const revoked = z.uuid().parse(posts[3]?.key);
    await window.inspect(`button,${revoked}`);
    await wait_for_for_tests(() => posts[4]?.status === 404);
    const rejected = await window.until(s => s.reference.pending_quotes.some(([id, rejected]) => id === revoked && rejected), "revoked retry rejected");
    assert.deepEqual(rejected.reference.reference_controls, []);
    assert.equal(posts[4]?.key, revoked);
    assert.equal(posts[4]?.body, posts[3]?.body);
    const after = await (await app.api(path)).text();
    assert.ok(!after.includes(event_ref));
    assert.doesNotMatch(after, /private-revoked|quote-answer-|reply_to/);
    assert.deepEqual(posts.map(({ status }) => status), [503, 201, 201, 503, 404]);
    for (const [index, part] of ["question", "question", "reply", "reply", "reply"].entries()) {
      assert.deepEqual(JSON.parse(posts[index]!.body), { text: `private-${index >= 3 ? "revoked" : part}`, reply_to: { event_ref, part } });
    }
    assert.deepEqual(unexpected_writes, []);
    assert.equal(model_requests.length, 4);
    assert.equal(tg.calls.filter(call => call.method === "sendMessage").length, 2);
    assert.equal(db.prepare("SELECT count(*) n FROM order_attempts").get()?.n, 0);
    await window.close();
    t.diagnostic(`${scope}: 503 → same-key 201, question and reply links return to ${event_ref}, revoked same-key retry → 404, zero extra Telegram sends`);
  });

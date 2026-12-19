import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { z } from "zod";
import { create_telegram_client } from "../../src/adapters/telegram/client.js";
import { poll_telegram } from "../../src/adapters/telegram/poll.js";
import { start_session_runtime } from "../../src/bootstrap/session-runtime.js";
import { run_outbox } from "../../src/delivery/outbox-worker.js";
import { open_database } from "../../src/store/db.js";
import { create_core_fixture_for_tests, wait_for_for_tests } from "./core-fixture.js";
import { chat_id, create_telegram_fixture_for_tests, telegram_callback_for_tests, telegram_message_for_tests,
  topic_id, user_id } from "./telegram-fixture.js";

const markup = z.object({ inline_keyboard: z.array(z.array(z.object({ text: z.string(), callback_data: z.string().max(64) }))) });

test("a second /session in the same Topic records a reply without creating another Session", async t => {
  const tg = await create_telegram_fixture_for_tests(t);
  const f = await create_core_fixture_for_tests(t);
  const core = await f.start(tg.env_for_database(f.db));
  using db = new DatabaseSync(f.db, { readOnly: true });
  const sessions = db.prepare(`SELECT s.id,s.route_json,t.name,c.id scope_ref FROM trading_sessions s
    JOIN trading_systems t ON t.id=s.system_id JOIN conversation_scopes c ON c.session_id=s.id ORDER BY t.name`);
  const inbox = db.prepare("SELECT scope_id,semantic_status FROM inbox_events WHERE source_event_id=?");
  const no_trading_effects = () => {
    assert.equal(db.prepare("SELECT count(*) n FROM account_bindings").get()?.n, 0);
    assert.equal(db.prepare("SELECT count(*) n FROM proposal_decisions").get()?.n, 0);
  };

  tg.updates.push(telegram_message_for_tests(1, "/session first", { thread: topic_id }));
  await wait_for_for_tests(() => tg.messages.size === 1);
  const original = sessions.all();
  assert.equal(original.length, 1);
  assert.equal(original[0]?.name, "first");

  tg.updates.push(telegram_message_for_tests(2, "/session accidental", { thread: topic_id }));
  await wait_for_for_tests(() => tg.calls.some(call => call.method === "getUpdates" && call.args.offset === 3));
  const second = inbox.get("2");
  assert.equal(second?.scope_id, original[0]?.scope_ref, "offset 3 must acknowledge a durable second input in the original scope");
  assert.equal(second?.semantic_status, "processed");
  await wait_for_for_tests(() => tg.messages.size === 2);
  const replies = [...tg.messages.values()];
  assert.equal(replies[1]?.message_thread_id, topic_id);
  assert.match(String(replies[1]?.text), /已存在.*first/u);
  assert.equal(replies[1]?.reply_markup, undefined);
  assert.deepEqual(sessions.all(), original);
  assert.equal(db.prepare("SELECT count(*) n FROM trading_systems").get()?.n, 1);
  no_trading_effects();
  await wait_for_for_tests(() => db.prepare("SELECT count(*) n FROM outbox_messages WHERE status='sent'").get()?.n === 2);

  assert.equal(core.child.kill("SIGTERM"), true);
  assert.equal((await core.finished).status, 0);
  const after_restart = tg.calls.length;
  await f.start(tg.env_for_database(f.db));
  await wait_for_for_tests(() => tg.calls.slice(after_restart).some(call => call.method === "getUpdates" && call.args.offset === 3));
  assert.deepEqual(inbox.get("2"), second);
  assert.equal(db.prepare("SELECT count(*) n FROM inbox_events").get()?.n, 2);
  assert.equal(db.prepare("SELECT count(*) n FROM outbox_messages").get()?.n, 2);
  assert.equal(tg.messages.size, 2);
  const recovered = await f.cli(["result", `--request-id=${chat_id}:2`, "--scope", `session:${original[0]?.id}`,
    "--telegram-user", String(user_id)]);
  assert.equal(recovered.status, 0, recovered.stderr);
  assert.equal(JSON.parse(recovered.stdout).text, replies[1]?.text);

  const other_topic = topic_id + 1;
  tg.updates.push(telegram_message_for_tests(3, "/session other", { thread: other_topic }));
  await wait_for_for_tests(() => tg.messages.size === 3);
  const [first, other] = sessions.all();
  assert.deepEqual(first, original[0]);
  assert.equal(other?.name, "other");
  assert.notEqual(other?.id, first?.id);
  assert.equal(inbox.get("3")?.scope_id, other?.scope_ref);
  const other_reply = [...tg.messages.values()][2];
  assert.equal(other_reply?.message_thread_id, other_topic);
  assert.match(String(other_reply?.text), /请选择.*账户/u);
  assert.equal([...tg.messages.values()].filter(reply => /已存在/u.test(String(reply.text))).length, 1);
  no_trading_effects();
});

function topic_for_tests(tg: Awaited<ReturnType<typeof create_telegram_fixture_for_tests>>, db: DatabaseSync) {
  function message(id: number, text: string, thread = topic_id) {
    tg.updates.push(telegram_message_for_tests(id, text, { thread }));
  }
  async function delivered(pattern: RegExp, after = 0) {
    const find = () => [...tg.messages].find(([id, args]) => id > after && pattern.test(String(args.text)));
    await wait_for_for_tests(() => !!find());
    const match = find();
    assert.ok(match);
    const [id, args] = match;
    assert.equal(args.message_thread_id, topic_id);
    assert.equal(String(args.chat_id), String(chat_id));
    await wait_for_for_tests(() => !!db.prepare("SELECT 1 FROM outbox_messages WHERE status='sent' AND result_remote_message_id=?").get(String(id)));
    return { id, args };
  }
  function button(id: number, display: { id: number; args: Record<string, unknown> }, thread = topic_id, user = user_id) {
    const callback = telegram_callback_for_tests(id, user);
    const approve = markup.parse(display.args.reply_markup).inline_keyboard.flat().find(item => item.text === "确认");
    assert.ok(approve);
    callback.callback_query.data = approve.callback_data;
    callback.callback_query.message.message_id = display.id;
    callback.callback_query.message.message_thread_id = thread;
    tg.updates.push(callback);
  }
  return { message, delivered, button };
}

test("Telegram only accepts the displayed button in its authorized Topic and replays it once", async (t) => {
  const tg = await create_telegram_fixture_for_tests(t);
  const f = await create_core_fixture_for_tests(t);
  const core = await f.start(tg.env_for_database(f.db));
  using db = new DatabaseSync(f.db, { readOnly: true });
  const { message, delivered, button } = topic_for_tests(tg, db);
  tg.updates.push(telegram_message_for_tests(1, "/session forbidden", { thread: topic_id, user: 999 }));
  message(2, "/session topic-a");
  await delivered(/请选择.*账户/);
  const session = z.uuid().parse(db.prepare("SELECT id FROM trading_sessions").get()?.id);
  assert.equal(db.prepare("SELECT count(*) n FROM trading_systems").get()?.n, 1);
  message(3, "/bind demo-open");
  const display = await delivered(/持仓和挂单，会影响/);
  button(4, display, topic_id, 999);
  button(5, display, 1);
  button(6, { ...display, id: display.id + 42 });
  await delivered(/原展示/);
  assert.equal(db.prepare("SELECT count(*) n FROM proposal_decisions").get()?.n, 0);
  button(7, display);
  const reply = await delivered(/已独占/);
  const binding = z.uuid().parse(db.prepare("SELECT id FROM account_bindings WHERE session_id=?").get(session)?.id);
  assert.ok(String(reply.args.text).includes(binding));
  const cli = await f.cli(["result", `--request-id=${chat_id}:7`, "--scope", `session:${session}`, "--telegram-user", String(user_id)]);
  assert.equal(cli.status, 0, cli.stderr);
  assert.equal(JSON.parse(cli.stdout).text, reply.args.text);
  message(8, '/system {"trading_logic":"趋势","entry_exit_conditions":"观察回撤","position_management":"分批"}');
  button(9, await delivered(/首次确认系统/));
  await delivered(/已确认系统版本/);
  message(10, `/unbind ${binding}`);
  button(11, await delivered(/关闭新入场/));
  await delivered(/已释放/);
  assert.equal(db.prepare("SELECT status FROM account_bindings WHERE id=?").get(binding)?.status, "closed");
  core.child.kill("SIGTERM");
  await core.finished;
  const count = tg.messages.size;
  message(12, "/bind demo-empty");
  const restarted = await f.start(tg.env_for_database(f.db));
  const empty = await delivered(/合成快照为空/);
  assert.equal(tg.messages.size, count + 1);
  assert.equal(db.prepare("SELECT count(*) n FROM proposal_decisions").get()?.n, 3);
  assert.equal(db.prepare("SELECT count(*) n FROM system_versions").get()?.n, 1);
  assert.equal(db.prepare("SELECT count(*) n FROM account_bindings").get()?.n, 1);
  message(13, "我选 demo-empty");
  const notice = await delivered(/消息待处理，确认暂缓。/u);
  const pending = z.uuid().parse(db.prepare("SELECT id FROM inbox_events WHERE source_event_id='13'").get()?.id);
  assert.ok(String(notice.args.text).includes(`/withdraw ${pending}`));
  button(14, empty);
  const blocked = await delivered(/前一条消息待处理，本次确认未生效。/u);
  assert.ok(String(blocked.args.text).includes(`/withdraw ${pending}`));
  const attempt = `/withdraw ${pending}`;
  tg.updates.push(telegram_message_for_tests(15, attempt, { thread: topic_id, user: 43 }));
  await delivered(/不能放弃/);
  const cross_channel = await f.api(`/v1/sessions/${session}`, { method: "POST", id: "foreign",
    body: { kind: "withdraw_text", input_ref: pending } });
  assert.equal(z.object({ reason: z.string() }).parse(await cross_channel.json()).reason, "not_withdrawable");
  assert.equal(db.prepare("SELECT semantic_status FROM inbox_events WHERE id=?").get(pending)?.semantic_status, "pending");
  message(16, attempt);
  await delivered(/已放弃/);
  assert.equal(db.prepare("SELECT count(*) n FROM account_bindings").get()?.n, 1);
  const before_replay = tg.messages.size;
  restarted.child.kill("SIGTERM");
  assert.equal((await restarted.finished).status, 0);
  message(17, "/withdraw all");
  await f.start(tg.env_for_database(f.db));
  await delivered(/格式有误/);
  assert.equal(tg.messages.size, before_replay + 1);
  const original = await f.cli(["result", `--request-id=${chat_id}:14`, "--scope", `session:${session}`, "--telegram-user", String(user_id)]);
  assert.equal(original.status, 0, original.stderr);
  assert.equal(JSON.parse(original.stdout).text, blocked.args.text);
  button(18, empty);
  await delivered(/已独占 demo-empty/);
  assert.equal(db.prepare("SELECT count(*) n FROM account_bindings").get()?.n, 2);
});

test("Topic recovers a lost binding reply after SIGKILL and requires separate unbind approval", async t => {
  const tg = await create_telegram_fixture_for_tests(t);
  const f = await create_core_fixture_for_tests(t);
  const core = f.launch(tg.env_for_database(f.db), "src/bootstrap/role-process.ts");
  await wait_for_for_tests(() => core.stdout.includes('"kind":"core_ready"'));
  using db = new DatabaseSync(f.db, { readOnly: true });
  const { message, delivered, button } = topic_for_tests(tg, db);
  message(1, "/session recover");
  const created = await delivered(/请选择/);
  message(2, "/bind demo-open");
  const display = await delivered(/持仓和挂单，会影响/);
  tg.hooks.set("sendMessage", (_call, response) => {
    tg.hooks.delete("sendMessage");
    response.destroy();
    return true;
  });
  button(3, display);
  const lost = db.prepare(`SELECT status,attempts FROM outbox_messages WHERE dedupe_key=
    (SELECT 'telegram:reply:'||id FROM inbox_events WHERE source_event_id='3')`);
  await wait_for_for_tests(() => lost.get()?.status === "response_lost");
  assert.ok(core.child.kill("SIGKILL"));
  assert.equal((await core.finished).signal, "SIGKILL");
  assert.equal(tg.messages.size, 2);
  await f.start(tg.env_for_database(f.db));
  button(4, display);
  const repeated = await delivered(/已处理/);
  message(5, "/unbind");
  const bare = await delivered(/./, repeated.id);
  message(6, "/binding");
  const current = await delivered(/./, bare.id);
  assert.equal(db.prepare("SELECT count(*) n FROM inbox_events WHERE semantic_status='pending'").get()?.n, 0);
  for (const notice of [created, repeated]) assert.match(String(notice.args.text), /\/binding\b/);
  const command = String(current.args.text).match(/^\/unbind (\S+)$/mu);
  assert.ok(command);
  const ref = z.uuid().parse(command[1]);
  for (const status of [bare, current]) {
    assert.match(String(status.args.text), /当前绑定.*demo-open.*第 1 代/);
    assert.ok(String(status.args.text).includes(command[0]));
    assert.equal(status.args.reply_markup, undefined);
  }
  const binding = db.prepare("SELECT status FROM account_bindings WHERE id=?");
  assert.equal(binding.get(ref)?.status, "active");
  tg.updates.push(telegram_message_for_tests(7, "/binding", { thread: topic_id, user: 999 }),
    telegram_message_for_tests(8, "/binding", { thread: topic_id, chat: -999 }));
  message(9, "/session other", topic_id + 1);
  message(10, "/binding", topic_id + 1);
  await wait_for_for_tests(() => [...tg.messages.values()].some(m => m.message_thread_id === topic_id + 1 && /未绑定/.test(String(m.text))));
  assert.equal(db.prepare("SELECT count(*) n FROM inbox_events WHERE source_event_id IN ('7','8')").get()?.n, 0);
  assert.equal([...tg.messages.values()].filter(m => String(m.text).includes(ref)).length, 2);
  message(11, command[0]);
  const unbind = await delivered(/关闭新入场/);
  assert.ok(String(unbind.args.text).includes(ref));
  assert.equal(binding.get(ref)?.status, "active");
  const before_release = tg.calls.length;
  tg.hooks.set("sendMessage", async () => {
    tg.hooks.delete("sendMessage");
    message(13, "/binding");
    button(14, unbind);
    await wait_for_for_tests(() => binding.get(ref)?.status === "closed", 3000);
    return false;
  });
  message(12, "/session repeat");
  const reminder = await delivered(/已存在/);
  assert.match(String(reminder.args.text), /\/binding\b/);
  const released = await delivered(/已释放/);
  assert.equal(binding.get(ref)?.status, "closed");
  message(15, "/binding");
  const empty = await delivered(/未绑定/, released.id);
  assert.equal(db.prepare(`SELECT count(*) n FROM inbox_events e JOIN outbox_messages o
    ON o.id=json_extract(e.processing_json,'$.message_ref') WHERE e.source_event_id IN ('13','14') AND o.status='cancelled'`).get()?.n, 2);
  assert.equal(tg.calls.slice(before_release).filter(c => c.method === "sendMessage" && /\/unbind |仍占用/.test(String(c.args.text))).length, 0);
  assert.ok(!String(empty.args.text).includes(ref));
  assert.equal(tg.calls.filter(c => c.method === "sendMessage" && /已独占/.test(String(c.args.text))).length, 1);
  assert.equal(lost.get()?.status, "response_lost");
  assert.equal(lost.get()?.attempts, 1);
});

test("Topic drops a queued binding lookup when the requesting user loses access", async t => {
  const tg = await create_telegram_fixture_for_tests(t);
  const f = await create_core_fixture_for_tests(t);
  const core = await f.start(tg.env_for_database(f.db));
  using db = new DatabaseSync(f.db, { readOnly: true });
  const { message, delivered, button } = topic_for_tests(tg, db);
  message(1, "/session access");
  message(2, "/bind demo-open");
  button(3, await delivered(/持仓和挂单，会影响/));
  const active = await delivered(/已独占/);
  tg.hooks.set("sendMessage", (_call, response) => {
    tg.hooks.delete("sendMessage");
    response.writeHead(429).end(JSON.stringify({ ok: false, error_code: 429, parameters: { retry_after: 2 } }));
    return true;
  });
  message(4, "/binding");
  const lookup = db.prepare(`SELECT status,attempts FROM outbox_messages WHERE dedupe_key=
    (SELECT 'telegram:reply:'||id FROM inbox_events WHERE source_event_id='4')`);
  await wait_for_for_tests(() => lookup.get()?.attempts === 1 && lookup.get()?.status === "queued");
  core.child.kill("SIGTERM");
  assert.equal((await core.finished).status, 0);
  await f.start({ ...tg.env_for_database(f.db), TELEGRAM_ALLOWED_USER_IDS: "43" });
  tg.updates.push(telegram_message_for_tests(5, "/session", { thread: topic_id, user: 43 }));
  await delivered(/当前绑定.*demo-open/, active.id);
  await wait_for_for_tests(() => ["sent", "cancelled"].includes(String(lookup.get()?.status)));
  assert.equal([...tg.messages.values()].filter(m => /当前绑定.*demo-open/.test(String(m.text))).length, 1);
  assert.equal(lookup.get()?.status, "cancelled");
});

for (const revoked of [true, false]) {
  test(`Topic rechecks rate-limited Session replies after restart (sender ${revoked ? "revoked" : "allowed"})`, async t => {
    const tg = await create_telegram_fixture_for_tests(t);
    const f = await create_core_fixture_for_tests(t);
    const core = f.launch(tg.env_for_database(f.db), "src/bootstrap/role-process.ts");
    await wait_for_for_tests(() => core.stdout.includes('"kind":"core_ready"'));
    using db = new DatabaseSync(f.db, { readOnly: true });
    const { message, delivered, button } = topic_for_tests(tg, db);
    message(1, "/session original");
    await delivered(/请选择.*账户/u);
    const original = z.uuid().parse(db.prepare("SELECT id FROM trading_sessions").get()?.id);
    message(2, "/bind demo-open");
    button(3, await delivered(/持仓和挂单，会影响/u));
    const binding = await delivered(/已独占/u);
    const ref = z.uuid().parse(db.prepare("SELECT id FROM account_bindings").get()?.id);
    message(4, `/unbind ${ref}`);
    const unbind = await delivered(/关闭新入场/u, binding.id);

    const requests = [
      { id: 6, text: "/session accidental", thread: topic_id, reply: /已存在.*original/u },
      { id: 7, text: "/bind demo-open", thread: topic_id, reply: /持仓和挂单，会影响/u },
      { id: 8, text: "/withdraw bad", thread: topic_id, reply: /格式有误/u },
      { id: 9, text: "误发测试", thread: topic_id, reply: /消息待处理，确认暂缓。/u },
      { id: 10, text: "/session other", thread: topic_id + 1, reply: /已建立 other.*Session/u },
    ];
    const release_notice = /已释放 demo-open 第 1 代/u;
    const inbox_history = db.prepare(`SELECT id,payload_json,principal_json,processing_json,semantic_status
      FROM inbox_events WHERE CAST(source_event_id AS INTEGER) BETWEEN 6 AND 10 ORDER BY seq, id`);
    const outbox_history = db.prepare(`SELECT o.id,o.content_json,o.target_snapshot_json,o.dedupe_key FROM outbox_messages o
      JOIN inbox_events e ON o.dedupe_key IN ('telegram:reply:'||e.id,'telegram:pending:'||e.id)
      WHERE CAST(e.source_event_id AS INTEGER) BETWEEN 6 AND 10 ORDER BY CAST(e.source_event_id AS INTEGER)`);
    const reply_status = db.prepare("SELECT status,attempts FROM outbox_messages WHERE id=?");
    const release_status = db.prepare("SELECT status,attempts FROM outbox_messages WHERE dedupe_key LIKE 'binding:closed:%'");
    const rate_limited = new Set<string>();
    tg.hooks.set("sendMessage", ({ args }, response) => {
      const text = String(args.text);
      if (rate_limited.has(text) || (!release_notice.test(text) && !requests.some(r => r.reply.test(text)))) return false;
      rate_limited.add(text);
      response.writeHead(429).end(JSON.stringify({ ok: false, error_code: 429, parameters: { retry_after: 3 } }));
      return true;
    });
    button(5, unbind);
    const updates = requests.map(r => telegram_message_for_tests(r.id, r.text, { thread: r.thread }));
    tg.updates.push(...updates);
    const queued = (row: ReturnType<typeof reply_status.get>) => row?.status === "queued" && row.attempts === 1;
    await wait_for_for_tests(() => {
      const history = outbox_history.all();
      return history.length === requests.length && history.every(row => queued(reply_status.get(z.uuid().parse(row.id)))) && queued(release_status.get());
    });
    assert.equal(rate_limited.size, requests.length + 1);
    assert.equal(db.prepare("SELECT status FROM account_bindings WHERE id=?").get(ref)?.status, "closed");
    const original_inbox = inbox_history.all();
    const original_outbox = outbox_history.all();
    assert.equal(core.child.kill("SIGKILL"), true);
    assert.equal((await core.finished).signal, "SIGKILL");
    const sent_before_restart = tg.messages.size;
    const calls_before_restart = tg.calls.length;
    tg.updates.length = 0;
    tg.hooks.delete("sendMessage");

    const restarted = await f.start(revoked ? { ...tg.env_for_database(f.db), TELEGRAM_ALLOWED_USER_IDS: "43" } : tg.env_for_database(f.db));
    tg.updates.push(telegram_message_for_tests(11, "/binding", { thread: topic_id, user: 43 }));
    await delivered(/本话题当前未绑定/u);
    const terminal = (row: ReturnType<typeof reply_status.get>) => row?.status === "sent" || row?.status === "cancelled";
    await wait_for_for_tests(() => original_outbox.every(row => terminal(reply_status.get(z.uuid().parse(row.id)))));
    const released = await delivered(release_notice);
    assert.ok(String(released.args.text).includes(ref));
    const received = [...tg.messages.values()].slice(sent_before_restart).filter(m => requests.some(r => r.reply.test(String(m.text))));
    assert.equal(received.length, revoked ? 0 : requests.length, "rate-limited Session replies delivered after restart");
    const retried = tg.calls.slice(calls_before_restart).filter(c => c.method === "sendMessage" && requests.some(r => r.reply.test(String(c.args.text))));
    assert.equal(retried.length, received.length);
    for (const [index, row] of original_outbox.entries()) {
      const request = requests[index];
      assert.ok(request);
      assert.equal(reply_status.get(z.uuid().parse(row.id))?.status, revoked ? "cancelled" : "sent");
      if (revoked) continue;
      const reply = received.find(m => request.reply.test(String(m.text)));
      assert.ok(reply);
      assert.equal(reply.message_thread_id, request.thread);
      assert.equal(String(reply.chat_id), String(chat_id));
      assert.equal(reply.text, JSON.parse(String(row.content_json)).text);
      if (request.id === 7) assert.equal(markup.parse(reply.reply_markup).inline_keyboard[0]?.length, 3);
    }
    assert.deepEqual(inbox_history.all(), original_inbox);
    assert.deepEqual(outbox_history.all(), original_outbox);

    assert.equal(restarted.child.kill("SIGTERM"), true);
    assert.equal((await restarted.finished).status, 0);
    const before_replay = tg.calls.length;
    tg.updates.splice(0, tg.updates.length, ...updates);
    await f.start(tg.env_for_database(f.db));
    await wait_for_for_tests(() => tg.calls.slice(before_replay).some(c => c.method === "getUpdates" && c.args.offset === 11));
    tg.updates.push(telegram_message_for_tests(12, "/session fresh", { thread: topic_id, user: 43 }));
    const fresh = await delivered(/已存在.*original/u, Math.max(...tg.messages.keys()));
    assert.ok(String(fresh.args.text).includes(original));
    assert.match(String(fresh.args.text), /\/binding\b/u);
    assert.deepEqual(inbox_history.all(), original_inbox);
    assert.deepEqual(outbox_history.all(), original_outbox);
    assert.equal(tg.calls.slice(before_replay).filter(c => c.method === "sendMessage").length, 1);
    assert.equal(db.prepare("SELECT count(*) n FROM trading_sessions").get()?.n, 2);
  });
}

test("Topic cancels queued Session replies when their bot or Topic route changes", async t => {
  const tg = await create_telegram_fixture_for_tests(t);
  const next_bot = await create_telegram_fixture_for_tests(t, 782);
  const f = await create_core_fixture_for_tests(t);
  const core = await f.start(tg.env_for_database(f.db));
  using db = new DatabaseSync(f.db, { readOnly: true });
  const { message, delivered } = topic_for_tests(tg, db);
  message(1, "/session original");
  await delivered(/请选择.*账户/u);
  const reply = db.prepare(`SELECT o.status,o.attempts FROM inbox_events e JOIN outbox_messages o
    ON o.dedupe_key IN ('telegram:reply:'||e.id,'telegram:pending:'||e.id) WHERE e.source_event_id=?`);
  function limit_next_send(fixture: typeof tg) {
    fixture.hooks.set("sendMessage", (_call, response) => {
      fixture.hooks.delete("sendMessage");
      response.writeHead(429).end(JSON.stringify({ ok: false, error_code: 429, parameters: { retry_after: 2 } }));
      return true;
    });
  }
  async function wait_for_retry(request: string) {
    await wait_for_for_tests(() => reply.get(request)?.status === "queued" && reply.get(request)?.attempts === 1);
  }
  async function wait_for_terminal(request: string) {
    await wait_for_for_tests(() => ["sent", "cancelled"].includes(String(reply.get(request)?.status)));
    assert.equal(reply.get(request)?.status, "cancelled");
  }

  limit_next_send(tg);
  message(2, "/session duplicate");
  await wait_for_retry("2");
  assert.equal(core.child.kill("SIGTERM"), true);
  assert.equal((await core.finished).status, 0);
  const rotated = await f.start(next_bot.env_for_database(f.db));
  await wait_for_terminal("2");
  assert.equal(next_bot.calls.filter(c => c.method === "sendMessage").length, 0);
  assert.equal(next_bot.messages.size, 0);

  limit_next_send(next_bot);
  next_bot.updates.push(telegram_message_for_tests(3, "待处理文本", { thread: topic_id }));
  await wait_for_retry("3");
  assert.equal(rotated.child.kill("SIGTERM"), true);
  assert.equal((await rotated.finished).status, 0);
  const moved = topic_id + 1;
  using writer = new DatabaseSync(f.db);
  assert.equal(writer.prepare("UPDATE trading_sessions SET route_json=json_set(route_json,'$.topic.topic_id',?)")
    .run(String(moved)).changes, 1);
  const before_restart = next_bot.calls.length;
  await f.start(next_bot.env_for_database(f.db));
  await wait_for_terminal("3");
  assert.equal(next_bot.calls.slice(before_restart).filter(c => c.method === "sendMessage").length, 0);
  assert.equal(next_bot.messages.size, 0);
  next_bot.updates.push(telegram_message_for_tests(4, "/binding", { thread: moved }));
  await wait_for_for_tests(() => reply.get("4")?.status === "sent");
  const [lookup] = next_bot.messages.values();
  assert.equal(lookup?.message_thread_id, moved);
  assert.match(String(lookup?.text), /当前未绑定/u);
});

for (const state of ["closing", "active"] as const) {
  test(`Topic suppresses a rate-limited ${state} notice after release and rebinding`, async t => {
    const tg = await create_telegram_fixture_for_tests(t);
    const f = await create_core_fixture_for_tests(t);
    await using sessions = await start_session_runtime(f.db);
    const store = await open_database(f.db);
    using db = new DatabaseSync(f.db, { readOnly: true });
    const client = create_telegram_client(tg.token, tg.api_base);
    const access = { source: `telegram:${tg.token.split(":")[0]}`, chats: new Set([String(chat_id)]), users: new Set([String(user_id)]) };
    const shutdown = new AbortController();
    const loops = [poll_telegram(store, client, access, { connected: false, last_poll_at: null }, sessions, shutdown.signal),
      run_outbox(store, client, access, shutdown.signal)];
    const { message, delivered, button } = topic_for_tests(tg, db);
    const stale = state === "closing" ? /解绑处理中.*第 1 代/ : /已独占 demo-open 第 1 代/;
    const notice = db.prepare(`SELECT o.status,o.next_attempt_at,json_extract(e.processing_json,'$.result.state') state
      FROM inbox_events e JOIN outbox_messages o ON o.id=json_extract(e.processing_json,'$.message_ref')
      WHERE e.source_event_id=?`);
    const request = state === "closing" ? "6" : "3";
    let rate_limited: string | undefined;
    tg.hooks.set("sendMessage", ({ args }, response) => {
      if (!stale.test(String(args.text))) return false;
      rate_limited = String(args.text);
      tg.hooks.delete("sendMessage");
      response.writeHead(429).end(JSON.stringify({ ok: false, error_code: 429, parameters: { retry_after: 2 } }));
      return true;
    });
    try {
      message(1, "/session retry");
      message(2, "/bind demo-open");
      const first = await delivered(/持仓和挂单，会影响/);
      button(3, first);
      if (state === "closing") await delivered(/已独占 demo-open 第 1 代/);
      else await wait_for_for_tests(() => notice.get(request)?.status === "queued" && rate_limited !== undefined);
      message(4, "/binding");
      const active = await delivered(/当前绑定.*demo-open/);
      const command = String(active.args.text).match(/^\/unbind \S+$/mu);
      assert.ok(command);
      message(5, command[0]);
      button(6, await delivered(/关闭新入场/));
      await wait_for_for_tests(() => notice.get("6")?.state === "closing" && notice.get(request)?.status === "queued"
        && rate_limited !== undefined);
      const retry_at = z.int().parse(notice.get(request)?.next_attempt_at);
      if (state === "closing") {
        message(7, "/binding");
        const closing = await delivered(/仍占用（closing）/);
        assert.doesNotMatch(String(closing.args.text), /\/unbind /);
      }
      loops.push(sessions.run_unbindings(shutdown.signal));
      const released = await delivered(/已释放 demo-open 第 1 代/);
      message(8, "/bind demo-open");
      button(9, await delivered(/持仓和挂单，会影响/, released.id));
      await delivered(/已独占 demo-open 第 2 代/);
      assert.ok(Date.now() < retry_at, "the second binding must arrive before the retry");
      await wait_for_for_tests(() => Date.now() >= retry_at && ["sent", "cancelled"].includes(String(notice.get(request)?.status)));
      const late = [...tg.messages].filter(([id, args]) => id > released.id && stale.test(String(args.text)));
      assert.equal(late.length, 0, "late first-generation notices");
      assert.equal(tg.calls.filter(c => c.method === "sendMessage" && c.args.text === rate_limited).length, 1);
      assert.equal(notice.get(request)?.status, "cancelled");
      assert.equal(notice.get("3")?.state, "active");
      assert.equal(notice.get("6")?.state, "closing");
      assert.deepEqual(db.prepare("SELECT status FROM account_bindings ORDER BY binding_generation").all().map(r => r.status),
        ["closed", "active"]);
    } finally {
      shutdown.abort();
      await Promise.allSettled(loops);
      await store.close();
    }
  });
}

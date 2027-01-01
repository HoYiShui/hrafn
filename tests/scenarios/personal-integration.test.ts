import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, request } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { z } from "zod";
import { api_principal } from "../../src/adapters/http/protocol.js";
import { get_personal_messages, get_personal_turns, http_personal_input_owner, personal_context_current, personal_navigation } from "../../src/context/personal.js";
import { create_core_fixture_for_tests, reserve_port_for_tests, run_entry_for_tests, wait_for_for_tests } from "./core-fixture.js";
import { create_telegram_fixture_for_tests, telegram_message_for_tests } from "./telegram-fixture.js";

test("Personal rejects ambiguous raw request targets and caller-supplied context before recording input", async t => {
  const app = await create_core_fixture_for_tests(t);
  await app.start();
  using db = new DatabaseSync(app.db, { readOnly: true });
  // Keep dot segments intact on the wire. fetch normalizes them before sending.
  for (const [target, status, code] of [
    ["/v1/sessions/../personal/messages?limit=1", 404, "NOT_FOUND"],
    ["/v1/personal/messages?limit=1&%6cimit=2", 400, "INVALID_QUERY"],
    ["/v1/personal/messages?limit=1&before=%ZZ", 400, "INVALID_REQUEST"],
    ["/v1/personal/messages?limit=1&before=0", 400, "INVALID_QUERY"],
    ["/v1/personal/messages?limit=101", 400, "INVALID_QUERY"],
    ["/v1/personal/messages?limit=1&binding_epoch=other", 400, "INVALID_QUERY"],
    ["/v1/results/missing?scope=general&progress=1", 404, "NOT_FOUND"],
    ["/v1/results/missing?scope=general&progress=1&progress=1", 400, "INVALID_SCOPE"],
    ["/v1/results/missing?scope=general&progress=1&telegram_user_id=42", 400, "INVALID_SCOPE"],
  ] as const) {
    const req = request({ host: "127.0.0.1", port: app.port, path: target, headers: { Authorization: `Bearer ${app.token}` } });
    const pending = once(req, "response");
    req.end();
    const [response] = await pending;
    let body = "";
    for await (const chunk of response) body += chunk;
    assert.equal(response.statusCode, status, target);
    assert.deepEqual(JSON.parse(body), { schema_version: 1, error: { code } }, target);
  }
  for (const [body, code] of [
    [{ text: "private-trade", study_summary: { studies: [], more: [] } }, "INVALID_MESSAGE"],
    [{ text: "private-trade", personal_history: [] }, "INVALID_MESSAGE"],
    [{ text: "private-trade", watch_summary: { observations: [], more: false } }, "INVALID_MESSAGE"],
    [{ text: "private-trade", discussion_only: true }, "INVALID_SCOPE"],
    ['{"text":"private-trade","text":"other"}', "INVALID_JSON"],
  ] as const) {
    const response = await app.api("/v1/messages?scope=general", { method: "POST", id: randomUUID(), body });
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { schema_version: 1, error: { code } });
  }
  assert.equal(db.prepare("SELECT count(*) n FROM inbox_events WHERE source='http'").get()?.n, 0);
});

const personal = { source: "telegram:781", chat_id: "-111", user_id: "42" };
const path = "/v1/personal/messages?limit=50";
const navigation = "/v1/sessions?navigation=1";
const page = z.object({ session_ref: z.uuid(), name: z.string(), binding_epoch: z.uuid().optional(),
  next_before: z.int().nullable(), messages: z.array(z.object({ event_ref: z.uuid(), seq: z.int(), request_id: z.string(),
    text: z.string(), origin: z.literal("telegram").optional(), result: z.object({ state: z.string(), text: z.string().optional() }) })) });

test("Personal resumes only the bound sender's delivered General turn and never mirrors private replies to a group", { timeout: 45000 }, async t => {
  const app = await create_core_fixture_for_tests(t);
  const tg = await create_telegram_fixture_for_tests(t);
  const tools = { TOOL_RUNTIME_PORT: String(await reserve_port_for_tests()), TOOL_RUNTIME_TOKEN: randomUUID() };
  const env = { ...tools, ...tg.env_for_database(app.db) };
  const bound = await app.start({ ...env, HRAFN_PERSONAL_TELEGRAM: "781:-111:42" });
  using db = new DatabaseSync(app.db, { timeout: 2000 });
  const model = "synthetic-personal";
  const requests: string[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString();
    requests.push(body);
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ model, role: "assistant", type: "message", id: randomUUID(), stop_reason: "end_turn",
      usage: { input_tokens: 30, output_tokens: 10 }, content: [{ type: "text", text: `response-${requests.length}` }] }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const agent = run_entry_for_tests("src/bootstrap/main.ts", ["--roles=agent"], { ...tools, HRAFN_DB_PATH: app.db,
    TEST_MODEL: model, TEST_MODEL_KEY: randomUUID(), TEST_MODEL_URL: `http://127.0.0.1:${address.port}` });
  t.after(async () => { agent.child.kill("SIGTERM"); server.close(); server.closeAllConnections(); await agent.finished; });
  await wait_for_for_tests(() => agent.stdout.includes("agent_ready"), 8000);
  function delivered_for_tests(n: number) {
    return wait_for_for_tests(() => db.prepare(`SELECT count(*) n FROM outbox_messages WHERE status='sent'
      AND dedupe_key LIKE '%:reply:%'`).get()?.n === n, 8000);
  }
  for (const message of [telegram_message_for_tests(301, "foreign-sender", { user: 43 }),
    telegram_message_for_tests(302, "foreign-forum", { chat: -222 }), telegram_message_for_tests(303, "mine-49217")]) {
    tg.updates.push(message);
    await delivered_for_tests(message.update_id - 300);
  }
  const scope = personal_navigation(db, personal);
  assert.ok(scope && !scope.activity.running);
  const initial = page.parse(get_personal_messages.run(db, { limit: 50, personal }));
  assert.deepEqual(initial.messages.map(m => [m.text, m.origin, m.result.text]), [["mine-49217", "telegram", "response-3"]]);
  const body = { text: "desktop-only-72931" };
  const send = await app.api("/v1/messages?scope=general", { id: "personal-test", method: "POST", body });
  assert.equal(send.status, 201);
  const active = z.object({ event_ref: z.uuid() }).parse(await send.json()).event_ref;
  await delivered_for_tests(4);
  const owners = db.prepare(`SELECT e.id ${http_personal_input_owner} AND e.scope_id=?`);
  assert.deepEqual(owners.all(JSON.stringify(api_principal), scope.session_ref).map(row => row.id), [active]);
  assert.deepEqual(owners.all(JSON.stringify({ kind: "user", id: "42" }), scope.session_ref), []);
  const history = get_personal_turns(db, active, personal);
  assert.deepEqual(history, [{ event_ref: initial.messages[0]!.event_ref, seq: initial.messages[0]!.seq,
    origin: "telegram", audience: "forum", question: "mine-49217", reply: "response-3" }]);
  const context = JSON.stringify({ messages: [{ role: "user", content: JSON.stringify({ personal_history: history, active: true, input_ref: active }) }] });
  assert.ok(personal_context_current(db, active, context, personal));
  assert.ok(!personal_context_current(db, active, context, undefined));
  assert.ok(!personal_context_current(db, active, context, { ...personal, user_id: "43" }));
  assert.match(requests[3]!, /mine-49217/);
  assert.match(requests[3]!, /response-3/);
  assert.doesNotMatch(requests[3]!, /foreign-sender|foreign-forum/);
  const saved_general = JSON.parse(String(db.prepare("SELECT request_json FROM model_calls ORDER BY rowid DESC LIMIT 1").get()?.request_json));
  assert.equal(saved_general.stream, false);
  assert.deepEqual(JSON.parse(requests[3]!), { ...saved_general, stream: true });
  assert.equal(tg.calls.filter(c => c.method === "sendMessage").length, 3);
  tg.updates.push(telegram_message_for_tests(304, "back-in-forum"));
  await delivered_for_tests(5);
  assert.doesNotMatch(requests[4]!, /desktop-only|response-4|foreign-sender|foreign-forum|watch_summary|study_summary|personal_history/);
  assert.match(requests[3]!, /watch_summary/);
  assert.match(requests[4]!, /mine-49217/);
  // Hold the ordinary long poll open so an extra poll from a page read is observable.
  const held = Promise.withResolvers<void>();
  let polls = 0;
  tg.hooks.set("getUpdates", async () => {
    polls++;
    await held.promise;
    return false;
  });
  t.after(() => held.resolve());
  await wait_for_for_tests(() => polls === 1);
  const listing = z.object({ personal: z.object({ session_ref: z.uuid(), name: z.string() }), sessions: z.array(z.unknown()) });
  const nav = listing.parse(await (await app.api(navigation)).json());
  assert.deepEqual(nav, { personal: { name: "个人助手", session_ref: scope.session_ref }, sessions: [] });
  assert.equal((await app.api(path, { authorized: false })).status, 401);
  assert.equal((await app.api(`${path}&user_id=43`)).status, 400);
  assert.equal((await app.api(`/v1/sessions/${scope.session_ref}/messages?limit=10`)).status, 404);
  const first = page.parse(await (await app.api("/v1/personal/messages?limit=2")).json());
  assert.deepEqual(first.messages.map(m => m.text), [body.text, "back-in-forum"]);
  assert.equal(first.messages[0]!.result.text, "response-4");
  assert.equal(first.next_before, first.messages[0]!.seq);
  const prior = page.parse(await (await app.api(`${path}&before=${first.next_before}`)).json());
  assert.deepEqual(prior.messages, initial.messages);
  assert.ok(prior.binding_epoch && first.binding_epoch === prior.binding_epoch);
  assert.equal(prior.next_before, null);
  const tg_id = prior.messages[0]!.request_id;
  assert.equal(tg_id, `tg-${prior.messages[0]!.event_ref}`);
  for (const key of [tg_id, "-111:303"]) {
    const result = await app.api(`/v1/results/${key}?scope=general&progress=1`);
    assert.equal(result.status, 404);
    assert.deepEqual(await result.json(), { schema_version: 1, error: { code: "NOT_FOUND" } });
  }
  assert.equal(polls, 1);
  assert.equal(requests.length, 5);
  tg.hooks.delete("getUpdates");
  held.resolve();
  assert.equal((await app.api("/v1/messages?scope=general", { id: "personal-test", method: "POST", body })).status, 201);
  assert.equal(db.prepare("SELECT count(*) n FROM inbox_events WHERE source='http'").get()?.n, 1);
  bound.child.kill("SIGTERM");
  await bound.finished;
  await app.start(env);
  const revoked = page.parse(await (await app.api(path)).json());
  assert.equal(revoked.binding_epoch, undefined);
  assert.equal(revoked.session_ref, scope.session_ref);
  assert.deepEqual(revoked.messages.map(m => m.text), [body.text]);
  assert.equal(db.prepare("SELECT count(*) n FROM order_attempts").get()?.n, 0);
});

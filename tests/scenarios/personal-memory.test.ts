import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { z } from "zod";
import { api_principal } from "../../src/adapters/http/protocol.js";
import { get_saved_personal_memory, personal_context_current } from "../../src/context/personal.js";
import { list_personal_candidates } from "../../src/context/personal-memory.js";
import { personal_memory, personal_recall, personal_recall_path } from "../../src/contracts/personal-memory.js";
import { create_core_fixture_for_tests, reserve_port_for_tests, run_entry_for_tests, wait_for_for_tests } from "./core-fixture.js";
import { create_telegram_fixture_for_tests, telegram_message_for_tests } from "./telegram-fixture.js";

const path = "/v1/personal/memory";
const receipt = z.object({ record_ref: z.uuid(), revision: z.int() });
const page = personal_memory.extend({ schema_version: z.literal(1) });

test("Private trader memory follows the current revision, supporting and contrary messages, and live grants", { timeout: 45000 }, async t => {
  const app = await create_core_fixture_for_tests(t);
  const tg = await create_telegram_fixture_for_tests(t);
  const tools = { TOOL_RUNTIME_PORT: String(await reserve_port_for_tests()), TOOL_RUNTIME_TOKEN: randomUUID() };
  const socket = process.env.TEST_PERSONAL_EMBEDDING_SOCKET;
  const env = { ...tools, ...tg.env_for_database(app.db), HRAFN_PERSONAL_EMBEDDING_SOCKET: socket };
  const bound = await app.start({ ...env, HRAFN_PERSONAL_TELEGRAM: "781:-111:42" });
  using db = new DatabaseSync(app.db, { timeout: 2000 });
  const model = "synthetic-memory";
  const requests: string[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push(Buffer.concat(chunks).toString());
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ model, role: "assistant", type: "message", id: randomUUID(), stop_reason: "end_turn",
      usage: { input_tokens: 30, output_tokens: 10 }, content: [{ type: "text", text: `private-answer-${requests.length}` }] }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const agent = run_entry_for_tests("src/bootstrap/main.ts", ["--roles=agent"], { ...tools, HRAFN_DB_PATH: app.db,
    TEST_MODEL: model, TEST_MODEL_KEY: randomUUID(), TEST_MODEL_URL: `http://127.0.0.1:${address.port}` });
  t.after(async () => { agent.child.kill("SIGTERM"); server.close(); server.closeAllConnections(); await agent.finished; });
  await wait_for_for_tests(() => agent.stdout.includes("agent_ready"), 8000);
  async function ask_for_tests(text: string) {
    const reply = await app.api("/v1/messages?scope=general", { method: "POST", id: randomUUID(), body: { text } });
    const { event_ref } = z.object({ event_ref: z.uuid() }).parse(await reply.json());
    await wait_for_for_tests(() => !!db.prepare(`SELECT 1 FROM inbox_events e JOIN outbox_messages o
      ON o.id=e.processing_json->>'message_ref' WHERE e.id=? AND o.status='sent'`).get(event_ref), 8000);
    return { event_ref, request: requests.at(-1)! };
  }
  async function edit_for_tests(body: object, status = 200) {
    const response = await app.api(path, { method: "POST", body });
    assert.equal(response.status, status);
    return response.json();
  }
  async function search_for_tests(q = "") {
    return page.parse(await (await app.api(path + q)).json());
  }
  async function recall_for_tests(q: string, limit = 20) {
    const response = await app.api(`${personal_recall_path}?${new URLSearchParams({ q, limit: String(limit) })}`);
    assert.equal(response.status, 200, await response.clone().text());
    return personal_recall.extend({ schema_version: z.literal(1) }).parse(await response.json());
  }
  const insert = db.prepare(`INSERT INTO inbox_events(id,scope_id,source,source_event_id,kind,seq,payload_json,principal_json,
    schema_version,received_at,semantic_status,processing_json,processed_at)
    VALUES (?,?, 'http',?,'user_message',?,?,?,1,1000,'processed','{"kind":"session"}',1000)`);
  for (const text of ["BTC breakout plan", "BTC failed breakout"]) {
    const response = await app.api("/v1/sessions", { method: "POST", id: randomUUID(), body: { name: text } });
    const { session_ref } = z.object({ session_ref: z.uuid() }).parse(await response.json());
    const scope = String(db.prepare("SELECT id FROM conversation_scopes WHERE session_id=?").get(session_ref)?.id);
    const seq = Number(db.prepare("SELECT coalesce(max(seq),0) n FROM inbox_events WHERE scope_id=?").get(scope)?.n);
    insert.run(randomUUID(), scope, randomUUID(), seq + 1, JSON.stringify({ text }), JSON.stringify(api_principal));
    insert.run(randomUUID(), scope, randomUUID(), seq + 2, '{"text":"BTC foreign"}', '{"kind":"user","id":"foreign"}');
  }
  assert.equal((await app.api(path, { authorized: false })).status, 401);
  assert.equal((await app.api(`${personal_recall_path}?q=BTC`, { authorized: false })).status, 401);
  for (const suffix of ["", "?q=", "?q=BTC&q=other", "?q=BTC&user_id=42", "?q=BTC&limit=51"]) {
    assert.equal((await app.api(personal_recall_path + suffix)).status, 400);
  }
  assert.equal((await app.api(`${path}?q=BTC&q=other`)).status, 400);
  assert.equal((await app.api(`${path}?user_id=42`)).status, 400);
  const { records } = await search_for_tests("?q=btc");
  assert.equal(records.length, 2);
  assert.equal(new Set(records.map(item => item.session_ref)).size, 2);
  assert.ok((await search_for_tests("?limit=1")).more);
  const source = records.find(item => item.text.includes("plan"))!;
  const contrary = records.find(item => item.text.includes("failed"))!;
  const create = { action: "create", kind: "inference", text: "always-breakout", source_refs: [source.event_ref],
    counterexample_refs: [contrary.event_ref] };
  await edit_for_tests({ ...create, counterexample_refs: [randomUUID()] }, 404);
  const first = receipt.parse(await edit_for_tests(create));
  const lexical = await recall_for_tests("btc");
  assert.deepEqual(new Set(lexical.records.filter(item => item.matches.includes("literal")).map(item => item.event_ref)),
    new Set([source.event_ref, contrary.event_ref]));
  assert.doesNotMatch(JSON.stringify(lexical), /BTC foreign/);
  const inference = lexical.memories.find(item => item.record_ref === first.record_ref)!;
  assert.ok(inference.matches.includes("source") && inference.matches.includes("counterexample"));
  assert.equal(inference.sources[0]?.event_ref, source.event_ref);
  assert.equal(inference.counterexamples[0]?.event_ref, contrary.event_ref);
  for (const item of [...inference.sources, ...inference.counterexamples]) {
    assert.deepEqual(await (await app.api(item.source_path)).json(), { schema_version: 1,
      ...records.find(record => record.event_ref === item.event_ref) });
  }
  assert.ok((await recall_for_tests("btc", 1)).more);
  const before = await ask_for_tests("BTC 成交了吗？");
  assert.match(before.request, /always-breakout/);
  assert.match(before.request, /BTC failed breakout/);
  assert.match(before.request, /execution as unknown/);
  assert.doesNotMatch(before.request, /BTC foreign/);
  const replace = { action: "replace", record_ref: first.record_ref, expected_revision: 1, kind: "judgment", text: "wait-for-close" };
  const next = receipt.parse(await edit_for_tests(replace));
  assert.equal(next.revision, 2);
  await edit_for_tests(replace, 409);
  const revision = await recall_for_tests("BTC failed");
  assert.ok(revision.memories.some(item => item.record_ref === next.record_ref && item.revision === 2
    && item.matches.includes("counterexample") && item.text === "wait-for-close"));
  assert.doesNotMatch(JSON.stringify(revision), /always-breakout/);
  assert.ok(!personal_context_current(db, before.event_ref, before.request));
  const item = (await search_for_tests("?q=wait-for-close")).memories[0]!;
  assert.deepEqual(item.sources, [source]);
  assert.deepEqual(item.counterexamples, [contrary]);
  const corrected = await ask_for_tests("BTC 复查");
  assert.match(corrected.request, /wait-for-close/);
  assert.doesNotMatch(corrected.request, /always-breakout|private-answer-1/);
  await edit_for_tests({ action: "delete", record_ref: next.record_ref, expected_revision: 2 });
  assert.deepEqual((await search_for_tests()).memories, []);
  const deleted = await recall_for_tests("BTC failed");
  assert.deepEqual(deleted.memories, []);
  assert.ok(deleted.records.some(item => item.event_ref === contrary.event_ref));
  assert.doesNotMatch((await ask_for_tests("BTC 复查")).request, /wait-for-close|always-breakout|private-answer-2/);
  tg.updates.push(telegram_message_for_tests(301, "forum-only-signal"));
  await wait_for_for_tests(() => tg.calls.some(call => call.method === "sendMessage"), 8000);
  assert.doesNotMatch(requests.at(-1)!, /personal_memory|BTC failed|private-answer-3/);
  const forum = (await search_for_tests("?q=forum-only")).records[0]!;
  assert.equal(forum.origin, "telegram");
  const forum_url = `${path}/source?event_ref=${forum.event_ref}`;
  assert.equal((await app.api(forum_url, { authorized: false })).status, 401);
  assert.equal((await app.api(forum_url)).status, 200);
  assert.equal((await app.api(`${forum_url}&event_ref=${forum.event_ref}`)).status, 400);
  const linked = { action: "create", kind: "preference", text: "paired-preference", source_refs: [forum.event_ref] };
  await edit_for_tests(linked);
  const forum_hit = await recall_for_tests("forum-only-signal");
  assert.equal(forum_hit.records.find(item => item.event_ref === forum.event_ref)?.source_path, forum_url);
  assert.ok(forum_hit.memories.some(item => item.text === "paired-preference" && item.matches.includes("source")));
  tg.updates.push(telegram_message_for_tests(302, "偏好"));
  await wait_for_for_tests(() => tg.calls.filter(call => call.method === "sendMessage").length === 2, 8000);
  assert.doesNotMatch(requests.at(-1)!, /personal_memory|paired-preference|private-answer-3/);
  const paired = await ask_for_tests("偏好");
  assert.match(paired.request, /paired-preference/);
  assert.ok(!personal_context_current(db, paired.event_ref, paired.request));
  bound.child.kill("SIGTERM");
  await bound.finished;
  await app.start(env);
  assert.equal((await app.api(forum_url)).status, 404);
  assert.doesNotMatch(JSON.stringify(await recall_for_tests("forum-only-signal")), /forum-only-signal|paired-preference/);
  const candidates = list_personal_candidates(db, paired.event_ref)!;
  assert.ok(candidates.candidates.some(item => item.ref === source.event_ref));
  assert.doesNotMatch(JSON.stringify(candidates), /BTC foreign|forum-only-signal|paired-preference|always-breakout|wait-for-close/);
  assert.deepEqual((await search_for_tests()).memories, []);
  assert.deepEqual((await search_for_tests("?q=forum-only")).records, []);
  await edit_for_tests(linked, 404);
  assert.doesNotMatch((await ask_for_tests("偏好")).request, /paired-preference|forum-only-signal|private-answer-6/);
  await edit_for_tests({ action: "create", kind: "judgment", text: "SOL wait-for-confirmation" });
  for (let i = 0; i < 6; i++) await edit_for_tests({ action: "create", kind: "preference", text: `note-${i}` });
  const recalled = await ask_for_tests("SOL 成交了吗？");
  assert.match(recalled.request, /SOL wait-for-confirmation/);
  assert.match(recalled.request, /execution as unknown/);
  assert.deepEqual((await search_for_tests("?q=SOL")).records.map(item => item.text), ["SOL 成交了吗？"]);
  assert.doesNotMatch(recalled.request, /entry_review/);
  assert.ok(source.session_ref);
  const session_url = `/v1/sessions/${source.session_ref}`;
  const proposal = await app.api(session_url, { method: "POST", id: randomUUID(), body: { kind: "arrangement",
    arrangement: { judgment: "我等15m收盘确认再入场", capital: "fixed", risk: "limited" } } });
  const { approve } = z.object({ approve: z.looseObject({}) }).parse(await proposal.json());
  assert.equal((await app.api(session_url, { method: "POST", id: randomUUID(), body: approve })).status, 200);
  const stats = await ask_for_tests("最近三个月说等收盘确认的交易有多少实际提前进场");
  assert.match(stats.request, /entry_review/);
  assert.match(stats.request, /evaluated\\?":0/);
  assert.match(stats.request, /unlinked_commitment/);
  assert.match(stats.request, /我等15m收盘确认再入场/);
  assert.doesNotMatch((await ask_for_tests("今日天气")).request, /entry_review/);
  const originals = ["开仓比计划早了十分钟", "本次按计划准时开仓，没有抢跑"];
  const refs: string[] = [];
  for (const [i, session_ref] of [source.session_ref, contrary.session_ref].entries()) {
    const response = await app.api(`/v1/messages?scope=session:${session_ref}`, {
      method: "POST", id: randomUUID(), body: { text: originals[i] } });
    const { event_ref } = z.object({ event_ref: z.uuid() }).parse(await response.json());
    refs.push(event_ref);
    await wait_for_for_tests(() => db.prepare("SELECT semantic_status FROM inbox_events WHERE id=?").get(event_ref)?.semantic_status === "processed", 8000);
  }
  const query = "我常提前入场吗？";
  assert.ok(originals.every(text => ![...query].some(char => text.includes(char))));
  const recall = await recall_for_tests(query);
  assert.equal(recall.retrieval, socket ? "literal_and_sentence_embedding" : "literal");
  assert.deepEqual(recall.records.filter(item => refs.includes(item.event_ref)).map(item => item.event_ref).sort(),
    socket ? [...refs].sort() : []);
  if (socket) {
    for (const [i, ref] of refs.entries()) {
      const hit = recall.records.find(item => item.event_ref === ref)!;
      assert.deepEqual(hit.matches, ["semantic"]);
      assert.equal(hit.session_ref, [source.session_ref, contrary.session_ref][i]);
      assert.deepEqual(await (await app.api(hit.source_path)).json(), { schema_version: 1, event_ref: ref,
        session_ref: hit.session_ref, origin: "http", text: originals[i], received_at_ms: hit.received_at_ms, partial: false });
    }
  }
  const result = await ask_for_tests(query);
  const snapshot = get_saved_personal_memory(result.request)!;
  assert.equal(snapshot.retrieval, socket ? "literal_and_sentence_embedding" : "literal");
  assert.deepEqual(snapshot.records.filter(row => refs.includes(row.event_ref)).map(row => row.text).sort(), socket ? [...originals].sort() : []);
  assert.doesNotMatch(result.request, /BTC foreign|forum-only-signal|paired-preference|always-breakout|wait-for-close/);
  if (socket) {
    for (const [i, ref] of refs.entries()) {
      const row = snapshot.records.find(item => item.event_ref === ref)!;
      assert.equal(row.session_ref, [source.session_ref, contrary.session_ref][i]);
      assert.equal(row.text, originals[i]);
      assert.equal(row.partial, false);
    }
    assert.ok(personal_context_current(db, result.event_ref, result.request));
    assert.ok(!personal_context_current(db, result.event_ref, result.request.replace(originals[0]!, "fabricated")));
  }
  const long_text = "原始交易记录".repeat(100) + "未截断的尾注 [Ä.X]";
  const scope = db.prepare("SELECT id FROM conversation_scopes WHERE session_id=?").get(source.session_ref)!.id!;
  const seq = Number(db.prepare("SELECT max(seq) n FROM inbox_events WHERE scope_id=?").get(scope)?.n);
  const long_ref = randomUUID();
  insert.run(long_ref, scope, randomUUID(), seq + 1, JSON.stringify({ text: long_text }), JSON.stringify(api_principal));
  assert.equal((await search_for_tests("?q=原始交易记录")).records[0]?.partial, true);
  const tail_hit = (await recall_for_tests("未截断的尾注 [ä.x]")).records.find(item => item.event_ref === long_ref)!;
  assert.ok(tail_hit.matches.includes("literal"));
  assert.equal(tail_hit.partial, true);
  assert.ok(tail_hit.text.endsWith("未截断的尾注 [Ä.X]"));
  const full = await app.api(tail_hit.source_path);
  assert.deepEqual(z.object({ text: z.string(), partial: z.boolean() }).parse(await full.json()), { text: long_text, partial: false });
  const timed = receipt.parse(await edit_for_tests({ ...create, text: "temporary-attribution", expires_at_ms: Date.now() + 30000 }));
  const timed_input = await ask_for_tests("temporary-attribution");
  assert.match(timed_input.request, /temporary-attribution/);
  assert.ok(personal_context_current(db, timed_input.event_ref, timed_input.request));
  const future = Date.now() + 60000;
  const clock = t.mock.method(Date, "now", () => future);
  assert.ok(!personal_context_current(db, timed_input.event_ref, timed_input.request));
  clock.mock.restore();
  await edit_for_tests({ ...replace, record_ref: timed.record_ref, text: "expired-attribution", expires_at_ms: 1 });
  assert.deepEqual((await search_for_tests("?q=expired-attribution")).memories, []);
  assert.doesNotMatch((await ask_for_tests("BTC 复查")).request, /expired-attribution/);
  assert.equal(db.prepare("SELECT count(*) n FROM order_attempts").get()?.n, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM fills").get()?.n, 0);
});

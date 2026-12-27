import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { z } from "zod";
import { api_principal } from "../../src/adapters/http/protocol.js";
import { get_saved_personal_memory, personal_context_current } from "../../src/context/personal.js";
import { completion } from "../../src/contracts/general.js";
import { get_active_envelope } from "../../src/contracts/personal.js";
import { list_personal_candidates } from "../../src/context/personal-memory.js";
import { personal_memory, personal_recall, personal_recall_path } from "../../src/contracts/personal-memory.js";
import { create_core_fixture_for_tests, reserve_port_for_tests, run_entry_for_tests, wait_for_for_tests } from "./core-fixture.js";
import { entry_exception, entry_query, entry_recap, start_recall_ranker_for_tests } from "./recall-fixture.js";
import { create_telegram_fixture_for_tests, telegram_message_for_tests } from "./telegram-fixture.js";

const path = "/v1/personal/memory";
const receipt = z.object({ record_ref: z.uuid(), revision: z.int() });
const page = personal_memory.extend({ schema_version: z.literal(1) });

test("Private trader memory follows the current revision, supporting and contrary messages, and live grants", { timeout: 45000 }, async t => {
  const app = await create_core_fixture_for_tests(t);
  const tg = await create_telegram_fixture_for_tests(t);
  const tools = { TOOL_RUNTIME_PORT: String(await reserve_port_for_tests()), TOOL_RUNTIME_TOKEN: randomUUID() };
  const socket = process.env.TEST_PERSONAL_EMBEDDING_SOCKET;
  const partial_query = "查找遵守约定的特例";
  const ranker = socket ?? await start_recall_ranker_for_tests(t, (q, text) => q === partial_query && text === entry_exception ? 0.56 : null);
  const env = { ...tools, ...tg.env_for_database(app.db), HRAFN_PERSONAL_EMBEDDING_SOCKET: ranker };
  const bound = await app.start({ ...env, HRAFN_PERSONAL_TELEGRAM: "781:-111:42" });
  using db = new DatabaseSync(app.db, { timeout: 2000 });
  const model = "synthetic-memory";
  const requests: string[] = [];
  const actions = new Map<string, z.infer<typeof completion>>();
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const request = Buffer.concat(chunks).toString();
    requests.push(request);
    const active = z.object({ text: z.string() }).safeParse(get_active_envelope(request));
    const action = active.success && actions.get(active.data.text);
    const content = action
      ? [{ type: "tool_use", id: randomUUID(), name: "record_general_input_processing", input: action }]
      : [{ type: "text", text: `private-answer-${requests.length}` }];
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ model, role: "assistant", type: "message", id: randomUUID(), stop_reason: action ? "tool_use" : "end_turn",
      usage: { input_tokens: 30, output_tokens: 10 }, content }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const agent = run_entry_for_tests("src/bootstrap/main.ts", ["--roles=agent"], { ...tools, HRAFN_DB_PATH: app.db,
    TEST_MODEL: model, TEST_MODEL_KEY: randomUUID(), TEST_MODEL_URL: `http://127.0.0.1:${address.port}` });
  t.after(async () => { agent.child.kill("SIGTERM"); server.close(); server.closeAllConnections(); await agent.finished; });
  await wait_for_for_tests(() => agent.stdout.includes("agent_ready"), 8000);
  async function ask_for_tests(text: string, denied = false) {
    const reply = await app.api("/v1/messages?scope=general", { method: "POST", id: randomUUID(), body: { text } });
    const { event_ref } = z.object({ event_ref: z.uuid() }).parse(await reply.json());
    const result = db.prepare(`SELECT e.run_id, r.status, r.error_json->>'$.kind' error, e.processing_json->'memory' memory,
        o.content_json->>'$.text' answer FROM inbox_events e JOIN agent_runs r ON r.id=e.run_id
      LEFT JOIN outbox_messages o ON o.id=e.processing_json->>'message_ref' AND o.status='sent' WHERE e.id=?`);
    await wait_for_for_tests(() => result.get(event_ref)?.status === (denied ? "failed" : "succeeded"), 8000);
    const row = result.get(event_ref)!;
    if (denied) {
      assert.equal(row.error, "access_denied");
      assert.equal(row.answer, null);
    } else assert.equal(typeof row.answer, "string");
    const request = requests.find(value => z.object({ input_ref: z.literal(event_ref) }).safeParse(get_active_envelope(value)).success);
    assert.ok(request);
    return { event_ref, request, run_ref: row.run_id, memory: row.memory, answer: row.answer };
  }
  function edit_in_chat_for_tests(text: string, edit: Extract<z.infer<typeof completion>["outcome"],
    { kind: "personal_memory_edit" }>["edit"], quote = text) {
    actions.set(text, { basis: "Explicit user request about the saved note", outcome: { kind: "personal_memory_edit", edit, quote,
      reply: { content: edit.action === "replace" ? "已纠正这条记忆，保留来源和反例。" : "已删除这条记忆，原始消息保留。" } } });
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
    const input = await app.api(`/v1/messages?scope=session:${session_ref}`, { method: "POST", id: randomUUID(), body: { text } });
    const { event_ref } = z.object({ event_ref: z.uuid() }).parse(await input.json());
    await wait_for_for_tests(() => db.prepare("SELECT semantic_status FROM inbox_events WHERE id=?").get(event_ref)?.semantic_status === "processed", 8000);
    const scope = String(db.prepare("SELECT id FROM conversation_scopes WHERE session_id=?").get(session_ref)?.id);
    const seq = Number(db.prepare("SELECT max(seq) n FROM inbox_events WHERE scope_id=?").get(scope)?.n);
    insert.run(randomUUID(), scope, randomUUID(), seq + 1, '{"text":"BTC foreign"}', '{"kind":"user","id":"foreign"}');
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
  const replace = { action: "replace", record_ref: first.record_ref, expected_revision: 1, kind: "judgment", text: "BTC wait-for-close applies to this decision only" } as const;
  const correction = "更正那条 BTC 记忆：只有这次等收盘确认，这是一次例外。";
  const quote = "只有这次等收盘确认，这是一次例外。";
  edit_in_chat_for_tests(correction, replace, quote);
  const saved = await ask_for_tests(correction);
  assert.match(saved.answer as string, /已纠正/);
  assert.match(saved.request, /always-breakout/);
  assert.match(JSON.parse(saved.request).system, /one-time exception.*lasting preference/);
  assert.match(JSON.stringify(JSON.parse(saved.request).tools), /personal_memory_edit.*Verbatim words/);
  const next = receipt.parse(JSON.parse(String(saved.memory)));
  assert.equal(next.revision, 2);
  const mutation = db.prepare(`SELECT status, args_json->>'$.outcome.quote' quote FROM tool_calls WHERE input_id=? AND tool_name='record_general_input_processing'`).get(saved.event_ref);
  assert.deepEqual({ ...mutation }, { status: "succeeded", quote });
  await edit_for_tests(replace, 409);
  const stale = "请把 BTC 记忆改成旧版本。";
  edit_in_chat_for_tests(stale, replace);
  assert.equal((await ask_for_tests(stale, true)).memory, null);
  const revision = await recall_for_tests("BTC failed");
  const revised = revision.memories.find(item => item.record_ref === next.record_ref);
  assert.ok(revised?.correction);
  assert.ok(revised.matches.includes("counterexample"));
  assert.equal(revised.revision, 2);
  assert.equal(revised.text, replace.text);
  assert.equal(revised.correction?.text, quote);
  assert.equal(revised.correction.partial, true);
  assert.equal(revised.correction.event_ref, saved.event_ref);
  const original = await app.api(revised.correction.source_path);
  assert.deepEqual(z.object({ text: z.string(), partial: z.boolean() }).parse(await original.json()), { text: correction, partial: false });
  assert.doesNotMatch(JSON.stringify(revision), /always-breakout/);
  assert.ok(!personal_context_current(db, before.event_ref, before.request));
  const item = (await search_for_tests("?q=wait-for-close")).memories[0]!;
  assert.equal(item.kind, "judgment");
  assert.deepEqual(item.sources, [source]);
  assert.deepEqual(item.counterexamples, [contrary]);
  const corrected = await ask_for_tests("BTC 复查");
  assert.equal(get_saved_personal_memory(corrected.request)?.memories[0]?.record_ref, next.record_ref);
  assert.match(corrected.request, /wait-for-close/);
  assert.doesNotMatch(corrected.request, /always-breakout/);
  assert.ok(!corrected.request.includes(String(before.answer)));
  assert.equal(new Set([before.run_ref, saved.run_ref, corrected.run_ref]).size, 3);
  const remove = "请删除这条 BTC 记忆，保留原始消息。";
  const deletion = { action: "delete", record_ref: next.record_ref, expected_revision: 2 } as const;
  const fabricated = "BTC 那条记忆可以查到吗？";
  edit_in_chat_for_tests(fabricated, deletion, remove);
  assert.equal((await ask_for_tests(fabricated, true)).memory, null);
  edit_in_chat_for_tests(remove, deletion);
  const removed = await ask_for_tests(remove);
  assert.equal(receipt.parse(JSON.parse(String(removed.memory))).revision, 3);
  assert.match(removed.answer as string, /已删除/);
  assert.deepEqual((await search_for_tests()).memories, []);
  const deleted = await recall_for_tests("BTC failed");
  assert.deepEqual(deleted.memories, []);
  assert.ok(deleted.records.some(item => item.event_ref === contrary.event_ref));
  assert.equal((await app.api(`${path}/source?event_ref=${source.event_ref}`)).status, 200);
  assert.equal((await app.api(revised.correction.source_path)).status, 200);
  const after_delete = await ask_for_tests("BTC 复查");
  assert.doesNotMatch(after_delete.request, /wait-for-close|always-breakout/);
  assert.ok(!after_delete.request.includes(String(corrected.answer)));
  const empty = await ask_for_tests("只看有效记忆还有几条");
  assert.deepEqual(get_saved_personal_memory(empty.request)?.memories, []);
  assert.match(empty.request, /zero currently readable active saved notes/);
  assert.doesNotMatch(empty.request, /personal_memory_edit|wait-for-close|always-breakout/);
  tg.updates.push(telegram_message_for_tests(301, "forum-only-signal"));
  await wait_for_for_tests(() => tg.calls.some(call => call.method === "sendMessage"), 8000);
  assert.doesNotMatch(requests.at(-1)!, /personal_memory|personal_memory_edit|BTC failed/);
  assert.ok(!requests.at(-1)!.includes(String(after_delete.answer)));
  const forum = (await search_for_tests("?q=forum-only")).records[0]!;
  assert.equal(forum.origin, "telegram");
  const forum_url = `${path}/source?event_ref=${forum.event_ref}`;
  assert.equal((await app.api(forum_url, { authorized: false })).status, 401);
  assert.equal((await app.api(forum_url)).status, 200);
  assert.equal((await app.api(`${forum_url}&event_ref=${forum.event_ref}`)).status, 400);
  const linked = { action: "create", kind: "preference", text: "paired-preference", source_refs: [forum.event_ref] };
  const linked_note = receipt.parse(await edit_for_tests(linked));
  const forum_hit = await recall_for_tests("forum-only-signal");
  assert.equal(forum_hit.records.find(item => item.event_ref === forum.event_ref)?.source_path, forum_url);
  assert.ok(forum_hit.memories.some(item => item.text === "paired-preference" && item.matches.includes("source")));
  tg.updates.push(telegram_message_for_tests(302, "偏好"));
  await wait_for_for_tests(() => tg.calls.filter(call => call.method === "sendMessage").length === 2, 8000);
  assert.doesNotMatch(requests.at(-1)!, /personal_memory|personal_memory_edit|paired-preference/);
  const paired_text = "更正论坛引用的那条偏好，它只描述我当时的判断。";
  edit_in_chat_for_tests(paired_text, { action: "replace", record_ref: linked_note.record_ref, expected_revision: 1,
    kind: "judgment", text: "paired-revised-judgment" });
  const paired_edit = await ask_for_tests(paired_text);
  const paired_revision = receipt.parse(JSON.parse(String(paired_edit.memory)));
  const paired = await ask_for_tests("偏好");
  assert.match(paired.request, /paired-revised-judgment/);
  assert.match(paired.request, /forum-only-signal/);
  assert.equal(get_saved_personal_memory(paired.request)?.memories[0]?.record_ref, paired_revision.record_ref);
  assert.ok(personal_context_current(db, paired.event_ref, paired.request, { source: "telegram:781", chat_id: "-111", user_id: "42" }));
  bound.child.kill("SIGTERM");
  await bound.finished;
  await app.start(env);
  assert.ok(!personal_context_current(db, paired.event_ref, paired.request));
  assert.equal((await app.api(forum_url)).status, 404);
  assert.doesNotMatch(JSON.stringify(await recall_for_tests("forum-only-signal")), /forum-only-signal|paired-preference|paired-revised-judgment/);
  assert.deepEqual((await recall_for_tests("paired-revised-judgment")).memories, []);
  const candidates = list_personal_candidates(db, paired.event_ref)!;
  assert.ok(candidates.candidates.some(item => item.ref === source.event_ref));
  assert.doesNotMatch(JSON.stringify(candidates), /BTC foreign|forum-only-signal|paired-preference|paired-revised-judgment|always-breakout|wait-for-close/);
  assert.deepEqual((await search_for_tests()).memories, []);
  assert.deepEqual((await search_for_tests("?q=forum-only")).records, []);
  await edit_for_tests(linked, 404);
  const after_revoke = await ask_for_tests("偏好");
  assert.doesNotMatch(after_revoke.request, /paired-preference|paired-revised-judgment|forum-only-signal/);
  assert.ok(!after_revoke.request.includes(String(paired.answer)));
  assert.equal((await app.api(`${path}/source?event_ref=${paired_edit.event_ref}`)).status, 200);
  assert.equal((await app.api(`${path}/source?event_ref=${contrary.event_ref}`)).status, 200);
  const revoked_edit = "删除论坛来源的那条记忆。";
  edit_in_chat_for_tests(revoked_edit, { action: "delete", record_ref: paired_revision.record_ref, expected_revision: 2 });
  assert.equal((await ask_for_tests(revoked_edit, true)).memory, null);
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
  const excerpts = ["开仓比计划早了十分钟", entry_exception];
  const originals = [excerpts[0]!, entry_recap];
  const refs: string[] = [];
  for (const [i, session_ref] of [source.session_ref, contrary.session_ref].entries()) {
    const response = await app.api(`/v1/messages?scope=session:${session_ref}`, {
      method: "POST", id: randomUUID(), body: { text: originals[i] } });
    const { event_ref } = z.object({ event_ref: z.uuid() }).parse(await response.json());
    refs.push(event_ref);
    await wait_for_for_tests(() => db.prepare("SELECT semantic_status FROM inbox_events WHERE id=?").get(event_ref)?.semantic_status === "processed", 8000);
  }
  assert.ok(originals.every(text => ![...entry_query].some(char => text.includes(char))));
  assert.ok(entry_recap.indexOf(entry_exception) > 960);
  const recall = await recall_for_tests(entry_query);
  assert.equal(recall.retrieval, socket ? "literal_and_sentence_embedding" : "literal");
  assert.deepEqual(recall.records.filter(item => refs.includes(item.event_ref)).map(item => item.event_ref).sort(),
    socket ? [...refs].sort() : []);
  if (socket) {
    for (const [i, ref] of refs.entries()) {
      const hit = recall.records.find(item => item.event_ref === ref)!;
      assert.deepEqual(hit.matches, ["semantic"]);
      assert.equal(hit.session_ref, [source.session_ref, contrary.session_ref][i]);
      assert.equal(hit.text, excerpts[i]);
      assert.equal(hit.partial, i === 1);
      assert.deepEqual(await (await app.api(hit.source_path)).json(), { schema_version: 1, event_ref: ref,
        session_ref: hit.session_ref, origin: "http", text: originals[i], received_at_ms: hit.received_at_ms, partial: false });
    }
  }
  const result = await ask_for_tests(entry_query);
  const snapshot = get_saved_personal_memory(result.request)!;
  assert.equal(snapshot.entry_review?.evaluated, 0);
  assert.equal(snapshot.entry_review.counts.early, 0);
  assert.ok(snapshot.entry_review.cases.some(item => item.reason === "unlinked_commitment" && item.episode_ref === null));
  assert.match(result.request, /If evaluated is zero, frequency is unknown/);
  assert.match(result.request, /Never use retrieved samples as a frequency denominator/);
  assert.equal(snapshot.retrieval, socket ? "literal_and_sentence_embedding" : "literal");
  if (!socket) {
    assert.equal(snapshot.coverage?.scoring, "unavailable");
    const request = (await ask_for_tests(partial_query)).request;
    const partial = get_saved_personal_memory(request)!;
    assert.match(request, /Some readable candidates were unscored/);
    assert.doesNotMatch(request, /No semantic scores were available/);
    assert.match(result.request, /No semantic scores were available/);
    assert.equal(partial.coverage?.scoring, "partial");
    assert.equal(partial.more, true);
    assert.deepEqual(partial.records.filter(row => refs.includes(row.event_ref)).map(row => [row.text, row.partial]), [[entry_exception, true]]);
  }
  assert.deepEqual(snapshot.records.filter(row => refs.includes(row.event_ref)).map(row => row.text).sort(), socket ? [...excerpts].sort() : []);
  assert.doesNotMatch(result.request, /BTC foreign|forum-only-signal|paired-preference|always-breakout|wait-for-close/);
  if (socket) {
    for (const [i, ref] of refs.entries()) {
      const row = snapshot.records.find(item => item.event_ref === ref)!;
      assert.equal(row.session_ref, [source.session_ref, contrary.session_ref][i]);
      assert.equal(row.text, excerpts[i]);
      assert.equal(row.partial, i === 1);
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
  const expires_at_ms = Date.now() + 30000;
  const timed = receipt.parse(await edit_for_tests({ ...create, text: "temporary-attribution", expires_at_ms }));
  const listed = (await search_for_tests("?q=temporary-attribution")).memories[0]!;
  const timed_recall = (await recall_for_tests("temporary-attribution")).memories[0]!;
  assert.equal(listed.record_ref, timed.record_ref);
  assert.equal(listed.expires_at_ms, expires_at_ms);
  assert.equal(timed_recall.expires_at_ms, expires_at_ms);
  assert.equal(timed_recall.created_at_ms, listed.created_at_ms);
  assert.ok(listed.created_at_ms > 0 && listed.created_at_ms < expires_at_ms);
  const timed_input = await ask_for_tests("temporary-attribution");
  assert.match(timed_input.request, /temporary-attribution/);
  assert.ok(personal_context_current(db, timed_input.event_ref, timed_input.request));
  const future = Date.now() + 60000;
  const clock = t.mock.method(Date, "now", () => future);
  assert.ok(!personal_context_current(db, timed_input.event_ref, timed_input.request));
  clock.mock.restore();
  await edit_for_tests({ ...replace, record_ref: timed.record_ref, text: "expired-attribution", expires_at_ms: 1 });
  assert.deepEqual((await search_for_tests("?q=expired-attribution")).memories, []);
  assert.deepEqual((await recall_for_tests("expired-attribution")).memories, []);
  assert.doesNotMatch((await ask_for_tests("BTC 复查")).request, /expired-attribution/);
  assert.equal(db.prepare("SELECT count(*) n FROM order_attempts").get()?.n, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM fills").get()?.n, 0);
});

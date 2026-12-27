import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmodSync, mkdtempSync, rmdirSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { z } from "zod";
import { api_principal, discussion_input_prefix } from "../../src/adapters/http/protocol.js";
import { personal_recall, personal_recall_path, personal_source_path } from "../../src/contracts/personal-memory.js";
import { telegram_config_path, telegram_config_preview, telegram_config_receipt } from "../../src/contracts/telegram-config.js";
import { create_core_fixture_for_tests, wait_for_for_tests } from "./core-fixture.js";
import { entry_exception, entry_recap } from "./recall-fixture.js";
import { chat_id, create_telegram_fixture_for_tests, topic_id, user_id } from "./telegram-fixture.js";

const recall_page = personal_recall.extend({ schema_version: z.literal(1) });

test("HTTP recall reopens ranked evidence after in-flight corrections and revocation", { timeout: 30000 }, async t => {
  const app = await create_core_fixture_for_tests(t);
  const telegram = await create_telegram_fixture_for_tests(t);
  const admin = randomUUID();
  const directory = mkdtempSync("/tmp/hrafn-recall-");
  const path = join(directory, "rank");
  const clients = new Set<Socket>();
  const requests: { client: Socket; texts: string[] }[] = [];
  // Hold the score reply so writes land between candidate selection and the final read.
  const ranker = createServer({ allowHalfOpen: true }, client => {
    clients.add(client);
    let body = "";
    client.setEncoding("utf8").on("data", chunk => { body += chunk; });
    client.on("end", () => { requests.push({ client, texts: JSON.parse(body) }); });
    client.on("close", () => clients.delete(client));
    client.on("error", () => client.destroy());
  });
  ranker.listen(path);
  await once(ranker, "listening");
  chmodSync(path, 0o600);
  t.after(async () => {
    for (const client of clients) client.destroy();
    await new Promise<void>(resolve => ranker.close(() => resolve()));
    rmdirSync(directory);
  });
  const core = app.launch({ ...telegram.env_for_database(app.db), CONFIG_AUTH_TOKEN: admin,
    HRAFN_PERSONAL_TELEGRAM: `781:${chat_id}:${user_id}`, HRAFN_PERSONAL_EMBEDDING_SOCKET: path });
  await Promise.race([
    wait_for_for_tests(() => core.stdout.includes('"kind":"core_ready"'), 15000),
    core.finished.then(result => assert.fail(`Core exited before readiness (${result.status}): ${result.stdout}${result.stderr}`)),
  ]);
  using db = new DatabaseSync(app.db, { timeout: 1000 });
  const session_response = await app.api("/v1/sessions", { method: "POST", id: randomUUID(), body: { name: "Recall race" } });
  assert.equal(session_response.status, 200);
  const { session_ref } = z.object({ session_ref: z.uuid() }).parse(await session_response.json());
  const route = { channel: "telegram", chat_id: String(chat_id), topic: { kind: "topic", topic_id: String(topic_id) } };
  db.prepare("UPDATE trading_sessions SET route_json=? WHERE id=?").run(JSON.stringify(route), session_ref);
  const scope = z.uuid().parse(db.prepare("SELECT id FROM conversation_scopes WHERE session_id=?").get(session_ref)?.id);
  const last_seq = Number(db.prepare("SELECT coalesce(max(seq),0) n FROM inbox_events WHERE scope_id=?").get(scope)?.n);
  const insert = db.prepare(`INSERT INTO inbox_events(id,scope_id,source,source_event_id,kind,seq,payload_json,principal_json,
    schema_version,received_at,semantic_status,processing_json,processed_at) VALUES (?,?,?,?,'user_message',?,?,?,1,1,'processed',?,1)`);
  const own = { ref: randomUUID(), text: "recall-anchor own plan" };
  const paired = { ref: randomUUID(), text: entry_recap };
  const telegram_principal = (id: number) => JSON.stringify({ kind: "user", id: String(id) });
  insert.run(own.ref, scope, "http", randomUUID(), last_seq + 1, JSON.stringify({ text: own.text }),
    JSON.stringify(api_principal), '{"kind":"session"}');
  insert.run(paired.ref, scope, "telegram:781", "1", last_seq + 2, JSON.stringify({ text: paired.text, target: route }),
    telegram_principal(user_id), '{"kind":"session"}');
  insert.run(randomUUID(), scope, "telegram:781", "2", last_seq + 3, JSON.stringify({ text: "recall-anchor other participant", target: route }),
    telegram_principal(43), '{"kind":"session"}');
  const withdrawn = randomUUID();
  const stopped = randomUUID();
  const placeholder = randomUUID();
  insert.run(withdrawn, scope, "http", randomUUID(), last_seq + 4, '{"text":"recall-anchor withdrawn text"}',
    JSON.stringify(api_principal), '{"kind":"withdrawn_text"}');
  insert.run(stopped, scope, "http", randomUUID(), last_seq + 5, '{"text":"recall-anchor withdrawn after stop"}',
    JSON.stringify(api_principal), '{"kind":"stopped_text","resolution":{"kind":"withdrawn_text"}}');
  const discussion_only = discussion_input_prefix + JSON.stringify({ text: "recall-anchor discussion placeholder", discussion_only: true });
  insert.run(placeholder, scope, "http", randomUUID(), last_seq + 6, JSON.stringify({ text: discussion_only }),
    JSON.stringify(api_principal), '{"kind":"session"}');

  async function edit_for_tests(body: object) {
    const response = await app.api("/v1/personal/memory", { method: "POST", body });
    assert.equal(response.status, 200, await response.clone().text());
    return z.object({ record_ref: z.uuid(), revision: z.int() }).parse(await response.json());
  }
  const note = { action: "create", kind: "judgment", source_refs: [own.ref] };
  const old = await edit_for_tests({ ...note, text: "stale judgment" });
  const removed = await edit_for_tests({ ...note, text: "removed judgment" });
  const revoked = await edit_for_tests({ ...note, text: "paired contradiction", counterexample_refs: [paired.ref] });
  const query = "recall-anchor";
  const url = `${personal_recall_path}?q=${query}`;
  const partial = app.api(url);
  await wait_for_for_tests(() => requests.length === 1);
  const request = requests[0]!;
  const head = entry_recap.slice(0, 480);
  assert.ok(request.texts.includes(head));
  assert.ok(request.texts.includes(entry_exception));
  request.client.end(JSON.stringify(request.texts.slice(1).map(text => {
    if (text === entry_exception) return 0.8;
    if (text === head) return 0.7;
    // Every source gets a score, but some passages of the long source do not.
    return entry_recap.includes(text) ? null : 0.1;
  })));
  const partial_response = await partial;
  assert.equal(partial_response.status, 200);
  const partial_page = recall_page.parse(await partial_response.json());
  assert.equal(partial_page.retrieval, "literal_and_sentence_embedding");
  assert.equal(partial_page.more, true);
  assert.deepEqual(partial_page.coverage, { scoring: "partial", candidate_limit: false, more_matches: false });
  const { coverage, ...legacy } = partial_page;
  assert.deepEqual(recall_page.parse(legacy), legacy);
  assert.deepEqual(partial_page.records.map(item => [item.event_ref, item.matches]),
    [[own.ref, ["literal"]], [paired.ref, ["semantic"]]]);
  const counterexample = partial_page.records[1]!;
  assert.equal(counterexample.text, entry_exception);
  assert.equal(counterexample.partial, true);
  assert.deepEqual(await (await app.api(counterexample.source_path)).json(), {
    schema_version: 1, origin: "telegram", event_ref: paired.ref, session_ref,
    received_at_ms: counterexample.received_at_ms, text: entry_recap, partial: false,
  });

  const inflight = app.api(url);
  await wait_for_for_tests(() => requests.length === 2);
  const pending = requests[1];
  assert.ok(pending);
  assert.deepEqual(pending.texts, request.texts);
  assert.equal(pending.texts[0], query);
  for (const text of [own.text, "stale judgment", "removed judgment", "paired contradiction"]) assert.ok(pending.texts.includes(text));
  const paired_passages = pending.texts.slice(1).filter(text => entry_recap.includes(text));
  assert.ok(paired_passages.length >= 4);
  assert.ok(paired_passages.every(text => text.length <= 480 && text.isWellFormed()));

  const revised = await edit_for_tests({ action: "replace", record_ref: old.record_ref, expected_revision: old.revision,
    kind: "judgment", text: "current judgment" });
  await edit_for_tests({ action: "delete", record_ref: removed.record_ref, expected_revision: removed.revision });
  const operation = { action: "revoke" };
  function configure_for_tests(suffix: string, body: object) {
    return fetch(`http://127.0.0.1:${app.port}${telegram_config_path}${suffix}`, { method: "POST", headers: {
      authorization: `Bearer ${admin}`, "content-type": "application/json", "idempotency-key": randomUUID(),
    }, body: JSON.stringify(body), signal: AbortSignal.timeout(4000) });
  }
  const preview_response = await configure_for_tests("/preview", operation);
  assert.equal(preview_response.status, 200);
  const preview = telegram_config_preview.extend({ schema_version: z.literal(1) }).parse(await preview_response.json());
  const confirmation = await configure_for_tests("", { operation, expected_version: preview.expected_version, preview_id: preview.preview_id });
  assert.equal(confirmation.status, 200);
  const receipt = telegram_config_receipt.extend({ schema_version: z.literal(1) }).parse(await confirmation.json());
  assert.equal(receipt.state, "applied");
  pending.client.end(JSON.stringify(pending.texts.slice(1).map(() => 0.9)));

  const response = await inflight;
  assert.equal(response.status, 200);
  const page = recall_page.parse(await response.json());
  assert.equal(page.retrieval, "literal_and_sentence_embedding");
  assert.deepEqual(page.records.map(item => [item.event_ref, item.matches]), [[own.ref, ["literal", "semantic"]]]);
  assert.deepEqual(page.memories.map(item => [item.record_ref, item.revision, item.text, item.matches]),
    [[revised.record_ref, 2, "current judgment", ["source"]]]);
  assert.doesNotMatch(JSON.stringify(page), new RegExp([paired.ref, old.record_ref, removed.record_ref, revoked.record_ref,
    entry_exception, "paired contradiction", "stale judgment", "removed judgment", "withdrawn text", "other participant"].join("|")));
  for (const ref of [paired.ref, withdrawn, stopped, placeholder]) {
    assert.equal((await app.api(`${personal_source_path}?event_ref=${ref}`)).status, 404);
  }

  // A connected ranker that never answers must return literal hits within the HTTP deadline.
  const degraded = await app.api(url);
  assert.equal(degraded.status, 200);
  const fallback = recall_page.parse(await degraded.json());
  assert.deepEqual(requests[2]?.texts, [query, own.text, "current judgment"]);
  assert.equal(fallback.retrieval, "literal");
  assert.deepEqual(fallback.records.map(item => [item.event_ref, item.matches]), [[own.ref, ["literal"]]]);
  assert.deepEqual(fallback.memories, page.memories);
  assert.deepEqual(fallback.coverage, { scoring: "unavailable", candidate_limit: false, more_matches: false });
  assert.deepEqual(page.coverage, { scoring: "partial", candidate_limit: false, more_matches: false });

  async function search_for_tests(score: (text: string) => number | null, suffix = "") {
    const index = requests.length;
    const result = app.api(url + suffix);
    await wait_for_for_tests(() => requests.length > index);
    const { client, texts } = requests[index]!;
    client.end(JSON.stringify(texts.slice(1).map(score)));
    return recall_page.parse(await (await result).json());
  }
  assert.deepEqual(await search_for_tests(() => null), fallback);
  const disconnected = app.api(url);
  const last_request = requests.length;
  await wait_for_for_tests(() => requests.length > last_request);
  requests[last_request]!.client.destroy();
  assert.deepEqual(recall_page.parse(await (await disconnected).json()), fallback);
  const complete = await search_for_tests(() => 0.55);
  assert.equal(complete.more, false);
  assert.deepEqual(complete.coverage, { scoring: "complete", candidate_limit: false, more_matches: false });
  assert.deepEqual(complete.records, fallback.records);
  for (let i = 0; i < 96; i++) {
    const text = i >= 70 ? `${i}\n${entry_recap}` : i ? `extra ${i}` : query;
    insert.run(randomUUID(), scope, "http", randomUUID(), last_seq + 7 + i,
      JSON.stringify({ text }), JSON.stringify(api_principal), '{"kind":"session"}');
    if (!i) {
      const paged = await search_for_tests(() => 0, "&limit=1");
      assert.equal(paged.more, true);
      assert.deepEqual(paged.coverage, { scoring: "complete", candidate_limit: false, more_matches: true });
    }
    if (i === 90) {
      const limited = await search_for_tests(() => 0);
      assert.equal(requests.at(-1)?.texts.length, 129);
      assert.equal(limited.more, true);
      assert.deepEqual(limited.coverage, { scoring: "complete", candidate_limit: true, more_matches: false });
    }
  }
  const capped = await search_for_tests(() => 0);
  assert.equal(capped.more, true);
  assert.deepEqual(capped.coverage, { scoring: "complete", candidate_limit: true, more_matches: false });
  const combined = await search_for_tests(text => text === "current judgment" ? null : 0, "&limit=1");
  assert.deepEqual(combined.coverage, { scoring: "partial", candidate_limit: true, more_matches: true });
});

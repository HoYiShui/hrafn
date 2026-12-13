import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { z } from "zod";
import { create_core_fixture_for_tests, wait_for_for_tests } from "./core-fixture.js";
import { chat_id, create_telegram_fixture_for_tests, telegram_message_for_tests, topic_id, user_id } from "./telegram-fixture.js";

const recap_text = "合成回顾：本轮已核实全平，保留参与和结束依据。";
const raw_source = "synthetic-private-source";
const system = { trading_logic: "合成趋势", entry_exit_conditions: "合成回撤", position_management: "合成分批" };
const result_schema = z.looseObject({ state: z.string(), text: z.string() });
type Core = Awaited<ReturnType<typeof create_core_fixture_for_tests>>;

async function post(f: Core, session: string, body: object) {
  const response = await f.api(`/v1/sessions${session ? `/${session}` : ""}`, { method: "POST", id: randomUUID(), body });
  assert.equal(response.status, 200, await response.clone().text());
  return z.looseObject({}).parse(await response.json());
}

async function confirm_system(f: Core, session: string) {
  const draft = await post(f, session, { kind: "system_version", content: system });
  const command = z.looseObject({}).parse(draft.approve);
  assert.equal((await post(f, session, command)).state, "confirmed");
}

// Start at the persisted boundary supplied by the Episode and recap workers.
function store_episode_for_tests(db: DatabaseSync, session: string, at: number, ended = true) {
  const id = randomUUID();
  const participation = randomUUID();
  const closure = ended ? randomUUID() : null;
  const evidence = db.prepare(`INSERT INTO context_records (id,kind,session_id,scope_json,source,revision,content_json,schema_version,created_at)
    VALUES (?,'attribution',?,?,?,1,?,1,?)`);
  evidence.run(participation, session, JSON.stringify({ episode_ref: id }), "episode:participation", JSON.stringify({ private: raw_source }), at - 1);
  if (closure) evidence.run(closure, session, JSON.stringify({ episode_ref: id }), "episode:closure", JSON.stringify({ private: raw_source }), at);
  assert.equal(db.prepare(`INSERT INTO trading_episodes (id,session_id,system_id,pinned_version_id,status,attribution_record_id,
    closure_record_id,started_at,finished_at) SELECT ?,id,system_id,default_version_id,?,?,?,?,? FROM trading_sessions WHERE id=?`)
    .run(id, ended ? "ended" : "ongoing", participation, closure, at - 1, ended ? at : null, session).changes, 1);
  const sources = [closure, participation].filter(ref => ref !== null).map(record_ref => ({ record_ref, revision: 1 }));
  return { id, session, at, authorization: { episode_refs: [id], sources, target: { kind: "create" } } };
}

type Episode = ReturnType<typeof store_episode_for_tests>;

function store_recap_job_for_tests(db: DatabaseSync, episode: Episode, status: "queued" | "running" | "succeeded" | "cancelled") {
  const running = status === "running";
  const finished = status === "succeeded" || status === "cancelled";
  const payload = { job_kind: "recap", product_kind: "recap", authorized: episode.authorization };
  const work = randomUUID();
  assert.equal(db.prepare(`INSERT INTO jobs (id,kind,scope_id,dedupe_key,payload_json,schema_version,status,available_at,max_attempts,
    created_at,finished_at,claim_generation,lease_owner,lease_expires_at)
    SELECT ?,'recap',id,?,?,1,?,?,3,?,?,?,?,? FROM conversation_scopes WHERE session_id=?`)
    .run(work, `recap:${episode.id}`, JSON.stringify(payload), status, status === "queued" ? episode.at + 60_000 : episode.at, episode.at,
      finished ? episode.at : null, running ? 1 : 0, running ? randomUUID() : null, running ? episode.at + 60_000 : null, episode.session).changes, 1);
  return work;
}

function store_recap_for_tests(db: DatabaseSync, episode: Episode, fields: { text?: string; record_session?: string; revision?: number;
  source_ref?: string; extra_episode?: string; source?: string } = {}) {
  const id = randomUUID();
  const { authorization } = episode;
  const sources = authorization.sources.map((source, i) => i ? source : {
    record_ref: fields.source_ref ?? source.record_ref, revision: fields.revision ?? source.revision,
  });
  const product = { ...authorization, kind: "recap", content: fields.text ?? recap_text, sources,
    episode_refs: [...authorization.episode_refs, ...(fields.extra_episode ? [fields.extra_episode] : [])] };
  db.prepare(`INSERT INTO context_records (id,kind,session_id,scope_json,source,revision,content_json,schema_version,created_at)
    SELECT ?,'recap',id,json_object('episode_ref',?,'system_version_ref',default_version_id),?,1,?,1,? FROM trading_sessions WHERE id=?`)
    .run(id, episode.id, fields.source ?? "recap", JSON.stringify(product), episode.at, fields.record_session ?? episode.session);
  const link = db.prepare(`INSERT INTO context_links (id,source_record_id,relation,target_record_id,target_episode_id,created_at)
    VALUES (?,?,'derived_from',?,?,?)`);
  for (const source of sources) link.run(randomUUID(), id, source.record_ref, null, episode.at);
  for (const ref of product.episode_refs) link.run(randomUUID(), id, null, ref, episode.at);
  return id;
}

function protected_state(db: DatabaseSync) {
  return ["jobs", "trading_episodes", "system_versions", "proposal_decisions", "context_records", "context_links", "agent_runs", "order_attempts"]
    .map(table => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
}

test("CLI reads the latest ended Episode and independently replies to each new request", async t => {
  const f = await create_core_fixture_for_tests(t);
  await f.start();
  const session = z.uuid().parse((await post(f, "", { name: "read recap" })).session_ref);
  await confirm_system(f, session);
  const path = `/v1/sessions/${session}`;
  const command = { kind: "read_recap" };
  assert.equal((await f.api(path, { method: "POST", id: "unauthorized", authorized: false, body: command })).status, 401);

  async function read(request_id: string, body: object = command) {
    const result = await f.cli(["session", session, "--request-id", request_id], JSON.stringify(body));
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.doesNotMatch(result.stdout, new RegExp(raw_source));
    return result_schema.parse(JSON.parse(result.stdout));
  }

  assert.equal((await read("no-ended")).reason, "no_ended_episode");
  using seed = new DatabaseSync(f.db, { timeout: 1000 });
  const now = Date.now();
  const in_flight = store_episode_for_tests(seed, session, now - 5);
  const work = store_recap_job_for_tests(seed, in_flight, "running");
  const ongoing = store_episode_for_tests(seed, session, now, false);
  using audit = new DatabaseSync(f.db, { readOnly: true });
  const before = protected_state(audit);
  const first = await read("first");
  assert.equal(first.state, "recap_pending");
  assert.equal(first.progress, "running");
  assert.equal(first.episode_ref, in_flight.id);
  assert.equal((await read("ongoing", { ...command, episode_ref: ongoing.id })).reason, "episode_ongoing");
  assert.deepEqual(protected_state(audit), before);

  seed.prepare("UPDATE jobs SET status='succeeded',finished_at=?,lease_owner=NULL,lease_expires_at=NULL WHERE id=?").run(now, work);
  const record_ref = store_recap_for_tests(seed, in_flight);
  seed.prepare(`INSERT INTO outbox_messages (id,scope_id,dedupe_key,target_snapshot_json,content_json,schema_version,status,
    next_attempt_at,created_at,finished_at,delivery_result_json)
    SELECT ?,id,?,'{"channel":"http"}',?,1,'sent',?,?,?,'{"kind":"api_available"}' FROM conversation_scopes WHERE session_id=?`)
    .run(randomUUID(), `recap:${in_flight.id}`, JSON.stringify({ text: recap_text }), now, now, now, session);
  const automatic_reply = audit.prepare("SELECT * FROM outbox_messages WHERE dedupe_key=?");
  const delivered = automatic_reply.get(`recap:${in_flight.id}`);
  assert.ok(delivered);
  const completed = protected_state(audit);
  assert.deepEqual(await read("first"), first);
  const second = await read("second");
  const third = await read("third", { ...command, episode_ref: in_flight.id });
  assert.equal(second.state, "recap_available");
  assert.equal(second.record_ref, record_ref);
  assert.equal(second.episode_ref, in_flight.id);
  assert.equal(third.text, recap_text);
  assert.equal(second.text, third.text);
  assert.notEqual(second.input_ref, third.input_ref);
  const reply = audit.prepare(`SELECT id,content_json->>'text' AS text FROM outbox_messages WHERE dedupe_key='http:reply:'||?`);
  const second_reply = reply.get(z.uuid().parse(second.input_ref));
  const third_reply = reply.get(z.uuid().parse(third.input_ref));
  assert.equal(second_reply?.text, recap_text);
  assert.equal(third_reply?.text, recap_text);
  assert.notEqual(second_reply?.id, third_reply?.id);
  assert.deepEqual(automatic_reply.get(`recap:${in_flight.id}`), delivered);
  assert.deepEqual(protected_state(audit), completed);
  assert.equal((await f.api(path, { method: "POST", id: "first", body: { ...command, episode_ref: in_flight.id } })).status, 409);
  assert.equal((await f.api(path, { method: "POST", id: "invalid", body: { ...command, episode_ref: "wrong" } })).status, 400);
});

test("HTTP verifies Episode, Job authorization and recap sources before returning text", async t => {
  const f = await create_core_fixture_for_tests(t);
  await f.start();
  const own = z.uuid().parse((await post(f, "", { name: "own" })).session_ref);
  const other = z.uuid().parse((await post(f, "", { name: "other" })).session_ref);
  await confirm_system(f, own);
  await confirm_system(f, other);
  using seed = new DatabaseSync(f.db, { timeout: 1000 });
  const now = Date.now();
  const foreign = store_episode_for_tests(seed, other, now);
  store_recap_job_for_tests(seed, foreign, "succeeded");
  store_recap_for_tests(seed, foreign, { text: raw_source });
  const old = store_episode_for_tests(seed, own, now - 10);
  store_recap_job_for_tests(seed, old, "succeeded");
  store_recap_for_tests(seed, old);
  const read = async (episode_ref?: string) => {
    const result = await post(f, own, { kind: "read_recap", ...(episode_ref && { episode_ref }) });
    assert.doesNotMatch(JSON.stringify(result), new RegExp(raw_source));
    return result_schema.parse(result);
  };
  const cross = await read(foreign.id);
  const unknown = await read(randomUUID());
  assert.equal(cross.reason, "episode_not_found");
  assert.equal(cross.episode_ref, undefined);
  assert.equal(cross.text, unknown.text);
  assert.equal(unknown.reason, cross.reason);
  const absent = store_episode_for_tests(seed, own, now);
  const missing = await read();
  assert.equal(missing.episode_ref, absent.id);
  assert.equal(missing.reason, "not_generated");
  assert.equal((await read(old.id)).text, recap_text);
  const queued = store_episode_for_tests(seed, own, now + 10);
  store_recap_job_for_tests(seed, queued, "queued");
  assert.equal((await read()).progress, "queued");
  const cancelled = store_episode_for_tests(seed, own, now + 20);
  store_recap_job_for_tests(seed, cancelled, "cancelled");
  assert.equal((await read()).reason, "not_generated");
  const bad = store_episode_for_tests(seed, own, now + 30);
  store_recap_job_for_tests(seed, bad, "succeeded");
  const foreign_source = foreign.authorization.sources[0]?.record_ref;
  assert.ok(foreign_source);
  for (const fields of [{ revision: 9 }, { extra_episode: foreign.id }, { source_ref: foreign_source }, { source: "discussion" },
    { record_session: other }]) {
    store_recap_for_tests(seed, bad, { ...fields, text: raw_source });
    assert.equal((await read()).reason, "no_verified_recap");
  }
  const invalid_job = store_episode_for_tests(seed, own, now + 40);
  store_recap_job_for_tests(seed, { ...invalid_job, authorization: foreign.authorization }, "queued");
  assert.equal((await read()).reason, "no_verified_recap");
});

test("Telegram Topic replies use the current authorized user and replay the original receipt", async t => {
  const tg = await create_telegram_fixture_for_tests(t);
  const f = await create_core_fixture_for_tests(t);
  const core = await f.start(tg.env);
  using audit = new DatabaseSync(f.db, { readOnly: true });
  function send(id: number, text: string, user = user_id, thread = topic_id) {
    tg.updates.push(telegram_message_for_tests(id, text, { thread, user }));
  }
  const offset = (id: number) => wait_for_for_tests(() => tg.calls.some(c => c.method === "getUpdates" && c.args.offset === id + 1));
  send(1, "/session recap topic");
  send(2, "/session other topic", user_id, topic_id + 1);
  await offset(2);
  await wait_for_for_tests(() => tg.messages.size === 2);
  const session = z.uuid().parse(audit.prepare("SELECT id FROM trading_sessions WHERE route_json->>'$.topic.topic_id'=?").get(String(topic_id))?.id);
  await confirm_system(f, session);
  using seed = new DatabaseSync(f.db, { timeout: 1000 });
  const episode = store_episode_for_tests(seed, session, Date.now());
  store_recap_job_for_tests(seed, episode, "succeeded");
  store_recap_for_tests(seed, episode);
  const before = protected_state(audit);
  send(3, "/recap", 999);
  send(4, `/recap ${episode.id}`, user_id, topic_id + 1);
  send(5, "/recap invalid");
  send(6, "/recap");
  send(7, `/recap ${episode.id}`, 43);
  await offset(7);
  await wait_for_for_tests(() => tg.messages.size === 6);
  const deliveries = [...tg.messages.values()].slice(2);
  assert.ok(deliveries.some(m => m.message_thread_id === topic_id + 1 && /未找到/u.test(String(m.text))));
  assert.ok(deliveries.some(m => m.message_thread_id === topic_id && /\/recap/u.test(String(m.text)) && /UUID/u.test(String(m.text))));
  assert.equal(deliveries.filter(m => m.message_thread_id === topic_id && m.text === recap_text && !m.reply_markup).length, 2);
  assert.equal(audit.prepare("SELECT id FROM inbox_events WHERE source='telegram:781' AND source_event_id='3'").get(), undefined);
  assert.deepEqual(protected_state(audit), before);
  const args = ["result", `--request-id=${chat_id}:7`, "--scope", `session:${session}`, "--telegram-user"];
  assert.equal((await f.cli([...args, String(user_id)])).status, 9);
  const receipt = await f.cli([...args, "43"]);
  assert.equal(receipt.status, 0, receipt.stderr);
  assert.equal(result_schema.parse(JSON.parse(receipt.stdout)).text, recap_text);

  const prior = audit.prepare("SELECT id,processing_json FROM inbox_events WHERE source='telegram:781' AND source_event_id=?");
  const original = [prior.get("6"), prior.get("7")];
  assert.ok(original.every(Boolean));
  await wait_for_for_tests(() => audit.prepare("SELECT count(*) n FROM outbox_messages WHERE dedupe_key LIKE 'telegram:reply:%' AND status='sent'").get()?.n === 6);
  core.child.kill("SIGTERM");
  assert.equal((await core.finished).status, 0);
  const call_count = tg.calls.length;
  await f.start({ ...tg.env, TELEGRAM_ALLOWED_USER_IDS: String(user_id) });
  await wait_for_for_tests(() => tg.calls.slice(call_count).some(c => c.method === "getUpdates" && c.args.offset === 8));
  assert.deepEqual([prior.get("6"), prior.get("7")], original);
  assert.equal(tg.messages.size, 6);
  assert.equal((await f.cli([...args, "43"])).status, 9);
  send(8, "/recap", 43);
  send(9, "/recap");
  await offset(9);
  await wait_for_for_tests(() => tg.messages.size === 7);
  assert.equal(prior.get("8"), undefined);
  assert.equal([...tg.messages.values()].at(-1)?.text, recap_text);
  assert.deepEqual(protected_state(audit), before);
});

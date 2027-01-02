import { record_topic_intent_for_tests } from "./telegram-intent-fixture.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { z } from "zod";
import { stored_recap_authorization } from "../../src/contracts/recap.js";
import { read_session_recap } from "../../src/context/active-recap.js";
import { build_session_context, get_readable_record, is_model_session_context_current } from "../../src/context/conversation.js";
import { build_recap_result, recap_operations } from "../../src/context/recap.js";
import { outbox_operations, type OutboxClaim } from "../../src/delivery/outbox-store.js";
import { run_transaction } from "../../src/store/db-connection.js";
import { create_episode_fixture_for_tests } from "./closed-episode.js";
import { create_core_fixture_for_tests, wait_for_for_tests } from "./core-fixture.js";
import { chat_id, create_telegram_fixture_for_tests, telegram_message_for_tests, topic_id, user_id } from "./telegram-fixture.js";

const recap_text = "合成回顾：本轮已核实全平，保留参与和结束依据。";
const raw_source = "synthetic-private-source";
const system = { trading_logic: "合成趋势", entry_exit_conditions: "合成回撤", position_management: "合成分批" };
const result_schema = z.looseObject({ state: z.string(), text: z.string() });
const combined_schema = result_schema.extend({ recaps: z.array(result_schema), text_omitted: z.boolean() });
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

type Episode = { id: string; session: string; at: number; authorization: {
  episode_refs: string[]; sources: { record_ref: string; revision: number }[]; target: { kind: "create" };
} };

// Start at the persisted boundary supplied by the Episode and recap workers.
function store_episode_for_tests(db: DatabaseSync, session: string, at: number, ended = true,
  binding?: { binding_ref: string; generation: number; read_grant_revision: number; quantity: string; price: string }): Episode {
  const id = randomUUID();
  const participation = randomUUID();
  const closure = ended ? randomUUID() : null;
  const evidence = db.prepare(`INSERT INTO context_records (id,kind,session_id,scope_json,source,revision,content_json,schema_version,created_at)
    VALUES (?,'attribution',?,?,?,1,?,1,?)`);
  const { quantity, price, ...access } = binding ?? {};
  const scope = JSON.stringify({ episode_ref: id, ...access });
  evidence.run(participation, session, scope, "episode:participation", JSON.stringify({ private: raw_source, quantity, price }), at - 1);
  if (closure) evidence.run(closure, session, scope, "episode:closure", JSON.stringify({ private: raw_source }), at);
  assert.equal(db.prepare(`INSERT INTO trading_episodes (id,session_id,system_id,pinned_version_id,status,attribution_record_id,
    closure_record_id,started_at,finished_at) SELECT ?,id,system_id,default_version_id,?,?,?,?,? FROM trading_sessions WHERE id=?`)
    .run(id, ended ? "ended" : "ongoing", participation, closure, at - 1, ended ? at : null, session).changes, 1);
  const sources = [closure, participation].filter(ref => ref !== null).map(record_ref => ({ record_ref, revision: 1 }));
  return { id, session, at, authorization: { episode_refs: [id], sources, target: { kind: "create" } } };
}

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
  source_ref?: string; extra_episode?: string; source?: string; version_ref?: string } = {}) {
  const id = randomUUID();
  const { authorization } = episode;
  const sources = authorization.sources.map((source, i) => i ? source : {
    record_ref: fields.source_ref ?? source.record_ref, revision: fields.revision ?? source.revision,
  });
  const product = { ...authorization, kind: "recap", content: fields.text ?? recap_text, sources,
    episode_refs: [...authorization.episode_refs, ...(fields.extra_episode ? [fields.extra_episode] : [])] };
  db.prepare(`INSERT INTO context_records (id,kind,session_id,scope_json,source,revision,content_json,schema_version,created_at)
    SELECT ?,'recap',id,json_object('episode_ref',?,'system_version_ref',coalesce(?,default_version_id)),?,1,?,1,? FROM trading_sessions WHERE id=?`)
    .run(id, episode.id, fields.version_ref ?? null, fields.source ?? "recap", JSON.stringify(product), episode.at,
      fields.record_session ?? episode.session);
  const link = db.prepare(`INSERT INTO context_links (id,source_record_id,relation,target_record_id,target_episode_id,created_at)
    VALUES (?,?,'derived_from',?,?,?)`);
  for (const ref of new Set(sources.map(source => source.record_ref))) link.run(randomUUID(), id, ref, null, episode.at);
  for (const ref of product.episode_refs) link.run(randomUUID(), id, null, ref, episode.at);
  return id;
}

function supersede_recap_source_for_tests(db: DatabaseSync, episode: Episode) {
  const original = episode.authorization.sources[0]?.record_ref;
  assert.ok(original);
  assert.equal(db.prepare(`INSERT INTO context_records (id,kind,session_id,scope_json,source,revision,supersedes_id,
    content_json,schema_version,created_at)
    SELECT ?,kind,session_id,scope_json,source,revision+1,id,content_json,schema_version,? FROM context_records WHERE id=?`)
    .run(randomUUID(), Date.now(), original).changes, 1);
}

function protected_state(db: DatabaseSync) {
  return ["jobs", "trading_episodes", "system_versions", "proposal_decisions", "context_records", "context_links", "agent_runs", "model_calls", "order_attempts"]
    .map(table => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
}

test("CLI reads the latest ended Episode and independently replies to each new request", async t => {
  const f = await create_core_fixture_for_tests(t);
  await f.start();
  const session = z.uuid().parse((await post(f, "", { name: "read recap" })).session_ref);
  await confirm_system(f, session);
  const path = `/v1/sessions/${session}`;
  const command = { kind: "read_recap" };
  async function read_desktop_recap(episode_ref: string) {
    const response = await f.api(`${path}?limit=100&desktop=1`);
    assert.equal(response.status, 200);
    const history = z.object({ episodes: z.array(z.object({ episode_ref: z.uuid(), recap: result_schema.pick({ state: true, text: true }) })) })
      .parse(await response.json());
    return history.episodes.find(row => row.episode_ref === episode_ref)?.recap;
  }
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
  assert.equal((await read_desktop_recap(in_flight.id))?.state, "recap_pending");
  assert.equal((await read_desktop_recap(ongoing.id))?.state, "recap_unavailable");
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
  assert.deepEqual(await read_desktop_recap(in_flight.id), {
    state: "recap_available", text: recap_text, episode_ref: in_flight.id, record_ref,
  });
  const small_page = await f.api(`${path}?limit=1&desktop=1`);
  const cursor = z.object({ next_cursor: z.string() }).parse(await small_page.json()).next_cursor;
  assert.equal((await f.api(`${path}?limit=1&cursor=${cursor}`)).status, 400);
  assert.equal((await f.api(`${path}?limit=1&desktop=1&cursor=${cursor}`)).status, 200);
  supersede_recap_source_for_tests(seed, in_flight);
  const revoked = await read_desktop_recap(in_flight.id);
  assert.equal(revoked?.state, "recap_unavailable");
  assert.notEqual(revoked?.text, recap_text);
});

test("recap details require the original current binding, read grant and source revisions across reads and replays", async t => {
  const f = await create_core_fixture_for_tests(t);
  await f.start();
  const session = z.uuid().parse((await post(f, "", { name: "grant-scoped recap" })).session_ref);
  await confirm_system(f, session);
  using seed = new DatabaseSync(f.db, { timeout: 1000 });
  const account = randomUUID();
  const grant = JSON.stringify({ account_facts: true, revision: 1 });
  seed.prepare(`INSERT INTO accounts (id,exchange,network,external_account_id,credential_config_ref,capabilities_json,
    read_authorization_json,schema_version,created_at) VALUES (?,'hyperliquid','replay','recap-fixture','core:hyperliquid:read',
    '{"read_only":true}',?,1,?)`).run(account, grant, Date.now());
  async function bind() {
    const draft = await post(f, session, { kind: "account_bind", account_ref: account });
    const result = await post(f, session, z.looseObject({}).parse(draft.approve));
    assert.equal(result.state, "active");
    return z.uuid().parse(result.binding_ref);
  }
  const binding_ref = await bind();
  const quantity = "0.123456789";
  const price = "65432.109";
  const text = `合成回顾：成交 ${quantity}，成交价 ${price}。`;
  const now = Date.now() + 2;
  const episode = store_episode_for_tests(seed, session, now, true,
    { binding_ref, generation: 1, read_grant_revision: 1, quantity, price });
  store_recap_job_for_tests(seed, episode, "succeeded");
  const record_ref = store_recap_for_tests(seed, episode, { text });
  const another = store_episode_for_tests(seed, session, now - 1);
  store_recap_job_for_tests(seed, another, "succeeded");
  store_recap_for_tests(seed, another);
  const path = `/v1/sessions/${session}`;
  const single = { kind: "read_recap", episode_ref: episode.id };
  const combined = { kind: "read_recap", episode_refs: [another.id, episode.id] };
  const scope = z.uuid().parse(seed.prepare("SELECT id FROM conversation_scopes WHERE session_id=?").get(session)?.id);
  async function json(pathname: string, id?: string, body?: object) {
    const response = await f.api(pathname, body && { method: "POST", id: z.string().parse(id), body });
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
  }
  const read = (id: string, body = single) => json(path, id, body);
  const result = () => json(`/v1/results/first?scope=session:${session}`);
  const active = z.uuid().parse(seed.prepare("SELECT id FROM inbox_events WHERE scope_id=? AND seq=1").get(scope)?.id);
  const model = () => build_session_context(seed, session, scope, active);
  const by_revision = () => get_readable_record(seed, session, { record_ref, revision: 1 });
  const first = await read("first");
  const both = await json(path, "combined", combined);
  const model_request = JSON.stringify({ messages: [{ content: JSON.stringify({ context: model() }) }] });
  const tool_request = JSON.stringify({ messages: [{ content: JSON.stringify({ context: {} }) },
    { content: [{ type: "tool_result", content: JSON.stringify({ context_json: JSON.stringify(by_revision()) }) }] }] });
  const cached_model_is_current = (request: string) => is_model_session_context_current(seed, session, active, request);
  assert.ok(cached_model_is_current(model_request) && cached_model_is_current(tool_request));
  for (const value of [first, both, await read("first"), await result(), await json(path), await json(`${path}?limit=100`), model(), by_revision()]) {
    assert.ok(JSON.stringify(value).includes(price));
  }
  const change_grant = (allowed: boolean, revision: number) => seed.prepare("UPDATE accounts SET read_authorization_json=? WHERE id=?")
    .run(JSON.stringify({ account_facts: allowed, revision }), account);
  async function assert_hidden(label: string) {
    const detail = result_schema.parse(await read(`new-${label}`));
    const replay = result_schema.parse(await read("first"));
    assert.equal(replay.input_ref, result_schema.parse(first).input_ref);
    for (const [entry, value] of Object.entries({ fresh: detail, replay, combined: await json(path, "combined", combined),
      result: await result(), history: await json(path), page: await json(`${path}?limit=100`), model: model(), revision: by_revision() })) {
      const output = JSON.stringify(value);
      assert.ok(!output.includes(price) && !output.includes(quantity), `${label} ${entry} returned the original details`);
      assert.ok(output.includes(episode.id) || entry === "result", `${label} ${entry} lost the recap reference`);
    }
    assert.match(detail.text, /交易轮次|回顾/u);
  }
  change_grant(false, 2);
  await assert_hidden("revoked");
  assert.equal(cached_model_is_current(model_request), false);
  assert.equal(cached_model_is_current(tool_request), false);
  change_grant(true, 3);
  await assert_hidden("regranted");
  change_grant(true, 1);
  supersede_recap_source_for_tests(seed, episode);
  await assert_hidden("superseded");
  const newer = store_episode_for_tests(seed, session, now + 1, true,
    { binding_ref, generation: 1, read_grant_revision: 1, quantity, price });
  store_recap_job_for_tests(seed, newer, "succeeded");
  store_recap_for_tests(seed, newer, { text });
  const unbind = await post(f, session, { kind: "account_unbind", binding_ref });
  assert.equal((await post(f, session, z.looseObject({}).parse(unbind.approve))).state, "closing");
  const latest = { kind: "read_recap", episode_ref: newer.id };
  assert.doesNotMatch(result_schema.parse(await read("closing", latest)).text, new RegExp(price, "u"));
  await wait_for_for_tests(() => seed.prepare("SELECT status FROM account_bindings WHERE id=?").get(binding_ref)?.status === "closed");
  assert.notEqual(await bind(), binding_ref);
  assert.doesNotMatch(result_schema.parse(await read("rebound", latest)).text, new RegExp(price, "u"));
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
  assert.equal((await read(old.id.toUpperCase())).text, recap_text);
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
    { record_session: other }, { version_ref: randomUUID() }]) {
    store_recap_for_tests(seed, bad, { ...fields, text: raw_source });
    assert.equal((await read()).reason, "no_verified_recap");
  }
  const invalid_job = store_episode_for_tests(seed, own, now + 40);
  store_recap_job_for_tests(seed, { ...invalid_job, authorization: foreign.authorization }, "queued");
  assert.equal((await read()).reason, "no_verified_recap");

  const wrong_scope = store_episode_for_tests(seed, own, now + 50);
  const unrelated = old.authorization.sources.at(-1);
  assert.ok(unrelated);
  const mixed = { ...wrong_scope, authorization: { ...wrong_scope.authorization, sources: [...wrong_scope.authorization.sources, unrelated] } };
  store_recap_job_for_tests(seed, mixed, "succeeded");
  store_recap_for_tests(seed, mixed, { text: raw_source });
  assert.equal((await read()).reason, "no_verified_recap");

  supersede_recap_source_for_tests(seed, old);
  const stale = await read(old.id);
  assert.equal(stale.reason, "no_verified_recap");
  assert.equal(stale.record_ref, undefined);
});

test("invalid recap sources cannot displace the latest three authorized episodes", async t => {
  const f = await create_core_fixture_for_tests(t);
  await f.start();
  const session = z.uuid().parse((await post(f, "", { name: "Recap source revisions" })).session_ref);
  await confirm_system(f, session);
  using db = new DatabaseSync(f.db, { timeout: 1000 });
  const scope = z.uuid().parse(db.prepare("SELECT id FROM conversation_scopes WHERE session_id=?").get(session)?.id);
  const now = Date.now();
  const episodes = [3, 2, 1, 0].map(age => {
    const episode = store_episode_for_tests(db, session, now - age);
    store_recap_job_for_tests(db, episode, "succeeded");
    return { episode, record_ref: store_recap_for_tests(db, episode) };
  });
  const latest = episodes.at(-1);
  assert.ok(latest);
  const { episode } = latest;
  const [closure, participation] = episode.authorization.sources;
  assert.ok(closure && participation);
  const forged = [[{ ...closure, revision: 2 }, participation], [closure], [closure, closure]].map(sources =>
    store_recap_for_tests(db, { ...episode, authorization: { ...episode.authorization, sources } }, { text: raw_source }));
  const model = build_session_context(db, session, scope, randomUUID());
  assert.deepEqual(model.records.filter(row => row.kind === "recap").map(row => row.record_ref),
    episodes.slice(1).reverse().map(row => row.record_ref));
  const history = await f.api(`/v1/sessions/${session}`);
  assert.equal(history.status, 200);
  assert.doesNotMatch(await history.text(), new RegExp(raw_source));
  for (const record_ref of forged) {
    const row = get_readable_record(db, session, { record_ref, revision: 1 });
    assert.doesNotMatch(JSON.stringify(row ?? null), new RegExp(raw_source));
  }
  assert.equal((await post(f, session, { kind: "read_recap", episode_ref: episode.id })).record_ref, latest.record_ref);
});

test("HTTP combines requested recaps in order and retains the original receipt", async t => {
  const f = await create_core_fixture_for_tests(t);
  await f.start();
  const own = z.uuid().parse((await post(f, "", { name: "combined recaps" })).session_ref);
  const other = z.uuid().parse((await post(f, "", { name: "other session" })).session_ref);
  await confirm_system(f, own);
  await confirm_system(f, other);
  using seed = new DatabaseSync(f.db, { timeout: 1000 });
  const now = Date.now();
  const historical = store_episode_for_tests(seed, own, now - 5);
  store_recap_job_for_tests(seed, historical, "succeeded");
  const historical_text = "合成旧轮回顾：保留当时的判断。";
  const historical_record = store_recap_for_tests(seed, historical, { text: historical_text });
  const upgrade = await post(f, own, { kind: "system_version", content: { ...system, trading_logic: "合成新版" },
    completed_episode_refs: [historical.id] });
  assert.equal((await post(f, own, z.looseObject({}).parse(upgrade.approve))).state, "confirmed");
  const pending = store_episode_for_tests(seed, own, now - 3);
  const work = store_recap_job_for_tests(seed, pending, "running");
  const incomplete = store_episode_for_tests(seed, own, now - 2);
  store_recap_job_for_tests(seed, incomplete, "succeeded");
  const ongoing = store_episode_for_tests(seed, own, now, false);
  const foreign = store_episode_for_tests(seed, other, now);
  store_recap_job_for_tests(seed, foreign, "succeeded");
  const foreign_record = store_recap_for_tests(seed, foreign, { text: raw_source });
  const missing_ref = randomUUID();
  const command = { kind: "read_recap", episode_refs: [pending.id, historical.id.toUpperCase(), foreign.id, missing_ref, ongoing.id, incomplete.id] };
  const path = `/v1/sessions/${own}`;
  const request = (id: string, body: object = command, authorized = true) => f.api(path, { method: "POST", id, body, authorized });
  async function read(id: string) {
    const response = await request(id);
    assert.equal(response.status, 200, await response.clone().text());
    return combined_schema.parse(await response.json());
  }

  using audit = new DatabaseSync(f.db, { readOnly: true });
  const before = protected_state(audit);
  assert.equal((await request("unauthorized-combined", command, false)).status, 401);
  for (const [index, fields] of [
    { episode_refs: [] }, { episode_refs: [historical.id] }, { episode_refs: Array.from({ length: 11 }, () => randomUUID()) },
    { episode_refs: [historical.id, "invalid"] }, { episode_refs: [historical.id, historical.id] },
    { episode_refs: [historical.id, historical.id.toUpperCase()] },
    { episode_refs: [historical.id, pending.id], episode_ref: historical.id },
  ].entries()) {
    assert.equal((await request(`invalid-combined-${index}`, { kind: "read_recap", ...fields })).status, 400);
  }
  const max = await request("ten", { kind: "read_recap", episode_refs: Array.from({ length: 10 }, () => randomUUID()) });
  assert.equal(max.status, 200, await max.clone().text());
  assert.equal(combined_schema.parse(await max.json()).recaps.length, 10);
  const first = await read("combined");
  assert.equal(first.state, "recap_combined");
  assert.equal(first.text_omitted, false);
  assert.deepEqual(first.recaps.map(r => [r.state, r.episode_ref, r.record_ref, r.progress ?? r.reason]), [
    ["recap_pending", pending.id, undefined, "running"],
    ["recap_available", historical.id, historical_record, undefined],
    ["recap_unavailable", undefined, undefined, "episode_not_found"],
    ["recap_unavailable", undefined, undefined, "episode_not_found"],
    ["recap_unavailable", ongoing.id, undefined, "episode_ongoing"],
    ["recap_unavailable", incomplete.id, undefined, "no_verified_recap"],
  ]);
  assert.deepEqual(first.recaps[2], first.recaps[3]);
  assert.ok(first.text.includes(historical_text) && first.text.includes(historical_record));
  assert.ok(first.text.indexOf(pending.id) >= 0 && first.text.indexOf(pending.id) < first.text.indexOf(historical.id));
  const receipt = JSON.stringify(first);
  for (const value of [foreign.id, missing_ref, foreign_record, raw_source]) assert.ok(!receipt.includes(value));
  assert.deepEqual(protected_state(audit), before);

  seed.prepare("UPDATE jobs SET status='succeeded',finished_at=?,lease_owner=NULL,lease_expires_at=NULL WHERE id=?").run(now, work);
  const record_ref = store_recap_for_tests(seed, pending);
  assert.deepEqual(await read("combined"), first);
  supersede_recap_source_for_tests(seed, historical);
  const completed = protected_state(audit);
  const replay = await read("combined");
  assert.equal(replay.input_ref, first.input_ref);
  assert.deepEqual(replay.recaps[0], first.recaps[0]);
  assert.equal(replay.recaps[1]?.reason, "no_verified_recap");
  assert.ok(!replay.text.includes(historical_text));
  const fresh = await read("fresh-combined");
  assert.deepEqual(fresh.recaps.slice(0, 2).map(r => [r.state, r.record_ref, r.reason]), [
    ["recap_available", record_ref, undefined], ["recap_unavailable", undefined, "no_verified_recap"],
  ]);
  assert.ok(!fresh.text.includes(historical_text));
  assert.equal((await request("combined", { ...command, episode_refs: [...command.episode_refs].reverse() })).status, 409);
  assert.deepEqual(protected_state(audit), completed);
});

test("combined recap fees come from current authorized fills on new reads and receipt replay", t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
  using db = new DatabaseSync(":memory:");
  db.exec(readFileSync(new URL("../../src/store/schema.sql", import.meta.url), "utf8"));
  const tick = () => { t.mock.timers.tick(1); return Date.now(); };
  const origin = { channel: "telegram", source: "telegram:7", user_id: "8", raw: "synthetic",
    target: { channel: "telegram", chat_id: "-9", topic: { kind: "topic", topic_id: "10" } } } as const;
  const { session_ref, scope_ref, fill_order_for_tests, close, post, run } = create_episode_fixture_for_tests(db, tick, origin);
  // Attach fees before the Episode worker freezes the simulated fills as participation records.
  db.exec(`CREATE TEMP TRIGGER record_fixture_fee AFTER INSERT ON main.fills
    WHEN NEW.exchange_fill_id IN ('fill-1','fill-3','fill-4') BEGIN
      UPDATE fills SET fee=CASE NEW.exchange_fill_id WHEN 'fill-1' THEN '0.003125' WHEN 'fill-3' THEN '-0.0005' ELSE '0.00001' END,
        fee_asset=CASE NEW.exchange_fill_id WHEN 'fill-4' THEN 'BTC' ELSE 'USDC' END,revision=revision+1 WHERE id=NEW.id;
    END;`);
  const owner = randomUUID();
  const close_and_publish_for_tests = (split?: string[]) => {
    fill_order_for_tests("increase", true, split);
    const { ended } = close();
    const claim = run(recap_operations.claim_recap_work, owner);
    assert.equal(claim?.authorized.episode_refs[0], ended.id);
    assert.ok(claim);
    const product = build_recap_result(claim);
    const published = run(recap_operations.submit_background_result, { owner, request: product });
    assert.ok(published);
    return { ended, published, product };
  };
  const first = close_and_publish_for_tests();
  const second = close_and_publish_for_tests();
  const request_id = randomUUID();
  const command = { kind: "read_recap" as const, episode_refs: [first.ended.id, second.ended.id] };
  const read_for_tests = (id = randomUUID(), selection: object = command) =>
    post({ kind: "command", session_ref, command: selection }, undefined, id);
  const combined = combined_schema.parse(read_for_tests(request_id));
  const fees = /累计成交费（依据第 1、2 项）0\.002625 USDC、0\.00001 BTC（3\/4 笔有记录）。缺失金额未知。资金费及净损益未核实。/u;
  assert.match(combined.text, fees);
  assert.deepEqual(combined.recaps.map(item => item.record_ref), [first.published.record_ref, second.published.record_ref]);
  assert.match(combined.recaps[1]!.text, /成交费 -0\.0005 USDC、0\.00001 BTC/u);
  const single = result_schema.parse(read_for_tests(randomUUID(), { kind: "read_recap", episode_ref: first.ended.id }));
  assert.equal(single.text, first.product.payload.content);
  assert.doesNotMatch(single.text, /累计成交费/u);
  assert.match(single.text, /成交费 0\.003125 USDC（1\/2 笔有记录）/u);
  assert.deepEqual(combined_schema.parse(read_for_tests(request_id)), combined);
  const partial = combined_schema.parse(read_for_tests(randomUUID(), { ...command, episode_refs: [randomUUID(), first.ended.id] }));
  assert.match(partial.text, /累计成交费（依据第 2 项）0\.003125 USDC（1\/2 笔有记录）/u);

  const input_ref = z.uuid().parse(combined.input_ref);
  const old_text = combined.text.slice(combined.text.indexOf("\n\n") + 2);
  assert.equal(db.prepare("UPDATE inbox_events SET processing_json=json_set(processing_json,'$.result.text',?) WHERE id=?")
    .run(old_text, input_ref).changes, 1);
  assert.deepEqual(combined_schema.parse(read_for_tests(request_id)), combined);
  assert.equal(db.prepare(`UPDATE inbox_events SET processing_json=json_insert(processing_json,'$.result.recaps[#]',
    json_extract(processing_json,'$.result.recaps[0]')) WHERE id=?`).run(input_ref).changes, 1);
  const duplicate = combined_schema.parse(read_for_tests(request_id));
  assert.equal(duplicate.recaps.length, 3);
  assert.match(duplicate.text, fees);

  const authorization = stored_recap_authorization.parse(JSON.parse(z.string().parse(db.prepare(
    "SELECT payload_json FROM jobs WHERE kind='recap' AND dedupe_key=?").get(`recap:${second.ended.id}`)?.payload_json))).authorized;
  const episode = { id: second.ended.id, session: session_ref, at: tick(), authorization };
  const telegram = () => run_transaction(db, "read", 1, undefined,
    () => combined_schema.parse(read_session_recap(db, { session_ref, scope_ref, channel: "telegram" }, command)));
  const queued = (selection: object) => {
    const id = randomUUID();
    const read = () => result_schema.parse(post({ kind: "command", session_ref, command: selection }, origin, id));
    const result = read();
    const row = db.prepare(`SELECT id,content_json->>'text' text FROM outbox_messages
      WHERE dedupe_key='telegram:reply:'||? AND status='queued' AND target_snapshot_json->>'channel'='telegram'`)
      .get(z.uuid().parse(result.input_ref));
    assert.equal(row?.text, result.text);
    assert.ok(result.text.length <= 4096);
    assert.deepEqual(read(), result);
    t.diagnostic(JSON.stringify({ queued: row?.id, units: result.text.length, text: result.text.slice(0, 240) }));
    return { ...result, message: row?.id, read };
  };
  t.diagnostic(JSON.stringify({ duplicate_items: duplicate.recaps.length, fees: duplicate.text.split("\n")[0] }));
  const exact = second.product.payload.content + "合".repeat(4096 - combined.text.length - 2) + "📖";
  store_recap_for_tests(db, episode, { text: exact });
  assert.equal(telegram().text.length, 4096);
  assert.equal(queued(command).text, telegram().text);
  store_recap_for_tests(db, { ...episode, at: tick() }, { text: `${exact}。` });
  const compact = telegram();
  assert.equal(compact.text_omitted, true);
  assert.ok(compact.text.length < 4096);
  assert.match(compact.text, fees);
  assert.ok(compact.text.includes(first.published.record_ref));
  assert.doesNotMatch(compact.text, /事前依据/u);
  assert.ok(read_for_tests(request_id).text === duplicate.text);
  const grouped = queued(command);
  assert.equal(grouped.text, compact.text);
  const selection = { kind: "read_recap", episode_ref: second.ended.id };
  const single_fees = /成交费 -0\.0005 USDC、0\.00001 BTC（2\/2 笔有记录）。资金费及净损益未核实。/u;
  const legacy = "旧版回顾正文。";
  store_recap_for_tests(db, { ...episode, at: tick() }, { text: legacy });
  const legacy_read = queued(selection);
  assert.match(legacy_read.text, single_fees);
  assert.ok(legacy_read.text.includes(legacy));
  const padded = legacy + "合".repeat(4096 - legacy_read.text.length - 2) + "📖";
  store_recap_for_tests(db, { ...episode, at: tick() }, { text: padded });
  const full = queued(selection);
  assert.equal(full.text.length, 4096);
  assert.match(full.text, single_fees);
  store_recap_for_tests(db, { ...episode, at: tick() }, { text: padded + "。" });
  const shortened = queued(selection);
  assert.match(shortened.text, /回顾太长/u);
  assert.match(shortened.text, single_fees);
  const http = result_schema.parse(read_for_tests(randomUUID(), selection));
  assert.equal(http.text.length, 4097);
  assert.match(http.text, single_fees);
  // Equal fees on distinct fills of one order must both count. Other assets overflow even without the body.
  const amount = "1".repeat(64) + "." + "2".repeat(64);
  db.exec(`CREATE TEMP TRIGGER split_fees AFTER INSERT ON main.fills WHEN NEW.exchange_fill_id LIKE 'fill-5-%' BEGIN
    UPDATE fills SET fee=CASE WHEN NEW.exchange_fill_id IN ('fill-5-0','fill-5-1') THEN '0.25' ELSE '${amount}' END,
      fee_asset=CASE WHEN NEW.exchange_fill_id IN ('fill-5-0','fill-5-1') THEN 'USDC' ELSE NEW.exchange_fill_id END,
      revision=revision+1 WHERE id=NEW.id;
    END;`);
  const large = close_and_publish_for_tests(Array.from({ length: 40 }, () => "0.0005"));
  const one = { kind: "read_recap", episode_ref: large.ended.id };
  const many = { kind: "read_recap", episode_refs: [large.ended.id, first.ended.id] };
  for (const [query, total, coverage] of [[one, "0.5 USDC", "40/41"], [many, "0.503125 USDC", "41/43"]] as const) {
    const unbounded = result_schema.parse(read_for_tests(randomUUID(), query));
    assert.ok(unbounded.text.length > 4096 && unbounded.text.includes(total) && unbounded.text.includes(coverage));
    const reply = queued(query);
    assert.match(reply.text, /明细超出消息长度上限.*缺失金额未知。资金费及净损益未核实/u);
    assert.ok(reply.text.includes(coverage) && !reply.text.includes(amount));
    t.diagnostic(JSON.stringify({ http_units: unbounded.text.length, total, coverage }));
  }
  const notice = z.string().parse(db.prepare("SELECT content_json->>'text' text FROM outbox_messages WHERE id=?")
    .get(large.published.message_ref)?.text);
  t.diagnostic(JSON.stringify({ notice_units: notice.length, notice: notice.slice(0, 180) }));
  assert.ok(notice.length <= 4096);
  assert.match(notice, /明细超出消息长度上限.*40\/41/u);
  const claims: OutboxClaim[] = [];
  for (;;) {
    const claim = run(outbox_operations.claim_outbox_message, { owner, now: tick(), simulate: true });
    if (!claim) break;
    if (claim.id === grouped.message || claim.id === shortened.message || claim.id === large.published.message_ref) claims.push(claim);
  }
  const current = () => claims.map(claim => run(outbox_operations.is_outbox_claim_current,
    { ...claim, owner, source: origin.source, users: [origin.user_id], simulate: true }));
  assert.deepEqual(current(), [true, true, true]);

  assert.equal(db.prepare(`UPDATE accounts SET read_authorization_json='{"account_facts":false,"revision":2}' WHERE id='demo-empty'`)
    .run().changes, 1);
  assert.deepEqual(current(), [false, false, false]);
  t.diagnostic(JSON.stringify({ http_units: http.text.length, revoked_claims_current: current(), replay: shortened.read().text }));
  for (const output of [read_for_tests(), read_for_tests(request_id), telegram(), grouped.read(), shortened.read(),
    legacy_read.read(), queued(selection).read()]) {
    assert.match(JSON.stringify(output), /当前只能查看回顾摘要和可读的依据/u);
    assert.doesNotMatch(JSON.stringify(output), /累计成交费|成本口径|0\.002625|0\.003125|0\.00001/u);
  }
});

test("Telegram Topic replies use the current authorized user and replay the original receipt", async t => {
  const tg = await create_telegram_fixture_for_tests(t);
  const f = await create_core_fixture_for_tests(t);
  const core = await f.start(tg.env_for_database(f.db));
  using audit = new DatabaseSync(f.db, { readOnly: true });
  function send(id: number, text: string, command: object, user = user_id, thread = topic_id) {
    const json = record_topic_intent_for_tests(f.db, id, text, command, thread, user);
    // Replay the same update through polling. It must not create another input or reply.
    tg.updates.push(telegram_message_for_tests(id, text, { thread, user }));
    return json;
  }
  const offset = (id: number) => wait_for_for_tests(() => tg.calls.some(c => c.method === "getUpdates" && c.args.offset === id + 1));
  send(1, "复盘", { kind: "create", args: { name: "recap topic" } });
  send(2, "其他话题", { kind: "create", args: { name: "other topic" } }, user_id, topic_id + 1);
  await offset(2);
  await wait_for_for_tests(() => tg.messages.size === 2);
  const session = z.uuid().parse(audit.prepare("SELECT id FROM trading_sessions WHERE route_json->>'$.topic.topic_id'=?").get(String(topic_id))?.id);
  await confirm_system(f, session);
  using seed = new DatabaseSync(f.db, { timeout: 1000 });
  const episode = store_episode_for_tests(seed, session, Date.now());
  store_recap_job_for_tests(seed, episode, "succeeded");
  store_recap_for_tests(seed, episode);
  const before = protected_state(audit);
  const latest = { kind: "read_recap" };
  const selected = { ...latest, episode_ref: episode.id };
  tg.updates.push(telegram_message_for_tests(3, "复盘最近一轮", { thread: topic_id, user: 999 }));
  send(4, "查看指定轮次", selected, user_id, topic_id + 1);
  send(5, "复盘未知轮次", { ...latest, episode_ref: "invalid" });
  send(6, "复盘最近一轮", latest);
  const saved = send(7, "复盘指定轮次", selected, 43);
  await offset(7);
  assert.equal(record_topic_intent_for_tests(f.db, 7, "复盘指定轮次", selected, topic_id, 43), saved);
  await wait_for_for_tests(() => tg.messages.size === 6);
  const deliveries = [...tg.messages.values()].slice(2);
  assert.ok(deliveries.some(m => m.message_thread_id === topic_id + 1 && /未找到/u.test(String(m.text))));
  assert.ok(deliveries.some(m => m.message_thread_id === topic_id && /说明.*复盘.*轮次/u.test(String(m.text))));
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
  await f.start({ ...tg.env_for_database(f.db), TELEGRAM_ALLOWED_USER_IDS: String(user_id) });
  await wait_for_for_tests(() => tg.calls.slice(call_count).some(c => c.method === "getUpdates" && c.args.offset === 8));
  assert.deepEqual([prior.get("6"), prior.get("7")], original);
  assert.equal(tg.messages.size, 6);
  assert.equal((await f.cli([...args, "43"])).status, 9);
  tg.updates.push(telegram_message_for_tests(8, "复盘最近一轮", { thread: topic_id, user: 43 }));
  send(9, "复盘最近一轮", latest);
  await offset(9);
  await wait_for_for_tests(() => tg.messages.size === 7);
  assert.equal(prior.get("8"), undefined);
  assert.equal([...tg.messages.values()].at(-1)?.text, recap_text);
  assert.deepEqual(protected_state(audit), before);
});

test("Telegram delivers combined recaps up to its text limit and offers single lookups above it", async t => {
  const tg = await create_telegram_fixture_for_tests(t);
  const f = await create_core_fixture_for_tests(t);
  await f.start(tg.env_for_database(f.db));
  using audit = new DatabaseSync(f.db, { readOnly: true });
  let id = 0;
  async function send(command: object, text = "按顺序复盘这些轮次") {
    const count = tg.messages.size;
    record_topic_intent_for_tests(f.db, ++id, text, command);
    await wait_for_for_tests(() => tg.messages.size === count + 1);
    const message = [...tg.messages.values()].at(-1);
    assert.equal(message?.message_thread_id, topic_id);
    assert.equal(message?.reply_markup, undefined);
    return z.string().min(1).max(4096).parse(message?.text);
  }

  await send({ kind: "create", args: { name: "combined recap topic" } }, "合并复盘");
  const session = z.uuid().parse(audit.prepare("SELECT id FROM trading_sessions WHERE route_json->>'$.topic.topic_id'=?")
    .get(String(topic_id))?.id);
  await confirm_system(f, session);
  using seed = new DatabaseSync(f.db, { timeout: 1000 });
  const now = Date.now();
  const older = store_episode_for_tests(seed, session, now - 4);
  const newer = store_episode_for_tests(seed, session, now - 2);
  const pending = store_episode_for_tests(seed, session, now);
  store_recap_job_for_tests(seed, older, "succeeded");
  store_recap_job_for_tests(seed, newer, "succeeded");
  store_recap_job_for_tests(seed, pending, "queued");
  store_recap_for_tests(seed, older);
  const newer_text = "合成新轮回顾。";
  const newer_record = store_recap_for_tests(seed, newer, { text: newer_text });
  const command = { kind: "read_recap", episode_refs: [newer.id, older.id, pending.id] };
  const single = { kind: "read_recap", episode_ref: older.id };
  const before = protected_state(audit);
  const normal = await send(command);
  assert.ok(normal.indexOf(newer_text) >= 0 && normal.indexOf(newer_text) < normal.indexOf(recap_text));
  assert.ok(normal.includes(newer_record) && normal.includes(pending.id) && normal.includes("正在排队"));
  assert.match(await send({ ...command, episode_refs: [older.id, older.id] }), /说明.*复盘.*轮次/u);
  assert.deepEqual(protected_state(audit), before);

  const exact_text = `${recap_text}${"合".repeat(4096 - normal.length - 2)}📖`;
  store_recap_for_tests(seed, older, { text: exact_text });
  const exact = await send(command);
  assert.equal(exact.length, 4096);
  assert.ok(exact.includes(exact_text));
  const long_text = `${exact_text}。`;
  const older_record = store_recap_for_tests(seed, older, { text: long_text });
  const after = protected_state(audit);
  const compact = await send(command);
  assert.match(compact, /一次放不下.*展开第 1 项/u);
  for (const ref of [newer.id, newer_record, older.id, older_record, pending.id]) assert.ok(compact.includes(ref));
  assert.match(compact, /正在排队/u);
  assert.ok(!compact.includes(recap_text) && !compact.includes(newer_text));
  const receipt = await f.cli(["result", `--request-id=${chat_id}:${id}`, "--scope", `session:${session}`, "--telegram-user", String(user_id)]);
  assert.equal(receipt.status, 0, receipt.stderr);
  const reply = result_schema.parse(JSON.parse(receipt.stdout));
  assert.equal(reply.state, "reply");
  assert.equal(reply.text, compact);
  const stored = audit.prepare("SELECT processing_json FROM inbox_events WHERE source='telegram:781' AND source_event_id=?").get(String(id));
  const { result } = z.object({ result: combined_schema }).parse(JSON.parse(z.string().parse(stored?.processing_json)));
  assert.equal(result.text_omitted, true);
  assert.equal(result.text, compact);
  assert.equal(result.recaps[1]?.text, long_text);
  const http = combined_schema.parse(await post(f, session, { kind: "read_recap", episode_refs: [newer.id, older.id, pending.id] }));
  assert.equal(http.text_omitted, false);
  assert.equal(http.text.length, 4097);
  assert.ok(http.text.includes(long_text));
  assert.equal(await send(single, "展开第 2 项"), long_text);
  assert.deepEqual(protected_state(audit), after);

  const oversized = `${recap_text}${"合".repeat(4097 - recap_text.length)}`;
  store_recap_for_tests(seed, older, { text: oversized });
  assert.match(await send(single, "展开第 2 项"), /回顾太长.*分开问/u);
  assert.equal((await post(f, session, { kind: "read_recap", episode_ref: older.id })).text, oversized);
});

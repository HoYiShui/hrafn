import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { z } from "zod";
import { config_status, preference_change, preference_receipt, preference_state } from "../../src/contracts/preferences.js";
import { build_pre_reminder_schema_for_tests } from "../db/preference-schema-fixture.js";
import { outbox_operations } from "../../src/delivery/outbox-store.js";
import { run_transaction } from "../../src/store/db-connection.js";
import { trigger_watch, watch_row } from "../../src/watch/events.js";
import { record_topic_intent_for_tests } from "./telegram-intent-fixture.js";
import { create_telegram_fixture_for_tests, topic_id } from "./telegram-fixture.js";
import { database_operations } from "../../src/store/db-operations.js";
import { create_core_fixture_for_tests, reserve_port_for_tests, start_agent_for_tests, wait_for_for_tests } from "./core-fixture.js";

const global_path = "/v1/preferences/global";
const global_status_path = "/v1/config/status/global";
const state_response = preference_state.extend({ schema_version: z.literal(1) });
const status_response = config_status.extend({ schema_version: z.literal(1) });
const receipt_response = preference_receipt.extend({ schema_version: z.literal(1) });
const change = { action: "set", key: "language", value: "fr-FR", expected_version: 0, confirmed: true } as const;

function request(port: number, path: string, token?: string, body?: unknown, id?: string) {
  return fetch(`http://127.0.0.1:${port}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { ...(token && { Authorization: `Bearer ${token}` }), ...(id && { "Idempotency-Key": id }),
      ...(body !== undefined && { "Content-Type": "application/json" }) },
    ...(body !== undefined && { body: typeof body === "string" ? body : JSON.stringify(body) }),
    signal: AbortSignal.timeout(6000),
  });
}

async function get_config_status_for_tests(port: number, token: string, session_ref?: string) {
  const path = session_ref ? `/v1/config/status/session/${session_ref}` : global_status_path;
  const response = await request(port, path, token);
  assert.equal(response.status, 200);
  const text = await response.text();
  assert.equal(text.includes(token), false);
  return status_response.parse(JSON.parse(text));
}

async function assert_http_error(response: Response, status: number, code: string) {
  assert.equal(response.status, status);
  assert.deepEqual(await response.json(), { schema_version: 1, error: { code } });
}

test("the real CLI resolves defaults, overrides and inheritance and recovers a write after core restarts", { timeout: 45_000 }, async t => {
  const f = await create_core_fixture_for_tests(t);
  const token = randomUUID();
  const env = { CONFIG_AUTH_TOKEN: token };
  const running = await f.start(env);
  const create = await f.api("/v1/sessions", { method: "POST", id: "create", body: { name: "Synthetic preferences" } });
  assert.equal(create.status, 200);
  const { session_ref } = z.object({ session_ref: z.uuid() }).parse(await create.json());
  const session = `session:${session_ref}`;
  const cli = async (args: string[], status = 0, code?: string) => {
    const result = await f.cli(["preferences", ...args], "", env);
    assert.equal((result.stdout + result.stderr).includes(token), false);
    assert.equal(result.status, status, result.stderr);
    if (status !== 0) {
      assert.equal(result.stdout, "");
      assert.deepEqual(JSON.parse(result.stderr), { schema_version: 1, error: { code } });
      return;
    }
    assert.equal(result.stderr, "");
    return JSON.parse(result.stdout);
  };
  async function read_status(selector: string, ref?: string) {
    const result = await f.cli(["config", "status", selector], "", env);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    const status = await get_config_status_for_tests(f.port, token, ref);
    assert.deepEqual(JSON.parse(result.stdout), status);
    return status;
  }
  const initial = await cli([session]);
  const initial_status = await read_status(session, session_ref);
  assert.deepEqual(initial_status, { schema_version: 1, kind: "config_status", resource: "preferences",
    scope: initial.scope, owner_role: "agent", desired_version: { scope_version: 0, global_version: 0 }, latest_change: null,
    active_run: { state: "no_active_run" }, resolution: { state: "ready_for_new_run", effective_version: initial_status.desired_version,
      failure_reason: null, explicit: initial.explicit, effective: initial.effective } });
  assert.deepEqual(initial, { schema_version: 1, kind: "preferences", scope: { kind: "session", session_ref }, version: 0, global_version: 0,
    explicit: { language: null, timezone: null, ordinary_reminders: null, default_connection: null, timeout_ms: null, max_tokens: null }, effective: {
      language: { source: "default", value: "auto", source_version: 0 },
      timezone: { source: "default", value: "Asia/Shanghai", source_version: 0 },
      ordinary_reminders: { source: "default", value: true, source_version: 0 },
      default_connection: { source: "default", value: null, source_version: 0 },
      timeout_ms: { source: "default", value: null, source_version: 0 },
      max_tokens: { source: "default", value: null, source_version: 0 },
    } });
  const set = ["global", "set", "language", "fr-FR", "--expected-version", "0", "--request-id", "global-language", "--confirm"];
  await cli(set.slice(0, -1), 2, "INVALID_ARGUMENTS");
  const receipt = await cli(set);
  assert.deepEqual(receipt, { schema_version: 1, kind: "applied", scope: { kind: "global" }, version: 1 });
  const inherited = await cli([session]);
  assert.equal(inherited.version, 0);
  assert.equal(inherited.global_version, 1);
  assert.deepEqual(inherited.effective.language, { source: "global", value: "fr-FR", source_version: 1 });
  assert.equal((await cli([session, "set", "language", "ja", "--expected-version", "0", "--request-id", "local-language", "--confirm"])).version, 1);
  const overridden = await cli([session]);
  assert.deepEqual(overridden.effective.language, { source: "session", value: "ja", source_version: 1 });
  assert.equal(overridden.explicit.language, "ja");
  const second = await f.api("/v1/sessions", { method: "POST", id: "create-second", body: { name: "Synthetic inheritor" } });
  assert.equal(second.status, 200);
  const second_ref = z.object({ session_ref: z.uuid() }).parse(await second.json()).session_ref;
  const second_path = `/v1/preferences/session/${second_ref}`;
  const changed_global = await request(f.port, global_path, token, { ...change, value: "de", expected_version: 1 }, "global-next");
  assert.equal(changed_global.status, 200);
  const direct_state = await request(f.port, second_path, token);
  assert.equal(direct_state.status, 200);
  const following = state_response.parse(await direct_state.json());
  assert.deepEqual(await cli([`session:${second_ref}`]), following);
  assert.equal(following.version, 0);
  assert.equal(following.global_version, 2);
  assert.deepEqual(following.effective.language, { source: "global", value: "de", source_version: 2 });
  const inheriting_status = await read_status(`session:${second_ref}`, second_ref);
  assert.deepEqual(inheriting_status.desired_version, { scope_version: 0, global_version: 2 });
  assert.deepEqual(inheriting_status.resolution, { state: "ready_for_new_run", effective_version: inheriting_status.desired_version,
    failure_reason: null, explicit: following.explicit, effective: following.effective });
  assert.deepEqual(inheriting_status.active_run, { state: "no_active_run" });
  assert.equal(inheriting_status.latest_change, null);
  const still_overridden = await cli([session]);
  assert.equal(still_overridden.version, 1);
  assert.equal(still_overridden.global_version, 2);
  assert.deepEqual(still_overridden.effective.language, overridden.effective.language);
  await cli([session, "clear", "language", "--expected-version", "0", "--request-id", "clear", "--confirm"], 10, "REVISION_CONFLICT");
  assert.equal((await cli([session, "clear", "language", "--expected-version", "1", "--request-id", "clear", "--confirm"])).version, 2);
  assert.deepEqual((await cli([session])).effective.language, following.effective.language);
  await cli(["global", "clear", "language", "--expected-version", "2", "--request-id", "clear-global", "--confirm"]);
  assert.deepEqual((await cli([session])).effective.language, initial.effective.language);
  running.child.kill("SIGTERM");
  const stopped = await running.finished;
  assert.equal(stopped.status, 0, stopped.stderr);
  assert.equal((stopped.stdout + stopped.stderr).includes(token), false);
  await f.start(env);
  assert.deepEqual(await cli(set), receipt);
  assert.equal((await cli(["global"])).version, 3);
  for (const selector of [session, `session:${second_ref}`]) {
    assert.deepEqual((await cli([selector])).effective.language, initial.effective.language);
  }
  await cli(set.map(arg => arg === "fr-FR" ? "de" : arg), 10, "IDEMPOTENCY_CONFLICT");
  using sql = new DatabaseSync(f.db, { readOnly: true });
  assert.equal(sql.prepare("SELECT count(*) AS n FROM preference_requests").get()?.n, 5);
  assert.deepEqual({ ...sql.prepare("SELECT version, language FROM preferences WHERE session_id = ?").get(session_ref) },
    { version: 2, language: null });
  const global_status = await read_status("global");
  assert.deepEqual(global_status.desired_version, { scope_version: 3, global_version: 3 });
  assert.deepEqual(global_status.latest_change, { request_id: "clear-global", version: 3, expected_version: 2,
    action: "clear", key: "language", changed_at_ms: global_status.latest_change?.changed_at_ms });
  const cleared_status = await read_status(session, session_ref);
  assert.equal(cleared_status.latest_change?.request_id, "clear");
  assert.equal(cleared_status.resolution.state, "ready_for_new_run");
  assert.deepEqual(cleared_status.resolution.effective.language, initial.effective.language);
  assert.deepEqual(sql.prepare(`SELECT scope_key,version,expected_version,request_id,action,key,previous_value,language,timezone
    FROM preference_changes ORDER BY scope_key,version`).all().map(row => Object.values(row)), [
    [session_ref, 1, 0, "local-language", "set", "language", null, "ja", null],
    [session_ref, 2, 1, "clear", "clear", "language", "ja", null, null],
    ["global", 1, 0, "global-language", "set", "language", null, "fr-FR", null],
    ["global", 2, 1, "global-next", "set", "language", "fr-FR", "de", null],
    ["global", 3, 2, "clear-global", "clear", "language", "de", null, null],
  ]);
});

test("the CLI requires a current preview for connection and model parameter preferences", async t => {
  const core = await create_core_fixture_for_tests(t);
  const env = { CONFIG_AUTH_TOKEN: randomUUID() };
  await core.start(env);
  using sql = new DatabaseSync(core.db, { readOnly: true });
  const writes = () => sql.prepare("SELECT count(*) AS n FROM preference_requests").get()?.n;
  async function cli(args: string[], exit = 0, code?: string) {
    const result = await core.cli(["preferences", "global", ...args], "", env);
    assert.equal(result.status, exit, result.stderr);
    if (exit === 0) return JSON.parse(result.stdout);
    assert.equal(result.stdout, "");
    assert.equal(JSON.parse(result.stderr).error.code, code);
  }

  const edit = ["set", "timeout_ms", "3000"];
  const flags = ["--confirm", "--expected-version", "0", "--request-id", "configure-timeout"];
  for (const [key, value] of [["default_connection", "synthetic"], ["timeout_ms", "3000"], ["max_tokens", "1024"]] as const) {
    await cli(["set", key, value, ...flags], 2, "INVALID_ARGUMENTS");
  }
  await cli([...edit, "--dry-run", ...flags], 2, "INVALID_ARGUMENTS");
  const preview = await cli([...edit, "--dry-run"]);
  assert.equal(preview.kind, "preference_preview");
  assert.equal(preview.expected_version, 0);
  const confirmed = [...flags, "--preview-id", preview.preview_id];
  const changed = ["set", "timeout_ms", "4000", ...confirmed];
  await cli([...edit, ...confirmed, "--confirm"], 2, "INVALID_ARGUMENTS");
  await cli(changed, 10, "PREVIEW_CONFLICT");
  assert.equal(writes(), 0);
  const receipt = await cli([...edit, ...confirmed]);
  assert.equal(receipt.version, 1);
  assert.deepEqual(await cli([...edit, ...confirmed]), receipt);
  await cli(changed, 10, "IDEMPOTENCY_CONFLICT");
  assert.equal(writes(), 1);
  assert.equal((await cli([])).effective.timeout_ms.value, 3000);
});

test("ordinary reminders inherit per Topic and stay cancelled after clearing or restarting", { timeout: 90_000 }, async t => {
  const f = await create_core_fixture_for_tests(t);
  const tg = await create_telegram_fixture_for_tests(t);
  const token = randomUUID();
  const env = { ...tg.env_for_database(f.db), CONFIG_AUTH_TOKEN: token };
  using db = new DatabaseSync(f.db, { timeout: 3000 });
  const schema = readFileSync(new URL("../../src/store/schema.sql", import.meta.url), "utf8");
  db.exec(build_pre_reminder_schema_for_tests(schema));
  const catalog = db.prepare("SELECT type, name, tbl_name, sql FROM main.sqlite_schema ORDER BY type, name").all();
  assert.equal(createHash("sha256").update(JSON.stringify(catalog)).digest("hex"),
    "158d0c1b302a4dad958c9d1884b7cdc99161ecd4eef2f7e9ecd94e1e32b0e7d8");
  db.exec("INSERT INTO preferences (scope_key,version,language) VALUES ('global',1,'fr-FR')");
  const fingerprint = createHash("sha256").update(JSON.stringify(["global", 0, "set", "language", "fr-FR"])).digest("hex");
  db.prepare("INSERT INTO preference_requests VALUES ('legacy-language',?,1)").run(fingerprint);
  db.exec(`INSERT INTO preference_changes (scope_key,version,expected_version,request_id,action,key,language,changed_at)
    VALUES ('global',1,0,'legacy-language','set','language','fr-FR',1)`);

  const core = await f.start(env);
  const cli = async (args: string[], status = 0) => {
    const result = await f.cli(["preferences", ...args], "", env);
    assert.equal(result.status, status, result.stderr);
    return status === 0 ? JSON.parse(result.stdout) : JSON.parse(result.stderr);
  };
  const read = async (path: string) => {
    const response = await request(f.port, path, token);
    assert.equal(response.status, 200);
    return state_response.parse(await response.json());
  };
  const set = (value: unknown, expected_version: number) => ({ ...change, key: "ordinary_reminders", value, expected_version });
  const write = (path: string, body: unknown, id: string, credential = token) => request(f.port, path, credential, body, id);
  const apply = async (path: string, body: unknown, id: string, version: number) => {
    const response = await write(path, body, id);
    assert.equal(response.status, 200);
    assert.equal(receipt_response.parse(await response.json()).version, version);
  };
  await apply(global_path, change, "legacy-language", 1);
  const initial = await read(global_path);
  assert.equal(initial.explicit.ordinary_reminders, null);
  assert.deepEqual(initial.effective.ordinary_reminders, { source: "default", value: true, source_version: 0 });
  assert.equal((await get_config_status_for_tests(f.port, token)).latest_change?.request_id, "legacy-language");
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);

  async function create_topic(thread: number, name: string, update: number) {
    record_topic_intent_for_tests(f.db, update, name, { kind: "create", args: { name } }, thread);
    const lookup = db.prepare(`SELECT id, route_json FROM trading_sessions WHERE route_json->>'$.topic.topic_id'=?`);
    await wait_for_for_tests(() => !!lookup.get(String(thread)), 8000);
    const session = z.object({ id: z.uuid(), route_json: z.string() }).parse(lookup.get(String(thread)));
    return { ...session, path: `/v1/preferences/session/${session.id}`, selector: `session:${session.id}`, thread };
  }
  const a = await create_topic(topic_id, "Synthetic A", 1);
  const b = await create_topic(topic_id + 1, "Synthetic B", 2);
  const local = [b.selector, "set", "ordinary_reminders", "false", "--expected-version", "0", "--request-id", "mute-b", "--confirm"];
  assert.deepEqual(await cli(local.slice(0, -1), 2), { schema_version: 1, error: { code: "INVALID_ARGUMENTS" } });
  await assert_http_error(await write(b.path, set("false", 0), "mute-b"), 400, "INVALID_PREFERENCE_CHANGE");
  await assert_http_error(await write(b.path, set(false, 0), "mute-b", f.token), 401, "UNAUTHORIZED");
  const mute_b = await cli(local);
  assert.equal(mute_b.version, 1);
  await apply(b.path, set(false, 0), "mute-b", 1);
  await assert_http_error(await write(b.path, set(true, 0), "mute-b"), 409, "IDEMPOTENCY_CONFLICT");
  await assert_http_error(await write(b.path, set(true, 0), "stale-b"), 409, "REVISION_CONFLICT");
  await apply(global_path, set(false, 1), "global-off", 2);
  assert.deepEqual((await read(a.path)).effective.ordinary_reminders, { source: "global", value: false, source_version: 2 });
  const expected_b = { source: "session", value: false, source_version: 1 };
  assert.deepEqual((await read(b.path)).effective.ordinary_reminders, expected_b);

  async function register(session: typeof a) {
    async function post(body: object) {
      const response = await f.api(`/v1/sessions/${session.id}`, { method: "POST", body, id: randomUUID() });
      assert.equal(response.status, 200);
      return z.looseObject({}).parse(await response.json());
    }
    const draft = await post({ kind: "system_version", content: { trading_logic: "Synthetic", entry_exit_conditions: "Observe",
      position_management: "Review" } });
    const version = await post(z.looseObject({}).parse(draft.approve));
    const registration = await post({ kind: "register_watch", args: { kind: "create", draft: { kind: "observation",
      system_version_ref: version.version_ref, scope: { kind: "session", session_ref: session.id }, purpose: "Synthetic review",
      condition: "Check the next result", trigger: { kind: "review", due_at_ms: Date.now() + 120_000 } } } });
    const ref = z.uuid().parse(registration.watch_ref);
    await wait_for_for_tests(() => db.prepare("SELECT status FROM watches WHERE id=?").get(ref)?.status === "active", 8000);
    return ref;
  }
  const watch_a = await register(a);
  const watch_b = await register(b);
  await wait_for_for_tests(() => db.prepare("SELECT 1 FROM outbox_messages WHERE status IN ('queued','sending')").get() === undefined, 8000);
  const row = (ref: string) => db.prepare("SELECT status, result_remote_message_id, delivery_result_json, attempts FROM outbox_messages WHERE id=?").get(ref);
  const emit = (watch_ref: string, text: string, now = Date.now()) => trigger_watch(db,
    watch_row.parse(db.prepare("SELECT * FROM watches WHERE id=?").get(watch_ref)), now, text, { due_at_ms: now },
    { kind: "continue", due: now + 120_000 });
  const trigger = (watch_ref: string, text: string) => run_transaction(db, "write", 1, undefined, () => emit(watch_ref, text).message_ref);
  const assert_muted = (ref: string, attempts: number) => assert.deepEqual({ ...row(ref) }, {
    status: "cancelled", result_remote_message_id: null, delivery_result_json: '{"kind":"cancelled","reason":"ordinary_reminders_muted"}', attempts,
  });
  const global_muted = trigger(watch_a, "A global muted");
  assert_muted(global_muted, 0);
  await apply(global_path, set(true, 2), "global-on", 3);
  const inherited = { source: "global", value: true, source_version: 3 };
  assert.deepEqual((await read(a.path)).effective.ordinary_reminders, inherited);
  assert.deepEqual((await read(b.path)).effective.ordinary_reminders, expected_b);
  const a_live = trigger(watch_a, "A ordinary live");
  const b_muted = trigger(watch_b, "B ordinary muted");
  assert_muted(b_muted, 0);
  await wait_for_for_tests(() => row(a_live)?.status === "sent", 8000);
  const b_command = async (body: object) => {
    const response = await f.api(`/v1/sessions/${b.id}`, { method: "POST", body, id: randomUUID() });
    assert.equal(response.status, 200);
    return z.looseObject({}).parse(await response.json());
  };
  const suggested = await b_command({ kind: "arrangement", arrangement: { judgment: "观察", capital: "本次", risk: "待议" } });
  const decision = z.object({ kind: z.string(), args: z.looseObject({}) }).parse(suggested.approve);
  const { proposal_ref } = await b_command({ ...decision, args: { ...decision.args, decision: "defer" } });
  const timer = { kind: "discussion_timer", proposal_ref, purpose: "复议", due_at_ms: Date.now() + 120_000, time_zone: "UTC" };
  record_topic_intent_for_tests(f.db, 3, "查看观察安排", { kind: "list_watches" }, b.thread);
  record_topic_intent_for_tests(f.db, 4, "提醒我复议", timer, b.thread);
  const reply = db.prepare(`SELECT m.status,m.view_id,m.result_remote_message_id FROM outbox_messages m
    JOIN inbox_events e ON m.dedupe_key='telegram:reply:'||e.id WHERE e.source_event_id=?`);
  await wait_for_for_tests(() => reply.get("3")?.status === "sent" && reply.get("4")?.status === "sent", 8000);
  const approval = reply.get("4");
  assert.ok(approval?.view_id);
  assert.ok(tg.messages.get(Number(approval.result_remote_message_id))?.reply_markup);

  const owner = randomUUID();
  const claimed = run_transaction(db, "write", 1, undefined, () => {
    const now = Date.now();
    const reminder = emit(watch_a, "A claimed before mute", now);
    const claim = outbox_operations.claim_outbox_message.run(db, { owner, now });
    assert.ok(claim && claim.id === reminder.message_ref);
    return claim;
  });
  const current = () => outbox_operations.is_outbox_claim_current.run(db, {
    ...claimed, owner, source: `telegram:${tg.token.split(":")[0]}`, users: ["42"],
  });
  assert.equal(current(), true);
  await apply(global_path, set(false, 3), "mute-claimed", 4);
  assert.equal(current(), false);
  await apply(global_path, set(true, 4), "unmute-claimed", 5);
  assert.equal(current(), false);
  run_transaction(db, "write", 1, undefined, () => outbox_operations.record_outbox_outcome.run(db,
    { ...claimed, owner, now: Date.now(), outcome: { kind: "rejected", reason: "remote_rejected", retry_at: Date.now() + 1000 } }));
  assert_muted(claimed.id, 1);

  tg.hooks.set("sendMessage", ({ args }, res) => {
    if (!String(args.text).startsWith("A backed-off reminder")) return false;
    res.writeHead(429).end(JSON.stringify({ ok: false, error_code: 429, parameters: { retry_after: 60 } }));
    return true;
  });
  const retry = trigger(watch_a, "A backed-off reminder");
  await wait_for_for_tests(() => row(retry)?.status === "queued" && row(retry)?.attempts === 1, 8000);
  await apply(global_path, set(false, 5), "mute-retry", 6);
  assert_muted(retry, 1);
  await apply(global_path, set(true, 6), "unmute-retry", 7);
  tg.hooks.delete("sendMessage");

  core.child.kill("SIGTERM");
  assert.equal((await core.finished).status, 0);
  const restarted = await f.start(env);
  assert.deepEqual(await cli(local), mute_b);
  const before_clear = await read(b.path);
  assert.equal(before_clear.explicit.ordinary_reminders, false);
  assert.deepEqual(before_clear.effective.ordinary_reminders, expected_b);
  const clear = [b.selector, "clear", "ordinary_reminders", "--expected-version", "1", "--request-id", "clear-b", "--confirm"];
  assert.equal((await cli(clear)).version, 2);
  const after_clear = await read(b.path);
  assert.deepEqual(await cli([b.selector]), after_clear);
  assert.equal(after_clear.explicit.ordinary_reminders, null);
  assert.deepEqual(after_clear.effective.ordinary_reminders, { source: "global", value: true, source_version: 7 });
  assert.deepEqual((await read(a.path)).effective.ordinary_reminders, after_clear.effective.ordinary_reminders);
  assert.deepEqual(after_clear.effective.language, { ...initial.effective.language, source_version: 7 });
  const b_live = trigger(watch_b, "B ordinary after clearing");
  await wait_for_for_tests(() => row(b_live)?.status === "sent", 8000);
  restarted.child.kill("SIGTERM");
  assert.equal((await restarted.finished).status, 0);
  await f.start(env);
  assert.deepEqual(await read(b.path), after_clear);
  assert.deepEqual((await read(a.path)).effective.ordinary_reminders, after_clear.effective.ordinary_reminders);
  assert_muted(global_muted, 0);
  assert_muted(b_muted, 0);
  assert_muted(retry, 1);
  assert.deepEqual(tg.calls.filter(call => call.method === "sendMessage" && /ordinary|global muted|claimed before|backed-off/u.test(String(call.args.text)))
    .map(call => [call.args.message_thread_id, String(call.args.text).split("\n")[0]]),
    [[a.thread, "A ordinary live"], [a.thread, "A backed-off reminder"], [b.thread, "B ordinary after clearing"]]);
  assert.deepEqual(db.prepare("SELECT id,route_json FROM trading_sessions ORDER BY route_json").all().map(r => ({ ...r })),
    [a, b].map(({ id, route_json }) => ({ id, route_json })));
});

test("management authorization is opt-in and isolated from both ordinary and tool credentials", { timeout: 30_000 }, async t => {
  const f = await create_core_fixture_for_tests(t);
  const management = randomUUID();
  const tools = randomUUID();
  const tool_port = await reserve_port_for_tests();
  const disabled = await f.start();
  await assert_http_error(await request(f.port, global_path, management), 401, "UNAUTHORIZED");
  await assert_http_error(await request(f.port, global_status_path, management), 401, "UNAUTHORIZED");
  await assert_http_error(await request(f.port, global_path, f.token, change, "denied"), 401, "UNAUTHORIZED");
  for (const args of [["preferences", "global"], ["config", "status", "global"]]) {
    const missing_config = await f.cli(args);
    assert.equal(missing_config.status, 7);
    assert.deepEqual(JSON.parse(missing_config.stderr), { schema_version: 1, error: { code: "API_CONFIG" } });
  }
  disabled.child.kill("SIGTERM");
  assert.equal((await disabled.finished).status, 0);
  await f.start({ API_AUTH_TOKEN: undefined, CONFIG_AUTH_TOKEN: management, TOOL_RUNTIME_PORT: String(tool_port), TOOL_RUNTIME_TOKEN: tools });
  for (const token of [undefined, f.token, tools]) {
    await assert_http_error(await request(f.port, global_path, token), 401, "UNAUTHORIZED");
    await assert_http_error(await request(f.port, global_status_path, token), 401, "UNAUTHORIZED");
    await assert_http_error(await request(f.port, global_path, token, change, "denied"), 401, "UNAUTHORIZED");
  }
  await assert_http_error(await request(f.port, "/v1/health", management), 401, "UNAUTHORIZED");
  await assert_http_error(await request(tool_port, global_path, tools, change, "denied"), 401, "UNAUTHORIZED");
  await assert_http_error(await request(tool_port, global_status_path, tools), 401, "UNAUTHORIZED");
  await assert_http_error(await request(f.port, global_status_path, management, change), 404, "NOT_FOUND");
  assert.deepEqual((await get_config_status_for_tests(f.port, management)).desired_version, { scope_version: 0, global_version: 0 });
  await assert_http_error(await request(tool_port, "/v1/tools", management, {}), 401, "UNAUTHORIZED");
  const allowed = await request(f.port, global_path, management);
  assert.equal(allowed.status, 200);
  const text = await allowed.text();
  assert.equal(JSON.parse(text).version, 0);
  for (const token of [management, tools, f.token]) assert.equal(text.includes(token), false);
  for (const name of ["get_preferences", "get_config_status", "update_preference"]) {
    assert.equal(Object.hasOwn(database_operations, name), false);
  }
});

test("HTTP validates the write contract and admits one writer per scope version", { timeout: 25_000 }, async t => {
  const f = await create_core_fixture_for_tests(t);
  const management = randomUUID();
  await f.start({ CONFIG_AUTH_TOKEN: management });
  const read = (path = global_path) => request(f.port, path, management);
  const write = (body: unknown, id?: string, path = global_path) => request(f.port, path, management, body, id);
  const create = await f.api("/v1/sessions", { method: "POST", id: "archive-fixture", body: { name: "Synthetic Session" } });
  assert.equal(create.status, 200);
  const { session_ref } = z.object({ session_ref: z.uuid() }).parse(await create.json());
  const session_path = `/v1/preferences/session/${session_ref}`;
  using sql = new DatabaseSync(f.db, { timeout: 1000 });
  const activity = sql.prepare("SELECT (SELECT count(*) FROM inbox_events) AS inbox, (SELECT count(*) FROM agent_runs) AS runs");
  const before = activity.get();
  await assert_http_error(await read("/v1/preferences/session/invalid"), 400, "INVALID_SCOPE");
  const missing_path = `/v1/preferences/session/${randomUUID()}`;
  await assert_http_error(await read(missing_path), 404, "NOT_FOUND");
  await assert_http_error(await write(change, "missing", missing_path), 404, "NOT_FOUND");
  await assert_http_error(await read(`${global_path}?scope=session`), 400, "INVALID_QUERY");
  await assert_http_error(await write(change), 400, "INVALID_REQUEST_ID");
  await assert_http_error(await write(change, ".."), 400, "INVALID_REQUEST_ID");
  await assert_http_error(await write('{"confirmed":true,"confirmed":false}', "duplicate-key"), 400, "INVALID_JSON");
  for (const invalid of [
    { ...change, confirmed: undefined }, { ...change, confirmed: false }, { ...change, expected_version: undefined },
    { ...change, expected_version: -1 }, { ...change, expected_version: Number.MAX_SAFE_INTEGER + 1 },
    { ...change, key: "model" }, { ...change, scope: { kind: "global" } }, { ...change, telegram: true },
    { ...change, value: "bad locale" }, { ...change, key: "timezone", value: "Mars/Olympus" },
    { ...change, key: "timezone", value: "+09:00" }, { ...change, action: "clear" },
  ]) await assert_http_error(await write(invalid, "reusable"), 400, "INVALID_PREFERENCE_CHANGE");
  const valid_change = { ...change, key: "timezone", value: "Europe/Paris" };
  const results = await Promise.all([write(valid_change, "reusable"), write(valid_change, "other")]);
  assert.deepEqual(results.map(result => result.status).sort(), [200, 409]);
  const winner = results[0]?.status === 200 ? "reusable" : "other";
  const accepted = results.find(result => result.status === 200);
  const stale = results.find(result => result.status === 409);
  assert.ok(accepted && stale);
  assert.equal(receipt_response.parse(await accepted.json()).version, 1);
  await assert_http_error(stale, 409, "REVISION_CONFLICT");
  await assert_http_error(await write(valid_change, winner, session_path), 409, "IDEMPOTENCY_CONFLICT");
  const applied = await write({ ...valid_change, value: "UTC" }, "session-timezone", session_path);
  assert.equal(applied.status, 200);
  const state = state_response.parse(await (await read(session_path)).json());
  assert.deepEqual(state.effective.timezone, { value: "UTC", source: "session", source_version: 1 });
  sql.prepare("UPDATE trading_sessions SET status = 'archived', archived_at = created_at WHERE id = ?").run(session_ref);
  await assert_http_error(await read(session_path), 409, "SESSION_ARCHIVED");
  await assert_http_error(await write({ ...valid_change, value: "UTC" }, "session-timezone", session_path), 409, "SESSION_ARCHIVED");
  await assert_http_error(await write({ ...valid_change, expected_version: 1 }, "archived", session_path), 409, "SESSION_ARCHIVED");
  const status_path = `/v1/config/status/session/${session_ref}`;
  await assert_http_error(await read(status_path), 409, "SESSION_ARCHIVED");
  await assert_http_error(await read("/v1/config/status/session/invalid"), 400, "INVALID_SCOPE");
  await assert_http_error(await read(`/v1/config/status/session/${randomUUID()}`), 404, "NOT_FOUND");
  await assert_http_error(await read(`${global_status_path}?scope=session`), 400, "INVALID_QUERY");
  const archived = await f.cli(["config", "status", `session:${session_ref}`], "", { CONFIG_AUTH_TOKEN: management });
  assert.equal(archived.status, 10);
  assert.deepEqual(JSON.parse(archived.stderr), { schema_version: 1, error: { code: "SESSION_ARCHIVED" } });
  assert.equal(sql.prepare("SELECT count(*) AS n FROM preference_requests").get()?.n, 2);
  assert.equal(sql.prepare("SELECT count(*) AS n FROM preference_changes").get()?.n, 2);
  assert.deepEqual(activity.get(), before);
});

test("legacy receipts survive upgrade and an audit failure rolls back the entire write", { timeout: 30_000 }, async t => {
  const f = await create_core_fixture_for_tests(t);
  const management = randomUUID();
  const env = { CONFIG_AUTH_TOKEN: management };
  const schema = readFileSync(new URL("../../src/store/schema.sql", import.meta.url), "utf8");
  const fingerprint = createHash("sha256").update(JSON.stringify(["global", 0, "set", "language", "fr-FR"])).digest("hex");
  using db = new DatabaseSync(f.db, { timeout: 2000 });
  db.exec(`${build_pre_reminder_schema_for_tests(schema)}
    DROP VIEW model_config_history; DROP TABLE model_config_updates;
    DROP TABLE run_model_bindings; DROP TABLE model_config_changes; DROP TABLE preference_changes;
    INSERT INTO preferences (scope_key,version,language) VALUES ('global',1,'fr-FR');`);
  // Match the #62 catalog before starting Core so fixture drift fails here.
  const catalog = db.prepare("SELECT type, name, tbl_name, sql FROM main.sqlite_schema ORDER BY type, name").all();
  assert.equal(createHash("sha256").update(JSON.stringify(catalog)).digest("hex"),
    "fbc0c0edd91bc50ed86722bec7b2b7a77d01adde404576f415c2e12a8c7f2eab");
  db.prepare("INSERT INTO preference_requests VALUES ('legacy',?,1)").run(fingerprint);
  const core = await f.start(env);
  const read = () => get_config_status_for_tests(f.port, management);
  assert.equal((await read()).latest_change, null);
  assert.deepEqual((await read()).desired_version, { scope_version: 1, global_version: 1 });
  const retry = await request(f.port, global_path, management, change, "legacy");
  assert.equal(retry.status, 200);
  assert.equal(receipt_response.parse(await retry.json()).version, 1);
  assert.equal(db.prepare("SELECT count(*) AS n FROM preference_changes").get()?.n, 0);

  db.exec(`CREATE TRIGGER test_audit_failure BEFORE INSERT ON preference_changes
    BEGIN SELECT RAISE(ABORT,'synthetic failure'); END;`);
  const update = { ...change, value: "ja", expected_version: 1 };
  await assert_http_error(await request(f.port, global_path, management, update, "next"), 503, "CORE_UNAVAILABLE");
  assert.equal(db.prepare("SELECT language FROM preferences WHERE scope_key='global'").get()?.language, "fr-FR");
  assert.equal(db.prepare("SELECT count(*) AS n FROM preference_requests").get()?.n, 1);
  assert.equal(db.prepare("SELECT count(*) AS n FROM preference_changes").get()?.n, 0);
  db.exec("DROP TRIGGER test_audit_failure");
  assert.equal((await request(f.port, global_path, management, update, "next")).status, 200);
  assert.deepEqual({ ...db.prepare("SELECT expected_version,version,previous_value,language,timezone FROM preference_changes").get() },
    { expected_version: 1, version: 2, previous_value: "fr-FR", language: "ja", timezone: null });
  const before = await read();
  core.child.kill("SIGTERM");
  assert.equal((await core.finished).status, 0);
  await f.start(env);
  assert.deepEqual(await read(), before);
  assert.equal(db.prepare("SELECT count(*) AS n FROM preference_requests").get()?.n, 2);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);

  // Simulate an invalid value left by an out-of-band writer of a legacy DB.
  const raw = "invalid synthetic value";
  db.prepare("UPDATE preferences SET timezone=? WHERE scope_key='global'").run(raw);
  const failed = await read();
  assert.deepEqual(failed.desired_version, { scope_version: 2, global_version: 2 });
  assert.deepEqual(failed.resolution, { state: "failed", effective_version: null, failure_reason: "INVALID_STORED_PREFERENCES" });
  const status = await f.cli(["config", "status", "global"], "", env);
  assert.equal(status.status, 0, status.stderr);
  assert.equal(status.stdout.includes(raw), false);
  assert.deepEqual(JSON.parse(status.stdout), failed);
});

test("model requests use scoped preferences from the first persisted request of each Run", { timeout: 90_000 }, async t => {
  const app = await create_core_fixture_for_tests(t);
  const config_token = randomUUID();
  const model_key = randomUUID();
  const tools = { TOOL_RUNTIME_PORT: String(await reserve_port_for_tests()), TOOL_RUNTIME_TOKEN: randomUUID() };
  // This case compares the full non-streaming request before and after takeover.
  const core_env = { ...tools, CONFIG_AUTH_TOKEN: config_token, HRAFN_SESSION_MESSAGES_STREAM: "false" };
  const pending: { path: string | undefined; raw: string; response: ServerResponse }[] = [];
  const server = createServer((req, response) => {
    let raw = "";
    req.setEncoding("utf8").on("data", chunk => { raw += chunk; });
    req.on("end", () => pending.push({ path: req.url, raw, response }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const { port: model_port } = address;
  t.after(() => {
    const closed = new Promise<void>(resolve => server.close(() => resolve()));
    server.closeAllConnections();
    return closed;
  });
  const model = "synthetic-preferences";
  async function start_agent() {
    return start_agent_for_tests(t, {
      ...tools, HRAFN_DB_PATH: app.db, TEST_MODEL_KEY: model_key, TEST_MODEL: model,
      TEST_MODEL_URL: `http://127.0.0.1:${model_port}`, TEST_MODEL_MAX: "512", TEST_MODEL_TIMEOUT: "8000",
    }, 8000);
  }
  const core = await app.start(core_env);
  using sql = new DatabaseSync(app.db, { readOnly: true, timeout: 1000 });
  const requests = sql.prepare(`SELECT m.request_json FROM model_calls m JOIN checkpoints c ON c.id=m.input_checkpoint_id
    WHERE c.state_json->>'$.active_input_ref'=? ORDER BY c.sequence`);
  const run = sql.prepare(`SELECT r.id,r.status FROM agent_runs r JOIN inbox_events e ON e.run_id=r.id WHERE e.id=?`);
  const model_body = z.looseObject({ system: z.string(), messages: z.array(z.object({ content: z.unknown() })),
    tools: z.array(z.unknown()), model: z.literal(model), max_tokens: z.literal(512), stream: z.literal(false) });
  type ModelBody = z.infer<typeof model_body>;
  const private_b = "Synthetic private Session B input";
  const create_session = async (name: string) => {
    const response = await app.api("/v1/sessions", { method: "POST", id: randomUUID(), body: { name } });
    assert.equal(response.status, 200);
    return z.object({ session_ref: z.uuid() }).parse(await response.json()).session_ref;
  };
  const a = await create_session("Synthetic Session A");
  const b = await create_session("Synthetic Session B");
  const b_path = `/v1/preferences/session/${b}`;
  const write = async (path: string, body: z.input<typeof preference_change>) => {
    const response = await request(app.port, path, config_token, body, randomUUID());
    assert.equal(response.status, 200, await response.text());
  };
  const cli = async (args: string[], version: number) => {
    const result = await app.cli(["preferences", ...args, "--expected-version", String(version),
      "--request-id", randomUUID(), "--confirm"], "", { CONFIG_AUTH_TOKEN: config_token });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(receipt_response.parse(JSON.parse(result.stdout)).version, version + 1);
  };
  async function send_message(session: string | null, text: string) {
    const response = await app.api(`/v1/messages${session ? `?scope=session:${session}` : ""}`,
      { method: "POST", id: randomUUID(), body: { text } });
    assert.equal(response.status, 201);
    return z.object({ event_ref: z.uuid() }).parse(await response.json()).event_ref;
  }
  let index = 0;
  async function capture(language: string, timezone: string | null, session: string | null) {
    await wait_for_for_tests(() => pending.length > index, 20_000);
    const { path, raw, response } = pending[index++]!;
    assert.equal(path, "/v1/messages");
    for (const value of [config_token, model_key, tools.TOOL_RUNTIME_TOKEN, app.token]) assert.ok(!raw.includes(value));
    if (session !== b) {
      assert.ok(!raw.includes(b));
      assert.ok(!raw.includes(private_b));
    }
    const body = model_body.parse(JSON.parse(raw));
    assert.deepEqual(Object.keys(body).sort(), ["max_tokens", "messages", "model", "stream", "system", "tools"]);
    assert.match(body.system, session ? /in one TradingSession/ : /in General/);
    assert.match(body.system, /report its window_end_ms as the UTC close/);
    if (session) assert.match(body.system, /Give the UTC time, instrument, interval, and exact close/);
    if (language === "auto") {
      assert.match(body.system, /in the user's language/);
      assert.doesNotMatch(body.system, /configured reply language/);
    } else {
      assert.ok(body.system.includes(`configured reply language (${language})`));
      assert.doesNotMatch(body.system, /in the user's language|中文示例/);
    }
    if (timezone) {
      assert.ok(body.system.includes(`add local times in ${timezone} alongside source times`));
      assert.match(body.system, /Keep required UTC times/);
    } else assert.doesNotMatch(body.system, /For display only|Asia\/Shanghai/);
    return { body, response };
  }
  function reply(response: ServerResponse, tool_name?: string) {
    const content = tool_name ? [{ type: "tool_use", name: tool_name, input: {}, id: "preferences-read" }]
      : [{ type: "text", text: "Synthetic model reply" }];
    response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ model, role: "assistant",
      type: "message", id: randomUUID(), usage: { input_tokens: 42, output_tokens: 12 }, content,
      stop_reason: tool_name ? "tool_use" : "end_turn" }));
  }
  async function finish(ref: string, response: ServerResponse) {
    reply(response);
    await wait_for_for_tests(() => run.get(ref)?.status === "succeeded", 8000);
  }
  async function round(session: string | null, text: string, language: string, timezone: string | null): Promise<ModelBody> {
    const ref = await send_message(session, text);
    const { body, response } = await capture(language, timezone, session);
    await finish(ref, response);
    return body;
  }
  const status = (session?: string) => get_config_status_for_tests(app.port, config_token, session);
  const queued = await send_message(a, "默认偏好");
  assert.deepEqual((await status(a)).active_run, { state: "no_active_run" });
  assert.deepEqual((await status()).active_run, { state: "no_active_run" });
  const agent = await start_agent();
  await finish(queued, (await capture("auto", null, a)).response);
  const legacy = await send_message(null, "默认 General 请求");
  const first = await capture("auto", null, null);
  const legacy_request = requests.get(legacy)?.request_json;
  assert.equal(typeof legacy_request, "string");
  await cli(["global", "set", "language", "fr-FR"], 0);
  await write(global_path, { ...change, key: "timezone", value: "Europe/Paris", expected_version: 1 });
  const during_first = await status();
  assert.deepEqual(during_first.desired_version, { scope_version: 2, global_version: 2 });
  assert.equal(during_first.resolution.state, "ready_for_new_run");
  assert.deepEqual(during_first.resolution.effective_version, during_first.desired_version);
  assert.deepEqual(during_first.active_run, { state: "adopted", run_ref: run.get(legacy)?.id, run_status: "running",
    applied_version: { scope_version: 0, global_version: 0 } });
  reply(first.response, "get_health_status");
  const legacy_followup = await capture("auto", null, null);
  assert.equal(legacy_followup.body.system, first.body.system);
  assert.equal(legacy_followup.body.messages.length, first.body.messages.length + 2);
  await finish(legacy, legacy_followup.response);
  assert.equal(requests.all(legacy).length, 2);
  assert.equal(requests.get(legacy)?.request_json, legacy_request);
  const general = await round(null, "新 General 请求", "fr-FR", "Europe/Paris");
  assert.deepEqual(general.tools, first.body.tools);

  await cli([`session:${b}`, "set", "language", "ja"], 0);
  await write(b_path, { ...change, key: "timezone", value: "Asia/Tokyo", expected_version: 1 });
  await round(b, private_b, "ja", "Asia/Tokyo");
  const a_ref = await send_message(a, "继承全局偏好的请求");
  const a_first = await capture("fr-FR", "Europe/Paris", a);
  const a_request = requests.get(a_ref)?.request_json;
  const a_run = run.get(a_ref)?.id;
  assert.equal(typeof a_request, "string");
  assert.equal(typeof a_run, "string");
  await write(global_path, { ...change, value: "de-DE", expected_version: 2 });
  await write(global_path, { ...change, key: "timezone", value: "America/New_York", expected_version: 3 });
  agent.child.kill("SIGTERM");
  assert.equal((await agent.finished).status, 0);
  core.child.kill("SIGTERM");
  assert.equal((await core.finished).status, 0);
  await app.start(core_env);
  const offline = await status(a);
  assert.deepEqual(offline.desired_version, { scope_version: 0, global_version: 4 });
  assert.equal(offline.active_run.state, "adopted");
  assert.deepEqual(offline.active_run.applied_version, { scope_version: 0, global_version: 2 });
  assert.equal(offline.active_run.run_ref, a_run);
  assert.deepEqual((await status(b)).active_run, { state: "no_active_run" });
  await start_agent();
  const a_retry = await capture("fr-FR", "Europe/Paris", a);
  assert.deepEqual(a_retry.body, a_first.body);
  const recovered = (await status(a)).active_run;
  assert.deepEqual(recovered, { ...offline.active_run, run_status: "running" });
  // Admit this follower at the next model boundary, before the active input completes.
  const a_follower = await send_message(a, "同一 Run 的下一条输入");
  reply(a_retry.response, "build_session_context");
  const a_followup = await capture("fr-FR", "Europe/Paris", a);
  assert.equal(a_followup.body.system, a_first.body.system);
  assert.equal(a_followup.body.messages.length, a_first.body.messages.length + 2);
  assert.equal(run.get(a_follower)?.id, a_run);
  reply(a_followup.response);
  const a_next_input = await capture("fr-FR", "Europe/Paris", a);
  assert.equal(a_next_input.body.system, a_first.body.system);
  assert.equal(run.get(a_follower)?.id, a_run);
  // A late unbound input must instead adopt the new settings in a fresh Run.
  const next = await send_message(a, "下一轮继承更新");
  await finish(a_follower, a_next_input.response);
  assert.equal(run.get(a_ref)?.id, a_run);
  assert.equal(requests.all(a_ref).length, 2);
  assert.equal(requests.get(a_ref)?.request_json, a_request);

  const next_request = await capture("de-DE", "America/New_York", a);
  assert.notEqual(run.get(next)?.id, a_run);
  const next_status = await status(a);
  assert.deepEqual(next_status.active_run, { state: "adopted", run_ref: run.get(next)?.id, run_status: "running",
    applied_version: { scope_version: 0, global_version: 4 } });
  await finish(next, next_request.response);
  await round(null, "重启后的 General", "de-DE", "America/New_York");
  await round(b, "覆盖继续生效", "ja", "Asia/Tokyo");
  await cli([`session:${b}`, "clear", "language"], 2);
  await round(b, "清除语言后继续覆盖时区", "de-DE", "Asia/Tokyo");
  await write(b_path, { action: "clear", key: "timezone", expected_version: 3, confirmed: true });
  await round(b, "清除时区后继续继承", "de-DE", "America/New_York");
  await cli([`session:${a}`, "set", "language", "auto"], 0);
  await round(a, "Language follows this active input", "auto", "America/New_York");
  await cli(["global", "clear", "language"], 4);
  await write(global_path, { action: "clear", key: "timezone", expected_version: 5, confirmed: true });
  const cleared = await round(null, "恢复默认 General 请求", "auto", null);
  assert.equal(cleared.system, first.body.system);
  assert.deepEqual(cleared.tools, first.body.tools);
  assert.equal(pending.length, index);
});

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { z } from "zod";
import { telegram_config_path, telegram_config_preview, telegram_config_receipt, telegram_config_status,
  type TelegramChange } from "../../src/contracts/telegram-config.js";
import { create_core_fixture_for_tests, wait_for_for_tests } from "./core-fixture.js";
import { enqueue_telegram_reply_for_tests } from "./telegram-intent-fixture.js";
import { chat_id, create_telegram_fixture_for_tests, telegram_message_for_tests, topic_id } from "./telegram-fixture.js";

test("managed Telegram applies confirmed Topic routes and revokes ingress while disabled", { timeout: 30_000 }, async t => {
  const core = await create_core_fixture_for_tests(t);
  const telegram = await create_telegram_fixture_for_tests(t);
  const admin = "synthetic-telegram-management-token";
  telegram.hooks.set("getMe", (_, response) => {
    response.end(JSON.stringify({ ok: true, result: { id: 781, is_bot: true } }));
    return true;
  });
  await core.start({ ...telegram.env_for_database(core.db), CONFIG_AUTH_TOKEN: admin });
  using db = new DatabaseSync(core.db, { timeout: 2000 });
  const session = randomUUID();
  db.exec(`INSERT INTO trading_systems (id,name,status,created_at,updated_at) VALUES ('system-one','Topic One','draft',1,1);
    INSERT INTO trading_sessions (id,system_id,status,route_json,schema_version,created_at)
      VALUES ('${session}','system-one','active','{"channel":"http"}',1,1);
    INSERT INTO conversation_scopes (id,kind,session_id,created_at) VALUES ('scope-one','session','${session}',1);`);

  function request(path: string, body?: object, id?: string) {
    return fetch(`http://127.0.0.1:${core.port}${telegram_config_path}${path}`, {
      method: body ? "POST" : "GET",
      headers: { authorization: `Bearer ${admin}`, "content-type": "application/json", ...(id && { "idempotency-key": id }) },
      ...(body && { body: JSON.stringify(body) }), signal: AbortSignal.timeout(5000),
    });
  }
  const versioned_response = { schema_version: z.literal(1) };
  async function change(operation: TelegramChange, id: string, version: number, preview?: z.infer<typeof telegram_config_preview>) {
    if (!preview) {
      const preview_response = await request("/preview", operation);
      assert.equal(preview_response.status, 200);
      preview = telegram_config_preview.extend(versioned_response).parse(await preview_response.json());
    }
    assert.deepEqual(preview.conflicts, []);
    assert.equal(preview.expected_version, version - 1);
    const body = { operation, expected_version: preview.expected_version, preview_id: preview.preview_id };
    const response = await request("", body, id);
    assert.equal(response.status, 200);
    const receipt = telegram_config_receipt.extend(versioned_response).parse(await response.json());
    assert.equal(receipt.desired_version, version);
    const replay = await request("", body, id);
    assert.equal(replay.status, 200);
    assert.deepEqual(await replay.json(), receipt);
    const deadline = Date.now() + 5000;
    for (;;) {
      const status = telegram_config_status.extend(versioned_response).parse(await (await request("")).json());
      assert.notEqual(status.state, "failed");
      if (status.effective_version === version) return status;
      assert.ok(Date.now() < deadline, `Telegram version ${version} did not take effect`);
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  }

  assert.equal((await core.api(telegram_config_path)).status, 401);
  assert.equal((await core.cli(["channel", "status"], "", { CONFIG_AUTH_TOKEN: core.token })).status, 8);
  const dry_run = await core.cli(["config", "import", "telegram", "--dry-run"], "", { CONFIG_AUTH_TOKEN: admin });
  assert.equal(dry_run.status, 0, dry_run.stderr);
  const import_preview = telegram_config_preview.extend(versioned_response).parse(JSON.parse(dry_run.stdout));
  assert.equal(import_preview.expected_version, 0);
  assert.deepEqual(import_preview.conflicts, []);
  const confirmed = ["--confirm", "--expected-version", "0", "--preview-id", import_preview.preview_id, "--request-id", "import-telegram"];
  const cli = (args: string[]) => core.cli(args, "", { CONFIG_AUTH_TOKEN: admin });
  assert.equal(db.prepare("SELECT COUNT(*) n FROM telegram_config_changes").get()?.n, 0);
  const confirmed_import = await cli(["config", "import", "telegram", ...confirmed]);
  assert.equal(confirmed_import.status, 0, confirmed_import.stderr);
  const replay = await cli(["channel", "import", ...confirmed]);
  assert.equal(replay.status, 0, replay.stderr);
  assert.deepEqual(JSON.parse(replay.stdout), JSON.parse(confirmed_import.stdout));
  const conflict = await cli(["channel", "disable", ...confirmed]);
  assert.equal(conflict.status, 10, conflict.stderr);
  assert.equal(JSON.parse(conflict.stderr).error.code, "IDEMPOTENCY_CONFLICT");

  const imported = await change({ action: "import" }, "import-telegram", 1, import_preview);
  assert.equal(imported.state, "effective");
  for (const args of [["channel", "status"], ["config", "status", "telegram"]]) {
    const result = await core.cli(args, "", { CONFIG_AUTH_TOKEN: admin });
    assert.equal(result.status, 0, result.stderr);
    assert.ok(!(result.stdout + result.stderr).includes(admin));
    const status = telegram_config_status.extend(versioned_response).parse(JSON.parse(result.stdout));
    assert.equal(status.source, "managed");
    assert.equal(status.state, imported.state);
    assert.equal(status.desired_version, imported.desired_version);
    assert.equal(status.effective_version, imported.effective_version);
  }
  const assignment = { action: "route", session_ref: session, chat_id: String(chat_id), topic_id: String(topic_id) } as const;
  assert.equal((await request("/preview", { ...assignment, topic_id: "1" })).status, 400);
  await change(assignment, "route-topic-one", 2);

  telegram.updates.push(
    telegram_message_for_tests(10, "请确认收到消息"),
    telegram_message_for_tests(11, "请确认收到消息", { thread: topic_id }),
    telegram_message_for_tests(12, "请确认收到消息", { thread: topic_id + 1 }),
  );
  await wait_for_for_tests(() => telegram.calls.some(call => call.method === "getUpdates" && call.args.offset === 13));
  await enqueue_telegram_reply_for_tests(core.db, 10);
  await wait_for_for_tests(() => telegram.messages.size === 3);
  const created = z.uuid().parse(db.prepare(`SELECT id FROM trading_sessions WHERE route_json->>'$.topic.topic_id'=?`)
    .get(String(topic_id + 1))?.id);
  assert.deepEqual(db.prepare(`SELECT i.source_event_id,c.kind,c.session_id FROM inbox_events i
    JOIN conversation_scopes c ON c.id=i.scope_id ORDER BY i.source_event_id`).all().map(row => Object.values(row)),
    [["10", "general", null], ["11", "session", session], ["12", "session", created]]);
  const replies = [...telegram.messages.values()];
  assert.ok(replies.some(message => message.text === `请确认收到消息 · ${chat_id}:10` && message.message_thread_id === undefined));
  for (const thread of [topic_id, topic_id + 1]) {
    assert.ok(replies.some(message => message.message_thread_id === thread && String(message.text).includes("收到")));
  }

  assert.equal((await change({ action: "disable" }, "disable-telegram", 3)).state, "disabled");
  const call_count = telegram.calls.length;
  telegram.updates.push(telegram_message_for_tests(13, "请确认收到消息", { thread: topic_id }));
  assert.equal((await core.api("/v1/health")).status, 200);
  assert.equal(telegram.calls.length, call_count);
  assert.equal(telegram.messages.size, 3);
  assert.equal(db.prepare("SELECT id FROM inbox_events WHERE source_event_id='13'").get(), undefined);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM telegram_config_changes").get()?.n, 3);
});

test("in-place Telegram rotation takes effect on the next poll and delivery", { timeout: 20_000 }, async t => {
  const core = await create_core_fixture_for_tests(t);
  const telegram = await create_telegram_fixture_for_tests(t);
  const env = telegram.env_for_database(core.db);
  const admin = randomUUID();
  const rejected_token = `781:${randomUUID()}`;
  const corrected_token = `781:${randomUUID()}`;
  telegram.tokens.add(rejected_token);
  telegram.tokens.add(corrected_token);

  let rejected_poll = false;
  let rejected_send = false;
  let corrected_poll = false;
  let corrected_send = false;
  let first_poll = false;
  function reject_credential(response: ServerResponse, token: string) {
    response.writeHead(401).end(JSON.stringify({ ok: false, error_code: 401, description: `Rejected ${token}` }));
    return true;
  }
  telegram.hooks.set("getUpdates", (_, response, token) => {
    if (token === rejected_token && !rejected_poll) {
      rejected_poll = true;
      return reject_credential(response, token);
    }
    if (token === telegram.token) first_poll = true;
    if (token === corrected_token) corrected_poll = true;
    return false;
  });
  telegram.hooks.set("sendMessage", (_, response, token) => {
    if (token === rejected_token) {
      rejected_send = true;
      return reject_credential(response, token);
    }
    if (token === corrected_token) corrected_send = true;
    return false;
  });

  const running = await core.start({ ...env, CONFIG_AUTH_TOKEN: admin });
  using db = new DatabaseSync(core.db, { timeout: 2000, readOnly: true });
  const receipt = () => db.prepare("SELECT status,delivery_result_json FROM outbox_messages ORDER BY rowid DESC LIMIT 1").get();
  const secrets = [telegram.token, rejected_token, corrected_token];
  const rotate = async (token: string) => {
    const result = await core.cli(["credential", "telegram", "rotate", env.HRAFN_TELEGRAM_CREDENTIAL_REF, "--stdin"],
      JSON.stringify({ token }), { CONFIG_AUTH_TOKEN: admin });
    assert.ok(secrets.every(secret => !(result.stdout + result.stderr).includes(secret)));
    assert.equal(result.status, 0, result.stderr);
  };

  await wait_for_for_tests(() => first_poll);
  await rotate(rejected_token);
  await wait_for_for_tests(() => rejected_poll);
  telegram.updates.push(telegram_message_for_tests(10, "请确认收到消息"));
  await enqueue_telegram_reply_for_tests(core.db, 10);
  await wait_for_for_tests(() => rejected_send && receipt()?.status === "dead_letter");
  assert.equal(JSON.parse(String(receipt()?.delivery_result_json)).reason, "remote_rejected");

  await rotate(corrected_token);
  telegram.updates.push(
    telegram_message_for_tests(11, `Echoed credential: ${corrected_token}`),
    telegram_message_for_tests(12, "请确认收到消息"),
  );
  await enqueue_telegram_reply_for_tests(core.db, 12);
  await wait_for_for_tests(() => corrected_poll && corrected_send && receipt()?.status === "sent");
  assert.deepEqual(db.prepare("SELECT source_event_id FROM inbox_events ORDER BY seq").all().map(row => row.source_event_id), ["10", "12"]);
  assert.deepEqual([...telegram.messages.values()].map(message => message.text), [`请确认收到消息 · ${chat_id}:12`]);
  for (const path of [core.db, `${core.db}-wal`]) {
    const persisted = readFileSync(path);
    assert.ok(secrets.every(secret => !persisted.includes(secret)));
  }
  function configure(path: string, body: object) {
    return fetch(`http://127.0.0.1:${core.port}${telegram_config_path}${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${admin}`, "content-type": "application/json", "idempotency-key": randomUUID() },
      body: JSON.stringify(body), signal: AbortSignal.timeout(5000),
    });
  }
  const revoke = { action: "revoke" };
  const preview = await configure("/preview", revoke);
  const { expected_version, preview_id } = telegram_config_preview.extend({ schema_version: z.literal(1) }).parse(await preview.json());
  assert.equal((await configure("", { operation: revoke, expected_version, preview_id })).status, 200);
  const revoked = await configure("/preview", { action: "rotate", credential_ref: env.HRAFN_TELEGRAM_CREDENTIAL_REF });
  assert.deepEqual(telegram_config_preview.extend({ schema_version: z.literal(1) }).parse(await revoked.json()).conflicts, ["CREDENTIAL_REVOKED"]);

  running.child.kill("SIGTERM");
  const stopped = await running.finished;
  assert.equal(stopped.status, 0, stopped.stderr);
  assert.ok(secrets.every(secret => !(stopped.stdout + stopped.stderr).includes(secret)));
});

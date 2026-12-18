import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { z } from "zod";
import { telegram_config_path, telegram_config_preview, telegram_config_receipt, telegram_config_status,
  type TelegramChange } from "../../src/contracts/telegram-config.js";
import { create_core_fixture_for_tests, wait_for_for_tests } from "./core-fixture.js";
import { chat_id, create_telegram_fixture_for_tests, telegram_message_for_tests, topic_id } from "./telegram-fixture.js";

test("managed Telegram applies confirmed Topic routes and revokes ingress while disabled", { timeout: 30_000 }, async t => {
  const core = await create_core_fixture_for_tests(t);
  const telegram = await create_telegram_fixture_for_tests(t);
  const admin = "synthetic-telegram-management-token";
  telegram.hooks.set("getMe", (_, response) => {
    response.end(JSON.stringify({ ok: true, result: { id: 781, is_bot: true } }));
    return true;
  });
  await core.start({ ...telegram.env, CONFIG_AUTH_TOKEN: admin });
  using db = new DatabaseSync(core.db, { timeout: 2000 });
  db.exec(`INSERT INTO trading_systems (id,name,status,created_at,updated_at) VALUES ('system-one','Topic One','draft',1,1);
    INSERT INTO trading_sessions (id,system_id,status,route_json,schema_version,created_at)
      VALUES ('session-one','system-one','active','{"channel":"http"}',1,1);
    INSERT INTO conversation_scopes (id,kind,session_id,created_at) VALUES ('scope-one','session','session-one',1);`);

  function request(path: string, body?: object, id?: string) {
    return fetch(`http://127.0.0.1:${core.port}${telegram_config_path}${path}`, {
      method: body ? "POST" : "GET",
      headers: { authorization: `Bearer ${admin}`, "content-type": "application/json", ...(id && { "idempotency-key": id }) },
      ...(body && { body: JSON.stringify(body) }), signal: AbortSignal.timeout(5000),
    });
  }
  const versioned_response = { schema_version: z.literal(1) };
  async function change(operation: TelegramChange, id: string, version: number) {
    const preview_response = await request("/preview", operation);
    assert.equal(preview_response.status, 200);
    const preview = telegram_config_preview.extend(versioned_response).parse(await preview_response.json());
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

  const imported = await change({ action: "import" }, "import-telegram", 1);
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
  const assignment = { action: "route", session_ref: "session-one", chat_id: String(chat_id), topic_id: String(topic_id) } as const;
  assert.equal((await request("/preview", { ...assignment, topic_id: "1" })).status, 400);
  await change(assignment, "route-topic-one", 2);

  telegram.updates.push(
    telegram_message_for_tests(10, "/hrafn_receipt"),
    telegram_message_for_tests(11, "/hrafn_receipt", { thread: topic_id }),
    telegram_message_for_tests(12, "/hrafn_receipt", { thread: topic_id + 1 }),
  );
  await wait_for_for_tests(() => telegram.calls.some(call => call.method === "getUpdates" && call.args.offset === 13));
  await wait_for_for_tests(() => telegram.messages.size === 2);
  assert.deepEqual(db.prepare(`SELECT i.source_event_id,c.kind,c.session_id FROM inbox_events i
    JOIN conversation_scopes c ON c.id=i.scope_id ORDER BY i.source_event_id`).all().map(row => Object.values(row)),
    [["10", "general", null], ["11", "session", "session-one"]]);
  const replies = [...telegram.messages.values()];
  assert.equal(replies.find(message => message.text === `Received. Request ID: ${chat_id}:10`)?.message_thread_id, undefined);
  assert.ok(replies.some(message => message.text === `Received. Request ID: ${chat_id}:10`));
  assert.equal(replies.find(message => message.text === `Received. Request ID: ${chat_id}:11`)?.message_thread_id, topic_id);

  assert.equal((await change({ action: "disable" }, "disable-telegram", 3)).state, "disabled");
  const call_count = telegram.calls.length;
  telegram.updates.push(telegram_message_for_tests(13, "/hrafn_receipt", { thread: topic_id }));
  assert.equal((await core.api("/v1/health")).status, 200);
  assert.equal(telegram.calls.length, call_count);
  assert.equal(telegram.messages.size, 2);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM telegram_config_changes").get()?.n, 3);
});

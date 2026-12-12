import assert from "node:assert/strict";
import { test } from "node:test";
import { create_core_fixture_for_tests, wait_for_for_tests } from "../../../tests/scenarios/core-fixture.ts";
import { chat_id, create_telegram_fixture_for_tests, topic_id } from "../../../tests/scenarios/telegram-fixture.ts";

test("health-pin sends to the selected Topic and releases the same message across retries and restart", { timeout: 25_000 }, async (t) => {
  const telegram = await create_telegram_fixture_for_tests(t);
  assert.match(telegram.env.TELEGRAM_API_BASE_URL, /^http:\/\/127\.0\.0\.1:\d+$/);
  const fixture = await create_core_fixture_for_tests(t);
  const child_env = { TMPDIR: import.meta.dirname, TSX_DISABLE_CACHE: "1" };
  const core_env = { ...child_env, ...telegram.env, TELEGRAM_PINNED_STATUS: "false" };
  const core = await fixture.start(core_env);

  async function cli(args, exit = 0) {
    const result = await fixture.cli(args, "", child_env);
    assert.ok(!(result.stdout + result.stderr).includes(telegram.token));
    assert.equal(result.status, exit);
    assert.equal(result.signal, null);
    if (exit === 0) {
      assert.equal(result.stderr, "");
      return JSON.parse(result.stdout);
    }
    assert.equal(result.stdout, "");
    return JSON.parse(result.stderr);
  }

  assert.equal((await cli(["health"])).pin, null);
  const enable = ["health-pin", "--request-id", "topic-on", "--revision", "0", "--enabled", "true",
    `--chat-id=${chat_id}`, "--topic-id", String(topic_id)];
  const enabled = await cli(enable);
  assert.partialDeepStrictEqual(enabled, { kind: "applied", revision: 2, enabled: true });

  const missing_chat = ["health-pin", "--request-id", "topic-no-chat", "--revision", String(enabled.revision),
    "--enabled", "true", "--topic-id", String(topic_id)];
  assert.deepEqual(await cli(missing_chat, 2), { schema_version: 1, error: { code: "INVALID_ARGUMENTS" } });

  assert.deepEqual(await cli(enable), enabled);
  const receipt = await cli(["receipt", "--request-id", "topic-on"]);
  assert.equal(receipt.event_ref, enabled.event_ref);
  await wait_for_for_tests(() => telegram.pins.has(String(chat_id)));
  assert.equal(telegram.messages.size, 1);
  const [[message_id, sent]] = telegram.messages;
  assert.equal(Number(sent.chat_id), chat_id);
  assert.equal(sent.message_thread_id, topic_id);
  assert.equal(telegram.pins.get(String(chat_id)), message_id);

  const disable = ["health-pin", "--request-id", "topic-off", "--revision", String(enabled.revision), "--enabled", "false"];
  const disabled = await cli(disable);
  assert.partialDeepStrictEqual(disabled, { kind: "applied", revision: 3, enabled: false });
  assert.deepEqual(await cli(disable), disabled);
  await wait_for_for_tests(() => !telegram.pins.has(String(chat_id)));

  assert.ok(core.child.kill("SIGTERM"));
  const stopped = await core.finished;
  assert.equal(stopped.status, 0);
  assert.equal(stopped.signal, null);
  await fixture.start(core_env);
  assert.deepEqual((await cli(["health"])).pin, {
    revision: disabled.revision, enabled: false, pending: [], failures: [],
    actual: [{ revision: enabled.revision, state: "unpinned" }],
  });
  assert.equal(telegram.messages.size, 1);
  assert.deepEqual(telegram.pins, new Map());
  for (const method of ["pinChatMessage", "unpinChatMessage"]) {
    const targets = telegram.calls.filter((call) => call.method === method)
      .map(({ args }) => ({ chat_id: Number(args.chat_id), message_id: args.message_id }));
    assert.deepEqual(targets, [{ chat_id, message_id }]);
  }
});

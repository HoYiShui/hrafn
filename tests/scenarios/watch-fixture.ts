import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type { TestContext } from "node:test";
import { z } from "zod";
import { create_core_fixture_for_tests, wait_for_for_tests } from "./core-fixture.js";
import { record_topic_intent_for_tests } from "./telegram-intent-fixture.js";
import { create_telegram_fixture_for_tests } from "./telegram-fixture.js";

export async function watch_topic_for_tests(t: TestContext) {
  const tg = await create_telegram_fixture_for_tests(t);
  const f = await create_core_fixture_for_tests(t);
  const core = await f.start(tg.env_for_database(f.db));
  const db = new DatabaseSync(f.db, { readOnly: true });
  t.after(() => db.close());
  const message = (id: number, raw: string, command: object) => record_topic_intent_for_tests(f.db, id, raw, command);
  message(1, "趋势", { kind: "create", args: { name: "趋势" } });
  await wait_for_for_tests(() => tg.messages.size === 1);
  const session_ref = z.uuid().parse(db.prepare("SELECT id FROM trading_sessions").get()?.id);
  const path = `/v1/sessions/${session_ref}`;
  const post = async (body: object, id: string = randomUUID()) => {
    const response = await f.api(path, { method: "POST", id, body });
    const result = z.looseObject({}).parse(await response.json());
    assert.equal(response.status, 200, JSON.stringify(result));
    return result;
  };
  const display = await post({ kind: "system_version", content: { trading_logic: "BTC 判断趋势，SOL 表达",
    entry_exit_conditions: "下扫前低后在日内或两根日 K 内显著收回，讨论止盈", position_management: "分批讨论" } });
  const { version_ref } = await post(z.looseObject({}).parse(display.approve));
  const draft = { kind: "observation", system_version_ref: z.uuid().parse(version_ref), scope: { kind: "session", session_ref } };
  const register = async (fields: object) => z.uuid().parse((await post({ kind: "register_watch",
    args: { kind: "create", draft: { ...draft, ...fields } } })).watch_ref);
  return { tg, f, core, db, message, session_ref, path, post, version_ref, draft, register };
}

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { z } from "zod";
import { session_confirmation } from "../../src/contracts/session.js";
import { create_core_fixture_for_tests } from "./core-fixture.js";

test("HTTP plan index isolates sessions and preserves a sealed system and arrangement decision", async t => {
  const core = await create_core_fixture_for_tests(t);
  await core.start();
  const root = "/v1/sessions";
  async function post(path: string, body: object) {
    const response = await core.api(path, { method: "POST", id: randomUUID(), body });
    assert.equal(response.status, 200);
    return z.looseObject({ state: z.string(), session_ref: z.uuid() }).parse(await response.json());
  }
  const own = `${root}/${(await post(root, { name: "交易系统" })).session_ref}`;
  const other = `${root}/${(await post(root, { name: "独立会话" })).session_ref}`;
  async function index(path: string) {
    const response = await core.api(`${path}/plans`);
    assert.equal(response.status, 200);
    return z.object({ version_ref: z.uuid().nullable(), plans: z.array(z.object({
      view_ref: z.uuid(), kind: z.string(), status: z.string(), previous_version_ref: z.uuid().nullable(),
    })) }).parse(await response.json());
  }
  const draft = { kind: "system_version", content: { trading_logic: "回撤", entry_exit_conditions: "突破后入场，失效退出",
    position_management: "分批" }, arrangement: { judgment: "观察", capital: "预留", risk: "暂停" } };
  const decision = session_confirmation.parse((await post(own, draft)).approve);
  assert.equal(decision.kind, "record_system_confirmation");
  assert.deepEqual(decision.args.items.map(item => item.kind), ["system_version", "arrangement"]);
  const { view_ref } = decision.args;
  const initial = await index(own);
  assert.deepEqual(initial, { version_ref: null, plans: [{ view_ref, kind: "system_version", status: "proposed", previous_version_ref: null }] });
  assert.deepEqual(await index(other), { version_ref: null, plans: [] });
  assert.equal((await core.api(`${other}/views/${view_ref}`)).status, 404);
  assert.equal((await core.api(`${own}/plans`, { authorized: false })).status, 401);
  assert.equal((await core.api(`${root}/${randomUUID()}/plans`)).status, 404);
  assert.equal((await post(other, decision)).reason, "invalid_selection");
  assert.equal((await post(own, { ...decision, args: { ...decision.args, items: decision.args.items.slice(0, 1) } })).reason, "invalid_selection");
  assert.deepEqual(await index(own), initial);
  const result = await post(own, decision);
  assert.equal(result.state, "confirmed");
  const confirmed = await index(own);
  assert.equal(confirmed.version_ref, result.version_ref);
  assert.equal(confirmed.plans[0]?.status, "completed");
  assert.equal((await post(own, decision)).reason, "already_decided");
  assert.deepEqual(await index(other), { version_ref: null, plans: [] });
});

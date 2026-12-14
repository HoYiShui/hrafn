import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { z } from "zod";
import { build_session_request } from "../../src/agent/session.js";
import { build_session_context } from "../../src/context/conversation.js";
import { session_confirmation } from "../../src/contracts/session.js";
import { run_operations } from "../../src/runtime/run_lifecycle.js";
import { run_transaction } from "../../src/store/db-connection.js";
import { create_core_fixture_for_tests } from "./core-fixture.js";

const v1 = { trading_logic: "Synthetic V1 range", entry_exit_conditions: "V1 retest", position_management: "V1 staged exit" };
const v2 = { trading_logic: "Synthetic V2 breakout", entry_exit_conditions: "V2 close confirmation", position_management: "V2 single exit" };
const future = JSON.stringify({ kind: "future_episodes" });
const session_id = z.object({ session_ref: z.uuid(), scope_ref: z.uuid(), system_ref: z.uuid() });
const model_request = z.object({ system: z.string(), messages: z.tuple([z.object({ content: z.string() })]) });

function start_episode_for_tests(db: DatabaseSync, session: z.infer<typeof session_id>, version_ref: string) {
  const episode_ref = randomUUID();
  const started_at = Date.now();
  const record = db.prepare(`INSERT INTO context_records (id,kind,session_id,scope_json,source,revision,content_json,schema_version,created_at)
    VALUES (?,'attribution',?,?,?,1,?,1,?)`);
  const scope = JSON.stringify({ episode_ref });
  const participation = randomUUID();
  record.run(participation, session.session_ref, scope, "episode:participation",
    JSON.stringify({ pinned_version_ref: version_ref, executed_at_ms: started_at }), started_at);
  db.prepare(`INSERT INTO trading_episodes (id,session_id,system_id,pinned_version_id,status,attribution_record_id,started_at)
    VALUES (?,?,?,?,'ongoing',?,?)`).run(episode_ref, session.session_ref, session.system_ref, version_ref, participation, started_at);
  return {
    episode_ref,
    finish() {
      const finished_at = Date.now();
      const closure = randomUUID();
      record.run(closure, session.session_ref, scope, "episode:closure",
        JSON.stringify({ pinned_version_ref: version_ref, finished_at_ms: finished_at,
          participation: [{ record_ref: participation, revision: 1 }] }), finished_at);
      assert.equal(db.prepare(`UPDATE trading_episodes SET status='ended',closure_record_id=?,finished_at=? WHERE id=?`)
        .run(closure, finished_at, episode_ref).changes, 1);
    },
  };
}

test("Session requests use the pinned version for an ongoing Episode and the new default after it ends", { timeout: 20_000 }, async t => {
  const app = await create_core_fixture_for_tests(t);
  await app.start();
  const db = new DatabaseSync(app.db, { timeout: 1000 });
  t.after(() => db.close());
  async function post(path: string, body: object) {
    const response = await app.api(path, { method: "POST", id: randomUUID(), body });
    assert.equal(response.status, 200);
    return z.looseObject({}).parse(await response.json());
  }
  async function create_session(name: string) {
    const { session_ref } = z.object({ session_ref: z.uuid() }).parse(await post("/v1/sessions", { name }));
    return session_id.parse(db.prepare(`SELECT s.id session_ref,s.system_id system_ref,c.id scope_ref
      FROM trading_sessions s JOIN conversation_scopes c ON c.session_id=s.id WHERE s.id=?`).get(session_ref));
  }
  const own = await create_session("Synthetic episode versions");
  const other = await create_session("Other synthetic Session");
  const path = `/v1/sessions/${own.session_ref}`;
  const send = (body: object) => post(path, body);
  const present = async (body: object) => session_confirmation.parse((await send(body)).approve);
  const confirmed = z.object({ state: z.literal("confirmed"), version_ref: z.uuid() });
  const draft_v1 = await present({ kind: "system_version", content: v1 });
  const version1 = confirmed.parse(await send(draft_v1)).version_ref;

  const e1 = start_episode_for_tests(db, own, version1);
  e1.finish();
  const e2 = start_episode_for_tests(db, own, version1);
  const draft_v2 = await present({ kind: "system_version", content: v2, completed_episode_refs: [e1.episode_ref] });
  assert.equal((await app.api(path, { method: "POST", id: randomUUID(), body: draft_v2, authorized: false })).status, 401);
  assert.equal((await post(`/v1/sessions/${other.session_ref}`, draft_v2)).reason, "invalid_selection");
  const before = build_session_context(db, own.session_ref, own.scope_ref, randomUUID());
  assert.equal(before.system.version_ref, version1);
  assert.ok(!JSON.stringify(before).includes(v2.trading_logic));
  const version2 = confirmed.parse(await send(draft_v2)).version_ref;
  assert.notEqual(version2, version1);

  async function post_message_for_tests(text: string) {
    const input = await app.api(`/v1/messages?scope=session:${own.session_ref}`, {
      method: "POST", id: randomUUID(), body: { text },
    });
    assert.equal(input.status, 201);
    return z.object({ event_ref: z.uuid() }).parse(await input.json()).event_ref;
  }
  const event_ref = await post_message_for_tests("请结合当前轮次的系统版本给出建议。");
  const claim = run_transaction(db, "write", 1, undefined, () => run_operations.claim_scope_work.run(db,
    { scope_ref: own.scope_ref, lease_owner: "synthetic", lease_ms: 10_000 }));
  assert.ok(claim);
  const build_request_for_tests = (ref: string) =>
    model_request.parse(JSON.parse(build_session_request(db, claim, "synthetic", ref, [ref]).request_json));
  const request = build_request_for_tests(event_ref);
  const snapshot: unknown = JSON.parse(request.messages[0].content);
  assert.partialDeepStrictEqual(snapshot, {
    context: {
      system: { version_ref: version2, definition_json: JSON.stringify(v2), revision: 2 },
      episodes: [{ episode_ref: e2.episode_ref, pinned_version_ref: version1, status: "ongoing" },
        { episode_ref: e1.episode_ref, pinned_version_ref: version1, status: "ended" }],
    },
    basis: { version_ref: version2, evidence_ref: null },
  });
  const { context: { ongoing_episode_version } } = z.object({
    context: z.object({ ongoing_episode_version: z.unknown() }),
  }).parse(snapshot);
  assert.partialDeepStrictEqual(ongoing_episode_version, {
    episode_ref: e2.episode_ref, version_ref: version1, definition_json: JSON.stringify(v1), revision: 1,
  }, "E2 should expose its pinned V1 definition to the model");
  assert.partialDeepStrictEqual(snapshot, { context: { system: { applicability_json: future } } });
  assert.match(request.system, /context\.ongoing_episode_version for an ongoing TradingEpisode[^.]*system_version_ref/u);
  assert.match(request.system, /context\.system as the confirmed default for future TradingEpisodes only/u);
  assert.partialDeepStrictEqual(before, { ongoing_episode_version: { episode_ref: e2.episode_ref, version_ref: version1 } });

  assert.throws(() => build_session_context(db, own.session_ref, other.scope_ref, event_ref), /Inactive Session/u);
  const unrelated = build_session_context(db, other.session_ref, other.scope_ref, randomUUID());
  assert.equal(unrelated.system.version_ref, null);
  assert.equal(unrelated.system.definition_json, null);
  assert.deepEqual(unrelated.episodes, []);
  assert.partialDeepStrictEqual(unrelated, { ongoing_episode_version: null, system: { applicability_json: null } });
  for (const value of [version1, version2, e1.episode_ref, e2.episode_ref, v1.trading_logic, v2.trading_logic]) {
    assert.ok(!JSON.stringify(unrelated).includes(value));
  }

  e2.finish();
  const next_event = await post_message_for_tests("下一轮应采用哪一版系统？");
  const next_snapshot: unknown = JSON.parse(build_request_for_tests(next_event).messages[0].content);
  assert.partialDeepStrictEqual(next_snapshot, {
    inputs: [{ input_ref: next_event, active: true }],
    context: {
      system: { version_ref: version2, definition_json: JSON.stringify(v2), applicability_json: future },
      ongoing_episode_version: null,
      episodes: [{ episode_ref: e2.episode_ref, pinned_version_ref: version1, status: "ended" },
        { episode_ref: e1.episode_ref, pinned_version_ref: version1, status: "ended" }],
    },
  });
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
});

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { z } from "zod";
import { api_principal } from "../../src/adapters/http/protocol.js";
import { get_current_recap_evidence } from "../../src/context/recap-evidence.js";
import { build_recap_result, recap_operations } from "../../src/context/recap.js";
import { fact_attribution_args, parse_session_reply, session_request } from "../../src/contracts/conversation.js";
import { run_transaction } from "../../src/store/db-connection.js";
import { database_operations } from "../../src/store/db-operations.js";
import { session_operations } from "../../src/tool_runtime/session.js";
import { close_episode_for_tests } from "./closed-episode.js";

type Attribution = z.input<typeof fact_attribution_args>;
const fact = z.object({ id: z.uuid(), revision: z.int(), episode_id: z.uuid().nullable(), attribution_record_id: z.uuid() });

function setup_for_tests(t: TestContext) {
  t.mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(readFileSync(new URL("../../src/store/schema.sql", import.meta.url), "utf8"));
  function tick(ms = 1) {
    t.mock.timers.tick(ms);
    return Date.now();
  }
  const { session_ref, scope_ref, version_ref, binding_ref, binding, closing_attempt, ended, run } =
    close_episode_for_tests(db, tick, { channel: "http" });
  const key = `recap:${ended.id}`;
  const job = () => db.prepare("SELECT * FROM jobs WHERE dedupe_key=?").get(key);
  assert.equal(job()?.status, "queued");

  const get_fact = (kind: "order" | "fill") => fact.parse(kind === "order"
    ? db.prepare("SELECT * FROM orders WHERE attempt_id=?").get(closing_attempt)
    : db.prepare("SELECT f.* FROM fills f JOIN orders o ON o.id=f.order_id WHERE o.attempt_id=?").get(closing_attempt));
  function attribute(kind: "order" | "fill", target: Attribution["target"]) {
    const before = get_fact(kind);
    const args = fact_attribution_args.parse({ fact: kind === "fill" ? { kind, fill_ref: before.id } : { kind, order_ref: before.id },
      target, expected_revision: before.revision, basis: "Review the synthetic closing trade" });
    const ops = database_operations;
    const event = run(ops.record_inbound_event, { received_at: tick(), authorization: { scope_ref, source: "http", principal: api_principal },
      event: { kind: "user_message", source_event_id: randomUUID(), payload_json: JSON.stringify({ text: `/attribute ${JSON.stringify(args)}` }) } });
    assert.equal(event.kind, "accepted");
    const claim = run(ops.claim_scope_work, { scope_ref, lease_owner: randomUUID(), lease_ms: 60_000 });
    assert.ok(claim);
    const core = { core_instance: randomUUID(), api_enabled: true, telegram: null };
    const work = { scope: claim.scope, run_ref: claim.run_ref, claim_generation: claim.claim_generation };
    const model = "synthetic-attribution";
    // A correction can invalidate the recap in the first model input. Reply from a fresh input after committing it.
    for (const tool of [
      { type: "tool_use", id: "attribute", name: "record_fact_attribution", input: args },
      { type: "tool_use", id: "finish", name: "record_input_processing", input: { kind: "done", basis: "归属已记录",
        outcome: { kind: "reply", reply: { content: "归属已记录。" } } } },
    ]) {
      const access = run(session_operations.get_session_access, { ...core, work });
      const step = run(ops.prepare_run_step, { claim, model: { provider: "anthropic", model, access } });
      assert.equal(step.kind, "model");
      const response_json = JSON.stringify({ id: randomUUID(), type: "message", role: "assistant", model, stop_reason: "tool_use",
        usage: { input_tokens: 10, output_tokens: 10 }, content: [tool] });
      const model_call_ref = step.model_call_ref;
      const batch = run(ops.record_model_reply, { claim, model_call_ref, reply: { response_json, tools: parse_session_reply(response_json).tools } });
      assert.equal(batch?.tools.length, 1);
      const call = batch.tools[0]!;
      const request = session_request.parse({ kind: "session_tool", tool_name: call.tool_name, args: JSON.parse(call.args_json),
        host: { ...work, core_instance: core.core_instance, input_ref: event.event_ref, tool_call_ref: call.tool_call_ref, model_call_ref } });
      run(session_operations.register_session_tool, { ...core, request });
      const response = run(session_operations.commit_session_tool, { ...core, request });
      assert.equal(response.outcome.kind, "accepted", JSON.stringify({ tool: call.tool_name, response }));
      assert.equal(run(ops.record_step_completion, { claim, model_call_ref }), "completed");
    }
    assert.equal(run(ops.finalize_run_if_idle, claim), "succeeded");
    const after = get_fact(kind);
    assert.equal(after.revision, before.revision + 1);
    assert.equal(after.episode_id, target.kind === "episode" ? target.episode_ref : null);
    assert.notEqual(after.attribution_record_id, before.attribution_record_id);
    assert.equal(db.prepare("SELECT supersedes_id FROM context_records WHERE id=?").get(after.attribution_record_id)?.supersedes_id, null);
    return after;
  }
  function other_episode_for_tests() {
    const id = randomUUID();
    const evidence = randomUUID();
    db.prepare(`INSERT INTO context_records (id,kind,session_id,scope_json,source,revision,content_json,schema_version,created_at)
      VALUES (?,'observation',?,?,'synthetic',1,'{}',1,?)`)
      .run(evidence, session_ref, JSON.stringify({ binding_ref, generation: binding.generation }), Date.now());
    db.prepare(`INSERT INTO trading_episodes (id,session_id,system_id,pinned_version_id,status,attribution_record_id,started_at)
      VALUES (?,?,?,?,'ongoing',?,?)`).run(id, session_ref, ended.system_id, version_ref, evidence, ended.started_at);
    return id;
  }
  const owner = randomUUID();
  const claim = (lease_owner = owner) => run(recap_operations.claim_recap_work, lease_owner);
  const submit = (claimed: NonNullable<ReturnType<typeof claim>>) =>
    run(recap_operations.submit_background_result, { owner: claimed.owner, request: build_recap_result(claimed) });
  const products = () => db.prepare("SELECT * FROM context_records WHERE kind='recap'").all();
  const outbox = () => db.prepare("SELECT * FROM outbox_messages WHERE dedupe_key=?").all(key);
  const background_calls = () => db.prepare("SELECT * FROM tool_calls WHERE tool_name='submit_background_result'").all();
  const evidence = () => {
    const sources = z.object({ authorized: z.object({ sources: z.array(z.object({ record_ref: z.uuid(), revision: z.int() })) }) })
      .parse(JSON.parse(z.string().parse(job()?.payload_json))).authorized.sources;
    return run_transaction(db, "read", 1, undefined, () => get_current_recap_evidence(db, { session_ref, episode_ref: ended.id, sources }));
  };
  return { db, ended, job, get_fact, attribute, other_episode_for_tests, claim, submit, products, outbox, background_calls, evidence, tick };
}

for (const scenario of ["unresolved before claim", "moved after claim", "order unresolved after claim"] as const) {
  test(`a real /attribute decision rejects a recap with ${scenario}`, t => {
    const app = setup_for_tests(t);
    const claimed = scenario === "unresolved before claim" ? null : app.claim();
    if (scenario !== "unresolved before claim") assert.ok(claimed);
    const target = scenario === "moved after claim" ? { kind: "episode" as const, episode_ref: app.other_episode_for_tests() }
      : { kind: "unresolved" as const };
    app.attribute(scenario === "order unresolved after claim" ? "order" : "fill", target);
    assert.equal(claimed ? app.submit(claimed) : app.claim(), null);
    assert.equal(app.evidence(), null);
    assert.equal(app.job()?.status, "cancelled");
    assert.deepEqual(JSON.parse(z.string().parse(app.job()?.error_json)), { kind: "source_changed" });
    assert.deepEqual(app.background_calls().map(call => call.status), claimed ? ["failed"] : []);
    if (claimed) assert.equal(app.submit(claimed), null);
    assert.deepEqual(app.products(), []);
    assert.deepEqual(app.outbox(), []);
  });
}

test("a correction after lease expiry prevents reclaiming the original recap call", t => {
  const app = setup_for_tests(t);
  const old = app.claim();
  assert.ok(old);
  app.tick(15_000);
  app.attribute("fill", { kind: "unresolved" });
  assert.equal(app.claim(randomUUID()), null);
  assert.equal(app.submit(old), null);
  assert.deepEqual(JSON.parse(z.string().parse(app.job()?.error_json)), { kind: "source_changed" });
  assert.deepEqual(app.background_calls().map(call => [call.id, call.status]), [[old.tool_call_ref, "failed"]]);
  assert.deepEqual(app.products(), []);
  assert.deepEqual(app.outbox(), []);
});

for (const change of ["unattested fill revision", "superseded venue observation"] as const) {
  test(`native recap evidence rejects ${change} even while the fill still belongs to its episode`, t => {
    const app = setup_for_tests(t);
    const fill = app.get_fact("fill");
    assert.ok(app.evidence());
    if (change === "superseded venue observation") {
      app.db.prepare(`INSERT INTO context_records (id,kind,session_id,account_id,scope_json,source,revision,content_json,
        schema_version,created_at,supersedes_id)
        SELECT ?,'correction',session_id,account_id,scope_json,source,revision+1,'{}',1,?,id FROM context_records
        WHERE id=(SELECT observation_id FROM fills WHERE id=?)`).run(randomUUID(), Date.now(), fill.id);
    } else {
      app.db.prepare("UPDATE fills SET revision=revision+1 WHERE id=?").run(fill.id);
    }
    assert.equal(app.get_fact("fill").episode_id, app.ended.id);
    assert.equal(app.evidence(), null);
    assert.equal(app.claim(), null);
    assert.deepEqual(JSON.parse(z.string().parse(app.job()?.error_json)), { kind: "source_changed" });
  });
}

test("three lost recap leases fence old submissions and close the original call", t => {
  const app = setup_for_tests(t);
  let original: string | undefined;
  for (let attempt = 1; attempt <= 3; attempt++) {
    const claim = app.claim(randomUUID());
    assert.ok(claim);
    original ??= claim.tool_call_ref;
    assert.equal(claim.tool_call_ref, original);
    assert.equal(claim.claim_generation, attempt);
    app.tick(15_000);
    assert.equal(app.submit(claim), null);
  }
  assert.equal(app.claim(), null);
  assert.equal(app.job()?.status, "dead_letter");
  assert.deepEqual(app.background_calls().map(call => [call.id, call.status]), [[original, "failed"]]);
  assert.deepEqual(app.products(), []);
  assert.deepEqual(app.outbox(), []);
});

test("same-episode reaffirmation survives claim and submission, and later correction preserves the original receipt", t => {
  const app = setup_for_tests(t);
  const target = { kind: "episode" as const, episode_ref: app.ended.id };
  const original_evidence = app.evidence();
  assert.ok(original_evidence);
  app.attribute("fill", target);
  assert.deepEqual(app.evidence(), original_evidence);
  const claim = app.claim();
  assert.ok(claim);
  app.attribute("fill", target);
  app.attribute("order", target);
  const receipt = app.submit(claim);
  assert.ok(receipt);
  assert.match(build_recap_result(claim).payload.content, /BTC 买入减仓 0\.02，成交价 99\.01/);
  app.attribute("fill", { kind: "unresolved" });
  assert.equal(app.evidence(), null);
  const persisted = [app.job(), app.background_calls(), app.products(), app.outbox()];
  for (let replay = 0; replay < 2; replay++) {
    assert.deepEqual(app.submit(claim), receipt);
    assert.deepEqual([app.job(), app.background_calls(), app.products(), app.outbox()], persisted);
  }
});

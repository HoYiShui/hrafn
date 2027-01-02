import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { api_principal } from "../../src/adapters/http/protocol.js";
import { general_request, parse_general_reply } from "../../src/contracts/general.js";
import { record_inbound_event } from "../../src/runtime/ingress.js";
import { open_database } from "../../src/store/db.js";

const authorization = { scope_ref: "general", source: "http", principal: api_principal };
const channels = { api_enabled: true, telegram: null };
const worker = { scope_ref: "general", lease_owner: "first-worker", lease_ms: 30_000 };
const tool_name = "record_general_input_processing";
const args = { basis: "Answered the original question", outcome: { kind: "reply", reply: { content: "Synthetic answer" } } } as const;

test("two same-name calls retain separate ToolCallRefs and one business effect through Run recovery", { timeout: 5_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), "hrafn-general-batch-unit-"));
  const path = join(dir, "state.sqlite");
  const db = await open_database(path).catch(error => {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  });
  t.after(async () => {
    try { await db.close(); } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  using sql = new DatabaseSync(path);
  sql.exec("PRAGMA foreign_keys=ON; INSERT INTO conversation_scopes VALUES ('general','general',NULL,0);");

  const original = await record_inbound_event(db, authorization, {
    source_event_id: "first", kind: "user_message", payload_json: '{"text":"First synthetic question"}',
  });
  assert.equal(original.kind, "accepted");
  const claim = await db.execute("claim_scope_work", worker);
  assert.ok(claim && claim.scope.kind === "general");
  assert.equal(claim.claim_generation, 1);
  const work = { scope: claim.scope, run_ref: claim.run_ref, claim_generation: claim.claim_generation };
  const access = await db.execute("get_general_access", { ...channels, work });
  const model = { provider: "anthropic", model: "synthetic", access } as const;
  const first = await db.execute("prepare_run_step", { claim, model });
  assert.equal(first.kind, "model");
  assert.equal(first.input.active_input_ref, original.event_ref);
  assert.deepEqual(first.input.visible_input_refs, [original.event_ref]);
  const request = JSON.parse(first.model.request_json);
  assert.deepEqual(request.tools.map(({ name }: { name: string }) => name),
    ["get_candles", "get_market_snapshot", "get_health_status", tool_name]);

  const response_json = JSON.stringify({ role: "assistant", type: "message", id: "synthetic-reply", stop_reason: "tool_use",
    usage: { input_tokens: 10, output_tokens: 10 }, content: ["use-one", "use-two"].map(id => ({
      type: "tool_use", id, name: tool_name, input: args,
    })) });
  const { tools } = parse_general_reply(response_json);
  const binding = { claim, model_call_ref: first.model_call_ref };
  const batch = await db.execute("record_model_reply", { ...binding, reply: { response_json, tools } });
  assert.ok(batch);
  const [one, two] = batch.tools;
  assert.ok(one && two);
  assert.equal(batch.tools.length, 2);
  assert.deepEqual(batch.tools.map(call => [call.tool_use_id, call.tool_name]), [["use-one", tool_name], ["use-two", tool_name]]);
  assert.notEqual(one.tool_call_ref, two.tool_call_ref);
  assert.notEqual(one.tool_call_ref, "use-one");
  assert.notEqual(two.tool_call_ref, "use-two");
  const checkpoints = sql.prepare("SELECT * FROM checkpoints ORDER BY sequence");
  const before_tools = checkpoints.all();
  assert.deepEqual(before_tools.map(row => JSON.parse(String(row.state_json)).kind), ["run_input", "preference_adoption", "model_result"]);
  assert.deepEqual(JSON.parse(String(before_tools[1]?.state_json)), {
    version: 1, kind: "preference_adoption", applied_version: { scope_version: 0, global_version: 0 },
  });

  const next = await record_inbound_event(db, authorization, {
    source_event_id: "next", kind: "user_message", payload_json: '{"text":"Later synthetic question"}',
  });
  assert.equal(next.kind, "accepted");
  assert.ok(access.input_ref);
  const call = { ...channels, request: { kind: "general_tool", tool_name, args, host: {
    ...work, input_ref: access.input_ref, model_call_ref: batch.model_call_ref, tool_call_ref: one.tool_call_ref,
  } } } as const;
  await db.execute("register_general_tool", call);
  sql.exec(`CREATE TRIGGER conflicting_reply BEFORE INSERT ON outbox_messages WHEN NEW.id<>'existing' BEGIN
    INSERT INTO outbox_messages (id,scope_id,dedupe_key,target_snapshot_json,content_json,
      schema_version,status,next_attempt_at,created_at) VALUES ('existing',NEW.scope_id,NEW.dedupe_key,
      NEW.target_snapshot_json,'{}',1,'queued',0,0);
  END`);
  await assert.rejects(db.execute("commit_general_tool", call), /UNIQUE constraint failed: outbox_messages\.dedupe_key/);
  assert.equal(sql.prepare("SELECT semantic_status FROM inbox_events WHERE id=?").get(original.event_ref)?.semantic_status, "pending");
  assert.equal(sql.prepare("SELECT status FROM tool_calls WHERE id=?").get(one.tool_call_ref)?.status, "running");
  assert.equal(sql.prepare("SELECT count(*) n FROM outbox_messages").get()?.n, 0);
  sql.exec("DROP TRIGGER conflicting_reply");
  const accepted = await db.execute("commit_general_tool", call);
  assert.equal(accepted.tool_call_ref, one.tool_call_ref);
  assert.equal(accepted.outcome.kind, "accepted");
  assert.ok("input_ref" in accepted.outcome.value);
  assert.equal(accepted.outcome.value.input_ref, original.event_ref);
  const [message_ref] = accepted.outcome.value.message_refs;
  assert.ok(message_ref);
  assert.equal(sql.prepare("SELECT semantic_status FROM inbox_events WHERE id=?").get(original.event_ref)?.semantic_status, "processed");
  const saved_calls = sql.prepare(`SELECT id,host_call_id,tool_name,model_call_id,input_id,idempotency_key,canonical_call_id,
    status,claim_generation FROM tool_calls ORDER BY canonical_call_id IS NOT NULL`);
  const canonical = { id: one.tool_call_ref, host_call_id: one.tool_call_ref, tool_name, model_call_id: first.model_call_ref,
    input_id: original.event_ref, idempotency_key: `general:${original.event_ref}`, canonical_call_id: null,
    status: "succeeded", claim_generation: 1 };
  assert.deepEqual(saved_calls.all().map(row => ({ ...row })), [canonical]);
  assert.equal(await db.execute("record_step_completion", binding), "unfinished");
  assert.equal(await db.execute("finalize_run_if_idle", claim), "unfinished");
  assert.equal(sql.prepare("SELECT run_id FROM inbox_events WHERE id=?").get(next.event_ref)?.run_id, null);
  const first_events = checkpoints.all();
  assert.deepEqual(first_events.slice(0, before_tools.length), before_tools);
  const tool_events = (tool_call_ref: string) => [
    { version: 1, kind: "tool_started", model_call_ref: first.model_call_ref, tool_call_ref, status: "running" },
    { version: 1, kind: "tool_finished", model_call_ref: first.model_call_ref, tool_call_ref, status: "succeeded" },
  ];
  assert.deepEqual(first_events.slice(before_tools.length).map(row => JSON.parse(String(row.state_json))), tool_events(one.tool_call_ref));

  // Expire only the synthetic lease so the real claim operation can take the next generation.
  assert.equal(sql.prepare("UPDATE agent_runs SET lease_expires_at=started_at+1 WHERE id=?").run(claim.run_ref).changes, 1);
  await setTimeout(2);
  const recovered = await db.execute("claim_scope_work", { ...worker, lease_owner: "recovery-worker" });
  assert.ok(recovered);
  assert.equal(recovered.run_ref, claim.run_ref);
  assert.equal(recovered.claim_generation, 2);
  const recovery_work = { ...work, claim_generation: recovered.claim_generation };
  const recovery_access = await db.execute("get_general_access", { ...channels, work: recovery_work });
  assert.equal(recovery_access.input_ref, original.event_ref);
  assert.deepEqual(recovery_access.receipts, [accepted]);
  const recovery_model = { ...model, access: recovery_access };
  const resumed = await db.execute("prepare_run_step", { claim: recovered, model: recovery_model });
  assert.deepEqual(resumed, { ...batch, tools: [{ ...one, status: "succeeded" }, two] });
  assert.deepEqual(checkpoints.all(), first_events);
  await assert.rejects(db.execute("commit_general_tool", call), /Run claim/);
  assert.deepEqual(await db.execute("commit_general_tool", { ...call, request: { ...call.request,
    host: { ...call.request.host, ...recovery_work } } }), accepted);

  const second = { ...call, request: { ...call.request, host: { ...call.request.host, ...recovery_work, tool_call_ref: two.tool_call_ref } } };
  const wrong_input = { ...channels, request: general_request.parse({ ...second.request,
    host: { ...second.request.host, input_ref: next.event_ref } }) };
  await assert.rejects(db.execute("register_general_tool", wrong_input), /Unbound tool request/);
  assert.deepEqual(saved_calls.all().map(row => ({ ...row })), [canonical]);
  await db.execute("register_general_tool", second);
  // A registered alias still owes its own completion even when its original has succeeded.
  const registered = await db.execute("get_general_access", { ...channels, work: recovery_work });
  assert.deepEqual(registered.receipts, [accepted]);
  const pending = await db.execute("prepare_run_step", { claim: recovered, model: { ...model, access: registered } });
  assert.deepEqual(pending, { ...resumed, tools: [{ ...one, status: "succeeded" }, { ...two, status: "running" }] });
  await assert.rejects(db.execute("prepare_run_step", { claim: recovered, model: { ...model,
    access: { ...registered, receipts: [{ ...accepted, tool_call_ref: two.tool_call_ref }] } } }), /Tool batch changed/);
  assert.equal(await db.execute("record_step_completion", { ...binding, claim: recovered }), "unfinished");
  const duplicate = await db.execute("commit_general_tool", second);
  assert.deepEqual(duplicate, { ...accepted, tool_call_ref: two.tool_call_ref, outcome: {
    kind: "duplicate", canonical_tool_call_ref: one.tool_call_ref, result: accepted.outcome,
  } });
  assert.deepEqual(saved_calls.all().map(row => ({ ...row })), [canonical, { ...canonical, id: two.tool_call_ref, host_call_id: two.tool_call_ref,
    idempotency_key: null, canonical_call_id: one.tool_call_ref, claim_generation: 2 }]);
  assert.deepEqual(sql.prepare("SELECT id,dedupe_key,content_json FROM outbox_messages").all().map(row => ({ ...row })), [{ id: message_ref,
    dedupe_key: `http:reply:${original.event_ref}`, content_json: '{"text":"Synthetic answer"}' }]);
  const delivery = sql.prepare(`SELECT target_snapshot_json,status,delivery_result_json,
    next_attempt_at=created_at AND finished_at=created_at published_on_creation FROM outbox_messages WHERE id=?`).get(message_ref);
  assert.deepEqual({ ...delivery }, { target_snapshot_json: JSON.stringify({ channel: "http", input_ref: original.event_ref }),
    status: "sent", delivery_result_json: '{"kind":"api_available"}', published_on_creation: 1 });

  const recovered_binding = { ...binding, claim: recovered };
  assert.equal(await db.execute("finalize_run_if_idle", recovered), "unfinished");
  // The alias has its own result but did not start another business operation.
  assert.deepEqual(checkpoints.all(), first_events);
  assert.equal(await db.execute("record_step_completion", recovered_binding), "completed");
  assert.equal(await db.execute("record_step_completion", recovered_binding), "completed");
  const after_tools = checkpoints.all();
  assert.deepEqual(after_tools.slice(0, -1), first_events);
  assert.deepEqual(JSON.parse(String(after_tools.at(-1)?.state_json)), { version: 1, kind: "tool_result", last: "tool_result",
    model_call_ref: first.model_call_ref, completed_tool_result: [
      { tool_call_ref: one.tool_call_ref, tool_use_id: "use-one", status: "succeeded" },
      { tool_call_ref: two.tool_call_ref, tool_use_id: "use-two", status: "succeeded" },
    ],
  });

  assert.equal(await db.execute("finalize_run_if_idle", recovered), "succeeded");
  const later_claim = await db.execute("claim_scope_work", worker);
  assert.ok(later_claim && later_claim.scope.kind === "general");
  assert.notEqual(later_claim.run_ref, recovered.run_ref);
  const next_access = await db.execute("get_general_access", { ...channels, work: { scope: later_claim.scope,
    run_ref: later_claim.run_ref, claim_generation: later_claim.claim_generation } });
  const later = await db.execute("prepare_run_step", { claim: later_claim, model: { ...model, access: next_access } });
  assert.equal(later.kind, "model");
  assert.equal(later.input.active_input_ref, next.event_ref);
  assert.deepEqual(later.input.visible_input_refs, [next.event_ref]);
  assert.notEqual(later.model_call_ref, first.model_call_ref);
  const finished = sql.prepare("SELECT * FROM checkpoints WHERE run_id=? ORDER BY sequence").all(recovered.run_ref);
  assert.deepEqual(finished, after_tools);
  assert.equal(sql.prepare("SELECT kind FROM run_events WHERE run_id=? ORDER BY sequence DESC LIMIT 1")
    .get(recovered.run_ref)?.kind, "run_finished");
  assert.deepEqual(saved_calls.all().map(row => row.input_id), [original.event_ref, original.event_ref]);
});

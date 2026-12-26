import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { z } from "zod";
import { build_session_context, get_readable_record, get_session_basis, is_model_session_context_current,
  is_session_context_result_current, read_session_history } from "../../src/context/conversation.js";
import { parse_session_reply } from "../../src/contracts/conversation.js";
import { run_transaction } from "../../src/store/db-connection.js";
import { database_operations } from "../../src/store/db-operations.js";
import { session_operations } from "../../src/tool_runtime/session.js";
import { enqueue_follow_up } from "../../src/watch/events.js";

const source = "telegram:123";
const target = { channel: "telegram", chat_id: "-100123", topic: { kind: "topic", topic_id: "456" } };
const alice = "42", bob = "43";
const claim_text = "synthetic private evidence";
const unknown_time = { kind: "unknown", reason: "unavailable" };
const evidence = { claim: claim_text, event_time: unknown_time, published_time: unknown_time, acquired_time: unknown_time,
  market: { kind: "not_applicable", reason: "no quote" }, verification: { kind: "unverified", limitations: "single report" },
  assessments: [], dependents: [] };
const source_version = z.object({ record_ref: z.uuid(), revision: z.int().positive() });
type SourceVersion = z.infer<typeof source_version>;
const from_record = (source: SourceVersion) => ({ kind: "record", source });
const current_input = { kind: "current_input" };

function setup_for_tests(t: TestContext) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(readFileSync(new URL("../../src/store/schema.sql", import.meta.url), "utf8"));
  const operations = { ...database_operations, ...session_operations };
  function execute<R>(operation: { mode: "read" | "write"; run(db: DatabaseSync, args: unknown): R }, args: unknown) {
    return run_transaction(db, operation.mode, 1, undefined, () => operation.run(db, args));
  }
  function command(operation: object, user_id?: string) {
    const origin = user_id ? { channel: "telegram", source, user_id, target, raw: "synthetic" } : { channel: "http" };
    const result = execute(operations.record_session_command, { operation, origin, request_id: randomUUID(), now: Date.now() });
    assert.equal(result.kind, "receipt");
    return z.looseObject({ state: z.string(), session_ref: z.uuid() }).parse(JSON.parse(result.json).result);
  }
  const { session_ref } = command({ kind: "create", args: { name: "Synthetic replay" } }, alice);
  const get_scope = (session: string) => z.uuid().parse(db.prepare("SELECT id FROM conversation_scopes WHERE session_id=?").get(session)?.id);
  const scope_ref = get_scope(session_ref);
  const post = (body: object, user?: string) => command({ kind: "command", session_ref, command: body }, user);
  function send(user: string, scope = scope_ref) {
    const result = execute(operations.record_inbound_event, { received_at: Date.now(),
      authorization: { scope_ref: scope, source, principal: { kind: "user", id: user } },
      event: { kind: "user_message", source_event_id: randomUUID(), payload_json: JSON.stringify({ target, text: "Read evidence" }) } });
    assert.equal(result.kind, "accepted");
    return result.event_ref;
  }
  function record(user: string, previous?: SourceVersion, extra_sources: SourceVersion[] = []) {
    const sources = [current_input, ...(previous ? [from_record(previous)] : []), ...extra_sources.map(from_record)];
    const result = post({ kind: "record_evidence", args: previous ? { kind: "correction", reason: "Updated observation",
      correction: { kind: "replace", record_ref: previous.record_ref, expected_revision: previous.revision },
      content: { ...evidence, claim: `synthetic update ${previous.revision + 1}`, sources },
    } : { kind: "evidence", content: { ...evidence, sources } } }, user);
    assert.equal(result.state, "recorded");
    return source_version.parse(result);
  }
  const server = { core_instance: randomUUID(), api_enabled: true, telegram: { source, chats: [target.chat_id], users: [alice, bob] } };
  const claim = () => {
    const work = execute(operations.claim_scope_work, { scope_ref, lease_owner: randomUUID(), lease_ms: 60000 });
    assert.ok(work);
    return work;
  };
  const access = ({ scope, run_ref, claim_generation }: ReturnType<typeof claim>) =>
    execute(operations.get_session_access, { ...server, work: { scope, run_ref, claim_generation } });
  const prepare = (work: ReturnType<typeof claim>) => execute(operations.prepare_run_step,
    { claim: work, model: { provider: "anthropic", model: "synthetic", access: access(work) } });
  function accept_tool(work: ReturnType<typeof claim>, model_call_ref: string, content: object, stop_reason = "tool_use") {
    const response_json = JSON.stringify({ model: "synthetic", role: "assistant", type: "message", id: randomUUID(),
      usage: { input_tokens: 5, output_tokens: 8 }, stop_reason, content: [content] });
    const batch = execute(operations.record_model_reply, { claim: work, model_call_ref,
      reply: { response_json, tools: parse_session_reply(response_json).tools } });
    assert.ok(batch);
    const [call] = batch.tools;
    assert.ok(call);
    const { scope, run_ref, claim_generation } = work;
    const request = { kind: "session_tool", tool_name: call.tool_name, args: JSON.parse(call.args_json),
      host: { scope, run_ref, claim_generation, core_instance: server.core_instance, input_ref: batch.input.active_input_ref,
        tool_call_ref: call.tool_call_ref, model_call_ref } };
    execute(operations.register_session_tool, { ...server, request });
    assert.equal(execute(operations.commit_session_tool, { ...server, request }).outcome.kind, "accepted");
    return call.tool_call_ref;
  }
  const complete = (work: ReturnType<typeof claim>, model_call_ref: string) =>
    execute(operations.record_step_completion, { claim: work, model_call_ref });
  const visible = (active: string) => build_session_context(db, session_ref, scope_ref, active);
  return { db, execute, operations, command, claim, access, prepare, accept_tool, complete, session_ref, scope_ref, get_scope, post, send, record, visible };
}

function model_request_for_tests(context: object, result?: object) {
  return JSON.stringify({ messages: [{ content: JSON.stringify({ context }) }, ...(result ? [{ content: [
    { type: "tool_result", content: JSON.stringify(result) },
  ] }] : [])] });
}

function seed_legacy_snapshot_for_tests(db: DatabaseSync, triggers: readonly string[], write: () => void) {
  // Represent rows already committed by an older version of the application.
  db.exec("SAVEPOINT legacy_snapshot");
  const restore = triggers.map(name => z.string().parse(db.prepare("SELECT sql FROM sqlite_schema WHERE name=?").get(name)?.sql));
  for (const name of triggers) db.exec(`DROP TRIGGER ${name}`);
  write();
  for (const sql of restore) db.exec(sql);
  db.exec("RELEASE legacy_snapshot");
}

test("Session replay binds legacy model and tool snapshots to the original input", t => {
  const app = setup_for_tests(t);
  const ref = app.record(alice);
  const own_input = app.send(alice);
  const other_input = app.send(bob);
  const watch = enqueue_follow_up(app.db, app.session_ref, "synthetic-fixed-watch", { kind: "observation" }, "Fixed Watch", Date.now());
  const foreign = app.command({ kind: "create", args: { name: "Another Session" } }).session_ref;
  const foreign_input = app.send(alice, app.get_scope(foreign));
  const record = get_readable_record(app.db, app.session_ref, ref, own_input);
  assert.ok(record);
  const result = { context_json: JSON.stringify(record) };
  const history = read_session_history(app.db, app.session_ref, own_input, { tool_name: "search_context", args: { query: claim_text } });
  assert.ok(history);
  const checks = (active: string) => [
    is_model_session_context_current(app.db, app.session_ref, active, model_request_for_tests({ records: [record] })),
    is_model_session_context_current(app.db, app.session_ref, active, model_request_for_tests({}, result)),
    is_session_context_result_current(app.db, app.session_ref, active, result),
    is_session_context_result_current(app.db, app.session_ref, active, { context_json: JSON.stringify(history) }),
  ];
  assert.deepEqual({ owner: checks(own_input), other: checks(other_input), watch: checks(watch.input_ref), foreign: checks(foreign_input) }, {
    owner: [true, true, true, true], other: [false, false, false, false], watch: [false, false, false, false], foreign: [false, false, false, false],
  });
});

test("Session replay rejects a saved read receipt with evidence from another user", t => {
  const app = setup_for_tests(t);
  const ref = app.record(alice);
  app.send(bob);
  const claim = app.claim();
  const step = app.prepare(claim);
  assert.equal(step.kind, "model");
  assert.ok(!step.model.request_json.includes(ref.record_ref));
  const call = app.accept_tool(claim, step.model_call_ref, { type: "tool_use", id: "read", name: "build_session_context", input: {} });
  assert.equal(app.access(claim).receipts[0]?.outcome.kind, "accepted");
  const record = get_readable_record(app.db, app.session_ref, ref, app.send(alice));
  assert.ok(record);
  const prior = JSON.stringify({ context_json: JSON.stringify(record) });
  seed_legacy_snapshot_for_tests(app.db, ["tools_success_immutable"], () => {
    app.db.prepare("UPDATE tool_calls SET result_json=? WHERE id=?").run(prior, call);
  });
  app.db.prepare("UPDATE agent_runs SET lease_expires_at=? WHERE id=?").run(Date.now(), claim.run_ref);
  const resumed = app.claim();
  assert.equal(resumed.run_ref, claim.run_ref);
  const access = app.access(resumed);
  assert.equal(access.allowed, true);
  assert.deepEqual(access.receipts.map(receipt => receipt.outcome), [{ kind: "rejected", reason: "item_not_applicable" }]);
  assert.equal(app.db.prepare("SELECT result_json FROM tool_calls WHERE id=?").get(call)?.result_json, prior);
});

test("Session replay rejects a resumed legacy request and a queued reply with nested private context", t => {
  const app = setup_for_tests(t);
  const ref = app.record(alice);
  const original = app.send(bob);
  const claim = app.claim();
  const first = app.prepare(claim);
  assert.equal(first.kind, "model");
  app.accept_tool(claim, first.model_call_ref, { type: "text", text: "Synthetic legacy reply" }, "end_turn");
  assert.equal(app.complete(claim, first.model_call_ref), "completed");
  const later = app.send(bob);
  const second = app.prepare(claim);
  assert.equal(second.kind, "model");
  const visible = app.visible(later);
  assert.equal(visible.history.find(row => row.input_ref === original)?.reply, null);
  // Before delivery-gated recall, the queued body could already be part of a saved request.
  const { history_projection: _projection, history_recall: _recall, ...legacy } = visible;
  const quoted = visible.history.map(row => row.input_ref === original ? { ...row, reply: "Synthetic legacy reply" } : row);
  const nested = { ...legacy, history: quoted.map(({ input_ref, seq, received_at_ms, text, reply }) =>
    ({ input_ref, seq, received_at_ms, text, reply })) };
  assert.equal(nested.history.find(row => row.input_ref === original)?.reply, "Synthetic legacy reply");
  const active_owner = app.send(alice);
  const current = (active: string, context: object) =>
    is_model_session_context_current(app.db, app.session_ref, active, model_request_for_tests(context));
  assert.equal(current(later, visible), true);
  assert.equal(current(later, { ...visible, history: quoted }), false);
  assert.equal(current(later, nested), true);
  assert.equal(current(active_owner, nested), false);
  const record = get_readable_record(app.db, app.session_ref, ref, active_owner);
  assert.ok(record);
  seed_legacy_snapshot_for_tests(app.db, ["model_calls_identity_immutable", "model_calls_success_immutable"], () => {
    const save_request = app.db.prepare("UPDATE model_calls SET request_json=? WHERE id=?");
    save_request.run(model_request_for_tests(nested), second.model_call_ref);
    save_request.run(model_request_for_tests({ records: [record] }), first.model_call_ref);
  });

  const owner = randomUUID();
  const key = `telegram:reply:${original}`;
  const now = Date.now();
  const outbox_id = z.uuid().parse(app.db.prepare("SELECT id FROM outbox_messages WHERE dedupe_key=?").get(key)?.id);
  app.db.prepare(`UPDATE outbox_messages SET status='sending',attempts=1,claim_generation=1,lease_owner=?,lease_expires_at=?
    WHERE id=?`).run(owner, now + 60_000, outbox_id);
  app.db.prepare("UPDATE agent_runs SET lease_expires_at=? WHERE id=?").run(now, claim.run_ref);
  const resumed = app.claim();
  assert.equal(resumed.run_ref, claim.run_ref);
  const delivery = app.execute(app.operations.is_outbox_claim_current,
    { id: outbox_id, owner, source, users: [alice, bob], claim_generation: 1 });
  assert.deepEqual({ delivery, resume: app.access(resumed).allowed, history: app.visible(later).history.find(row => row.input_ref === original)?.reply,
    nested: is_model_session_context_current(app.db, app.session_ref, later, model_request_for_tests(nested)),
  }, { delivery: false, resume: false, history: null, nested: false });

  const later_record = { record_ref: randomUUID(), revision: 1 };
  app.db.prepare(`INSERT INTO context_records (id,kind,session_id,scope_json,source,revision,content_json,schema_version,created_at)
    VALUES (?,'evidence',?,'{}','user',1,?,1,?)`).run(later_record.record_ref, app.session_ref, JSON.stringify({ input_ref: later }), now);
  const later_snapshot = get_readable_record(app.db, app.session_ref, later_record, later);
  assert.ok(later_snapshot);
  const later_context = { records: [later_snapshot] };
  seed_legacy_snapshot_for_tests(app.db, ["model_calls_identity_immutable", "model_calls_success_immutable"], () => {
    app.db.prepare("UPDATE model_calls SET request_json=? WHERE id=?").run(model_request_for_tests(later_context), first.model_call_ref);
  });
  assert.equal(current(later, later_context), true);
  assert.equal(current(later, nested), false, "the older reply must use its own input's cutoff");
});

test("Session basis finds the latest readable evidence after 1024 unreadable candidates", t => {
  const app = setup_for_tests(t);
  app.record(alice);
  const latest = app.record(alice);
  const own = app.send(alice);
  const other = app.send(bob);
  const later = app.send(bob);
  const insert = app.db.prepare(`INSERT INTO context_records (id,kind,session_id,scope_json,source,revision,content_json,schema_version,created_at)
    VALUES (?,'evidence',?,'{}','user',1,?,1,?)`);
  const origin = JSON.stringify({ input_ref: later });
  for (let i = 0; i < 1024; i++) insert.run(randomUUID(), app.session_ref, origin, 0);

  assert.deepEqual({ ...get_session_basis(app.db, app.session_ref, own) }, { version_ref: null, evidence_ref: latest.record_ref });
  assert.deepEqual({ ...get_session_basis(app.db, app.session_ref, other) }, { version_ref: null, evidence_ref: null });
});

test("Session keeps an explicit user's correction chain readable during regeneration and subsequent dialogue", t => {
  const app = setup_for_tests(t);
  const first = app.record(alice);
  const active = app.send(alice);
  const old = app.visible(active);
  const second = app.record(alice, first);
  const after_first_correction = app.visible(active);
  const third = app.record(alice, second);
  const regenerated = app.visible(active);
  const follow_up = app.send(alice);
  const visible_refs = (context: typeof regenerated) => context.records.map(row => row.record_ref);
  assert.deepEqual({ before: visible_refs(old), first_correction: visible_refs(after_first_correction), later_correction: visible_refs(regenerated),
    follow_up: visible_refs(app.visible(follow_up)), other_user: visible_refs(app.visible(app.send(bob))),
    stale: is_model_session_context_current(app.db, app.session_ref, active, model_request_for_tests(old)),
    current: is_model_session_context_current(app.db, app.session_ref, active, model_request_for_tests(regenerated)),
  }, { before: [first.record_ref], first_correction: [second.record_ref], later_correction: [third.record_ref],
    follow_up: [third.record_ref], other_user: [], stale: false, current: true });

  const claim = app.claim();
  const step = app.prepare(claim);
  assert.equal(step.kind, "model");
  const { messages } = z.object({ messages: z.tuple([z.object({ content: z.string() })]).rest(z.unknown()) })
    .parse(JSON.parse(step.model.request_json));
  const { basis } = z.object({ basis: z.object({ evidence_ref: z.uuid() }) }).parse(JSON.parse(messages[0].content));
  assert.equal(basis.evidence_ref, third.record_ref);
  app.accept_tool(claim, step.model_call_ref, { type: "tool_use", id: "read-correction", name: "build_session_context",
    input: { source: third } });
});

test("Session keeps rejecting invalid sources alongside an explicit correction chain", t => {
  const app = setup_for_tests(t);
  const account_ref = randomUUID();
  app.db.prepare(`INSERT INTO accounts (id,exchange,network,external_account_id,credential_config_ref,capabilities_json,
    read_authorization_json,schema_version,created_at) VALUES (?,'backpack','replay','synthetic-correction','core:backpack:read',
    '{"read_only":true}','{"account_facts":true,"revision":1}',1,0)`).run(account_ref);
  const bind = z.looseObject({}).parse(app.post({ kind: "account_bind", account_ref }).approve);
  const binding_ref = z.uuid().parse(app.post(bind).binding_ref);
  const basis = { record_ref: randomUUID(), revision: 1 };
  app.db.prepare(`INSERT INTO context_records (id,kind,session_id,scope_json,source,revision,content_json,schema_version,created_at)
    VALUES (?,'observation',?,?,'synthetic',1,'{}',1,0)`).run(basis.record_ref, app.session_ref,
    JSON.stringify({ binding_ref, generation: 1, read_grant_revision: 1 }));
  const first = app.record(alice, undefined, [basis]);
  const unrelated = app.record(alice);
  const regular = app.record(alice, undefined, [unrelated]);
  const correction = app.record(alice, first);
  const two_paths = app.record(alice, undefined, [correction, first]);
  const active = app.send(alice);
  const read = (ref: SourceVersion, input: string = active) => !!get_readable_record(app.db, app.session_ref, ref, input);
  assert.deepEqual([read(correction), read(two_paths)], [true, false]);
  const extra = app.record(alice, correction, [unrelated]);
  assert.deepEqual([read(regular), read(extra)], [true, true]);
  app.record(alice, unrelated);
  assert.deepEqual([read(regular), read(extra), read(correction)], [false, false, true]);
  app.db.prepare("UPDATE accounts SET read_authorization_json=? WHERE id=?").run('{"account_facts":false,"revision":2}', account_ref);
  assert.equal(read(correction), false);
  const other_owner = app.record(alice);
  const cross_user = app.record(bob, other_owner);
  assert.deepEqual([read(cross_user), read(cross_user, app.send(bob))], [false, false]);
});

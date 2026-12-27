import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { z } from "zod";
import { is_model_session_context_current } from "../../src/context/conversation.js";
import { parse_session_reply, watch_registration_receipt } from "../../src/contracts/conversation.js";
import { market_watch_sample } from "../../src/contracts/market-watch.js";
import { market_watch_source } from "../../src/contracts/watch.js";
import type { RunClaim } from "../../src/runtime/run_lifecycle.js";
import { run_transaction } from "../../src/store/db-connection.js";
import { database_operations } from "../../src/store/db-operations.js";
import { session_operations } from "../../src/tool_runtime/session.js";

import { market_watch_operations } from "../../src/watch/market.js";

const operations = { ...database_operations, ...session_operations, ...market_watch_operations };
const model = "synthetic-watch-sampling";
const source = "telegram:123";
const user_id = "42";
const target = { channel: "telegram", chat_id: "-321", topic: { kind: "topic", topic_id: "7" } };
const core = { api_enabled: true, telegram: { source, users: [user_id, "43"], chats: [target.chat_id] }, core_instance: randomUUID() };
const minute = 60_000;
const start = Math.floor(Date.now() / minute) * minute - 10 * minute;
const list = { type: "tool_use", id: "watch-list", name: "list_watches", input: {} };
const text = (value: string) => ({ type: "text", text: value });
const watch_list = z.object({ watches: z.array(z.object({ watch_ref: z.uuid(), status: z.string(), revision: z.int() })) });
const check = z.object({ disposition: z.string(), slot_ms: z.int(), cooldown_until_ms: z.int().nullable().optional(),
  sample: market_watch_sample });

function setup_sampling_for_tests(t: TestContext, cooldown_ms = 120_000) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(readFileSync(new URL("../../src/store/schema.sql", import.meta.url), "utf8"));
  function execute<R>(operation: { mode: "read" | "write"; run(db: DatabaseSync, args: unknown): R }, args?: unknown) {
    return run_transaction(db, operation.mode, 1, undefined, () => operation.run(db, args));
  }
  function command(operation: object, now = Date.now(), via_topic = false) {
    const origin = via_topic ? { channel: "telegram", source, user_id, target, raw: "讨论观察安排" } : { channel: "http" };
    const receipt = execute(operations.record_session_command, { operation, origin, request_id: randomUUID(), now });
    assert.equal(receipt.kind, "receipt");
    return z.looseObject({ state: z.string(), text: z.string() }).parse(JSON.parse(receipt.json).result);
  }
  const session_ref = z.uuid().parse(command({ kind: "create", args: { name: "Watch sampling" } }, start - 1_000, true).session_ref);
  const scope_ref = z.uuid().parse(db.prepare("SELECT id FROM conversation_scopes WHERE session_id=?").get(session_ref)?.id);
  const post = (body: unknown, now?: number, via_topic = false) => command({ kind: "command", session_ref, command: body }, now, via_topic);
  const proposal = post({ kind: "system_version", content: { trading_logic: "Observe", entry_exit_conditions: "Review",
    position_management: "Discuss" } }, start - 1_000);
  const version_ref = z.uuid().parse(post(proposal.approve, start - 1_000).version_ref);
  const draft = { kind: "observation", system_version_ref: version_ref, scope: { kind: "session", session_ref },
    purpose: "Review BTC", condition: "Cross 100", trigger: { kind: "price_cross", instrument: "BTC", price: "100", direction: "up", cooldown_ms } };
  function register_for_tests(purpose: string, now = start - 1_000) {
    const watch_ref = z.uuid().parse(post({ kind: "register_watch", args: { kind: "create", draft: { ...draft, purpose } } }, now).watch_ref);
    const pending = execute(operations.list_pending_watches).find(watch => watch.watch_ref === watch_ref);
    assert.ok(pending);
    assert.ok(execute(operations.record_registration, { ...pending, now, market_watch: true }));
    return watch_ref;
  }
  const watch_ref = register_for_tests(draft.purpose);

  function prepare_sample(slot_index: number, source_offset: number, price: string | null) {
    const slot = start + slot_index * minute;
    const source_time_ms = slot + source_offset;
    const checked_at_ms = source_time_ms + 1_000;
    const tickets = execute(operations.list_due_market_watches, { slot });
    assert.equal(tickets.length, 1);
    const sample = price === null ? { status: "unknown", reason: "source_unavailable" }
      : { status: "current", kind: "best_bid", venue: "hyperliquid", network: "MAINNET", instrument_type: "perpetual", instrument: "BTC",
        observed_at_ms: checked_at_ms, source_time_ms, price };
    return () => execute(operations.record_market_watch_samples, { slot, checked_at_ms, tickets, readings: [{ query: tickets[0]?.query, sample }] });
  }
  const sample = (slot: number, offset: number, price: string | null) => prepare_sample(slot, offset, price)();
  const checks = () => db.prepare("SELECT content_json FROM context_records WHERE source=? ORDER BY rowid").all(market_watch_source)
    .map(row => check.parse(JSON.parse(z.string().parse(row.content_json))));
  const emissions = () => db.prepare("SELECT source_event_id FROM inbox_events WHERE source=? ORDER BY seq").all(market_watch_source)
    .map(row => row.source_event_id);
  function send(value: string, actor = user_id) {
    const received_at = Date.now();
    const result = execute(operations.record_inbound_event, { received_at, authorization: { scope_ref, source, principal: { kind: "user", id: actor } },
      event: { kind: "user_message", source_event_id: randomUUID(), payload_json: JSON.stringify({ target, text: value }) } });
    assert.equal(result.kind, "accepted");
    return result.event_ref;
  }
  // Direct Watch writes are HTTP tools. Telegram remains a separate, revocable user in the same Session.
  function send_http_for_tests(text: string) {
    const result = execute(operations.record_inbound_event, { received_at: Date.now(),
      authorization: { scope_ref, source: "http", principal: { kind: "user", id: "api-operator" } },
      event: { kind: "user_message", source_event_id: randomUUID(), payload_json: JSON.stringify({ text }) } });
    assert.equal(result.kind, "accepted");
    return result.event_ref;
  }
  function assert_http_delivery_for_tests(ref: string) {
    const row = db.prepare("SELECT status,delivery_result_json FROM outbox_messages WHERE dedupe_key=?").get(`http:reply:${ref}`);
    assert.equal(row?.status, "sent");
    assert.equal(JSON.parse(String(row.delivery_result_json)).kind, "api_available");
  }
  function claim() {
    const value = execute(operations.claim_scope_work, { scope_ref, lease_owner: randomUUID(), lease_ms: 90_000 });
    assert.ok(value);
    return value;
  }
  const work = ({ scope, run_ref, claim_generation }: RunClaim) => ({ scope, run_ref, claim_generation });
  const access = (claim: RunClaim, users = core.telegram.users) => execute(operations.get_session_access,
    { ...core, telegram: { ...core.telegram, users }, work: work(claim) });
  const prepare = (claim: RunClaim) => execute(operations.prepare_run_step, { claim, model: { provider: "anthropic", model, access: access(claim) } });
  function batch_for_tests(claim: RunClaim, content: object[]) {
    const step = prepare(claim);
    assert.equal(step.kind, "model");
    const response_json = JSON.stringify({ model, role: "assistant", type: "message", id: randomUUID(), usage: { input_tokens: 5, output_tokens: 8 },
      stop_reason: content.some(block => "type" in block && block.type === "tool_use") ? "tool_use" : "end_turn", content });
    const batch = execute(operations.record_model_reply, { claim, model_call_ref: step.model_call_ref,
      reply: { response_json, tools: parse_session_reply(response_json).tools } });
    assert.ok(batch);
    const { tools, input, model_call_ref } = batch;
    function args_for_tests(index: number, owner: RunClaim) {
      const call = tools[index];
      assert.ok(call);
      return { ...core, request: { kind: "session_tool", tool_name: call.tool_name, args: JSON.parse(call.args_json),
        host: { ...work(owner), core_instance: core.core_instance, input_ref: input.active_input_ref,
          tool_call_ref: call.tool_call_ref, model_call_ref } } };
    }
    return { request_json: step.model.request_json,
      register: (index: number, owner = claim) => execute(operations.register_session_tool, args_for_tests(index, owner)),
      commit: (index: number, owner = claim) => execute(operations.commit_session_tool, args_for_tests(index, owner)),
      complete: (owner = claim) => execute(operations.record_step_completion, { claim: owner, model_call_ref }) };
  }
  function reply(claim: RunClaim, block: object) {
    const batch = batch_for_tests(claim, [block]);
    batch.register(0);
    return { ...batch, commit: () => batch.commit(0) };
  }
  function reclaim_for_tests(owner: RunClaim) {
    db.prepare("UPDATE agent_runs SET lease_expires_at=? WHERE id=?").run(Date.now(), owner.run_ref);
    return claim();
  }
  const result = (event_ref: string) => execute(operations.get_client_result, { event_ref, scope_ref });
  function can_send_for_tests(event_ref: string, users = [user_id], deliver = false) {
    let message;
    const owner = randomUUID();
    const now = Date.now();
    // The original Session confirmation and informational notices can precede the reply.
    const id = db.prepare("SELECT id FROM outbox_messages WHERE dedupe_key=?").get(`telegram:reply:${event_ref}`)?.id;
    assert.ok(id);
    do {
      message = execute(operations.claim_outbox_message, { owner, now });
      assert.ok(message);
    } while (message.id !== id);
    const allowed = execute(operations.is_outbox_claim_current, { id, owner, claim_generation: message.claim_generation, source, users });
    if (deliver && allowed) execute(operations.record_outbox_outcome, { id, owner, now, claim_generation: message.claim_generation,
      outcome: { kind: "sent", remote_id: "500" } });
    return allowed;
  }
  function watch_text() {
    return post({ kind: "list_watches" }, Date.now(), true).text;
  }
  return { db, session_ref, watch_ref, draft, prepare_sample, sample, checks, emissions, send, send_http_for_tests, assert_http_delivery_for_tests, claim, access, reply, result,
    deliver: (ref: string) => assert.ok(can_send_for_tests(ref, [user_id], true)),
    can_send_for_tests, post, watch_text, prepare, batch: batch_for_tests, register: register_for_tests, reclaim: reclaim_for_tests };
}

function read_revision_for_tests(receipt: ReturnType<typeof operations.commit_session_tool.run>, watch_ref: string) {
  assert.equal(receipt.outcome.kind, "accepted");
  const context = z.object({ context_json: z.string() }).parse(receipt.outcome.value);
  const watch = watch_list.parse(JSON.parse(context.context_json)).watches.find(row => row.watch_ref === watch_ref);
  assert.equal(watch?.status, "active");
  return watch.revision;
}

const prior_watch_reply = "Both observations are active.";
const prior_watch_memory = "Both Watch observations were found active.";
const no_reply = { type: "tool_use", id: "done", name: "record_input_processing",
  input: { kind: "done", basis: "Discussion background saved", outcome: { kind: "no_reply", reason: "no_action_required",
    explanation: "No message needed" } } };

const prior_reads = ["reply", "memory", "derived record", "search_context"] as const;
const context_source = z.object({ record_ref: z.uuid(), revision: z.int() });

function prepare_watch_cancellations_for_tests(t: TestContext, prior?: (typeof prior_reads)[number],
  mode: "write" | "telegram_reply" | "revoke" = "write") {
  const app = setup_sampling_for_tests(t);
  const second_ref = app.register("Review another observation", start - 2_000);
  function record_evidence_for_tests(claim: string, source?: z.infer<typeof context_source>) {
    const unknown = { kind: "unknown", reason: "not supplied" };
    const result = app.post({ kind: "record_evidence", args: { kind: "evidence", content: {
      claim, sources: [{ kind: "current_input" }, ...(source ? [{ kind: "record", source }] : [])],
      event_time: unknown, published_time: unknown, acquired_time: unknown,
      market: { kind: "not_applicable", reason: "no quote" },
      verification: { kind: "unverified", limitations: "single report" }, assessments: [], dependents: [],
    } } }, Date.now(), mode === "telegram_reply");
    assert.equal(result.state, "recorded");
    return context_source.parse(result);
  }
  const evidence = prior && prior !== "reply" ? record_evidence_for_tests("User asked to track both observations") : undefined;
  const send = mode === "telegram_reply" ? app.send : app.send_http_for_tests;
  const list_input_ref = send(prior ? "List my active observations" : "List and cancel both observations");
  if (!prior && mode === "revoke") app.send("Check the observations afterwards");
  const claim = app.claim();
  const read = app.reply(claim, { ...list, input: { status: "active", limit: 2 } });
  const receipt = read.commit();
  const listed = [app.watch_ref, second_ref].map(watch_ref => ({ watch_ref, revision: read_revision_for_tests(receipt, watch_ref) }));
  assert.deepEqual(listed.map(row => row.revision), [2, 2]);
  assert.equal(read.complete(), "completed");
  let input_ref = list_input_ref;
  let memory: z.infer<typeof context_source> | undefined;
  if (evidence) {
    const save = app.reply(claim, { type: "tool_use", id: "remember-watch-list", name: "record_memory",
      input: { target: { kind: "create" }, sources: [evidence],
        content: prior_watch_memory } });
    assert.match(save.request_json, /"tool_use_id":"watch-list"/u);
    const saved = save.commit().outcome;
    assert.equal(saved.kind, "accepted");
    memory = context_source.parse(saved.value);
    assert.equal(save.complete(), "completed");
  }
  if (prior) {
    const reply = app.reply(claim, prior === "reply" ? text(prior_watch_reply) : no_reply);
    assert.match(reply.request_json, /"tool_use_id":"watch-list"/u);
    assert.equal(reply.commit().outcome.kind, "accepted");
    assert.equal(reply.complete(), "completed");
    if (prior === "reply") {
      assert.equal(app.result(list_input_ref)?.text, prior_watch_reply);
      app.assert_http_delivery_for_tests(list_input_ref);
    }
  }
  if (prior === "derived record" || prior === "search_context") {
    for (let index = 0; index < 5; index++) {
      assert.equal(app.post({ kind: "discuss", text: `Unrelated discussion ${index}` }).state, "discussed");
    }
  }
  const derived = prior === "derived record" ? record_evidence_for_tests("The observation list is useful", memory) : undefined;
  if (prior) input_ref = send("Cancel both previously listed observations");
  if (prior && mode === "revoke") app.send("Check the observations afterwards");
  if (prior === "search_context") {
    assert.ok(memory);
    const search = app.reply(claim, { type: "tool_use", id: "find-watch-memory", name: "search_context",
      input: { query: prior_watch_memory } });
    assert.ok(!search.request_json.includes(memory.record_ref));
    const outcome = search.commit().outcome;
    assert.equal(outcome.kind, "accepted");
    const { context_json } = z.object({ context_json: z.string() }).parse(outcome.value);
    const matches = z.object({ matches: z.array(z.object({ source: context_source })) }).parse(JSON.parse(context_json)).matches;
    assert.deepEqual(matches.map(match => match.source), [memory]);
    assert.equal(search.complete(), "completed");
  }
  function cancel_for_tests(index: number, id: string, reason = "User requested cancellation") {
    const watch = listed[index];
    assert.ok(watch);
    return { type: "tool_use", id, name: "cancel_watch", input: { kind: "observation", watch_ref: watch.watch_ref,
      expected_revision: watch.revision, reason } };
  }
  const states = () => listed.map(({ watch_ref }) => ({ ...app.db.prepare("SELECT status,revision FROM watches WHERE id=?").get(watch_ref) }));
  return { ...app, owner: claim, read, input_ref, list_input_ref, second_ref, evidence, memory, derived, cancel: cancel_for_tests, states };
}

for (const reclaim of [false, true]) {
  test(`Session Watch batch keeps both cancellations and their receipts ${reclaim ? "after reclaim" : "on continuation"}`, t => {
    const app = prepare_watch_cancellations_for_tests(t);
    const batch = app.batch(app.owner, [app.cancel(0, "first-cancel"), app.cancel(1, "second-cancel")]);
    assert.match(batch.request_json, /watch-list/u);
    batch.register(0);
    const first = batch.commit(0);
    assert.equal(first.outcome.kind, "accepted");
    batch.register(1);
    const owner = reclaim ? app.reclaim(app.owner) : app.owner;
    if (reclaim) {
      const access = app.access(owner);
      t.diagnostic(JSON.stringify({ allow_resume: access.allowed, recovered_receipts: access.receipts.length }));
      assert.equal(access.allowed, true);
      assert.deepEqual(access.receipts, [first]);
      assert.equal(app.prepare(owner).kind, "tools");
    }
    const second = batch.commit(1, owner);
    assert.equal(batch.complete(owner), "completed");
    const finish = app.reply(owner, text("Both observations were cancelled."));
    const ids = [...finish.request_json.matchAll(/"tool_use_id":"([^"]+)"/gu)].map(match => match[1]);
    t.diagnostic(JSON.stringify({ effects: [first.outcome.kind, second.outcome.kind], replayed_tool_results: ids, watches: app.states() }));
    assert.equal(second.outcome.kind, "accepted");
    assert.deepEqual(app.states(), [{ status: "cancelled", revision: 3 }, { status: "cancelled", revision: 3 }]);
    assert.deepEqual(ids, ["first-cancel", "second-cancel"]);
    assert.doesNotMatch(finish.request_json, /"id":"watch-list"/u);
    assert.equal(finish.commit().outcome.kind, "accepted");
    assert.equal(finish.complete(), "completed");
    assert.equal(app.result(app.input_ref)?.text, "Both observations were cancelled.");
  });
}

function read_watch_request_for_tests(request_json: string) {
  const { messages } = z.object({ messages: z.array(z.object({ content: z.unknown() })) }).parse(JSON.parse(request_json));
  const { context, basis } = z.object({
    context: watch_list.extend({ records: z.array(context_source), history: z.array(z.object({ input_ref: z.uuid(), reply: z.string().nullable() })) }),
    basis: z.object({ evidence_ref: z.uuid().nullable() }),
  }).parse(JSON.parse(z.string().parse(messages[0]?.content)));
  return { messages, context, basis };
}

const registered_watch_reply = "Observations A and B were requested.";
const replacement_watch_purpose = "Replacement observation C";

function prepare_registered_watch_cancellations_for_tests(t: TestContext) {
  const app = setup_sampling_for_tests(t);
  const prior = app.send_http_for_tests("Register observations A and B");
  const owner = app.claim();
  const { scope: _scope, system_version_ref: _version, ...draft } = app.draft;
  const register = (id: string, purpose: string) => ({ type: "tool_use", id, name: "register_watch",
    input: { kind: "create", draft: { ...draft, purpose } } });
  const registration = app.batch(owner, [register("register-a", "Observation A"), register("register-b", "Observation B")]);
  const receipts = [0, 1].map(index => {
    registration.register(index);
    const { outcome } = registration.commit(index);
    assert.equal(outcome.kind, "accepted");
    return watch_registration_receipt.parse(outcome.value);
  });
  assert.equal(registration.complete(), "completed");
  const confirmation = app.reply(owner, text(registered_watch_reply));
  assert.match(confirmation.request_json, /"tool_use_id":"register-a".*"tool_use_id":"register-b"/u);
  assert.equal(confirmation.commit().outcome.kind, "accepted");
  assert.equal(confirmation.complete(), "completed");
  assert.equal(app.result(prior)?.text, registered_watch_reply);
  app.assert_http_delivery_for_tests(prior);
  const cancellations = receipts.map(({ watch_ref, revision }, index) => ({ type: "tool_use", id: `cancel-${index + 1}`,
    name: "cancel_watch", input: { kind: "observation", watch_ref, expected_revision: revision, reason: "User request" } }));
  const states = () => receipts.map(({ watch_ref }) => app.db.prepare("SELECT status FROM watches WHERE id=?").get(watch_ref)?.status);
  const replacements = () => app.db.prepare("SELECT id FROM watches WHERE intent_json->>'$.purpose'=?").all(replacement_watch_purpose).map(row => row.id);
  return { ...app, prior, owner, register, cancellations, states, replacements };
}

for (const reclaim of [false, true]) {
  test(`Session reports a rejected Watch registration after two cancellations ${reclaim ? "after reclaim" : "on continuation"}`, t => {
    const app = prepare_registered_watch_cancellations_for_tests(t);
    const input = app.send_http_for_tests("Cancel observations A and B, then register observation C");
    const registration = app.register("register-c", replacement_watch_purpose);
    const stale_draft = "All three operations succeeded.";
    const batch = app.batch(app.owner, [...app.cancellations, registration, text(stale_draft)]);
    assert.match(batch.request_json, new RegExp(registered_watch_reply, "u"));
    assert.doesNotMatch(batch.request_json, /"tool_use_id":"watch-list"/u);
    const receipts = [0, 1, 2].map(index => {
      batch.register(index);
      return batch.commit(index);
    });
    assert.deepEqual(receipts.slice(0, 2).map(receipt => receipt.outcome.kind), ["accepted", "accepted"]);
    const rejected = { kind: "rejected", reason: "item_not_applicable" };
    assert.deepEqual(receipts[2]?.outcome, rejected);
    assert.deepEqual(app.states(), ["cancelled", "cancelled"]);
    assert.deepEqual(app.replacements(), []);
    const owner = reclaim ? app.reclaim(app.owner) : app.owner;
    if (reclaim) {
      const access = app.access(owner);
      assert.equal(access.allowed, true);
      assert.deepEqual(access.receipts, receipts);
      assert.equal(app.prepare(owner).kind, "tools");
    }
    assert.equal(batch.complete(owner), "completed");

    const retry = app.reply(owner, { ...registration, id: "retry-register-c" });
    const { messages, context } = read_watch_request_for_tests(retry.request_json);
    assert.deepEqual(context.history, [{ input_ref: app.prior, reply: null }]);
    assert.equal(messages.length, 3);
    assert.deepEqual(messages[1]?.content, app.cancellations);
    assert.deepEqual(messages[2]?.content, receipts.slice(0, 2).map(({ outcome }, index) => {
      assert.equal(outcome.kind, "accepted");
      return { type: "tool_result", tool_use_id: `cancel-${index + 1}`, content: JSON.stringify(outcome.value) };
    }));
    const fresh = JSON.parse(z.string().parse(messages[0]?.content));
    assert.deepEqual(fresh.context.watch_registration_failures, [{ tool_use_id: "register-c", reason: rejected.reason }]);
    for (const stale of [registered_watch_reply, stale_draft, replacement_watch_purpose]) {
      assert.ok(!retry.request_json.includes(stale), `Rebuilt request included ${stale}`);
    }
    const { outcome } = retry.commit();
    assert.equal(outcome.kind, "accepted");
    const registered = watch_registration_receipt.parse(outcome.value);
    assert.equal(retry.complete(), "completed");
    const reply = "Observations A and B were cancelled. The request for observation C was saved.";
    const finish = app.reply(owner, text(reply));
    assert.match(finish.request_json, /"tool_use_id":"retry-register-c"/u);
    assert.equal(finish.commit().outcome.kind, "accepted");
    assert.equal(finish.complete(), "completed");
    assert.equal(app.result(input)?.text, reply);
    assert.deepEqual(app.replacements(), [registered.watch_ref]);
  });
}

test("Session refuses a mixed Watch batch after Telegram access is revoked", t => {
  const app = prepare_registered_watch_cancellations_for_tests(t);
  app.send_http_for_tests("Cancel observations A and B, then register observation C");
  app.send("Check observations after the change");
  const batch = app.batch(app.owner, [...app.cancellations, app.register("register-c", replacement_watch_purpose)]);
  for (const index of [0, 1]) {
    batch.register(index);
    assert.equal(batch.commit(index).outcome.kind, "accepted");
  }
  batch.register(2);
  const owner = app.reclaim(app.owner);
  const access = app.access(owner, ["43"]);
  assert.equal(access.allowed, false);
  assert.deepEqual(access.receipts, []);
  assert.equal(app.access(owner).allowed, false);
  assert.throws(() => batch.commit(2, owner), /revoked/i);
  const count = () => app.db.prepare("SELECT count(*) n FROM model_calls").get()?.n;
  const before = count();
  assert.ok(["idle", "blocked"].includes(app.prepare(owner).kind));
  assert.equal(count(), before);
  assert.deepEqual(app.states(), ["cancelled", "cancelled"]);
  assert.deepEqual(app.replacements(), []);
});

test("Session split Watch cancellations carry only the second cancellation receipt into the final request", t => {
  const app = prepare_registered_watch_cancellations_for_tests(t);
  app.send_http_for_tests("Cancel observations A and B");
  for (const cancellation of app.cancellations) {
    const batch = app.reply(app.owner, cancellation);
    assert.equal(batch.commit().outcome.kind, "accepted");
    assert.equal(batch.complete(), "completed");
  }
  const finish = app.reply(app.owner, text("Observations A and B were cancelled."));
  const ids = [...finish.request_json.matchAll(/"tool_use_id":"([^"]+)"/gu)].map(match => match[1]);
  assert.deepEqual(ids, ["cancel-2"]);
  assert.deepEqual(app.states(), ["cancelled", "cancelled"]);
  assert.ok(!finish.request_json.includes(registered_watch_reply));
  assert.equal(finish.commit().outcome.kind, "accepted");
  assert.equal(finish.complete(), "completed");
});

for (const prior of prior_reads) for (const reclaim of [false, true]) {
  test(`Session Watch batch from a prior ${prior} keeps both cancellations ${reclaim ? "after reclaim" : "on continuation"}`, t => {
    const app = prepare_watch_cancellations_for_tests(t, prior);
    const batch = app.batch(app.owner, [app.cancel(0, "first-cancel"), app.cancel(1, "second-cancel")]);
    const initial = read_watch_request_for_tests(batch.request_json);
    assert.deepEqual(initial.context.history, [{ input_ref: app.list_input_ref, reply: prior === "reply" ? prior_watch_reply : null }]);
    const records = initial.context.records.map(record => record.record_ref);
    if (app.memory) {
      assert.equal(records.includes(app.memory.record_ref), prior === "memory");
      assert.ok(batch.request_json.includes(app.memory.record_ref));
    }
    if (app.derived) assert.ok(records.includes(app.derived.record_ref));
    assert.equal(initial.messages.length, prior === "search_context" ? 3 : 1);
    batch.register(0);
    const first = batch.commit(0);
    assert.equal(first.outcome.kind, "accepted");
    batch.register(1);
    const owner = reclaim ? app.reclaim(app.owner) : app.owner;
    if (reclaim) {
      const access = app.access(owner);
      t.diagnostic(JSON.stringify({ allow_resume: access.allowed, recovered_receipts: access.receipts.length, watches: app.states() }));
      assert.equal(access.allowed, true);
      assert.deepEqual(access.receipts, [first]);
      assert.equal(app.prepare(owner).kind, "tools");
    }
    const second = batch.commit(1, owner);
    t.diagnostic(JSON.stringify({ first: first.outcome.kind, second: second.outcome, watches: app.states() }));
    assert.equal(second.outcome.kind, "accepted");
    assert.deepEqual(app.states(), [{ status: "cancelled", revision: 3 }, { status: "cancelled", revision: 3 }]);
    assert.equal(batch.complete(owner), "completed");

    const finish = app.reply(owner, text("Both observations were cancelled."));
    const { messages, context, basis } = read_watch_request_for_tests(finish.request_json);
    assert.equal(basis.evidence_ref, app.evidence?.record_ref ?? null);
    assert.deepEqual(context.history, [{ input_ref: app.list_input_ref, reply: null }]);
    assert.deepEqual(context.watches.map(({ status, revision }) => ({ status, revision })), app.states());
    const results = z.array(z.object({ type: z.literal("tool_result"), tool_use_id: z.string(), content: z.string() }))
      .parse(messages[2]?.content);
    assert.deepEqual(results.map(result => [result.tool_use_id, JSON.parse(result.content)]),
      [["first-cancel", first.outcome.value], ["second-cancel", second.outcome.value]]);
    assert.equal(messages.length, 3);
    if (app.memory) assert.ok(!finish.request_json.includes(app.memory.record_ref));
    if (app.derived) assert.ok(!context.records.some(record => record.record_ref === app.derived?.record_ref));
    assert.doesNotMatch(finish.request_json, /find-watch-memory|Both Watch observations were found active/u);
    assert.equal(finish.commit().outcome.kind, "accepted");
    assert.equal(finish.complete(), "completed");
    assert.equal(app.result(app.input_ref)?.text, "Both observations were cancelled.");
  });
}

for (const prior of [undefined, ...prior_reads]) {
  const origin = prior ? ` from a prior ${prior}` : "";
  test(`Session Watch batch${origin} still rejects a fresh call after an external list change`, t => {
    const app = prepare_watch_cancellations_for_tests(t, prior);
    const batch = app.batch(app.owner, [app.cancel(0, "first-cancel"), app.cancel(1, "second-cancel")]);
    const initial = read_watch_request_for_tests(batch.request_json);
    assert.equal(initial.basis.evidence_ref, app.derived?.record_ref ?? app.evidence?.record_ref ?? null);
    if (app.memory) assert.ok(batch.request_json.includes(app.memory.record_ref));
    if (prior === "search_context") assert.match(batch.request_json, /find-watch-memory/u);
    batch.register(0);
    assert.equal(batch.commit(0).outcome.kind, "accepted");
    batch.register(1);
    app.register("Externally added observation", start - 500);
    assert.deepEqual(batch.commit(1).outcome, { kind: "rejected", reason: "item_not_applicable" });
    assert.deepEqual(app.states(), [{ status: "cancelled", revision: 3 }, { status: "active", revision: 2 }]);
    assert.equal(batch.complete(), "completed");
    const saved_records = () => app.db.prepare("SELECT * FROM context_records ORDER BY rowid").all();
    const saved_links = () => app.db.prepare("SELECT * FROM context_links ORDER BY source_record_id, target_record_id, relation").all();
    const original = { records: saved_records(), links: saved_links() };
    const next = app.reply(app.owner, text("The list changed."));
    const { context, basis } = read_watch_request_for_tests(next.request_json);
    assert.doesNotMatch(next.request_json, /first-cancel|second-cancel|watch-list|find-watch-memory|Both observations are active|Both Watch observations were found active/u);
    if (app.memory) assert.ok(!next.request_json.includes(app.memory.record_ref));
    if (app.derived) assert.ok(!context.records.some(record => record.record_ref === app.derived?.record_ref));
    assert.equal(basis.evidence_ref, app.evidence?.record_ref ?? null, "the new basis must use the latest readable evidence");
    if (app.derived) assert.ok(!next.request_json.includes(app.derived.record_ref));
    assert.equal(next.commit().outcome.kind, "accepted");
    assert.equal(next.complete(), "completed");
    assert.deepEqual({ records: saved_records(), links: saved_links() }, original);
    assert.ok(app.db.prepare("SELECT 1 FROM model_calls WHERE request_json=?").get(batch.request_json));
  });

  test(`Session Watch batch${origin} refuses remaining cancellation and receipts after Telegram access is revoked`, t => {
    const app = prepare_watch_cancellations_for_tests(t, prior, "revoke");
    const batch = app.batch(app.owner, [app.cancel(0, "first-cancel"), app.cancel(1, "second-cancel")]);
    if (app.memory) assert.ok(batch.request_json.includes(app.memory.record_ref));
    if (app.derived) assert.ok(batch.request_json.includes(app.derived.record_ref));
    if (prior === "search_context") assert.match(batch.request_json, /find-watch-memory/u);
    batch.register(0);
    assert.equal(batch.commit(0).outcome.kind, "accepted");
    batch.register(1);
    const owner = app.reclaim(app.owner);
    const revoked = app.access(owner, ["43"]);
    assert.equal(revoked.allowed, false);
    assert.deepEqual(revoked.receipts, []);
    assert.equal(app.access(owner).allowed, false);
    assert.throws(() => batch.commit(1, owner), /revoked/i);
    const count_calls = () => app.db.prepare("SELECT count(*) AS count FROM model_calls").get()?.count;
    const before = count_calls();
    assert.ok(["idle", "blocked"].includes(app.prepare(owner).kind));
    assert.equal(count_calls(), before);
    assert.deepEqual(app.states(), [{ status: "cancelled", revision: 3 }, { status: "active", revision: 2 }]);
  });
}

for (const mode of ["overflow", "legacy"] as const) {
  test(`Session refuses a historical Watch receipt carried only by tool results (${mode}) after external cancellation`, t => {
    const app = setup_sampling_for_tests(t);
    const input_ref = app.send_http_for_tests("Register observations for review");
    const owner = app.claim();
    const { scope: _scope, system_version_ref: _version, ...draft } = app.draft;
    const registrations = Array.from({ length: mode === "overflow" ? 33 : 13 }, (_, index) => ({ type: "tool_use",
      id: `register-${index}`, name: "register_watch", input: { kind: "create", draft: { ...draft, purpose: `Observation ${index}` } } }));
    const receipts = [registrations.slice(0, 32), registrations.slice(32)].filter(calls => calls.length).flatMap(calls => {
      const registration = app.batch(owner, calls);
      const saved = calls.map((_, index) => {
        registration.register(index);
        const { outcome } = registration.commit(index);
        assert.equal(outcome.kind, "accepted");
        return watch_registration_receipt.parse(outcome.value);
      });
      assert.equal(registration.complete(), "completed");
      return saved;
    });
    const confirmation = app.reply(owner, text("The observations were requested."));
    const request = JSON.parse(confirmation.request_json);
    const snapshot = JSON.parse(request.messages[0].content);
    assert.deepEqual(snapshot.context.watch_registrations, receipts.toReversed().slice(0, 32));
    if (mode === "legacy") {
      // Before the bounded projection, the model saw the same ToolCall results without this field.
      delete snapshot.context.watch_registrations;
      request.messages[0].content = JSON.stringify(snapshot);
    }
    const [first, second] = receipts;
    assert.ok(first && second);
    assert.doesNotMatch(request.messages[0].content, new RegExp(first.watch_ref, "u"));
    const block = request.messages[2].content[0];
    assert.equal(block.tool_use_id, "register-0");
    assert.deepEqual(JSON.parse(block.content), first);
    const current = () => is_model_session_context_current(app.db, app.session_ref, input_ref, JSON.stringify(request));
    assert.equal(current(), true);
    assert.equal(confirmation.commit().outcome.kind, "accepted");
    assert.equal(confirmation.complete(), "completed");
    if (mode === "overflow") {
      app.assert_http_delivery_for_tests(input_ref);
      app.send_http_for_tests("Cancel the second observation");
      const batch = app.batch(owner, [{ type: "tool_use", id: "cancel-second", name: "cancel_watch", input: {
        kind: "observation", watch_ref: second.watch_ref, expected_revision: second.revision, reason: "User request" } }]);
      assert.match(batch.request_json, /The observations were requested/u);
      batch.register(0);
      assert.equal(app.post({ kind: "cancel_watch", args: { kind: "observation", watch_ref: first.watch_ref,
        expected_revision: first.revision, reason: "External cancellation" } }).state, "cancelled");
      assert.deepEqual(batch.commit(0).outcome, { kind: "rejected", reason: "item_not_applicable" });
      assert.equal(batch.complete(), "completed");
      assert.doesNotMatch(app.reply(owner, text("One observation remains.")).request_json, /The observations were requested/u);
    } else {
      assert.equal(app.post({ kind: "cancel_watch", args: { kind: "observation", watch_ref: first.watch_ref,
        expected_revision: first.revision, reason: "External cancellation" } }).state, "cancelled");
      assert.equal(current(), false);
    }
  });
}

test("Session evidence basis excludes same-batch evidence and rejects a draft after a new evidence command", t => {
  const app = setup_sampling_for_tests(t);
  const input_ref = app.send("Review the current observation");
  const owner = app.claim();
  const unknown = { kind: "unknown", reason: "not supplied" };
  const content = { claim: "The closing price was reported higher", sources: [{ kind: "current_input" }],
    event_time: unknown, published_time: unknown, acquired_time: unknown,
    market: { kind: "not_applicable", reason: "no quote" },
    verification: { kind: "unverified", limitations: "single report" }, assessments: [], dependents: [] };
  const batch = app.batch(owner, [
    { type: "tool_use", id: "save-evidence", name: "record_evidence", input: { kind: "evidence", content } },
    list,
  ]);
  assert.equal(read_watch_request_for_tests(batch.request_json).basis.evidence_ref, null);
  batch.register(0);
  const saved = batch.commit(0).outcome;
  assert.equal(saved.kind, "accepted");
  batch.register(1);
  assert.equal(batch.commit(1).outcome.kind, "accepted");
  assert.equal(batch.complete(), "completed");

  const draft = app.reply(owner, text("The first observation was reviewed."));
  assert.equal(read_watch_request_for_tests(draft.request_json).basis.evidence_ref, context_source.parse(saved.value).record_ref);
  const fresh = app.post({ kind: "record_evidence", args: { kind: "evidence", content: { ...content, claim: "A later report arrived" } } }, Date.now(), true);
  assert.equal(fresh.state, "recorded");
  assert.deepEqual(draft.commit().outcome, { kind: "rejected", reason: "item_not_applicable" });
  assert.equal(draft.complete(), "completed");

  const next = app.reply(owner, text("The later report is still unverified."));
  assert.equal(read_watch_request_for_tests(next.request_json).basis.evidence_ref, context_source.parse(fresh).record_ref);
  assert.equal(next.commit().outcome.kind, "accepted");
  assert.equal(next.complete(), "completed");
  assert.equal(app.result(input_ref)?.text, "The later report is still unverified.");
});

for (const change of ["external list change", "Telegram revocation"]) {
  test(`Session Watch reply based on a Memory is withheld after ${change}`, t => {
    const app = prepare_watch_cancellations_for_tests(t, "memory", "telegram_reply");
    const reply = app.reply(app.owner, text(prior_watch_reply));
    assert.ok(reply.request_json.includes(prior_watch_memory));
    assert.equal(reply.commit().outcome.kind, "accepted");
    assert.equal(reply.complete(), "completed");
    assert.equal(app.result(app.input_ref)?.text, prior_watch_reply);
    if (change === "external list change") {
      app.register("Externally added observation", start - 500);
      assert.notEqual(app.result(app.input_ref)?.text, prior_watch_reply);
      assert.equal(app.can_send_for_tests(app.input_ref), false);
      app.send("Review current Watches");
      assert.doesNotMatch(app.reply(app.owner, text("Review the current list")).request_json,
        /Both observations are active|Both Watch observations were found active/u);
    } else {
      assert.equal(app.can_send_for_tests(app.input_ref, ["43"]), false);
    }
  });
}

test("Telegram Watch writes require a delivered card and the original sender's confirmation", t => {
  const app = setup_sampling_for_tests(t);
  const input = app.send("取消上穿 100 的观察");
  const claim = app.claim();
  const read = app.reply(claim, list);
  const expected_revision = read_revision_for_tests(read.commit(), app.watch_ref);
  assert.equal(read.complete(), "completed");
  const cancellation = { watch_ref: app.watch_ref, expected_revision, reason: "用户要求取消" };
  const { scope: _scope, system_version_ref: _version, ...draft } = app.draft;
  const direct = app.batch(claim, [
    { type: "tool_use", id: "cancel", name: "cancel_watch", input: { kind: "observation", ...cancellation } },
    { type: "tool_use", id: "register", name: "register_watch", input: { kind: "create", draft } },
  ]);
  for (const index of [0, 1]) {
    direct.register(index);
    assert.deepEqual(direct.commit(index).outcome, { kind: "rejected", reason: "invalid_reference" });
  }
  assert.equal(direct.complete(), "completed");
  const card = app.reply(claim, { type: "tool_use", id: "confirm-cancel", name: "present_session_proposal",
    input: { draft: { kind: "cancel_watch", ...cancellation } } });
  const { outcome } = card.commit();
  assert.equal(outcome.kind, "accepted");
  const { view_ref } = z.object({ state: z.literal("presented"), view_ref: z.uuid() }).parse(outcome.value);
  assert.equal(card.complete(), "completed");
  const click = (actor: string, message_id: number) => {
    const receipt = run_transaction(app.db, "write", 1, undefined, () => operations.record_session_command.run(app.db, {
      request_id: randomUUID(), now: Date.now(), origin: { channel: "telegram", source, user_id: actor, target,
        raw: `session:approve:${view_ref}` },
      operation: { kind: "button", session_ref: app.session_ref, decision: "approve", view_ref, message_id },
    }));
    assert.equal(receipt.kind, "receipt");
    return JSON.parse(receipt.json).result;
  };
  const states = () => app.db.prepare("SELECT id,status,revision FROM watches").all().map(row => ({ ...row }));
  assert.equal(click(user_id, 500).reason, "invalid_display");
  app.deliver(input);
  assert.equal(click("43", 500).reason, "invalid_display");
  assert.equal(click(user_id, 501).reason, "invalid_display");
  assert.deepEqual(states(), [{ id: app.watch_ref, status: "active", revision: expected_revision }]);
  assert.equal(click(user_id, 500).state, "cancelled");
  assert.equal(click(user_id, 500).reason, "stale_view");
  assert.deepEqual(states(), [{ id: app.watch_ref, status: "cancelled", revision: expected_revision + 1 }]);
});

test("Session Watch batch keeps exact retries idempotent and refuses an old revision for the same Watch", t => {
  const app = prepare_watch_cancellations_for_tests(t);
  const batch = app.batch(app.owner, [app.cancel(0, "original-cancel"), app.cancel(0, "duplicate-cancel"),
    app.cancel(0, "old-revision", "A different cancellation request"), app.cancel(1, "second-cancel")]);
  batch.register(0);
  const first = batch.commit(0);
  assert.equal(first.outcome.kind, "accepted");
  batch.register(1);
  assert.deepEqual(batch.commit(1).outcome, { kind: "duplicate", canonical_tool_call_ref: first.tool_call_ref, result: first.outcome });
  batch.register(2);
  assert.deepEqual(batch.commit(2).outcome, { kind: "rejected", reason: "invalid_reference" });
  batch.register(3);
  assert.equal(batch.commit(3).outcome.kind, "accepted");
  assert.equal(batch.complete(), "completed");
  const finish = app.reply(app.owner, text("Both observations were cancelled."));
  assert.equal(finish.commit().outcome.kind, "accepted");
  assert.equal(finish.complete(), "completed");
  assert.deepEqual(app.states(), [{ status: "cancelled", revision: 3 }, { status: "cancelled", revision: 3 }]);

  app.send("Cancel the observation", "43");
  const other = app.batch(app.owner, [app.cancel(0, "other-actor")]);
  assert.doesNotMatch(other.request_json, /original-cancel|duplicate-cancel|watch-list|Both observations were cancelled/u);
  other.register(0);
  assert.deepEqual(other.commit(0).outcome, { kind: "rejected", reason: "invalid_reference" });
});

test("A fresh same-price poll keeps the previous Watch list, cached tool result and unrelated reply readable and sendable", t => {
  const app = setup_sampling_for_tests(t);
  app.sample(0, 11_000, "99");
  const first = app.send("List my Watches");
  const claim = app.claim();
  const read = app.reply(claim, list);
  const revision = read_revision_for_tests(read.commit(), app.watch_ref);
  assert.equal(revision, 3);
  assert.equal(read.complete(), "completed");
  const original = app.reply(claim, text("BTC Watch is active."));
  assert.equal(original.commit().outcome.kind, "accepted");
  assert.equal(original.complete(), "completed");
  assert.equal(app.result(first)?.text, "BTC Watch is active.");
  app.deliver(first);

  const arithmetic = app.send("What is 2+2?");
  const answer = app.reply(claim, text("2+2=4"));
  assert.match(answer.request_json, /BTC Watch is active\./u);
  assert.equal(answer.commit().outcome.kind, "accepted");
  assert.equal(answer.complete(), "completed");
  assert.equal(app.result(arithmetic)?.text, "2+2=4");

  app.send("List my Watches again");
  const cached = app.reply(claim, list);
  const prior_receipt = cached.commit();
  assert.equal(read_revision_for_tests(prior_receipt, app.watch_ref), revision);
  app.sample(1, 11_000, "99");
  assert.deepEqual(app.checks().map(row => row.disposition), ["baseline", "no_crossing"]);
  assert.deepEqual(app.emissions(), []);
  const replayed = cached.commit();
  const access_receipt = app.access(claim).receipts[0];
  assert.deepEqual({ watch: app.watch_text().includes(`v${revision} active`), original: app.result(first)?.text,
    replay: replayed.outcome.kind, cache: access_receipt?.outcome.kind,
    arithmetic: app.result(arithmetic)?.text, may_send: app.can_send_for_tests(arithmetic) },
  { watch: true, original: "BTC Watch is active.", replay: "accepted", cache: "accepted", arithmetic: "2+2=4", may_send: true });
  assert.deepEqual(replayed, prior_receipt);
  assert.deepEqual(access_receipt, prior_receipt);
  assert.equal(cached.complete(), "completed");
  const finish = app.reply(claim, text("The Watch is still active."));
  assert.equal(finish.commit().outcome.kind, "accepted");
  assert.equal(finish.complete(), "completed");

  const change = app.post({ kind: "cancel_watch", args: { kind: "observation", watch_ref: app.watch_ref, expected_revision: revision,
    reason: "End the Watch" } });
  assert.equal(change.state, "cancelled");
  assert.doesNotMatch(String(app.result(first)?.text), /BTC Watch is active/u);
  const fresh = app.send("What is 3+3?");
  const next = app.reply(claim, text("3+3=6"));
  assert.doesNotMatch(next.request_json, /BTC Watch is active|The Watch is still active|2\+2=4/u);
  assert.equal(next.commit().outcome.kind, "accepted");
  assert.equal(next.complete(), "completed");
  assert.equal(app.result(fresh)?.text, "3+3=6");
});

for (const kind of ["cancel_watch", "replace_watch"] as const) {
  test(`${kind} accepts the listed Watch version after sampling and rejects an old version`, t => {
    const app = setup_sampling_for_tests(t);
    app.sample(0, 11_000, "99");
    const input_ref = app.send("List current Watch revisions");
    const claim = app.claim();
    const read = app.reply(claim, list);
    const revision = read_revision_for_tests(read.commit(), app.watch_ref);
    const duplicate = app.prepare_sample(1, 12_000, "99");
    app.sample(1, 11_000, "99");
    duplicate();
    assert.deepEqual(app.checks().map(row => row.disposition), ["baseline", "no_crossing"]);
    const command = (expected_revision: number) => ({ kind, args: { kind: "observation", watch_ref: app.watch_ref, expected_revision,
      reason: "User requested a change", ...(kind === "replace_watch" && { draft: app.draft }) } });
    assert.equal(app.post(command(revision - 1)).state, "refused");
    const result = app.post(command(revision));
    assert.equal(result.state, kind === "cancel_watch" ? "cancelled" : "registered");
    assert.equal(kind === "cancel_watch" ? result.revision : result.previous_revision, revision + 1);
    assert.equal(app.post(command(revision)).state, "refused");
    assert.equal(read.commit().outcome.kind, "rejected");
    assert.equal(app.access(claim).receipts[0]?.outcome.kind, "rejected");
    assert.equal(app.result(input_ref)?.state, "pending");
    assert.throws(() => app.db.prepare("UPDATE watches SET revision=revision+2 WHERE id=?").run(app.watch_ref), /watches update requires revision \+1/);
  });
}

for (const { cooldown, first, second, elapsed, expected } of [
  { cooldown: 120_000, first: 58_000, second: 11_000, elapsed: 73_000, expected: "cooldown" },
  { cooldown: 150_000, first: 11_000, second: 58_000, elapsed: 167_000, expected: "triggered" },
  { cooldown: 150_000, first: 11_000, second: 41_000, elapsed: 150_000, expected: "triggered" },
]) {
  test(`${cooldown / 1000}s cooldown after ${elapsed / 1000}s of source time is ${expected}`, t => {
    const app = setup_sampling_for_tests(t, cooldown);
    app.sample(0, 11_000, "99");
    app.sample(1, first, "100");
    app.sample(2, 11_000, "99");
    app.sample(3, second, "100");
    const checks = app.checks();
    const first_bid = checks[1]?.sample;
    const second_bid = checks[3]?.sample;
    assert.ok(first_bid?.status === "current" && second_bid?.status === "current");
    assert.equal(second_bid.source_time_ms - first_bid.source_time_ms, elapsed);
    assert.deepEqual({ disposition: checks[3]?.disposition, until: checks[3]?.cooldown_until_ms, emissions: app.emissions() },
      { disposition: expected, until: first_bid.source_time_ms + cooldown,
        emissions: [1, ...(expected === "triggered" ? [3] : [])].map(index => `${app.session_ref}:${start + index * minute}`) });
  });
}

test("A pre-sampling Watch inherits the cooldown from its last trigger receipt", t => {
  const app = setup_sampling_for_tests(t);
  app.sample(0, 11_000, "99");
  app.sample(1, 58_000, "100");
  app.sample(2, 11_000, "99");
  // Recreate the legacy registration and leave its real trigger receipt in place.
  app.db.prepare(`UPDATE watches SET revision=revision+1,registration_json=json_set(registration_json,
    '$.market_checked_slot_ms',s.checked_slot_ms,'$.market_bid_baseline',json(s.baseline_json))
    FROM market_watch_state s WHERE watches.id=s.watch_id AND watches.id=?`).run(app.watch_ref);
  const schema = z.array(z.object({ sql: z.string() })).parse(app.db.prepare(`SELECT sql FROM sqlite_schema
    WHERE tbl_name='market_watch_state' AND sql IS NOT NULL ORDER BY type`).all());
  app.db.exec("DROP TABLE market_watch_state");
  app.db.exec(schema.map(({ sql }) => sql).join(";\n"));

  app.sample(3, 11_000, "100");
  assert.deepEqual(app.checks().map(row => row.disposition), ["baseline", "triggered", "no_crossing", "cooldown"]);
  assert.equal(app.checks().at(-1)?.cooldown_until_ms, start + minute + 58_000 + 120_000);
  assert.deepEqual(app.emissions(), [`${app.session_ref}:${start + minute}`]);
  assert.equal(app.db.prepare("SELECT last_trigger_source_time_ms FROM market_watch_state WHERE watch_id=?")
    .get(app.watch_ref)?.last_trigger_source_time_ms, start + minute + 58_000);
});

test("A missing book rebuilds the crossing baseline and retains the last emitted source-time cooldown", t => {
  const app = setup_sampling_for_tests(t, 230_000);
  app.sample(0, 11_000, "99");
  app.sample(1, 58_000, "100");
  app.sample(2, 11_000, null);
  app.sample(3, 11_000, "99");
  app.sample(4, 11_000, "100");
  const last_trigger = app.db.prepare("SELECT json_extract(registration_json,'$.market_last_trigger_at_ms') slot FROM watches WHERE id=?");
  assert.equal(last_trigger.get(app.watch_ref)?.slot, start + minute);
  app.sample(5, 11_000, "99");
  app.sample(6, 11_000, "100");
  assert.equal(last_trigger.get(app.watch_ref)?.slot, start + 6 * minute);
  assert.deepEqual(app.checks().map(row => row.disposition), ["baseline", "triggered", "unknown", "baseline", "cooldown", "no_crossing", "triggered"]);
  assert.deepEqual(app.emissions(), [1, 6].map(index => `${app.session_ref}:${start + index * minute}`));
});

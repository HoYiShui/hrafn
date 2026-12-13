import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { z } from "zod";
import { api_principal } from "../../src/adapters/http/protocol.js";
import type { SimulatorAccount } from "../../src/adapters/exchanges/simulator/protocol.js";
import { Finance } from "../../src/adapters/exchanges/wire.js";
import { build_recap_result, recap_operations } from "../../src/context/recap.js";
import { parse_session_reply, session_request } from "../../src/contracts/conversation.js";
import { run_transaction } from "../../src/store/db-connection.js";
import { database_operations } from "../../src/store/db-operations.js";
import { session_operations } from "../../src/tool_runtime/session.js";
import { episode_operations } from "../../src/trading/episodes.js";
import { execution_operations } from "../../src/trading/execution.js";
import { reconciliation_operations } from "../../src/trading/reconciliation.js";

const private_basis = "private-manual-attribution-note";
const episode = z.object({ id: z.uuid(), status: z.string(), started_at: z.int(), finished_at: z.int().nullable(),
  attribution_record_id: z.uuid(), closure_record_id: z.uuid().nullable() });
const created = z.object({ kind: z.literal("accepted"), value: z.object({ attribution_record_ref: z.uuid(), revision: z.int(),
  target: z.object({ kind: z.literal("episode"), disposition: z.literal("created"), episode_ref: z.uuid() }) }) });

function setup_for_tests(t: TestContext, initial = "0") {
  t.mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(readFileSync(new URL("../../src/store/schema.sql", import.meta.url), "utf8"));
  const ops = { ...database_operations, ...session_operations, ...execution_operations, ...reconciliation_operations,
    ...episode_operations, ...recap_operations };
  function execute<R>(operation: { mode: "read" | "write"; run(db: DatabaseSync, args: unknown): R }, args?: unknown) {
    return run_transaction(db, operation.mode, 1, undefined, () => operation.run(db, args));
  }
  function tick() {
    t.mock.timers.tick(1);
    return Date.now();
  }
  function record(operation: object, request_id = randomUUID()) {
    const result = execute(ops.record_session_command, { origin: { channel: "http" }, operation,
      request_id, now: tick(), simulate: true });
    assert.equal(result.kind, "receipt");
    return z.looseObject({ state: z.string(), session_ref: z.uuid() }).parse(JSON.parse(result.json).result);
  }
  const { session_ref } = record({ kind: "create", args: { name: "Manual episode" } });
  const scope_ref = z.uuid().parse(db.prepare("SELECT id FROM conversation_scopes WHERE session_id=?").get(session_ref)?.id);
  const send = (command: unknown) => record({ kind: "command", session_ref, command });
  function approve(command: object) {
    const view = send(command);
    assert.equal(view.state, "presented", JSON.stringify(view));
    return send(view.approve);
  }
  const version = z.uuid().parse(approve({ kind: "system_version", content: { trading_logic: "synthetic",
    entry_exit_conditions: "synthetic", position_management: "synthetic" } }).version_ref);
  const account_ref = initial === "0" ? "demo-empty" : "demo-open";
  const account_id = `sim-${account_ref}`;
  const binding_ref = z.uuid().parse(approve({ kind: "account_bind", account_ref }).binding_ref);
  const binding = { session_ref, binding_ref, account_ref, generation: 1 };
  const impacts: NonNullable<SimulatorAccount["execution"]["order_impacts"]> = [];
  let position = initial;
  function account(): SimulatorAccount {
    const positions: SimulatorAccount["positions"] = position === "0" ? [] : [{ market: "BTC", side: "long", quantity: position }];
    return { account_id, observed_at_ms: tick(), positions, open_orders: [],
      margin: { kind: "known", value: { asset: "USDC", available: "50000" } },
      execution: { frozen: false, combination: "independent", reducible: positions, order_impacts: impacts,
        accounted_attempt_refs: impacts.map(i => i.client_order_id.slice("synthetic-".length)) } };
  }
  function refresh(quantity: string) {
    position = quantity;
    assert.equal(execute(ops.record_simulated_account, { binding, account: account() }), true);
  }
  refresh(initial);
  function submit(position_effect: "increase" | "reduce", quantity: string) {
    const trade = { market: "BTC", side: position_effect === "increase" ? "buy" : "sell", position_effect } as const;
    const approved = approve({ kind: "order", items: [{ action: "place", ...trade, account_ref, binding_ref: binding.binding_ref,
      system_version_ref: version, quantity: { kind: "absolute", unit: "base", quantity },
      method: { kind: "market" }, protections: [], account_impact: "synthetic" }] });
    const [item_ref] = z.tuple([z.uuid()]).parse(approved.item_refs);
    const prepared = execute(ops.prepare_submission, { item_ref, owner: randomUUID(), binding, account: account(), fault: "normal" });
    assert.equal(prepared?.kind, "prepared");
    const { attempt_ref } = prepared.claim;
    const dispatch = execute(ops.start_submission, prepared.claim);
    assert.equal(dispatch?.kind, "dispatch");
    const { client_order_id } = dispatch.request;
    const accepted_at_ms = tick();
    const impact = { trade, client_order_id, accepted_at_ms, cumulative_filled: "0", remaining_quantity: quantity, collateral: "0" };
    const order_id = impacts.push(impact);
    execute(ops.record_submission_result, { attempt_ref, result: { kind: "accepted", order_id, duplicate: false } });
    const fills: { fill_id: string; quantity: string; price: string; executed_at_ms: number }[] = [];
    return (amount = quantity) => {
      if (fills.length) t.mock.timers.tick(1_000);
      const executed_at_ms = tick();
      const fill_id = `fill-${order_id}-${fills.length + 1}`;
      fills.push({ fill_id, quantity: amount, price: "100.000000000000000001", executed_at_ms });
      impact.cumulative_filled = new Finance(impact.cumulative_filled).plus(amount).toFixed();
      impact.remaining_quantity = new Finance(quantity).minus(impact.cumulative_filled).toFixed();
      const owner = "reconciler", now = tick();
      const claim = execute(ops.claim_reconciliation, { owner, now });
      assert.equal(claim?.attempt_ref, attempt_ref);
      execute(ops.apply_reconciliation, { attempt_ref, generation: claim.generation, owner, now, history: {
        kind: "found", observed_at_ms: now, visible_at_ms: now, fills,
        order: { account_id, order_id, client_order_id, quantity, accepted_at_ms, cumulative_filled: impact.cumulative_filled,
          remaining_quantity: impact.remaining_quantity, status: impact.remaining_quantity === "0" ? "filled" : "partially_filled",
          protection: "not_requested" },
      } });
      return z.object({ order_ref: z.uuid(), order_revision: z.int(), fill_ref: z.uuid(), fill_revision: z.int(),
        executed_at_ms: z.int(), observation_id: z.uuid() }).parse(db.prepare(`SELECT o.id order_ref,o.revision order_revision,
        f.id fill_ref,f.revision fill_revision,f.executed_at executed_at_ms,f.observation_id FROM orders o JOIN fills f ON f.order_id=o.id
        WHERE o.attempt_id=? AND f.exchange_fill_id=?`).get(attempt_ref, fill_id));
    };
  }
  function fill(position_effect: "increase" | "reduce", quantity = "0.02") {
    return submit(position_effect, quantity)();
  }
  function attribute(args: object, finish_rejected = false) {
    const event = execute(ops.record_inbound_event, { received_at: tick(), authorization: { scope_ref, source: "http", principal: api_principal },
      event: { kind: "user_message", source_event_id: randomUUID(), payload_json: JSON.stringify({ text: `/attribute ${JSON.stringify(args)}` }) } });
    assert.equal(event.kind, "accepted");
    const { event_ref } = event;
    const claim = execute(ops.claim_scope_work, { scope_ref, lease_owner: randomUUID(), lease_ms: 60_000 });
    assert.ok(claim);
    const core = { core_instance: randomUUID(), api_enabled: true, telegram: null };
    const work = { scope: claim.scope, run_ref: claim.run_ref, claim_generation: claim.claim_generation };
    function invoke(tool: object) {
      const access = execute(ops.get_session_access, { ...core, work });
      const model = "synthetic-episode";
      const step = execute(ops.prepare_run_step, { claim, model: { provider: "anthropic", model, access } });
      assert.equal(step.kind, "model");
      const response_json = JSON.stringify({ model, role: "assistant", type: "message", id: randomUUID(),
        usage: { input_tokens: 10, output_tokens: 10 }, stop_reason: "tool_use", content: [tool] });
      const batch = execute(ops.record_model_reply, { claim, model_call_ref: step.model_call_ref,
        reply: { response_json, tools: parse_session_reply(response_json).tools } });
      const res = batch?.tools[0];
      assert.ok(res);
      const request = { ...core, request: session_request.parse({ kind: "session_tool", tool_name: res.tool_name,
        args: JSON.parse(res.args_json), host: { ...work, input_ref: event_ref,
          core_instance: core.core_instance, tool_call_ref: res.tool_call_ref, model_call_ref: step.model_call_ref } }) };
      execute(ops.register_session_tool, request);
      const response = execute(ops.commit_session_tool, request);
      assert.deepEqual(execute(ops.commit_session_tool, request), response);
      assert.equal(execute(ops.record_step_completion, { claim, model_call_ref: step.model_call_ref }), "completed");
      return response;
    }
    const response = invoke({ type: "tool_use", id: "attribute", name: "record_fact_attribution", input: args });
    if (response.outcome.kind === "accepted" || finish_rejected) {
      const done = invoke({ type: "tool_use", id: "done", name: "record_input_processing", input: { kind: "done", basis: "Reviewed",
        outcome: { kind: "reply", reply: { content: "Reviewed" } } } });
      assert.equal(done.outcome.kind, "accepted");
      assert.equal(execute(ops.finalize_run_if_idle, claim), "succeeded");
    }
    return response.outcome;
  }
  function command(row: ReturnType<typeof fill>, kind: "order" | "fill", previous: object = { kind: "first_episode" }) {
    const fact = { kind: "fill", fill_ref: row.fill_ref };
    return { fact: kind === "fill" ? fact : { kind, order_ref: row.order_ref }, basis: private_basis,
      expected_revision: kind === "fill" ? row.fill_revision : row.order_revision, target: { kind: "new_episode",
        system_version_ref: version, start: { fact, started_at_ms: row.executed_at_ms }, previous } };
  }
  function drain() {
    for (let i = 0; i < 20 && execute(ops.has_episode_work, Date.now()); i++) execute(ops.advance_episodes);
    assert.equal(execute(ops.has_episode_work, Date.now()), false);
  }
  const episodes = () => db.prepare("SELECT * FROM trading_episodes ORDER BY started_at").all().map(row => episode.parse(row));
  const read_recap = (episode_ref: string, request_id?: ReturnType<typeof randomUUID>) => record({ kind: "command", session_ref,
    command: { kind: "read_recap", episode_ref } }, request_id);
  function recap(episode_ref: string) {
    const owner = randomUUID();
    const claim = execute(ops.claim_recap_work, owner);
    assert.ok(claim);
    const request = build_recap_result(claim);
    const receipt = execute(ops.submit_background_result, { owner, request });
    assert.ok(receipt);
    assert.deepEqual(execute(ops.submit_background_result, { owner, request }), receipt);
    const result = read_recap(episode_ref);
    assert.equal(result.state, "recap_available");
    assert.equal(result.record_ref, receipt.record_ref);
    assert.equal(result.text, request.payload.content);
    const history = execute(ops.get_session_history, session_ref);
    const delivery = db.prepare("SELECT content_json FROM outbox_messages WHERE id=?").get(receipt.message_ref);
    const job = db.prepare("SELECT payload_json FROM jobs WHERE id=?").get(claim.work_ref);
    assert.ok(history && delivery && job);
    assert.doesNotMatch(JSON.stringify([claim, request, result, history, delivery, job]), new RegExp(private_basis));
    assert.equal(db.prepare(`SELECT count(*) n FROM context_records r JOIN json_each(?,'$.authorized.sources') s
      ON s.value->>'record_ref'=r.id AND s.value->>'revision'=r.revision WHERE r.kind='attribution' AND r.account_id IS NULL
      AND r.session_id=? AND r.scope_json->>'episode_ref'=? AND r.source IN ('episode:closure','episode:participation')`)
      .get(z.string().parse(job.payload_json), session_ref, episode_ref)?.n, claim.authorized.sources.length);
    return z.string().parse(result.text);
  }
  function rebind() {
    assert.equal(approve({ kind: "account_unbind", binding_ref: binding.binding_ref }).state, "closing");
    execute(ops.release_binding, { binding, exited: 1, instance: randomUUID(), now: Date.now() });
    const next = approve({ kind: "account_bind", account_ref });
    binding.binding_ref = z.uuid().parse(next.binding_ref);
    binding.generation = z.literal(2).parse(next.generation);
  }
  return { db, submit, fill, refresh, attribute, command, drain, episodes, recap, read_recap, rebind, binding, execute, ops };
}

type Fixture = ReturnType<typeof setup_for_tests>;
type Fill = ReturnType<Fixture["fill"]>;

function finish_round_for_tests(f: Fixture, opening: Fill) {
  f.refresh("0.02");
  const exit = f.fill("reduce");
  f.refresh("0");
  f.drain();
  const ended = f.episodes().at(-1);
  assert.ok(ended?.closure_record_id);
  assert.equal(ended.started_at, opening.executed_at_ms);
  assert.equal(ended.finished_at, exit.executed_at_ms);
  return { ended, exit, previous: { kind: "ended_episode", episode_ref: ended.id,
    closure: { record_ref: ended.closure_record_id, revision: 1 } } };
}

function correct_exit_for_tests(f: Fixture, exit: Fill, target: { kind: "unresolved" } | { kind: "episode"; episode_ref: string }) {
  const current = f.db.prepare("SELECT revision FROM fills WHERE id=?").get(exit.fill_ref);
  assert.equal(f.attribute({ fact: { kind: "fill", fill_ref: exit.fill_ref }, expected_revision: current?.revision,
    basis: private_basis, target }).kind, "accepted");
}

test("a new round cannot move the original order when only its remainder belongs to that round", t => {
  const f = setup_for_tests(t);
  const fill_original = f.submit("increase", "0.04");
  const first = finish_round_for_tests(f, fill_original("0.02"));
  const old_recap = f.recap(first.ended.id);
  const remainder = fill_original("0.02");
  f.refresh("0.02");
  const state = () => [f.episodes(), f.db.prepare("SELECT * FROM orders WHERE id=?").get(remainder.order_ref),
    f.db.prepare("SELECT * FROM fills WHERE id=?").get(remainder.fill_ref),
    f.db.prepare("SELECT count(*) n FROM context_records WHERE kind='attribution'").get(),
    f.db.prepare("SELECT count(*) n FROM context_links").get()];
  const before = state();
  assert.equal(f.attribute(f.command(remainder, "order", first.previous), true).kind, "rejected");
  assert.deepEqual(state(), before);
  assert.equal(f.read_recap(first.ended.id).text, old_recap);
  const { episode_ref } = created.parse(f.attribute(f.command(remainder, "fill", first.previous))).value.target;
  assert.equal(finish_round_for_tests(f, remainder).ended.id, episode_ref);
  assert.match(f.recap(episode_ref), /BTC 买入增仓 0\.02/);
});

for (const start of ["remainder", "separate order"] as const) {
  test(`the previous round must still be closed before finishing a manual ${start}`, t => {
    const f = setup_for_tests(t);
    const fill_original = f.submit("increase", "0.04");
    const first = finish_round_for_tests(f, fill_original("0.02"));
    f.recap(first.ended.id);
    const opening = start === "remainder" ? fill_original("0.02") : f.fill("increase");
    f.refresh("0.02");
    const { episode_ref } = created.parse(f.attribute(f.command(opening, "fill", first.previous))).value.target;
    f.drain();
    correct_exit_for_tests(f, first.exit, { kind: "unresolved" });
    const exit = f.fill("reduce");
    f.refresh("0");
    f.drain();
    const current = f.episodes().at(-1);
    assert.equal(current?.status, "ongoing");
    assert.equal(current.started_at, opening.executed_at_ms);
    assert.equal(f.db.prepare("SELECT id FROM jobs WHERE dedupe_key=?").get(`recap:${episode_ref}`), undefined);
    correct_exit_for_tests(f, first.exit, { kind: "episode", episode_ref: first.ended.id });
    f.drain();
    assert.equal(f.episodes().at(-1)?.finished_at, exit.executed_at_ms);
    assert.match(f.recap(episode_ref), /BTC 卖出减仓 0\.02/);
  });
}

for (const stage of ["claimed", "published"] as const) {
  test(`five rounds recheck earlier closure evidence when recap is ${stage}`, t => {
    const f = setup_for_tests(t);
    const fill_original = f.submit("increase", "0.10");
    const first = finish_round_for_tests(f, fill_original("0.02"));
    let prior = first;
    let earlier = first;
    for (let round = 2; round <= 5; round++) {
      f.recap(prior.ended.id);
      const opening = fill_original("0.02");
      f.refresh("0.02");
      created.parse(f.attribute(f.command(opening, "fill", prior.previous)));
      prior = finish_round_for_tests(f, opening);
      if (round === 3 && stage === "published") earlier = prior;
    }
    const work = f.execute(f.ops.claim_recap_work, randomUUID());
    assert.ok(work);
    const request = build_recap_result(work);
    const publish = () => f.execute(f.ops.submit_background_result, { owner: work.owner, request });
    const receipt = stage === "published" ? publish() : null;
    const request_id = randomUUID();
    const read = () => f.read_recap(prior.ended.id, request_id);
    const read_history = () => {
      const history = f.execute(f.ops.get_session_history, f.binding.session_ref);
      const records = z.array(z.object({ record_ref: z.uuid(), content: z.unknown() })).parse(history?.context.records);
      return z.object({ content: z.string() }).parse(records.find(record => record.record_ref === receipt?.record_ref)?.content).content;
    };
    const saved = receipt && read();
    if (stage === "published") {
      assert.ok(saved);
      assert.equal(saved.text, request.payload.content);
      assert.equal(read_history(), request.payload.content);
    }
    correct_exit_for_tests(f, earlier.exit, { kind: "unresolved" });
    if (stage === "claimed") {
      assert.equal(publish(), null);
      assert.equal(f.db.prepare("SELECT status FROM jobs WHERE id=?").get(work.work_ref)?.status, "cancelled");
      assert.equal(f.db.prepare("SELECT id FROM outbox_messages WHERE dedupe_key=?").get(`recap:${prior.ended.id}`), undefined);
      correct_exit_for_tests(f, earlier.exit, { kind: "episode", episode_ref: earlier.ended.id });
      assert.equal(publish(), null);
    } else {
      const hidden = "交易轮次已结束。当前只能查看回顾摘要和可读的依据。余单和观察安排独立跟进。";
      assert.equal(f.read_recap(prior.ended.id).text, hidden);
      assert.deepEqual(read(), { ...saved, text: hidden });
      assert.equal(read_history(), hidden);
      assert.deepEqual(publish(), receipt);
      assert.match(String(f.read_recap(first.ended.id).text), /BTC 买入增仓 0\.02/);
      correct_exit_for_tests(f, earlier.exit, { kind: "episode", episode_ref: earlier.ended.id });
      assert.deepEqual(read(), saved);
      assert.equal(read_history(), request.payload.content);
    }
    assert.equal(f.episodes().filter(e => e.status === "ended").length, 5);
  });
}

for (const mode of ["legacy closure", "self-referential closure"] as const) {
  test(`manual start verifies a previous ${mode}`, t => {
    const f = setup_for_tests(t);
    const first = finish_round_for_tests(f, f.fill("increase"));
    f.recap(first.ended.id);
    const opening = f.fill("increase");
    f.refresh("0.02");
    const start = created.parse(f.attribute(f.command(opening, "fill", first.previous))).value;
    const second = finish_round_for_tests(f, opening);
    f.recap(second.ended.id);
    const closure_ref = randomUUID();
    const decision = mode === "self-referential closure" ? randomUUID() : null;
    f.db.prepare(`INSERT INTO context_records (id,kind,session_id,scope_json,source,revision,content_json,
      schema_version,observed_at,created_at) SELECT ?,kind,session_id,scope_json,source,revision,
      CASE WHEN ? IS NULL THEN json_remove(content_json,'$.manual_start_ref') ELSE json_set(content_json,'$.manual_start_ref',?) END,
      schema_version,observed_at,created_at FROM context_records WHERE id=?`)
      .run(closure_ref, decision, decision, second.previous.closure.record_ref);
    const link = f.db.prepare(`INSERT INTO context_links (id,source_record_id,relation,target_record_id,created_at)
      VALUES (?,?,'derived_from',?,?)`);
    for (const source of f.db.prepare("SELECT target_record_id FROM context_links WHERE source_record_id=? AND relation='derived_from'")
      .all(second.previous.closure.record_ref)) link.run(randomUUID(), closure_ref, z.uuid().parse(source.target_record_id), Date.now());
    f.db.prepare("UPDATE trading_episodes SET closure_record_id=? WHERE id=?").run(closure_ref, second.ended.id);
    const previous = { ...second.previous, closure: { record_ref: closure_ref, revision: 1 } };
    if (decision) {
      f.db.prepare(`INSERT INTO context_records (id,kind,session_id,account_id,scope_json,source,revision,content_json,
        schema_version,created_at) SELECT ?,kind,session_id,account_id,scope_json,source,revision,
        json_set(content_json,'$.previous',json(?)),schema_version,created_at FROM context_records WHERE id=?`)
        .run(decision, JSON.stringify(previous), start.attribution_record_ref);
      f.db.prepare("INSERT INTO context_links (id,source_record_id,relation,target_episode_id,created_at) VALUES (?,?,'supports',?,?)")
        .run(randomUUID(), decision, second.ended.id, Date.now());
      f.db.prepare("INSERT INTO context_links (id,source_record_id,relation,target_record_id,created_at) VALUES (?,?,'derived_from',?,?)")
        .run(randomUUID(), decision, closure_ref, Date.now());
    }
    const next = f.fill("increase");
    f.refresh("0.02");
    const outcome = f.attribute(f.command(next, "fill", previous));
    if (decision) {
      assert.equal(outcome.kind, "rejected");
      assert.equal(f.episodes().length, 2);
    } else {
      const { episode_ref } = created.parse(outcome).value.target;
      assert.equal(finish_round_for_tests(f, next).ended.id, episode_ref);
      const text = f.recap(episode_ref);
      correct_exit_for_tests(f, first.exit, { kind: "unresolved" });
      assert.doesNotMatch(String(f.read_recap(episode_ref).text), /BTC 买入增仓/);
      correct_exit_for_tests(f, first.exit, { kind: "episode", episode_ref: first.ended.id });
      assert.equal(f.read_recap(episode_ref).text, text);
    }
  });
}

for (const origin of ["automatic order", "reviewed order"]) test(`a manually attributed remainder closes and recaps each round (${origin})`, t => {
  const f = setup_for_tests(t);
  const fill_original = f.submit("increase", "0.04");
  const opening = fill_original("0.02");
  f.refresh("0.02");
  if (origin === "reviewed order") created.parse(f.attribute(f.command(opening, "order")));
  const first_exit = f.fill("reduce");
  f.refresh("0");
  f.drain();
  const [prior] = f.episodes();
  assert.ok(prior?.closure_record_id);
  assert.equal(prior.finished_at, first_exit.executed_at_ms);
  const identity = f.db.prepare(`SELECT id,account_id,exchange_namespace,exchange_order_id,attempt_id,
    origin_session_id,attribution_source,episode_id,attribution_record_id FROM orders WHERE id=?`);
  const original = identity.get(opening.order_ref);
  assert.equal(original?.episode_id, prior.id);

  const remainder = fill_original("0.02");
  assert.equal(remainder.order_ref, opening.order_ref);
  f.refresh("0.02");
  f.drain();
  assert.deepEqual(f.episodes(), [prior]);
  assert.equal(f.db.prepare("SELECT episode_id FROM fills WHERE id=?").get(remainder.fill_ref)?.episode_id, null);

  const manual = created.parse(f.attribute(f.command(remainder, "fill", { kind: "ended_episode", episode_ref: prior.id,
    closure: { record_ref: prior.closure_record_id, revision: 1 } }))).value;
  const id = manual.target.episode_ref;
  const second_exit = f.fill("reduce");
  f.refresh("0");
  f.drain();
  assert.deepEqual(f.episodes().map(e => [e.id, e.status, e.started_at, e.finished_at]), [
    [prior.id, "ended", opening.executed_at_ms, first_exit.executed_at_ms],
    [id, "ended", remainder.executed_at_ms, second_exit.executed_at_ms],
  ], `episode work remaining: ${f.execute(f.ops.has_episode_work, Date.now())}`);
  assert.deepEqual(f.episodes()[0], prior);
  assert.deepEqual(identity.get(remainder.order_ref), original);
  const assigned = f.db.prepare(`SELECT episode_id,order_id,attribution_record_id,revision FROM fills WHERE id=?`).get(remainder.fill_ref);
  assert.deepEqual({ ...assigned }, { episode_id: id, order_id: opening.order_ref,
    attribution_record_id: manual.attribution_record_ref, revision: manual.revision });

  const evidence = f.db.prepare(`SELECT r.scope_json->>'episode_ref' episode_ref,r.content_json->>'fill_ref' fill_ref,
    r.content_json->>'quantity' quantity FROM context_records r WHERE r.source='episode:participation' ORDER BY r.content_json->>'executed_at_ms'`);
  assert.deepEqual(evidence.all().map(r => [r.episode_ref, r.fill_ref, r.quantity]), [
    [prior.id, opening.fill_ref, "0.02"], [prior.id, first_exit.fill_ref, "0.02"],
    [id, remainder.fill_ref, "0.02"], [id, second_exit.fill_ref, "0.02"],
  ]);
  for (const episode_ref of [prior.id, id]) {
    const text = f.recap(episode_ref);
    assert.match(text, /BTC 买入增仓 0\.02[，。]/);
    assert.match(text, /BTC 卖出减仓 0\.02[，。]/);
    assert.doesNotMatch(text, /BTC (买入增仓|卖出减仓) 0\.04/);
  }
  f.drain();
  assert.equal(f.db.prepare("SELECT count(*) n FROM context_records WHERE source='episode:closure'").get()?.n, 2);
  assert.equal(f.db.prepare("SELECT count(*) n FROM jobs WHERE kind='recap' AND status='succeeded'").get()?.n, 2);
  assert.equal(f.db.prepare("SELECT count(*) n FROM context_records WHERE kind='recap'").get()?.n, 2);
  assert.equal(f.db.prepare("SELECT count(*) n FROM outbox_messages WHERE dedupe_key IN (?,?)").get(`recap:${prior.id}`, `recap:${id}`)?.n, 2);

  const boundary = f.db.prepare(`SELECT c.content_json->>'$.boundary.snapshot.record_ref' snapshot_ref,
    c.content_json->>'$.boundary.closure.record_ref' closure_ref FROM context_records c WHERE c.id=?`)
    .get(f.episodes()[1]?.closure_record_id ?? null);
  assert.equal(boundary?.closure_ref, prior.closure_record_id);
  const snapshot_ref = z.uuid().parse(boundary?.snapshot_ref);
  assert.equal(f.db.prepare(`INSERT INTO context_records (id,kind,session_id,account_id,scope_json,source,revision,content_json,
    schema_version,created_at,supersedes_id) SELECT ?,'correction',session_id,account_id,scope_json,source,revision+1,'{}',1,?,id
    FROM context_records WHERE id=?`).run(randomUUID(), Date.now(), snapshot_ref).changes, 1);
  assert.doesNotMatch(String(f.read_recap(id).text), /BTC 买入增仓/);
});

for (const kind of ["order", "fill"] as const) {
  test(`manual ${kind} starts from a reconciled fill, closes once and reopens after the previous closure`, t => {
    const f = setup_for_tests(t);
    f.fill("increase");
    f.refresh("0.02");
    f.fill("reduce");
    f.refresh("0");
    f.drain();
    const [prior] = f.episodes();
    assert.ok(prior?.closure_record_id);
    f.recap(prior.id);
    const opening = f.fill("increase");
    f.refresh("0.02");
    const previous = { kind: "ended_episode", episode_ref: prior.id, closure: { record_ref: prior.closure_record_id, revision: 1 } };
    const manual = created.parse(f.attribute(f.command(opening, kind, previous))).value;
    const id = manual.target.episode_ref;
    f.drain();
    assert.equal(f.episodes()[1]?.status, "ongoing");
    f.fill("reduce", "0.01");
    f.refresh("0.01");
    f.drain();
    assert.equal(f.episodes()[1]?.status, "ongoing");
    const closing = f.fill("reduce", "0.01");
    const approvals = f.db.prepare("SELECT * FROM proposal_decisions ORDER BY rowid").all();
    f.refresh("0");
    f.drain();
    assert.deepEqual(f.episodes().map(e => [e.id, e.status, e.finished_at]),
      [[prior.id, "ended", prior.finished_at], [id, "ended", closing.executed_at_ms]]);
    const [ended] = f.episodes().filter(e => e.id === id);
    assert.ok(ended);
    const native = f.db.prepare(`SELECT r.id FROM context_records r JOIN context_links l ON l.source_record_id=r.id
      WHERE r.id=? AND r.source='episode:participation' AND r.account_id IS NULL AND r.content_json->>'fill_ref'=?
        AND r.content_json->>'executed_at_ms'=? AND l.target_record_id=? AND l.relation='derived_from'`)
      .get(ended.attribution_record_id, opening.fill_ref, opening.executed_at_ms, opening.observation_id);
    assert.ok(native);
    const evidence = f.db.prepare(`SELECT l.target_record_id FROM context_records u JOIN context_links l ON l.source_record_id=u.id
      WHERE u.id=? AND u.account_id=? AND u.source='user' AND u.content_json->>'basis'=? AND l.relation='derived_from'`)
      .all(manual.attribution_record_ref, f.binding.account_ref, private_basis);
    assert.ok(evidence.some(row => row.target_record_id === prior.closure_record_id));
    assert.ok(evidence.some(row => row.target_record_id === opening.observation_id));
    const text = f.recap(id);
    assert.match(text, /BTC 买入增仓/);
    assert.match(text, /BTC 卖出减仓 2 笔/);
    assert.ok(!text.includes(manual.attribution_record_ref));
    assert.deepEqual(f.db.prepare("SELECT * FROM proposal_decisions ORDER BY rowid").all(), approvals);
    const table = kind === "order" ? "orders" : "fills";
    assert.equal(f.db.prepare(`SELECT revision FROM ${table} WHERE id=? AND episode_id=? AND attribution_record_id=?
      AND attribution_source='submission' AND origin_session_id=?`).get(opening[`${kind}_ref`], id,
        manual.attribution_record_ref, f.binding.session_ref)?.revision, manual.revision);
    assert.equal(f.db.prepare("SELECT observation_id FROM fills WHERE id=?").get(opening.fill_ref)?.observation_id, opening.observation_id);
    f.fill("increase");
    f.refresh("0.02");
    f.drain();
    assert.deepEqual(f.episodes().map(e => e.status), ["ended", "ended", "ongoing"]);
    assert.deepEqual(f.episodes()[0], prior);
    assert.deepEqual(f.db.prepare("SELECT status FROM jobs WHERE kind='recap'").all().map(row => row.status), ["succeeded", "succeeded"]);
    assert.equal(f.db.prepare("SELECT count(*) n FROM context_records WHERE kind='recap'").get()?.n, 2);
    assert.equal(f.db.prepare("SELECT count(*) n FROM outbox_messages WHERE dedupe_key=?").get(`recap:${id}`)?.n, 1);
  });
}

test("reaffirming a manual fill reuses its native evidence and permits a new round before recap", t => {
  const f = setup_for_tests(t);
  const entry = f.fill("increase");
  f.refresh("0.02");
  const command = f.command(entry, "fill");
  const manual = created.parse(f.attribute(command)).value;
  const id = manual.target.episode_ref;
  f.drain();
  const native = f.db.prepare(`SELECT id FROM context_records WHERE source='episode:participation'
    AND content_json->>'fill_ref'=?`).get(entry.fill_ref);
  assert.ok(native);
  const cleared = f.attribute({ ...command, expected_revision: manual.revision, target: { kind: "unresolved" } });
  assert.equal(cleared.kind, "accepted");
  f.fill("reduce");
  f.refresh("0");
  f.drain();
  assert.equal(f.episodes()[0]?.status, "ongoing");
  assert.equal(f.db.prepare("SELECT count(*) n FROM jobs WHERE kind='recap'").get()?.n, 0);
  const confirmed = f.attribute({ ...command, expected_revision: manual.revision + 1, target: { kind: "episode", episode_ref: id } });
  assert.equal(confirmed.kind, "accepted");
  f.drain();
  const [ended] = f.episodes();
  assert.ok(ended?.closure_record_id);
  assert.equal(ended.attribution_record_id, native.id);
  const previous = { kind: "ended_episode", episode_ref: id, closure: { record_ref: ended.closure_record_id, revision: 1 } };
  const next = created.parse(f.attribute(f.command(f.fill("increase"), "order", previous))).value;
  f.drain();
  assert.deepEqual(f.episodes().map(e => [e.id, e.status]), [[id, "ended"], [next.target.episode_ref, "ongoing"]]);
  assert.match(f.recap(id), /BTC 买入增仓/);
});

test("a failed recap enqueue rolls back the private-to-native link and can be retried once", t => {
  const f = setup_for_tests(t);
  const opening = f.fill("increase");
  f.refresh("0.02");
  const manual = created.parse(f.attribute(f.command(opening, "fill"))).value;
  const id = manual.target.episode_ref;
  f.fill("reduce");
  f.drain();
  const before = f.episodes();
  assert.equal(before[0]?.attribution_record_id, manual.attribution_record_ref);
  f.refresh("0");
  const links = () => f.db.prepare("SELECT count(*) n FROM context_links WHERE source_record_id=? AND target_episode_id=?")
    .get(manual.attribution_record_ref, id)?.n;
  assert.equal(f.execute(f.ops.has_episode_work, Date.now()), true);
  f.db.exec(`CREATE TEMP TRIGGER fail_job BEFORE INSERT ON jobs WHEN NEW.kind='recap'
    BEGIN SELECT RAISE(ABORT,'recap interrupted'); END`);
  assert.throws(() => f.execute(f.ops.advance_episodes), /recap interrupted/);
  assert.deepEqual(f.episodes(), before);
  assert.equal(links(), 0);
  assert.equal(f.db.prepare("SELECT count(*) n FROM context_records WHERE source='episode:closure'").get()?.n, 0);
  f.db.exec("DROP TRIGGER fail_job");
  f.drain();
  assert.equal(links(), 1);
  f.recap(id);
  f.drain();
  assert.equal(f.db.prepare("SELECT count(*) n FROM jobs WHERE kind='recap'").get()?.n, 1);
});

for (const start of ["participation_observation", "fill", "stale observation"] as const) {
  test(`manual reduction with pre-existing exposure starts from ${start} without inventing an entry`, t => {
    const f = setup_for_tests(t, "0.02");
    const exit = f.fill("reduce");
    f.drain();
    assert.deepEqual(f.episodes(), []);
    const observation = z.object({ record_ref: z.uuid(), revision: z.int(), observed_at: z.int() }).parse(f.db.prepare(`SELECT
      id record_ref,revision,observed_at FROM context_records WHERE source='synthetic' ORDER BY rowid DESC LIMIT 1`).get());
    const command = f.command(exit, "order");
    const source = { record_ref: observation.record_ref, revision: observation.revision + Number(start === "stale observation") };
    const outcome = f.attribute(start === "fill" ? command : { ...command, target: { ...command.target,
      start: { fact: { kind: "participation_observation", source }, started_at_ms: observation.observed_at } } });
    if (start === "stale observation") {
      assert.equal(outcome.kind, "rejected");
      assert.deepEqual(f.episodes(), []);
      return;
    }
    const { episode_ref } = created.parse(outcome).value.target;
    f.drain();
    assert.equal(f.episodes()[0]?.status, "ongoing");
    f.refresh("0");
    f.drain();
    const [ended] = f.episodes();
    assert.equal(ended?.status, "ended");
    assert.equal(ended.started_at, start === "fill" ? exit.executed_at_ms : observation.observed_at);
    assert.equal(ended.finished_at, exit.executed_at_ms);
    const text = f.recap(episode_ref);
    assert.match(text, /BTC 卖出减仓/);
    assert.doesNotMatch(text, /增仓/);
    assert.deepEqual(f.db.prepare(`SELECT content_json->>'fill_ref' id FROM context_records WHERE source='episode:participation'`)
      .all().map(row => row.id), [exit.fill_ref]);
  });
}

test("a partial manual reduction cannot explain a flat snapshot of pre-existing exposure", t => {
  const f = setup_for_tests(t, "0.02");
  const reduction = f.fill("reduce", "0.01");
  const manual = created.parse(f.attribute(f.command(reduction, "fill"))).value;
  f.refresh("0");
  f.drain();
  assert.deepEqual(f.episodes().map(e => [e.id, e.status]), [[manual.target.episode_ref, "ongoing"]]);
  assert.equal(f.db.prepare("SELECT count(*) n FROM jobs WHERE kind='recap'").get()?.n, 0);
});

test("manual attribution cannot move a new binding's fill to an older generation's episode", t => {
  const f = setup_for_tests(t);
  f.fill("increase");
  f.refresh("0.02");
  f.drain();
  const [first] = f.episodes();
  assert.ok(first);
  f.rebind();
  f.refresh("0");
  const fill = f.fill("increase");
  const result = f.attribute({ ...f.command(fill, "fill"), target: { kind: "episode", episode_ref: first.id } });
  assert.equal(result.kind, "rejected");
  assert.equal(f.db.prepare("SELECT revision FROM fills WHERE id=?").get(fill.fill_ref)?.revision, fill.fill_revision);
});

for (const kind of ["order", "fill"] as const) {
  test(`rebinding cannot clear the previous generation's manual ${kind} attribution`, t => {
    const f = setup_for_tests(t);
    const entry = f.fill("increase");
    const command = f.command(entry, kind);
    const manual = created.parse(f.attribute(command)).value;
    f.refresh("0.02");
    f.drain();
    f.rebind();
    const result = f.attribute({ ...command, expected_revision: manual.revision, target: { kind: "unresolved" } });
    assert.equal(result.kind, "rejected");
    const table = kind === "order" ? "orders" : "fills";
    assert.equal(f.db.prepare(`SELECT revision FROM ${table} WHERE id=? AND episode_id=? AND attribution_record_id=?`)
      .get(entry[`${kind}_ref`], manual.target.episode_ref, manual.attribution_record_ref)?.revision, manual.revision);
  });
}

for (const mismatch of ["closure revision", "closure scope", "fact revision", "observation generation", "observation attempt"] as const) {
  test(`manual new_episode rejects a mismatched ${mismatch} without changing either episode or fact`, t => {
    const f = setup_for_tests(t);
    f.fill("increase");
    f.refresh("0.02");
    f.fill("reduce");
    f.refresh("0");
    f.drain();
    const [prior] = f.episodes();
    assert.ok(prior?.closure_record_id);
    const fill = f.fill("increase");
    const closure = { record_ref: prior.closure_record_id, revision: mismatch === "closure revision" ? 2 : 1 };
    if (mismatch === "closure scope" || mismatch === "observation generation" || mismatch === "observation attempt") {
      const conflict = randomUUID();
      const wrong_scope = mismatch === "closure scope";
      const field = wrong_scope ? "$.episode_ref" : mismatch === "observation attempt" ? "$.attempt_ref" : "$.generation";
      f.db.prepare(`INSERT INTO context_records (id,kind,session_id,account_id,scope_json,source,revision,content_json,
        schema_version,observed_at,created_at) SELECT ?,kind,session_id,account_id,json_set(scope_json,?,?),source,
        revision,content_json,schema_version,observed_at,created_at FROM context_records WHERE id=?`)
        .run(conflict, field, mismatch === "observation generation" ? 2 : randomUUID(),
          wrong_scope ? closure.record_ref : fill.observation_id);
      if (wrong_scope) {
        f.db.prepare("UPDATE trading_episodes SET closure_record_id=? WHERE id=?").run(conflict, prior.id);
        closure.record_ref = prior.closure_record_id = conflict;
      } else {
        f.db.prepare("UPDATE fills SET observation_id=?,revision=revision+1 WHERE id=?").run(conflict, fill.fill_ref);
        fill.fill_revision++;
      }
    }
    const args = f.command(fill, "fill", { kind: "ended_episode", episode_ref: prior.id, closure });
    if (mismatch === "fact revision") args.expected_revision++;
    assert.equal(f.attribute(args).kind, "rejected");
    assert.deepEqual(f.episodes(), [prior]);
    assert.equal(f.db.prepare("SELECT revision FROM fills WHERE id=?").get(fill.fill_ref)?.revision, fill.fill_revision);
  });
}

for (const kind of ["order", "fill"] as const) {
  test(`a stale manual ${kind} decision cannot authorize closure`, t => {
    const f = setup_for_tests(t);
    const entry = f.fill("increase");
    f.refresh("0.02");
    created.parse(f.attribute(f.command(entry, kind)));
    f.drain();
    f.db.prepare(`UPDATE ${kind === "order" ? "orders" : "fills"} SET revision=revision+1 WHERE id=?`).run(entry[`${kind}_ref`]);
    f.fill("reduce");
    f.refresh("0");
    f.drain();
    assert.equal(f.episodes()[0]?.status, "ongoing");
    assert.equal(f.db.prepare("SELECT count(*) n FROM jobs WHERE kind='recap'").get()?.n, 0);
  });
}

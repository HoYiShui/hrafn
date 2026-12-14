import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { z } from "zod";
import { order_intent, order_publication, order_replacement } from "../../src/contracts/order-proposals.js";
import { run_transaction } from "../../src/store/db-connection.js";
import { session_operations } from "../../src/tool_runtime/session.js";
import { execution_operations as execution } from "../../src/trading/execution.js";
import { calculate_execution } from "../../src/trading/execution-sizing.js";
import { reconciliation_operations as reconciliation } from "../../src/trading/reconciliation.js";
import { demo_empty_btc_execution_facts as facts, record_execution_observation_for_tests } from "./execution-sizing-fixture.js";

function setup_members_for_tests(t: TestContext) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(readFileSync(new URL("../../src/store/schema.sql", import.meta.url), "utf8"));
  let now = Date.now() - 1_000;
  const write = <T>(operation: () => T) => run_transaction(db, "write", 1, undefined, operation);
  function record(operation: object) {
    const reply = write(() => session_operations.record_session_command.run(db, {
      origin: { channel: "http" }, operation, request_id: randomUUID(), now: ++now, simulate: true,
    }));
    assert.equal(reply.kind, "receipt");
    return z.looseObject({ state: z.string() }).parse(JSON.parse(reply.json).result);
  }
  const session_ref = z.uuid().parse(record({ kind: "create", args: { name: "Synthetic combination" } }).session_ref);
  const send = (command: unknown) => record({ kind: "command", session_ref, command });
  const system_version_ref = z.uuid().parse(send(send({ kind: "system_version", content: {
    trading_logic: "synthetic", entry_exit_conditions: "synthetic", position_management: "synthetic",
  } }).approve).version_ref);
  const account_ref = "demo-empty";
  const binding = send(send({ kind: "account_bind", account_ref }).approve);
  const scope = { session_ref, account_ref, binding_ref: z.uuid().parse(binding.binding_ref), generation: z.int().parse(binding.generation) } as const;
  const intent = { action: "place", account_ref, binding_ref: scope.binding_ref, system_version_ref, market: "BTC", side: "buy",
    position_effect: "increase", quantity: { kind: "absolute", quantity: "0.01", unit: "base" }, method: { kind: "market" },
    protections: [], account_impact: "Synthetic combination" } satisfies z.input<typeof order_intent>;
  const publication = z.object(order_publication.shape);
  const present = (intents: object[]) => publication.parse(send({ kind: "order", items: intents }));
  const replace = (draft: z.infer<typeof publication>, retained_item_refs: string[],
    replacements: z.input<typeof order_replacement>["args"]["replacements"]) =>
    publication.parse(send({ kind: "replace_proposal_items", args: { proposal_ref: draft.proposal_ref,
      expected_view_ref: draft.approve.args.view_ref, retained_item_refs, replacements } }));
  function approve(draft: z.infer<typeof order_publication>, item_refs = draft.approve.args.item_refs) {
    const result = send({ ...draft.approve, args: { ...draft.approve.args, item_refs } });
    assert.equal(result.state, "approved", JSON.stringify(result));
  }
  const observe = (content: object = facts, options: Partial<Parameters<typeof record_execution_observation_for_tests>[1]> = {}) =>
    record_execution_observation_for_tests(db, { ...scope, observed_at: now, content, ...options });
  function prepare(item_ref: string) {
    const binding = execution.get_submission_binding.run(db, item_ref);
    assert.ok(binding);
    return write(() => execution.prepare_submission.run(db, { item_ref, binding, owner: randomUUID(), fault: "normal",
      account: { account_id: `sim-${account_ref}`, observed_at_ms: Date.now(), positions: facts.positions, margin: facts.margin,
        execution: { ...facts.execution, accounted_attempt_refs: [] } } }));
  }
  function start(item_ref: string) {
    const prepared = prepare(item_ref);
    assert.equal(prepared?.kind, "prepared");
    const dispatch = write(() => execution.start_submission.run(db, prepared.claim));
    assert.equal(dispatch?.kind, "dispatch");
    return { attempt_ref: prepared.claim.attempt_ref, request: dispatch.request };
  }
  return { db, write, scope, intent, present, replace, approve, observe, prepare, start, send, get now() { return now; } };
}

const observation_ref = z.object({ record_ref: z.uuid(), revision: z.int().positive() });

function get_ready_calculation_for_tests(db: DatabaseSync, item_ref: string, now: number) {
  const result = calculate_execution(db, item_ref, now);
  assert.equal(result.kind, "ready", JSON.stringify(result));
  return z.object({ view_ref: z.uuid(), original_observation: observation_ref, current_observation: observation_ref,
    preceding_attempt_refs: z.array(z.uuid()) }).parse(result.calculation);
}

test("removing an approved predecessor with an unsent attempt lets the retained item use its original approval", t => {
  const f = setup_members_for_tests(t);
  f.observe();
  const draft = f.present([f.intent, { ...f.intent, market: "ETH" }]);
  const [first, retained] = z.tuple([z.uuid(), z.uuid()]).parse(draft.approve.args.item_refs);
  f.approve(draft);
  assert.equal(f.prepare(first)?.kind, "prepared");
  const revised = f.replace(draft, [retained], [{ kind: "remove", old_item_refs: [first] }]);
  assert.deepEqual(revised.approve.args.item_refs, [retained]);
  assert.equal(f.db.prepare("SELECT status FROM jobs WHERE item_id=?").get(first)?.status, "cancelled");
  const calculation = get_ready_calculation_for_tests(f.db, retained, Date.now());
  assert.equal(calculation.view_ref, draft.approve.args.view_ref);
  assert.deepEqual(calculation.preceding_attempt_refs, []);
});

test("an opposite BTC replacement blocks both its own submission and the retained approval", t => {
  const f = setup_members_for_tests(t);
  f.observe();
  const draft = f.present([f.intent, { ...f.intent, market: "ETH" }]);
  const [retained, old] = z.tuple([z.uuid(), z.uuid()]).parse(draft.approve.args.item_refs);
  f.approve(draft);
  const revised = f.replace(draft, [retained], [{ kind: "replace", old_item_refs: [old], new_items: [{ ...f.intent, side: "sell" }] }]);
  const [, opposite] = z.tuple([z.uuid(), z.uuid()]).parse(revised.approve.args.item_refs);
  f.approve(revised, [opposite]);
  for (const ref of [retained, opposite]) {
    assert.equal(f.prepare(ref)?.kind, "blocked");
    assert.deepEqual(JSON.parse(z.string().parse(f.db.prepare("SELECT execution_json FROM proposal_items WHERE id=?").get(ref)?.execution_json)),
      { reason: "unresolved_combination" });
  }
  assert.equal(f.db.prepare("SELECT count(*) n FROM order_attempts").get()?.n, 0);
});

for (const decision of ["reject", "defer"] as const) {
  test(`retained buy can proceed after ${decision} withdraws an approved opposite replacement before dispatch`, t => {
    const f = setup_members_for_tests(t);
    f.observe();
    const draft = f.present([f.intent, { ...f.intent, market: "ETH" }]);
    const [retained, old] = z.tuple([z.uuid(), z.uuid()]).parse(draft.approve.args.item_refs);
    f.approve(draft, [retained]);
    const revised = f.replace(draft, [retained], [{ kind: "replace", old_item_refs: [old], new_items: [{ ...f.intent, side: "sell" }] }]);
    const [, opposite] = z.tuple([z.uuid(), z.uuid()]).parse(revised.approve.args.item_refs);
    f.approve(revised, [opposite]);
    assert.deepEqual(calculate_execution(f.db, retained, Date.now()), { kind: "blocked", reason: "unresolved_combination" });
    const result = f.send({ ...revised.approve, args: { ...revised.approve.args, item_refs: [opposite], decision } });
    assert.equal(result.state, decision === "reject" ? "rejected" : "deferred");
    assert.equal(f.db.prepare("SELECT status FROM jobs WHERE item_id=?").get(opposite)?.status, "cancelled");
    assert.equal(f.start(retained).request.trade?.side, "buy");
    assert.deepEqual(f.db.prepare("SELECT item_id FROM order_attempts").all().map(row => row.item_id), [retained]);
  });
}

test("a replacement displayed before a retained in-flight item waits on the original attempt", t => {
  const f = setup_members_for_tests(t);
  f.observe();
  const draft = f.present([{ ...f.intent, market: "SOL", quantity: { ...f.intent.quantity, quantity: "0.1" } }, f.intent]);
  const [old, retained] = z.tuple([z.uuid(), z.uuid()]).parse(draft.approve.args.item_refs);
  f.approve(draft, [retained]);
  const { attempt_ref } = f.start(retained);
  const revised = f.replace(draft, [retained], [{ kind: "replace", old_item_refs: [old], new_items: [{ ...f.intent, market: "ETH" }] }]);
  const [replacement] = z.tuple([z.uuid(), z.uuid()]).parse(revised.approve.args.item_refs);
  f.approve(revised, [replacement]);
  assert.deepEqual(calculate_execution(f.db, replacement, Date.now()), { kind: "blocked", reason: "awaiting_combination_predecessor" });
  assert.equal(f.db.prepare("SELECT status FROM order_attempts WHERE id=? AND item_id=?").get(attempt_ref, retained)?.status, "running");
  assert.equal(f.db.prepare("SELECT status FROM jobs WHERE attempt_id=?").get(attempt_ref)?.status, "queued");
});

for (const source of ["event", "rejection"] as const) {
  test(`a confirmed zero-effect ${source} releases the next member after an account refresh`, t => {
    const f = setup_members_for_tests(t);
    f.observe();
    const draft = f.present([f.intent, { ...f.intent, market: "ETH" }]);
    const [first, next] = z.tuple([z.uuid(), z.uuid()]).parse(draft.approve.args.item_refs);
    f.approve(draft);
    const { attempt_ref, request } = f.start(first);
    if (source === "rejection") {
      f.write(() => execution.record_submission_result.run(f.db, { attempt_ref, result: {
        kind: "rejected", http_status: 422, reason: "insufficient_account_capacity",
      } }));
    } else {
      const owner = randomUUID();
      const claim = f.write(() => reconciliation.claim_reconciliation.run(f.db, { owner, now: Date.now() }));
      assert.ok(claim);
      const observed_at_ms = Date.now();
      const ref = { order_id: 1, account_id: request.account_id, client_order_id: request.client_order_id };
      f.write(() => reconciliation.apply_reconciliation.run(f.db, {
        owner, attempt_ref, generation: claim.generation, now: observed_at_ms, history: { kind: "unknown", observed_at_ms },
        events: { observed_at_ms, events: [{ ...ref, kind: "order_snapshot", event_id: "cancelled", revision: 2,
          order: { ...ref, accepted_at_ms: observed_at_ms, status: "cancelled", quantity: request.quantity,
            cumulative_filled: "0", remaining_quantity: "0", protection: "not_requested" } }] },
      }));
      f.write(() => execution.complete_accepted_items.run(f.db, undefined));
    }
    f.observe(facts, { observed_at: Date.now() });
    assert.deepEqual(get_ready_calculation_for_tests(f.db, next, Date.now()).preceding_attempt_refs, [attempt_ref]);
  });
}

for (const cumulative_filled of ["0", "0.004"]) {
  test(`a reconciled zero-remaining cancellation with ${cumulative_filled} filled gates the successor by its observed effect`, t => {
    const f = setup_members_for_tests(t);
    f.observe();
    const draft = f.present([f.intent, { ...f.intent, market: "ETH" }]);
    const [first, next] = z.tuple([z.uuid(), z.uuid()]).parse(draft.approve.args.item_refs);
    f.approve(draft);
    const { attempt_ref, request } = f.start(first);
    const observed_at_ms = Date.now();
    f.write(() => execution.record_submission_result.run(f.db, { attempt_ref, result: { kind: "accepted", order_id: 1, duplicate: false } }));
    f.observe(facts, { observed_at: Date.now() });
    assert.deepEqual(calculate_execution(f.db, next, Date.now()), { kind: "blocked", reason: "awaiting_combination_observation" });
    f.db.prepare(`UPDATE orders SET status='cancelled',filled_quantity='0',revision=revision+1 WHERE attempt_id=?`).run(attempt_ref);
    assert.deepEqual(calculate_execution(f.db, next, Date.now()), { kind: "blocked", reason: "awaiting_combination_observation" });
    const owner = randomUUID();
    const claim = f.write(() => reconciliation.claim_reconciliation.run(f.db, { owner, now: Date.now() }));
    assert.ok(claim);
    f.write(() => reconciliation.apply_reconciliation.run(f.db, { owner, attempt_ref, generation: claim.generation, now: Date.now(),
      history: { kind: "found", observed_at_ms, visible_at_ms: observed_at_ms, order: { order_id: 1, account_id: request.account_id,
        client_order_id: request.client_order_id, accepted_at_ms: observed_at_ms, status: "cancelled", quantity: request.quantity,
        cumulative_filled, remaining_quantity: "0", protection: "not_requested" },
      fills: cumulative_filled === "0" ? [] : [{ fill_id: "synthetic-fill", quantity: cumulative_filled, price: "50000", executed_at_ms: observed_at_ms }] } }));
    assert.equal(f.db.prepare("SELECT status FROM orders WHERE attempt_id=?").get(attempt_ref)?.status, "cancelled");
    f.observe(facts, { observed_at: Date.now() });
    if (cumulative_filled === "0") {
      assert.deepEqual(get_ready_calculation_for_tests(f.db, next, Date.now()).preceding_attempt_refs, [attempt_ref]);
    } else {
      assert.deepEqual(calculate_execution(f.db, next, Date.now()), { kind: "blocked", reason: "awaiting_combination_observation" });
    }
  });
}

test("a snapshot already present in the seal millisecond supplies the original account basis", t => {
  const f = setup_members_for_tests(t);
  const snapshot = f.observe(facts, { observed_at: f.now + 1 });
  const draft = f.present([f.intent]);
  const [item_ref] = z.tuple([z.uuid()]).parse(draft.approve.args.item_refs);
  f.approve(draft);
  assert.deepEqual(get_ready_calculation_for_tests(f.db, item_ref, f.now).original_observation, snapshot);
});

test("a later arrival in the seal millisecond cannot replace the pinned account revision", t => {
  const f = setup_members_for_tests(t);
  const initial = f.observe();
  const snapshot = f.observe(facts, { observed_at: f.now + 1, supersedes: initial });
  const draft = f.present([f.intent]);
  const [item_ref] = z.tuple([z.uuid()]).parse(draft.approve.args.item_refs);
  const late = f.observe();
  f.approve(draft);
  const calculation = get_ready_calculation_for_tests(f.db, item_ref, f.now);
  assert.deepEqual(calculation.original_observation, snapshot);
  assert.deepEqual(calculation.current_observation, late);
  f.observe(facts, { supersedes: calculation.original_observation });
  assert.deepEqual(calculate_execution(f.db, item_ref, f.now), { kind: "blocked", reason: "original_account_observation_superseded" });
});

for (const legacy of [false, true]) {
  test(`approval refuses a superseded sealed account observation (${legacy ? "legacy" : "pinned"})`, t => {
    const f = setup_members_for_tests(t);
    const basis = f.observe();
    const draft = f.present([f.intent]);
    const { view_ref, item_refs } = draft.approve.args;
    const confirmation = legacy ? {
      ...draft.approve, args: { ...draft.approve.args, view_ref: randomUUID() },
    } : draft.approve;
    if (legacy) {
      const legacy_view = confirmation.args.view_ref;
      f.write(() => {
        f.db.prepare(`INSERT INTO proposal_views (id,proposal_id,session_id,revision,display_json,calculation_basis_json,
          replacement_map_json,schema_version,created_at) SELECT ?,proposal_id,session_id,revision+1,
          json_set(display_json,'$.approve.args.view_ref',?),json_remove(calculation_basis_json,'$.items[0].account_observation'),
          replacement_map_json,schema_version,created_at FROM proposal_views WHERE id=?`).run(legacy_view, legacy_view, view_ref);
        f.db.prepare(`INSERT INTO proposal_view_items (view_id,item_id,proposal_id,session_id,ordinal)
          SELECT ?,item_id,proposal_id,session_id,ordinal FROM proposal_view_items WHERE view_id=?`).run(legacy_view, view_ref);
        f.db.prepare("UPDATE proposal_views SET sealed_at=created_at WHERE id=?").run(legacy_view);
      });
    }
    f.observe();
    const read = () => session_operations.get_proposal_view.run(f.db,
      { session_ref: f.scope.session_ref, view_ref: confirmation.args.view_ref, simulate: true });
    assert.deepEqual(read()?.actionable_item_refs, item_refs);
    f.observe(facts, { supersedes: basis, observed_at: f.now + 1 });
    const refused = f.send(confirmation);
    assert.equal(refused.state, "refused");
    assert.equal(refused.reason, "binding_or_basis_changed");
    assert.equal(read()?.text, draft.text);
    assert.deepEqual(read()?.actionable_item_refs, []);
    assert.equal(read()?.approve, undefined);
    assert.equal(f.db.prepare("SELECT status FROM proposal_items WHERE id=?").get(item_refs[0]!)?.status, "proposed");
    assert.equal(f.db.prepare("SELECT count(*) n FROM jobs WHERE kind='submit_order'").get()?.n, 0);
  });
}

test("an account snapshot arriving after a new seal cannot supply an absent original", t => {
  const f = setup_members_for_tests(t);
  const draft = f.present([f.intent]);
  const [item_ref] = z.tuple([z.uuid()]).parse(draft.approve.args.item_refs);
  f.observe();
  f.approve(draft);
  assert.deepEqual(calculate_execution(f.db, item_ref, f.now), { kind: "blocked", reason: "missing_original_account_observation" });
});

test("an older seal without an observation reference keeps its strict timestamp lookup", t => {
  const f = setup_members_for_tests(t);
  const original = f.observe();
  const draft = f.present([f.intent]);
  const { view_ref, item_refs } = draft.approve.args;
  const [item_ref] = z.tuple([z.uuid()]).parse(item_refs);
  const legacy_view = randomUUID();
  f.write(() => {
    f.db.prepare(`INSERT INTO proposal_views (id,proposal_id,session_id,revision,display_json,calculation_basis_json,
      replacement_map_json,schema_version,created_at) SELECT ?,proposal_id,session_id,revision+1,display_json,
      json_remove(calculation_basis_json,'$.items[0].account_observation'),replacement_map_json,schema_version,created_at
      FROM proposal_views WHERE id=?`).run(legacy_view, view_ref);
    f.db.prepare(`INSERT INTO proposal_view_items (view_id,item_id,proposal_id,session_id,ordinal)
      VALUES (?,?,?,?,0)`).run(legacy_view, item_ref, draft.proposal_ref, f.scope.session_ref);
    f.db.prepare("UPDATE proposal_views SET sealed_at=created_at WHERE id=?").run(legacy_view);
  });
  const late = f.observe();
  f.approve({ ...draft, approve: { ...draft.approve, args: { ...draft.approve.args, view_ref: legacy_view } } });
  const calculation = get_ready_calculation_for_tests(f.db, item_ref, f.now);
  assert.deepEqual(calculation.original_observation, original);
  assert.deepEqual(calculation.current_observation, late);
  f.observe(facts, { supersedes: calculation.original_observation });
  assert.deepEqual(calculate_execution(f.db, item_ref, f.now), { kind: "blocked", reason: "original_account_observation_superseded" });
});

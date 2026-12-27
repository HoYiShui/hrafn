import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { z } from "zod";
import type { SimulatorAccount } from "../../src/adapters/exchanges/simulator/protocol.js";
import { session_operations as session } from "../../src/tool_runtime/session.js";
import { episode_operations as episodes } from "../../src/trading/episodes.js";
import { execution_operations as execution } from "../../src/trading/execution.js";
import { build_simulated_account_for_tests, claim_order_reconciliation_for_tests, create_simulated_session_for_tests,
  record_order_history_for_tests, start_simulated_submission_for_tests, type SimulatedOrderImpact } from "./simulated-episode.js";

const account_ref = "demo-empty", account_id = "sim-demo-empty", quantity = "0.02";

function setup_for_tests(t: TestContext) {
  t.mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(readFileSync(new URL("../../src/store/schema.sql", import.meta.url), "utf8"));
  function tick(ms = 1) {
    t.mock.timers.tick(ms);
    return Date.now();
  }
  const name = "Synthetic handoff";
  const { session_ref, run, post, approve, prepare_order } = create_simulated_session_for_tests(db, tick, name);
  const create = () => post({ kind: "create", args: { name } }).session_ref;
  function bind(owner = session_ref) {
    const result = approve({ kind: "account_bind", account_ref }, owner);
    assert.equal(result.state, "active");
    return { account_ref, session_ref: owner, binding_ref: z.uuid().parse(result.binding_ref), generation: z.int().parse(result.generation) };
  }
  const original = bind();
  function release() {
    assert.equal(approve({ kind: "account_unbind", binding_ref: original.binding_ref }).state, "closing");
    const now = tick();
    assert.ok(run(session.release_binding, { binding: original, now, instance: randomUUID(), exited: 0 }));
    assert.equal(run(session.admit_binding_work, original), false);
    return now;
  }
  const impacts: SimulatedOrderImpact[] = [];
  function account(held: boolean): SimulatorAccount {
    const positions: SimulatorAccount["positions"] = held ? [{ market: "BTC", side: "short", quantity }] : [];
    return build_simulated_account_for_tests(account_id, tick(), positions, impacts);
  }
  function refresh(held: boolean, binding = original) {
    const snapshot = account(held);
    assert.ok(run(execution.record_simulated_account, { binding, account: snapshot }));
    return snapshot.observed_at_ms;
  }
  function prepare(position_effect: "increase" | "reduce", binding = original) {
    const trade: SimulatedOrderImpact["trade"] = { market: "BTC", side: position_effect === "increase" ? "sell" : "buy", position_effect };
    return prepare_order(binding, trade, quantity, () => account(position_effect === "reduce"));
  }
  function submit(position_effect: "increase" | "reduce", binding = original) {
    const claim = prepare(position_effect, binding);
    const { attempt_ref } = claim;
    const { client_order_id, trade } = start_simulated_submission_for_tests(db, claim);
    assert.ok(trade);
    const accepted_at_ms = tick(), order_id = impacts.length + 1;
    run(execution.record_submission_result, { attempt_ref, result: { kind: "accepted", order_id, duplicate: false } });
    const fill = () => {
      const executed_at_ms = tick();
      const impact = { trade, client_order_id, accepted_at_ms, cumulative_filled: quantity, remaining_quantity: "0", collateral: "0" };
      impacts.push(impact);
      function publish() {
        const generation = claim_order_reconciliation_for_tests(db, attempt_ref, tick());
        const observed_at_ms = tick(), now = tick();
        record_order_history_for_tests(db, { attempt_ref, generation, now }, { account_id, order_id, quantity }, impact,
          [{ fill_id: `fill-${order_id}`, quantity, price: "99.01", executed_at_ms }], observed_at_ms);
        return { observed_at_ms, recorded_at_ms: now };
      }
      return { attempt_ref, executed_at_ms, publish };
    };
    return { fill };
  }
  const ready = () => run(episodes.has_episode_work, Date.now());
  const advance = () => run(episodes.advance_episodes, undefined);
  function drain() {
    for (let i = 0; i < 10 && ready(); i++) advance();
    assert.equal(ready(), false);
  }
  function history(owner = session_ref) {
    const result = run(session.get_session_history, owner);
    assert.ok(result);
    return result;
  }
  const status = (owner = session_ref) => z.string().parse(post({ kind: "binding_status", session_ref: owner }).text);
  refresh(false);
  submit("increase").fill().publish();
  refresh(true);
  drain();
  const [initial] = history().episodes;
  assert.equal(initial?.status, "ongoing");
  function assert_pending() {
    drain();
    assert.deepEqual(history().episodes, [initial]);
    assert.equal(db.prepare("SELECT count(*) n FROM jobs WHERE kind='recap'").get()?.n, 0);
    assert.equal(db.prepare("SELECT count(*) n FROM context_records WHERE source='episode:closure'").get()?.n, 0);
  }
  return { db, tick, original, initial, create, bind, release, prepare, submit, refresh, account, run, ready, advance, drain,
    history, status, assert_pending };
}

test("a delayed pre-release exit closes the original Session once using its own fresh flat observation", t => {
  const f = setup_for_tests(t);
  const exit = f.submit("reduce").fill();
  const flat = f.refresh(false);
  const released = f.release();
  const next = f.bind(f.create());
  assert.equal(next.generation, 2);
  f.refresh(false, next);
  f.assert_pending();
  const report = exit.publish();
  assert.ok(exit.executed_at_ms < flat && flat < released && released < report.observed_at_ms);
  f.drain();
  f.drain();
  const { episodes, fills } = f.history();
  assert.equal(episodes.length, 1);
  const [ended] = episodes;
  assert.ok(ended?.closure_record_ref);
  assert.partialDeepStrictEqual(ended, { episode_ref: f.initial.episode_ref, status: "ended", finished_at_ms: exit.executed_at_ms });
  assert.equal(fills.length, 2);
  assert.partialDeepStrictEqual(fills.find(fill => fill.executed_at_ms === exit.executed_at_ms),
    { observed_at_ms: report.observed_at_ms, account_ref, episode_ref: f.initial.episode_ref });
  assert.deepEqual(f.history(next.session_ref).fills, []);
  assert.ok(f.db.prepare(`SELECT 1 FROM fills f JOIN orders o ON o.id=f.order_id JOIN order_attempts a ON a.id=o.attempt_id
    JOIN context_records r ON r.id=f.observation_id JOIN context_records p ON p.id=f.attribution_record_id
    WHERE a.id=? AND a.binding_id=? AND a.session_id=? AND f.origin_session_id=a.session_id AND o.origin_session_id=a.session_id
      AND r.session_id=a.session_id AND r.scope_json->>'binding_ref'=a.binding_id AND r.scope_json->>'binding_generation'=1
      AND p.scope_json->>'binding_ref'=a.binding_id AND p.scope_json->>'generation'=1 AND p.observed_at=f.executed_at
      AND f.recorded_at=? AND r.created_at=f.recorded_at AND r.observed_at<f.recorded_at`)
    .get(exit.attempt_ref, f.original.binding_ref, f.original.session_ref, report.recorded_at_ms));
  assert.ok(f.db.prepare(`SELECT 1 FROM context_links l JOIN context_records r ON r.id=l.target_record_id
    WHERE l.source_record_id=? AND r.observed_at=? AND r.scope_json->>'binding_ref'=? AND r.scope_json->>'generation'=1`)
    .get(ended.closure_record_ref, flat, f.original.binding_ref));
  assert.deepEqual(f.db.prepare("SELECT dedupe_key FROM jobs WHERE kind='recap'").all().map(j => j.dedupe_key),
    [`recap:${f.initial.episode_ref}`]);
  assert.doesNotMatch(f.status(), /待核对/u);
});

test("a replacement generation's fill cannot turn a stale former snapshot into a historical closure", t => {
  const f = setup_for_tests(t);
  const exit = f.submit("reduce").fill();
  f.refresh(false);
  f.release();
  f.tick(30_001);
  exit.publish();
  f.assert_pending();
  const next = f.bind();
  f.refresh(false, next);
  const entry = f.submit("increase", next).fill();
  entry.publish();
  f.refresh(true, next);
  f.assert_pending();
  assert.equal(f.history().fills.find(fill => fill.executed_at_ms === entry.executed_at_ms)?.episode_ref, null);
});

test("an unverified former episode stays pending after unbinding and rebinding without reopening submission", t => {
  const f = setup_for_tests(t);
  const exit = f.submit("reduce").fill();
  f.release();
  exit.publish();
  f.assert_pending();
  assert.match(f.status(), /待核对/u);
  const next = f.bind();
  f.refresh(false, next);
  assert.equal(f.run(execution.record_simulated_account, { binding: f.original, account: f.account(false) }), false);
  assert.equal(f.run(session.admit_binding_work, f.original), false);
  f.assert_pending();
  assert.match(f.status(), /待核对.*读取授权.*下单.*撤单/u);
});

test("a prepared request from the old generation cannot be dispatched after rebinding", t => {
  const f = setup_for_tests(t);
  const claim = f.prepare("reduce");
  f.release();
  const next = f.bind();
  f.refresh(true, next);
  assert.equal(f.run(execution.start_submission, claim), null);
  assert.equal(f.db.prepare("SELECT sent_at FROM order_attempts WHERE id=?").get(claim.attempt_ref)?.sent_at, null);
  f.assert_pending();
});

test("an old order executed after release retains its source and awaits review", t => {
  const f = setup_for_tests(t);
  const order = f.submit("reduce");
  const released = f.release();
  const next = f.bind(f.create());
  const exit = order.fill();
  exit.publish();
  f.refresh(false, next);
  f.assert_pending();
  assert.ok(exit.executed_at_ms > released);
  const late = f.history().fills.find(row => row.executed_at_ms === exit.executed_at_ms);
  assert.equal(late?.episode_ref, null);
  assert.ok(late.source);
  assert.deepEqual(f.history(next.session_ref).fills, []);
  assert.doesNotMatch(f.status(next.session_ref), /待核对/u);
});

test("revoking reads between planning and commit prevents closure until authorized verification", t => {
  const f = setup_for_tests(t);
  const exit = f.submit("reduce").fill();
  f.refresh(false);
  f.release();
  exit.publish();
  assert.ok(f.ready());
  f.advance();
  assert.equal(f.history().fills.find(fill => fill.executed_at_ms === exit.executed_at_ms)?.episode_ref, f.initial.episode_ref);
  assert.ok(f.ready());
  const grant = f.db.prepare("UPDATE accounts SET read_authorization_json=? WHERE id=?");
  grant.run('{"revoked":true}', account_ref);
  f.advance();
  f.assert_pending();
  assert.deepEqual(f.history().fills, []);
  grant.run("{}", account_ref);
  f.drain();
  assert.equal(f.history().episodes[0]?.finished_at_ms, exit.executed_at_ms);
});

test("an exit fill from a different read grant cannot participate in a former episode", t => {
  const f = setup_for_tests(t);
  const exit = f.submit("reduce").fill();
  f.refresh(false);
  f.release();
  exit.publish();
  const other = randomUUID();
  f.db.prepare(`INSERT INTO context_records (id,kind,session_id,account_id,scope_json,source,revision,content_json,
    schema_version,observed_at,created_at)
    SELECT ?,kind,session_id,account_id,json_set(scope_json,'$.read_grant_revision',2),source,revision,content_json,
      schema_version,observed_at,created_at FROM context_records WHERE id=(SELECT observation_id FROM fills WHERE executed_at=?)`)
    .run(other, exit.executed_at_ms);
  f.db.prepare("UPDATE fills SET observation_id=?,revision=revision+1 WHERE executed_at=?").run(other, exit.executed_at_ms);
  f.assert_pending();
  assert.equal(f.db.prepare("SELECT episode_id FROM fills WHERE observation_id=?").get(other)?.episode_id, null);
});

for (const conflict of ["different read grant", "conflicting generation", "post-release observation"]) {
  test(`a flat snapshot with a ${conflict} cannot close a former episode`, t => {
    const f = setup_for_tests(t);
    const exit = f.submit("reduce").fill();
    const flat = f.refresh(false);
    f.release();
    exit.publish();
    const scope = conflict === "different read grant" ? { read_grant_revision: 2 }
      : conflict === "conflicting generation" ? { binding_generation: 2 } : {};
    const observed = conflict === "post-release observation" ? f.tick() : flat;
    f.db.prepare(`INSERT INTO context_records (id,kind,session_id,account_id,scope_json,source,revision,content_json,
      schema_version,observed_at,created_at,supersedes_id)
      SELECT ?,kind,session_id,account_id,json_patch(scope_json,?),source,revision+1,content_json,
        schema_version,?,?,id FROM context_records WHERE source='synthetic' AND observed_at=?`)
      .run(randomUUID(), JSON.stringify(scope), observed, f.tick(), flat);
    f.assert_pending();
  });
}

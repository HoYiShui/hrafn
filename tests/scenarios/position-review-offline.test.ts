import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { z } from "zod";
import type { SimulatorAccount } from "../../src/adapters/exchanges/simulator/protocol.js";
import { Finance } from "../../src/adapters/exchanges/wire.js";
import { fact_operations } from "../../src/context/facts.js";
import { can_reference_position_review, is_position_review_current } from "../../src/context/position-review.js";
import { account_observation, missing } from "../../src/contracts/facts.js";
import { run_transaction } from "../../src/store/db-connection.js";
import { session_operations } from "../../src/tool_runtime/session.js";
import { account_read_operations } from "../../src/trading/account-read.js";
import { binding_identity } from "../../src/trading/bindings.js";
import { episode_operations } from "../../src/trading/episodes.js";
import { execution_operations as execution } from "../../src/trading/execution.js";
import { reconciliation_operations as reconciliation } from "../../src/trading/reconciliation.js";
import { record_synthetic_execution_observation } from "../../src/trading/synthetic-execution-facts.js";

function start_review_for_tests(t: TestContext, simulate: boolean) {
  t.mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(readFileSync(new URL("../../src/store/schema.sql", import.meta.url), "utf8"));
  const write = <T>(op: () => T) => run_transaction(db, "write", 1, undefined, op);
  function tick(ms = 1) {
    t.mock.timers.tick(ms);
    return Date.now();
  }
  function record(operation: object) {
    const result = write(() => session_operations.record_session_command.run(db, {
      origin: { channel: "http" }, operation, request_id: randomUUID(), now: tick(), simulate,
    }));
    assert.equal(result.kind, "receipt");
    return z.looseObject({ session_ref: z.uuid() }).parse(JSON.parse(result.json).result);
  }
  const create = () => record({ kind: "create", args: { name: "Position review" } }).session_ref;
  const session_ref = create();
  function approve(command: object) {
    const view = record({ kind: "command", session_ref, command });
    assert.equal(view.state, "presented", String(view.reason));
    return record({ kind: "command", session_ref, command: view.approve });
  }
  function bind(account_ref: string) {
    const result = approve({ kind: "account_bind", account_ref });
    assert.equal(result.state, "active");
    return binding_identity.parse({ account_ref, session_ref, binding_ref: result.binding_ref, generation: result.generation });
  }
  const reviews = () => db.prepare(`SELECT session_id,parent_id,scope_json FROM context_records WHERE source='position_review'`)
    .all().map(row => ({ ...row }));
  const outbox = () => db.prepare(`SELECT s.session_id,m.dedupe_key,m.status,m.content_json FROM outbox_messages m
    JOIN conversation_scopes s ON s.id=m.scope_id WHERE m.dedupe_key LIKE 'position-review:%'`).all().map(row => ({ ...row }));
  return { db, write, tick, create, session_ref, approve, bind, reviews, outbox };
}

const position = (quantity: string) => ({ market: "BTC" as const, side: "short" as const, quantity });

test("read-only review uses each observation's freshness at save time across a 31-second interval", t => {
  const f = start_review_for_tests(t, false);
  const { db, write, tick, session_ref } = f;
  const account_ref = randomUUID();
  const address = `0x${"cd".repeat(20)}`;
  const configured = { account_ref, exchange: "hyperliquid", network: "TESTNET", external_account_id: address };
  function grant(action: "grant" | "revoke", expected_revision: number) {
    const result = write(() => account_read_operations.confirm_read_authorization.run(db, {
      account_ref, configured, confirmation: { action, confirmed: true, expected_revision }, now: tick(),
    }));
    assert.ok("revision" in result);
    assert.equal(result.revision, expected_revision + 1);
  }
  function get_scope() {
    const scope = fact_operations.get_fact_scope.run(db, session_ref);
    assert.ok(scope?.account);
    return scope;
  }
  function observe(quantity: string, at = tick(), scope = get_scope()) {
    const unknown = missing("not_reported");
    const data = account_observation.parse({ observed_at_ms: at, source_time_us: String(BigInt(at) * 1000n),
      balances: unknown, margin: unknown, open_orders: unknown,
      positions: { kind: "known", value: [{ ...position(quantity), entry_price: unknown, unrealized_pnl: unknown }] } });
    const result = write(() => fact_operations.record_session_facts.run(db, { scope, market: null, account: { kind: "observed", data } }));
    assert.ok(result);
    return result.account;
  }
  grant("grant", 0);
  const original = f.bind(account_ref);
  const captured = tick();
  tick(31_000);
  assert.equal(observe("1", captured).status, "stale");
  const before = observe("2");
  assert.ok(before.status === "current");
  assert.deepEqual(f.reviews(), []);
  tick(30_999);
  const stored = write(() => fact_operations.record_session_facts.run(db, { scope: get_scope(), market: null, account: { kind: "stored" } }));
  assert.equal(stored?.account.status, "stale");
  const after = observe("3");
  assert.ok(after.status === "current");
  assert.equal(after.observed_at_ms - before.observed_at_ms, 31_000);
  assert.deepEqual(f.reviews(), [{ session_id: session_ref, parent_id: after.source.record_ref,
    scope_json: JSON.stringify({ previous_record_ref: before.source.record_ref }) }]);
  assert.deepEqual(observe("3", after.observed_at_ms), after);
  assert.equal(f.outbox().length, 1);
  function is_current(record_ref: string) {
    const message = f.outbox().find(row => row.dedupe_key === `position-review:${record_ref}`);
    const { text } = z.object({ text: z.string() }).parse(JSON.parse(z.string().parse(message?.content_json)));
    return is_position_review_current(db, { session_ref, record_ref, text });
  }
  assert.equal(is_current(after.source.record_ref), true);

  const previous_grant = get_scope();
  grant("revoke", 1);
  assert.equal(is_current(after.source.record_ref), false);
  assert.equal(observe("4", tick(), previous_grant).reason, "binding_or_grant_changed");
  assert.equal(observe("4").reason, "no_read_authorization");
  grant("grant", 2);
  assert.equal(observe("4").status, "current");
  assert.equal(f.reviews().length, 1);
  assert.equal(is_current(after.source.record_ref), false);
  const changed_after_grant = observe("5");
  assert.ok(changed_after_grant.status === "current");
  assert.equal(is_current(changed_after_grant.source.record_ref), true);

  const previous_binding = get_scope();
  assert.equal(f.approve({ kind: "account_unbind", binding_ref: original.binding_ref }).state, "closing");
  assert.equal(is_current(changed_after_grant.source.record_ref), false);
  write(() => session_operations.release_binding.run(db, { binding: original, exited: 0, instance: randomUUID(), now: tick() }));
  assert.equal(f.bind(account_ref).generation, 2);
  assert.equal(is_current(changed_after_grant.source.record_ref), false);
  assert.equal(observe("6", tick(), previous_binding).reason, "binding_or_grant_changed");
  assert.equal(observe("6").status, "current");
  assert.equal(f.reviews().length, 2);
  assert.equal(f.outbox().length, 2);

  const connection = randomUUID();
  db.prepare(`INSERT INTO exchange_connections (id,exchange,network,master_address,state,desired_version,effective_version)
    VALUES (?,'hyperliquid','TESTNET',?,'active',1,1)`).run(connection, address);
  db.prepare(`INSERT INTO exchange_connection_accounts (account_id,connection_id,role,present)
    VALUES (?,?,'main',1)`).run(account_ref, connection);
  const managed = observe("7");
  assert.ok(managed.status === "current");
  const review_ref = z.uuid().parse(db.prepare(`SELECT id FROM context_records WHERE source='position_review' AND parent_id=?`)
    .get(managed.source.record_ref)?.id);
  assert.equal(is_current(managed.source.record_ref), true);
  assert.equal(can_reference_position_review(db, session_ref, review_ref), true);
  db.prepare(`UPDATE exchange_connections SET state='disabled', desired_version=2, effective_version=2 WHERE id=?`).run(connection);
  assert.equal(is_current(managed.source.record_ref), false);
  assert.equal(can_reference_position_review(db, session_ref, review_ref), false);
});

for (const reports_impacts of [true, false]) {
  test(`a residual fill after episode closure prompts once ${reports_impacts ? "before reconciliation" : "from reconciled fills"}`, t => {
    const f = start_review_for_tests(t, true);
    const { db, write, tick, session_ref } = f;
    const account_ref = "demo-empty";
    const account_id = "sim-demo-empty";
    const other = f.create();
    const version_ref = z.uuid().parse(f.approve({ kind: "system_version", content: {
      trading_logic: "synthetic", entry_exit_conditions: "synthetic", position_management: "synthetic",
    } }).version_ref);
    const binding = f.bind(account_ref);
    type Impact = NonNullable<SimulatorAccount["execution"]["order_impacts"]>[number];
    const impacts: Impact[] = [];
    let positions: SimulatorAccount["positions"] = [];
    function account(): SimulatorAccount {
      return { account_id, observed_at_ms: tick(), positions, open_orders: [],
        margin: { kind: "known", value: { asset: "USDC", available: "50000" } },
        execution: { frozen: false, combination: "independent", reducible: positions, order_impacts: impacts,
          accounted_attempt_refs: impacts.map(i => i.client_order_id.slice("synthetic-".length)) } };
    }
    function refresh(quantity: string, with_impacts = true) {
      positions = quantity === "0" ? [] : [position(quantity)];
      const sample = account();
      if (with_impacts) {
        assert.equal(write(() => execution.record_simulated_account.run(db, { binding, account: sample })), true);
      } else {
        const { order_impacts: _, ...facts } = sample.execution;
        assert.equal(write(() => record_synthetic_execution_observation(db, { ...binding, now: Date.now(),
          observed_at: sample.observed_at_ms, content: { positions, margin: sample.margin, execution: facts } })).kind, "recorded");
      }
    }
    function submit(position_effect: "increase" | "reduce", quantity: string) {
      const trade: Impact["trade"] = { market: "BTC", side: position_effect === "increase" ? "sell" : "buy", position_effect };
      const approved = f.approve({ kind: "order", items: [{ action: "place", ...trade, account_ref,
        binding_ref: binding.binding_ref, system_version_ref: version_ref, quantity: { kind: "absolute", quantity, unit: "base" },
        method: { kind: "market" }, protections: [], account_impact: "synthetic" }] });
      const [item_ref] = z.tuple([z.uuid()]).parse(approved.item_refs);
      const prepared = write(() => execution.prepare_submission.run(db, {
        item_ref, owner: randomUUID(), binding, account: account(), fault: "normal",
      }));
      assert.equal(prepared?.kind, "prepared");
      const { attempt_ref } = prepared.claim;
      const dispatch = write(() => execution.start_submission.run(db, prepared.claim));
      assert.equal(dispatch?.kind, "dispatch");
      const { client_order_id } = dispatch.request;
      const impact: Impact = { trade, client_order_id, accepted_at_ms: tick(), cumulative_filled: "0",
        remaining_quantity: quantity, collateral: "0" };
      const order_id = impacts.push(impact);
      write(() => execution.record_submission_result.run(db, { attempt_ref, result: { kind: "accepted", order_id, duplicate: false } }));
      const fills: { fill_id: string; quantity: string; price: string; executed_at_ms: number }[] = [];
      return (amount: string) => {
        fills.push({ fill_id: `fill-${order_id}-${fills.length + 1}`, quantity: amount, price: "99", executed_at_ms: tick() });
        impact.cumulative_filled = new Finance(impact.cumulative_filled).plus(amount).toFixed();
        impact.remaining_quantity = new Finance(quantity).minus(impact.cumulative_filled).toFixed();
        return () => write(() => {
          const owner = "offline-reconciler";
          const claim = reconciliation.claim_reconciliation.run(db, { owner, now: tick() });
          assert.equal(claim?.attempt_ref, attempt_ref);
          const now = tick();
          reconciliation.apply_reconciliation.run(db, { attempt_ref, generation: claim.generation, owner, now, history: {
            kind: "found", observed_at_ms: now, visible_at_ms: now, fills,
            order: { order_id, account_id, client_order_id, quantity, accepted_at_ms: impact.accepted_at_ms,
              cumulative_filled: impact.cumulative_filled, remaining_quantity: impact.remaining_quantity,
              status: impact.remaining_quantity === "0" ? "filled" : "partially_filled", protection: "not_requested" },
          } });
        });
      };
    }
    function advance() {
      const has_work = () => episode_operations.has_episode_work.run(db, Date.now());
      for (let i = 0; i < 20 && has_work(); i++) {
        write(() => episode_operations.advance_episodes.run(db, undefined));
      }
      assert.equal(has_work(), false);
    }
    const episodes = () => db.prepare("SELECT id,status,finished_at,closure_record_id FROM trading_episodes").all();
    refresh("0");
    const fill_opening_order = submit("increase", "0.06");
    const reconcile_first = fill_opening_order("0.02");
    refresh("0.02");
    assert.equal(db.prepare("SELECT count(*) n FROM fills").get()?.n, 0);
    assert.deepEqual(f.reviews(), []);
    reconcile_first();
    advance();
    assert.equal(episodes()[0]?.status, "ongoing");

    tick(1000);
    const reconcile_next = fill_opening_order("0.01");
    refresh("0.03");
    assert.equal(db.prepare("SELECT count(*) n FROM fills").get()?.n, 1);
    assert.deepEqual(f.reviews(), []);
    assert.deepEqual(f.outbox(), []);
    reconcile_next();
    submit("reduce", "0.03")("0.03")();
    refresh("0");
    advance();
    const ended = episodes();
    assert.equal(ended.length, 1);
    assert.equal(ended[0]?.status, "ended");
    assert.deepEqual(f.reviews(), []);
    if (!reports_impacts) refresh("0", false);
    tick(1000);

    const reconcile_residual = fill_opening_order("0.03");
    if (!reports_impacts) reconcile_residual();
    refresh("0.03", reports_impacts);
    const review = f.reviews();
    assert.equal(review.length, 1);
    assert.equal(review[0]?.session_id, session_ref);
    assert.notEqual(review[0]?.session_id, other);
    assert.deepEqual(f.outbox().map(({ session_id, status, dedupe_key }) => ({ session_id, status, dedupe_key })),
      [{ session_id: session_ref, status: "sent", dedupe_key: `position-review:${review[0]?.parent_id}` }]);
    if (reports_impacts) {
      assert.equal(db.prepare("SELECT count(*) n FROM fills").get()?.n, 3);
      reconcile_residual();
    }
    refresh("0.03", reports_impacts);
    advance();
    assert.deepEqual(f.reviews(), review);
    assert.equal(f.outbox().length, 1);
    assert.deepEqual(episodes(), ended);
    assert.equal(db.prepare("SELECT count(*) n FROM orders").get()?.n, 2);
    assert.equal(db.prepare("SELECT count(*) n FROM fills").get()?.n, 4);
    const late = db.prepare(`SELECT f.episode_id,f.origin_session_id,o.episode_id original FROM fills f
      JOIN orders o ON o.id=f.order_id ORDER BY f.executed_at DESC LIMIT 1`).get();
    assert.deepEqual({ ...late }, { episode_id: null, origin_session_id: session_ref, original: ended[0]?.id });
  });
}

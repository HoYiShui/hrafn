import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { SimulatorAccount } from "../../src/adapters/exchanges/simulator/protocol.js";
import { run_transaction } from "../../src/store/db-connection.js";
import { session_operations, type SessionRequest } from "../../src/tool_runtime/session.js";
import { episode_operations } from "../../src/trading/episodes.js";
import { execution_operations } from "../../src/trading/execution.js";
import { reconciliation_operations } from "../../src/trading/reconciliation.js";
import type { DatabaseSync } from "node:sqlite";

const episode = z.object({ id: z.uuid(), system_id: z.uuid(), attribution_record_id: z.uuid(), closure_record_id: z.uuid(),
  started_at: z.int(), finished_at: z.int(), status: z.literal("ended") });

export function create_episode_fixture_for_tests(db: DatabaseSync, tick: () => number, create_origin: SessionRequest["origin"]) {
  function run<R>(op: { mode: "read" | "write"; run(db: DatabaseSync, args: unknown): R }, args: unknown) {
    return run_transaction(db, op.mode, 1, undefined, () => op.run(db, args));
  }
  function post(operation: object, origin: SessionRequest["origin"] = { channel: "http" }, request_id = randomUUID()) {
    const receipt = run(session_operations.record_session_command, { operation, origin,
      request_id, now: tick(), simulate: true });
    assert.equal(receipt.kind, "receipt");
    return z.looseObject({}).parse(JSON.parse(receipt.json).result);
  }
  const session_ref = z.uuid().parse(post({ kind: "create", args: { name: "Synthetic recap" } }, create_origin).session_ref);
  const scope_ref = z.uuid().parse(db.prepare("SELECT id FROM conversation_scopes WHERE session_id=?").get(session_ref)?.id);
  function approve(draft: object) {
    const command = (command: unknown) => post({ kind: "command", session_ref, command });
    const proposal = command(draft);
    assert.equal(proposal.state, "presented");
    return command(proposal.approve);
  }
  const version_ref = z.uuid().parse(approve({ kind: "system_version", content: { trading_logic: "synthetic",
    entry_exit_conditions: "synthetic", position_management: "synthetic" } }).version_ref);
  const account_ref = "demo-empty", account_id = `sim-${account_ref}`;
  const binding_ref = z.uuid().parse(approve({ kind: "account_bind", account_ref }).binding_ref);
  const binding = { session_ref, account_ref, binding_ref, generation: 1 };
  type Impact = NonNullable<SimulatorAccount["execution"]["order_impacts"]>[number];
  const impacts: Impact[] = [];
  function account(): SimulatorAccount {
    const positions: SimulatorAccount["positions"] = impacts.length === 1
      ? [{ market: "BTC", side: "short", quantity: "0.02" }] : [];
    return { account_id, observed_at_ms: tick(), positions, open_orders: [],
      margin: { kind: "known", value: { asset: "USDC", available: "50000" } },
      execution: { frozen: false, combination: "independent", reducible: positions, order_impacts: impacts,
        accounted_attempt_refs: impacts.map(impact => impact.client_order_id.slice("synthetic-".length)) } };
  }
  function refresh() {
    assert.equal(run(execution_operations.record_simulated_account, { binding, account: account() }), true);
  }
  function fill_order_for_tests(position_effect: "increase" | "reduce", advance = true) {
    const quantity = "0.02";
    const trade: Impact["trade"] = { market: "BTC", side: position_effect === "increase" ? "sell" : "buy", position_effect };
    const approval = approve({ kind: "order", items: [{ action: "place", ...trade, account_ref, binding_ref,
      system_version_ref: version_ref, quantity: { kind: "absolute", unit: "base", quantity }, method: { kind: "market" },
      protections: [], account_impact: "synthetic" }] });
    assert.equal(approval.state, "approved");
    const [item_ref] = z.tuple([z.uuid()]).parse(approval.item_refs);
    const prepared = run(execution_operations.prepare_submission, { item_ref, owner: randomUUID(), binding,
      account: account(), fault: "normal" });
    assert.equal(prepared?.kind, "prepared");
    const { attempt_ref } = prepared.claim;
    const dispatch = run(execution_operations.start_submission, prepared.claim);
    assert.equal(dispatch?.kind, "dispatch");
    const { client_order_id } = dispatch.request;
    const accepted_at_ms = tick(), executed_at_ms = tick();
    const order_id = impacts.push({ trade, client_order_id, accepted_at_ms, cumulative_filled: quantity,
      remaining_quantity: "0", collateral: "0" });
    run(execution_operations.record_submission_result, { attempt_ref, result: { kind: "accepted", order_id, duplicate: false } });
    const owner = "reconciler";
    const claimed = run(reconciliation_operations.claim_reconciliation, { owner, now: tick() });
    assert.equal(claimed?.attempt_ref, attempt_ref);
    const now = tick();
    run(reconciliation_operations.apply_reconciliation, { attempt_ref, generation: claimed.generation, now, owner, history: {
      kind: "found", observed_at_ms: now, visible_at_ms: now,
      fills: [{ fill_id: `fill-${order_id}`, quantity, price: "99.01", executed_at_ms }],
      order: { account_id, order_id, client_order_id, quantity, accepted_at_ms, cumulative_filled: quantity,
        remaining_quantity: "0", status: "filled", protection: "not_requested" },
    } });
    refresh();
    if (advance) while (run(episode_operations.has_episode_work, Date.now())) run(episode_operations.advance_episodes, undefined);
    return attempt_ref;
  }
  refresh();
  function close() {
    const closing_attempt = fill_order_for_tests("reduce");
    const ended = episode.parse(db.prepare("SELECT * FROM trading_episodes WHERE session_id=?").get(session_ref));
    return { closing_attempt, ended };
  }
  return { session_ref, scope_ref, version_ref, binding_ref, binding, run, post, fill_order_for_tests, close };
}

export function close_episode_for_tests(db: DatabaseSync, tick: () => number, origin: SessionRequest["origin"]) {
  const fixture = create_episode_fixture_for_tests(db, tick, origin);
  fixture.fill_order_for_tests("increase");
  return { session_ref: fixture.session_ref, scope_ref: fixture.scope_ref, ...fixture.close() };
}

import assert from "node:assert/strict";
import { z } from "zod";
import type { SimulatorAccount } from "../../src/adapters/exchanges/simulator/protocol.js";
import type { SessionRequest } from "../../src/tool_runtime/session.js";
import { episode_operations } from "../../src/trading/episodes.js";
import { execution_operations } from "../../src/trading/execution.js";
import type { DatabaseSync } from "node:sqlite";
import { build_simulated_account_for_tests, claim_order_reconciliation_for_tests, create_simulated_session_for_tests,
  record_order_history_for_tests, start_simulated_submission_for_tests, type SimulatedOrderImpact } from "./simulated-episode.js";

const episode = z.object({ id: z.uuid(), system_id: z.uuid(), attribution_record_id: z.uuid(), closure_record_id: z.uuid(),
  started_at: z.int(), finished_at: z.int(), status: z.literal("ended") });

export function create_episode_fixture_for_tests(db: DatabaseSync, tick: () => number, create_origin: SessionRequest["origin"]) {
  const { session_ref, version_ref, run, post, approve, prepare_order } =
    create_simulated_session_for_tests(db, tick, "Synthetic recap", create_origin);
  const scope_ref = z.uuid().parse(db.prepare("SELECT id FROM conversation_scopes WHERE session_id=?").get(session_ref)?.id);
  const account_ref = "demo-empty", account_id = `sim-${account_ref}`;
  const binding_ref = z.uuid().parse(approve({ kind: "account_bind", account_ref }).binding_ref);
  const binding = { session_ref, account_ref, binding_ref, generation: 1 };
  const impacts: SimulatedOrderImpact[] = [];
  function account(): SimulatorAccount {
    const positions: SimulatorAccount["positions"] = impacts.at(-1)?.trade.position_effect === "increase"
      ? [{ market: "BTC", side: "short", quantity: "0.02" }] : [];
    return build_simulated_account_for_tests(account_id, tick(), positions, impacts);
  }
  function refresh() {
    assert.equal(run(execution_operations.record_simulated_account, { binding, account: account() }), true);
  }
  function fill_order_for_tests(position_effect: "increase" | "reduce", advance = true, split?: string[]) {
    const quantity = "0.02";
    const trade: SimulatedOrderImpact["trade"] = { market: "BTC", side: position_effect === "increase" ? "sell" : "buy", position_effect };
    const claim = prepare_order(binding, trade, quantity, account);
    const { attempt_ref } = claim;
    const { client_order_id } = start_simulated_submission_for_tests(db, claim);
    const accepted_at_ms = tick(), executed_at_ms = tick();
    const impact = { trade, client_order_id, accepted_at_ms, cumulative_filled: quantity, remaining_quantity: "0", collateral: "0" };
    const order_id = impacts.push(impact);
    run(execution_operations.record_submission_result, { attempt_ref, result: { kind: "accepted", order_id, duplicate: false } });
    const generation = claim_order_reconciliation_for_tests(db, attempt_ref, tick());
    const now = tick();
    record_order_history_for_tests(db, { attempt_ref, generation, now }, { account_id, order_id, quantity }, impact,
      (split ?? [quantity]).map((part, index) => ({ fill_id: `fill-${order_id}${split ? `-${index}` : ""}`,
        quantity: part, price: "99.01", executed_at_ms })));
    refresh();
    if (advance) while (run(episode_operations.has_episode_work, Date.now())) run(episode_operations.advance_episodes, undefined);
    return attempt_ref;
  }
  refresh();
  function close() {
    const closing_attempt = fill_order_for_tests("reduce");
    const ended = episode.parse(db.prepare("SELECT * FROM trading_episodes WHERE session_id=? ORDER BY started_at DESC LIMIT 1").get(session_ref));
    return { closing_attempt, ended };
  }
  return { session_ref, scope_ref, version_ref, binding_ref, binding, run, post, fill_order_for_tests, close };
}

export function close_episode_for_tests(db: DatabaseSync, tick: () => number, origin: SessionRequest["origin"]) {
  const fixture = create_episode_fixture_for_tests(db, tick, origin);
  fixture.fill_order_for_tests("increase");
  return { session_ref: fixture.session_ref, scope_ref: fixture.scope_ref, ...fixture.close() };
}

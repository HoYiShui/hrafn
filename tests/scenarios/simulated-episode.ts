import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { History, SimulatorAccount } from "../../src/adapters/exchanges/simulator/protocol.js";
import { run_transaction } from "../../src/store/db-connection.js";
import { session_operations, type SessionRequest } from "../../src/tool_runtime/session.js";
import { execution_operations as execution } from "../../src/trading/execution.js";
import { reconciliation_operations as reconciliation } from "../../src/trading/reconciliation.js";

export type SimulatedOrderImpact = NonNullable<SimulatorAccount["execution"]["order_impacts"]>[number];
type FoundHistory = Extract<History, { kind: "found" }>;
type Binding = { account_ref: string; session_ref: string; binding_ref: string; generation: number };

function run_operation<R>(db: DatabaseSync, op: { mode: "read" | "write"; run(db: DatabaseSync, args: unknown): R }, args?: unknown) {
  return run_transaction(db, op.mode, 1, undefined, () => op.run(db, args));
}

export function create_simulated_session_for_tests(db: DatabaseSync, tick: () => number, name: string,
  create_origin: SessionRequest["origin"] = { channel: "http" }) {
  function run<R>(op: { mode: "read" | "write"; run(db: DatabaseSync, args: unknown): R }, args?: unknown) {
    return run_operation(db, op, args);
  }
  function post(operation: object, origin: SessionRequest["origin"] = { channel: "http" }, request_id = randomUUID()) {
    const receipt = run(session_operations.record_session_command, { operation, origin, request_id, now: tick(), simulate: true });
    assert.equal(receipt.kind, "receipt");
    return z.looseObject({ state: z.string(), session_ref: z.uuid() }).parse(JSON.parse(receipt.json).result);
  }
  const { session_ref } = post({ kind: "create", args: { name } }, create_origin);
  function approve(draft: object, owner = session_ref) {
    const command = (command: unknown) => post({ kind: "command", session_ref: owner, command });
    const view = command(draft);
    assert.equal(view.state, "presented", JSON.stringify(view));
    return command(view.approve);
  }
  const version_ref = z.uuid().parse(approve({ kind: "system_version", content: { trading_logic: "synthetic",
    entry_exit_conditions: "synthetic", position_management: "synthetic" } }).version_ref);
  function prepare_order(binding: Binding, trade: SimulatedOrderImpact["trade"], quantity: string,
    account: () => SimulatorAccount, system_version_ref = version_ref) {
    const { account_ref, binding_ref } = binding;
    const approval = approve({ kind: "order", items: [{ action: "place", ...trade, account_ref, binding_ref,
      system_version_ref, quantity: { kind: "absolute", unit: "base", quantity },
      method: { kind: "market" }, protections: [], account_impact: "synthetic" }] });
    assert.equal(approval.state, "approved");
    const [item_ref] = z.tuple([z.uuid()]).parse(approval.item_refs);
    const prepared = run(execution.prepare_submission, { item_ref, owner: randomUUID(), binding, account: account(), fault: "normal" });
    assert.equal(prepared?.kind, "prepared");
    return prepared.claim;
  }
  return { session_ref, version_ref, run, post, approve, prepare_order };
}

export function build_simulated_account_for_tests(account_id: string, observed_at_ms: number,
  positions: SimulatorAccount["positions"], impacts: SimulatedOrderImpact[], available = "50000"): SimulatorAccount {
  return { account_id, observed_at_ms, positions, open_orders: [],
    margin: { kind: "known", value: { asset: "USDC", available } },
    execution: { frozen: false, combination: "independent", reducible: positions, order_impacts: impacts,
      accounted_attempt_refs: impacts.map(impact => impact.client_order_id.slice("synthetic-".length)) } };
}

export function start_simulated_submission_for_tests(db: DatabaseSync,
  claim: ReturnType<ReturnType<typeof create_simulated_session_for_tests>["prepare_order"]>) {
  const dispatch = run_operation(db, execution.start_submission, claim);
  assert.equal(dispatch?.kind, "dispatch");
  return dispatch.request;
}

export function claim_order_reconciliation_for_tests(db: DatabaseSync, attempt_ref: string, now: number) {
  const job = run_operation(db, reconciliation.claim_reconciliation, { now, owner: "reconciler" });
  assert.equal(job?.attempt_ref, attempt_ref);
  return job.generation;
}

export function record_order_history_for_tests(db: DatabaseSync, claim: { attempt_ref: string; generation: number; now: number },
  order: { account_id: string; order_id: number; quantity: string },
  { client_order_id, accepted_at_ms, cumulative_filled, remaining_quantity }: SimulatedOrderImpact,
  fills: FoundHistory["fills"], observed_at_ms = claim.now) {
  run_operation(db, reconciliation.apply_reconciliation, { ...claim, owner: "reconciler", history: {
    kind: "found", observed_at_ms, visible_at_ms: observed_at_ms, fills,
    order: { ...order, client_order_id, accepted_at_ms, cumulative_filled, remaining_quantity,
      status: remaining_quantity === "0" ? "filled" : "partially_filled", protection: "not_requested" },
  } });
}

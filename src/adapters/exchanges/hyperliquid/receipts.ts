import { z } from "zod";
import type { AttemptRef, SubmissionOutcome } from "../../../contracts/protocols.js";
import type { OrderRole, PreparedAction } from "./actions.js";
import { parse_native_json, positive_decimal, wire_id } from "./native.js";
import { account_scope, cloid, is_same_account, type AccountScope } from "./scope.js";

const receipt = z.object({ status: z.literal("ok"), response: z.object({ type: z.string(),
  data: z.object({ statuses: z.array(z.unknown()) }) }) });
const order_status = z.union([
  z.strictObject({ resting: z.object({ oid: wire_id, cloid: cloid.nullish() }) }),
  z.strictObject({ filled: z.object({ oid: wire_id, cloid: cloid.nullish(), totalSz: positive_decimal, avgPx: positive_decimal }) }),
  z.strictObject({ error: z.string().min(1) }),
  z.enum(["waitingForFill", "waitingForTrigger"]),
]);
const cancel_status = z.union([z.literal("success"), z.strictObject({ error: z.string().min(1) })]);

type ReportedOrderState =
  | { kind: "resting"; exchange_order_id: string; echoed_cloid?: string }
  | { kind: "execution_summary"; exchange_order_id: string; total_quantity: string; average_price: string; echoed_cloid?: string }
  | { kind: "waiting_for_fill" | "waiting_for_trigger" }
  | { kind: "rejected"; error: string }
  | { kind: "unknown" };

type ExchangeReceipt =
  | { kind: "unresolved"; reason: "timeout" | "connection_lost" | "scope_mismatch" | "unrecognized_response";
      next_action: "reconcile_only" }
  | { kind: "order_reports"; reports: readonly { role: OrderRole; client_order_id: string; state: ReportedOrderState }[];
      next_action: "reconcile_only" }
  | { kind: "cancel_report"; state: "acknowledged" | "rejected"; error?: string; next_action: "reconcile_only" };

type Reply = { kind: "timeout" | "connection_lost" } | { kind: "response"; status: number; text: string };

function parse_order_report(value: unknown, requested_cloids: ReadonlySet<string>): ReportedOrderState {
  const result = order_status.safeParse(value);
  if (!result.success) return { kind: "unknown" };
  const status = result.data;
  if (status === "waitingForFill") return { kind: "waiting_for_fill" };
  if (status === "waitingForTrigger") return { kind: "waiting_for_trigger" };
  if ("error" in status) return { kind: "rejected", error: status.error };
  const { oid, cloid: echoed_cloid } = "resting" in status ? status.resting : status.filled;
  if (echoed_cloid && !requested_cloids.has(echoed_cloid)) return { kind: "unknown" };
  const identity = { exchange_order_id: oid, ...(echoed_cloid && { echoed_cloid }) };
  if ("resting" in status) return { kind: "resting", ...identity };
  return { kind: "execution_summary", ...identity, total_quantity: status.filled.totalSz, average_price: status.filled.avgPx };
}

function unresolved(reason: Extract<ExchangeReceipt, { kind: "unresolved" }>["reason"]): ExchangeReceipt {
  return { kind: "unresolved", reason, next_action: "reconcile_only" };
}

export function parse_submission_receipt(args: { prepared: PreparedAction; origin: AccountScope; reply: Reply }): ExchangeReceipt {
  const { prepared, origin, reply } = args;
  if (!is_same_account(prepared.account.scope, account_scope.parse(origin))) return unresolved("scope_mismatch");
  if (reply.kind !== "response") return unresolved(reply.kind);
  if (reply.status !== 200) return unresolved("unrecognized_response");
  try {
    const { response } = receipt.parse(parse_native_json(reply.text));
    const { statuses } = response.data;
    if (prepared.kind === "place" && response.type === "order" && statuses.length === prepared.orders.length) {
      // Status array slots are reports only. Reconciliation resolves the requested cloids independently.
      const requested_cloids = new Set(prepared.orders.map(({ wire }) => wire.c));
      const reports = prepared.orders.map(({ role, wire }, index) => ({ role, client_order_id: wire.c,
        state: parse_order_report(statuses[index], requested_cloids) }));
      return { kind: "order_reports", reports, next_action: "reconcile_only" };
    }
    if (prepared.kind === "cancel" && prepared.action.type === "cancel" && response.type === "cancel" && statuses.length === 1) {
      const result = cancel_status.parse(statuses[0]);
      return result === "success" ? { kind: "cancel_report", state: "acknowledged", next_action: "reconcile_only" }
        : { kind: "cancel_report", state: "rejected", error: result.error, next_action: "reconcile_only" };
    }
  } catch {
    return unresolved("unrecognized_response");
  }
  return unresolved("unrecognized_response");
}

export function unresolved_submission(attempt_ref: AttemptRef): Extract<SubmissionOutcome, { kind: "unresolved" }> {
  return { kind: "unresolved", attempt_ref, next_action: "reconcile_only", reason: "submission_unknown" };
}
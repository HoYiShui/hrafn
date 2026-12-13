import { z } from "zod";
import { demo_account } from "../../../contracts/session.js";
import { client_id, decimal_units, observation, parse_fill_history, parse_order_history, parse_order_response,
  parse_order_update, positive_decimal, side, symbol, type Observation } from "./native.js";
import { BackpackReconciliation, terminal_order_statuses } from "./reconciliation.js";
import { build_history_lookup, build_order_lookup } from "./requests.js";

export type BackpackOfflineReader = {
  network: "synthetic";
  account_ref: z.infer<typeof demo_account>;
  query(request: ReturnType<typeof build_order_lookup>): { status: number | null; body: string };
  updates?(): readonly string[];
};

export const placement_request = z.strictObject({ method: z.literal("POST"), path: z.literal("/api/v1/order"),
  instruction: z.literal("orderExecute"), body: z.strictObject({ orderType: z.literal("Market"), symbol, side,
    clientId: client_id, reduceOnly: z.boolean(), quantity: positive_decimal }) });
type Placement = z.output<typeof placement_request>["body"];
const page_size = 100;
const page_limit = 10;

export function read_backpack_observations(reader: BackpackOfflineReader, target: Placement, order_id?: string) {
  const account = reader.account_ref;
  const facts: Observation[] = [];
  const lookups: string[] = [];
  try {
    const selector = order_id === undefined ? { symbol: target.symbol, clientId: target.clientId } : { symbol: target.symbol, orderId: order_id };
    const { status, body } = reader.query(build_order_lookup(selector));
    const result = parse_order_response({ account_ref: account, source: "open", status, body });
    if (result.kind === "observed") facts.push(result.order);
    lookups.push(result.kind === "observed" ? "open" : "open_unknown");
  } catch { lookups.push("open_unavailable"); }
  for (const kind of ["orders", "fills"] as const) {
    try {
      for (let page = 0; page < page_limit; page++) {
        const request = build_history_lookup({ kind, symbol: target.symbol, limit: page_size, offset: page * page_size });
        const { status, body } = reader.query(request);
        if (status !== 200) { lookups.push(`${kind}_unavailable`); break; }
        const rows = kind === "orders" ? parse_order_history(account, body) : parse_fill_history(account, body);
        facts.push(...rows);
        if (rows.length < page_size) { lookups.push(kind); break; }
        if (page === page_limit - 1) lookups.push(`${kind}_truncated`);
      }
    } catch { lookups.push(`${kind}_unavailable`); }
  }
  try {
    for (const message of reader.updates?.() ?? []) {
      try { facts.push(...parse_order_update(account, message)); } catch { lookups.push("invalid_update"); }
    }
  } catch { lookups.push("updates_unavailable"); }
  return { facts, lookups };
}

export function merge_backpack_observations(input: { account_ref: string; target: Placement;
  previous: Observation[]; incoming: Observation[]; unassigned: Observation[]; receipt: Observation | null }) {
  const { account_ref, target, previous, incoming, unassigned, receipt } = input;
  const is_in_scope = (row: Observation) => row.account_ref === account_ref && row.symbol === target.symbol;
  const observations = [...previous, ...incoming].filter(is_in_scope);
  const parents = new Set(observations.filter(row => row.client_id === target.clientId).map(row => row.order_id));
  const scoped = [...previous, ...unassigned, ...incoming].filter(is_in_scope);
  const children = new Set(scoped.filter(row => row.kind === "order" && row.related_order_id !== null
    && parents.has(row.related_order_id)).map(row => row.order_id));
  const distinct = new Map<string, Observation>();
  for (const fact of scoped) {
    if (!parents.has(fact.order_id) && !children.has(fact.order_id)) continue;
    const normalized = observation.parse(fact);
    distinct.set(JSON.stringify(normalized), normalized);
  }
  const evidence = [...distinct.values()];
  const ledger = new BackpackReconciliation();
  ledger.record_observations(evidence);
  const result = ledger.find_placement({ account_ref, symbol: target.symbol, side: target.side, client_id: target.clientId });
  if (result.kind === "unknown") return { kind: "unknown", evidence } as const;
  const { order } = result;
  const total = decimal_units(target.quantity);
  const executed = order.executed_quantity === null ? null : decimal_units(order.executed_quantity);
  const rows = evidence.filter(row => row.kind === "order").filter(row => row.order_id === order.order_id);
  if (receipt !== null && (receipt.kind !== "order" || receipt.source.kind !== "execute"
    || receipt.order_id !== order.order_id || receipt.account_ref !== account_ref || receipt.symbol !== target.symbol
    || receipt.client_id !== target.clientId || receipt.side !== target.side
    || (receipt.status !== null && terminal_order_statuses.has(receipt.status)
      && receipt.status !== order.status))) return { kind: "unknown", evidence } as const;
  const is_terminal = order.status !== null && terminal_order_statuses.has(order.status);
  if (receipt?.executed_quantity != null && is_terminal) {
    const receipt_cumulative = decimal_units(receipt.executed_quantity);
    const conflicting_terminal_quantity = rows.some(row => {
      if (row.status !== order.status || row.executed_quantity === null) return false;
      const final_cumulative = decimal_units(row.executed_quantity);
      return receipt_cumulative > final_cumulative || (receipt.status === row.status && receipt_cumulative !== final_cumulative);
    });
    if (conflicting_terminal_quantity) return { kind: "unknown", evidence } as const;
  }
  if (receipt) rows.push(receipt);
  const conflicting_status = order.status === null && rows.some(row => row.status !== null && row.status !== "New");
  const conflicting_snapshot = rows.some(row => {
    if (row.quantity !== null && decimal_units(row.quantity) !== total) return true;
    if (row.reduce_only !== null && row.reduce_only !== target.reduceOnly) return true;
    if (row.status === "PartiallyFilled" && is_terminal && executed === 0n) return true;
    if (row.executed_quantity === null) return false;
    const cumulative = decimal_units(row.executed_quantity);
    if (cumulative > total) return true;
    if (row.status === "Filled") return cumulative !== total;
    if (row.status === "Cancelled" || row.status === "Expired") return cumulative !== executed;
    return row.status === "PartiallyFilled" && (cumulative === 0n || cumulative >= total);
  });
  if (conflicting_snapshot
    || order.unresolved_trade_ids.length > 0 || conflicting_status
    || (executed !== null && (executed > total || (order.status === "Filled" && executed !== total)
      || (order.status === "PartiallyFilled" && (executed === 0n || executed === total))))) {
    return { kind: "unknown", evidence } as const;
  }
  const protection = ledger.get_protection({ account_ref, symbol: target.symbol, order_id: order.order_id }, receipt);
  return { kind: "observed", evidence, order, protection } as const;
}

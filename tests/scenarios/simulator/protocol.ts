import { z } from "zod";
import { simulator_trade } from "../../../src/adapters/exchanges/simulator/protocol.js";

export const loopback = "127.0.0.1";

export const order_ref = z.strictObject({
  account_id: z.string().regex(/^sim-[a-z0-9-]{1,64}$/),
  client_order_id: z.string().regex(/^synthetic-[a-z0-9-]{1,64}$/),
});
export type SimOrderRef = z.infer<typeof order_ref>;

const quantity = z.string().refine(value => /^\d{1,80}(?:\.\d{1,80})?$/.test(value), { abort: true });
const positive_decimal = quantity.refine(value => /[1-9]/.test(value));

export function quantity_units(value: string): bigint {
  const [whole, fraction = ""] = value.split(".");
  return BigInt(`${whole}${fraction.padEnd(80, "0")}`);
}

export function format_units(units: bigint): string {
  const digits = units.toString().padStart(81, "0");
  const whole = digits.slice(0, -80);
  const fraction = digits.slice(-80).replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : whole;
}

const submit_base = order_ref.extend({ quantity: positive_decimal, trade: simulator_trade.optional() });
export const submission = z.discriminatedUnion("fault", [
  submit_base.extend({ fault: z.enum(["normal", "drop_reply", "defer_acceptance", "hide_filled_history"]) }),
  submit_base.extend({
    fault: z.enum(["partial_fill", "fail_protection"]),
    fill_quantities: z.tuple([positive_decimal, positive_decimal]),
  }),
]).refine(value => !("fill_quantities" in value) ||
  quantity_units(value.fill_quantities[0]) + quantity_units(value.fill_quantities[1]) < quantity_units(value.quantity));
export type Submission = z.infer<typeof submission>;

const timestamp = z.int().nonnegative();
const id = z.int().positive();
const token = z.uuid();

export const order = order_ref.extend({
  order_id: id,
  accepted_at_ms: timestamp,
  status: z.enum(["open", "partially_filled", "filled", "cancelled"]),
  quantity: positive_decimal,
  cumulative_filled: quantity,
  remaining_quantity: quantity,
  protection: z.enum(["not_requested", "failed"]),
});
export type Order = z.infer<typeof order>;

export const fill = z.strictObject({
  fill_id: z.string(), quantity: positive_decimal, price: positive_decimal, executed_at_ms: timestamp,
});
export type Fill = z.infer<typeof fill>;

export const submission_reply = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("pending") }),
  z.strictObject({ kind: z.literal("accepted"), order_id: id, duplicate: z.boolean() }),
]);

export const history = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("unknown"), observed_at_ms: timestamp }),
  z.strictObject({
    kind: z.literal("found"), observed_at_ms: timestamp, visible_at_ms: timestamp, order, fills: z.array(fill),
  }),
]);
export type History = z.infer<typeof history>;

const event_ref = order_ref.extend({ event_id: z.string(), order_id: id });
export const events = z.array(z.discriminatedUnion("kind", [
  event_ref.extend({ kind: z.literal("order_snapshot"), revision: id, order }),
  event_ref.extend({ kind: z.literal("fill"), fill }),
]));
export type Event = z.infer<typeof events>[number];

export type Access<S extends "send" | "read"> = Readonly<{ scope: S; port: number; token: string }>;

export const credentials = z.strictObject({ send_token: token, read_token: token })
  .refine(value => value.send_token !== value.read_token);
export const ready = z.strictObject({ kind: z.literal("ready"), port: z.int().min(1).max(65_535) });

export const receipt = z.strictObject({
  receipt_id: id, request: submission, received_at_ms: timestamp,
  reply_dropped: z.boolean(), peer_closed_at_ms: timestamp.nullable(),
});
export const stored_submission = z.strictObject({ first_receipt_id: id, request: submission });
export const stored_order = order.extend({ visible_at_ms: timestamp.nullable() });
export const stored_fill = fill.extend({ order_id: id });
export const ledger_snapshot = z.strictObject({
  receipts: z.array(receipt), submissions: z.array(stored_submission),
  orders: z.array(stored_order), fills: z.array(stored_fill),
});

export const order_update = z.strictObject({ revision: id, order, fill_id: fill.shape.fill_id.nullable() });
type OrderUpdate = z.infer<typeof order_update>;

export const next_fill = z.strictObject({ sequence: id, quantity: positive_decimal });
export type NextFill = z.infer<typeof next_fill>;

export const control_command = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("inspect"), request_id: id }),
  z.strictObject({ kind: z.literal("release"), request_id: id, ref: order_ref }),
  z.strictObject({ kind: z.literal("fill_next"), request_id: id, ref: order_ref, next: next_fill }),
  z.strictObject({ kind: z.literal("cancel_remaining"), request_id: id, ref: order_ref }),
]);
export type ControlCommand = z.infer<typeof control_command>;
const control_error = z.enum([
  "missing", "closed", "unexpected_sequence", "quantity_conflict", "excess_quantity", "insufficient_account_capacity",
]);
export const control_reply = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("inspected"), request_id: id, snapshot: ledger_snapshot }),
  z.strictObject({ kind: z.literal("released"), request_id: id }),
  z.strictObject({ kind: z.literal("missing"), request_id: id }),
  z.strictObject({ kind: z.literal("fill_recorded"), request_id: id, fill }),
  z.strictObject({ kind: z.literal("remaining_cancelled"), request_id: id, order }),
  z.strictObject({ kind: z.literal("control_rejected"), request_id: id, reason: control_error }),
]);
export type ControlReply = z.infer<typeof control_reply>;
export type ControlError = z.infer<typeof control_error>;

export function is_open_order_for_tests(order: Order) {
  return order.status === "open" || order.status === "partially_filled";
}

export function get_order_after_fill_for_tests(order: Order, quantity: string): Order | undefined {
  const filled = quantity_units(quantity);
  const remaining = quantity_units(order.remaining_quantity) - filled;
  if (remaining < 0n) return;
  return {
    ...order,
    status: remaining === 0n ? "filled" : "partially_filled",
    cumulative_filled: format_units(quantity_units(order.cumulative_filled) + filled),
    remaining_quantity: format_units(remaining),
  };
}

export function get_execution_for_tests(request: Submission) {
  if ("fill_quantities" in request) {
    const filled = quantity_units(request.fill_quantities[0]) + quantity_units(request.fill_quantities[1]);
    return {
      status: "partially_filled",
      cumulative_filled: format_units(filled),
      remaining_quantity: format_units(quantity_units(request.quantity) - filled),
      protection: request.fault === "fail_protection" ? "failed" : "not_requested",
      fills: request.fill_quantities,
    } satisfies Pick<Order, "status" | "cumulative_filled" | "remaining_quantity" | "protection"> & { fills: string[] };
  }
  const filled = request.fault === "hide_filled_history";
  return {
    status: filled ? "filled" : "open",
    cumulative_filled: filled ? request.quantity : "0",
    remaining_quantity: filled ? "0" : request.quantity,
    protection: "not_requested",
    fills: filled ? [request.quantity] : [],
  } satisfies Pick<Order, "status" | "cumulative_filled" | "remaining_quantity" | "protection"> & { fills: string[] };
}

export function get_initial_order_revision_for_tests(initial: Order) {
  return initial.status === "partially_filled" ? 2 : 1;
}

export function list_order_events_for_tests(initial: Order, fills: Fill[], updates: OrderUpdate[]): Event[] {
  const { account_id, client_order_id, order_id } = initial;
  const ref = { account_id, client_order_id, order_id };
  const initial_revision = get_initial_order_revision_for_tests(initial);
  const initial_fill_count = initial.status === "partially_filled" ? 2 : Number(initial.status === "filled");
  const fill_events = fills.map(fill => ({ ...ref, event_id: fill.fill_id, kind: "fill", fill } satisfies Event));
  const [first, second] = fill_events.slice(0, initial_fill_count);
  const snapshot: Event = {
    ...ref, kind: "order_snapshot", event_id: `${order_id}-snapshot-${initial_revision}`,
    revision: initial_revision, order: initial,
  };
  const replay: Event[] = [snapshot];
  if (first && second) {
    const old: Event = {
      ...snapshot, event_id: `${order_id}-snapshot-1`, revision: 1,
      order: { ...initial, status: "open", cumulative_filled: "0", remaining_quantity: initial.quantity, protection: "not_requested" },
    };
    replay.push(second, snapshot, old, first, second, first);
  } else if (first) {
    replay.push(first);
  }
  const by_fill_id = new Map(fill_events.slice(initial_fill_count).map(event => [event.fill.fill_id, event]));
  for (const update of updates) {
    if (update.fill_id !== null) {
      const event = by_fill_id.get(update.fill_id);
      if (event === undefined) throw new Error("Missing simulator fill for order update");
      replay.push(event);
    }
    replay.push({ ...snapshot, event_id: `${order_id}-snapshot-${update.revision}`, revision: update.revision, order: update.order });
  }
  return replay;
}

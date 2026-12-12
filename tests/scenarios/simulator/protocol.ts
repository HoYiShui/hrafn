import { z } from "zod";

export const loopback = "127.0.0.1";

export const order_ref = z.strictObject({
  account_id: z.string().regex(/^sim-[a-z0-9-]{1,64}$/),
  client_order_id: z.string().regex(/^synthetic-[a-z0-9-]{1,64}$/),
});
export type SimOrderRef = z.infer<typeof order_ref>;

const quantity = z.string().refine(value => /^\d{1,80}(?:\.\d{1,80})?$/.test(value), { abort: true });
const positive_decimal = quantity.refine(value => /[1-9]/.test(value));

function quantity_units(value: string): bigint {
  const [whole, fraction = ""] = value.split(".");
  return BigInt(`${whole}${fraction.padEnd(80, "0")}`);
}

function format_units(units: bigint): string {
  const digits = units.toString().padStart(81, "0");
  const whole = digits.slice(0, -80);
  const fraction = digits.slice(-80).replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : whole;
}

const submit_base = order_ref.extend({ quantity: positive_decimal });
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
  status: z.enum(["open", "partially_filled", "filled"]),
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

export const control_command = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("inspect"), request_id: id }),
  z.strictObject({ kind: z.literal("release"), request_id: id, ref: order_ref }),
]);
export type ControlCommand = z.infer<typeof control_command>;
export const control_reply = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("inspected"), request_id: id, snapshot: ledger_snapshot }),
  z.strictObject({ kind: z.literal("released"), request_id: id }),
  z.strictObject({ kind: z.literal("missing"), request_id: id }),
]);
export type ControlReply = z.infer<typeof control_reply>;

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

export function list_order_events_for_tests(fact: Order, fills: Fill[]): Event[] {
  const { account_id, client_order_id, order_id } = fact;
  const ref = { account_id, client_order_id, order_id };
  const snapshot: Event = { ...ref, kind: "order_snapshot", event_id: `${order_id}-snapshot-1`, revision: 1, order: fact };
  const [first, second] = fills.map(item => ({ ...ref, event_id: item.fill_id, kind: "fill", fill: item } satisfies Event));
  if (first && second) {
    const latest: Event = { ...snapshot, event_id: `${order_id}-snapshot-2`, revision: 2 };
    const old: Event = {
      ...snapshot,
      order: { ...fact, status: "open", cumulative_filled: "0", remaining_quantity: fact.quantity, protection: "not_requested" },
    };
    return [latest, second, latest, old, first, second, first];
  }
  return first ? [snapshot, first] : [snapshot];
}

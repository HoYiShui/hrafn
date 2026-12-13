import { z } from "zod";

export const simulator_host = "127.0.0.1";
export const simulator_port = z.int().min(1).max(65_535);
export const simulator_token = z.uuid();
export const simulator_fault = z.enum([
  "normal", "drop_reply", "defer_acceptance", "hide_filled_history", "partial_fill", "fail_protection",
]);

export const order_ref = z.strictObject({
  account_id: z.string().regex(/^sim-[a-z0-9-]{1,64}$/),
  client_order_id: z.string().regex(/^synthetic-[a-z0-9-]{1,64}$/),
});
export type SimOrderRef = z.infer<typeof order_ref>;

const decimal = z.string().refine(value => /^\d{1,80}(?:\.\d{1,80})?$/.test(value), { abort: true });
const positive_decimal = decimal.refine(value => /[1-9]/.test(value));
export const simulator_fill_quantities = z.tuple([positive_decimal, positive_decimal]);

function quantity_units(value: string): bigint {
  const [whole, fraction = ""] = value.split(".");
  return BigInt(`${whole}${fraction.padEnd(80, "0")}`);
}

const market = z.enum(["BTC", "ETH", "SOL"]);
export const simulator_trade = z.strictObject({
  market,
  side: z.enum(["buy", "sell"]),
  position_effect: z.enum(["increase", "reduce"]),
});

const submit_base = order_ref.extend({ quantity: positive_decimal, trade: simulator_trade.optional() });
export const submission = z.discriminatedUnion("fault", [
  submit_base.extend({ fault: simulator_fault.exclude(["partial_fill", "fail_protection"]) }),
  submit_base.extend({
    fault: simulator_fault.extract(["partial_fill", "fail_protection"]),
    fill_quantities: simulator_fill_quantities,
  }),
]).refine(value => !("fill_quantities" in value) ||
  quantity_units(value.fill_quantities[0]) + quantity_units(value.fill_quantities[1]) < quantity_units(value.quantity));
export type Submission = z.infer<typeof submission>;

const timestamp = z.int().nonnegative();
export const simulator_account_id = z.enum(["sim-demo-empty", "sim-demo-open"]);
const positions = z.array(z.strictObject({ market, side: z.enum(["long", "short"]), quantity: decimal }));
export const simulator_collateral_per_unit = { BTC: 50_000n, ETH: 2_500n, SOL: 100n };
const order_impact = z.strictObject({
  client_order_id: order_ref.shape.client_order_id,
  accepted_at_ms: timestamp,
  trade: simulator_trade,
  cumulative_filled: decimal,
  remaining_quantity: decimal,
  collateral: decimal,
});
export const simulator_order_impacts = z.array(order_impact)
  .refine(entries => new Set(entries.map(entry => entry.client_order_id)).size === entries.length);
export const simulator_account = z.strictObject({
  account_id: z.string(),
  observed_at_ms: timestamp,
  positions,
  open_orders: z.array(z.strictObject({ exchange_order_id: z.string().regex(/^[1-9]\d{0,15}$/),
    market, side: simulator_trade.shape.side, remaining_quantity: positive_decimal })).optional(),
  margin: z.strictObject({
    kind: z.literal("known"),
    value: z.strictObject({ asset: z.literal("USDC"), available: decimal }),
  }),
  execution: z.strictObject({
    frozen: z.boolean(),
    combination: z.literal("independent"),
    reducible: positions,
    accounted_attempt_refs: z.array(z.uuid()),
    order_impacts: simulator_order_impacts.optional(),
  }),
});
export type SimulatorAccount = z.infer<typeof simulator_account>;

const id = z.int().positive();
const order = order_ref.extend({
  order_id: id,
  accepted_at_ms: timestamp,
  status: z.enum(["open", "partially_filled", "filled", "cancelled"]),
  quantity: positive_decimal,
  cumulative_filled: decimal,
  remaining_quantity: decimal,
  protection: z.enum(["not_requested", "failed"]),
});
const fill = z.strictObject({
  fill_id: z.string(),
  quantity: positive_decimal,
  price: positive_decimal,
  executed_at_ms: timestamp,
});

export const submission_reply = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("pending") }),
  z.strictObject({ kind: z.literal("accepted"), order_id: id, duplicate: z.boolean() }),
]);

export const submission_capacity_error_body = z.strictObject({});
export const submission_rejection = z.strictObject({
  kind: z.literal("rejected"), reason: z.literal("insufficient_account_capacity"), http_status: z.literal(422),
});
export const submission_result = z.union([submission_reply, submission_rejection, z.strictObject({ kind: z.literal("unknown") })]);
export type SubmissionResult = z.infer<typeof submission_result>;

const order_observation = z.strictObject({ kind: z.literal("found"), observed_at_ms: timestamp, order });
export const found_history = order_observation.extend({ visible_at_ms: timestamp, fills: z.array(fill) });
export const history = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("unknown"), observed_at_ms: timestamp }),
  found_history,
]);
export type History = z.infer<typeof history>;

const event_ref = order_ref.extend({ event_id: z.string().min(1), order_id: id });
export const published_order_snapshot = order_observation.extend({ revision: id });
export const fill_event = event_ref.extend({ kind: z.literal("fill"), fill });
const order_events = z.array(z.discriminatedUnion("kind", [
  event_ref.extend({ kind: z.literal("order_snapshot"), revision: id, order }),
  fill_event,
]));
export const event_batch = z.strictObject({ observed_at_ms: timestamp, events: order_events });
export type EventBatch = z.infer<typeof event_batch>;

export function has_event_order_ref(ref: SimOrderRef, events: EventBatch["events"]): boolean {
  const order_id = events[0]?.order_id;
  return events.every(event => event.account_id === ref.account_id && event.client_order_id === ref.client_order_id
    && event.order_id === order_id && (event.kind === "fill" || (event.order.order_id === order_id
      && event.order.account_id === ref.account_id && event.order.client_order_id === ref.client_order_id)));
}

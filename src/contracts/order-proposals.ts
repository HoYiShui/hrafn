import { z } from "zod";
import { decision_plan } from "./decision-plan.js";
import { parse_decimal_string, parse_revision } from "./parsers.js";
import type { AccountRef, BindingRef, ContextRecordRef, DecimalString, OrderIntent, OrderRef, Revision,
  SystemVersionRef } from "./protocols.js";

function uuid_ref<Ref extends string>() {
  return z.uuid().pipe(z.custom<Ref>(value => z.uuid().safeParse(value).success));
}

const decimal = z.string().regex(/^\d{1,64}(?:\.\d{1,64})?$/u);
const decimal_string = z.custom<DecimalString>(value => parse_decimal_string(value).kind === "ok");
const source_version = z.strictObject({ record_ref: uuid_ref<ContextRecordRef>(),
  revision: z.int().positive().pipe(z.custom<Revision>(value => parse_revision(value).kind === "ok")) });

export const order_decision = z.enum(["approve", "reject", "defer"]);
export const binding_account = z.union([z.enum(["demo-empty", "demo-open"]), z.uuid()]);
const field = z.string().trim().min(1).max(160).refine(text => !/[\x00-\x1f\x7f]/u.test(text) && text.isWellFormed());
const nonzero = decimal.refine(text => /[1-9]/u.test(text));
const positive = nonzero.pipe(decimal_string);
const ratio = nonzero.refine(text => /^(?:0+\.[0-9]+|0*1(?:\.0+)?)$/u.test(text)).pipe(decimal_string);
const quantity = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("absolute"), quantity: positive, unit: field }),
  z.strictObject({ kind: z.literal("proportion"), ratio, basis: source_version, basis_description: field, rounding_policy: field }),
]);
const market = z.strictObject({ kind: z.literal("market") });
const trigger_basis = z.enum(["mark", "last", "index"]);
const method = z.discriminatedUnion("kind", [market,
  z.strictObject({ kind: z.literal("limit"), price: positive, time_in_force: z.enum(["GTC", "IOC", "FOK"]) }),
  z.strictObject({ kind: z.literal("trigger"), trigger_price: positive, trigger_basis,
    execution: z.discriminatedUnion("kind", [market, z.strictObject({ kind: z.literal("limit"), price: positive })]) }),
]);
const protection = z.strictObject({ purpose: z.enum(["take_profit", "stop_loss"]),
  trigger_price: positive, trigger_basis, quantity, limit_price: positive.optional() });
const account = { account_ref: binding_account.pipe(z.custom<AccountRef>(value => binding_account.safeParse(value).success)),
  binding_ref: uuid_ref<BindingRef>() };
export const order_intent = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("place"), ...account, system_version_ref: uuid_ref<SystemVersionRef>(), market: field,
    side: z.enum(["buy", "sell"]), position_effect: z.enum(["increase", "reduce"]), quantity, method,
    protections: z.array(protection).max(2).refine(values => new Set(values.map(value => value.purpose)).size === values.length),
    account_impact: field, decision_plan: decision_plan.optional() }),
  z.strictObject({ action: z.literal("cancel"), ...account, order_ref: uuid_ref<OrderRef>(), reason: field }),
]) satisfies z.ZodType<OrderIntent>;
export const review_order_plan = order_intent.options[0].omit({ action: true, account_ref: true, binding_ref: true });
export const model_order_intent = z.discriminatedUnion("action", [
  order_intent.options[0].omit({ account_ref: true, binding_ref: true }),
  order_intent.options[1].omit({ account_ref: true, binding_ref: true }),
]);
const item_refs = z.array(z.uuid()).min(1).max(8).refine(ids => new Set(ids).size === ids.length);
const orders = z.array(order_intent).min(1).max(8);
export const order_proposal = z.strictObject({ kind: z.literal("order"), items: orders });
export const order_confirmation = z.strictObject({ kind: z.literal("record_order_confirmation"), args: z.strictObject({
  view_ref: z.uuid(), item_refs, decision: order_decision,
}) });
const replacement = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("replace"), old_item_refs: item_refs, new_items: orders }),
  z.strictObject({ kind: z.literal("remove"), old_item_refs: item_refs }),
]);
export const order_replacement = z.strictObject({ kind: z.literal("replace_proposal_items"), args: z.strictObject({
  proposal_ref: z.uuid(), expected_view_ref: z.uuid(), replacements: z.array(replacement).min(1).max(8),
  retained_item_refs: z.array(z.uuid()).max(8),
}) });
export const order_view_request = z.strictObject({ session_ref: z.uuid(), view_ref: z.uuid() });
export const order_publication = z.strictObject({ state: z.literal("presented"), text: z.string(),
  proposal_ref: z.uuid(), revision: z.int().positive(), approve: order_confirmation });
export const order_receipt = z.strictObject({ state: z.enum(["approved", "rejected", "deferred"]), proposal_ref: z.uuid(),
  view_ref: z.uuid(), item_refs, decision_ref: z.uuid(), text: z.string() });
export type OrderIntentFields = z.infer<typeof order_intent>;
export type OrderSelection = z.infer<typeof order_confirmation>["args"];
export type OrderReplacement = z.infer<typeof order_replacement>["args"];

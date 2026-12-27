import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { telegram_target } from "../adapters/telegram/protocol.js";
import type { SessionTool } from "../contracts/conversation.js";
import { order_intent, type model_order_intent, type OrderIntentFields, type OrderReplacement } from "../contracts/order-proposals.js";
import type { ModelCallRef } from "../contracts/protocols.js";
import type { SessionInput } from "../contracts/session.js";
import { get_input_memory_failure, get_session_input, prior_user_discussion } from "../context/conversation.js";
import type { RunClaim } from "../runtime/run_lifecycle.js";
import { unresolved_session_text } from "../runtime/session-queue.js";
import { get_exchange_account_ownership } from "../store/exchange-ownership.js";
import { present_order_proposal, record_order_confirmation, replace_order_proposal_items } from "../trading/order-proposals.js";
import { enqueue_proposal_message, read_proposal_view } from "../trading/proposal-views.js";
import { record_order_choices } from "./order-choices.js";
import { get_model_order_approval_refusal, has_later_user_text } from "./order-feedback.js";
import type { SessionOrigin } from "./session-effects.js";

export type OrderTool = Extract<SessionTool, { tool_name: "get_proposal_view" | "create_proposal"
  | "replace_proposal_items" | "record_order_confirmation" }>;
type OrderWrite = Exclude<OrderTool, { tool_name: "get_proposal_view" }>;
export type OrderToolBinding = { claim: RunClaim; model_call_ref: ModelCallRef; snapshot: unknown; finish: boolean };

function get_model_order_input(db: DatabaseSync, input: SessionInput, snapshot: unknown) {
  const saved = z.object({ inputs: z.array(z.looseObject({ input_ref: z.uuid(), active: z.boolean() })) }).safeParse(snapshot);
  const original = get_session_input(db, input.scope_ref, input.input_ref);
  if (!saved.success || original.kind !== "user_message") return null;
  const active = saved.data.inputs.filter(value => value.active);
  if (active.length !== 1) return null;
  const expected = JSON.parse(JSON.stringify({ ...original, active: true }));
  if (isDeepStrictEqual(active[0], expected)) return original;
  // Older Core requests predate speaker fields and the history projection marker.
  const legacy = z.object({ context: z.looseObject({ history_projection: z.never().optional() }) }).safeParse(snapshot);
  if (!legacy.success) return null;
  const { actor: _actor, channel: _channel, ...legacy_input } = original;
  return isDeepStrictEqual(active[0], JSON.parse(JSON.stringify({ ...legacy_input, active: true }))) ? original : null;
}

function is_order_view_referenced(original: NonNullable<ReturnType<typeof get_model_order_input>>, view_ref: string) {
  if (original.proposal_reply?.view_ref === view_ref) return true;
  return original.text.match(/\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/giu)
    ?.some(ref => ref.toLowerCase() === view_ref.toLowerCase()) ?? false;
}

function get_clarifications_for_replacement(db: DatabaseSync, input: SessionInput, proposal_ref: string,
  affected: string[], refs: string[]) {
  if (new Set(refs).size !== refs.length) return null;
  const read = db.prepare(`SELECT e.clarification_json FROM inbox_events a JOIN inbox_events e ON ${prior_user_discussion}
    WHERE a.id=? AND e.id=? AND e.semantic_status='needs_clarification' AND e.needs_clarification=1`);
  const target = z.discriminatedUnion("kind", [z.object({ kind: z.literal("proposal"), proposal_ref: z.uuid() }),
    z.object({ kind: z.literal("item"), item_ref: z.uuid() })]);
  const closure = z.object({ kind: z.literal("blocking_clarification"), targets: z.array(target).min(1) });
  for (const ref of refs) {
    const row = read.get(input.input_ref, ref);
    const prior = row && closure.safeParse(JSON.parse(z.string().parse(row.clarification_json)));
    if (!prior?.success || prior.data.targets.some(target => target.kind === "proposal"
      ? target.proposal_ref !== proposal_ref : !affected.includes(target.item_ref))) return null;
  }
  const earlier = db.prepare(`SELECT 1 FROM inbox_events e WHERE e.scope_id=? AND e.seq<? AND e.kind='user_message'
    AND ${unresolved_session_text} AND e.id NOT IN (SELECT value FROM json_each(?)) LIMIT 1`)
    .get(input.scope_ref, input.seq, JSON.stringify(refs));
  return earlier ? null : refs;
}

export const session_target = z.union([telegram_target, z.strictObject({ channel: z.literal("http") })]);

export function get_order_display_target(db: DatabaseSync, session_ref: string) {
  const row = db.prepare("SELECT route_json FROM trading_sessions WHERE id=?").get(session_ref);
  return session_target.parse(JSON.parse(z.string().parse(row?.route_json)));
}

function record_order_tool_message(db: DatabaseSync, origin: SessionOrigin, request: OrderWrite, text: string,
  view_ref?: string, item_refs?: readonly string[]) {
  const { input, target } = origin;
  const { host } = request;
  const { channel, input_ref, now, session_ref } = input;
  const destination = view_ref ? get_order_display_target(db, session_ref) : target;
  const message_ref = enqueue_proposal_message(db, input, destination, `${channel}:reply:${input_ref}`,
    text, view_ref, item_refs?.map((_, index) => String(index + 1)));
  const progress = { kind: "session", result: { session_ref }, message_ref, tool_call_ref: host.tool_call_ref, outcome: { kind: "reply" } };
  const changed = db.prepare(`UPDATE inbox_events SET semantic_status='processed',processed_at=max(received_at,?),processing_json=?
    WHERE id=? AND scope_id=? AND run_id=? AND semantic_status='pending' AND processing_json IS NULL`)
    .run(now, JSON.stringify(progress), input_ref, input.scope_ref, host.run_ref);
  if (changed.changes !== 1) throw new Error("Order input progress changed");
  return message_ref;
}

const order_target = order_intent.options[0].pick({ account_ref: true, binding_ref: true });
type OrderTarget = z.output<typeof order_target>;

function bind_order_items(db: DatabaseSync, target: OrderTarget | undefined,
  items: readonly { intent: z.output<typeof model_order_intent> | OrderIntentFields }[]) {
  if (!target) return null;
  const intents = items.map(({ intent }) => {
    // Saved legacy calls can repeat their original binding on standalone accounts. Core still supplies the target.
    if ("account_ref" in intent && (intent.account_ref !== target.account_ref || intent.binding_ref !== target.binding_ref
      || get_exchange_account_ownership(db, target.account_ref))) return null;
    return order_intent.parse({ ...intent, ...target });
  });
  return intents.every(intent => intent !== null) ? intents : null;
}

export function apply_order_tool(db: DatabaseSync, origin: SessionOrigin, request: OrderTool, binding: OrderToolBinding) {
  const { input } = origin;
  if (request.tool_name === "get_proposal_view") {
    const view = read_proposal_view(db, input.session_ref, request.args.view_ref);
    return view ? { context_json: JSON.stringify(view) } : null;
  }
  if (origin.kind !== "user" || !binding.finish || get_input_memory_failure(db, input.input_ref)) return null;
  const original = get_model_order_input(db, input, binding.snapshot);
  if (!original) return null;
  if (request.tool_name === "record_order_confirmation") {
    if (input.channel !== "http") return null;
    const { args } = request;
    const choices = "choices" in args ? args.choices : [args];
    if (!choices.every(choice => is_order_view_referenced(original, choice.view_ref))) return null;
    const approvals = choices.flatMap(choice => choice.decision === "approve" ? choice.item_refs : []);
    const refusal = approvals.length ? get_model_order_approval_refusal(db, input, approvals, binding) : undefined;
    const result = "choices" in args ? record_order_choices(db, input, args.choices, refusal)
      : record_order_confirmation(db, input, args, { ...(refusal && { refusal }),
        request_id: JSON.stringify(["session_tool", input.input_ref, args.view_ref]) });
    if (!result || (!("choices" in result) && !result.decision_ref)) return null;
    return { ...result, message_ref: record_order_tool_message(db, origin, request, result.text) };
  }
  if (has_later_user_text(db, input)) return null;
  const target = order_target.optional().parse(db.prepare(`SELECT account_id account_ref,id binding_ref FROM account_bindings
    WHERE session_id=? AND status='active' AND closed_at IS NULL`).get(input.session_ref));
  if (request.tool_name === "create_proposal") {
    const intents = bind_order_items(db, target, request.args.items);
    if (!intents) return null;
    const result = present_order_proposal(db, input, intents);
    if (result.state !== "presented") return null;
    const { actionable_item_refs: _actionable_item_refs, ...display } = result;
    return { ...display, closures: [], message_ref: record_order_tool_message(db, origin, request, display.text,
      display.approve.args.view_ref, display.approve.args.item_refs) };
  }
  const { args } = request;
  if (!is_order_view_referenced(original, args.expected_view_ref)) return null;
  const affected_item_refs = args.replacements.flatMap(group => group.old_item_refs);
  const refs = get_clarifications_for_replacement(db, input, args.proposal_ref, affected_item_refs, args.resolves_clarification_refs ?? []);
  if (!refs) return null;
  const replacements: OrderReplacement["replacements"] = [];
  for (const group of args.replacements) {
    if (group.kind === "remove") replacements.push(group);
    else {
      const intents = bind_order_items(db, target, group.new_items);
      if (!intents) return null;
      replacements.push({ ...group, new_items: intents });
    }
  }
  const result = replace_order_proposal_items(db, input, { ...args, replacements });
  if (result.state !== "presented") return null;
  const { actionable_item_refs: _actionable_item_refs, ...display } = result;
  const { view_ref, item_refs } = display.approve.args;
  const resolution = { kind: "business_effect", tool_call_ref: request.host.tool_call_ref,
    proposal_ref: result.proposal_ref, view_ref, affected_item_refs };
  const close = db.prepare(`UPDATE inbox_events SET semantic_status='resolved',needs_clarification=0,resolved_by_event_id=?,
    resolution_json=?,resolved_at=?,processed_at=max(received_at,?) WHERE id=? AND semantic_status='needs_clarification'`);
  const closures = refs.map(clarification_ref => {
    const changed = close.run(input.input_ref, JSON.stringify(resolution), input.now, input.now, clarification_ref);
    if (changed.changes !== 1) throw new Error("Proposal clarification changed");
    return { clarification_ref, resolved_by_input_ref: input.input_ref };
  });
  return { ...display, closures, message_ref: record_order_tool_message(db, origin, request, display.text, view_ref, item_refs) };
}

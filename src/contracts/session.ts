import type { TestnetGrants } from "./hl-testnet.js";
import { z } from "zod";
import { decimal } from "./facts.js";
import { binding_account, order_confirmation, order_decision, order_proposal, order_publication, order_receipt, order_replacement } from "./order-proposals.js";
export { binding_account } from "./order-proposals.js";
import { context_command, type ContextResult } from "./evidence.js";
import { note as field, timer_intent, watch_command, type WatchResult } from "./watch.js";

export const create_session = z.strictObject({ name: field });
export const demo_account = z.enum(["demo-empty", "demo-open"]);
export const system_content = z.strictObject({ trading_logic: field, entry_exit_conditions: field, position_management: field });
const arrangement = z.strictObject({ judgment: field, capital: field, risk: field });
const episode_refs = z.array(z.uuid()).min(1).max(10).refine(ids => new Set(ids).size === ids.length);
export const session_draft = z.discriminatedUnion("kind", [
  timer_intent.extend({ kind: z.literal("discussion_timer") }),
  z.strictObject({ kind: z.literal("system_version"), content: system_content,
    completed_episode_refs: episode_refs.optional(), arrangement: arrangement.optional() }),
  z.strictObject({ kind: z.literal("arrangement"), arrangement }),
  z.strictObject({ kind: z.literal("account_bind"), account_ref: binding_account }),
  z.strictObject({ kind: z.literal("account_unbind"), binding_ref: z.uuid() }),
]);
export const decision = order_decision;
const selection = { view_ref: z.uuid(), decision };
export const session_confirmation = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("record_timer_confirmation"), args: z.strictObject({ ...selection,
    item_refs: z.tuple([z.uuid()]) }) }),
  z.strictObject({ kind: z.literal("record_system_confirmation"), args: z.strictObject({ ...selection,
    items: z.array(z.strictObject({ kind: z.enum(["system_version", "arrangement"]), item_ref: z.uuid() })).min(1).max(2) }) }),
  z.strictObject({ kind: z.literal("record_binding_confirmation"), args: z.strictObject({ ...selection,
    item_refs: z.tuple([z.uuid()]) }) }),
]);
export const withdraw_text = z.strictObject({ kind: z.literal("withdraw_text"), input_ref: z.uuid() });
export const replay_mark = z.strictObject({ kind: z.literal("replay_mark"), as_of_ms: z.int().min(1_000_000_000_000).max(9_999_999_999_999),
  text: z.string().min(1), fills: z.array(z.strictObject({ market: z.enum(["BTC", "ETH", "SOL"]), trade_id: field,
    event_at_ms: z.int().nonnegative(), acquired_at_ms: z.int().nonnegative(), delta: decimal })).max(256).optional() });
const recap_ref = z.uuid().toLowerCase();
export const read_recap = z.union([
  z.strictObject({ kind: z.literal("read_recap"), episode_ref: recap_ref.optional() }),
  z.strictObject({ kind: z.literal("read_recap"), episode_refs: z.array(recap_ref).min(2).max(10)
    .refine(refs => new Set(refs).size === refs.length) }),
]);
export type ReadRecap = z.infer<typeof read_recap>;
export const session_command = z.union([session_draft, session_confirmation, order_proposal, order_confirmation, order_replacement, withdraw_text, withdraw_text.extend({ kind: z.literal("finish_text") }),
  watch_command, context_command, replay_mark, read_recap]);
export type RecapResult = { text: string } & (
  | { state: "recap_available"; episode_ref: string; record_ref: string }
  | { state: "recap_pending"; episode_ref: string; progress: "queued" | "running" }
  | { state: "recap_unavailable"; reason: "no_ended_episode" | "episode_not_found" }
  | { state: "recap_unavailable"; reason: "episode_ongoing" | "not_generated" | "no_verified_recap"; episode_ref: string }
);
export type CombinedRecapResult = { state: "recap_combined"; recaps: RecapResult[]; text: string; text_omitted: boolean };
export type SessionDraft = z.infer<typeof session_draft>;
export type SessionConfirmation = z.infer<typeof session_confirmation>;
export type SessionCommand = z.infer<typeof session_command>;
export type Session = { session_ref: string; scope_ref: string; system_ref: string; version_ref: string | null };
export type SessionInput = Session & { input_ref: string; seq: number; now: number; channel: "http" | "telegram"; simulate?: boolean; testnet?: TestnetGrants | undefined };
export type SessionResult =
  | WatchResult
  | ContextResult
  | RecapResult
  | CombinedRecapResult
  | z.infer<typeof order_publication>
  | z.infer<typeof order_receipt>
  | { state: "created"; text: string }
  | { state: "form_rejected" | "form_deferred" | "attributed"; text: string }
  | { state: "presented"; text: string; approve: SessionConfirmation }
  | { state: "finished"; finished_input_ref: string; retained_refs: string[]; text: string }
  | { state: "withdrawn"; withdrawn_input_ref: string; text: string }
  | { state: "refused"; reason: string; text: string; owner_session_ref?: string; decision_ref?: string; pending_input_ref?: string }
  | { state: "rejected" | "deferred"; proposal_ref: string; text: string; decision_ref: string }
  | { state: "confirmed"; text: string; version_ref: string | null; decision_ref: string }
  | { state: "active" | "closing"; text: string; binding_ref: string; generation: number; decision_ref: string };

export function refuse_session_command(reason: string, text: string): Extract<SessionResult, { state: "refused" }> {
  return { state: "refused", reason, text };
}

/** Protocol sketch: Architecture 0.7.3 / DomainModel 0.2 / PRD 0.16.
 * Declarations only; not runtime validation, an ORM, or a table-field mirror.
 */
import type { DecisionPlan } from "./decision-plan.js";
import type { MarketArgsByName, MarketResultByName } from "./market.js";
import type { MemoryCorrection } from "./personal-memory.js";
import type { WorkspaceAction } from "./workspace-action.js";

declare const brand: unique symbol;
type Branded<T, Name extends string> = T & { readonly [brand]: Name };
export type SessionRef = Branded<string, "SessionRef">;
export type ConversationScopeRef = Branded<string, "ConversationScopeRef">;
export type GeneralInputRef = Branded<string, "GeneralInputRef">;
export type GeneralUserInputRef = GeneralInputRef & { readonly [user_input]: true };
export type ConversationScope = Readonly<{ kind: "general"; scope_ref: ConversationScopeRef }>
  | Readonly<{ kind: "session"; scope_ref: ConversationScopeRef; session_ref: SessionRef }>;
export type RunRef = Branded<string, "RunRef">;
export type WorkRef = Branded<string, "WorkRef">;
export type StepRef = Branded<string, "StepRef">;
export type CheckpointRef = Branded<string, "CheckpointRef">;
export type ModelCallRef = Branded<string, "ModelCallRef">;
export type ToolCallRef = Branded<string, "ToolCallRef">;
/** Session-scoped Inbox identity; General inputs use a separate brand. */
export type InputRef = Branded<string, "InputRef">;
declare const user_input: unique symbol;
declare const clarification_input: unique symbol;
export type UserInputRef = InputRef & { readonly [user_input]: true };
/** An Inbox user input with a persisted blocking clarification, not a new entity. */
export type ClarificationRef = UserInputRef & { readonly [clarification_input]: true };
export type ProposalRef = Branded<string, "ProposalRef">;
export type ItemRef = Branded<string, "ItemRef">;
export type ViewRef = Branded<string, "ViewRef">;
export type AccountRef = Branded<string, "AccountRef">;
export type BindingRef = Branded<string, "BindingRef">;
export type EpisodeRef = Branded<string, "EpisodeRef">;
export type SystemRef = Branded<string, "SystemRef">;
export type SystemVersionRef = Branded<string, "SystemVersionRef">;
export type ContextRecordRef = Branded<string, "ContextRecordRef">;
export type WatchRef = Branded<string, "WatchRef">;
export type MessageRef = Branded<string, "MessageRef">;
export type DecisionRef = Branded<string, "DecisionRef">;
export type AttemptRef = Branded<string, "AttemptRef">;
export type OrderRef = Branded<string, "OrderRef">;
export type FillRef = Branded<string, "FillRef">;
export type TimestampMs = Branded<number, "TimestampMs">;
export type ClaimGeneration = Branded<number, "ClaimGeneration">;
export type Revision = Branded<number, "Revision">;
export type DecimalString = Branded<string, "DecimalString">;
export type NonEmpty<T> = readonly [T, ...T[]];
export type Result<T, E> = { readonly kind: "ok"; readonly value: T }
  | { readonly kind: "error"; readonly error: E };
export type ParseError = Readonly<{ path: readonly (string | number)[]; reason: string }>;
/** Implement with the selected schema library: finite safe integers; ms >= 0,
 * generation >= 1, revision >= 1. Decimal input MUST be a decimal string,
 * validated without conversion through number; field-specific ranges also checked.
 * These declarations construct nothing until real boundary validators exist.
 */
export declare function parse_timestamp_ms(value: unknown): Result<TimestampMs, ParseError>;
export declare function parse_claim_generation(value: unknown): Result<ClaimGeneration, ParseError>;
export declare function parse_revision(value: unknown): Result<Revision, ParseError>;
export declare function parse_decimal_string(value: unknown): Result<DecimalString, ParseError>;

export type RunStatus = "queued" | "running" | "succeeded" | "failed" | "cancelled";
export type ToolStatus = "running" | "succeeded" | "failed" | "response_lost";
export type JobStatus = "queued" | "running" | "succeeded" | "cancelled" | "dead_letter";
export type SessionExecutionContext = Readonly<{
  scope: Extract<ConversationScope, { kind: "session" }>;
  run_ref: RunRef; claim_generation: ClaimGeneration; tool_call_ref: ToolCallRef;
  model_call_ref: ModelCallRef;
  input_ref?: InputRef;
}>;
export type UserSessionExecutionContext = Omit<SessionExecutionContext, "input_ref"> &
  Readonly<{ input_ref: UserInputRef }>;
export type BackgroundExecutionContext = Readonly<{
  work_ref: WorkRef; claim_generation: ClaimGeneration; tool_call_ref: ToolCallRef;
}>;

/** Stored in checkpoints.state_json before the associated model request. Visible
 * refs preserve Inbox seq order, include newly arrived feedback, and carry a
 * read-only active marker in the model context. Membership alone is not authority.
 * The host selects the earliest eligible pending user text before later user text;
 * pending Watch inputs do not create the preceding-text confirmation barrier.
 * After completion or persisted needs_clarification, advance only at the NEXT
 * model-request boundary, after the previous response's entire tool batch settles.
 * A clarification remains a barrier after advancing. No active input means no
 * current user authority; historical input refs cannot manufacture approval.
 * Resume unanswered calls using their original model_call -> input_checkpoint
 * binding and ToolCallRef/results, never replay the whole Run or rebind remaining
 * calls mid-batch. Newly arrived intent must be visible at the next boundary;
 * core refuses a stale approval when unread later text could revoke that intent.
 */
export type SessionInputCheckpoint = Readonly<{
  version: 1; kind: "run_input"; visible_input_refs: readonly InputRef[];
  active_input_ref: InputRef | null;
}>;
export type GeneralInputCheckpoint = Readonly<{
  version: 1; kind: "run_input"; visible_input_refs: readonly GeneralInputRef[];
  active_input_ref: GeneralInputRef | null;
}>;
/** Host-only association; persisted model_calls.input_checkpoint_id is immutable.
 * Core resolves it through the model call's step and owner, then compares input_ref
 * and scope with persisted active context. Agent-supplied host fields are claims,
 * never independent authority, even when input_ref belongs to the same Run. */
export type ModelInputBinding = Readonly<{
  model_call_ref: ModelCallRef; input_checkpoint_ref: CheckpointRef;
}>;

export type SourceVersion = Readonly<{ record_ref: ContextRecordRef; revision: Revision }>;
/** create: core (or the authorizing Job) chooses the target and stable identity.
 * revise: core checks ownership and the expected content revision. Neither variant
 * lets the model select scope; a Job must authorize the exact target operation.
 */
export type ContextTarget = Readonly<{ kind: "create" }>
  | Readonly<{ kind: "revise"; record_ref: ContextRecordRef; expected_revision: Revision }>;
export type SystemContent = Readonly<{
  trading_logic: string; entry_exit_conditions: string; position_management: string;
}>;
export type Quantity =
  | Readonly<{ kind: "absolute"; quantity: DecimalString; unit: string }>
  | Readonly<{ kind: "proportion"; ratio: DecimalString; basis: SourceVersion;
      basis_description: string; rounding_policy: string }>;
export type OrderMethod = Readonly<{ kind: "market" }>
  | Readonly<{ kind: "limit"; price: DecimalString; time_in_force: "GTC" | "IOC" | "FOK" }>
  | Readonly<{ kind: "trigger"; trigger_price: DecimalString;
      trigger_basis: "mark" | "last" | "index";
      execution: Readonly<{ kind: "market" }> | Readonly<{ kind: "limit"; price: DecimalString }> }>;
export type Protection = Readonly<{
  purpose: "take_profit" | "stop_loss"; trigger_price: DecimalString;
  trigger_basis: "mark" | "last" | "index"; quantity: Quantity; limit_price?: DecimalString | undefined;
}>;
/** Only proposal items carry requested order intent; no send operation is a tool. */
export type OrderIntent =
  | Readonly<{ action: "place"; account_ref: AccountRef; binding_ref: BindingRef;
      system_version_ref: SystemVersionRef; market: string; side: "buy" | "sell";
      position_effect: "increase" | "reduce"; quantity: Quantity; method: OrderMethod;
      protections: readonly Protection[]; account_impact: string; decision_plan?: DecisionPlan | undefined }>
  | Readonly<{ action: "cancel"; account_ref: AccountRef; binding_ref: BindingRef;
      order_ref: OrderRef; reason: string }>;
export type SystemVersionIntent = Readonly<{
  system_ref: SystemRef; content: SystemContent;
  change: Readonly<{ kind: "initial" }> | Readonly<{ kind: "upgrade";
    previous_version_ref: SystemVersionRef; completed_episode_refs: NonEmpty<EpisodeRef> }>;
  applicability: Readonly<{ kind: "future_episodes" }>
    | Readonly<{ kind: "specified_episodes"; episode_refs: NonEmpty<EpisodeRef> }>;
}>;
export type BindingIntent = Readonly<{ action: "bind"; account_ref: AccountRef }>
  | Readonly<{ action: "unbind"; binding_ref: BindingRef }>;
export type TimerIntent = Readonly<{
  proposal_ref: ProposalRef; due_at_ms: TimestampMs; time_zone: string; purpose: string;
}>;
/** This decision, capital and risk arrangement; prose, not an executable risk DSL. */
export type ArrangementIntent = Readonly<{
  judgment: string; capital: string; risk: string;
  scope: Readonly<{ kind: "session"; session_ref: SessionRef }>
    | Readonly<{ kind: "episodes"; episode_refs: NonEmpty<EpisodeRef> }>;
}>;
export type ProposalItemDraft =
  | Readonly<{ kind: "order"; intent: OrderIntent }>
  | Readonly<{ kind: "system_version"; intent: SystemVersionIntent }>
  | Readonly<{ kind: "account_bind"; intent: Extract<BindingIntent, { action: "bind" }> }>
  | Readonly<{ kind: "account_unbind"; intent: Extract<BindingIntent, { action: "unbind" }> }>
  | Readonly<{ kind: "arrangement"; intent: ArrangementIntent }>
  | Readonly<{ kind: "discussion_timer"; intent: TimerIntent }>;
export type ProposalDraft = Readonly<{ items: NonEmpty<ProposalItemDraft>; display_text: string }>;
/** replace supports split AND merge; remove invalidates unsent members without
 * inventing replacements. Groups and retained refs must be disjoint and together
 * cover exactly the legal old members of expected_view_ref (CAS). Core allocates
 * new IDs and stores {kind, old_item_refs, new_item_refs} in replacement_map_json
 * (remove has new_item_refs: []). Old affected members become inapplicable and
 * point to superseded_by_view_id; unchanged members retain their original IDs.
 * Final membership MUST be nonempty before seal. Remove-all is rejected: an
 * explicit user rejection uses the existing kind-specific confirmation entry and
 * full nonempty selection, never an empty view or an invented user reject.
 * Sent effects cannot be cancelled by removing display items; preserve attempts
 * and require the separate approved cancellation flow where necessary. */
export type ReplacementGroup = Readonly<{
  kind: "replace"; old_item_refs: NonEmpty<ItemRef>; new_items: NonEmpty<ProposalItemDraft>;
}> | Readonly<{ kind: "remove"; old_item_refs: NonEmpty<ItemRef>; new_items?: never }>;
export type ClarificationClosures = Readonly<{
  resolves_clarification_refs?: NonEmpty<ClarificationRef>;
}>;
export type ReplaceProposalItemsArgs = Readonly<{
  proposal_ref: ProposalRef; expected_view_ref: ViewRef;
  replacements: NonEmpty<ReplacementGroup>; retained_item_refs: readonly ItemRef[];
  display_text: string;
}> & ClarificationClosures;
export type Selection = Readonly<{ view_ref: ViewRef; item_refs: NonEmpty<ItemRef> }>;
/** User actions, distinct from ToolOutcome rejected (a system refusal).
 * defer does not register a timer or grant approval. Confirmation intentionally
 * has no resolves_clarification_refs. proposal_decision_items persists the selected
 * set with FKs to the decision and items, within the current persistence schema.
 */
export type ConfirmationAction = "approve" | "reject" | "defer";
export type ConfirmationArgs = Selection & Readonly<{ decision: ConfirmationAction }>;
/** Core verifies each claimed kind against the persisted view; arrangement-only is valid. */
export type SystemSelection = Readonly<{ view_ref: ViewRef;
  items: NonEmpty<Readonly<{ kind: "system_version" | "arrangement"; item_ref: ItemRef }>>;
}>;
export type SystemConfirmationArgs = SystemSelection & Readonly<{ decision: ConfirmationAction }>;
export type BlockingTarget = Readonly<{ kind: "item"; item_ref: ItemRef }>
  | Readonly<{ kind: "proposal"; proposal_ref: ProposalRef }>;
export type MessageDraft = Readonly<{ content: string; message_ref?: never }>;
/** Narrow proof of the required Proposal modification/cancellation, not arbitrary
 * successful work. Core verifies the committed result and affected targets against
 * this input, scope and clarification. Saving Memory cannot close a cancel barrier.
 * This is evidence, never permission supplied by the model. */
export type BusinessEffectProof = Readonly<{ tool_call_ref: ToolCallRef;
  proposal_ref: ProposalRef; view_ref: ViewRef; affected_item_refs: NonEmpty<ItemRef> }>;
/** Completion may cite durable non-Proposal work. Core loads the canonical success
 * result, verifies the claimed output exists and actually took effect, and checks
 * its current-input and scope relationship. A recorded call, failed/timeout result
 * or read-only result is not a business effect. This wider union NEVER substitutes
 * for BusinessEffectProof when closing a blocking clarification. */
export type InputCompletionEffect = Readonly<{ kind: "proposal"; effect: BusinessEffectProof }>
  | Readonly<{ kind: "evidence" | "memory"; tool_call_ref: ToolCallRef;
      record_ref: ContextRecordRef; revision: Revision }>
  | Readonly<{ kind: "watch"; tool_call_ref: ToolCallRef; watch_ref: WatchRef; revision: Revision }>
  | Readonly<{ kind: "attribution"; tool_call_ref: ToolCallRef;
      attribution_record_ref: ContextRecordRef; fact: FactAttributionArgs["fact"]; revision: Revision }>;
/** A persisted semantic disposition with a reason, not a fallback for model failure,
 * timeout or merely reading an input. Core checks the disposition against the input;
 * neither this nor ordinary done may overwrite needs_clarification. */
export type NoReplyDisposition = Readonly<{
  kind: "no_reply"; reason: "no_action_required" | "already_addressed"; explanation: string;
}>;
export type InputProcessingArgs =
  | Readonly<{ kind: "done"; basis: string;
      outcome: Readonly<{ kind: "reply"; reply: MessageDraft; workflow?: Readonly<{ workspace_action: WorkspaceAction }> }> | NoReplyDisposition
        | Readonly<{ kind: "business_effect"; effect: InputCompletionEffect }> }>
  | Readonly<{ kind: "blocking_clarification"; targets: NonEmpty<BlockingTarget>;
      question: MessageDraft }>;
/** Modification closes through the modifying tool's atomic closure list. This
 * separate command only records clarification/abandonment; it neither approves
 * nor cancels an order. If abandoning changes an existing operation, require the
 * already committed effect, tied to this same new host user input.
 */
export type ClarificationResolutionArgs = Readonly<{
  clarification_refs: NonEmpty<ClarificationRef>;
  resolution: Readonly<{ kind: "clarified_without_change"; explanation: string }>
    | Readonly<{ kind: "abandoned_request"; explanation: string }>
    | Readonly<{ kind: "abandoned_after_business_change"; effect: BusinessEffectProof }>;
}>;
/** Evidence commands select domain relationships, never arbitrary tables/links.
 * Core resolves all refs and their readable scope; writes stay in the host Session.
 * current_input resolves the immutable model-call checkpoint's active input; core saves
 * the original source kind, verbatim input and known/unknown boundaries. Watch
 * events remain Watch evidence, never user statements or trading approval.
 * Empty assessments assert no support/contradiction; counterevidence still requires
 * against and core automatically adds that contradicts link.
 * Business dependents point FROM the new record TO the dependent object. */
export type EvidenceTarget = Readonly<{ kind: "record"; source: SourceVersion }>
  | Readonly<{ kind: "system_version"; system_version_ref: SystemVersionRef }>
  | Readonly<{ kind: "episode"; episode_ref: EpisodeRef }>
  | Readonly<{ kind: "item"; item_ref: ItemRef }>
  | Readonly<{ kind: "watch"; watch_ref: WatchRef }>;
export type EvidenceTime = Readonly<{ kind: "known"; at_ms: TimestampMs }>
  | Readonly<{ kind: "unknown"; reason: string }>;
export type EvidenceContent = Readonly<{
  claim: string;
  sources: NonEmpty<Readonly<{ kind: "publication"; uri: string; publisher: string }>
    | Readonly<{ kind: "record"; source: SourceVersion }>
    | Readonly<{ kind: "current_input" }>>;
  event_time: EvidenceTime; published_time: EvidenceTime; acquired_time: EvidenceTime;
  market: Readonly<{ kind: "market"; venue: string; instrument: string;
    basis: "mark" | "last" | "index" | "other"; description: string }>
    | Readonly<{ kind: "not_applicable"; reason: string }>;
  verification: Readonly<{ kind: "unverified"; limitations: string }>
    | Readonly<{ kind: "checked"; method: string; checked_claim: string; limitations: string }>;
  assessments: readonly Readonly<{ relation: "supports" | "contradicts"; target: EvidenceTarget; reason?: string }>[];
  dependents: readonly EvidenceTarget[];
}>;
export type EvidenceArgs = Readonly<{ kind: "evidence"; content: EvidenceContent }>
  | Readonly<{ kind: "correction"; content: EvidenceContent; reason: string;
      correction: Readonly<{ kind: "replace"; record_ref: ContextRecordRef; expected_revision: Revision }>
        | Readonly<{ kind: "counterevidence"; against: SourceVersion }> }>;
export type EvidenceReceipt = Readonly<{ record_ref: ContextRecordRef; revision: Revision;
  affected_sessions: readonly Readonly<{ session_ref: SessionRef; input_ref: InputRef;
    notification: Readonly<{ kind: "queued"; message_ref: MessageRef }>
      | Readonly<{ kind: "not_required"; reason: string }> }>[] }>;

type QuotedMemory = Readonly<{ sources: readonly [Readonly<{ kind: "current_input" }>]; quote: string }>;
type MemoryRevisionTarget<Kind extends "replace" | "close"> = Readonly<{
  kind: Kind; record_ref: ContextRecordRef; expected_revision: Revision;
}>;
export type MemoryArgs = Readonly<{ target: ContextTarget; sources: NonEmpty<SourceVersion>; content: string }>
  | (QuotedMemory & Readonly<{ target: Readonly<{ kind: "create" }>; content: string;
    watch_feedback?: Readonly<{ watch_ref: WatchRef; expected_revision: Revision; quote: string }> }>)
  | (QuotedMemory & Readonly<{ target: MemoryRevisionTarget<"replace">; content: string }>)
  | (QuotedMemory & Readonly<{ target: MemoryRevisionTarget<"close"> }>);
export type ObservationWatchDraft = Readonly<{
  kind: "observation"; system_version_ref: SystemVersionRef;
  scope: ArrangementIntent["scope"]; condition: string; purpose: string;
}>;
/** Core allocates and persists a stable WatchRef before registration. Existing refs
 * require ownership/purpose checks; discussion timers require their approved item. */
export type RegisterWatchArgs = Readonly<{ kind: "create"; draft: ObservationWatchDraft }>
  | Readonly<{ kind: "existing"; watch_ref: WatchRef }>;
/** Ordinary observation lifecycle; core checks the persisted kind, current Session
 * scope, applicability and expected_revision. No per-item approval is introduced.
 * replace atomically invalidates the old Watch, allocates a new stable WatchRef,
 * persists registration pending work and receipt; old intent is never rewritten.
 * It cannot replace a discussion timer or change its due time. */
export type CancelWatchArgs = Readonly<{ kind: "observation"; watch_ref: WatchRef;
  expected_revision: Revision; reason: string }>;
export type ReplaceWatchArgs = Readonly<{ kind: "observation"; watch_ref: WatchRef;
  expected_revision: Revision; draft: ObservationWatchDraft; reason: string }>;
/** Cancellation is distinct from timer rescheduling. A new due time requires a new
 * discussion_timer proposal item and fresh timer confirmation. */
export type CancelDiscussionTimerArgs = Readonly<{ kind: "discussion_timer";
  watch_ref: WatchRef; expected_revision: Revision; reason: string }>;
export type WatchCancellationReceipt = Readonly<{ watch_ref: WatchRef;
  revision: Revision; status: "cancelled" }>;
export type WatchReplacementReceipt = Readonly<{ previous_watch_ref: WatchRef;
  previous_revision: Revision; watch_ref: WatchRef; revision: Revision;
  registration: "pending" }>;
/** Deterministic core-only invalidation after scope exit/version obsolescence.
 * Core verifies the reason against persisted facts; no LLM, fake user input or
 * ToolRuntime entry. A stale trigger is consumed without creating a text barrier. */
export type WatchInvalidationCommand = Readonly<{ session_ref: SessionRef;
  watch_ref: WatchRef; expected_revision: Revision;
  reason: "scope_exited" | "version_obsolete" }>;
export interface CoreWatchCommands {
  invalidate_watch_if_inapplicable(command: WatchInvalidationCommand): Promise<
    CanonicalResult<Readonly<{ watch_ref: WatchRef; revision: Revision;
      disposition: "invalidated" | "still_applicable" }>> | Readonly<{ kind: "conflict"; reason: "revision_mismatch" }>>;
}
/** Correct only attribution, never approval or exchange identity. A hrafn-submitted
 * fact retains its original sending origin_session_id. An external fact initially
 * has NULL origin_session_id; first human review may assign S1 as business scope,
 * not retroactively claim hrafn sent it. attempt_id, attribution_source and raw
 * facts retain that distinction. Once S1 is assigned, corrections may only change
 * attribution within S1 (including unresolved); moving to S2 is unsupported.
 * Core records fresh user evidence and CAS-updates revision. */
export type FactAttributionArgs = Readonly<{
  fact: Readonly<{ kind: "order"; order_ref: OrderRef }>
    | Readonly<{ kind: "fill"; fill_ref: FillRef }>;
  target: Readonly<{ kind: "episode"; episode_ref: EpisodeRef }>
    | Readonly<{ kind: "unresolved" }>
    | Readonly<{ kind: "new_episode"; system_version_ref: SystemVersionRef;
        start: Readonly<{ fact: Readonly<{ kind: "fill"; fill_ref: FillRef }>
          | Readonly<{ kind: "participation_observation"; source: SourceVersion }>;
          started_at_ms: TimestampMs }>;
        previous: Readonly<{ kind: "first_episode" }>
          | Readonly<{ kind: "ended_episode"; episode_ref: EpisodeRef; closure: SourceVersion }> }>;
  basis: string; expected_revision: Revision;
}>;
/** Model-visible parameters exclude host identities; core supplies the current input. */
export interface ToolArgsByName extends MarketArgsByName {
  get_account_facts: Readonly<{ account_ref: AccountRef }>;
  get_proposal_view: Readonly<{ view_ref: ViewRef }>;
  create_proposal: ProposalDraft;
  replace_proposal_items: ReplaceProposalItemsArgs;
  record_order_confirmation: ConfirmationArgs;
  record_system_confirmation: SystemConfirmationArgs;
  record_binding_confirmation: ConfirmationArgs;
  record_timer_confirmation: ConfirmationArgs;
  record_input_processing: InputProcessingArgs;
  record_clarification_resolution: ClarificationResolutionArgs;
  record_fact_attribution: FactAttributionArgs;
  register_watch: RegisterWatchArgs;
  cancel_watch: CancelWatchArgs;
  replace_watch: ReplaceWatchArgs;
  cancel_discussion_timer: CancelDiscussionTimerArgs;
  /** Core derives MessageRef from stable call/business identity; retries reuse it.
   * A different payload conflicts; existing queued/delivered content is never overwritten. */
  enqueue_message: MessageDraft;
  record_memory: MemoryArgs;
  record_evidence: EvidenceArgs;
}
export type ToolName = keyof ToolArgsByName;
export type UserGroundedToolName = "replace_proposal_items" | "record_order_confirmation"
  | "record_system_confirmation" | "record_binding_confirmation" | "record_timer_confirmation"
  | "record_clarification_resolution" | "record_fact_attribution" | "cancel_discussion_timer";
/** done requires the current incorporated input, including a Watch event. It only
 * marks that input processed and grants no approval. blocking_clarification requires
 * a current real user input. Other user-grounded tools retain that same requirement.
 */
export type InputProcessingRequest = {
  [K in InputProcessingArgs["kind"]]: Readonly<{
    kind: "session_tool"; tool_name: "record_input_processing";
    args: Extract<InputProcessingArgs, { kind: K }>;
    host: K extends "blocking_clarification" ? UserSessionExecutionContext
      : SessionExecutionContext & Readonly<{ input_ref: InputRef }>;
  }>
}[InputProcessingArgs["kind"]];
export type SessionToolRequest = InputProcessingRequest | {
  [N in Exclude<ToolName, "record_input_processing">]: Readonly<{
    kind: "session_tool"; tool_name: N; args: ToolArgsByName[N];
    host: N extends UserGroundedToolName ? UserSessionExecutionContext
      : N extends "record_evidence" | "cancel_watch" | "replace_watch"
        ? SessionExecutionContext & Readonly<{ input_ref: InputRef }>
      : SessionExecutionContext;
  }>
}[Exclude<ToolName, "record_input_processing">];

/** Fixed Job products; no arbitrary tool name. Job authorization determines source
 * range, target, kind and versions. Model work here consumes no SessionRun.
 * message_summary reads immutable message content (no delivery revision as a
 * content version) and creates a new Outbox product. Core derives its identity
 * from the Job stable key; retries reuse that product, never overwrite an already
 * queued/delivered message. The model supplies no destination message identity.
 */
export type BackgroundProduct =
  | Readonly<{ kind: "recap"; episode_refs: NonEmpty<EpisodeRef>;
      sources: NonEmpty<SourceVersion>; target: ContextTarget; content: string }>
  | Readonly<{ kind: "summary"; sources: NonEmpty<SourceVersion>;
      target: ContextTarget; content: string }>
  | Readonly<{ kind: "memory"; sources: NonEmpty<SourceVersion>;
      target: ContextTarget; content: string }>
  | Readonly<{ kind: "message_summary";
      sources: NonEmpty<Readonly<{ message_ref: MessageRef }>>; content: string }>;
/** Persisted by core in jobs.payload_json, never supplied or changed by the model.
 * Source versions, target operation and output kind are fixed before model work. */
export type BackgroundJobAuthorization = {
  [K in BackgroundProduct["kind"]]: Readonly<{
    job_kind: K extends "recap" ? "recap" : "context_compaction";
    product_kind: K;
    authorized: Omit<Extract<BackgroundProduct, { kind: K }>, "content">;
  }>
}[BackgroundProduct["kind"]];
/** Core loads BackgroundJobAuthorization from the persisted Job identified by
 * work_ref and compares product kind, sources and target before committing.
 * The transport carries no caller-selected authorization. Every such request maps
 * to tool_calls.tool_name = submit_background_result. Background owners accept
 * only this name; Run owners cannot use it. Insertion only records a call; actual
 * product authorization and commit are separate core responsibilities. */
export type BackgroundResultRequest = Readonly<{
  kind: "background_result"; tool_name: "submit_background_result";
  host: BackgroundExecutionContext; payload: BackgroundProduct;
}>;
/** Host resolves this scope from the persisted Run, never model args. General
 * uses its own input brands and the same frozen model-call/checkpoint binding and
 * next-model-boundary advancement as Session. Without an active input only reads
 * are available; completion and messages require the current General input.
 * General may query accounts under the same read grant, discuss, and finish its
 * own input. No trading tools, blocking trading clarification or health-setting
 * model tool. */
export type GeneralExecutionContext = Readonly<{
  scope: Extract<ConversationScope, { kind: "general" }>;
  run_ref: RunRef; claim_generation: ClaimGeneration; tool_call_ref: ToolCallRef;
  model_call_ref: ModelCallRef;
  input_ref?: GeneralInputRef;
}>;
export interface GeneralToolArgsByName extends MarketArgsByName {
  get_account_facts: ToolArgsByName["get_account_facts"];
  get_health_status: Readonly<Record<string, never>>;
  enqueue_message: MessageDraft;
  record_general_input_processing: Readonly<{ basis: string;
    outcome: Readonly<{ kind: "reply"; reply: MessageDraft }> | NoReplyDisposition
      | Readonly<{ kind: "personal_memory_edit"; edit: MemoryCorrection; quote: string; reply: MessageDraft }> }>;
}
export type GeneralToolRequest = { [N in keyof GeneralToolArgsByName]: Readonly<{
  kind: "general_tool"; tool_name: N; args: GeneralToolArgsByName[N];
  host: N extends "record_general_input_processing" | "enqueue_message"
    ? GeneralExecutionContext & Readonly<{ input_ref: GeneralInputRef }> : GeneralExecutionContext;
}> }[keyof GeneralToolArgsByName];
export type TelegramTarget = Readonly<{ channel: "telegram"; chat_id: string;
  topic: Readonly<{ kind: "general" }> | Readonly<{ kind: "topic"; topic_id: string }> }>;
/** Core-only delivery identity resolved from a successful feature-owned send. */
export type ManagedRemoteMessage = Readonly<{ send_ref: MessageRef; target: TelegramTarget; remote_message_id: string }>;
export type HealthStatus = Readonly<{
  desired: Readonly<{ enabled: boolean; target: TelegramTarget; revision: Revision }>;
  actual: readonly Readonly<{ message: ManagedRemoteMessage;
    state: "unknown" | "pinned" | "unpinned"; operation_ref: MessageRef; setting_revision: Revision }>[];
  pending: readonly Readonly<{ message_ref: MessageRef; setting_revision: Revision;
    operation: DeliveryOperation["kind"]; status: "queued" | "sending" | "response_lost" }>[];
}>;
/** Authenticated direct client command; no fabricated Run or Session input.
 * Bootstrap reads env only if no row exists. Later changes require a persisted
 * current General user event. CAS changes desired revision and queues operations
 * atomically; remote receipts never change the desired choice. */
export type HealthSettingCommand = Readonly<{ kind: "update_health_setting";
  input_ref: GeneralUserInputRef; expected_revision: Revision; enabled: boolean; target: TelegramTarget }>;
export interface CoreHealthCommands {
  get_health_status(): Promise<HealthStatus>;
  update_health_setting(command: HealthSettingCommand): Promise<HealthSettingOutcome>;
}
export type HealthSettingOutcome = CanonicalResult<HealthStatus>
  | Readonly<{ kind: "duplicate"; input_ref: GeneralUserInputRef; result: CanonicalResult<HealthStatus> }>
  | Readonly<{ kind: "conflict"; reason: ConflictReason }>
  | Readonly<{ kind: "retryable_unresolved"; input_ref: GeneralUserInputRef; reason: "storage_busy" | "in_progress" }>;
export declare function parse_health_setting_command(value: unknown): Result<HealthSettingCommand, ParseError>;
export type DeliveryOperation = Readonly<{ kind: "send"; target: TelegramTarget; content: string;
    purpose: Readonly<{ kind: "conversation" }> | Readonly<{ kind: "health"; setting_revision: Revision }> }>
  | Readonly<{ kind: "pin" | "unpin"; message: ManagedRemoteMessage; setting_revision: Revision }>
  | Readonly<{ kind: "edit"; message: ManagedRemoteMessage; setting_revision: Revision; content: string }>;
export type ToolRuntimeRequest = SessionToolRequest | GeneralToolRequest | BackgroundResultRequest;
/** Strict schema validation rejects unknown fields (including credentials and
 * hidden host fields in args), then SQLite resolves reference brands and subtype
 * claims. UserInputRef requires authenticated user provenance; ClarificationRef
 * additionally requires its Inbox blocking fact. Shape alone proves neither.
 * HTTP authentication stays in an independent header; no auth token in any DTO.
 * Core resolves Principal/Scope and verifies tool -> step -> current Run/Job,
 * Session ownership and live generation, including again at commit and replay.
 * Required UserInputRef must equal the bound model call's durable active input,
 * be currently eligible, and have authenticated user provenance. Same-Run inclusion
 * alone is insufficient; historical messages and Watch events cannot authorize
 * user-grounded mutations. Recovery verifies the original binding, then returns
 * persisted results or resumes only unanswered calls; it never reruns a whole Run.
 */
export declare function parse_tool_runtime_request(value: unknown): Result<ToolRuntimeRequest, ParseError>;

export type RejectionReason = "unauthorized" | "stale_claim" | "invalid_reference"
  | "wrong_session" | "wrong_item_kind" | "input_not_eligible" | "input_barrier"
  | "stale_view" | "item_not_applicable" | "clarification_not_open"
  | "business_effect_missing" | "job_scope_mismatch" | "unsupported_capability";
export type ConflictReason = "call_payload_mismatch" | "business_key_payload_mismatch"
  | "revision_mismatch" | "clarification_closed_by_other_input";
export type CanonicalResult<T> = Readonly<{ kind: "accepted"; value: T }>
  | Readonly<{ kind: "rejected"; reason: RejectionReason }>;
export type ToolOutcome<T> = CanonicalResult<T>
  | Readonly<{ kind: "duplicate"; canonical_tool_call_ref: ToolCallRef; result: CanonicalResult<T> }>
  | Readonly<{ kind: "conflict"; reason: ConflictReason }>
  | Readonly<{ kind: "retryable_unresolved"; tool_call_ref: ToolCallRef;
      reason: "response_lost" | "in_progress" | "storage_busy" | "dependency_unavailable" }>
  | Readonly<{ kind: "error"; reason: "invalid_payload" | "invalid_output" | "storage_failure" }>;
export type ProposalReceipt = Readonly<{
  proposal_ref: ProposalRef; view_ref: ViewRef; item_refs: NonEmpty<ItemRef>;
  message_ref: MessageRef;
}>;
export type DecisionReceipt = Readonly<{
  decision_ref: DecisionRef; selection: Selection; decision: ConfirmationAction;
  input_ref: UserInputRef;
}>;
export type SystemDecisionReceipt = Omit<DecisionReceipt, "selection"> &
  Readonly<{ selection: SystemSelection }>;
/** Receipt is the resolved outcome, not an echo of a new_episode request.
 * Same semantic call returns the same allocated EpisodeRef after restart. */
export type FactAttributionReceipt = Readonly<{
  fact: FactAttributionArgs["fact"];
  target: Readonly<{ kind: "episode"; episode_ref: EpisodeRef; disposition: "existing" | "created" }>
    | Readonly<{ kind: "unresolved" }>;
  input_ref: UserInputRef; attribution_record_ref: ContextRecordRef; revision: Revision;
}>;
export type ClarificationClosureReceipt = Readonly<{
  clarification_ref: ClarificationRef; resolved_by_input_ref: UserInputRef;
}>;
export type InputProcessingReceipt =
  | Readonly<{ kind: "done"; input_ref: InputRef; message_refs: readonly MessageRef[] }>
  | Readonly<{ kind: "blocking_clarification"; clarification_ref: ClarificationRef;
      targets: NonEmpty<BlockingTarget>; question_message_ref: MessageRef }>;
/** Query DTOs only. Empty known collections differ from missing/partial snapshots. */
export type SnapshotField<T> = Readonly<{ kind: "known"; value: T }>
  | Readonly<{ kind: "partial"; value: T; missing: NonEmpty<string> }>
  | Readonly<{ kind: "unknown"; reason: string }>;
export type AccountFacts = Readonly<{
  account_ref: AccountRef; observed_at_ms: TimestampMs; source: SourceVersion;
  balances: SnapshotField<readonly Readonly<{ asset: string; total: DecimalString; available: DecimalString }>[]>;
  positions: SnapshotField<readonly Readonly<{ market: string; side: "long" | "short";
    quantity: DecimalString; entry_price: SnapshotField<DecimalString>;
    unrealized_pnl: SnapshotField<DecimalString> }>[]>;
  reducible?: SnapshotField<readonly Readonly<{ market: string; side: "long" | "short"; quantity: DecimalString }>[]> | undefined;
  open_orders: SnapshotField<readonly Readonly<{ exchange_order_id: string; market: string;
    side: "buy" | "sell"; remaining_quantity: DecimalString; price: SnapshotField<DecimalString> }>[]>;
  margin: SnapshotField<Readonly<{ asset: string; equity: DecimalString;
    used: DecimalString; available: DecimalString; maintenance: DecimalString }>>;
}>;
export interface ToolResultByName extends MarketResultByName {
  get_account_facts: AccountFacts;
  get_proposal_view: ProposalReceipt & Readonly<{
    items: NonEmpty<Readonly<{ item_ref: ItemRef; draft: ProposalItemDraft }>> }>;
  create_proposal: ProposalReceipt;
  replace_proposal_items: ProposalReceipt & Readonly<{ closures: readonly ClarificationClosureReceipt[] }>;
  record_order_confirmation: DecisionReceipt;
  record_system_confirmation: SystemDecisionReceipt;
  record_binding_confirmation: DecisionReceipt;
  record_timer_confirmation: DecisionReceipt;
  record_input_processing: InputProcessingReceipt;
  record_clarification_resolution: Readonly<{ closures: NonEmpty<ClarificationClosureReceipt> }>;
  record_fact_attribution: FactAttributionReceipt;
  register_watch: Readonly<{ watch_ref: WatchRef;
    registration: "registered" | "failed" | "unsupported"; detail: string }>;
  cancel_watch: WatchCancellationReceipt;
  replace_watch: WatchReplacementReceipt;
  cancel_discussion_timer: WatchCancellationReceipt;
  enqueue_message: Readonly<{ message_ref: MessageRef; delivery: "queued" }>;
  record_memory: Readonly<{ record_ref: ContextRecordRef; revision: Revision }>;
  record_evidence: EvidenceReceipt;
}
export type SessionToolResponse = { [N in ToolName]: Readonly<{
  kind: "session_tool"; tool_name: N; tool_call_ref: ToolCallRef;
  outcome: ToolOutcome<ToolResultByName[N]>;
}> }[ToolName];
export type BackgroundReceipt = Readonly<{ kind: "context_record";
  record_ref: ContextRecordRef; revision: Revision }>
  | Readonly<{ kind: "message"; message_ref: MessageRef }>;
export interface GeneralToolResultByName extends MarketResultByName {
  get_account_facts: AccountFacts;
  get_health_status: HealthStatus;
  enqueue_message: ToolResultByName["enqueue_message"];
  record_general_input_processing: Readonly<{ input_ref: GeneralInputRef; message_refs: readonly MessageRef[] }>;
}
export type GeneralToolResponse = { [N in keyof GeneralToolResultByName]: Readonly<{
  kind: "general_tool"; tool_name: N; tool_call_ref: ToolCallRef;
  outcome: ToolOutcome<GeneralToolResultByName[N]>;
}> }[keyof GeneralToolResultByName];
export type ToolRuntimeResponse = SessionToolResponse | GeneralToolResponse | Readonly<{
  kind: "background_result"; tool_call_ref: ToolCallRef; outcome: ToolOutcome<BackgroundReceipt>;
}>;
export declare function parse_tool_runtime_response(value: unknown): Result<ToolRuntimeResponse, ParseError>;

/** BEGIN IMMEDIATE: write business effect + close listed old Inbox clarifications
 * + new host user-input evidence + old input progress + successful tool result.
 * Missing, cross-Session or differently-closed refs roll back the WHOLE mutation.
 * No plain done may overwrite needs_clarification. Closing never implies approval.
 * Same ToolCallRef retry returns its persisted result, after authorization; new
 * generation may resume the identity, stale generation may not write/replay.
 * Core derives business keys from scope/object/operation, never LLM-selected keys
 * or text hashes. Different calls for one business key reuse the canonical result;
 * mismatched arguments conflict. New independent intent gets new identity.
 * Confirmations check barriers first, then persist user approve/reject/defer actions;
 * ToolOutcome rejected is a system refusal, not the user's reject action.
 * defer grants no approval and never registers a timer automatically.
 * one input may decide multiple views, so input_ref alone is NOT unique.
 * Redelivery preserves the canonical action or system refusal; a fresh click
 * needs a new input.
 * Local output validation precedes commit; network work is outside transactions.
 */

/** Core client commands for buttons coexist with the restricted ToolRuntime
 * confirmation tools used for natural-language decisions. Ingress authenticates
 * and persists raw callbacks/text before constructing UserInputRef; buttons never
 * forge a Run. Principal/Session authorization comes from trusted ingress/Inbox.
 * Both paths check EVERY selected item's kind before recording a decision:
 * order -> order; system -> system_version and/or arrangement;
 * binding -> account_bind/account_unbind; timer -> discussion_timer.
 * System confirmation atomically records the selected system and this arrangement,
 * or arrangement alone. Orders, bindings and timers in that selection are rejected.
 * Binding confirmation only persists the decision and, on approve, core pending
 * work atomically; it performs no network operations. Binding apply/clear and
 * trading submit are never model tools. System, binding and Timer approvals are
 * scoped to their own items and cannot substitute for order authorization.
 */
export type CoreConfirmationCommand = {
  [K in "record_order_confirmation" | "record_system_confirmation"
    | "record_binding_confirmation" | "record_timer_confirmation"]: Readonly<{
    kind: K; session_ref: SessionRef; input_ref: UserInputRef; args: ToolArgsByName[K];
  }>
}["record_order_confirmation" | "record_system_confirmation"
  | "record_binding_confirmation" | "record_timer_confirmation"];
export interface CoreAttributionCommands {
  record_fact_attribution(command: Readonly<{ session_ref: SessionRef;
    input_ref: UserInputRef; args: FactAttributionArgs }>): Promise<ToolOutcome<FactAttributionReceipt>>;
}
export type CoreCommandOutcome<T> = CanonicalResult<T>
  | Readonly<{ kind: "duplicate"; canonical_decision_ref: DecisionRef; result: CanonicalResult<T> }>
  | Readonly<{ kind: "conflict"; reason: ConflictReason }>
  | Readonly<{ kind: "retryable_unresolved"; input_ref: UserInputRef;
      reason: "storage_busy" | "in_progress" }>;
export declare function parse_core_confirmation_command(value: unknown): Result<CoreConfirmationCommand, ParseError>;
export interface CoreConfirmationCommands {
  record_order_confirmation(command: ExtractCommand<"record_order_confirmation">): Promise<CoreCommandOutcome<DecisionReceipt>>;
  record_system_confirmation(command: ExtractCommand<"record_system_confirmation">): Promise<CoreCommandOutcome<SystemDecisionReceipt>>;
  record_binding_confirmation(command: ExtractCommand<"record_binding_confirmation">): Promise<CoreCommandOutcome<DecisionReceipt>>;
  record_timer_confirmation(command: ExtractCommand<"record_timer_confirmation">): Promise<CoreCommandOutcome<DecisionReceipt>>;
}
type ExtractCommand<K extends CoreConfirmationCommand["kind"]> = Extract<CoreConfirmationCommand, { kind: K }>;
/** Only core's deterministic worker owns this interface. It loads immutable intent,
 * approval, binding and exchange facts; never accepts alternate order arguments.
 * Approval + ItemRef-only execution Job commit atomically, acceptance != execution.
 */
export interface CoreTrading {
  submit_approved_item(item_ref: ItemRef): Promise<SubmissionOutcome>;
}
/** Exchange acceptance is not a fill. accepted requires every required child
 * operation/protection to be accepted; outer transport success is insufficient.
 * Partial/unknown effects never authorize an automatic replacement submission.
 */
export type SubmissionOutcome =
  | Readonly<{ kind: "accepted"; attempt_ref: AttemptRef; order_refs: readonly OrderRef[] }>
  | Readonly<{ kind: "partially_accepted"; attempt_ref: AttemptRef;
      accepted_order_refs: NonEmpty<OrderRef>; incomplete_operation_keys: NonEmpty<string>;
      next_action: "reconcile_and_notify" }>
  | Readonly<{ kind: "duplicate"; attempt_ref: AttemptRef }>
  | Readonly<{ kind: "rejected"; reason: "approval_invalid" | "binding_invalid" }>
  | Readonly<{ kind: "rejected"; reason: "exchange_rejected"; attempt_ref: AttemptRef }>
  | Readonly<{ kind: "unresolved"; attempt_ref: AttemptRef;
      next_action: "reconcile_only"; reason: "submission_unknown" | "reconciliation_pending" }>
  | Readonly<{ kind: "blocked"; reason: "required_facts_missing" }>;

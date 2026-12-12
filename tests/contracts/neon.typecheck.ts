// Compile-only positive/negative contracts; no runtime parsers or fake handlers.
import type {
  BackgroundExecutionContext, BackgroundProduct, BackgroundResultRequest,
  BusinessEffectProof, CheckpointRef, ClarificationRef, ClarificationResolutionArgs,
  ContextRecordRef, CoreWatchCommands, FactAttributionArgs, GeneralExecutionContext,
  GeneralInputCheckpoint, GeneralInputRef, GeneralToolArgsByName, GeneralToolRequest,
  InputCompletionEffect, InputProcessingArgs, InputRef, ItemRef, ModelCallRef,
  ModelInputBinding, ObservationWatchDraft, ProposalItemDraft, ProposalRef,
  ReplaceProposalItemsArgs, ReplacementGroup, Revision, SessionExecutionContext,
  SessionInputCheckpoint, SessionToolRequest, ToolArgsByName, ToolCallRef,
  ToolResultByName, UserSessionExecutionContext, ViewRef, WatchInvalidationCommand, WatchRef,
} from "../../src/contracts/protocols.js";

declare const userHost: UserSessionExecutionContext;
declare const host: SessionExecutionContext;
declare const generalHost: GeneralExecutionContext;
declare const backgroundHost: BackgroundExecutionContext;
declare const input1: InputRef;
declare const input2: InputRef;
declare const generalInput: GeneralInputRef;
declare const modelCall: ModelCallRef;
declare const checkpoint: CheckpointRef;
declare const call: ToolCallRef;
declare const record: ContextRecordRef;
declare const revision: Revision;
declare const watch: WatchRef;
declare const nextWatch: WatchRef;
declare const proposal: ProposalRef;
declare const view: ViewRef;
declare const btc: ItemRef;
declare const eth: ItemRef;
declare const sol: ItemRef;
declare const draft: ProposalItemDraft;
declare const watchDraft: ObservationWatchDraft;
declare const clarification: ClarificationRef;
declare const fact: FactAttributionArgs["fact"];
declare const proposalEffect: BusinessEffectProof;
declare const product: BackgroundProduct;

const silent = { kind: "done", basis: "The input asks for no further action",
  outcome: { kind: "no_reply", reason: "no_action_required", explanation: "Persist the semantic disposition without sending a message" },
} satisfies InputProcessingArgs;
const memoryEffect = { kind: "memory", tool_call_ref: call, record_ref: record, revision } satisfies InputCompletionEffect;
const effects = [
  memoryEffect,
  { kind: "evidence", tool_call_ref: call, record_ref: record, revision },
  { kind: "watch", tool_call_ref: call, watch_ref: watch, revision },
  { kind: "attribution", tool_call_ref: call, attribution_record_ref: record, fact, revision },
  { kind: "proposal", effect: proposalEffect },
] satisfies readonly InputCompletionEffect[];
const memoryCompletion = { kind: "done", basis: "Reusable preference saved",
  outcome: { kind: "business_effect", effect: memoryEffect } } satisfies InputProcessingArgs;
const generalSilent = { basis: "Acknowledgement needs no reply", outcome: silent.outcome } satisfies GeneralToolArgsByName["record_general_input_processing"];
const generalSilentRequest = { kind: "general_tool", tool_name: "record_general_input_processing",
  host: { ...generalHost, input_ref: generalInput }, args: generalSilent } satisfies GeneralToolRequest;
const realClosure = { clarification_refs: [clarification], resolution: {
  kind: "abandoned_after_business_change", effect: proposalEffect } } satisfies ClarificationResolutionArgs;
// @ts-expect-error A silent disposition requires its explanation.
const unexplained: InputProcessingArgs = { kind: "done", basis: "done", outcome: { kind: "no_reply", reason: "no_action_required" } };
// @ts-expect-error Model failure is not semantic completion.
const failedCompletion: InputProcessingArgs = { kind: "done", basis: "timeout", outcome: { kind: "no_reply", reason: "model_timeout", explanation: "timeout" } };
// @ts-expect-error Reads are not persisted business effects.
const readEffect: InputCompletionEffect = { kind: "account_facts", tool_call_ref: call };
// @ts-expect-error Saving memory cannot close a proposal modification/cancellation barrier.
const memoryClosure: ClarificationResolutionArgs = { clarification_refs: [clarification], resolution: { kind: "abandoned_after_business_change", effect: memoryEffect } };
// @ts-expect-error Watch completion proof is also too broad for a Proposal barrier.
const watchClosure: BusinessEffectProof = { kind: "watch", tool_call_ref: call, watch_ref: watch, revision };

const remove = { kind: "remove", old_item_refs: [eth, sol] } satisfies ReplacementGroup;
const keepBtc = { proposal_ref: proposal, expected_view_ref: view, replacements: [remove],
  retained_item_refs: [btc], display_text: "Keep original BTC only" } satisfies ReplaceProposalItemsArgs;
const split = { kind: "replace", old_item_refs: [eth], new_items: [draft, draft] } satisfies ReplacementGroup;
const merge = { kind: "replace", old_item_refs: [eth, sol], new_items: [draft] } satisfies ReplacementGroup;
// @ts-expect-error At least one operation is required.
const emptyOperations: ReplaceProposalItemsArgs = { ...keepBtc, replacements: [] };
// @ts-expect-error Removal is explicit and does not accept replacement items.
const ambiguousRemove: ReplacementGroup = { kind: "remove", old_item_refs: [eth], new_items: [draft] };
// @ts-expect-error replace cannot hide deletion behind an empty new item set.
const emptyReplace: ReplacementGroup = { kind: "replace", old_item_refs: [eth], new_items: [] };
// @ts-expect-error A removed group must name at least one old member.
const emptyRemove: ReplacementGroup = { kind: "remove", old_item_refs: [] };

const batch = { version: 1, kind: "run_input", visible_input_refs: [input1, input2], active_input_ref: input1 } satisfies SessionInputCheckpoint;
const nextBoundary = { ...batch, active_input_ref: input2 } satisfies SessionInputCheckpoint;
const noActive = { ...batch, active_input_ref: null } satisfies SessionInputCheckpoint;
const generalBatch = { version: 1, kind: "run_input", visible_input_refs: [generalInput], active_input_ref: generalInput } satisfies GeneralInputCheckpoint;
const binding = { model_call_ref: modelCall, input_checkpoint_ref: checkpoint } satisfies ModelInputBinding;
const activeCompletion = { kind: "session_tool", tool_name: "record_input_processing",
  host: { ...host, input_ref: input1 }, args: silent } satisfies SessionToolRequest;
const noActiveRead = { kind: "general_tool", tool_name: "get_health_status", host: generalHost, args: {} } satisfies GeneralToolRequest;
// @ts-expect-error General inputs cannot enter Session active context.
const mixedBatch: SessionInputCheckpoint = generalBatch;
// @ts-expect-error Session inputs cannot enter General active context.
const mixedGeneralBatch: GeneralInputCheckpoint = batch;
// @ts-expect-error Model calls and checkpoints use different identity brands.
const wrongBinding: ModelInputBinding = { model_call_ref: checkpoint, input_checkpoint_ref: modelCall };
// @ts-expect-error Model arguments cannot choose a different active input.
const chosenActive: InputProcessingArgs = { ...silent, input_ref: input2 };
// @ts-expect-error Completion requires an active input even if a model call exists.
const inactiveCompletion: SessionToolRequest = { kind: "session_tool", tool_name: "record_input_processing", host, args: silent };
// @ts-expect-error General completion also requires an active General input.
const inactiveGeneralCompletion: GeneralToolRequest = { kind: "general_tool", tool_name: "record_general_input_processing", host: generalHost, args: generalSilent };
// @ts-expect-error A current Session user cannot be selected from General history.
const wrongUserHost: UserSessionExecutionContext = { ...userHost, input_ref: generalInput };
declare const unboundHost: Omit<UserSessionExecutionContext, "model_call_ref">;
// @ts-expect-error Same-Run input identity is insufficient without its persisted model call binding.
const noModelBinding: SessionToolRequest = { kind: "session_tool", tool_name: "record_order_confirmation", host: unboundHost, args: { view_ref: view, item_refs: [btc], decision: "approve" } };

const cancellation = { kind: "observation", watch_ref: watch, expected_revision: revision, reason: "No longer needed" } satisfies ToolArgsByName["cancel_watch"];
const replacement = { ...cancellation, draft: watchDraft } satisfies ToolArgsByName["replace_watch"];
const watchCall = { kind: "session_tool", tool_name: "replace_watch", host: { ...host, input_ref: input1 }, args: replacement } satisfies SessionToolRequest;
const cancelled = { watch_ref: watch, revision, status: "cancelled" } satisfies ToolResultByName["cancel_watch"];
const replaced = { previous_watch_ref: watch, previous_revision: revision, watch_ref: nextWatch, revision, registration: "pending" } satisfies ToolResultByName["replace_watch"];
const timerCancel = { kind: "session_tool", tool_name: "cancel_discussion_timer", host: userHost,
  args: { kind: "discussion_timer", watch_ref: watch, expected_revision: revision, reason: "User cancelled the reminder" } } satisfies SessionToolRequest;
const automatic = { session_ref: userHost.scope.session_ref, watch_ref: watch, expected_revision: revision, reason: "scope_exited" } satisfies WatchInvalidationCommand;
declare const coreWatches: CoreWatchCommands;
type AutomaticEntry = typeof coreWatches.invalidate_watch_if_inapplicable;
// @ts-expect-error Cancellation must compare the current revision.
const noRevision: ToolArgsByName["cancel_watch"] = { kind: "observation", watch_ref: watch, reason: "cancel" };
// @ts-expect-error Ordinary replacement cannot alter a timer's due time.
const timerReplacement: ToolArgsByName["replace_watch"] = { ...replacement, kind: "discussion_timer" };
// @ts-expect-error Timer cancellation requires a current real user input.
const timerFromWatch: SessionToolRequest = { ...timerCancel, host: { ...host, input_ref: input1 } };
// @ts-expect-error A model cannot select the Session scope of ordinary cancellation.
const chosenScope: ToolArgsByName["cancel_watch"] = { ...cancellation, session_ref: userHost.scope.session_ref };
// @ts-expect-error General cannot mutate Session Watches.
const generalCancel: GeneralToolRequest = { kind: "general_tool", tool_name: "cancel_watch", host: generalHost, args: cancellation };
// @ts-expect-error Automatic invalidation is not a model tool.
const modelInvalidation: keyof ToolArgsByName = "invalidate_watch_if_inapplicable";
// @ts-expect-error Internal invalidation does not fabricate a user input.
const fakeAutomaticInput: WatchInvalidationCommand = { ...automatic, input_ref: userHost.input_ref };
// @ts-expect-error Replacement receipt must identify the new stable Watch.
const lostNewWatch: ToolResultByName["replace_watch"] = { previous_watch_ref: watch, previous_revision: revision, revision, registration: "pending" };

const background = { kind: "background_result", tool_name: "submit_background_result", host: backgroundHost, payload: product } satisfies BackgroundResultRequest;
// @ts-expect-error Background result storage has one fixed name.
const arbitraryBackgroundName: BackgroundResultRequest = { ...background, tool_name: "record_memory" };
// @ts-expect-error Session Run cannot use the background result entry.
const sessionBackground: SessionToolRequest = { kind: "session_tool", tool_name: "submit_background_result", host: userHost, args: product };
// @ts-expect-error A background Job identity is not a Session host.
const backgroundSession: SessionToolRequest = { kind: "session_tool", tool_name: "replace_watch", host: backgroundHost, args: replacement };

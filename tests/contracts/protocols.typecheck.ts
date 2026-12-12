// Compile only: no handlers, adapters or executable fake implementations.
import type {
  AccountRef, ArrangementIntent, BackgroundJobAuthorization, BackgroundProduct,
  BackgroundResultRequest, BindingRef, CoreConfirmationCommand, DecimalString,
  EpisodeRef, FactAttributionArgs, FillRef, InputRef, ItemRef, MessageRef,
  OrderIntent, ProposalItemDraft, Revision, SessionRef, SessionToolRequest,
  SourceVersion, SystemVersionIntent, SystemVersionRef, TimerIntent,
  ToolArgsByName, ToolResultByName, UserSessionExecutionContext, ViewRef, WatchRef,
} from "../../src/contracts/protocols.js";

declare const account: AccountRef;
declare const binding: BindingRef;
declare const session: SessionRef;
declare const episode: EpisodeRef;
declare const item: ItemRef;
declare const arrangementItem: ItemRef;
declare const view: ViewRef;
declare const watch: WatchRef;
declare const message: MessageRef;
declare const version: SystemVersionRef;
declare const source: SourceVersion;
declare const decimal: DecimalString;
declare const order: OrderIntent;
declare const system: SystemVersionIntent;
declare const timer: TimerIntent;
declare const fill: FillRef;
declare const revision: Revision;
declare const userHost: UserSessionExecutionContext;
declare const nonUserInput: InputRef;

type Accept<T extends true> = T;
type Assignable<A, B> = [A] extends [B] ? true : false;

const arrangement = {
  judgment: "Wait for confirmation", capital: "Use allocated funds only",
  risk: "Stop when the stated thesis fails", scope: { kind: "session", session_ref: session },
} satisfies ArrangementIntent;
const proposals = [
  { kind: "order", intent: order },
  { kind: "system_version", intent: system },
  { kind: "account_bind", intent: { action: "bind", account_ref: account } },
  { kind: "account_unbind", intent: { action: "unbind", binding_ref: binding } },
  { kind: "discussion_timer", intent: timer },
  { kind: "arrangement", intent: arrangement },
] satisfies readonly ProposalItemDraft[];
// @ts-expect-error A bind item cannot carry an unbind payload.
const mixedBinding: ProposalItemDraft = { kind: "account_bind", intent: { action: "unbind", binding_ref: binding } };
// @ts-expect-error A decision needs an explicit applicability scope.
const scopelessArrangement: ArrangementIntent = { judgment: "wait", capital: "none", risk: "none" };

type ProposalKinds = Accept<Assignable<ProposalItemDraft["kind"],
  "order" | "system_version" | "account_bind" | "account_unbind" | "discussion_timer" | "arrangement">>;
const systemAndArrangement = {
  view_ref: view, items: [{ kind: "system_version", item_ref: item }, { kind: "arrangement", item_ref: arrangementItem }], decision: "approve",
} satisfies ToolArgsByName["record_system_confirmation"];
const arrangementOnly = {
  view_ref: view, items: [{ kind: "arrangement", item_ref: item }], decision: "approve",
} satisfies ToolArgsByName["record_system_confirmation"];
const coreSystem = { kind: "record_system_confirmation", session_ref: session,
  input_ref: userHost.input_ref, args: arrangementOnly } satisfies CoreConfirmationCommand;
type SelectedSystemItem = ToolArgsByName["record_system_confirmation"]["items"][number];
// @ts-expect-error Orders cannot join system/arrangement confirmation.
type OrderSelection = Accept<Assignable<{ kind: "order"; item_ref: ItemRef }, SelectedSystemItem>>;
// @ts-expect-error Bindings cannot join system/arrangement confirmation.
type BindingSelection = Accept<Assignable<{ kind: "account_bind"; item_ref: ItemRef }, SelectedSystemItem>>;
// @ts-expect-error Timers cannot join system/arrangement confirmation.
type TimerSelection = Accept<Assignable<{ kind: "discussion_timer"; item_ref: ItemRef }, SelectedSystemItem>>;

const observation = { kind: "create", draft: { kind: "observation", system_version_ref: version,
  scope: { kind: "episodes", episode_refs: [episode] }, condition: "Price crosses the stated threshold", purpose: "Reassess" },
} satisfies ToolArgsByName["register_watch"];
const existingWatch = { kind: "existing", watch_ref: watch } satisfies ToolArgsByName["register_watch"];
// @ts-expect-error Ordinary creation cannot manufacture a discussion timer.
const inventedTimer: ToolArgsByName["register_watch"] = { kind: "create", draft: { ...observation.draft, kind: "discussion_timer" } };
const outgoing = { content: "Saved" } satisfies ToolArgsByName["enqueue_message"];
// @ts-expect-error The model cannot choose the destination MessageRef.
const overwrite: ToolArgsByName["enqueue_message"] = { content: "replacement", message_ref: message };

declare const preidentifiedMessage: { content: string; message_ref: MessageRef };
// @ts-expect-error Passing through a variable must not bypass core-assigned message identity.
const indirectOverwrite: ToolArgsByName["enqueue_message"] = preidentifiedMessage;

const accountFacts = {
  account_ref: account, observed_at_ms: timer.due_at_ms, source,
  balances: { kind: "known", value: [{ asset: "USD", total: decimal, available: decimal }] },
  positions: { kind: "known", value: [] },
  open_orders: { kind: "partial", value: [], missing: ["History window unavailable"] },
  margin: { kind: "unknown", reason: "Adapter did not return margin" },
} satisfies ToolResultByName["get_account_facts"];
// @ts-expect-error References and time alone are not an account snapshot.
const referencesOnly: ToolResultByName["get_account_facts"] = { account_ref: account, observed_at_ms: timer.due_at_ms, source };
// @ts-expect-error Financial amounts must not pass through number.
const numericBalance: ToolResultByName["get_account_facts"]["balances"] = { kind: "known", value: [{ asset: "USD", total: 10, available: decimal }] };
// @ts-expect-error Unknown is distinct from a known empty collection.
const unknownPositions: ToolResultByName["get_account_facts"]["positions"] = { kind: "unknown", value: [] };

const recapAuthorization = { job_kind: "recap", product_kind: "recap",
  authorized: { kind: "recap", episode_refs: [episode], sources: [source], target: { kind: "create" } },
} satisfies BackgroundJobAuthorization;
const messageAuthorization = { job_kind: "context_compaction", product_kind: "message_summary",
  authorized: { kind: "message_summary", sources: [{ message_ref: message }] },
} satisfies BackgroundJobAuthorization;
const summaryAuthorization = { job_kind: "context_compaction", product_kind: "summary",
  authorized: { kind: "summary", sources: [source], target: { kind: "create" } },
} satisfies BackgroundJobAuthorization;
const memoryAuthorization = { job_kind: "context_compaction", product_kind: "memory",
  authorized: { kind: "memory", sources: [source], target: { kind: "revise", record_ref: source.record_ref, expected_revision: revision } },
} satisfies BackgroundJobAuthorization;
type CompactionProducts = Accept<Assignable<Extract<BackgroundJobAuthorization,
  { job_kind: "context_compaction" }>["product_kind"], "summary" | "memory" | "message_summary">>;
// @ts-expect-error A recap Job cannot authorize memory output.
const wrongJob: BackgroundJobAuthorization = { job_kind: "recap", product_kind: "memory", authorized: { kind: "memory", sources: [source], target: { kind: "create" } } };
// @ts-expect-error Message summaries read messages, not context revision references.
const wrongSources: BackgroundJobAuthorization = { job_kind: "context_compaction", product_kind: "message_summary", authorized: { kind: "message_summary", sources: [source] } };
declare const backgroundHost: BackgroundResultRequest["host"];
declare const memoryProduct: Extract<BackgroundProduct, { kind: "memory" }>;
const backgroundResult = { kind: "background_result", tool_name: "submit_background_result", host: backgroundHost,
  payload: memoryProduct } satisfies BackgroundResultRequest;
// @ts-expect-error Core loads authorization from the Job, never from transport fields.
const forgedBackgroundAuthorization: BackgroundResultRequest = { kind: "background_result", tool_name: "submit_background_result", host: { ...backgroundHost, authorization: recapAuthorization }, payload: memoryProduct };

const attribution = { fact: { kind: "fill", fill_ref: fill }, target: { kind: "episode", episode_ref: episode },
  basis: "User corrected the episode", expected_revision: revision } satisfies FactAttributionArgs;
const pendingAttribution = { ...attribution, target: { kind: "unresolved" } } satisfies FactAttributionArgs;
const groundedAttribution = { kind: "session_tool", tool_name: "record_fact_attribution",
  args: attribution, host: userHost } satisfies SessionToolRequest;
// @ts-expect-error A Watch/non-user InputRef cannot authorize manual attribution.
const ungroundedAttribution: SessionToolRequest = { kind: "session_tool", tool_name: "record_fact_attribution", args: attribution, host: { ...userHost, input_ref: nonUserInput } };
// @ts-expect-error Optimistic concurrency requires expected_revision.
const unversionedAttribution: FactAttributionArgs = { fact: attribution.fact, target: attribution.target, basis: "correction" };
// @ts-expect-error A model parameter cannot select its authorizing user input.
const forgedAttribution: FactAttributionArgs = { ...attribution, input_ref: userHost.input_ref };

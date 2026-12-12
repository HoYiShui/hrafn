// Compile-only contracts: no parser, handler or simulated business implementation.
import type {
  ContextRecordRef, CoreConfirmationCommand, DeliveryOperation, EpisodeRef,
  EvidenceArgs, EvidenceContent, EvidenceReceipt, FactAttributionArgs, FactAttributionReceipt,
  FillRef, GeneralExecutionContext, GeneralToolRequest, GeneralUserInputRef,
  HealthSettingCommand, InputRef, MessageRef, Revision, SessionExecutionContext, SessionToolRequest, SourceVersion, TelegramTarget,
  SystemVersionRef, TimestampMs, ToolArgsByName, UserSessionExecutionContext,
} from "../../src/contracts/protocols.js";

declare const record: ContextRecordRef;
declare const message: MessageRef;
declare const confirmation: ToolArgsByName["record_order_confirmation"];
declare const revision: Revision;
declare const source: SourceVersion;
declare const version: SystemVersionRef;
declare const episode: EpisodeRef;
declare const fill: FillRef;
declare const at: TimestampMs;
declare const userHost: UserSessionExecutionContext;
declare const generalHost: GeneralExecutionContext;
declare const generalUser: GeneralUserInputRef;
declare const sessionInput: InputRef;
declare const generalRequest: GeneralToolRequest;
declare const evidenceReceipt: EvidenceReceipt;

const content = {
  claim: "Publication revised the event date",
  sources: [{ kind: "publication", uri: "https://example.org/revision", publisher: "Example" }],
  event_time: { kind: "unknown", reason: "The source did not specify it" },
  published_time: { kind: "known", at_ms: at },
  acquired_time: { kind: "known", at_ms: at },
  market: { kind: "market", venue: "example", instrument: "BTC", basis: "index", description: "USD index" },
  verification: { kind: "checked", method: "Read primary publication", checked_claim: "Publication date", limitations: "Underlying event unverified" },
  assessments: [{ relation: "contradicts", target: { kind: "record", source } }],
  dependents: [{ kind: "system_version", system_version_ref: version }],
} satisfies EvidenceContent;
const evidence = { kind: "evidence", content } satisfies EvidenceArgs;
const correction = { kind: "correction", content, reason: "Primary source corrected",
  correction: { kind: "replace", record_ref: record, expected_revision: revision } } satisfies EvidenceArgs;
const counter = { kind: "correction", content, reason: "Independent contradicting source",
  correction: { kind: "counterevidence", against: source } } satisfies EvidenceArgs;
const request = { kind: "session_tool", tool_name: "record_evidence", args: correction, host: userHost } satisfies SessionToolRequest;
const firstStatement = { kind: "evidence", content: { ...content,
  claim: "User reports large-holder activity; not independently verified",
  sources: [{ kind: "current_input" }], assessments: [], dependents: [],
  verification: { kind: "unverified", limitations: "Only the user's statement is known" },
} } satisfies EvidenceArgs;
const firstStatementRequest = { kind: "session_tool", tool_name: "record_evidence",
  args: firstStatement, host: userHost } satisfies SessionToolRequest;
declare const sessionHost: SessionExecutionContext;
const watchEvidence = { kind: "session_tool", tool_name: "record_evidence",
  args: { kind: "evidence", content: { ...content, claim: "Watch observed the published revision",
    sources: [{ kind: "current_input" }], assessments: [], dependents: [] } },
  host: { ...sessionHost, input_ref: sessionInput },
} satisfies SessionToolRequest;
// @ts-expect-error Every evidence call requires a host input, even publication-only evidence.
const noEvidenceInput: SessionToolRequest = { ...request, args: evidence, host: sessionHost };
// @ts-expect-error The model cannot select an input identity in a source.
const chosenInput: EvidenceContent["sources"][number] = { kind: "current_input", input_ref: sessionInput };
// @ts-expect-error Independent counterevidence must still name its target.
const noAgainst: EvidenceArgs = { ...counter, correction: { kind: "counterevidence" } };
// @ts-expect-error Replacement must name the expected revision.
const noCas: EvidenceArgs = { ...correction, correction: { kind: "replace", record_ref: record } };
// @ts-expect-error Unknown time requires the reason, not a fabricated timestamp.
const unknownTime: EvidenceContent["event_time"] = { kind: "unknown", at_ms: at };
// @ts-expect-error Relationships have typed business refs, not arbitrary tables.
const rawTarget: EvidenceContent["dependents"][number] = { kind: "table", table: "accounts", id: "any" };
// @ts-expect-error The model cannot choose cross-Session write destinations.
const crossSessionWrite: EvidenceArgs = { ...evidence, session_ref: userHost.scope.session_ref };
// @ts-expect-error There is no naked link CRUD model tool.
const nakedLink: keyof ToolArgsByName = "add_link";
// @ts-expect-error Evidence is not a memory payload.
const evidenceAsMemory: ToolArgsByName["record_memory"] = evidence;

const newRound = { fact: { kind: "fill", fill_ref: fill }, expected_revision: revision, basis: "User explicitly identified a new round",
  target: { kind: "new_episode", system_version_ref: version,
    start: { fact: { kind: "fill", fill_ref: fill }, started_at_ms: at },
    previous: { kind: "ended_episode", episode_ref: episode, closure: source } },
} satisfies FactAttributionArgs;
const firstRound = { ...newRound, target: { ...newRound.target, previous: { kind: "first_episode" } } } satisfies FactAttributionArgs;
const newRoundCall = { kind: "session_tool", tool_name: "record_fact_attribution", args: newRound, host: userHost } satisfies SessionToolRequest;
const receipt = { fact: newRound.fact, target: { kind: "episode", episode_ref: episode, disposition: "created" },
  input_ref: userHost.input_ref, attribution_record_ref: record, revision } satisfies FactAttributionReceipt;
// @ts-expect-error The core-allocated EpisodeRef is required in the successful created receipt.
const unresolvedAllocation: FactAttributionReceipt = { ...receipt, target: { kind: "episode", disposition: "created" } };
// @ts-expect-error New rounds need a real participation fact, not just a start date.
const inventedStart: FactAttributionArgs = { ...newRound, target: { ...newRound.target, start: { started_at_ms: at } } };
// @ts-expect-error An ongoing round cannot be ended by this attribution request.
const forceEnd: FactAttributionArgs = { ...newRound, target: { ...newRound.target, previous: { kind: "force_end", episode_ref: episode } } };
// @ts-expect-error There is no free create_episode model tool.
const createEpisode: keyof ToolArgsByName = "create_episode";

const globalCompletion = { kind: "general_tool", tool_name: "record_general_input_processing", host: { ...generalHost, input_ref: generalUser },
  args: { basis: "Global discussion answered", outcome: { kind: "reply", reply: { content: "Current system health" } } } } satisfies GeneralToolRequest;
const globalHealth = { kind: "general_tool", tool_name: "get_health_status", host: generalHost, args: {} } satisfies GeneralToolRequest;
// @ts-expect-error General cannot invoke attribution, even with a real General user message.
const globalAttribution: GeneralToolRequest = { kind: "general_tool", tool_name: "record_fact_attribution", host: generalHost, args: newRound };
// @ts-expect-error A General host cannot be laundered into a Session envelope.
const mixedHost: SessionToolRequest = { kind: "session_tool", tool_name: "record_fact_attribution", host: generalHost, args: newRound };
// @ts-expect-error A General input is not a Session user approval input.
const globalApproval: CoreConfirmationCommand = { kind: "record_order_confirmation", session_ref: userHost.scope.session_ref, input_ref: generalUser, args: confirmation };
// @ts-expect-error Even an authenticated General input cannot become a Session user input.
const forgedUserInput: UserSessionExecutionContext["input_ref"] = generalUser;
// @ts-expect-error General completion cannot mark a Session input processed.
const mixedInput: GeneralExecutionContext = { ...generalHost, input_ref: sessionInput };
// @ts-expect-error Entire General request unions remain separate from Session capabilities.
const sessionRequest: SessionToolRequest = generalRequest;

const target = { channel: "telegram", chat_id: "test", topic: { kind: "general" } } satisfies TelegramTarget;
const setting = { kind: "update_health_setting", input_ref: generalUser, expected_revision: revision, enabled: false, target } satisfies HealthSettingCommand;
// @ts-expect-error Setting changes need a real authenticated General input.
const nongroundedSetting: HealthSettingCommand = { ...setting, input_ref: generalHost.input_ref };
const unpin = { kind: "unpin", message: { send_ref: message, target, remote_message_id: "feature-message" }, setting_revision: revision } satisfies DeliveryOperation;
// @ts-expect-error Unpin must name this feature's fixed remote message, never all messages.
const unpinAll: DeliveryOperation = { kind: "unpinAll", target, setting_revision: revision };
// @ts-expect-error Editing requires both a fixed remote identity and content.
const editWithoutContent: DeliveryOperation = { ...unpin, kind: "edit" };

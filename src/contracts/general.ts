import { memory_correction, memory_quote, personal_memory } from "./personal-memory.js";
import { personal_study_summary } from "./study.js";
import { personal_watch_summary } from "./personal-watch.js";
import { personal_turns } from "./personal.js";
import { side_chat_context } from "./side-chat.js";
import { z } from "zod";
import { candles_result, is_market_tool, market_catalog, market_snapshot_result, market_tool, parse_market_result,
  type MarketResultByName } from "./market.js";
import { parse_json_with_unique_keys } from "./strict-json.js";
import type { GeneralInputRef, GeneralToolArgsByName, GeneralToolRequest, GeneralToolResultByName, HealthStatus,
  ClaimGeneration, ConversationScopeRef, MessageRef, ModelCallRef, RunRef, ToolCallRef, ToolOutcome } from "./protocols.js";

export const model_reply_text_limit = 4096;
const text = z.string().min(1).max(model_reply_text_limit).refine(value => value.trim() !== "" && value.isWellFormed() && !value.includes("\0"));
const reply = z.strictObject({ content: text });
const reply_outcome = z.strictObject({ kind: z.literal("reply"), reply });
const silent_outcome = z.strictObject({ kind: z.literal("no_reply"), reason: z.enum(["no_action_required", "already_addressed"]), explanation: text });
const memory_outcome = z.strictObject({ kind: z.literal("personal_memory_edit"), edit: memory_correction, quote: memory_quote, reply });
export const standard_completion = z.strictObject({ basis: text, outcome: z.discriminatedUnion("kind", [reply_outcome, silent_outcome]) });
export const completion = standard_completion.extend({
  outcome: z.discriminatedUnion("kind", [reply_outcome, silent_outcome, memory_outcome]),
});
const health = z.strictObject({});
const id = z.string().min(1).max(256).refine(value => value.isWellFormed() && !value.includes("\0"));
const tool_call_ref = z.custom<ToolCallRef>(value => z.uuid().safeParse(value).success);
const input_ref = z.custom<GeneralInputRef>(value => z.uuid().safeParse(value).success);
const host = z.strictObject({
  scope: z.strictObject({ kind: z.literal("general"), scope_ref: z.custom<ConversationScopeRef>(value => id.safeParse(value).success) }),
  run_ref: z.custom<RunRef>(value => z.uuid().safeParse(value).success),
  claim_generation: z.custom<ClaimGeneration>(value => z.int().positive().safeParse(value).success),
  tool_call_ref, model_call_ref: z.custom<ModelCallRef>(value => z.uuid().safeParse(value).success), input_ref,
});
export const general_work = host.pick({ scope: true, run_ref: true, claim_generation: true });
export const general_access_request = general_work.extend({ bound_inputs_only: z.literal(true).optional() });
const envelope = z.strictObject({ kind: z.literal("general_tool"), host });
function command<N extends keyof GeneralToolArgsByName, T extends z.ZodType>(name: N, args: T, description: string) {
  return envelope.extend({ tool_name: z.literal(name), args }).describe(description);
}
export const general_request = z.discriminatedUnion("tool_name", [
  command("get_candles", ...market_catalog.get_candles), command("get_market_snapshot", ...market_catalog.get_market_snapshot),
  command("get_health_status", health, "Read core readiness, pending deliveries and data availability."),
  command("record_general_input_processing", completion, "Finish this input with one reply or a reason for silence. Call only once."),
]);
export type GeneralRequest = z.infer<typeof general_request>;
type GeneralResult = HealthProjection | GeneralToolResultByName["record_general_input_processing"]
  | MarketResultByName[keyof MarketResultByName];
type HealthProjection = {
  desired: Pick<HealthStatus["desired"], "enabled" | "revision"> | null;
  pending: Pick<HealthStatus["pending"][number], "operation" | "status">[];
  core: "ready"; accounts: "not_connected"; market_data: "not_connected" | "configured";
};
export const health_result = z.strictObject({ core: z.literal("ready"), accounts: z.literal("not_connected"),
  market_data: z.enum(["not_connected", "configured"]), desired: z.strictObject({ enabled: z.boolean(),
    revision: z.custom<HealthStatus["desired"]["revision"]>(v => z.int().positive().safeParse(v).success) }).nullable(),
  pending: z.array(z.strictObject({ operation: z.enum(["send", "pin", "unpin", "edit"]),
    status: z.enum(["queued", "sending", "response_lost"]) })),
}) satisfies z.ZodType<HealthProjection>;
export const completion_result = z.strictObject({ input_ref,
  message_refs: z.array(z.custom<MessageRef>(value => z.uuid().safeParse(value).success)).max(1),
}) satisfies z.ZodType<GeneralToolResultByName["record_general_input_processing"]>;

const receipt = z.strictObject({ schema_version: z.literal(1), kind: z.literal("general_tool"), tool_call_ref });
const accepted = z.strictObject({ kind: z.literal("accepted"), value: completion_result });
export const tool_receipt = z.discriminatedUnion("tool_name", [
  receipt.extend({ tool_name: z.literal("get_health_status"), outcome: accepted.extend({ value: health_result }) }),
  receipt.extend({ tool_name: z.literal("get_candles"), outcome: accepted.extend({ value: candles_result }) }),
  receipt.extend({ tool_name: z.literal("get_market_snapshot"), outcome: accepted.extend({ value: market_snapshot_result }) }),
  receipt.extend({ tool_name: z.literal("record_general_input_processing"), outcome: z.union([accepted,
    z.strictObject({ kind: z.literal("duplicate"), canonical_tool_call_ref: tool_call_ref, result: accepted })]) }),
]);

export const general_access = general_work.extend({
  schema_version: z.literal(1), kind: z.literal("general_access"), input_ref: input_ref.nullable(), allowed: z.boolean(),
  receipts: z.array(tool_receipt).max(32), personal_history: personal_turns.optional(),
  personal_memory: personal_memory.optional(),
  study_summary: personal_study_summary.optional(),
  watch_summary: personal_watch_summary.optional(),
  side_chat: side_chat_context.optional(),
});

export const general_access_response = general_access.extend({ core_instance: z.uuidv4() });

export function parse_general_tool_result(tool_name: GeneralRequest["tool_name"], args: unknown, value: unknown) {
  if (is_market_tool(tool_name)) return parse_market_result(market_tool.parse({ tool_name, args }), value);
  return tool_name === "get_health_status" ? health_result.parse(value) : completion_result.parse(value);
}

type Matches<T, U extends T> = U;
export type VerifiedGeneralRequest = Matches<GeneralToolRequest, GeneralRequest>;
export type VerifiedGeneralOutcome = Matches<ToolOutcome<GeneralResult>,
  z.infer<typeof tool_receipt>["outcome"]>;

function input_schema(schema: z.ZodType) {
  const { $schema, ...fields } = z.toJSONSchema(schema, { target: "draft-7" });
  return { ...fields, type: "object" as const };
}

export const general_tools = [
  { name: "get_candles", description: market_catalog.get_candles[1], input_schema: input_schema(market_catalog.get_candles[0]) },
  { name: "get_market_snapshot", description: market_catalog.get_market_snapshot[1],
    input_schema: input_schema(market_catalog.get_market_snapshot[0]) },
  { name: "get_health_status", description: "Read core readiness, pending deliveries and data availability.", input_schema: input_schema(health) },
  { name: "record_general_input_processing", description: "Finish this input with one reply or a reason for silence. Call only once.",
    input_schema: input_schema(standard_completion) },
] satisfies { name: keyof GeneralToolArgsByName; description: string; input_schema: { type: "object" } }[];
export const personal_memory_completion_schema = input_schema(completion);

const count = z.int().nonnegative();
const document_citation = z.object({ cited_text: z.string(), document_index: count, document_title: z.string().nullable() });
const citation = z.discriminatedUnion("type", [
  document_citation.extend({ type: z.literal("char_location"), start_char_index: count, end_char_index: count }),
  document_citation.extend({ type: z.literal("page_location"), start_page_number: count, end_page_number: count }),
  document_citation.extend({ type: z.literal("content_block_location"), start_block_index: count, end_block_index: count }),
  z.object({ type: z.literal("search_result_location"), cited_text: z.string(), title: z.string().nullable(), source: z.string(),
    search_result_index: count, start_block_index: count, end_block_index: count }),
  z.object({ type: z.literal("web_search_result_location"), cited_text: z.string(), title: z.string().nullable(),
    url: z.string(), encrypted_index: z.string() }),
]);
// Only the assistant side of a tool continuation can replay these blocks.
export const assistant_blocks = [
  z.object({ type: z.literal("text"), text: z.string(), citations: z.array(citation).nullable().exactOptional() }),
  z.strictObject({ type: z.literal("thinking"), thinking: z.string(), signature: z.string() }),
  z.strictObject({ type: z.literal("redacted_thinking"), data: z.string() }),
] as const;
export const general_assistant_content = z.array(z.union([...assistant_blocks,
  ...general_request.options.map(({ shape }) => z.strictObject({ type: z.literal("tool_use"), id, name: shape.tool_name, input: shape.args,
    caller: z.strictObject({ type: z.literal("direct") }).exactOptional() })),
])).min(1).max(32);
export const response = z.object({ role: z.literal("assistant"), type: z.literal("message"), id,
  stop_reason: z.enum(["tool_use", "end_turn", "stop_sequence"]), content: general_assistant_content,
  usage: z.object({ input_tokens: count, output_tokens: count, cache_read_input_tokens: count.nullish(),
    cache_creation_input_tokens: count.nullish() }),
});

export class TruncatedMessageError extends Error {}

export function parse_complete_message(response_json: string) {
  const raw = parse_json_with_unique_keys(response_json);
  if (raw && typeof raw === "object" && "stop_reason" in raw && raw.stop_reason === "max_tokens") {
    throw new TruncatedMessageError("Incomplete model reply");
  }
  return raw;
}

type AssistantBlock = z.infer<(typeof assistant_blocks)[number]>;
export function build_tool_batch<N extends string>(content: (AssistantBlock | { type: "tool_use"; id: string; name: N; input: unknown })[],
  stop_reason: string, finish: N, serialize: (name: N, input: unknown) => string) {
  const calls = content.filter(block => block.type === "tool_use");
  if ((stop_reason === "tool_use") !== !!calls.length || new Set(calls.map(call => call.id)).size !== calls.length) {
    throw new Error("Invalid tool batch");
  }
  if (!calls.length) {
    const reply = content.filter(b => b.type === "text").map(b => b.text).join("\n");
    const input = completion.parse({ basis: "Final model reply", outcome: { kind: "reply", reply: { content: reply } } });
    calls.push({ type: "tool_use", id: "final_reply", name: finish,
      input: finish === "record_input_processing" ? { kind: "done", ...input } : input });
  }
  if (calls.length !== 1 && calls.some(call => {
    if (call.name !== "record_general_input_processing") return false;
    const parsed = completion.safeParse(call.input);
    return parsed.success && parsed.data.outcome.kind === "personal_memory_edit";
  })) throw new Error("A personal memory edit must finish the input on its own");
  const tools = calls.map(({ id, name, input }) => ({ tool_use_id: id, tool_name: name, args_json: serialize(name, input) }));
  if (new Set(tools.filter(t => t.tool_name === finish).map(t => t.args_json)).size > 1) throw new Error("Conflicting dispositions");
  return tools;
}

export function parse_general_reply(response_json: string) {
  const { content, stop_reason, usage } = response.parse(parse_complete_message(response_json));
  const tools = build_tool_batch(content, stop_reason, "record_general_input_processing", (_, input) => JSON.stringify(input));
  return { content, tools, usage };
}

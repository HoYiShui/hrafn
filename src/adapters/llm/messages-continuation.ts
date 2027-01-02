import { z } from "zod";
import { requires_session_tool_offer, session_request } from "../../contracts/conversation.js";
import { assistant_blocks, general_request, model_reply_text_limit, response } from "../../contracts/general.js";
import { parse_json_with_unique_keys } from "../../contracts/strict-json.js";
import { is_discussion_only_input } from "../http/protocol.js";
import { EmptyMessagesStreamError, parse_tool_input_fragment } from "./messages-stream.js";

export type RepairToolCall = (call: Readonly<{ id: string; name: string; input: unknown }>) => unknown;
export type ModelContinuation = {
  kind: "text" | "truncated_tool_input" | "invalid_tool_input" | "missing_results";
  request_json: string;
  response_json: string;
};

// Inspection only. Executable replies must still pass the complete scope-specific parser.
const tool = z.strictObject({ type: z.literal("tool_use"), id: response.shape.id, name: z.string().min(1),
  input: z.unknown(), caller: z.strictObject({ type: z.literal("direct") }).exactOptional() });
const output = response.extend({ stop_reason: z.union([response.shape.stop_reason, z.literal("max_tokens")]),
  content: z.array(z.discriminatedUnion("type", [...assistant_blocks, tool])).max(32) });

function decode_tool_input(text: string): unknown {
  // Remove one trailing object comma only outside strings. Never invent missing values or delimiters.
  const json = text.replace(/([^\s{])[ \t\r\n]*,[ \t\r\n]*}[ \t\r\n]*$/, "$1}");
  return parse_tool_input_fragment(json);
}

function is_discussion_only_request(content: unknown) {
  if (typeof content !== "string") return false;
  const { inputs } = z.object({ inputs: z.array(z.object({ active: z.boolean(), kind: z.string(),
    channel: z.string().optional(), text: z.string().optional() })) }).parse(JSON.parse(content));
  const active = inputs.filter(input => input.active);
  return active.length === 1 && active[0]?.kind === "user_message" && active[0].channel === "http"
    && is_discussion_only_input(active[0].text ?? "");
}

export function prepare_messages_reply(scope: "general" | "session", request_json: string, response_json: string,
  check_echo: (json: string) => void, repair_tool_call?: RepairToolCall): { response_json: string; continuation?: ModelContinuation } {
  const raw = parse_json_with_unique_keys(response_json);
  const { content, stop_reason } = output.parse(raw);
  const calls = content.filter(block => block.type === "tool_use");
  const truncated = stop_reason === "max_tokens";
  if ((!truncated && (stop_reason === "tool_use") !== !!calls.length) || new Set(calls.map(call => call.id)).size !== calls.length) {
    throw new Error("Invalid tool batch");
  }
  const text = content.filter(block => block.type === "text").map(block => block.text).join("\n");
  if (!text.isWellFormed() || text.includes("\0")) throw new Error("Invalid Messages text");
  if (!calls.length && !text.trim()) throw new EmptyMessagesStreamError();
  if (!truncated && !calls.length) return { response_json };

  const body = JSON.parse(request_json);
  const definitions = scope === "general" ? general_request.options : session_request.options;
  const errors: string[] = [];
  let repaired = false;
  let incomplete = false;
  for (const call of calls) {
    const definition = definitions.find(option => option.shape.tool_name.value === call.name);
    if (!definition) throw new Error("Unknown tool");
    if (!body.tools.some((item: { name: string }) => item.name === call.name)) {
      // Send only complete, unmodified calls to Core for a paired rejection.
      if (scope === "session" && !truncated && definition.shape.args.safeParse(call.input).success
        && (requires_session_tool_offer(call.name)
          || (call.name === "draw_chart" && is_discussion_only_request(body.messages[0]?.content)))) continue;
      throw new Error("Unknown tool");
    }
    if (truncated) {
      if (!definition.shape.args.safeParse(call.input).success) incomplete = true;
      continue;
    }
    let input = typeof call.input === "string" ? decode_tool_input(call.input) : call.input;
    if (repair_tool_call && !definition.shape.args.safeParse(input).success) {
      const candidate = repair_tool_call({ id: call.id, name: call.name, input: structuredClone(input) });
      if (candidate !== undefined) input = parse_json_with_unique_keys(JSON.stringify(candidate));
    }
    if (input !== call.input) check_echo(JSON.stringify(input));
    const result = definition.shape.args.safeParse(input);
    if (!result.success) {
      if (result.error.issues.some(issue => issue.code === "too_big" && issue.origin === "string" &&
        issue.maximum === model_reply_text_limit)) throw result.error;
      const issue = result.error.issues[0]!;
      errors.push(`${call.name} (${call.id}): ${issue.path.join(".") || "input"} ${issue.code}`);
    } else if (input !== call.input) {
      call.input = input;
      repaired = true;
    }
  }
  if (!truncated && !errors.length) {
    if (repaired) {
      response_json = JSON.stringify({ ...raw as object, content });
      check_echo(response_json);
    }
    return { response_json };
  }

  const kind = !calls.length ? "text" : !truncated ? "invalid_tool_input"
    : incomplete ? "truncated_tool_input" : "missing_results";
  const instruction = kind === "text" ? "Continue the interrupted answer and return the complete answer."
    : kind === "missing_results" ? "This batch ended before dispatch. No tools ran."
    : `${truncated ? "Tool input was truncated." : `Invalid tool input: ${errors.join("; ")}.`} No tools ran. Return the complete corrected calls using the supplied schemas.`;
  // A partial or rejected batch is data, never a tool_use with a fabricated input or result.
  const previous = output.parse(raw).content.map(block => block.type === "tool_use"
    ? { type: "text", text: JSON.stringify(block) } : block);
  const messages = [...body.messages, { role: "assistant", content: previous }, { role: "user", content: instruction }];
  return { response_json, continuation: { kind, response_json, request_json: JSON.stringify({ ...body, messages }) } };
}

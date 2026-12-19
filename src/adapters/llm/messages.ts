import type { MessageCreateParamsNonStreaming } from "@anthropic-ai/sdk/resources/messages";
import { z } from "zod";
import { general_assistant_content, parse_general_reply, TruncatedMessageError } from "../../contracts/general.js";
import { parse_session_reply, session_assistant_content } from "../../contracts/conversation.js";
import { is_local_messages_client_id } from "./model-credentials.js";
import { parse_json_with_unique_keys } from "../../contracts/strict-json.js";
import type { ModelSelection } from "../../contracts/model-config.js";

const user_content = z.union([z.string(), z.array(z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("text"), text: z.string() }),
  z.strictObject({ type: z.literal("tool_result"), tool_use_id: z.string(), content: z.string(),
    is_error: z.literal(true).exactOptional() }),
]))]);
export type MessagesRequest = Omit<MessageCreateParamsNonStreaming, "max_tokens"> & { max_tokens?: number };

const request = z.strictObject({ model: z.string(), max_tokens: z.int().positive().exactOptional(), stream: z.literal(false), system: z.string(),
  messages: z.array(z.discriminatedUnion("role", [
    z.strictObject({ role: z.literal("assistant"), content: z.union([z.string(), general_assistant_content, session_assistant_content]) }),
    z.strictObject({ role: z.literal("user"), content: user_content }),
  ])),
  tools: z.array(z.strictObject({ name: z.string(), description: z.string(), input_schema: z.looseObject({ type: z.literal("object") }) })),
});

const probe_request = z.strictObject({ model: z.string(), max_tokens: z.literal(1),
  messages: z.tuple([z.strictObject({ role: z.literal("user"), content: z.literal("Ping") })]) });
const probe_reply = z.object({ type: z.literal("message"), role: z.literal("assistant"), id: z.string().min(1),
  content: z.array(z.object({ type: z.string() })), stop_reason: z.enum(["end_turn", "max_tokens", "stop_sequence"]) });

function reject_credential_echo(response_json: string, base_url: string, key: string): void {
  const client_id = is_local_messages_client_id(base_url, key);
  if (!client_id && response_json.includes(key)) throw new Error("Credential in model reply");
  if (client_id || response_json.includes("\\")) {
    parse_json_with_unique_keys(response_json, (name, value) => {
      const echo = client_id ? value === key : name.includes(key) || (typeof value === "string" && value.includes(key));
      if (echo) throw new Error("Credential in model reply");
      return value;
    });
  }
}

export async function send_messages(target: { base_url: string; api_key: string }, selection: ModelSelection,
  request_json: string, scope: "general" | "session" | "probe", shutdown: AbortSignal) {
  const signal = AbortSignal.any([shutdown, AbortSignal.timeout(selection.timeout_ms)]);
  const { base_url, api_key } = target;
  let dispatched = false;
  try {
    const body = (scope === "probe" ? probe_request : request).parse(JSON.parse(request_json));
    if (body.model !== selection.model || (body.max_tokens ?? null) !== selection.max_tokens) return { kind: "unavailable" as const };
    signal.throwIfAborted();
    dispatched = true;
    const response = await fetch(base_url.replace(/\/$/, "") + "/v1/messages", {
      method: "POST", redirect: "error", signal, body: request_json,
      headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", "x-api-key": api_key },
    });
    if (!response.ok) {
      await response.body?.cancel();
      return { kind: response.status === 429 || response.status >= 500 ? "unavailable" as const : "failed" as const };
    }
    const response_json = await response.text();
    reject_credential_echo(response_json, base_url, api_key);
    if (scope === "probe") {
      probe_reply.parse(JSON.parse(response_json));
      return { kind: "reply" as const, reply: { response_json: "", tools: [] } };
    }
    const { tools } = scope === "session" ? parse_session_reply(response_json) : parse_general_reply(response_json);
    return { kind: "reply" as const, reply: { response_json, tools } };
  } catch (error) {
    if (error instanceof TruncatedMessageError) return { kind: "max_tokens" as const };
    if (dispatched && (signal.aborted || error instanceof TypeError)) return { kind: "response_lost" as const };
    return { kind: "failed" as const };
  }
}

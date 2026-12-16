import Anthropic from "@anthropic-ai/sdk";
import type { Message, MessageCreateParamsNonStreaming } from "@anthropic-ai/sdk/resources/messages";
import { z } from "zod";
import { general_assistant_content, parse_general_reply, TruncatedMessageError } from "../../contracts/general.js";
import { parse_session_reply, session_assistant_content } from "../../contracts/conversation.js";
import type { RoleConfig } from "../../bootstrap/config.js";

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

export function create_messages_client(config: Extract<RoleConfig, { kind: "agent" }>) {
  const timeout = config.LLM_TIMEOUT_MS ?? 30000;
  const client = new Anthropic({ apiKey: config.ANTHROPIC_API_KEY, baseURL: config.ANTHROPIC_BASE_URL,
    maxRetries: 0, timeout, logLevel: "off", fetchOptions: { redirect: "error" } });
  return async function request_model(request_json: string, shutdown: AbortSignal, can_dispatch: () => boolean, scope: "general" | "session") {
    const signal = AbortSignal.any([shutdown, AbortSignal.timeout(timeout)]);
    let dispatched = false;
    const authorized = client.withOptions({ fetch(url, options) {
      if (!can_dispatch()) throw new Error("Model access expired");
      dispatched = true;
      return fetch(url, options);
    } });
    try {
      const body: MessagesRequest = request.parse(JSON.parse(request_json));
      const response = await authorized.post<Message>("/v1/messages", { body, signal }).asResponse();
      const response_json = await response.text();
      const { tools } = scope === "session" ? parse_session_reply(response_json) : parse_general_reply(response_json);
      return { kind: "reply" as const, reply: { response_json, tools } };
    } catch (error) {
      if (error instanceof TruncatedMessageError) return { kind: "max_tokens" as const };
      if (error instanceof Anthropic.APIError && error.status !== undefined && (error.status === 429 || error.status >= 500)) {
        return { kind: "unavailable" as const };
      }
      if (error instanceof Anthropic.APIConnectionError || signal.aborted || error instanceof TypeError) {
        return dispatched ? { kind: "response_lost" as const } : { kind: "not_dispatched" as const };
      }
      return { kind: "failed" as const };
    }
  };
}

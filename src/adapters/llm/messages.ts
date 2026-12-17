import Anthropic from "@anthropic-ai/sdk";
import type { Message, MessageCreateParamsNonStreaming } from "@anthropic-ai/sdk/resources/messages";
import { z } from "zod";
import { general_assistant_content, parse_general_reply, TruncatedMessageError } from "../../contracts/general.js";
import { parse_session_reply, session_assistant_content } from "../../contracts/conversation.js";
import type { RoleConfig } from "../../bootstrap/config.js";
import { open_agent_secret_store } from "./model-credentials.js";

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

type AgentConfig = Extract<RoleConfig, { kind: "agent" }>;
const messages_path = "/v1/messages";

function get_messages_credential(config: AgentConfig) {
  const ref = config.HRAFN_MODEL_CREDENTIAL_REF;
  if (ref === undefined) return undefined;
  if (config.HRAFN_AGENT_SECRET_DIR === undefined) throw new Error("Missing Agent Secret Store directory");
  const store = open_agent_secret_store(config.HRAFN_AGENT_SECRET_DIR);
  const { base_url } = store.get_credential_metadata(ref);
  const target = base_url.replace(/\/$/, "") + messages_path;
  return { base_url, target, dispatch: (send: (key: string) => Promise<Response>) => store.dispatch_messages(ref, base_url, send) };
}

function reject_credential_echo(response_json: string, key: string): void {
  if (response_json.includes(key)) throw new Error("Credential in model reply");
  if (response_json.includes("\\")) {
    JSON.parse(response_json, (name, value: unknown) => {
      if (name.includes(key) || (typeof value === "string" && value.includes(key))) throw new Error("Credential in model reply");
      return value;
    });
  }
}

export function create_messages_client(config: AgentConfig) {
  const timeout = config.LLM_TIMEOUT_MS ?? 30000;
  const credential = get_messages_credential(config);
  const auth = credential
    ? { apiKey: null, authToken: null, baseURL: credential.base_url, defaultHeaders: { "x-api-key": null } }
    : { apiKey: config.ANTHROPIC_API_KEY, baseURL: config.ANTHROPIC_BASE_URL };
  const client = new Anthropic({ ...auth, maxRetries: 0, timeout, logLevel: "off", fetchOptions: { redirect: "error" } });
  return async function request_model(request_json: string, shutdown: AbortSignal, can_dispatch: () => boolean, scope: "general" | "session") {
    const signal = AbortSignal.any([shutdown, AbortSignal.timeout(timeout)]);
    let dispatched = false;
    let credential_unavailable = false;
    let sent_key: string | undefined;
    const authorized = client.withOptions({ fetch(url, options) {
      function dispatch(request_options = options) {
        if (!can_dispatch()) throw new Error("Model access expired");
        dispatched = true;
        return fetch(url, request_options);
      }
      if (!credential) return dispatch();

      let credential_resolved = false;
      try {
        if (String(url) !== credential.target) throw new Error("Model request target mismatch");
        return credential.dispatch(key => {
          credential_resolved = true;
          const headers = new Headers(options?.headers);
          headers.set("x-api-key", key);
          signal.throwIfAborted();
          sent_key = key;
          return dispatch({ ...options, headers });
        });
      } catch (error) {
        if (credential_resolved) throw error;
        credential_unavailable = true;
        throw new Error("Model credential unavailable");
      }
    } });
    try {
      const body: MessagesRequest = request.parse(JSON.parse(request_json));
      const response = await authorized.post<Message>(messages_path, { body, signal }).asResponse();
      const response_json = await response.text();
      if (sent_key !== undefined) reject_credential_echo(response_json, sent_key);
      const { tools } = scope === "session" ? parse_session_reply(response_json) : parse_general_reply(response_json);
      return { kind: "reply" as const, reply: { response_json, tools } };
    } catch (error) {
      if (credential_unavailable) return { kind: "unavailable" as const };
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

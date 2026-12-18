import { setTimeout } from "node:timers/promises";
import Anthropic from "@anthropic-ai/sdk";
import type { Message, MessageCreateParamsNonStreaming } from "@anthropic-ai/sdk/resources/messages";
import { z } from "zod";
import { general_assistant_content, parse_general_reply, TruncatedMessageError } from "../../contracts/general.js";
import { parse_session_reply, session_assistant_content } from "../../contracts/conversation.js";
import type { RoleConfig } from "../../bootstrap/config.js";
import type { ModelSelection } from "../../contracts/model-config.js";
import { is_database_busy } from "../../store/db-protocol.js";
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

const probe_request = z.strictObject({ model: z.string(), max_tokens: z.literal(1),
  messages: z.tuple([z.strictObject({ role: z.literal("user"), content: z.literal("Ping") })]) });
const probe_reply = z.object({ type: z.literal("message"), role: z.literal("assistant"), id: z.string().min(1),
  content: z.array(z.object({ type: z.string() })), stop_reason: z.enum(["end_turn", "max_tokens", "stop_sequence"]) });

type AgentConfig = Extract<RoleConfig, { kind: "agent" }>;
const messages_path = "/v1/messages";
export const default_messages_base_url = "https://api.anthropic.com";

function get_messages_credential(config: AgentConfig, selection?: ModelSelection) {
  const ref = selection?.credential_ref ?? config.HRAFN_MODEL_CREDENTIAL_REF;
  if (ref === undefined) return undefined;
  if (config.HRAFN_AGENT_SECRET_DIR === undefined) throw new Error("Missing Agent Secret Store directory");
  const store = open_agent_secret_store(config.HRAFN_AGENT_SECRET_DIR);
  const base_url = selection?.base_url ?? store.get_credential_metadata(ref).base_url;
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

export type ModelDispatch = (handoff: () => Promise<Response>) => Promise<Response> | undefined;

export function create_messages_client(config: AgentConfig, selection?: ModelSelection,
  timeout = selection?.timeout_ms ?? config.LLM_TIMEOUT_MS ?? 30000) {
  const credential = get_messages_credential(config, selection);
  const auth = credential
    ? { apiKey: null, authToken: null, baseURL: credential.base_url, defaultHeaders: { "x-api-key": null } }
    : { apiKey: config.ANTHROPIC_API_KEY, baseURL: config.ANTHROPIC_BASE_URL ?? default_messages_base_url };
  const client = new Anthropic({ ...auth, maxRetries: 0, timeout, logLevel: "off", fetchOptions: { redirect: "error" } });
  return async function request_model(request_json: string, shutdown: AbortSignal, can_dispatch: () => boolean,
    scope: "general" | "session" | "probe", dispatch_model?: ModelDispatch) {
    const deadline = performance.now() + timeout;
    const signal = AbortSignal.any([shutdown, AbortSignal.timeout(timeout)]);
    let dispatched = false;
    let credential_unavailable = false;
    let sent_key: string | undefined;
    const authorized = client.withOptions({ async fetch(url, options) {
      function dispatch(request_options = options, key = config.ANTHROPIC_API_KEY) {
        function handoff() {
          if (!can_dispatch()) throw new Error("Model access expired");
          signal.throwIfAborted();
          // A synchronous credential lock wait can outlast the timer callback.
          if (performance.now() >= deadline) throw new Error("Model dispatch timed out");
          // Legacy Magpie gateways use "model" as a public client identifier.
          const is_magpie_client_id = !credential && config.ANTHROPIC_BASE_URL !== undefined && key === "model";
          sent_key = is_magpie_client_id ? undefined : key;
          dispatched = true;
          return fetch(url, request_options);
        }
        const response = dispatch_model ? dispatch_model(handoff) : handoff();
        if (response) return response;
        credential_unavailable = true;
        throw new Error("Model config unavailable");
      }

      function dispatch_with_credential() {
        if (!credential) return dispatch();
        let credential_resolved = false;
        try {
          if (String(url) !== credential.target) throw new Error("Model request target mismatch");
          return credential.dispatch(key => {
            credential_resolved = true;
            const headers = new Headers(options?.headers);
            headers.set("x-api-key", key);
            return dispatch({ ...options, headers }, key);
          });
        } catch (error) {
          if (credential_resolved || is_database_busy(error)) throw error;
          credential_unavailable = true;
          throw new Error("Model credential unavailable");
        }
      }

      for (let delay_ms = 10; ; delay_ms = Math.min(delay_ms * 2, 100)) {
        signal.throwIfAborted();
        try {
          return dispatch_with_credential();
        } catch (error) {
          if (dispatched || !is_database_busy(error)) throw error;
        }
        await setTimeout(delay_ms, undefined, { signal });
      }
    } });
    try {
      const body: MessagesRequest = (scope === "probe" ? probe_request : request).parse(JSON.parse(request_json));
      const response = await authorized.post<Message>(messages_path, { body, signal }).asResponse();
      const response_json = await response.text();
      if (sent_key !== undefined) reject_credential_echo(response_json, sent_key);
      if (scope === "probe") {
        probe_reply.parse(JSON.parse(response_json));
        return { kind: "reply" as const, reply: { response_json: "", tools: [] } };
      }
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

import type { MessageCreateParamsNonStreaming } from "@anthropic-ai/sdk/resources/messages";
import { z } from "zod";
import { general_assistant_content, model_reply_text_limit, parse_general_reply, TruncatedMessageError } from "../../contracts/general.js";
import { OversizeSessionToolError, parse_session_reply, session_assistant_content } from "../../contracts/conversation.js";
import { is_local_messages_client_id } from "./model-credentials.js";
import { InvalidMessagesEncodingError, OversizeMessagesStreamError, read_messages_stream } from "./messages-stream.js";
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

function get_safe_preview(parts: readonly string[], key: string | undefined) {
  const text = parts.join("\n");
  let end = text.length;
  if (key) {
    if (text.includes(key) || parts.join("").includes(key)) throw new Error("Credential in model reply");
    // Hold a possible prefix of a credential until the next delta disambiguates it.
    const prefix_limit = Math.min(key.length - 1, text.length);
    for (let size = prefix_limit; size > 0; size--) {
      if (!text.endsWith(key.slice(0, size))) continue;
      end -= size;
      break;
    }
  }
  const preview = text.slice(0, Math.min(end, 4096));
  if (preview.includes("\0")) return "";
  const last = preview.charCodeAt(preview.length - 1);
  const safe = last >= 0xd800 && last <= 0xdbff ? preview.slice(0, -1) : preview;
  return safe.isWellFormed() ? safe : "";
}

type FailureReason = "response_too_long" | "stream_interrupted" | "invalid_protocol" | "timeout" | "upstream_http_status"
  | "max_tokens" | "transport_error" | "cancelled";
type FailureOutcome = "failed" | "unavailable" | "response_lost" | "max_tokens";
export type ModelInvocationDiagnostic = { reason: FailureReason; outcome: FailureOutcome; upstream_status: number | undefined };

function is_model_response_too_long(error: unknown) {
  return error instanceof OversizeMessagesStreamError || error instanceof OversizeSessionToolError ||
    (error instanceof z.ZodError && error.issues.some(issue =>
      issue.code === "too_big" && issue.origin === "string" && issue.maximum === model_reply_text_limit));
}

export async function send_messages(target: { base_url: string; api_key: string }, selection: ModelSelection,
  request_json: string, scope: "general" | "session" | "probe", shutdown: AbortSignal, publish_preview?: (text: string) => void,
  report_failure?: (diagnostic: ModelInvocationDiagnostic) => void) {
  const timeout = AbortSignal.timeout(selection.timeout_ms);
  const signal = AbortSignal.any([shutdown, timeout]);
  const { base_url, api_key } = target;
  let dispatched = false;
  let reading_body = false;
  let upstream_status: number | undefined;
  function fail(outcome: FailureOutcome, reason: FailureReason) {
    try { report_failure?.({ reason, outcome, upstream_status }); }
    catch { /* Diagnostic reporting must not change the invocation result. */ }
    return { kind: outcome };
  }
  try {
    const body = (scope === "probe" ? probe_request : request).parse(JSON.parse(request_json));
    if (body.model !== selection.model || (body.max_tokens ?? null) !== selection.max_tokens) return { kind: "unavailable" as const };
    signal.throwIfAborted();
    dispatched = true;
    const response = await fetch(base_url.replace(/\/$/, "") + "/v1/messages", {
      method: "POST", redirect: "error", signal,
      body: publish_preview ? JSON.stringify({ ...body, stream: true }) : request_json,
      headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", "x-api-key": api_key,
        ...(publish_preview && { accept: "text/event-stream, application/json" }) },
    });
    upstream_status = response.status;
    if (!response.ok) {
      await response.body?.cancel();
      return fail(response.status === 429 || response.status >= 500 ? "unavailable" : "failed", "upstream_http_status");
    }
    const media_type = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
    const check_echo = (json: string) => reject_credential_echo(json, base_url, api_key);
    const key = is_local_messages_client_id(base_url, api_key) ? undefined : api_key;
    reading_body = true;
    const response_json = publish_preview && response.body && media_type === "text/event-stream"
      ? await read_messages_stream(response.body, check_echo, (parts, visible) => {
        const preview = get_safe_preview(parts, key);
        publish_preview(visible ? preview : "");
      })
      : await response.text();
    reading_body = false;
    signal.throwIfAborted();
    check_echo(response_json);
    if (scope === "probe") {
      probe_reply.parse(JSON.parse(response_json));
      return { kind: "reply" as const, reply: { response_json: "", tools: [] } };
    }
    const { tools } = scope === "session" ? parse_session_reply(response_json) : parse_general_reply(response_json);
    return { kind: "reply" as const, reply: { response_json, tools } };
  } catch (error) {
    if (!dispatched) return { kind: "failed" as const };
    if (error instanceof TruncatedMessageError) return fail("max_tokens", "max_tokens");
    if (signal.aborted) return fail("response_lost", timeout.aborted && signal.reason === timeout.reason ? "timeout" : "cancelled");
    // Keep the legacy outcome, even when its TypeError came from protocol decoding.
    const outcome = error instanceof TypeError ? "response_lost" : "failed";
    if (upstream_status !== undefined && (upstream_status < 200 || upstream_status >= 300)) {
      return fail(outcome, "upstream_http_status");
    }
    if (is_model_response_too_long(error)) return fail(outcome, "response_too_long");
    if (error instanceof TypeError && !(error instanceof InvalidMessagesEncodingError)) {
      if (upstream_status === undefined) return fail(outcome, "transport_error");
      if (reading_body) return fail(outcome, "stream_interrupted");
    }
    return fail(outcome, "invalid_protocol");
  }
}

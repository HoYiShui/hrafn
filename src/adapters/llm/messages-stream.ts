import { TextDecoder } from "node:util";
import { z } from "zod";
import { check_json_keys, parse_json_with_unique_keys } from "../../contracts/strict-json.js";

const max_stream_bytes = 8 * 1024 * 1024;
const max_blocks = 32;
const message_start = z.looseObject({ type: z.literal("message"), role: z.literal("assistant"), id: z.string().min(1),
  content: z.tuple([]), usage: z.record(z.string(), z.unknown()) });
const delta_event = z.object({ delta: z.object({ stop_reason: z.string().nullish(), stop_sequence: z.string().nullish() }),
  usage: z.record(z.string(), z.unknown()).optional() });
const block_start = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text"), text: z.string(), citations: z.array(z.unknown()).nullish() }),
  z.strictObject({ type: z.literal("tool_use"), id: z.string().min(1), name: z.string().min(1),
    input: z.record(z.string(), z.unknown()), caller: z.strictObject({ type: z.literal("direct") }).optional() }),
  z.strictObject({ type: z.literal("thinking"), thinking: z.string(), signature: z.string().optional() }),
  z.strictObject({ type: z.literal("redacted_thinking"), data: z.string() }),
]);
const block_delta = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text_delta"), text: z.string() }),
  z.object({ type: z.literal("input_json_delta"), partial_json: z.string() }),
  z.object({ type: z.literal("thinking_delta"), thinking: z.string() }),
  z.object({ type: z.literal("signature_delta"), signature: z.string() }),
  z.object({ type: z.literal("citations_delta"), citation: z.unknown() }),
]);
const block_event = z.object({ index: z.int().nonnegative() });
const envelope = z.looseObject({ type: z.string() });
type Block = z.infer<typeof block_start>;
type TextBlock = Extract<Block, { type: "text" }>;

class IncompleteMessagesStream extends TypeError {}
export class EmptyMessagesStreamError extends Error {}
export class TemporaryMessagesStreamError extends Error {}
export class OversizeMessagesStreamError extends Error {}
export class InvalidMessagesEncodingError extends TypeError {}

// An incomplete fragment can be sent back to the model. Duplicate keys must always fail closed.
export function parse_tool_input_fragment(json: string): unknown {
  let input: unknown;
  try { input = JSON.parse(json); }
  catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return json;
  }
  check_json_keys(json);
  return input;
}

function decode_event_bytes(decoder: TextDecoder, bytes?: Uint8Array) {
  try { return bytes ? decoder.decode(bytes, { stream: true }) : decoder.decode(); }
  catch { throw new InvalidMessagesEncodingError("Invalid Messages UTF-8"); }
}

async function* read_events(body: ReadableStream<Uint8Array>) {
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let pending = "";
  let bytes = 0;
  let event = "";
  let data: string[] = [];
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) {
        decode_event_bytes(decoder);
        return;
      }
      bytes += chunk.value.byteLength;
      if (bytes > max_stream_bytes) throw new OversizeMessagesStreamError("Oversize Messages stream");
      pending += decode_event_bytes(decoder, chunk.value);
      let end = pending.indexOf("\n");
      while (end >= 0) {
        const line = pending.slice(0, end).replace(/\r$/, "");
        pending = pending.slice(end + 1);
        end = pending.indexOf("\n");
        if (line === "") {
          if (data.length) yield { event, json: data.join("\n") };
          event = "";
          data = [];
        } else if (line.startsWith("event:")) {
          if (event) throw new Error("Repeated Messages event name");
          event = line.slice(6).replace(/^ /, "");
        } else if (line.startsWith("data:")) {
          data.push(line.slice(5).replace(/^ /, ""));
        }
      }
    }
  } finally {
    // Stop reading on a terminal or invalid event, including when the provider keeps the connection open.
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export async function read_messages_stream(body: ReadableStream<Uint8Array>,
  check_event: (json: string) => void, publish: (text: readonly string[], visible: boolean) => void,
  on_chunk?: () => void) {
  let message: z.infer<typeof message_start> | undefined;
  const blocks: (Block | { type: "tool_use"; id: string; name: string; input: unknown })[] = [];
  const text_blocks: TextBlock[] = [];
  let block: Block | undefined;
  let tool_json = "";
  let has_tools = false;
  let stop_reason: string | undefined;
  let stop_sequence: string | null | undefined;
  for await (const { event, json } of read_events(body)) {
    check_event(json);
    const payload = envelope.parse(parse_json_with_unique_keys(json));
    if (event && event !== payload.type) throw new Error("Mismatched Messages event");
    if (payload.type === "ping") continue;
    if (payload.type === "error") {
      z.object({ type: z.enum(["overloaded_error", "rate_limit_error", "api_error", "timeout_error"]) }).parse(payload.error);
      throw new TemporaryMessagesStreamError();
    }
    if (payload.type === "message_start") {
      if (message) throw new Error("Repeated Messages start");
      message = message_start.parse(payload.message);
      continue;
    }
    if (!message) throw new Error("Missing Messages start");
    switch (payload.type) {
      case "content_block_start": {
        const { index } = block_event.parse(payload);
        if (block || stop_reason || index !== blocks.length || index >= max_blocks) throw new Error("Unexpected Messages block");
        block = block_start.parse(payload.content_block);
        if (block.type === "text") text_blocks.push(block);
        if (block.type === "tool_use" && !has_tools) {
          has_tools = true;
          publish([], false);
        }
        break;
      }
      case "content_block_delta": {
        const { index } = block_event.parse(payload);
        if (!block || index !== blocks.length) throw new Error("Unexpected Messages block delta");
        const delta = block_delta.parse(payload.delta);
        if (block.type === "text" && delta.type === "text_delta") {
          block.text += delta.text;
          publish(text_blocks.map(part => part.text), !has_tools);
        } else if (block.type === "text" && delta.type === "citations_delta") {
          (block.citations ??= []).push(delta.citation);
        } else if (block.type === "tool_use" && delta.type === "input_json_delta" && Object.keys(block.input).length === 0) {
          tool_json += delta.partial_json;
        } else if (block.type === "thinking" && delta.type === "thinking_delta") {
          block.thinking += delta.thinking;
        } else if (block.type === "thinking" && delta.type === "signature_delta") {
          block.signature = (block.signature ?? "") + delta.signature;
        } else {
          throw new Error("Mismatched Messages block delta");
        }
        on_chunk?.();
        break;
      }
      case "content_block_stop": {
        const { index } = block_event.parse(payload);
        if (!block || index !== blocks.length) throw new Error("Unexpected Messages block stop");
        if (block.type === "tool_use" && tool_json) {
          // The stop reason follows the block. Preserve incomplete JSON until we know whether it was cut off.
          blocks.push({ ...block, input: parse_tool_input_fragment(tool_json) });
        } else blocks.push(block);
        block = undefined;
        tool_json = "";
        break;
      }
      case "message_delta": {
        if (block) throw new Error("Unexpected Messages stop reason");
        const { delta, usage } = delta_event.parse(payload);
        if (delta.stop_reason != null) {
          if (stop_reason !== undefined) throw new Error("Repeated Messages stop reason");
          stop_reason = delta.stop_reason;
          stop_sequence = delta.stop_sequence;
          // Tool blocks already clear text at their start. A pure text cutoff can continue the same answer.
          if (stop_reason !== "end_turn" && stop_reason !== "stop_sequence" && stop_reason !== "max_tokens") publish([], false);
        }
        message.usage = { ...message.usage, ...usage };
        break;
      }
      case "message_stop":
        if (block || !stop_reason) throw new Error("Missing Messages stop reason");
        return JSON.stringify({ ...message, stop_reason, stop_sequence, content: blocks });
      default:
        throw new Error("Unexpected Messages event");
    }
  }
  if (!has_tools && !text_blocks.some(part => part.text.trim())) throw new EmptyMessagesStreamError();
  throw new IncompleteMessagesStream("Messages stream ended before message_stop");
}

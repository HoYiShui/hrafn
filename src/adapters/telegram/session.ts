import { z } from "zod";
import { context_command } from "../../contracts/evidence.js";
import { watch_command, timer_intent } from "../../contracts/watch.js";
import { create_session, decision, read_recap, session_draft } from "../../contracts/session.js";
import { parse_json_with_unique_keys } from "../../contracts/strict-json.js";
import type { SessionRequest } from "../../tool_runtime/session.js";
import type { parse_telegram_input } from "./protocol.js";

type Input = NonNullable<ReturnType<typeof parse_telegram_input>>;
const message_id = z.object({ message: z.object({ message_id: z.int().positive() }) });

export function parse_topic_command(input: Input, session: unknown, callback: unknown, source?: string): SessionRequest["operation"] | undefined {
  if (input.target.topic.kind !== "topic") return;
  if (input.kind === "user_message" && input.text.startsWith("/session ")) {
    const args = create_session.safeParse({ name: input.text.slice(9) });
    if (args.success) return { kind: "create", args: args.data };
  }
  const id = z.uuid().safeParse(session);
  if (!id.success) return;
  const session_ref = id.data;
  if (input.kind === "user_callback") {
    const [prefix, value, view, item, extra] = input.data.split(":");
    const action = decision.safeParse(value);
    const ref = z.uuid().safeParse(view);
    const origin = message_id.safeParse(callback);
    if (prefix === "session" && extra === undefined && action.success && ref.success && origin.success
      && (item === undefined || /^[1-8]$/u.test(item))) {
      return { kind: "button", session_ref, view_ref: ref.data, decision: action.data, message_id: origin.data.message.message_id,
        ...(item !== undefined && { ordinal: Number(item) }) };
    }
    return;
  }
  if (/^\/choose(?:\s|$)/u.test(input.text)) {
    const match = /^\/choose (approve|reject|defer) ([1-8](?:,[1-8]){0,7})$/u.exec(input.text);
    const action = decision.safeParse(match?.[1]);
    const ordinals = match?.[2]?.split(",").map(Number) ?? [];
    const parent = input.reply?.kind === "bot_message" && input.reply.bot_source === source
      ? z.int().positive().safeParse(Number(input.reply.message_id)) : null;
    return action.success && parent?.success && new Set(ordinals).size === ordinals.length
      ? { kind: "order_selection", session_ref, decision: action.data, message_id: parent.data, ordinals }
      : { kind: "invalid", session_ref };
  }
  if (/^\/(?:binding|unbind|session)\s*$/u.test(input.text)) return { kind: "binding_status", session_ref };
  if (/^\/binding\s/u.test(input.text)) return { kind: "invalid", session_ref };
  if (/^\/(?:withdraw|finish)(?:\s|$)/u.test(input.text)) {
    const finish = input.text.startsWith("/finish");
    const ref = z.uuid().safeParse(input.text.slice(finish ? "/finish ".length : "/withdraw ".length));
    return ref.success ? { kind: "command", session_ref, command: { kind: finish ? "finish_text" : "withdraw_text", input_ref: ref.data } }
      : { kind: "invalid", session_ref };
  }
  if (/^\/recap(?:\s|$)/u.test(input.text)) {
    const args = input.text.slice("/recap".length).trim();
    const episode_refs = args ? args.split(/\s+/u) : [];
    const recap = read_recap.safeParse({ kind: "read_recap",
      ...(episode_refs.length > 1 ? { episode_refs } : { episode_ref: episode_refs[0] }) });
    return recap.success ? { kind: "command", session_ref, command: recap.data } : { kind: "invalid_recap", session_ref };
  }
  if (/^\/discuss(?:\s|$)/u.test(input.text)) {
    const body = input.text.slice("/discuss".length).trim();
    const follow_up_ref = /^[\da-f-]{36}(?=\s|$)/iu.exec(body)?.[0];
    const text = follow_up_ref ? body.slice(follow_up_ref.length).trimStart() : body;
    const result = context_command.safeParse({ kind: "discuss", text, follow_up_ref });
    return result.success ? { kind: "command", session_ref, command: result.data } : { kind: "invalid_discussion", session_ref };
  }
  if (input.text === "/watches") return { kind: "command", session_ref, command: { kind: "list_watches" } };
  if (input.text.startsWith("/watch ")) {
    try {
      const value = parse_json_with_unique_keys(input.text.slice(7));
      const command = z.union([watch_command, context_command, timer_intent.extend({ kind: z.literal("discussion_timer") })]).parse(value);
      return { kind: "command", session_ref, command };
    } catch { return { kind: "invalid_watch", session_ref }; }
  }
  const match = /^\/(bind|unbind|system) (.+)$/s.exec(input.text);
  if (!match) return;
  const [, command, value] = match;
  let payload: unknown;
  try {
    payload = command === "bind" ? { kind: "account_bind", account_ref: value }
      : command === "unbind" ? { kind: "account_unbind", binding_ref: value }
      : { kind: "system_version", content: parse_json_with_unique_keys(value ?? "") };
  } catch {
    return { kind: "invalid", session_ref };
  }
  const parsed = session_draft.safeParse(payload);
  return parsed.success ? { kind: "command", session_ref, command: parsed.data } : { kind: "invalid", session_ref };
}

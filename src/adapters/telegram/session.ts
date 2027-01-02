import { z } from "zod";
import type { SessionRequest } from "../../tool_runtime/session.js";
import { parse_proposal_button } from "./proposal-callback.js";
import type { parse_telegram_input } from "./protocol.js";

type Input = NonNullable<ReturnType<typeof parse_telegram_input>>;
const recovery = z.tuple([z.literal("recover"), z.enum(["finish_text", "withdraw_text"]), z.uuid()]);
const origin = z.object({ message: z.object({ message_id: z.int().positive() }) });

export function parse_topic_command(input: Input, session: unknown, callback: unknown): SessionRequest["operation"] | undefined {
  if (input.target.topic.kind !== "topic" || input.kind !== "user_callback") return;
  const id = z.uuid().safeParse(session);
  if (!id.success) return;
  const action = recovery.safeParse(input.data.split(":"));
  if (!action.success) return parse_proposal_button(input.data, id.data, callback);
  const card = origin.safeParse(callback);
  if (card.success) return { kind: "recovery", session_ref: id.data, action: action.data[1],
    input_ref: action.data[2], message_id: card.data.message.message_id };
}

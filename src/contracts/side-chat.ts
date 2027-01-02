import { z } from "zod";

export const side_chat_parent = z.strictObject({ kind: z.enum(["session", "personal"]), ref: z.uuid() });
export type SideChatParent = z.infer<typeof side_chat_parent>;

export const side_chat_context = z.strictObject({
  parent_turns: z.array(z.strictObject({ event_ref: z.uuid(), question: z.string().nullable(), reply: z.string().nullable() })).max(6),
  previous_turns: z.array(z.strictObject({ event_ref: z.uuid(), question: z.string(), reply: z.string() })).max(6),
});
export type SideChatContext = z.infer<typeof side_chat_context>;

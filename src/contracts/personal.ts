import { z } from "zod";

// Resolved by Core from local configuration and the live channel, never by HTTP input.
export const personal_binding = z.strictObject({ source: z.string().regex(/^telegram:[1-9]\d*$/),
  chat_id: z.string().regex(/^-[1-9]\d*$/), user_id: z.string().regex(/^[1-9]\d*$/) });
export type PersonalBinding = z.infer<typeof personal_binding>;

export const dialogue_parent = z.strictObject({ event_ref: z.uuid(), part: z.enum(["question", "reply"]) });
export const forum_audience = personal_binding.extend({ topic_id: z.string().nullable() });
export const personal_turns = z.array(z.strictObject({ event_ref: z.uuid(), seq: z.int().positive(),
  origin: z.enum(["desktop", "telegram"]), audience: z.enum(["private", "forum"]),
  reply_to: dialogue_parent.optional(), question: z.string().min(1).max(8192), reply: z.string().min(1).max(4096).nullable() })).max(6);
export type PersonalTurns = z.infer<typeof personal_turns>;

// A quoted JSON object in history is not the current user's envelope. Tool results
// are arrays. The last textual user entry is always the active question.
export function get_active_envelope(request_json: string): unknown {
  const request = JSON.parse(request_json);
  if (!Array.isArray(request?.messages)) return;
  const active_input = request.messages.findLast((entry: { role: string; content: unknown }) =>
    entry.role === "user" && typeof entry.content === "string");
  if (!active_input) return;
  try { return JSON.parse(active_input.content); } catch { return; }
}

export function get_saved_paired_history(request_json: string): unknown {
  if (!request_json.includes("paired_history")) return;
  const content = JSON.parse(request_json)?.messages?.[0]?.content;
  if (typeof content === "string") return JSON.parse(content)?.context?.paired_history;
}

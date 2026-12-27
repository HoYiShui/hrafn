import { z } from "zod";

// Resolved by Core from local configuration and the live channel, never by HTTP input.
export const personal_binding = z.strictObject({ source: z.string().regex(/^telegram:[1-9]\d*$/),
  chat_id: z.string().regex(/^-[1-9]\d*$/), user_id: z.string().regex(/^[1-9]\d*$/) });
export type PersonalBinding = z.infer<typeof personal_binding>;

// Only completed exchanges from the bound forum General may accompany a local request.
export const personal_turns = z.array(z.strictObject({ event_ref: z.uuid(), seq: z.int().positive(),
  question: z.string().min(1).max(8192), reply: z.string().min(1).max(4096) })).max(6);
export type PersonalTurns = z.infer<typeof personal_turns>;

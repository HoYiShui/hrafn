import { z } from "zod";
import { is_market_tool } from "./market.js";

const limit = z.int().min(1).max(12).optional();
const page = { limit, offset: z.int().min(0).max(10000).optional() };
const episode_status = z.enum(["ongoing", "ended"]);
const watch_kind = z.enum(["observation", "discussion_timer"]);
const watch_status = z.enum(["pending", "active", "interrupted", "cancelled", "completed", "superseded"]);

export const search_context_args = z.strictObject({ query: z.string().trim().min(1).max(160), limit });
export const list_episodes_args = z.strictObject({ ...page, status: episode_status.optional() });
export const get_episode_args = z.strictObject({ episode_ref: z.uuid() });
export const list_watches_args = z.strictObject({ ...page, kind: watch_kind.optional(), status: watch_status.optional() });

const history_query = z.discriminatedUnion("tool_name", [
  z.strictObject({ tool_name: z.literal("search_context"), args: search_context_args }),
  z.strictObject({ tool_name: z.literal("list_episodes"), args: list_episodes_args }),
  z.strictObject({ tool_name: z.literal("get_episode"), args: get_episode_args }),
  z.strictObject({ tool_name: z.literal("list_watches"), args: list_watches_args }),
]);
export type SessionHistoryQuery = z.infer<typeof history_query>;
export const session_history_snapshot = z.object({ history_query, input_ref: z.uuid(), access_digest: z.string().regex(/^[a-f0-9]{64}$/) });

export function is_session_history_tool(name: string): name is SessionHistoryQuery["tool_name"] {
  return history_query.options.some(option => option.shape.tool_name.value === name);
}

export function is_session_read_tool(name: string) {
  return name === "get_account_facts" || name === "build_session_context" || name === "get_proposal_view"
    || is_session_history_tool(name) || is_market_tool(name);
}

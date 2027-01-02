import { z } from "zod";
import { is_research_tool } from "./research.js";
import { is_market_tool } from "./market.js";

const limit = z.int().min(1).max(12).optional();
const page = { limit, offset: z.int().min(0).max(10000).optional() };
const episode_status = z.enum(["ongoing", "ended"]);
const watch_kind = z.enum(["observation", "discussion_timer"]);
const watch_status = z.enum(["pending", "active", "interrupted", "paused", "expired", "cancelled", "completed", "superseded"]);

const phrase = z.string().trim().min(1).max(160);
export const search_context_args = z.strictObject({ query: phrase.describe("The original phrase to look up."),
  alternatives: z.array(phrase).max(6).optional().describe("Other expressions to consider alongside the original phrase."),
  known_at_ms: z.int().nonnegative().optional().describe("Only include material known by this Unix millisecond, subject to current read access."), limit });
export const list_episodes_args = z.strictObject({ ...page, status: episode_status.optional() });
export const get_episode_args = z.strictObject({ episode_ref: z.uuid() });
export const list_watches_args = z.strictObject({ ...page, kind: watch_kind.optional(), status: watch_status.optional() });

export const read_attachment_args = z.strictObject({ input_ref: z.uuid(), start_line: z.int().positive(),
  limit: z.int().min(1).max(64).optional() });
const history_query = z.discriminatedUnion("tool_name", [
  z.strictObject({ tool_name: z.literal("read_attachment"), args: read_attachment_args }),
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
  return is_research_tool(name) || name === "tool_search" || name === "read_market_studies" || name === "read_study_analysis"
    || name === "build_session_context" || name === "get_proposal_view" || name === "get_chart_context"
    || name === "get_session_options" || name === "get_account_facts" || name === "read_recap"
    || is_session_history_tool(name) || is_market_tool(name);
}

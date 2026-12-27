import type { DatabaseSync } from "node:sqlite";
import type { z } from "zod";
import type { SessionTool } from "../contracts/conversation.js";
import { web_fetch_page, web_fetch_page_size, type web_fetch_snapshot } from "../contracts/research.js";
import { is_session_batch_revoked } from "../runtime/session-queue.js";

type WebFetchSnapshot = z.infer<typeof web_fetch_snapshot>;
type Continuation = Extract<SessionTool, { tool_name: "read_web_fetch" }>;

export function get_visible_web_fetch_result(saved_json: string) {
  const { retained_tail, ...page } = JSON.parse(saved_json);
  return retained_tail === undefined ? saved_json : JSON.stringify(page);
}

function build_web_fetch_page(snapshot: WebFetchSnapshot, snapshot_ref: string, start: number, call_ref: string) {
  const { text, ...source } = snapshot;
  const total = text.length;
  let end = Math.min(start + web_fetch_page_size, total);
  const last_unit = text.charCodeAt(end - 1);
  if (end < total && last_unit >= 0xd800 && last_unit <= 0xdbff) end--;
  const end_of_body = end === total;
  return web_fetch_page.parse({ ...source, research_tool: start === 0 ? "web_fetch" : "read_web_fetch",
    text: text.slice(start, end), truncated: !end_of_body, coverage: { snapshot_ref, unit: "utf16_code_units", start, end, total,
      end_of_body, next_page_ref: end_of_body ? null : call_ref } });
}

export function build_first_web_fetch_page(snapshot: WebFetchSnapshot, call_ref: string) {
  const page = build_web_fetch_page(snapshot, call_ref, 0, call_ref);
  return { page, retained_tail: snapshot.text.slice(page.coverage.end) };
}

export function read_web_fetch_page(db: DatabaseSync, { host, args }: Continuation, request_json: string) {
  function get_saved_page(ref: string) {
    const row = db.prepare(`SELECT t.result_json, t.model_call_id FROM tool_calls t JOIN agent_steps s ON s.id=t.step_id
      WHERE t.id=? AND t.input_id=? AND s.run_id=? AND s.status='succeeded' AND t.status='succeeded'
        AND t.host_call_id=t.id AND t.canonical_call_id IS NULL AND t.tool_name IN ('web_fetch','read_web_fetch')`)
      .get(ref, host.input_ref, host.run_ref);
    if (typeof row?.result_json !== "string" || typeof row.model_call_id !== "string"
      || is_session_batch_revoked(db, host.run_ref, row.model_call_id)) return null;
    const visible_json = get_visible_web_fetch_result(row.result_json);
    const page = web_fetch_page.safeParse(JSON.parse(visible_json));
    return page.success ? { page: page.data, visible_json, saved_json: row.result_json } : null;
  }
  const previous = get_saved_page(args.page_ref);
  if (!previous || previous.page.coverage.next_page_ref !== args.page_ref) return null;
  // The model must have received this exact page in its current, authorized replay.
  const request = JSON.parse(request_json);
  if (!request.messages.some((message: { role: string; content: unknown }) => message.role === "user"
    && Array.isArray(message.content) && message.content.some(block => block.type === "tool_result"
      && !block.is_error && block.content === previous.visible_json))) return null;
  const { snapshot_ref, end, total } = previous.page.coverage;
  const root = snapshot_ref === args.page_ref ? previous : get_saved_page(snapshot_ref);
  if (!root || root.page.research_tool !== "web_fetch" || root.page.coverage.next_page_ref !== snapshot_ref
    || root.page.coverage.total !== total) return null;
  const { retained_tail } = JSON.parse(root.saved_json);
  const { coverage: _, truncated: _truncated, ...snapshot } = root.page;
  if (typeof retained_tail !== "string" || snapshot.text.length + retained_tail.length !== total) return null;
  return build_web_fetch_page({ ...snapshot, text: snapshot.text + retained_tail }, snapshot_ref, end, host.tool_call_ref);
}

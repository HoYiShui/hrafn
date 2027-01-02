import type { DatabaseSync } from "node:sqlite";
import type { RunRef } from "../contracts/protocols.js";

import type { MessageParam } from "@anthropic-ai/sdk/resources/messages";

// Replay only non-executable fragments. Tool calls must always come from the
// verified mappings and durable receipts used by the ordinary request builder.
export function get_model_feedback(db: DatabaseSync, step: string): MessageParam[] | undefined {
  const row = db.prepare(`SELECT f.state_json->>'$.instruction' instruction,m.response_json
    FROM checkpoints f JOIN model_calls m ON m.step_id=f.step_id AND m.id=f.state_json->>'$.model_call_ref'
    WHERE f.step_id=? AND f.state_json->>'$.kind'='model_feedback' AND m.status='succeeded'`).get(step);
  if (!row) return;
  if (typeof row.instruction !== "string" || typeof row.response_json !== "string") throw new Error("Incomplete model feedback");
  // Signed blocks stay in the original model record. Only the next authorized
  // request needs them, in their original order alongside the inert fragments.
  const content = JSON.parse(row.response_json).content.map((block: { type: string }) =>
    block.type === "tool_use" ? { type: "text", text: JSON.stringify(block) } : block);
  return [{ role: "assistant", content }, { role: "user", content: row.instruction }];
}

export function get_answer_prefix(request_json: string) {
  const messages: MessageParam[] = JSON.parse(request_json).messages;
  let prefix = "";
  for (let i = messages.length - 1; i > 0; i -= 2) {
    const prompt = messages[i], reply = messages[i - 1];
    if (prompt?.role !== "user" || prompt.content !== length_reminder || reply?.role !== "assistant" || !Array.isArray(reply.content)) break;
    prefix = reply.content.filter(block => block.type === "text").map(block => block.text).join("\n") + prefix;
  }
  return prefix;
}
export const length_reminder = "Continue from the exact point of truncation. Return only the remaining text, without repeating the previous answer.";

const loop_steps = 100;
const max_continues = 10;

// A claim, retry or change of active input does not start a new loop. Count model
// steps by their immutable input boundary, never provider attempts or tool calls.
export function get_turn_budget(db: DatabaseSync, run: RunRef) {
  const recovery = Number(db.prepare(`SELECT coalesce(max(sequence),0) n FROM checkpoints
    WHERE run_id=? AND state_json->>'$.kind'='turn_recovered'`).get(run)?.n);
  const resets = db.prepare(`SELECT count(*) n,coalesce(max(sequence),?) boundary FROM checkpoints
    WHERE run_id=? AND sequence>? AND state_json->>'$.kind'='auto_continue'`).get(recovery, run, recovery)!;
  const steps = Number(db.prepare(`SELECT count(*) n FROM checkpoints c JOIN model_calls m ON m.input_checkpoint_id=c.id
    WHERE c.run_id=? AND c.sequence>? AND m.provider='anthropic'`).get(run, resets.boundary!)?.n);
  return { recovery, continues: Number(resets.n), steps, full: steps >= loop_steps, can_continue: Number(resets.n) < max_continues };
}

// Reserve the first 24 distinct successful advances in receipt order. A duplicate
// cannot earn credit for a different input. Spent credit survives every reset.
export function get_fraser_credit(db: DatabaseSync, run: RunRef, input: string) {
  return db.prepare(`WITH pages AS (
      SELECT t.input_id, t.result_json->>'$.coverage.snapshot_ref' snapshot_ref,
        t.result_json->>'$.coverage.start' start, row_number() OVER (
          PARTITION BY t.result_json->>'$.coverage.snapshot_ref',t.result_json->>'$.coverage.start'
          ORDER BY s.step_index,t.rowid) copy,s.step_index,t.rowid ordinal
      FROM tool_calls t JOIN agent_steps s ON s.id=t.step_id WHERE s.run_id=? AND s.status='succeeded'
        AND t.tool_name='read_web_fetch' AND t.status='succeeded' AND t.result_json->>'$.source'='fraser'
        AND length(trim(t.args_json->>'$.page_ref'))>0 AND t.result_json->>'$.coverage.snapshot_ref' IS NOT NULL
        AND t.result_json->>'$.coverage.start' IS NOT NULL
    ), earned AS (SELECT * FROM pages WHERE copy=1 ORDER BY step_index,ordinal LIMIT 24)
    SELECT snapshot_ref,start FROM earned WHERE input_id=? AND NOT EXISTS (
      SELECT 1 FROM checkpoints c WHERE c.run_id=? AND c.state_json->>'$.kind'='fraser_step'
        AND c.state_json->>'$.snapshot_ref'=earned.snapshot_ref AND c.state_json->>'$.start'=earned.start)
    ORDER BY step_index,ordinal LIMIT 1`).get(run, input, run);
}

export function can_recover_queued_input(db: DatabaseSync, run: RunRef, input: string, recovery: number) {
  return !!db.prepare(`SELECT 1 FROM inbox_events e JOIN checkpoints f ON f.run_id=e.run_id
    JOIN inbox_events first ON first.id=f.state_json->>'$.input_ref' AND first.run_id=e.run_id
    JOIN checkpoints original ON original.id=e.incorporated_checkpoint_id AND original.run_id=e.run_id
    WHERE e.run_id=? AND e.id=? AND e.kind='user_message' AND e.semantic_status='pending'
      AND f.sequence>? AND f.sequence>original.sequence AND f.state_json->>'$.kind'='session_input_failed'
      AND f.state_json->>'$.reason'='step_limit' AND first.semantic_status='processed'
      AND first.processing_json->>'$.kind' IN ('withdrawn_text','finished_text')
      AND NOT EXISTS (SELECT 1 FROM checkpoints c JOIN model_calls m ON m.input_checkpoint_id=c.id
        WHERE c.run_id=e.run_id AND c.state_json->>'$.active_input_ref'=e.id)
      AND NOT EXISTS (SELECT 1 FROM checkpoints c WHERE c.run_id=e.run_id
        AND c.state_json->>'$.kind'='steered' AND c.state_json->>'$.next_reply_ref'=e.id) LIMIT 1`)
    .get(run, input, recovery);
}

export function is_action_promise(text: string): boolean {
  const line = text.trim();
  if (!line || line.length > 180 || /[。！.!]\s*\S|[，,]\s*(?:目前|现在|结果|但|已)|查完|看完|确认了|核实了|检查过|做完|没有找到|查不到|无法|不能|不必|不用|\b(?:checked|completed|verified|cannot|can.t)\b/i.test(line) || /[?？\n]|已经|完成了|结果是|查到|无需|不需要|如果|建议|\b(?:if|would|could|already|found|done)\b/i.test(line)) return false;
  return /^(?:(?:好(?:的)?|收到)[，,。!！ ]*)?(?:我(?:来|会|要|将|先|马上|现在|这就|接下来|再|去)|(?:接下来|现在|马上)我?|先(?=帮你|给你)|让我)(?:先|来|去|再|会|帮你|给你|马上|现在|直接|继续|一下|\s)*(?:查|看|核|读|搜|跑|试|验证|检查|确认|对比|修|改|执行|调用|分析|整理|获取|处理|测试|打开|更新|创建|补|开始|做|继续)/u.test(line)
    || /^(?:okay[,! ]+|sure[,! ]+)?(?:i(?:['’]ll| will|['’]m going to)|let me) (?:first |now |just )?(?:check|look|verify|inspect|search|run|test|read|fetch|review|compare|fix|update|try|start|investigate|do|use|call|continue)\b/i.test(line);
}

export type ContinuationReason = "length" | "truncated_tool_input" | "invalid_tool_input" | "promise" | "tool_calls" | "missing_results";
export function can_continue_output(db: DatabaseSync, run: RunRef, reason: ContinuationReason) {
  const budget = get_turn_budget(db, run);
  if (reason === "invalid_tool_input" && !budget.full) return true;
  if (!budget.can_continue) return false;
  if (reason !== "promise" && reason !== "truncated_tool_input") return true;
  const limit = reason === "promise" ? 4 : 2;
  // One row per output. The same output also has an auto_continue checkpoint.
  const recent = db.prepare(`SELECT c.state_json->>'$.reason' reason FROM checkpoints c WHERE c.run_id=? AND c.sequence>?
    AND ((c.state_json->>'$.kind'='model_feedback' AND (?='truncated_tool_input' OR c.state_json->>'$.reason'='promise'))
      OR (c.state_json->>'$.kind'='tool_result' AND EXISTS (
        SELECT 1 FROM tool_calls t JOIN model_calls m ON m.id=t.model_call_id
        JOIN json_each(m.response_json,'$.content') block ON block.value->>'$.type'='tool_use'
        WHERE t.step_id=c.step_id AND t.status IN ('succeeded','failed') AND block.value->>'$.name'=t.tool_name)))
    ORDER BY sequence DESC LIMIT ?`).all(run, budget.recovery, reason, limit);
  return recent.length < limit || recent.some(row => row.reason !== reason);
}

export const reminders = {
  promise: "You announced an action but did not take it. Perform it now using the available tools, or state the specific blocker. Do not repeat the promise.",
  tool_calls: "The step budget ended after tool calls. Continue from the saved results and finish the task. Do not repeat completed actions.",
  missing_results: "Some tool results are missing. Check their status before proceeding. Never resubmit an uncertain action.",
} as const;

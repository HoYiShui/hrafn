import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { refuse_session_command, type SessionInput, type SessionResult } from "../contracts/session.js";

export function get_pending_text_notice(channel: "http" | "telegram", input_ref: string, stage: "receipt" | "barrier" = "receipt") {
  const command = channel === "telegram" ? `/withdraw ${input_ref}`
    : `POST /v1/sessions/<session_ref>\n${JSON.stringify({ kind: "withdraw_text", input_ref })}`;
  const reason = stage === "receipt" ? "收件时普通文本尚未处理，会阻止确认。" : "前序文本尚未处理，本次确认被拒绝。";
  return `${reason}若是误发，请原发送者在本会话单独放弃该条输入，随后重新确认。\n${command}`;
}

const withdrawable = `e.kind='user_message' AND e.semantic_status='pending'
  AND (e.run_id IS NULL OR EXISTS (SELECT 1 FROM agent_runs r WHERE r.id=e.run_id AND r.scope_id=e.scope_id
    AND r.status='failed' AND NOT EXISTS (
      SELECT 1 FROM tool_calls t LEFT JOIN tool_calls original ON original.id=t.canonical_call_id
      WHERE t.input_id=e.id AND (t.status IN ('running','response_lost')
        OR original.status IN ('running','response_lost')
        OR (coalesce(original.status,t.status)='succeeded' AND t.tool_name<>'build_session_context')))
    AND NOT EXISTS (SELECT 1 FROM inbox_events q WHERE q.resolved_by_event_id=e.id)
    AND NOT EXISTS (SELECT 1 FROM proposal_decisions d WHERE d.input_id=e.id)))
  AND e.processing_json IS NULL AND e.needs_clarification=0 AND e.clarification_json IS NULL
  AND e.clarification_message_id IS NULL AND json_type(e.payload_json,'$.text')='text'
  AND e.source=current.source AND e.principal_json=current.principal_json
  AND (e.source='http' OR (json_extract(e.payload_json,'$.target.chat_id')=json_extract(current.payload_json,'$.target.chat_id')
    AND json_extract(e.payload_json,'$.target.topic.kind')='topic'
    AND json_extract(e.payload_json,'$.target.topic.topic_id')=json_extract(current.payload_json,'$.target.topic.topic_id')))`;

export function get_text_barrier(db: DatabaseSync, input: SessionInput) {
  const row = db.prepare(`SELECT e.id,e.source,(${withdrawable}) eligible FROM inbox_events e
    JOIN inbox_events current ON current.id=? AND current.scope_id=e.scope_id AND e.seq<current.seq
    WHERE e.kind='user_message' AND e.semantic_status IN ('pending','needs_clarification') ORDER BY e.seq LIMIT 1`)
    .get(input.input_ref);
  if (!row) return;
  if (row.eligible !== 1) return refuse_session_command("pending_text", "前序文本须由原发送者处理或完成相关澄清，随后请重新确认。");
  const pending_input_ref = z.uuid().parse(row.id);
  const notice = get_pending_text_notice(row.source === "http" ? "http" : "telegram", pending_input_ref, "barrier");
  return { ...refuse_session_command("pending_text", notice), pending_input_ref };
}

export function withdraw_session_text(db: DatabaseSync, input: SessionInput, target: string): SessionResult {
  const outcome = JSON.stringify({ kind: "withdrawn_text", withdrawn_by_input_ref: input.input_ref,
    outcome: { kind: "no_reply", reason: "no_action_required", explanation: "Sender withdrew this request" } });
  const update = db.prepare(`UPDATE inbox_events AS e SET semantic_status='processed',processed_at=max(e.received_at,?),processing_json=?
    FROM inbox_events current WHERE current.id=? AND e.id=? AND e.scope_id=current.scope_id AND e.seq<current.seq
    AND ${withdrawable}`).run(input.now, outcome, input.input_ref, target);
  if (update.changes !== 1) return refuse_session_command("not_withdrawable", "不能放弃该输入。仅原发送者可放弃本人在本会话尚未处理的普通文本。");
  return { state: "withdrawn", withdrawn_input_ref: target, text: `已放弃误发文本 ${target}。已保存的记录仍保留。未批准任何操作，请重新核对展示并确认。` };
}

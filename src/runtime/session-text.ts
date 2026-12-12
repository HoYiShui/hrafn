import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { refuse_session_command, type SessionInput, type SessionResult } from "../contracts/session.js";
import { failed_session_input } from "./session-queue.js";

export function get_pending_text_notice(channel: "http" | "telegram", input_ref: string, stage: "receipt" | "barrier" = "receipt") {
  const command = channel === "telegram" ? `/withdraw ${input_ref}`
    : `POST /v1/sessions/<session_ref>\n${JSON.stringify({ kind: "withdraw_text", input_ref })}`;
  const reason = stage === "receipt" ? "收件时普通文本尚未处理，会阻止确认。" : "前序文本尚未处理，本次确认被拒绝。";
  return `${reason}若是误发，请原发送者在本会话单独放弃该条输入，随后重新确认。\n${command}`;
}

const same_sender = `e.scope_id=current.scope_id AND e.seq<current.seq AND e.source=current.source
  AND e.principal_json=current.principal_json AND (e.source='http' OR
    (json_extract(e.payload_json,'$.target.topic.kind')='topic'
      AND json_extract(e.payload_json,'$.target')=json_extract(current.payload_json,'$.target')))`;

function recovery(db: DatabaseSync, input_ref: string): {
  kind: "finish_text" | "withdraw_text"; channel: SessionInput["channel"]; effects: string[];
} | undefined {
  const input = db.prepare(`SELECT e.source,c.session_id FROM inbox_events e JOIN conversation_scopes c ON c.id=e.scope_id
    WHERE e.id=? AND c.kind='session' AND e.kind='user_message' AND e.semantic_status='pending'
      AND e.processing_json IS NULL AND e.needs_clarification=0 AND e.clarification_json IS NULL
      AND e.clarification_message_id IS NULL AND json_type(e.payload_json,'$.text')='text'
      AND (e.run_id IS NULL OR EXISTS (SELECT 1 FROM agent_runs r WHERE r.id=e.run_id AND r.scope_id=e.scope_id
        AND (r.status='failed' OR (r.status='queued' AND ${failed_session_input}))))
      AND NOT EXISTS (SELECT 1 FROM inbox_events q WHERE q.resolved_by_event_id=e.id)
      AND NOT EXISTS (SELECT 1 FROM proposal_decisions d WHERE d.input_id=e.id)
      AND NOT EXISTS (SELECT 1 FROM outbox_messages m WHERE m.scope_id=e.scope_id AND m.dedupe_key IN
        ('http:reply:'||e.id,'telegram:reply:'||e.id))`).get(input_ref);
  if (!input) return;
  const session = z.uuid().parse(input.session_id);
  const effects = new Set<string>();
  const calls = db.prepare(`SELECT t.tool_name,t.status,original.status original_status,t.canonical_call_id,
    original.input_id original_input,coalesce(original.result_json,t.result_json) result
    FROM tool_calls t LEFT JOIN tool_calls original ON original.id=t.canonical_call_id WHERE t.input_id=?`).all(input_ref);
  for (const call of calls) {
    if (call.canonical_call_id && (call.original_status !== "succeeded" || call.original_input !== input_ref)) return;
    if (call.status === "failed" && !call.canonical_call_id) continue;
    if (call.status !== "succeeded") return;
    if (call.tool_name === "build_session_context") continue;
    const result = JSON.parse(z.string().parse(call.result));
    if (call.tool_name === "record_evidence" || call.tool_name === "record_memory") {
      if (!db.prepare(`SELECT 1 FROM context_records WHERE session_id=? AND id=? AND kind=? AND revision=?
        AND json_extract(content_json,'$.input_ref')=?`).get(session, result.record_ref, call.tool_name === "record_evidence"
          ? "evidence" : "memory", result.revision, input_ref)) return;
      effects.add(z.uuid().parse(result.record_ref));
    } else if (call.tool_name === "register_watch" || call.tool_name === "cancel_watch") {
      if (!db.prepare("SELECT 1 FROM watches WHERE session_id=? AND id=? AND kind='observation'").get(session, result.watch_ref)) return;
      effects.add(z.uuid().parse(result.watch_ref));
    } else return;
  }
  for (const row of db.prepare(`SELECT id FROM context_records WHERE session_id=? AND json_extract(content_json,'$.input_ref')=?
    UNION SELECT id FROM watches WHERE session_id=? AND json_extract(registration_json,'$.input_ref')=?`)
    .all(session, input_ref, session, input_ref)) {
    if (!effects.has(z.uuid().parse(row.id))) return;
  }
  const channel: SessionInput["channel"] = input.source === "http" ? "http" : "telegram";
  if (!effects.size) return { kind: "withdraw_text" as const, channel, effects: [] };
  return { kind: "finish_text" as const, channel, effects: [...effects] };
}

export function get_failed_text_notice(db: DatabaseSync, input_ref: string) {
  const action = recovery(db, input_ref);
  if (!action) return "处理失败。仍有待核对的调用、业务记录或关联澄清，不能放弃。确认仍被阻止。";
  if (action.kind === "withdraw_text") return `处理失败。${get_pending_text_notice(action.channel, input_ref)}`;
  const command = action.channel === "telegram" ? `/finish ${input_ref}`
    : `POST /v1/sessions/<session_ref>\n${JSON.stringify({ kind: action.kind, input_ref })}`;
  return `回复失败，已保存 ${action.effects.length} 条记录（${action.effects.slice(0, 4).join("、")}）。请核对记录，勿重发。` +
    `原发送者可明确结束本条讨论，保留已保存的效果。未批准任何操作，之后须重新确认。\n${command}`;
}

export function get_text_barrier(db: DatabaseSync, input: SessionInput) {
  const row = db.prepare(`SELECT e.id,e.source,e.needs_clarification,(${same_sender}) eligible FROM inbox_events e
    JOIN inbox_events current ON current.id=? AND current.scope_id=e.scope_id AND e.seq<current.seq
    WHERE e.kind='user_message' AND e.semantic_status IN ('pending','needs_clarification') ORDER BY e.seq LIMIT 1`)
    .get(input.input_ref);
  if (!row) return;
  const pending_input_ref = z.uuid().parse(row.id);
  const action = row.eligible === 1 && recovery(db, pending_input_ref);
  if (!action) return refuse_session_command("pending_text", row.needs_clarification
    ? "请原发送者在原会话明确回答先前问题，或说明放弃原请求。澄清完成后须重新确认。"
    : "前序文本须由原发送者处理或完成相关澄清，随后请重新确认。");
  const notice = action.kind === "finish_text" ? get_failed_text_notice(db, pending_input_ref)
    : get_pending_text_notice(action.channel, pending_input_ref, "barrier");
  return { ...refuse_session_command("pending_text", notice), pending_input_ref };
}

export function close_session_text(db: DatabaseSync, input: SessionInput, target: string, kind: "withdraw_text" | "finish_text"): SessionResult {
  const sender = db.prepare(`SELECT 1 FROM inbox_events e JOIN inbox_events current ON ${same_sender}
    WHERE e.id=? AND current.id=?`).get(target, input.input_ref);
  const action = sender && recovery(db, target);
  const finish = kind === "finish_text";
  if (action?.kind !== kind) return finish
    ? refuse_session_command("not_finishable", "仅原发送者可结束已保存记录且无未决调用或关联澄清的失败讨论。")
    : refuse_session_command("not_withdrawable", "不能放弃该输入。仅原发送者可放弃本人在本会话尚未处理的普通文本。");
  const outcome = JSON.stringify({ kind: finish ? "finished_text" : "withdrawn_text",
    ...(finish ? { finished_by_input_ref: input.input_ref, retained_refs: action.effects } : { withdrawn_by_input_ref: input.input_ref }),
    outcome: { kind: "no_reply", reason: "no_action_required", explanation: finish
      ? "Sender ended the failed discussion and kept its results" : "Sender withdrew this request" } });
  const update = db.prepare(`UPDATE inbox_events SET semantic_status='processed',processed_at=max(received_at,?),processing_json=?
    WHERE id=? AND semantic_status='pending'`).run(input.now, outcome, target);
  if (update.changes !== 1) throw new Error("Input progress changed");
  if (finish) return { state: "finished", finished_input_ref: target, retained_refs: action.effects,
    text: `已结束本条讨论，保留 ${action.effects.length} 条记录。未批准任何操作，请重新核对展示并确认。` };
  return { state: "withdrawn", withdrawn_input_ref: target, text: `已放弃误发文本 ${target}。已保存的记录仍保留。未批准任何操作，请重新核对展示并确认。` };
}

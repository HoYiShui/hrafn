import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { build_memory_failure_notice, build_memory_failure_summary, get_input_memory_failure } from "../context/conversation.js";
import { get_episode_history_grants, is_readable_account_attribution } from "../context/episode-history.js";
import { chart_drawing_result, is_chart_tool } from "../contracts/chart.js";
import { session_receipt } from "../contracts/conversation.js";
import { refuse_session_command, type SessionInput, type SessionResult } from "../contracts/session.js";
import { is_session_read_tool } from "../contracts/session-search.js";
import { get_clarification_effect_refs, same_sender } from "../context/session-clarifications.js";
import { failed_session_input, failed_session_input_ref, unresolved_session_text, unresolved_stopped_text } from "./session-queue.js";

export const model_pause_notice = "模型分析已暂停，请稍后重新发送问题。";
export const legacy_model_pause_notice = "模型分析已暂停，本条输入尚未完成。";

function build_text_recovery_command(channel: "http" | "telegram", input_ref: string, kind: "withdraw_text" | "finish_text") {
  if (channel === "http") return `POST /v1/sessions/<session_ref>\n${JSON.stringify({ kind, input_ref })}`;
  return kind === "finish_text" ? "核对后可点下方按钮结束本次处理，已保存的记录会保留。" : "如果发错了，可以点下方按钮放弃这条消息。";
}

export function get_pending_text_notice(channel: "http" | "telegram", input_ref: string, stage: "receipt" | "barrier" = "receipt") {
  if (channel === "telegram") return stage === "receipt"
    ? "收到，正在等前面的消息处理完。如果发错了，可以放弃这条消息。"
    : "上一条消息还没处理完，这次确认没有生效。请等回复后再确认，或放弃发错的消息。";
  const reason = stage === "receipt" ? "消息待处理，确认暂缓。" : "前一条消息待处理，本次确认未生效。";
  return `${reason}若是误发，原发送者可在本会话放弃该条消息，再重新确认。\n${build_text_recovery_command(channel, input_ref, "withdraw_text")}`;
}

function get_fact_attribution_effect_ref(db: DatabaseSync, session_ref: string, input_ref: string, call: Record<string, unknown>) {
  if (call.host_call_id !== call.id || typeof call.result !== "string") return;
  const receipt = session_receipt.safeParse({ schema_version: 1, kind: "session_tool", tool_name: "record_fact_attribution",
    tool_call_ref: call.id, input_ref, outcome: { kind: "accepted", value: JSON.parse(call.result) } });
  if (!receipt.success || receipt.data.outcome.kind !== "accepted" || !("attribution_record_ref" in receipt.data.outcome.value)) return;
  const { attribution_record_ref, fact, revision, target } = receipt.data.outcome.value;
  const order = fact.kind === "order";
  const row = db.prepare(`SELECT r.content_json->'$.fact' fact, r.content_json->'$.target' target FROM context_records r
    JOIN account_bindings b ON b.id=r.scope_json->>'binding_ref' AND b.status='active'
    JOIN ${order ? "orders" : "fills"} f ON f.attribution_record_id=r.id AND f.account_id=r.account_id
    JOIN context_records o ON o.id=f.${order ? "last_observation_id" : "observation_id"} AND o.account_id=r.account_id
    WHERE r.session_id=?1 AND ${is_readable_account_attribution("r")} AND r.id=?3 AND r.revision=1
      AND f.id=?4 AND f.revision=?5 AND f.episode_id IS ?6 AND (f.origin_session_id=?1 OR f.origin_session_id IS NULL)
      AND r.content_json->>'$.input_ref'=?7 AND r.content_json->>'$.tool_call_ref'=?8 AND r.content_json->>'$.revision'=?5
      AND r.content_json->>'$.observation.record_ref'=o.id AND r.content_json->>'$.observation.revision'=o.revision
      AND NOT EXISTS (SELECT 1 FROM context_records n WHERE n.supersedes_id IN (r.id,o.id))`)
    .get(session_ref, get_episode_history_grants(db, session_ref), attribution_record_ref, order ? fact.order_ref : fact.fill_ref,
      revision, target.kind === "episode" ? target.episode_ref : null, input_ref, receipt.data.tool_call_ref);
  if (typeof row?.fact === "string" && typeof row.target === "string"
    && isDeepStrictEqual(JSON.parse(row.fact), fact) && isDeepStrictEqual(JSON.parse(row.target), target)) return attribution_record_ref;
}

function recovery(db: DatabaseSync, input_ref: string): {
  kind: "finish_text" | "withdraw_text"; channel: SessionInput["channel"]; effects: string[]; stopped: boolean;
} | undefined {
  const input = db.prepare(`SELECT e.source,c.session_id,${unresolved_stopped_text} AS stopped
    FROM inbox_events e JOIN conversation_scopes c ON c.id=e.scope_id
    WHERE e.id=? AND c.kind='session' AND e.kind='user_message'
      AND e.needs_clarification=0 AND e.clarification_json IS NULL
      AND e.clarification_message_id IS NULL AND json_type(e.payload_json,'$.text')='text'
      AND (${unresolved_stopped_text} OR (e.semantic_status='pending' AND e.processing_json IS NULL
        AND (e.run_id IS NULL OR EXISTS (SELECT 1 FROM agent_runs r WHERE r.id=e.run_id AND r.scope_id=e.scope_id
          AND (r.status='failed' OR (r.status='queued' AND ${failed_session_input}))))))
      AND NOT EXISTS (SELECT 1 FROM proposal_decisions d WHERE d.input_id=e.id)
      AND NOT EXISTS (SELECT 1 FROM outbox_messages m WHERE m.scope_id=e.scope_id AND m.dedupe_key IN
        ('http:reply:'||e.id,'telegram:reply:'||e.id))`).get(input_ref);
  if (!input) return;
  // Recovery also reads pre-UUID sessions. The scope join supplies the stored key.
  const session = z.string().min(1).parse(input.session_id);
  const effects = new Set<string>();
  const closed_clarifications = new Set<string>();
  const calls = db.prepare(`SELECT t.id,t.host_call_id,t.args_json,t.tool_name,t.status,t.canonical_call_id,
    original.status original_status,original.input_id original_input,coalesce(original.result_json,t.result_json) result
    FROM tool_calls t LEFT JOIN tool_calls original ON original.id=t.canonical_call_id AND original.canonical_call_id IS NULL
      AND original.tool_name=t.tool_name AND original.args_json=t.args_json AND original.args_digest=t.args_digest
    WHERE t.input_id=?`).all(input_ref);
  for (const call of calls) {
    if (call.canonical_call_id && (call.original_status !== "succeeded" || call.original_input !== input_ref)) return;
    if (call.status === "failed" && !call.canonical_call_id) continue;
    if (call.status !== "succeeded") return;
    if (typeof call.tool_name === "string" && is_session_read_tool(call.tool_name)) continue;
    if (call.tool_name === "present_session_proposal" && typeof call.result === "string"
      && JSON.parse(call.result)?.session_data?.state === "needs_clarification") continue;
    if (call.tool_name === "record_clarification_resolution") {
      if (call.canonical_call_id) continue;
      const refs = get_clarification_effect_refs(db, input_ref, call);
      if (!refs) return;
      for (const ref of refs) closed_clarifications.add(ref);
      continue;
    }
    if (call.tool_name === "record_fact_attribution") {
      if (call.canonical_call_id) continue;
      const ref = get_fact_attribution_effect_ref(db, session, input_ref, call);
      if (!ref) return;
      effects.add(ref);
      continue;
    }
    const result = JSON.parse(z.string().parse(call.result));
    // The pending input has neither a processing receipt nor an outbox reply.
    // Its drawing revisions have never been published to the chart.
    if (typeof call.tool_name === "string" && is_chart_tool(call.tool_name)) {
      if (!call.canonical_call_id && call.host_call_id !== call.id) return;
      if (!chart_drawing_result.safeParse(result).success) return;
      continue;
    }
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
  const linked = db.prepare("SELECT count(*) count FROM inbox_events WHERE resolved_by_event_id=?").get(input_ref);
  if (linked?.count !== closed_clarifications.size) return;
  for (const ref of closed_clarifications) effects.add(ref);
  const channel: SessionInput["channel"] = input.source === "http" ? "http" : "telegram";
  return { kind: effects.size ? "finish_text" : "withdraw_text", channel, effects: [...effects], stopped: input.stopped === 1 };
}

export function get_telegram_recovery(db: DatabaseSync, input_ref: string) {
  const action = recovery(db, input_ref);
  return action?.channel === "telegram" ? { kind: action.kind, input_ref } : undefined;
}

function get_memory_failure_notice(db: DatabaseSync, input_ref: string) {
  const failure = get_input_memory_failure(db, input_ref);
  return failure && build_memory_failure_notice(failure);
}

function build_failed_text_notice(input_ref: string, action: ReturnType<typeof recovery>, failure: ReturnType<typeof get_input_memory_failure>) {
  const memory = failure ? `\n${build_memory_failure_summary(failure)}` : "";
  if (!action) return `处理失败，确认仍暂缓。请先核对相关订单、提案和待澄清事项。${memory}`;
  if (action.channel === "telegram") return action.kind === "withdraw_text"
    ? `这条消息没处理完。可以先放弃它，再重发。未批准任何操作。${memory}`
    : `回复中断，已保存 ${action.effects.length} 条记录。请先核对，再选择是否保留记录并结束本次处理。${memory}`;
  const command = build_text_recovery_command(action.channel, input_ref, action.kind);
  if (action.kind === "withdraw_text") {
    return `处理失败，确认暂缓。原发送者可先放弃这条消息，再重发或重新确认。${memory}\n${command}`;
  }
  return `回复失败，已保存 ${action.effects.length} 条记录（${action.effects.slice(0, 4).join("、")}）。请先核对，勿重复提交。原发送者可结束讨论并保留记录。后续操作须重新确认。${memory}\n${command}`;
}

function is_analysis_paused(db: DatabaseSync, input_ref: string) {
  const paused = db.prepare(`SELECT 1 FROM inbox_events e JOIN agent_runs r ON r.id=e.run_id
    WHERE e.id=? AND (r.status='failed' AND r.error_json->>'$.kind'='model_unavailable'
      OR EXISTS (SELECT 1 FROM checkpoints f WHERE f.run_id=r.id AND ${failed_session_input_ref}=e.id
        AND f.state_json->>'$.reason'='model_unavailable'))`).get(input_ref);
  return !!paused;
}

// A stopped call batch is fenced. Even if an earlier effect is no longer readable,
// the sender can end the discussion and explicitly keep all effects as they stand.
const retain_unverified_effects = { kind: "finish_text", channel: "http", effects: null, stopped: true } as const;

function build_stopped_text_notice(input_ref: string, action?: ReturnType<typeof recovery> | typeof retain_unverified_effects) {
  const prefix = "已停止生成。前序文本仍需处理，确认暂缓。";
  if (!action) return `${prefix}请原发送者核对相关订单、提案和已保存记录，并在原会话处理。`;
  const command = build_text_recovery_command(action.channel, input_ref, action.kind);
  if (action.kind === "withdraw_text") {
    return `${prefix}原发送者可放弃这条消息，再重发或重新确认。\n${command}`;
  }
  const effects = action.effects ? `已保存 ${action.effects.length} 条记录（${action.effects.slice(0, 4).join("、")}）。`
    : "当前无法完整核对已保存效果。";
  return `${prefix}${effects}请原发送者核对后结束本条讨论并保留已保存效果。后续操作须重新确认。\n${command}`;
}

export function get_stopped_text_recovery(db: DatabaseSync, input_ref: string) {
  const action = recovery(db, input_ref) ?? retain_unverified_effects;
  return { notice: build_stopped_text_notice(input_ref, action), text_recovery: { kind: action.kind, input_ref } };
}

export function get_failed_text_notice(db: DatabaseSync, input_ref: string) {
  const prefix = is_analysis_paused(db, input_ref) ? "模型分析已暂停。" : "";
  return prefix + build_failed_text_notice(input_ref, recovery(db, input_ref), get_input_memory_failure(db, input_ref));
}

export function is_failed_text_notice_current(db: DatabaseSync, input_ref: string, text: unknown) {
  const action = recovery(db, input_ref);
  const failure = get_input_memory_failure(db, input_ref);
  const paused = is_analysis_paused(db, input_ref);
  const prefix_text = paused ? "模型分析已暂停。" : "";
  if (text === prefix_text + build_failed_text_notice(input_ref, action, failure)) return true;

  // Previously queued text must still describe the current recovery state.
  const pause = paused ? legacy_model_pause_notice : "";
  const memory = failure ? [failure.saved ? `本条输入已核实保存 ${failure.saved} 项记忆。` : "",
    failure.failed ? `本条输入有 ${failure.failed} 项记忆保存请求未成功。` : "",
    failure.unavailable ? `本条输入有 ${failure.unavailable} 项记忆曾写入，当前无法核实有效保存。` : "",
    "请使用当前可读、未被替换的上下文记录及其准确版本重试。若依据只有本条消息，请先将其记录为证据。"].join("") : "";
  const notice = memory ? `\n${memory}\n${pause}` : pause;
  if (!action) {
    const tail = "仍有待核对的调用、业务记录或关联澄清，不能放弃。确认仍被阻止。";
    return text === `处理失败。${notice}${tail}` || text === `处理失败。${pause}${tail}`;
  }
  const command = build_text_recovery_command(action.channel, input_ref, action.kind);
  if (action.kind === "withdraw_text") {
    const tail = `收件时普通文本尚未处理，会阻止确认。若是误发，请原发送者在本会话单独放弃该条输入，随后重新确认。\n${command}`;
    return text === `处理失败。${notice}${tail}` || text === `处理失败。${pause}${tail}`;
  }
  const prefix = `回复失败，已保存 ${action.effects.length} 条记录（${action.effects.slice(0, 4).join("、")}）。`;
  const tail = `原发送者可明确结束本条讨论，保留已保存的效果。未批准任何操作，之后须重新确认。\n${command}`;
  return text === `${prefix}${notice}请核对已保存的记录，勿重复提交。${tail}` || text === `${prefix}${pause}请核对记录，勿重发。${tail}`;
}

export function get_text_barrier(db: DatabaseSync, input: SessionInput) {
  const row = db.prepare(`SELECT e.id,e.needs_clarification,(${same_sender}) eligible,${unresolved_stopped_text} AS stopped
    FROM inbox_events e JOIN inbox_events current ON current.id=? AND current.scope_id=e.scope_id AND e.seq<current.seq
    WHERE e.kind='user_message' AND ${unresolved_session_text} ORDER BY e.seq LIMIT 1`).get(input.input_ref);
  if (!row) return;
  const pending_input_ref = z.uuid().parse(row.id);
  const action = row.eligible === 1 ? recovery(db, pending_input_ref) : undefined;
  if (row.stopped === 1) {
    const notice = build_stopped_text_notice(pending_input_ref, row.eligible === 1 ? action ?? retain_unverified_effects : undefined);
    return { ...refuse_session_command("pending_text", notice), pending_input_ref };
  }
  if (!action) return refuse_session_command("pending_text", row.needs_clarification
    ? "请原发送者在原会话明确回答先前问题，或说明放弃原请求。澄清完成后须重新确认。"
    : "前序文本须由原发送者处理或完成相关澄清，随后请重新确认。");
  const failure = action.kind === "withdraw_text" ? get_input_memory_failure(db, pending_input_ref) : undefined;
  const memory = failure && build_memory_failure_summary(failure);
  const notice = action.kind === "finish_text" ? get_failed_text_notice(db, pending_input_ref)
    : `${memory ? `${memory}\n` : ""}${get_pending_text_notice(action.channel, pending_input_ref, "barrier")}`;
  return { ...refuse_session_command("pending_text", notice), pending_input_ref };
}

export function close_telegram_text(db: DatabaseSync, input: SessionInput, source: string, target_json: string,
  button: { message_id: number; action: "withdraw_text" | "finish_text"; input_ref: string }): SessionResult {
  const card = db.prepare(`SELECT 1 FROM outbox_messages m JOIN inbox_events e ON e.scope_id=m.scope_id AND e.id=?
    WHERE m.scope_id=? AND e.source=? AND e.payload_json->'$.target'=? AND m.target_snapshot_json=e.payload_json->'$.target'
      AND m.operation='send' AND m.status='sent' AND m.delivery_result_json->>'$.kind'='sent'
      AND m.result_remote_message_id=? AND m.content_json->>'$.recovery.input_ref'=e.id
      AND m.content_json->>'$.recovery.kind'=?`).get(button.input_ref, input.scope_ref, source, target_json,
        String(button.message_id), button.action);
  if (!card) return refuse_session_command("invalid_display", "这张卡已失效，请使用原话题里的最新提示。");
  return close_session_text(db, input, button.input_ref, button.action);
}

export function close_session_text(db: DatabaseSync, input: SessionInput, target: string, kind: "withdraw_text" | "finish_text"): SessionResult {
  const sender = db.prepare(`SELECT ${unresolved_stopped_text} AS stopped FROM inbox_events e
    JOIN inbox_events current ON ${same_sender} WHERE e.id=? AND current.id=?`).get(target, input.input_ref);
  const action = sender && (recovery(db, target) ?? (sender.stopped === 1 ? retain_unverified_effects : undefined));
  const finish = kind === "finish_text";
  if (action?.kind !== kind) return finish
    ? refuse_session_command("not_finishable", "仅原发送者可结束已保存记录但失败或停止的讨论。未决调用或无法核对的澄清仍须处理。")
    : refuse_session_command("not_withdrawable", "不能放弃该输入。仅原发送者可放弃本人在本会话尚未处理的普通文本。");
  const disposition = { kind: finish ? "finished_text" : "withdrawn_text",
    ...(finish ? { finished_by_input_ref: input.input_ref, retained_refs: action.effects ?? [],
      ...(action.effects === null && { retained_effects_unverified: true }) } : { withdrawn_by_input_ref: input.input_ref }) };
  const update = action.stopped
    ? db.prepare(`UPDATE inbox_events AS e SET processing_json=json_set(processing_json,'$.resolution',json(?))
        WHERE id=? AND ${unresolved_stopped_text}`)
      .run(JSON.stringify({ ...disposition, resolved_at_ms: input.now }), target)
    : db.prepare(`UPDATE inbox_events SET semantic_status='processed',processed_at=max(received_at,?),processing_json=?
        WHERE id=? AND semantic_status='pending'`).run(input.now, JSON.stringify({ ...disposition,
      outcome: { kind: "no_reply", reason: "no_action_required", explanation: finish
        ? "Sender ended the failed discussion and kept its results" : "Sender withdrew this request" } }), target);
  if (update.changes !== 1) throw new Error("Input progress changed");
  const memory = get_memory_failure_notice(db, target);
  const notice = memory ? `\n${memory}` : "";
  if (finish) {
    const effects = action.effects ? `保留 ${action.effects.length} 条记录。` : "保留已保存的效果，当前无法完整核对记录。";
    return { state: "finished", finished_input_ref: target, retained_refs: action.effects ?? [],
      text: `已结束本条讨论，${effects}未批准任何操作，请重新核对展示并确认。${notice}` };
  }
  return { state: "withdrawn", withdrawn_input_ref: target,
    text: input.channel === "telegram" ? `已放弃这条消息。没有批准任何操作，可以继续聊。${notice}` : `已放弃误发文本 ${target}。已保存的记录仍保留。未批准任何操作，请重新核对展示并确认。${notice}` };
}

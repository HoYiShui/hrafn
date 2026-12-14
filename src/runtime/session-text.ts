import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { build_memory_failure_notice, get_input_memory_failure } from "../context/conversation.js";
import { get_episode_history_grants, is_readable_account_attribution } from "../context/episode-history.js";
import { session_receipt } from "../contracts/conversation.js";
import { refuse_session_command, type SessionInput, type SessionResult } from "../contracts/session.js";
import { is_session_read_tool } from "../contracts/session-search.js";
import { note } from "../contracts/watch.js";
import { failed_session_input, failed_session_input_ref } from "./session-queue.js";

export const model_pause_notice = "模型分析已暂停，本条输入尚未完成。";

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

const clarification_resolution_args = z.strictObject({
  clarification_refs: z.array(z.uuid()).min(1).max(16),
  resolution: z.strictObject({ kind: z.enum(["clarified_without_change", "abandoned_request"]), explanation: note }),
});

const persisted_resolution_call = z.object({ id: z.uuid(), host_call_id: z.uuid(), args_json: z.string(), result: z.string() });
const persisted_original_resolution = persisted_resolution_call.extend({ resolution_json: z.string() });
const clarification_resolution_result = z.strictObject({
  closures: z.array(z.strictObject({ clarification_ref: z.uuid(), resolved_by_input_ref: z.uuid() })).min(1).max(16),
});

function get_resolution_receipt({ args_json, result }: z.infer<typeof persisted_resolution_call>) {
  const args = clarification_resolution_args.safeParse(JSON.parse(args_json));
  const receipt = clarification_resolution_result.safeParse(JSON.parse(result));
  if (!args.success || !receipt.success) return;
  const { clarification_refs, resolution } = args.data;
  const { closures } = receipt.data;
  if (new Set(clarification_refs).size !== clarification_refs.length
    || !isDeepStrictEqual(closures.map(closure => closure.clarification_ref), clarification_refs)) return;
  return { resolution, closures };
}

function get_clarification_effect_refs(db: DatabaseSync, input_ref: string, row: unknown) {
  const call = persisted_resolution_call.safeParse(row);
  if (!call.success || call.data.host_call_id !== call.data.id) return;
  const receipt = get_resolution_receipt(call.data);
  if (!receipt) return;
  const get_resolution = db.prepare(`SELECT e.resolution_json,t.id,t.host_call_id,t.args_json,t.result_json result
    FROM inbox_events e JOIN inbox_events current ON ${same_sender}
    JOIN inbox_events resolver ON resolver.id=e.resolved_by_event_id AND resolver.scope_id=e.scope_id
      AND resolver.seq>e.seq AND resolver.kind='user_message'
      AND resolver.source=e.source AND resolver.principal_json=e.principal_json
      AND json_extract(e.payload_json,'$.target') IS json_extract(resolver.payload_json,'$.target')
    JOIN tool_calls t ON t.id=json_extract(e.resolution_json,'$.tool_call_ref') AND t.input_id=resolver.id
      AND t.tool_name='record_clarification_resolution' AND t.status='succeeded' AND t.canonical_call_id IS NULL
    WHERE e.id=? AND current.id=? AND resolver.id=?
      AND e.kind='user_message' AND e.semantic_status='resolved' AND e.needs_clarification=0
      AND json_extract(e.clarification_json,'$.kind')='blocking_clarification'
      AND json_extract(e.payload_json,'$.target') IS json_extract(current.payload_json,'$.target')`);
  const effects = [];
  for (const { clarification_ref, resolved_by_input_ref } of receipt.closures) {
    const original = persisted_original_resolution.safeParse(get_resolution.get(clarification_ref, input_ref, resolved_by_input_ref));
    if (!original.success || original.data.host_call_id !== original.data.id
      || !isDeepStrictEqual(JSON.parse(original.data.resolution_json), { ...receipt.resolution, tool_call_ref: original.data.id })) return;
    // Only the call named in the saved resolution produced a closure effect.
    if (original.data.id === call.data.id) {
      if (resolved_by_input_ref !== input_ref) return;
      effects.push(clarification_ref);
      continue;
    }
    const saved = get_resolution_receipt(original.data);
    if (!saved || !isDeepStrictEqual(saved.resolution, receipt.resolution)
      || !saved.closures.some(entry => entry.clarification_ref === clarification_ref
        && entry.resolved_by_input_ref === resolved_by_input_ref)) return;
  }
  return effects;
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
  kind: "finish_text" | "withdraw_text"; channel: SessionInput["channel"]; effects: string[];
} | undefined {
  const input = db.prepare(`SELECT e.source,c.session_id FROM inbox_events e JOIN conversation_scopes c ON c.id=e.scope_id
    WHERE e.id=? AND c.kind='session' AND e.kind='user_message' AND e.semantic_status='pending'
      AND e.processing_json IS NULL AND e.needs_clarification=0 AND e.clarification_json IS NULL
      AND e.clarification_message_id IS NULL AND json_type(e.payload_json,'$.text')='text'
      AND (e.run_id IS NULL OR EXISTS (SELECT 1 FROM agent_runs r WHERE r.id=e.run_id AND r.scope_id=e.scope_id
        AND (r.status='failed' OR (r.status='queued' AND ${failed_session_input}))))
      AND NOT EXISTS (SELECT 1 FROM proposal_decisions d WHERE d.input_id=e.id)
      AND NOT EXISTS (SELECT 1 FROM outbox_messages m WHERE m.scope_id=e.scope_id AND m.dedupe_key IN
        ('http:reply:'||e.id,'telegram:reply:'||e.id))`).get(input_ref);
  if (!input) return;
  const session = z.uuid().parse(input.session_id);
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
  if (!effects.size) return { kind: "withdraw_text", channel, effects: [] };
  return { kind: "finish_text", channel, effects: [...effects] };
}

function get_memory_failure_notice(db: DatabaseSync, input_ref: string) {
  const failure = get_input_memory_failure(db, input_ref);
  return failure && build_memory_failure_notice(failure);
}

export function get_failed_text_notice(db: DatabaseSync, input_ref: string, format: "current" | "legacy" = "current") {
  const paused = db.prepare(`SELECT 1 FROM inbox_events e JOIN agent_runs r ON r.id=e.run_id
    WHERE e.id=? AND (r.status='failed' AND r.error_json->>'$.kind'='model_unavailable'
      OR EXISTS (SELECT 1 FROM checkpoints f WHERE f.run_id=r.id AND ${failed_session_input_ref}=e.id
        AND f.state_json->>'$.reason'='model_unavailable'))`).get(input_ref);
  const memory = format === "current" ? get_memory_failure_notice(db, input_ref) : undefined;
  const notice = `${memory ? `\n${memory}\n` : ""}${paused ? model_pause_notice : ""}`;
  const action = recovery(db, input_ref);
  if (!action) return `处理失败。${notice}仍有待核对的调用、业务记录或关联澄清，不能放弃。确认仍被阻止。`;
  if (action.kind === "withdraw_text") return `处理失败。${notice}${get_pending_text_notice(action.channel, input_ref)}`;
  const command = action.channel === "telegram" ? `/finish ${input_ref}`
    : `POST /v1/sessions/<session_ref>\n${JSON.stringify({ kind: action.kind, input_ref })}`;
  const instruction = format === "legacy" ? "请核对记录，勿重发。" : "请核对已保存的记录，勿重复提交。";
  return `回复失败，已保存 ${action.effects.length} 条记录（${action.effects.slice(0, 4).join("、")}）。${notice}${instruction}` +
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
  const memory = action.kind === "withdraw_text" ? get_memory_failure_notice(db, pending_input_ref) : undefined;
  const notice = action.kind === "finish_text" ? get_failed_text_notice(db, pending_input_ref)
    : `${memory ? `${memory}\n` : ""}${get_pending_text_notice(action.channel, pending_input_ref, "barrier")}`;
  return { ...refuse_session_command("pending_text", notice), pending_input_ref };
}

export function close_session_text(db: DatabaseSync, input: SessionInput, target: string, kind: "withdraw_text" | "finish_text"): SessionResult {
  const sender = db.prepare(`SELECT 1 FROM inbox_events e JOIN inbox_events current ON ${same_sender}
    WHERE e.id=? AND current.id=?`).get(target, input.input_ref);
  const action = sender && recovery(db, target);
  const finish = kind === "finish_text";
  if (action?.kind !== kind) return finish
    ? refuse_session_command("not_finishable", "仅原发送者可结束已保存记录的失败讨论。未决调用或无法核对的澄清仍须处理。")
    : refuse_session_command("not_withdrawable", "不能放弃该输入。仅原发送者可放弃本人在本会话尚未处理的普通文本。");
  const outcome = JSON.stringify({ kind: finish ? "finished_text" : "withdrawn_text",
    ...(finish ? { finished_by_input_ref: input.input_ref, retained_refs: action.effects } : { withdrawn_by_input_ref: input.input_ref }),
    outcome: { kind: "no_reply", reason: "no_action_required", explanation: finish
      ? "Sender ended the failed discussion and kept its results" : "Sender withdrew this request" } });
  const update = db.prepare(`UPDATE inbox_events SET semantic_status='processed',processed_at=max(received_at,?),processing_json=?
    WHERE id=? AND semantic_status='pending'`).run(input.now, outcome, target);
  if (update.changes !== 1) throw new Error("Input progress changed");
  const memory = get_memory_failure_notice(db, target);
  const notice = memory ? `\n${memory}` : "";
  if (finish) return { state: "finished", finished_input_ref: target, retained_refs: action.effects,
    text: `已结束本条讨论，保留 ${action.effects.length} 条记录。未批准任何操作，请重新核对展示并确认。${notice}` };
  return { state: "withdrawn", withdrawn_input_ref: target,
    text: `已放弃误发文本 ${target}。已保存的记录仍保留。未批准任何操作，请重新核对展示并确认。${notice}` };
}

import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { build_memory_failure_notice, get_input_memory_failure, get_readable_record, is_model_session_context_current,
  is_session_context_result_current } from "./conversation.js";
import { get_current_fact_attribution_receipt } from "../trading/fact-attribution.js";
import { list_current_order_choices } from "../trading/order-proposals.js";
import { list_input_watch_registrations } from "./session-search.js";

const legacy_proposal = z.object({ session_ref: z.uuid(), view_ref: z.uuid(), version_ref: z.uuid().nullable(), request_json: z.string(),
  channel: z.enum(["http", "telegram"]) });

export function get_legacy_memory_proposal_reply(db: DatabaseSync, message_ref: string, input_ref: string) {
  const row = legacy_proposal.safeParse(db.prepare(`SELECT s.id session_ref,s.default_version_id version_ref,v.id view_ref,m.request_json,
      o.target_snapshot_json->>'$.channel' channel
    FROM outbox_messages o JOIN inbox_events e ON e.scope_id=o.scope_id AND e.id=?
    JOIN conversation_scopes c ON c.id=e.scope_id AND c.kind='session'
    JOIN trading_sessions s ON s.id=c.session_id AND s.status='active' AND s.route_json=o.target_snapshot_json
    JOIN trading_systems sys ON sys.id=s.system_id AND sys.status<>'archived'
    JOIN proposal_views v ON v.id=o.view_id AND v.session_id=s.id AND v.sealed_at IS NOT NULL
    JOIN agent_runs r ON r.id=e.run_id AND r.scope_id=e.scope_id
    JOIN tool_calls t ON t.id=e.processing_json->>'$.tool_call_ref' AND t.input_id=e.id AND t.host_call_id=t.id
    JOIN model_calls m ON m.id=t.model_call_id AND m.status='succeeded'
    JOIN agent_steps step ON step.id=m.step_id AND step.id=t.step_id AND step.run_id=r.id
    JOIN checkpoints cp ON cp.id=m.input_checkpoint_id AND cp.run_id=r.id AND cp.state_json->>'$.active_input_ref'=e.id
    WHERE o.id=? AND o.operation='send' AND e.kind='user_message' AND e.semantic_status='processed'
      AND e.principal_json->>'$.kind'='user' AND e.processing_json->>'$.kind'='session'
      AND e.processing_json->>'$.result.session_ref'=s.id AND e.processing_json->>'$.message_ref'=o.id
      AND e.processing_json->>'$.outcome.kind'='reply' AND json_type(e.processing_json,'$.memory_failure') IS NULL
      AND t.tool_name='create_proposal' AND t.status='succeeded' AND t.canonical_call_id IS NULL AND t.claim_generation<=r.claim_generation
      AND NOT (r.error_json->>'$.kind' IS 'access_denied' AND r.error_json->>'$.model_call_ref' IS m.id)
      AND v.calculation_basis_json->>'$.input_ref'=e.id AND v.id=o.content_json->>'$.session_view'
      AND t.result_json->>'$.state'='presented' AND t.result_json->>'$.message_ref'=o.id
      AND t.result_json->>'$.approve.args.view_ref'=v.id AND t.result_json->>'$.proposal_ref'=v.proposal_id
      AND t.result_json->>'$.text'=v.display_json->>'$.text' AND o.content_json->>'$.text'=v.display_json->>'$.text'
      AND ((e.source='http' AND e.principal_json->>'$.id'='api-operator' AND o.dedupe_key='http:reply:'||e.id)
        OR (e.source LIKE 'telegram:%' AND e.payload_json->>'$.target'=o.target_snapshot_json AND o.dedupe_key='telegram:reply:'||e.id))`)
    .get(input_ref, message_ref));
  if (!row.success) return;
  const memory = get_input_memory_failure(db, input_ref);
  if (!memory) return;
  const { session_ref, view_ref, version_ref, request_json, channel } = row.data;
  const choices = is_model_session_context_current(db, session_ref, input_ref, request_json)
    ? list_current_order_choices(db, { session_ref, version_ref, now: Date.now() }, view_ref) : [];
  const notice = build_memory_failure_notice(memory);
  if (!choices.length) return notice + "\n原订单展示当前不可用。";
  return [notice, `订单提案仍待确认。请先查阅原展示 GET /v1/sessions/${session_ref}/views/${view_ref}。`,
    `当前可选项 ${choices.join(",")}。可通过 HTTP 提交 record_order_confirmation 明确选择。`,
    ...(channel === "telegram" ? [`也可回复本消息 /choose approve ${choices[0]}（按需填写项号）。`] : [])].join("\n");
}

const record_ref = z.object({ record_ref: z.uuid(), revision: z.int().positive() });
const receipt_context = z.object({ context_json: z.string() });
const query_page = z.object({ watches: z.array(z.unknown()).optional(), episodes: z.array(z.unknown()).optional(),
  matches: z.array(z.unknown()).optional(), episode: z.unknown().optional(), truncated: z.boolean().optional() });

export function list_input_watch_cancellations(db: DatabaseSync, session: string, input_ref: string) {
  return db.prepare(`SELECT t.id tool_call_ref,w.id watch_ref,w.revision,t.model_call_id FROM tool_calls t
    JOIN agent_steps step ON step.id=t.step_id JOIN agent_runs run ON run.id=step.run_id
    JOIN watches w ON w.session_id=? AND w.kind='observation' AND w.status='cancelled'
      AND w.id=t.result_json->>'$.watch_ref' AND w.revision=t.result_json->>'$.revision'
      AND w.registration_json->>'$.cancellation.tool_call_ref'=t.id AND w.registration_json->>'$.ended_by'=t.input_id
    WHERE t.input_id=? AND t.tool_name='cancel_watch' AND t.status='succeeded' AND t.result_json->>'$.status'='cancelled'
      AND NOT (run.error_json->>'$.kind' IS 'access_denied' AND run.error_json->>'$.model_call_ref' IS t.model_call_id)`)
    .all(session, input_ref);
}

export function get_input_attribution_summary(db: DatabaseSync, session: string, input_ref: string) {
  const calls = db.prepare(`SELECT t.id,t.result_json FROM tool_calls t JOIN model_calls m ON m.id=t.model_call_id
    AND m.step_id=t.step_id AND m.status='succeeded'
    JOIN agent_steps step ON step.id=t.step_id JOIN agent_runs r ON r.id=step.run_id
    JOIN inbox_events e ON e.id=t.input_id AND e.run_id=r.id AND e.scope_id=r.scope_id AND e.kind='user_message'
    JOIN conversation_scopes c ON c.id=e.scope_id AND c.kind='session' AND c.session_id=?
    WHERE e.id=? AND t.tool_name='record_fact_attribution' AND t.status='succeeded'
      AND t.host_call_id=t.id AND t.canonical_call_id IS NULL AND t.claim_generation<=r.claim_generation
      AND NOT (r.error_json->>'$.kind' IS 'access_denied' AND r.error_json->>'$.model_call_ref' IS m.id)`).all(session, input_ref);
  const facts = new Set<string>();
  const new_episodes = new Set<string>();
  for (const call of calls) {
    const receipt = get_current_fact_attribution_receipt(db, session, input_ref, z.uuid().parse(call.id),
      JSON.parse(z.string().parse(call.result_json)));
    if (!receipt) continue;
    facts.add(receipt.attribution_record_ref);
    if (receipt.target.kind === "episode" && receipt.target.disposition === "created") new_episodes.add(receipt.target.episode_ref);
  }
  if (facts.size) return { facts: facts.size, new_episodes: new_episodes.size };
}

export function build_input_memory_failure_reply(db: DatabaseSync, session: string, input_ref: string, notice: string,
  finishing_model_call_ref: string, closed_clarifications: number, attribution: ReturnType<typeof get_input_attribution_summary>) {
  const cancellations = list_input_watch_cancellations(db, session, input_ref);
  const registrations = list_input_watch_registrations(db, session, input_ref, undefined, { finishing_model_call_ref });
  const results = [notice];
  if (closed_clarifications) results.push(`已关闭 ${closed_clarifications} 项澄清。`);
  if (registrations.length) results.push(`已保存 ${registrations.length} 项观察登记。`);
  if (cancellations.length) results.push(`已取消 ${cancellations.length} 项观察。`);
  if (attribution) {
    results.push(`已记录 ${attribution.facts} 项事实归因。`);
    if (attribution.new_episodes) results.push(`已新建 ${attribution.new_episodes} 个交易轮次。`);
  }

  const calls = db.prepare(`SELECT t.tool_name,t.result_json FROM tool_calls t
    JOIN agent_steps step ON step.id=t.step_id JOIN agent_runs run ON run.id=step.run_id
    WHERE t.input_id=? AND t.status='succeeded' AND t.canonical_call_id IS NULL
      AND t.tool_name IN ('record_evidence','list_watches','search_context','list_episodes','get_episode')
      AND NOT (run.error_json->>'$.kind' IS 'access_denied' AND run.error_json->>'$.model_call_ref' IS t.model_call_id)
    ORDER BY t.rowid DESC`).all(input_ref);
  let evidence = 0;
  const queries = new Map<string, string>();
  for (const call of calls) {
    const value: unknown = JSON.parse(z.string().parse(call.result_json));
    if (call.tool_name === "record_evidence") {
      if (get_readable_record(db, session, record_ref.parse(value), input_ref)?.successor_ref === null) evidence++;
      continue;
    }
    if (!is_session_context_result_current(db, session, input_ref, value)) continue;
    const page = query_page.parse(JSON.parse(receipt_context.parse(value).context_json));
    const label = page.watches ? "观察查询" : page.episodes ? "交易轮次查询" : "上下文查询";
    const count = page.watches?.length ?? page.episodes?.length ?? page.matches?.length ?? Number(!!page.episode);
    // Bound the reply and avoid quoting free-form material from the receipt.
    const summary = `${label}返回 ${count} 条可读结果${page.truncated ? "（还有更多）" : ""}。`;
    if (queries.size < 8) queries.set(summary, summary);
  }
  if (evidence) results.push(`已记录 ${evidence} 项证据。`);
  results.push(...queries.values(), "如需本条消息中其他请求的答复，请单独提问。");
  return results.join("\n");
}

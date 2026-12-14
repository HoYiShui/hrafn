import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { order_confirmation, order_receipt } from "../contracts/order-proposals.js";
import { build_memory_failure_notice, get_committed_order_context, get_readable_record, is_session_context_result_current } from "./conversation.js";
import { get_current_fact_attribution_receipt } from "../trading/fact-attribution.js";
import { list_current_order_choices } from "../trading/order-proposals.js";
import { list_input_watch_registrations } from "./session-search.js";

const legacy_order_reply = z.object({ session_ref: z.uuid(), view_ref: z.uuid().nullable(), version_ref: z.uuid().nullable(),
  request_json: z.string(), args_json: z.string(), result_json: z.string(), channel: z.enum(["http", "telegram"]),
  tool_name: z.enum(["create_proposal", "replace_proposal_items", "record_order_confirmation"]) });

const legacy_choices = z.union([order_confirmation.shape.args,
  z.strictObject({ choices: z.array(order_confirmation.shape.args).min(1).max(24) })]);
const refusal_reasons = {
  pending_text: "仍有待处理的文本或反馈",
  stale_view: "原展示已替换",
  invalid_selection: "所选项不符合确认要求",
  binding_or_basis_changed: "执行模式或订单依据已变化",
  needs_new_item: "原批准已取消，须生成替换项",
  already_decided: "所选项已处理或已进入发送流程",
} as const;
const refused_receipt = z.strictObject({ state: z.literal("refused"),
  reason: z.custom<keyof typeof refusal_reasons>(value => typeof value === "string" && Object.hasOwn(refusal_reasons, value)),
  text: z.string(), decision_ref: z.uuid(), pending_input_ref: z.uuid().optional() });
const decision_receipt = z.union([order_receipt, refused_receipt]);
const legacy_decision_receipt = z.union([order_receipt.strip(), refused_receipt.strip(),
  z.object({ choices: z.array(decision_receipt).min(1).max(24) })]);
const decision_member = z.object({ item_ref: z.uuid(), ordinal: z.int().positive(), proposal_ref: z.uuid(), result_json: z.string() });
const decision_state = { approve: "approved", reject: "rejected", defer: "deferred" } as const;
const decision_text = { approve: "已批准", reject: "已拒绝", defer: "已暂缓" } as const;

function list_legacy_order_decision_results(db: DatabaseSync, session_ref: string, input_ref: string, args_json: string, result_json: string) {
  const args = legacy_choices.safeParse(JSON.parse(args_json));
  const receipt = legacy_decision_receipt.safeParse(JSON.parse(result_json));
  if (!args.success || !receipt.success) return [];
  const grouped = "choices" in args.data;
  const selections = "choices" in args.data ? args.data.choices : [args.data];
  const results = "choices" in receipt.data ? receipt.data.choices : [receipt.data];
  if (grouped !== ("choices" in receipt.data) || selections.length !== results.length
    || new Set(results.map(result => result.decision_ref)).size !== results.length) return [];

  const refused = results.every(result => result.state === "refused");
  if (!refused && results.some(result => result.state === "refused")) return [];
  const members = db.prepare(`SELECT m.item_id item_ref,vi.ordinal+1 ordinal,d.proposal_id proposal_ref,d.result_json FROM proposal_decisions d
    JOIN inbox_events e ON e.id=d.input_id AND e.principal_json=d.principal_json
    JOIN proposal_views v ON v.id=d.view_id AND v.session_id=d.session_id AND v.proposal_id=d.proposal_id AND v.sealed_at<=d.created_at
    JOIN proposal_decision_items m ON m.decision_id=d.id AND m.view_id=d.view_id
    JOIN proposal_view_items vi ON vi.view_id=m.view_id AND vi.item_id=m.item_id
    JOIN proposal_items i ON i.id=m.item_id AND i.kind='order'
    WHERE d.id=? AND d.session_id=? AND d.input_id=? AND d.view_id=?
      AND d.action=? AND d.outcome=? AND d.request_id=? AND d.selection_count=?
      AND d.created_at BETWEEN e.received_at AND e.processed_at
    ORDER BY vi.ordinal`);
  const lines: string[] = [];
  for (const [index, { view_ref, decision, item_refs }] of selections.entries()) {
    const result = results[index];
    if (!result || (result.state !== "refused" && (result.state !== decision_state[decision] || result.view_ref !== view_ref))) return [];
    const request_id = JSON.stringify(grouped ? ["session_tool", input_ref, view_ref, decision, item_refs.toSorted()]
      : ["session_tool", input_ref, view_ref]);
    const rows = z.array(decision_member).parse(members.all(result.decision_ref, session_ref, input_ref, view_ref,
      decision, refused ? "rejected" : "accepted", request_id, item_refs.length));
    const persisted = rows.map(row => row.item_ref);
    if (!isDeepStrictEqual(persisted.toSorted(), item_refs.toSorted())
      || !rows.every(row => isDeepStrictEqual(JSON.parse(row.result_json), result))
      || (result.state !== "refused" && (rows[0]?.proposal_ref !== result.proposal_ref || !isDeepStrictEqual(persisted, result.item_refs)))) return [];
    const text = result.state === "refused" ? `的选择未受理（${refusal_reasons[result.reason]}，${result.reason}）`
      : decision_text[decision];
    lines.push(`展示 ${view_ref} 第 ${rows.map(row => row.ordinal).join("、")} 项${text}。`);
  }
  return refused && grouped ? ["本次整组选择均未生效。", ...lines] : lines;
}

export function get_legacy_memory_order_reply(db: DatabaseSync, message_ref: string, input_ref: string, simulate?: boolean) {
  const row = legacy_order_reply.safeParse(db.prepare(`SELECT s.id session_ref,s.default_version_id version_ref,o.view_id view_ref,
      m.request_json,t.args_json,t.result_json,o.target_snapshot_json->>'$.channel' channel,t.tool_name
    FROM outbox_messages o JOIN inbox_events e ON e.scope_id=o.scope_id AND e.id=?
    JOIN conversation_scopes c ON c.id=e.scope_id AND c.kind='session'
    JOIN trading_sessions s ON s.id=c.session_id AND s.status='active'
    JOIN trading_systems sys ON sys.id=s.system_id AND sys.status<>'archived'
    JOIN agent_runs r ON r.id=e.run_id AND r.scope_id=e.scope_id
    JOIN tool_calls t ON t.id=e.processing_json->>'$.tool_call_ref' AND t.input_id=e.id AND t.host_call_id=t.id
    JOIN model_calls m ON m.id=t.model_call_id AND m.status='succeeded'
    JOIN agent_steps step ON step.id=m.step_id AND step.id=t.step_id AND step.run_id=r.id
    JOIN checkpoints cp ON cp.id=m.input_checkpoint_id AND cp.run_id=r.id AND cp.state_json->>'$.active_input_ref'=e.id
    WHERE o.id=? AND o.operation='send' AND o.health_revision IS NULL AND e.kind='user_message' AND e.semantic_status='processed'
      AND e.principal_json->>'$.kind'='user' AND e.processing_json->>'$.kind'='session'
      AND e.processing_json->>'$.result.session_ref'=s.id AND e.processing_json->>'$.message_ref'=o.id
      AND e.processing_json->>'$.outcome.kind'='reply' AND json_type(e.processing_json,'$.memory_failure') IS NULL
      AND t.tool_name IN ('create_proposal','replace_proposal_items','record_order_confirmation')
      AND t.status='succeeded' AND t.canonical_call_id IS NULL AND t.claim_generation<=r.claim_generation
      AND NOT (r.error_json->>'$.kind' IS 'access_denied' AND r.error_json->>'$.model_call_ref' IS m.id)
      AND t.result_json->>'$.message_ref'=o.id AND t.result_json->>'$.text'=o.content_json->>'$.text'
      AND ((e.source='http' AND e.principal_json->>'$.id'='api-operator' AND o.dedupe_key='http:reply:'||e.id
          AND o.target_snapshot_json=CASE WHEN t.tool_name='record_order_confirmation' THEN '{"channel":"http"}' ELSE s.route_json END)
        OR (e.source LIKE 'telegram:%' AND e.payload_json->>'$.target'=o.target_snapshot_json AND o.target_snapshot_json=s.route_json
          AND o.target_snapshot_json->>'$.topic.kind'='topic' AND o.dedupe_key='telegram:reply:'||e.id))`)
    .get(input_ref, message_ref));
  if (!row.success) return;
  const { session_ref, view_ref, version_ref, request_json, channel, tool_name, args_json, result_json } = row.data;
  const { status: context_status, memory } = get_committed_order_context(db, session_ref, input_ref, request_json);
  if (!memory && context_status !== "legacy_memory_failure") return;
  const notices = memory ? [build_memory_failure_notice(memory)] : [];
  if (tool_name === "record_order_confirmation") {
    if (view_ref !== null || context_status === "stale") return;
    const lines = list_legacy_order_decision_results(db, session_ref, input_ref, args_json, result_json);
    if (lines.length) return [...notices, ...lines].join("\n");
    return;
  }
  if (!view_ref || !db.prepare(`SELECT 1 FROM proposal_views v JOIN outbox_messages o ON o.view_id=v.id AND o.id=$message_ref
    WHERE v.id=$view_ref AND v.session_id=$session_ref AND v.sealed_at IS NOT NULL
      AND v.calculation_basis_json->>'$.input_ref'=$input_ref AND v.id=o.content_json->>'$.session_view'
      AND v.id=json_extract($result_json,'$.approve.args.view_ref') AND v.proposal_id=json_extract($result_json,'$.proposal_ref')
      AND v.revision=json_extract($result_json,'$.revision') AND json_extract($result_json,'$.state')='presented'
      AND json_extract($result_json,'$.approve')=v.display_json->'$.approve' AND o.content_json->>'$.text'=v.display_json->>'$.text'
      AND (($tool_name='create_proposal' AND v.revision=1) OR ($tool_name='replace_proposal_items' AND EXISTS (
        SELECT 1 FROM proposal_views prior WHERE prior.id=json_extract($args_json,'$.expected_view_ref')
          AND prior.proposal_id=json_extract($args_json,'$.proposal_ref') AND prior.proposal_id=v.proposal_id
          AND prior.session_id=v.session_id AND prior.revision=v.revision-1 AND prior.sealed_at<=v.sealed_at)))`)
    .get({ message_ref, view_ref, session_ref, input_ref, result_json, tool_name, args_json })) return;
  const choices = context_status === "stale" || simulate === undefined ? []
    : list_current_order_choices(db, { session_ref, version_ref, now: Date.now(), simulate }, view_ref);
  if (!choices.length) return [...notices, "原订单展示当前不可用。"].join("\n");
  return [...notices, `订单提案仍待确认。请先查阅原展示 GET /v1/sessions/${session_ref}/views/${view_ref}。`,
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

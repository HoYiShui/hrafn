import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { blocking_clarification } from "../contracts/conversation.js";
import { get_readable_record, is_session_context_result_current } from "./conversation.js";
import { list_input_watch_registrations } from "./session-search.js";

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

export const memory_clarification_question = "请单独说明要如何处理待确认事项。";

export function are_session_clarification_targets_current(db: DatabaseSync, session: string,
  targets: z.infer<typeof blocking_clarification>["targets"]) {
  return targets.every(ref => !!db.prepare(`SELECT 1 FROM proposal_items i WHERE i.session_id=?
    AND i.${ref.kind === "item" ? "id" : "proposal_id"}=?
    AND (i.status IN ('proposed','deferred') OR (i.kind='order' AND i.status='approved'
      AND EXISTS (SELECT 1 FROM jobs j WHERE j.item_id=i.id AND j.kind='submit_order' AND j.status IN ('queued','running'))
      AND NOT EXISTS (SELECT 1 FROM order_attempts a WHERE a.item_id=i.id AND a.status<>'prepared')))`)
    .get(session, ref.kind === "item" ? ref.item_ref : ref.proposal_ref));
}

export function build_input_memory_failure_reply(db: DatabaseSync, session: string, input_ref: string, notice: string, finishing_model_call_ref: string) {
  const cancellations = list_input_watch_cancellations(db, session, input_ref);
  const registrations = list_input_watch_registrations(db, session, input_ref, undefined, { finishing_model_call_ref });
  const results = [notice];
  if (registrations.length) results.push(`已保存 ${registrations.length} 项观察登记。`);
  if (cancellations.length) results.push(`已取消 ${cancellations.length} 项观察。`);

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

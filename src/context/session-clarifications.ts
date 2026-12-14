import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { blocking_clarification } from "../contracts/conversation.js";
import { note } from "../contracts/watch.js";

export const same_sender = `e.scope_id=current.scope_id AND e.seq<current.seq AND e.source=current.source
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

export function get_clarification_effect_refs(db: DatabaseSync, input_ref: string, row: unknown) {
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

export function is_session_clarification_reply_current(db: DatabaseSync, input_ref: string, session: string, message_ref: string) {
  const row = db.prepare(`SELECT semantic_status,needs_clarification,clarification_json,clarification_message_id FROM inbox_events
    WHERE id=? AND processing_json->>'$.basis'='blocking_clarification'`).get(input_ref);
  if (!row) return true;
  if (row.semantic_status !== "needs_clarification" || row.needs_clarification !== 1
    || row.clarification_message_id !== message_ref || typeof row.clarification_json !== "string") return false;
  const saved = blocking_clarification.safeParse(JSON.parse(row.clarification_json));
  return saved.success && are_session_clarification_targets_current(db, session, saved.data.targets);
}

export const legacy_memory_notice = "本条输入有记忆保存请求未成功。请使用当前可读、未被替换的上下文记录及其准确版本重试。若依据只有本条消息，请先将其记录为证据。";
const legacy_clarification = z.object({ session_ref: z.uuid(), request_json: z.string(), clarification_json: z.string(),
  revoked: z.literal([0, 1]) });

export function get_legacy_memory_clarification(db: DatabaseSync, message_ref: string, input_ref: string) {
  const row = db.prepare(`SELECT c.session_id session_ref,m.request_json,e.clarification_json,
      (r.error_json->>'$.kind' IS 'access_denied' AND r.error_json->>'$.model_call_ref' IS m.id) revoked
    FROM outbox_messages o JOIN inbox_events e ON e.id=? AND e.scope_id=o.scope_id
    JOIN conversation_scopes c ON c.id=e.scope_id AND c.kind='session'
    JOIN trading_sessions s ON s.id=c.session_id AND s.status='active'
      AND (e.source='http' OR s.route_json=o.target_snapshot_json)
    JOIN trading_systems sys ON sys.id=s.system_id AND sys.status<>'archived'
    JOIN agent_runs r ON r.id=e.run_id AND r.scope_id=e.scope_id
    JOIN tool_calls t ON t.id=e.processing_json->>'$.tool_call_ref' AND t.input_id=e.id AND t.host_call_id=t.id
    JOIN model_calls m ON m.id=t.model_call_id AND m.status='succeeded'
    JOIN agent_steps step ON step.id=m.step_id AND step.id=t.step_id AND step.run_id=r.id
    JOIN checkpoints cp ON cp.id=m.input_checkpoint_id AND cp.run_id=r.id AND cp.state_json->>'$.active_input_ref'=e.id
    WHERE o.id=? AND o.operation='send' AND o.view_id IS NULL
      AND e.processing_json->>'$.kind'='session' AND e.processing_json->>'$.basis'='blocking_clarification'
      AND e.processing_json->>'$.message_ref'=o.id AND e.clarification_message_id=o.id
      AND json_type(e.processing_json,'$.memory_failure') IS NULL
      AND t.tool_name='record_input_processing' AND t.status='succeeded' AND t.canonical_call_id IS NULL
      AND t.claim_generation<=r.claim_generation
      AND t.args_json=e.clarification_json AND t.result_json->>'$.kind'='blocking_clarification'
      AND t.result_json->>'$.clarification_ref'=e.id AND t.result_json->>'$.question_message_ref'=o.id
      AND t.result_json->>'$.targets'=e.clarification_json->>'$.targets'
      AND e.kind='user_message' AND e.semantic_status='needs_clarification' AND e.needs_clarification=1
      AND e.processing_json->>'$.outcome.kind'='reply' AND e.processing_json->>'$.result.session_ref'=c.session_id
      AND e.principal_json->>'$.kind'='user'
      AND ((e.source='http' AND e.principal_json->>'$.id'='api-operator'
          AND o.dedupe_key='http:reply:'||e.id AND o.target_snapshot_json='{"channel":"http"}')
        OR (e.source LIKE 'telegram:%' AND o.dedupe_key='telegram:reply:'||e.id
          AND e.payload_json->>'$.target'=o.target_snapshot_json))
      AND (o.content_json->>'$.text'=e.clarification_json->>'$.question.content'
        OR o.content_json->>'$.text'=?||char(10)||char(10)||(e.clarification_json->>'$.question.content'))`)
    .get(input_ref, message_ref, legacy_memory_notice);
  if (!row) return;
  const saved = legacy_clarification.safeParse(row);
  if (!saved.success || saved.data.revoked === 1) return;
  const args = blocking_clarification.safeParse(JSON.parse(saved.data.clarification_json));
  if (!args.success) return;
  return { session_ref: saved.data.session_ref, request_json: saved.data.request_json, targets: args.data.targets };
}

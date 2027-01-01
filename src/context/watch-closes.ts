import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { telegram_message_id, telegram_target } from "../adapters/telegram/protocol.js";
import { source_version } from "../contracts/facts.js";
import { instant, market_watch_reply, market_watch_source } from "../contracts/watch.js";
import { read_proposal_view } from "../trading/proposal-views.js";
import { get_candle_reclaim_check } from "../watch/candle-reclaim.js";
import { is_watch_chart_result_current } from "../watch/chart-evidence.js";
import { format_close_time_utc, get_closed_candle_check, market_observation } from "../watch/close-display.js";
import { telegram_topic_owner } from "./watch-charts.js";
import { get_model_feedback } from "../agent/turn.js";

const delivered_brief = z.object({ input_ref: z.uuid(), target_json: z.string(), remote_id: telegram_message_id,
  payload_json: z.string(), terminal_model_call_ref: z.uuid() });
const watch_request = z.object({ request_json: z.string(), run_ref: z.uuid(), scope_ref: z.uuid(), boundary_sequence: z.int(), boundary_at: z.int(),
  claim_generation: z.int().positive(), schema_version: z.union([z.literal(1), z.literal(2)]), step_id: z.string() });
const legacy_watch_batch = z.object({ model_call_ref: z.uuid(), request_json: z.string(), response_json: z.string(),
  boundary_at: z.int(), boundary_sequence: z.int() });
const watch_request_checkpoint = z.strictObject({ version: z.literal(1), kind: z.literal("watch_request"),
  model_call_ref: z.uuid(), replayed_model_call_refs: z.array(z.uuid()).max(1099), request_digest: z.string() });
const observation = market_observation.extend({ slot_ms: instant });
const candle_entry = z.object({ query: z.object({ kind: z.literal("candle_close") }), disposition: z.string().optional(),
  trigger: z.object({ kind: z.string() }).optional() });
const watch_basis = z.array(source_version).max(16);
const saved_receipt = z.object({ tool_call_ref: z.uuid(),
  tool_name: z.enum(["build_session_context", "get_proposal_view", "draw_chart", "record_input_processing"]),
  args_json: z.string(), status: z.enum(["succeeded", "failed"]), content: z.string(), finished_at: z.int() });
const saved_tools = z.array(z.strictObject({ ...saved_receipt.pick({ tool_call_ref: true, tool_name: true, args_json: true }).shape,
  tool_use_id: z.string(), host_call_id: z.uuid() })).min(1).max(32);
const completed_tools = z.array(z.strictObject({ tool_call_ref: z.uuid(), tool_use_id: z.string(), status: saved_receipt.shape.status })).max(32);
const receipt_batch = z.object({ model_call_ref: z.uuid(), response_json: z.string(), boundary_sequence: z.int(), boundary_at: z.int(),
  completed_sequence: z.int(), step_tools_json: z.string(), saved_tools_json: z.string(), completed_tools_json: z.string(), receipts_json: z.string() });
export type WatchReadReceipt = Omit<z.infer<typeof saved_receipt>, "tool_call_ref"> & {
  model_call_ref: string; tool_use_id: string; response_json: string; completed_sequence: number; boundary_sequence: number;
};
const proposal_read = z.looseObject({ view_ref: z.uuid(), current: z.boolean(),
  items: z.array(z.looseObject({ status: z.string(), execution: z.unknown().optional() })) });
export type LegacyWatchBatch = z.infer<typeof legacy_watch_batch>;
type DeliveredBrief = z.infer<typeof delivered_brief>;
type IsWatchRequestReadable = (input_ref: string, model_call_ref: string) => boolean;
type MemoizeWatchRead = <Args extends [string, ...unknown[]], Value>(read: (...args: Args) => Value) => (...args: Args) => Value | undefined;
type Source = z.infer<typeof source_version>;
type Close = { instrument: string; interval: string; close_time_utc: string; close: string };
type Recall = { closes: Close[]; partial: boolean };

function prepare_delivered_watch_brief(db: DatabaseSync) {
  // Core authorizes the active input. Require the same Topic owner that authorized the original send.
  // Pin the newest delivery before checking provenance so an older brief cannot stand in for an unreadable one.
  return db.prepare(`WITH latest AS (
    SELECT e.id,e.run_id,e.scope_id,e.payload_json,e.processing_json,m.id message_ref,m.target_snapshot_json target_json,
      m.result_remote_message_id remote_id
    FROM inbox_events a JOIN conversation_scopes s ON s.id=a.scope_id AND s.kind='session' AND s.session_id=?
    JOIN trading_sessions ts ON ts.id=s.session_id AND ts.status='active'
    JOIN trading_systems sys ON sys.id=ts.system_id AND sys.status<>'archived'
    JOIN agent_steps ab ON ab.run_id=a.run_id AND ab.kind='input_boundary' AND ab.status='succeeded'
    JOIN checkpoints ac ON ac.id=a.incorporated_checkpoint_id AND ac.step_id=ab.id AND ac.run_id=a.run_id
      AND ac.state_json->>'kind'='run_input' AND EXISTS (
        SELECT 1 FROM json_each(ac.state_json,'$.visible_input_refs') WHERE value=a.id)
    JOIN inbox_events owner ON owner.scope_id=s.id AND ${telegram_topic_owner}
      AND owner.source=a.source AND owner.principal_json=a.principal_json AND owner.payload_json->'$.target'=ts.route_json
    JOIN inbox_events e ON e.scope_id=a.scope_id AND e.seq<a.seq AND e.kind='watch' AND e.source='${market_watch_source}'
      AND e.principal_json IS NULL AND e.semantic_status='processed'
      AND e.payload_json->>'kind'='market_observation' AND e.payload_json->'$.target'=ts.route_json
    JOIN outbox_messages m ON m.scope_id=e.scope_id AND m.dedupe_key='${market_watch_reply}'||e.id
      AND m.operation='send' AND m.view_id IS NULL AND m.health_revision IS NULL AND m.target_snapshot_json=ts.route_json
      AND m.status='sent' AND m.delivery_result_json->>'kind'='sent' AND m.finished_at<=a.received_at
      AND m.delivery_result_json->>'remote_id'=m.result_remote_message_id
    WHERE a.id=? AND a.kind='user_message' AND a.source GLOB 'telegram:*' AND a.principal_json->>'kind'='user'
      AND a.payload_json->'$.target'=ts.route_json
    ORDER BY m.finished_at DESC,m.rowid DESC LIMIT 1
  ) SELECT e.id input_ref,e.payload_json,e.target_json,e.remote_id,m.id terminal_model_call_ref
    FROM latest e JOIN agent_runs r ON r.id=e.run_id AND r.scope_id=e.scope_id
    JOIN tool_calls t ON t.id=e.processing_json->>'tool_call_ref' AND t.input_id=e.id
      AND t.tool_name='record_input_processing' AND t.status='succeeded' AND t.canonical_call_id IS NULL
      AND t.claim_generation<=r.claim_generation AND t.result_json->>'kind'='done' AND t.result_json->>'input_ref'=e.id
      AND EXISTS (SELECT 1 FROM json_each(t.result_json,'$.message_refs') WHERE value=e.message_ref)
    JOIN model_calls m ON m.id=t.model_call_id AND m.step_id=t.step_id AND m.status='succeeded' AND m.provider='anthropic'
    JOIN agent_steps ms ON ms.id=m.step_id AND ms.run_id=r.id AND ms.kind='model'
    JOIN checkpoints c ON c.id=m.input_checkpoint_id AND c.run_id=r.id AND c.state_json->>'kind'='run_input'
      AND c.state_json->>'active_input_ref'=e.id AND json_array_length(c.state_json,'$.visible_input_refs')=1
      AND c.state_json->>'$.visible_input_refs[0]'=e.id
    JOIN agent_steps b ON b.id=c.step_id AND b.run_id=r.id AND b.kind='input_boundary' AND b.status='succeeded'
    WHERE e.processing_json->>'kind'='session' AND e.processing_json->>'$.result.session_ref'=?
      AND e.processing_json->>'$.outcome.kind'='reply' AND e.processing_json->>'message_ref'=e.message_ref
      AND NOT EXISTS (SELECT 1 FROM tool_calls dep WHERE dep.input_id=e.id AND dep.status='succeeded'
        AND dep.tool_name NOT IN ('build_session_context','get_proposal_view','record_input_processing'))`);
}

function get_sealed_proposal_content(value: unknown) {
  const parsed = proposal_read.safeParse(value);
  if (!parsed.success) return;
  const { current: _current, items, ...display } = parsed.data;
  return { ...display, items: items.map(({ status: _status, execution: _execution, ...item }) => item) };
}

export function is_watch_proposal_read_current(db: DatabaseSync, session: string, args_json: string, content: string) {
  const { view_ref } = z.strictObject({ view_ref: z.uuid() }).parse(JSON.parse(args_json));
  const { context_json } = z.strictObject({ context_json: z.string() }).parse(JSON.parse(content));
  const saved = get_sealed_proposal_content(JSON.parse(context_json));
  const current = read_proposal_view(db, session, view_ref);
  // The recorded read pins mutable item status and execution details to the original turn.
  return !!saved && !!current && isDeepStrictEqual(saved, get_sealed_proposal_content(current));
}

// Checkpoints are indexed by Run and sequence, not by step. Keep every candidate
// until the individual request checks uniqueness and its own sequence bounds.
function get_watch_replay_rows(db: DatabaseSync, run: string, input: string) {
  const checkpoints = db.prepare(`SELECT step_id,sequence,schema_version,state_json->>'$.kind' kind,
      state_json->>'$.model_call_ref' model_call_ref,state_json->>'$.version' version,state_json->>'$.last' last,
      CASE state_json->>'$.kind' WHEN 'watch_request' THEN state_json WHEN 'model_result' THEN state_json->'$.tools'
        WHEN 'tool_result' THEN state_json->'$.completed_tool_result' END content
    FROM checkpoints WHERE run_id=? AND state_json->>'$.kind' IN ('watch_request','model_result','tool_result')`).all(run);
  // Include mismatched steps too. Every finished receipt for the model and input must be accounted for.
  const tools = db.prepare(`SELECT id,model_call_id FROM tool_calls WHERE input_id=? AND status IN ('succeeded','failed')`).all(input);
  return { checkpoints: Map.groupBy(checkpoints, row => row.step_id), tools: Map.groupBy(tools, row => row.model_call_id) };
}

type WatchReplayRows = ReturnType<typeof get_watch_replay_rows>;

function list_watch_receipts(db: DatabaseSync, input: string, model_call_ref: string, request: z.infer<typeof watch_request>,
  sources: string[], replay_rows: WatchReplayRows, saved = new Map<string, WatchReadReceipt[]>()) {
  const missing = sources.filter(ref => !saved.has(ref));
  // The source list bounds the batches whose original checkpoints and receipts must agree.
  const rows = !missing.length ? [] : db.prepare(`SELECT m.id model_call_ref,m.response_json,s.id step_id,c.sequence boundary_sequence,
      min(c.created_at,m.created_at) boundary_at,s.tool_call_refs_json step_tools_json,
      (SELECT json_group_array(json_object(
        'tool_call_ref',CASE WHEN dep.step_id=s.id AND dep.host_call_id=dep.id AND dep.claim_generation<=:generation
          AND (dep.canonical_call_id IS NULL OR original.id IS NOT NULL) THEN dep.id END,
        'tool_name',dep.tool_name,'args_json',dep.args_json,'status',dep.status,'finished_at',dep.finished_at,
        'content',CASE dep.status WHEN 'succeeded' THEN coalesce(original.result_json,dep.result_json) WHEN 'failed' THEN dep.error_json END))
        FROM json_each(source.value,'$.tools') tool CROSS JOIN tool_calls dep ON dep.id=tool.value
        LEFT JOIN tool_calls original ON original.id=dep.canonical_call_id
          AND dep.tool_name='draw_chart' AND dep.status='succeeded' AND original.tool_name=dep.tool_name
          AND original.input_id=dep.input_id AND original.args_json=dep.args_json AND original.args_digest=dep.args_digest
          AND original.status='succeeded' AND original.host_call_id=original.id AND original.canonical_call_id IS NULL
          AND original.claim_generation<=dep.claim_generation AND original.finished_at<=dep.created_at
        WHERE dep.model_call_id=m.id AND dep.input_id=:input
          AND dep.status IN ('succeeded','failed')) receipts_json
    FROM json_each(:sources) source JOIN model_calls m ON m.id=source.value->>'$.ref'
    JOIN agent_steps s ON s.id=m.step_id AND s.run_id=:run AND s.kind='model' AND s.status='succeeded'
    JOIN checkpoints c ON c.id=m.input_checkpoint_id AND c.run_id=s.run_id AND c.state_json->>'$.kind'='run_input'
      AND c.state_json->>'$.active_input_ref'=:input AND c.schema_version=1 AND c.state_json->>'$.version'=1
    WHERE m.id<>:model AND m.provider='anthropic' AND m.status='succeeded'
    ORDER BY c.sequence`).all({ run: request.run_ref, generation: request.claim_generation, input, model: model_call_ref,
      sources: JSON.stringify(missing.map(ref => ({ ref, tools: replay_rows.tools.get(ref)?.map(tool => tool.id) ?? [] }))) });
  if (rows.length > (request.schema_version === 2 ? 1099 : 11)) return;
  for (const row of rows) {
    const checkpoints = replay_rows.checkpoints.get(row.step_id) ?? [];
    const replies = checkpoints.filter(p => p.kind === "model_result");
    const completions = checkpoints.filter(p => p.kind === "tool_result");
    const [reply] = replies;
    const [done] = completions;
    if (replies.length !== 1 || completions.length !== 1 || !reply || !done
      || ![reply, done].every(p => p.schema_version === 1 && p.version === 1 && p.model_call_ref === row.model_call_ref && p.last === p.kind)) return;
    const batch = receipt_batch.parse({ ...row, saved_tools_json: reply.content, completed_tools_json: done.content,
      completed_sequence: done.sequence });
    const sequence = z.int().parse(reply.sequence);
    if (batch.boundary_sequence >= sequence || sequence >= batch.completed_sequence || batch.completed_sequence >= request.boundary_sequence) return;
    const { model_call_ref, response_json, completed_sequence } = batch;
    const reads: WatchReadReceipt[] = [];
    const tools = saved_tools.parse(JSON.parse(batch.saved_tools_json));
    if (!isDeepStrictEqual(tools, JSON.parse(batch.step_tools_json))) return;
    const completed = completed_tools.parse(JSON.parse(batch.completed_tools_json));
    const receipts = z.array(saved_receipt).max(32).parse(JSON.parse(batch.receipts_json));
    const by_ref = new Map(receipts.map(({ tool_call_ref, ...receipt }) => [tool_call_ref, receipt]));
    if (tools.length !== completed.length || tools.length !== receipts.length) return;
    for (const [index, { tool_call_ref, host_call_id, tool_use_id, tool_name, args_json }] of tools.entries()) {
      const receipt = by_ref.get(tool_call_ref);
      const result = completed[index];
      if (!receipt || !result || host_call_id !== tool_call_ref || receipt.tool_name !== tool_name || receipt.args_json !== args_json
        || result.tool_call_ref !== tool_call_ref || result.tool_use_id !== tool_use_id || result.status !== receipt.status
        || receipt.finished_at < batch.boundary_at || receipt.finished_at > request.boundary_at) return;
      by_ref.delete(tool_call_ref);
      reads.push({ ...receipt, tool_use_id, model_call_ref, response_json, completed_sequence, boundary_sequence: batch.boundary_sequence });
    }
    saved.set(model_call_ref, reads);
  }
  // A receipt may be shared, but every request has its own time and sequence bounds.
  const reads: WatchReadReceipt[] = [];
  let previous_completion = 0;
  for (const source of sources) {
    const batch = saved.get(source);
    const first = batch?.[0];
    if (!batch || !first || source === model_call_ref || previous_completion >= first.boundary_sequence
      || first.completed_sequence >= request.boundary_sequence || batch.some(read => read.finished_at > request.boundary_at)) return;
    previous_completion = first.completed_sequence;
    reads.push(...batch);
  }
  return reads;
}

function list_legacy_watch_batches(db: DatabaseSync, input: string, request: z.infer<typeof watch_request>) {
  // Start at the saved model responses so even a batch with every tool row missing must be accounted for.
  return z.array(legacy_watch_batch).max(11).parse(db.prepare(`SELECT m.id model_call_ref,m.request_json,m.response_json,
    min(c.created_at,m.created_at) boundary_at,c.sequence boundary_sequence
    FROM agent_steps s JOIN model_calls m ON m.step_id=s.id AND m.provider='anthropic' AND m.status='succeeded'
    JOIN checkpoints c ON c.id=m.input_checkpoint_id AND c.run_id=s.run_id AND c.state_json->>'$.kind'='run_input'
      AND c.state_json->>'$.active_input_ref'=:input AND c.sequence<:boundary
    WHERE s.run_id=:run AND s.kind='model' AND s.status='succeeded' ORDER BY c.sequence`)
    .all({ input, boundary: request.boundary_sequence, run: request.run_ref }));
}

export type WatchReplay = {
  rows?: WatchReplayRows;
  receipts: Map<string, WatchReadReceipt[]>;
  authorized: Set<string>;
  pairs?: Map<WatchReadReceipt, unknown[]>;
};

export type MatchFeedback = (messages: unknown[], after: number, before: number) => number | undefined;

export function get_watch_request_contexts(db: DatabaseSync, session: string, input_ref: string, model_call_ref: string,
  replay: WatchReplay,
  get_contexts: (request_json: string, reads: WatchReadReceipt[], feedback?: MatchFeedback) => unknown[] | undefined,
  select_legacy_reads: (request_json: string, reads: WatchReadReceipt[], batches: LegacyWatchBatch[],
    boundary_at: number, boundary_sequence: number) => { reads: WatchReadReceipt[]; earlier_reads: Map<string, WatchReadReceipt[]> } | undefined) {
  const find_request = db.prepare(`SELECT m.request_json,m.schema_version,r.id run_ref,r.scope_id scope_ref,r.claim_generation,c.sequence boundary_sequence,
    min(c.created_at,m.created_at) boundary_at,s.id step_id
    FROM model_calls m JOIN agent_steps s ON s.id=m.step_id AND s.kind='model' JOIN agent_runs r ON r.id=s.run_id
    JOIN checkpoints c ON c.id=m.input_checkpoint_id AND c.run_id=r.id AND c.state_json->>'kind'='run_input'
      AND c.state_json->>'$.active_input_ref'=?1
    JOIN inbox_events e ON e.id=?1 AND e.run_id=r.id AND e.scope_id=r.scope_id
    JOIN conversation_scopes scope ON scope.id=e.scope_id AND scope.kind='session' AND scope.session_id=?2
    WHERE m.id=?3 AND m.provider='anthropic'
      AND NOT (r.error_json->>'$.kind' IS 'access_denied' AND r.error_json->>'$.model_call_ref' IS m.id)`);
  const pending = new Set([model_call_ref]);
  const contexts: unknown[] = [];
  let earlier_legacy_reads: Map<string, WatchReadReceipt[]> | undefined;
  const checked = new Set<WatchReadReceipt>();
  for (const ref of pending) {
    if (replay.authorized.has(ref)) continue;
    const request = watch_request.parse(find_request.get(input_ref, session, ref));
    const rows = replay.rows ??= get_watch_replay_rows(db, request.run_ref, input_ref);
    const proofs = rows.checkpoints.get(request.step_id)?.filter(p => p.kind === "watch_request"
      && z.int().parse(p.sequence) > request.boundary_sequence) ?? [];
    let reads: WatchReadReceipt[];
    if (request.schema_version === 2) {
      if (proofs.length !== 1) return;
      const proof = watch_request_checkpoint.parse(JSON.parse(z.string().parse(proofs[0]?.content)));
      if (proof.model_call_ref !== ref || proof.request_digest !== createHash("sha256").update(request.request_json).digest("hex")) return;
      const receipts = list_watch_receipts(db, input_ref, ref, request, proof.replayed_model_call_refs, rows, replay.receipts);
      if (!receipts) return;
      reads = receipts;
    } else {
      if (proofs.length) return;
      const saved = earlier_legacy_reads?.get(ref);
      if (saved) reads = saved;
      else {
        const batches = list_legacy_watch_batches(db, input_ref, request);
        const receipts = list_watch_receipts(db, input_ref, ref, request, batches.map(batch => batch.model_call_ref), rows);
        if (!receipts) return;
        const selection = select_legacy_reads(request.request_json, receipts, batches, request.boundary_at, request.boundary_sequence);
        if (!selection) return;
        reads = selection.reads;
        earlier_legacy_reads = selection.earlier_reads;
      }
    }
    const match_feedback: MatchFeedback = (messages, after, before) => {
      const rows = db.prepare(`SELECT f.sequence,f.step_id,m.id
        FROM checkpoints f JOIN agent_steps s ON s.id=f.step_id AND s.run_id=f.run_id AND s.kind='model'
          AND s.status='succeeded' AND s.tool_call_refs_json='[]'
        JOIN model_calls m ON m.id=f.state_json->>'$.model_call_ref' AND m.step_id=s.id AND m.status='succeeded'
        JOIN checkpoints c ON c.id=m.input_checkpoint_id AND c.run_id=f.run_id AND c.state_json->>'$.kind'='run_input'
          AND c.state_json->>'$.active_input_ref'=:input AND c.sequence>:after AND c.sequence<f.sequence
        WHERE f.run_id=:run AND f.sequence<:before AND f.state_json->>'$.kind'='model_feedback'
          AND f.state_json->>'$.input_ref'=:input ORDER BY f.sequence`)
        .all({ run: request.run_ref, input: input_ref, after, before: Math.min(before, request.boundary_sequence) });
      for (const row of rows) {
        if (!isDeepStrictEqual(messages, get_model_feedback(db, String(row.step_id)))) continue;
        pending.add(String(row.id));
        return Number(row.sequence);
      }
    };
    const snapshots = get_contexts(request.request_json, reads, request.schema_version === 2 ? match_feedback : undefined);
    if (!snapshots) return;
    for (const read of reads) {
      if (read.status !== "succeeded" || checked.has(read)) continue;
      checked.add(read);
      if (read.tool_name === "get_proposal_view" && !is_watch_proposal_read_current(db, session, read.args_json, read.content)) return;
      if (read.tool_name === "draw_chart" && !is_watch_chart_result_current(db,
        { input_ref, scope_ref: request.scope_ref, session_ref: session }, JSON.parse(read.args_json), JSON.parse(read.content))) return;
    }
    contexts.push(...snapshots);
    for (const { model_call_ref: source } of reads) pending.add(source);
  }
  return { contexts, pending };
}

function list_delivered_watch_checks(db: DatabaseSync, session: string, brief: DeliveredBrief,
  is_request_readable: IsWatchRequestReadable) {
  const { payload_json, target_json, input_ref, terminal_model_call_ref } = brief;
  const target = telegram_target.safeParse(JSON.parse(target_json));
  const event = observation.safeParse(JSON.parse(payload_json));
  if (!target.success || target.data.topic.kind !== "topic" || !event.success) return;
  if (!is_request_readable(input_ref, terminal_model_call_ref)) return;

  // The Episode must still match its authorized scope and version. Watch scheduling is independent of delivery history.
  const receipt = db.prepare(`SELECT coalesce(w.intent_json->'$.basis','[]') basis_json
    FROM context_records r JOIN watches w ON w.id=r.scope_json->>'watch_ref' AND w.session_id=r.session_id
      AND w.pinned_version_id=r.scope_json->>'system_version_ref' AND w.kind='observation'
      AND w.intent_json->'$.scope'=w.scope_json AND w.intent_json->>'system_version_ref'=w.pinned_version_id
      AND w.intent_json->'$.trigger'=?1->'$.trigger'
      AND CASE WHEN w.intent_json->>'$.trigger.kind'='candle_reclaim' THEN
        w.intent_json->>'$.trigger.instrument'=?1->>'$.query.instrument'
        AND w.intent_json->>'$.trigger.interval'=?1->>'$.query.interval'
        ELSE json_remove(?1->'$.query','$.as_of_ms')=w.intent_json->'$.trigger' END
    WHERE r.id=?1->>'record_ref' AND r.session_id=?2 AND r.kind='receipt' AND r.source='${market_watch_source}' AND r.account_id IS NULL
      AND r.scope_json->>'watch_ref'=?1->>'watch_ref' AND r.scope_json->>'system_version_ref'=?1->>'system_version_ref'
      AND r.source_revision=?3 AND r.content_json->>'slot_ms'=?4 AND r.observed_at=?5
      AND json_remove(r.content_json,'$.slot_ms','$.checked_at_ms')=json_remove(?1,'$.record_ref')
      AND NOT EXISTS (SELECT 1 FROM context_records newer WHERE newer.supersedes_id=r.id)
      AND ((w.episode_id IS NULL AND w.scope_json->>'kind'='session' AND w.scope_json->>'session_ref'=r.session_id)
        OR (w.scope_json->>'kind'='episodes' AND json_array_length(w.scope_json,'$.episode_refs')=1
          AND w.scope_json->>'$.episode_refs[0]'=w.episode_id AND EXISTS (
            SELECT 1 FROM trading_episodes e WHERE e.id=w.episode_id AND e.session_id=r.session_id AND e.system_id=w.system_id
              AND e.pinned_version_id=w.pinned_version_id AND e.status='ongoing')))`);
  const checks: ({ close: Close; basis: Source[] } | null)[] = [];
  const at = event.data.slot_ms;
  for (const raw of event.data.checks) {
    const entry = candle_entry.safeParse(raw);
    if (!entry.success) continue;
    const check = get_closed_candle_check(raw);
    const reclaim_valid = entry.data.trigger?.kind !== "candle_reclaim" || !!get_candle_reclaim_check(raw);
    const basis_json = check && reclaim_valid && entry.data.disposition === "triggered" && check.query.as_of_ms === at
      ? receipt.get(JSON.stringify(raw), session, String(at), at, check.sample.observed_at_ms)?.basis_json : undefined;
    const basis = typeof basis_json === "string" && watch_basis.safeParse(JSON.parse(basis_json));
    if (!check || !basis || !basis.success) {
      checks.push(null);
      continue;
    }
    const { instrument, interval, candles: [bar] } = check.sample;
    checks.push({ basis: basis.data, close: { instrument, interval, close_time_utc: format_close_time_utc(bar.close_time_ms), close: bar.close } });
  }
  return checks;
}

export function get_verified_watch_read<Value>(read: () => Value) {
  try {
    return read();
  } catch (error) {
    if (!(error instanceof SyntaxError || error instanceof z.ZodError)) throw error;
    // A malformed historical request or receipt cannot substantiate a close.
  }
}

export function create_delivered_watch_close_reader(db: DatabaseSync, session: string, memoize_read: MemoizeWatchRead,
  is_request_readable: IsWatchRequestReadable, is_basis_readable: (active: string, source: Source) => boolean) {
  let find_brief: ReturnType<typeof prepare_delivered_watch_brief> | undefined;
  // The delivery lookup depends only on the input, even when its validation needs another traversal.
  const briefs = new Map<string, DeliveredBrief | undefined>();
  const get_checks = memoize_read((_input_ref: string, brief: DeliveredBrief) =>
    get_verified_watch_read(() => list_delivered_watch_checks(db, session, brief, is_request_readable)));
  return memoize_read(function get_delivered_watch_closes(active: string) {
    if (!briefs.has(active)) {
      find_brief ??= prepare_delivered_watch_brief(db);
      const brief = delivered_brief.safeParse(find_brief.get(session, active, session));
      briefs.set(active, brief.success ? brief.data : undefined);
    }
    const brief = briefs.get(active);
    if (!brief) return;
    const checks = get_checks(brief.input_ref, brief);
    if (checks) return get_verified_watch_read(() => get_readable_watch_closes(checks, source => is_basis_readable(active, source)));
  });
}

function get_readable_watch_closes(checks: NonNullable<ReturnType<typeof list_delivered_watch_checks>>,
  is_basis_readable: (source: Source) => boolean): Recall | undefined {
  const by_market = new Map<string, Close | null>();
  let partial = false;
  for (const check of checks) {
    if (!check || !check.basis.every(is_basis_readable)) {
      partial = true;
      continue;
    }
    const { close } = check;
    const key = `${close.instrument}:${close.interval}`;
    const previous = by_market.get(key);
    if (previous !== undefined && previous?.close !== close.close) {
      by_market.set(key, null);
      partial = true;
    } else {
      by_market.set(key, close);
    }
  }
  const closes = [...by_market.keys()].sort().flatMap(key => by_market.get(key) ?? []);
  return closes.length ? { closes, partial } : undefined;
}

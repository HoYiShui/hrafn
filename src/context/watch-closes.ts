import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { telegram_message_id, telegram_target } from "../adapters/telegram/protocol.js";
import { source_version } from "../contracts/facts.js";
import { instant, market_watch_reply, market_watch_source } from "../contracts/watch.js";
import { read_proposal_view } from "../trading/proposal-views.js";
import { format_close_time_utc, get_closed_candle_check, market_observation } from "../watch/close-display.js";

const delivered_brief = z.object({ input_ref: z.uuid(), target_json: z.string(), remote_id: telegram_message_id,
  payload_json: z.string(), request_json: z.string(), run_ref: z.uuid(), boundary_sequence: z.int(), terminal_order: z.int(),
  terminal_model_call_ref: z.uuid(), claim_generation: z.int().positive() });
const observation = market_observation.extend({ slot_ms: instant });
const candle_entry = z.object({ query: z.object({ kind: z.literal("candle_close") }), disposition: z.string().optional() });
const watch_basis = z.array(source_version).max(16);
const read_receipt = z.object({ tool_name: z.enum(["build_session_context", "get_proposal_view", "record_input_processing"]),
  model_call_ref: z.uuid(), tool_use_id: z.string(), args_json: z.string(), status: z.enum(["succeeded", "failed"]),
  content: z.string() });
const proposal_read = z.looseObject({ view_ref: z.uuid(), current: z.boolean(),
  items: z.array(z.looseObject({ status: z.string(), execution: z.unknown().optional() })) });
export type WatchReadReceipt = z.infer<typeof read_receipt>;
type IsWatchRequestReadable = (input_ref: string, request_json: string, reads: WatchReadReceipt[]) => boolean;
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
    JOIN inbox_events owner ON owner.scope_id=s.id AND owner.seq=1 AND owner.kind='user_message'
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
  ) SELECT e.id input_ref,e.payload_json,e.target_json,e.remote_id,m.request_json,r.id run_ref,
      r.claim_generation,c.sequence boundary_sequence,t.rowid terminal_order,m.id terminal_model_call_ref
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

function list_readable_watch_receipts(db: DatabaseSync, session: string, brief: z.infer<typeof delivered_brief>) {
  // Only earlier tool batches can contribute results to the terminal model request.
  // Core does not replay a synthetic completion generated from a text-only reply.
  const rows = db.prepare(`SELECT dep.tool_name,dep.args_json,dep.status,m.id model_call_ref,
      CASE dep.status WHEN 'succeeded' THEN dep.result_json WHEN 'failed' THEN dep.error_json END content,
      ref.value->>'tool_use_id' tool_use_id
    FROM tool_calls dep
    LEFT JOIN agent_steps s ON s.id=dep.step_id AND s.run_id=:run AND s.kind='model' AND s.status='succeeded'
    LEFT JOIN model_calls m ON m.id=dep.model_call_id AND m.step_id=s.id AND m.status='succeeded' AND m.provider='anthropic'
    LEFT JOIN checkpoints c ON c.id=m.input_checkpoint_id AND c.run_id=s.run_id AND c.sequence<:boundary
      AND c.state_json->>'kind'='run_input' AND c.state_json->>'active_input_ref'=dep.input_id
    LEFT JOIN json_each(s.tool_call_refs_json) ref ON c.id IS NOT NULL AND ref.value->>'tool_call_ref'=dep.id
      AND ref.value->>'tool_name'=dep.tool_name AND ref.value->>'args_json'=dep.args_json
      AND dep.host_call_id=dep.id AND dep.canonical_call_id IS NULL AND dep.claim_generation<=:generation AND dep.rowid<:terminal
    WHERE dep.input_id=:input AND dep.model_call_id<>:terminal_model AND dep.status IN ('succeeded','failed')
      AND (dep.tool_name IN ('build_session_context','get_proposal_view') OR (dep.tool_name='record_input_processing'
        AND dep.status='failed' AND m.response_json->>'$.stop_reason' IS NOT 'end_turn'
        AND m.response_json->>'$.stop_reason' IS NOT 'stop_sequence'))
    ORDER BY c.sequence,ref.key`).all({ run: brief.run_ref, boundary: brief.boundary_sequence, generation: brief.claim_generation,
      input: brief.input_ref, terminal: brief.terminal_order, terminal_model: brief.terminal_model_call_ref });
  const reads = z.array(read_receipt).parse(rows);
  for (const read of reads) {
    if (read.status !== "succeeded" || read.tool_name !== "get_proposal_view") continue;
    const { view_ref } = z.strictObject({ view_ref: z.uuid() }).parse(JSON.parse(read.args_json));
    const { context_json } = z.strictObject({ context_json: z.string() }).parse(JSON.parse(read.content));
    const saved = get_sealed_proposal_content(JSON.parse(context_json));
    const current = read_proposal_view(db, session, view_ref);
    // The recorded read pins mutable item status and execution details to the original turn.
    if (!saved || !current || !isDeepStrictEqual(saved, get_sealed_proposal_content(current))) return;
  }
  return reads;
}

function list_delivered_watch_checks(db: DatabaseSync, session: string, brief: z.infer<typeof delivered_brief>,
  is_request_readable: IsWatchRequestReadable) {
  const { payload_json, target_json, input_ref, request_json } = brief;
  const target = telegram_target.safeParse(JSON.parse(target_json));
  const event = observation.safeParse(JSON.parse(payload_json));
  if (!target.success || target.data.topic.kind !== "topic" || !event.success) return;
  const reads = list_readable_watch_receipts(db, session, brief);
  if (!reads || !is_request_readable(input_ref, request_json, reads)) return;

  // The Episode must still match its authorized scope and version. Watch scheduling is independent of delivery history.
  const receipt = db.prepare(`SELECT coalesce(w.intent_json->'$.basis','[]') basis_json
    FROM context_records r JOIN watches w ON w.id=r.scope_json->>'watch_ref' AND w.session_id=r.session_id
      AND w.pinned_version_id=r.scope_json->>'system_version_ref' AND w.kind='observation'
      AND w.intent_json->'$.scope'=w.scope_json AND w.intent_json->>'system_version_ref'=w.pinned_version_id
      AND w.intent_json->'$.trigger'=?1->'$.trigger' AND json_remove(?1->'$.query','$.as_of_ms')=w.intent_json->'$.trigger'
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
    const basis_json = check && entry.data.disposition === "triggered" && check.query.as_of_ms === at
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

export function create_delivered_watch_close_reader(db: DatabaseSync, session: string,
  is_request_readable: IsWatchRequestReadable, is_basis_readable: (active: string, source: Source) => boolean) {
  let find_brief: ReturnType<typeof prepare_delivered_watch_brief> | undefined;
  const checks_by_brief = new Map<string, ReturnType<typeof list_delivered_watch_checks>>();
  const recall_by_input = new Map<string, Recall | undefined>();
  return function get_delivered_watch_closes(active: string) {
    if (recall_by_input.has(active)) return recall_by_input.get(active);
    // A dependency encountered again while validating this input cannot establish recall.
    recall_by_input.set(active, undefined);
    let recall: Recall | undefined;
    try {
      find_brief ??= prepare_delivered_watch_brief(db);
      const brief = delivered_brief.safeParse(find_brief.get(session, active, session));
      if (brief.success) {
        const { input_ref } = brief.data;
        if (!checks_by_brief.has(input_ref)) {
          checks_by_brief.set(input_ref, undefined);
          checks_by_brief.set(input_ref, list_delivered_watch_checks(db, session, brief.data, is_request_readable));
        }
        const checks = checks_by_brief.get(input_ref);
        if (checks) recall = get_readable_watch_closes(checks, source => is_basis_readable(active, source));
      }
    } catch (error) {
      if (!(error instanceof SyntaxError || error instanceof z.ZodError)) throw error;
      // A malformed historical request or receipt cannot substantiate a close.
    }
    recall_by_input.set(active, recall);
    return recall;
  };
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

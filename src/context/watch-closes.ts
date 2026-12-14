import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { telegram_message_id, telegram_target } from "../adapters/telegram/protocol.js";
import { source_version } from "../contracts/facts.js";
import { instant, market_watch_reply, market_watch_source } from "../contracts/watch.js";
import { format_close_time_utc, get_closed_candle_check, market_observation } from "../watch/close-display.js";

const delivered_brief = z.object({ input_ref: z.uuid(), target_json: z.string(), remote_id: telegram_message_id,
  payload_json: z.string(), request_json: z.string() });
const observation = market_observation.extend({ slot_ms: instant });
const candle_entry = z.object({ query: z.object({ kind: z.literal("candle_close") }), disposition: z.string().optional() });
const watch_basis = z.array(source_version).max(16);
type Close = { instrument: string; interval: string; close_time_utc: string; close: string };

function get_delivered_watch_brief(db: DatabaseSync, session: string, active: string) {
  // Core authorizes the active input. Require the same Topic owner that authorized the original send.
  // Pin the newest delivery before checking provenance so an older brief cannot stand in for an unreadable one.
  return db.prepare(`WITH latest AS (
    SELECT e.id,e.run_id,e.scope_id,e.payload_json,e.processing_json,m.id message_ref,m.target_snapshot_json target_json,
      m.result_remote_message_id remote_id
    FROM inbox_events a JOIN conversation_scopes s ON s.id=a.scope_id AND s.kind='session' AND s.session_id=?
    JOIN trading_sessions ts ON ts.id=s.session_id AND ts.status='active'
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
  ) SELECT e.id input_ref,e.payload_json,e.target_json,e.remote_id,m.request_json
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
        AND dep.tool_name NOT IN ('build_session_context','record_input_processing'))`).get(session, active, session);
}

export function get_delivered_watch_closes(db: DatabaseSync, session: string, active: string,
  is_request_readable: (input_ref: string, request_json: string) => boolean,
  is_basis_readable: (source: z.infer<typeof source_version>) => boolean) {
  const brief = delivered_brief.safeParse(get_delivered_watch_brief(db, session, active));
  if (!brief.success) return;
  const { payload_json, target_json, input_ref, request_json } = brief.data;
  const target = telegram_target.safeParse(JSON.parse(target_json));
  const event = observation.safeParse(JSON.parse(payload_json));
  if (!target.success || target.data.topic.kind !== "topic" || !event.success || !is_request_readable(input_ref, request_json)) return;

  // Read the immutable Watch origin and its sampling receipt without consulting its live scheduling state.
  const receipt = db.prepare(`SELECT coalesce(w.intent_json->'$.basis','[]') basis_json
    FROM context_records r JOIN watches w ON w.id=r.scope_json->>'watch_ref' AND w.session_id=r.session_id
      AND w.pinned_version_id=r.scope_json->>'system_version_ref' AND w.kind='observation' AND w.episode_id IS NULL
      AND w.scope_json->>'kind'='session' AND w.scope_json->>'session_ref'=r.session_id
      AND w.intent_json->'$.trigger'=?1->'$.trigger' AND json_remove(?1->'$.query','$.as_of_ms')=w.intent_json->'$.trigger'
    WHERE r.id=?1->>'record_ref' AND r.session_id=?2 AND r.kind='receipt' AND r.source='${market_watch_source}' AND r.account_id IS NULL
      AND r.scope_json->>'watch_ref'=?1->>'watch_ref' AND r.scope_json->>'system_version_ref'=?1->>'system_version_ref'
      AND r.source_revision=?3 AND r.content_json->>'slot_ms'=?4 AND r.observed_at=?5
      AND json_remove(r.content_json,'$.slot_ms','$.checked_at_ms')=json_remove(?1,'$.record_ref')
      AND NOT EXISTS (SELECT 1 FROM context_records newer WHERE newer.supersedes_id=r.id)`);
  const by_market = new Map<string, Close | null>();
  let partial = false;
  const at = event.data.slot_ms;
  for (const raw of event.data.checks) {
    const entry = candle_entry.safeParse(raw);
    if (!entry.success) continue;
    const check = get_closed_candle_check(raw);
    const basis_json = check && entry.data.disposition === "triggered" && check.query.as_of_ms === at
      ? receipt.get(JSON.stringify(raw), session, String(at), at, check.sample.observed_at_ms)?.basis_json : undefined;
    const basis = typeof basis_json === "string" && watch_basis.safeParse(JSON.parse(basis_json));
    if (!check || !basis || !basis.success || !basis.data.every(is_basis_readable)) {
      partial = true;
      continue;
    }
    const { instrument, interval, candles: [bar] } = check.sample;
    const key = `${instrument}:${interval}`;
    const previous = by_market.get(key);
    if (previous !== undefined && previous?.close !== bar.close) {
      by_market.set(key, null);
      partial = true;
    } else {
      by_market.set(key, { instrument, interval, close_time_utc: format_close_time_utc(bar.close_time_ms), close: bar.close });
    }
  }
  const closes = [...by_market.keys()].sort().flatMap(key => by_market.get(key) ?? []);
  return closes.length ? { closes, partial } : undefined;
}

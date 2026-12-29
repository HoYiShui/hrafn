import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { chart_drawing_result } from "../contracts/chart.js";
import { market_watch_reply, market_watch_source } from "../contracts/watch.js";
import { is_watch_chart_result_current } from "../watch/chart-evidence.js";
import { current_follow_up, current_market_watch } from "../watch/lifecycle.js";

const published_market_reply = `(${current_market_watch}
  AND m.operation='send' AND m.view_id IS NULL AND m.health_revision IS NULL
  AND m.status='sent' AND s.route_json=m.target_snapshot_json
  AND e.payload_json->'$.target'=m.target_snapshot_json AND typeof(m.content_json->>'text')='text'
  AND e.semantic_status='processed' AND e.processing_json->>'kind'='session'
  AND e.processing_json->>'$.result.session_ref'=s.id AND e.processing_json->>'$.outcome.kind'='reply'
  AND e.processing_json->>'message_ref'=m.id
  AND EXISTS (SELECT 1 FROM tool_calls t JOIN json_each(t.result_json,'$.message_refs') ref
    WHERE t.id=e.processing_json->>'tool_call_ref' AND t.input_id=e.id AND t.model_call_id IS NOT NULL
      AND t.tool_name='record_input_processing' AND t.status='succeeded' AND t.canonical_call_id IS NULL
      AND t.result_json->>'input_ref'=e.id AND ref.value=m.id))`;

export const readable_http_market_reply = `(${published_market_reply} AND m.delivery_result_json->>'kind'='api_available'
  AND m.target_snapshot_json='{"channel":"http"}')`;
export const delivered_topic_sample = `(${published_market_reply} AND m.delivery_result_json->>'kind'='sent'
  AND m.result_remote_message_id GLOB '[1-9]*' AND m.result_remote_message_id NOT GLOB '*[^0-9]*'
  AND s.route_json->>'channel'='telegram' AND s.route_json->>'$.topic.kind'='topic')`;

export function get_delivered_topic_reminder(db: DatabaseSync, args: {
  scope_id: string; source: string; target_json: string; remote_id: string;
  before_seq?: number;
}) {
  const matches = db.prepare(`SELECT e.id input_ref,m.id message_ref,
      coalesce(m.delivery_result_json->>'$.replacement_text',m.content_json->>'$.text') text,
      CASE e.source WHEN 'core:follow' THEN (${current_follow_up}) ELSE 1 END applicable,
      CASE e.source WHEN 'core:follow' THEN e.payload_json END payload_json
    FROM outbox_messages m
    JOIN inbox_events owner ON owner.scope_id=m.scope_id AND owner.seq=1 AND owner.source=?
      AND owner.payload_json->'$.target'=m.target_snapshot_json
    JOIN inbox_events e ON e.scope_id=m.scope_id AND e.kind='watch'
      AND m.dedupe_key=(CASE e.source WHEN 'core:follow' THEN 'follow:'
        WHEN '${market_watch_source}' THEN '${market_watch_reply}' END)||e.id
    JOIN conversation_scopes c ON c.id=m.scope_id AND c.kind='session'
    JOIN trading_sessions s ON s.id=c.session_id
    WHERE m.scope_id=? AND m.target_snapshot_json=? AND m.result_remote_message_id=?
      AND m.operation='send' AND m.health_revision IS NULL AND m.status='sent'
      AND m.delivery_result_json->>'$.kind'='sent' AND (? IS NULL OR e.seq<?)
      AND (e.source='core:follow' OR (s.status='active' AND ${delivered_topic_sample}
        AND m.delivery_result_json->>'$.remote_id'=m.result_remote_message_id)) LIMIT 2`)
    .all(Date.now(), args.source, args.scope_id, args.target_json, args.remote_id, args.before_seq ?? null, args.before_seq ?? null);
  if (matches.length !== 1) return;
  const { payload_json, ...reminder } = matches[0]!;
  // Only the sent text and receipt identity from a market Watch belong in the forum quote.
  return payload_json === null ? reminder : { ...reminder, payload_json };
}

export function list_watch_chart_drawings(db: DatabaseSync, session_ref: string, input_ref: string) {
  // A regenerated reply can omit earlier batches from this same run. Use only the terminal
  // request and the sources checked by get_watch_request_contexts for that request.
  const rows = db.prepare(`SELECT e.scope_id,t.args_json,t.result_json FROM inbox_events e
    JOIN tool_calls terminal ON terminal.id=e.processing_json->>'$.tool_call_ref' AND terminal.input_id=e.id
      AND terminal.tool_name='record_input_processing' AND terminal.status='succeeded'
    JOIN checkpoints proof ON proof.run_id=e.run_id AND proof.step_id=terminal.step_id
      AND proof.state_json->>'$.kind'='watch_request' AND proof.state_json->>'$.model_call_ref'=terminal.model_call_id
    JOIN tool_calls used ON used.input_id=e.id AND used.tool_name='draw_chart' AND used.status='succeeded'
      AND used.host_call_id=used.id AND (used.model_call_id=terminal.model_call_id OR used.model_call_id IN
        (SELECT value FROM json_each(proof.state_json,'$.replayed_model_call_refs')))
    JOIN tool_calls t ON t.id=coalesce(used.canonical_call_id,used.id) AND t.input_id=e.id AND t.tool_name=used.tool_name
      AND t.status='succeeded' AND t.canonical_call_id IS NULL AND t.host_call_id=t.id
      AND t.args_digest=used.args_digest AND t.args_json=used.args_json
    WHERE e.id=? GROUP BY t.id ORDER BY min(used.rowid)`).all(input_ref);
  return rows.flatMap(row => {
    const input = { session_ref, input_ref, scope_ref: z.uuid().parse(row.scope_id) };
    const args = JSON.parse(z.string().parse(row.args_json));
    const result = JSON.parse(z.string().parse(row.result_json));
    return is_watch_chart_result_current(db, input, args, result) ? chart_drawing_result.parse(result).chart_drawings : [];
  });
}

export function get_previous_watch_chart(db: DatabaseSync, session_ref: string, active: string, is_readable: (ref: string) => boolean) {
  const row = db.prepare(`SELECT e.id,e.seq,m.content_json->>'$.text' text
    FROM inbox_events a JOIN conversation_scopes c ON c.id=a.scope_id AND c.kind='session'
    JOIN trading_sessions s ON s.id=c.session_id AND s.id=?
    JOIN inbox_events e ON e.id=(SELECT p.id FROM inbox_events p WHERE p.scope_id=a.scope_id AND p.seq<a.seq
      AND NOT (p.kind='watch' AND p.source='${market_watch_source}' AND p.semantic_status='processed' AND (
        p.processing_json->>'$.outcome.kind' IS 'no_reply' OR EXISTS (SELECT 1 FROM outbox_messages muted
          WHERE muted.id=p.processing_json->>'$.message_ref' AND muted.scope_id=p.scope_id AND muted.status='cancelled'
          AND muted.delivery_result_json->>'$.reason'='ordinary_reminders_muted')))
      ORDER BY p.seq DESC LIMIT 1)
    JOIN outbox_messages m ON m.scope_id=e.scope_id AND m.dedupe_key='${market_watch_reply}'||e.id
    WHERE a.id=? AND a.source='http' AND a.kind='user_message' AND a.principal_json->>'$.kind'='user'
      AND m.finished_at<=a.received_at AND ${readable_http_market_reply}`).get(session_ref, active);
  if (!row) return;
  const input_ref = z.uuid().parse(row.id);
  if (!is_readable(input_ref)) return;
  const chart_drawings = list_watch_chart_drawings(db, session_ref, input_ref);
  if (chart_drawings.length) return { seq: row.seq, text: row.text, chart_drawings };
}

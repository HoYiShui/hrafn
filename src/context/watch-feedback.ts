import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { api_principal, restore_user_message, session_user_message } from "../adapters/http/protocol.js";
import { telegram_target } from "../adapters/telegram/protocol.js";
import { market_watch_reply, market_watch_source } from "../contracts/watch.js";
import { can_accept_telegram } from "../store/telegram-config.js";
import { applicable, current_follow_up, current_market_watch } from "../watch/lifecycle.js";
import { list_close_crossings } from "./watch-crossings.js";

const feedback_quote = z.string().min(1).max(300).refine(quote => !!quote.trim() && quote.isWellFormed());
export const watch_feedback = z.strictObject({ watch_ref: z.uuid(), expected_revision: z.int().positive(), quote: feedback_quote });
const input_row = z.object({ scope_id: z.uuid(), route_json: z.string(), seq: z.int(), received_at: z.int(),
  source: z.string(), payload_json: z.string(), processed_kind: z.string().nullable(), stopped_resolution: z.string().nullable(),
  owner_input: z.literal([0, 1]), market_input: z.literal([0, 1]), fixed_watch_ref: z.uuid().nullable(),
  owner_source: z.string(), owner_id: z.string() });
const observation_row = z.object({ watch_ref: z.uuid(), system_version_ref: z.uuid(), revision: z.int().positive() });
const check_ref = z.object({ watch_ref: z.uuid(), system_version_ref: z.uuid(), record_ref: z.uuid(),
  query: z.object({ as_of_ms: z.int().nonnegative(), kind: z.string().optional(), instrument: z.string().optional() }) });
const feedback_ref = z.object({ record_ref: z.uuid(), revision: z.int().positive(), input_ref: z.uuid(), quote: feedback_quote,
  follow_up_ref: z.uuid().optional() });
const previous_result = z.object({ input_ref: z.uuid(), record_ref: z.uuid(), as_of_ms: z.int(), recorded_at_ms: z.int(),
  sample: z.unknown(), disposition: z.enum(["delivered", "api_available", "no_reply", "muted"]),
  message_ref: z.uuid().optional(), reason: z.enum(["no_action_required", "already_addressed"]).optional(),
  event_detail: z.unknown().optional() });
const observation_feedback = z.object({ watch_ref: z.uuid(), system_version_ref: z.uuid(), check_ref: z.uuid().optional(),
  feedback: z.array(feedback_ref).max(5), previous_results: z.array(previous_result).max(6),
  latest_crossings_per_watch: z.array(z.unknown()).optional() });
const feedback_context = z.array(observation_feedback);
type Observation = z.infer<typeof observation_row>;
type Input = z.infer<typeof input_row>;
type FeedbackContext = z.infer<typeof feedback_context>;
export type WatchFeedbackReader = {
  is_request_current: (input_ref: string, model_call_ref: string) => boolean;
  is_memory_readable: (feedback: z.infer<typeof feedback_ref>) => boolean;
  memory_successors: ReadonlySet<string> | undefined;
  cancellations: readonly string[];
};

// A pinned request can also depend on an earlier market event with several checks. Reconstruct only
// the caller's verified cancellations for all three reads, keeping the normal scope and version checks.
type WatchView = { sql: string; params: Record<string, string> };
function get_feedback_watch_view(cancellations?: readonly string[]): WatchView {
  if (!cancellations?.length) return { sql: "", params: {} };
  const sql = `WITH watches AS (
    SELECT w.rowid AS rowid,w.id,w.session_id,w.system_id,w.pinned_version_id,w.episode_id,w.kind,w.approval_item_id,
      w.intent_json,w.scope_json,w.registration_json,w.trigger_generation,w.revision-(t.id IS NOT NULL) revision,
      CASE WHEN t.id IS NULL THEN w.status ELSE w.registration_json->>'$.cancellation.previous_status' END status,
      CASE WHEN t.id IS NULL THEN w.next_due_at ELSE w.registration_json->>'$.cancellation.previous_due_at_ms' END next_due_at
    FROM main.watches w LEFT JOIN tool_calls t ON t.id=w.registration_json->>'$.cancellation.tool_call_ref'
      AND t.canonical_call_id IS NULL AND t.result_json->>'$.watch_ref'=w.id
      AND t.id IN (SELECT value FROM json_each(:cancellations))
  )`;
  return { sql, params: { cancellations: JSON.stringify(cancellations) } };
}

// Background work has no principal. It can use a narrow projection only for the original Session sender and destination.
const same_sender = `u.kind='user_message' AND u.source=owner.source AND u.principal_json=owner.principal_json
  AND ((u.source='http' AND u.payload_json->'$.target' IS NULL) OR u.payload_json->'$.target'=s.route_json)`;
const owner_route = `owner.kind='user_message' AND owner.principal_json->>'$.kind'='user'
  AND owner.payload_json->'$.target'=s.route_json`;

function get_feedback_input(db: DatabaseSync, session: string, input_ref: string, view = get_feedback_watch_view()) {
  const row = input_row.safeParse(db.prepare(`${view.sql} SELECT e.scope_id,s.route_json,e.seq,e.received_at,e.source,e.payload_json,
    e.processing_json->>'$.kind' processed_kind,e.processing_json->>'$.resolution.kind' stopped_resolution,
    coalesce((${same_sender} AND u.payload_json->>'$.text' IS NOT NULL),0) owner_input,
    coalesce((${current_market_watch} AND e.payload_json->'$.target'=s.route_json),0) market_input,
    CASE WHEN e.kind='watch' AND e.source='core:follow' AND e.principal_json IS NULL
      AND e.payload_json->>'$.kind'='observation' AND (${current_follow_up}) AND EXISTS (
        SELECT 1 FROM outbox_messages m WHERE m.scope_id=e.scope_id AND m.dedupe_key='follow:'||e.id
          AND m.target_snapshot_json=s.route_json AND m.operation='send' AND m.status<>'cancelled')
      THEN e.payload_json->>'$.watch_ref' END fixed_watch_ref,
    owner.source owner_source,owner.principal_json->>'$.id' owner_id
    FROM inbox_events e JOIN conversation_scopes c ON c.id=e.scope_id AND c.kind='session'
    JOIN trading_sessions s ON s.id=c.session_id AND s.status='active'
    JOIN trading_systems sys ON sys.id=s.system_id AND sys.status='active'
    JOIN inbox_events owner ON owner.scope_id=c.id AND owner.seq=1 AND ${owner_route}
    JOIN inbox_events u ON u.id=e.id WHERE s.id=? AND e.id=?`).get(view.params, Date.now(), session, input_ref));
  if (!row.success || (!row.data.owner_input && !row.data.market_input && !row.data.fixed_watch_ref)) return;
  const input = row.data;
  const route = JSON.parse(input.route_json);
  if (route.channel === "http") return input.owner_source === "http" && input.owner_id === api_principal.id ? input : undefined;
  const target = telegram_target.safeParse(route);
  if (target.success && target.data.topic.kind === "topic" && input.owner_source.startsWith("telegram:")
    && can_accept_telegram(db, input.owner_source, target.data.chat_id, input.owner_id)) return input;
}

function get_user_text(source: string, payload_json: string) {
  const payload = JSON.parse(payload_json);
  if (source === "http") {
    const message = session_user_message.safeParse(payload);
    return message.success ? restore_user_message(message.data.text).text : null;
  }
  return z.string().safeParse(payload.text).data;
}

export function is_watch_feedback_allowed(db: DatabaseSync, session_ref: string, input_ref: string, feedback: unknown): boolean {
  const parsed = watch_feedback.safeParse(feedback);
  if (!parsed.success) return false;
  const input = get_feedback_input(db, session_ref, input_ref);
  if (!input?.owner_input || input.processed_kind === "withdrawn_text" || input.stopped_resolution === "withdrawn_text") return false;
  const { watch_ref, expected_revision, quote } = parsed.data;
  return !!get_user_text(input.source, input.payload_json)?.includes(quote) && !!db.prepare(`SELECT 1 FROM watches w
    WHERE w.id=? AND w.session_id=? AND w.kind='observation' AND w.status='active' AND w.revision=? AND ${applicable}`)
    .get(watch_ref, session_ref, expected_revision);
}

function list_observation_feedback(db: DatabaseSync, session: string, active: Input, observation: Observation,
  reader: WatchFeedbackReader, pinned?: z.infer<typeof feedback_ref>[]) {
  // The Watch revision fences the write. Sampling can advance it without changing the immutable observation identity.
  const rows = db.prepare(`SELECT r.id record_ref,r.revision,u.id input_ref,u.source,u.payload_json,
    r.content_json->'$.watch_feedback' feedback_json,f.id follow_up_ref,r.content_json->>'$.text' discussion_text
    FROM context_records r JOIN inbox_events u ON u.id=r.content_json->>'$.input_ref' AND u.scope_id=:scope AND u.seq<:seq
    JOIN conversation_scopes c ON c.id=u.scope_id AND c.session_id=r.session_id
    JOIN trading_sessions s ON s.id=c.session_id
    JOIN inbox_events owner ON owner.scope_id=c.id AND owner.seq=1 AND ${owner_route} AND ${same_sender}
    LEFT JOIN inbox_events f ON f.id=r.content_json->>'$.follow_up_ref' AND f.scope_id=u.scope_id AND f.seq<u.seq
      AND f.kind='watch' AND f.source='core:follow' AND f.principal_json IS NULL AND f.payload_json->>'$.kind'='observation'
      AND f.payload_json->>'$.watch_ref'=:watch AND f.payload_json->>'$.system_version_ref'=:version
    LEFT JOIN outbox_messages m ON m.scope_id=f.scope_id AND m.dedupe_key='follow:'||f.id AND m.operation='send'
      AND m.target_snapshot_json=s.route_json AND m.view_id IS NULL AND m.health_revision IS NULL
    WHERE r.session_id=:session AND r.account_id IS NULL
      AND NOT EXISTS (SELECT 1 FROM context_records n WHERE n.supersedes_id=r.id
        AND n.id NOT IN (SELECT value FROM json_each(:successors)))
      AND (:refs IS NULL OR r.id IN (SELECT value FROM json_each(:refs)))
      AND ((r.kind='memory' AND r.source='agent' AND r.content_json->>'$.watch_feedback.watch_ref'=:watch
          AND u.processing_json->>'$.kind' IS NOT 'withdrawn_text' AND u.processing_json->>'$.resolution.kind' IS NOT 'withdrawn_text'
          AND r.scope_json->>'$.binding_ref' IS NULL AND r.scope_json->>'$.generation' IS NULL
          AND r.scope_json->>'$.binding_generation' IS NULL AND r.scope_json->>'$.read_grant_revision' IS NULL
          AND (r.scope_json->>'$.scope_ref' IS NULL OR r.scope_json->>'$.scope_ref'=u.scope_id))
        OR (r.kind='receipt' AND r.source='discussion' AND m.id IS NOT NULL
          AND u.semantic_status='processed' AND u.processing_json->>'$.kind'='session_command'
          AND u.processing_json->>'$.result.state'='discussed' AND u.processing_json->>'$.result.record_ref'=r.id
          AND u.processing_json->>'$.result.session_ref'=r.session_id AND u.processing_json->>'$.result.input_ref'=u.id
          AND u.payload_json->>'$.operation.command.kind'='discuss'
          AND u.payload_json->>'$.operation.command.follow_up_ref'=f.id
          AND u.payload_json->>'$.operation.command.text'=r.content_json->>'$.text'))
    ORDER BY u.seq DESC,r.rowid DESC`).iterate({ scope: active.scope_id, seq: active.seq, session,
    watch: observation.watch_ref, version: observation.system_version_ref,
    successors: pinned && reader.memory_successors?.size ? JSON.stringify([...reader.memory_successors]) : null,
    refs: pinned ? JSON.stringify(pinned.map(ref => ref.record_ref)) : null });
  const feedback = [];
  const witnesses = new Set<string>();
  for (const row of rows) {
    const { feedback_json, source, payload_json, discussion_text, follow_up_ref, ...ref } = row;
    let quote = discussion_text;
    if (typeof feedback_json === "string") {
      const saved = watch_feedback.safeParse(JSON.parse(feedback_json));
      if (!saved.success || saved.data.expected_revision > observation.revision
        || !get_user_text(z.string().parse(source), z.string().parse(payload_json))?.includes(saved.data.quote)) continue;
      quote = saved.data.quote;
    }
    const parsed = feedback_ref.safeParse({ ...ref, quote, ...(follow_up_ref && { follow_up_ref }) });
    if (!parsed.success || (typeof feedback_json === "string" && !reader.is_memory_readable(parsed.data))) continue;
    const key = JSON.stringify([parsed.data.input_ref, parsed.data.quote]);
    if (witnesses.has(key)) continue;
    witnesses.add(key);
    feedback.push(parsed.data);
    if (feedback.length === 5) break;
  }
  return feedback;
}

function list_watch_results(db: DatabaseSync, session: string, active: Input, observation: Observation, before: number,
  is_request_current: WatchFeedbackReader["is_request_current"], view: WatchView, pinned?: z.infer<typeof previous_result>[]) {
  const rows = db.prepare(`${view.sql} SELECT e.id input_ref,r.id record_ref,r.content_json->>'$.query.as_of_ms' as_of_ms,
    coalesce(m.finished_at,e.processed_at) recorded_at_ms,r.content_json->'$.sample' sample_json,
    CASE WHEN m.status='sent' THEN CASE WHEN m.delivery_result_json->>'$.kind'='sent' THEN 'delivered' ELSE 'api_available' END
      WHEN m.status='cancelled' THEN 'muted' ELSE 'no_reply' END disposition,
    m.id message_ref,e.processing_json->>'$.outcome.reason' reason,
    e.processing_json->>'$.outcome.explanation' explanation,e.processing_json->>'$.basis' basis,
    m.content_json->>'$.text' notification,call.model_call_id,call_request.request_json,
    CASE WHEN ${current_market_watch} THEN e.payload_json->'$.checks' END event_checks
    FROM inbox_events e JOIN json_each(e.payload_json,'$.checks') entry
    JOIN context_records r ON r.id=entry.value->>'$.record_ref' AND r.session_id=:session AND r.account_id IS NULL
      AND r.kind='receipt' AND r.source='${market_watch_source}' AND r.scope_json->>'$.watch_ref'=:watch
      AND r.scope_json->>'$.system_version_ref'=:version AND r.source_revision=CAST(entry.value->>'$.query.as_of_ms' AS TEXT)
      AND json_remove(r.content_json,'$.slot_ms','$.checked_at_ms')=json_remove(entry.value,'$.record_ref')
      AND NOT EXISTS (SELECT 1 FROM context_records n WHERE n.supersedes_id=r.id)
    JOIN agent_runs run ON run.id=e.run_id AND run.scope_id=e.scope_id
    JOIN tool_calls call ON call.id=e.processing_json->>'$.tool_call_ref' AND call.input_id=e.id
      AND call.tool_name='record_input_processing' AND call.status='succeeded' AND call.canonical_call_id IS NULL
      AND call.claim_generation<=run.claim_generation AND call.result_json->>'$.kind'='done' AND call.result_json->>'$.input_ref'=e.id
      AND call.args_json->>'$.basis'=e.processing_json->>'$.basis'
      AND call.args_json->>'$.outcome.kind'=e.processing_json->>'$.outcome.kind'
    JOIN model_calls call_request ON call_request.id=call.model_call_id AND call_request.status='succeeded'
    JOIN agent_steps step ON step.id=call.step_id AND step.id=call_request.step_id AND step.run_id=e.run_id
    LEFT JOIN outbox_messages m ON m.id=e.processing_json->>'$.message_ref'
      AND m.scope_id=e.scope_id AND m.dedupe_key='${market_watch_reply}'||e.id AND m.operation='send'
      AND m.view_id IS NULL AND m.health_revision IS NULL AND m.target_snapshot_json=:route
      AND call.result_json->>'$.message_refs[0]'=m.id AND json_array_length(call.result_json,'$.message_refs')=1
    WHERE e.scope_id=:scope AND e.seq<:seq AND e.kind='watch' AND e.source='${market_watch_source}' AND e.principal_json IS NULL
      AND e.semantic_status='processed' AND e.payload_json->>'$.kind'='market_observation' AND e.payload_json->'$.target'=:route
      AND e.processing_json->>'$.kind'='session' AND e.processing_json->>'$.result.session_ref'=:session
      AND entry.value->>'$.watch_ref'=:watch AND entry.value->>'$.system_version_ref'=:version
      AND entry.value->>'$.disposition'='triggered' AND entry.value->>'$.query.as_of_ms'<:before
      AND coalesce(m.finished_at,e.processed_at)<=:received_at
      AND (:refs IS NULL OR e.id IN (SELECT value FROM json_each(:refs)))
      AND ((e.processing_json->>'$.outcome.kind'='no_reply' AND e.processing_json->>'$.message_ref' IS NULL
          AND e.processing_json->'$.outcome'=call.args_json->'$.outcome' AND json_array_length(call.result_json,'$.message_refs')=0)
        OR (e.processing_json->>'$.outcome.kind'='reply' AND (
          (m.status='sent' AND m.delivery_result_json->>'$.kind'='api_available' AND json_extract(:route,'$.channel')='http')
          OR (m.status='sent' AND m.delivery_result_json->>'$.kind'='sent' AND json_extract(:route,'$.channel')='telegram'
            AND m.result_remote_message_id=m.delivery_result_json->>'$.remote_id')
          OR (m.status='cancelled' AND m.delivery_result_json->>'$.kind'='cancelled'
            AND m.delivery_result_json->>'$.reason'='ordinary_reminders_muted'))))
    ORDER BY as_of_ms DESC,e.seq DESC`).iterate({ ...view.params, session, scope: active.scope_id, seq: active.seq,
    watch: observation.watch_ref, version: observation.system_version_ref, route: active.route_json, before,
    received_at: active.received_at, refs: pinned ? JSON.stringify(pinned.map(result => result.input_ref)) : null });
  const results = [];
  let reports = 0, silences = 0;
  const seen = new Set<unknown>();
  for (const row of rows) {
    const { sample_json, event_checks, request_json, model_call_id, notification, basis, explanation, ...value } = row;
    const silent = value.disposition === "no_reply" || value.disposition === "muted";
    if (silent ? silences >= 3 : reports >= 3) continue;
    if (seen.has(value.record_ref)) continue;
    if (typeof sample_json !== "string") continue;
    const { previous_candles: _previous, ...sample } = JSON.parse(sample_json);
    const { message_ref, reason, ...facts } = value;
    const result = previous_result.safeParse({ ...facts, sample,
      ...(message_ref && { message_ref }), ...(reason && { reason }) });
    if (!result.success) continue;
    seen.add(value.record_ref);
    if (silent) silences++;
    else reports++;
    // Only an authorized human gets generated prose. The Watch gets check facts and durable outcomes.
    const saved = pinned?.find(entry => entry.input_ref === value.input_ref);
    if (active.owner_input && result.data.disposition !== "muted" && (!pinned || saved?.event_detail)
      && typeof event_checks === "string" && typeof model_call_id === "string" && typeof request_json === "string"
      && is_request_current(result.data.input_ref, model_call_id)) {
      const checks = z.array(check_ref).safeParse(JSON.parse(event_checks));
      if (checks.success) {
        const request = JSON.parse(request_json);
        const context = JSON.parse(request.messages[0].content).context;
        const feedback = feedback_context.safeParse(context.watch_feedback).data
          ?.find(entry => entry.watch_ref === observation.watch_ref)?.feedback;
        result.data.event_detail = { check_refs: checks.data.map(check => check.record_ref), basis,
          ...(typeof explanation === "string" && { explanation }), ...(typeof notification === "string" && { notification }),
          ...(feedback?.length && { feedback_in_request: feedback }) };
      }
    }
    results.push(result.data);
    if (silences === 3 && reports === 3) break;
  }
  return results;
}

export function build_watch_feedback_context(db: DatabaseSync, session: string, input_ref: string,
  reader: WatchFeedbackReader, pinned?: FeedbackContext): FeedbackContext {
  const view = get_feedback_watch_view(pinned ? reader.cancellations : undefined);
  const active = get_feedback_input(db, session, input_ref, view);
  if (!active) return [];
  const checks = active.market_input ? z.array(check_ref).safeParse(JSON.parse(active.payload_json).checks).data ?? [] : [];
  const by_watch = Map.groupBy(checks, check => check.watch_ref);
  const observations = db.prepare(`${view.sql} SELECT w.id watch_ref,w.pinned_version_id system_version_ref,w.revision
    FROM watches w WHERE w.session_id=? AND w.kind='observation'
      AND (w.status='active' OR (? AND w.status='completed')) AND ${applicable}
      AND (? IS NULL OR w.id IN (SELECT value FROM json_each(?))) ORDER BY w.rowid DESC`);
  const watch_refs = active.fixed_watch_ref ? [active.fixed_watch_ref] : active.market_input ? [...by_watch.keys()] : undefined;
  const ids = pinned ? JSON.stringify(pinned.map(entry => entry.watch_ref)) : watch_refs ? JSON.stringify(watch_refs) : null;
  const projected = [];
  for (const row of observations.iterate(view.params, session, Number(active.owner_input || !!active.fixed_watch_ref), ids, ids)) {
    const watch = observation_row.parse(row);
    if (active.fixed_watch_ref && active.fixed_watch_ref !== watch.watch_ref) continue;
    const matching = by_watch.get(watch.watch_ref);
    const check = matching?.length === 1 && matching[0]?.system_version_ref === watch.system_version_ref ? matching[0] : undefined;
    if (active.market_input && !check) continue;
    const saved = pinned?.find(entry => entry.watch_ref === watch.watch_ref);
    const feedback = list_observation_feedback(db, session, active, watch, reader, saved?.feedback);
    if (!active.market_input && !feedback.length) continue;
    const previous_results = active.fixed_watch_ref ? [] : list_watch_results(db, session, active, watch, check?.query.as_of_ms ?? active.received_at,
      reader.is_request_current, view, saved?.previous_results);
    const crossings = check?.query.kind === "candle_close" && (!pinned || saved?.latest_crossings_per_watch)
      && checks.some(entry => entry.query.kind === "price_cross" && entry.query.instrument === check.query.instrument
        && entry.system_version_ref === watch.system_version_ref)
      ? list_close_crossings(db, session, active.payload_json, check.record_ref) : [];
    if (feedback.length || previous_results.length || crossings.length) projected.push({ watch_ref: watch.watch_ref,
      system_version_ref: watch.system_version_ref, ...(check && { check_ref: check.record_ref }), feedback, previous_results,
      ...(crossings.length && { latest_crossings_per_watch: crossings }) });
    if (active.owner_input && projected.length === 12) break;
  }
  return projected;
}

export function is_watch_feedback_context_current(db: DatabaseSync, session: string, input_ref: string, snapshot: unknown,
  reader: WatchFeedbackReader) {
  const saved = feedback_context.safeParse(snapshot);
  return saved.success && isDeepStrictEqual(snapshot, build_watch_feedback_context(db, session, input_ref, reader, saved.data));
}

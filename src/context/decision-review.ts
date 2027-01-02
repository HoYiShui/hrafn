import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { Decimal } from "decimal.js";
import { z } from "zod";
import { fill_fact } from "../adapters/exchanges/hyperliquid/observations.js";
import { found_history, submission } from "../adapters/exchanges/simulator/protocol.js";
import { testnet_request } from "../trading/hl-testnet-records.js";
import { replay_request } from "../trading/hyperliquid-replay.js";
import { restore_user_message } from "../adapters/http/protocol.js";
import { order_intent, review_order_plan } from "../contracts/order-proposals.js";
import { list_order_reviews, get_order_position_basis, get_target_quantity } from "./order-review.js";
import { order_position_basis } from "../contracts/entry-review.js";
import { list_order_item_reviews } from "./order-item-review.js";
import { system_content } from "../contracts/session.js";
import { execution_observation_ref, get_execution_observation, parse_market_positions } from "../trading/synthetic-execution-facts.js";
import { chart_context, is_same_chart_identity } from "../contracts/session-dialogue.js";
import { client_result_columns, client_result_input, client_result_joins } from "../runtime/client-scopes.js";
import { define_operation } from "../store/db-operation.js";
import type { DbValue } from "../store/db-protocol.js";
import { create_historical_session_record_reader, create_session_reply_reader } from "./conversation.js";
import { client_dialogue_input, client_principal } from "./dialogue-evidence.js";
import { episode_history_query, fill_history_query, get_episode_history_grants, select_model_facts } from "./episode-history.js";
import { can_read_client_session } from "./dialogue-access.js";

const request = z.strictObject({ session_ref: z.uuid(), episode_ref: z.uuid().optional(), as_of_ms: z.int().nonnegative().optional() });
export type DecisionReviewEntry = {
  kind: "system_version" | "basis" | "discussion" | "proposal" | "decision" | "fill";
  at_ms: number; known_at_ms: number; episode_ref: string | null; text: string;
  refs: Record<string, string>; [key: string]: DbValue;
};
type Entry = DecisionReviewEntry;
type Review = { db: DatabaseSync; session: string; grants: string; cutoff: number; timeline: Entry[] };

function list_review_episodes({ db, session, grants, cutoff }: Review, fill_ref?: string) {
  const { columns, scope } = episode_history_query;
  return db.prepare(`SELECT ${columns},max(e.started_at,a.created_at,coalesce(a.observed_at,0)) known_at_ms,
    max(e.finished_at,c.created_at,coalesce(c.observed_at,0)) closure_known_at_ms
    ${scope} AND known_at_ms<=?3 AND (?4 IS NULL OR e.id=(SELECT episode_id FROM fills WHERE id=?4 AND origin_session_id=?1))
    ORDER BY e.started_at,e.id`).all(session, grants, cutoff, fill_ref ?? null).map(row => {
    const episode = episode_history_query.parse(row);
    const ended = typeof row.closure_known_at_ms === "number" && row.closure_known_at_ms <= cutoff;
    return { episode_ref: episode.episode_ref, started_at_ms: episode.started_at_ms,
      known_at_ms: z.int().parse(row.known_at_ms), finished_at_ms: ended ? episode.finished_at_ms : null,
      attribution_record_ref: episode.attribution_record_ref, closure_record_ref: ended ? episode.closure_record_ref : null,
      pinned_version_ref: episode.pinned_version_ref };
  });
}

function list_review_versions({ db, session, cutoff, timeline }: Review, pinned: Set<string>, target?: { version_ref: string; after?: number }) {
  const versions = new Map<string, { revision: number; content: z.infer<typeof system_content> }>();
  for (const row of db.prepare(`SELECT v.id,v.revision,v.definition_json,v.created_at,i.id item_ref,i.approval_decision_id,i.approved_view_id
    FROM system_versions v JOIN trading_sessions s ON s.system_id=v.system_id
    LEFT JOIN proposal_items i ON i.id=v.approval_item_id AND i.session_id=s.id
    WHERE s.id=? AND v.created_at<=? AND (?3 IS NULL OR v.id=?3 OR (i.id IS NOT NULL AND v.created_at>?4))
    ORDER BY v.revision`).all(session, cutoff, target?.version_ref ?? null, target?.after ?? null)) {
    const version_ref = String(row.id);
    if (!row.item_ref && !pinned.has(version_ref)) continue;
    const content = system_content.safeParse(JSON.parse(String(row.definition_json))).data;
    if (!content) continue;
    const version = { revision: Number(row.revision), content };
    versions.set(version_ref, version);
    const refs: Record<string, string> = { version_ref };
    if (row.item_ref) refs.item_ref = String(row.item_ref);
    if (row.approval_decision_id && row.approved_view_id) {
      refs.decision_ref = String(row.approval_decision_id);
      refs.view_ref = String(row.approved_view_id);
    }
    timeline.push({ kind: "system_version", episode_ref: null, refs, at_ms: Number(row.created_at),
      known_at_ms: Number(row.created_at), text: Object.values(content).join("\n"), ...version });
  }
  return versions;
}

export const review_input_readable = `(e.processing_json->>'$.kind' IS NOT 'withdrawn_text'
  AND e.processing_json->>'$.resolution.kind' IS NOT 'withdrawn_text')`;

function list_review_dialogue({ db, session, cutoff, timeline }: Review, scope: "full" | "entries") {
  // Validating a historical reply can itself revalidate an entry review. Only user words supply commitments.
  const current = scope === "full" ? create_session_reply_reader(db, session) : undefined;
  const rows = db.prepare(`SELECT e.id event_ref,e.received_at,e.seq,e.payload_json->>'$.text' input_text,
    CASE WHEN ${review_input_readable} THEN e.payload_json->'$.chart_context' END chart_json,
    ${review_input_readable} chart_allowed,(${client_result_input}) eligible,o.target_snapshot_json->>'$.channel' channel,${client_result_columns}
    FROM conversation_scopes c JOIN inbox_events e ON c.id=e.scope_id ${client_result_joins}
    WHERE c.session_id=:session AND e.received_at<=:cutoff AND ${client_dialogue_input}
      AND e.processing_json->>'$.resolution.kind' IS NOT 'withdrawn_text' AND NOT EXISTS (SELECT 1 FROM study_analyses sa WHERE sa.event_ref=e.id) ORDER BY e.seq`)
    .all({ session, cutoff, principal: client_principal });
  const chart_sources = new Set<string>();
  for (const row of rows) {
    const event_ref = String(row.event_ref);
    const at_ms = Number(row.received_at);
    const { text, discussion } = restore_user_message(String(row.input_text));
    const attachment = row.chart_allowed && discussion && discussion.as_of_ms <= at_ms ? discussion : undefined;
    const viewport = typeof row.chart_json === "string" ? chart_context.safeParse(JSON.parse(row.chart_json)).data : undefined;
    const chart = attachment && viewport && is_same_chart_identity(viewport, attachment)
      ? viewport : undefined;
    if (text) {
      // Desktop's Quote action puts the chart citation in the ordinary order request.
      // Resolve it only among earlier, currently readable inputs in this Session.
      const cited = new Set([...text.matchAll(/^> 原图引用 ([0-9a-f-]{36})$/gmu)].map(match => match[1]));
      const [source] = cited;
      const chart_source_ref = row.chart_allowed && cited.size === 1 && source && chart_sources.has(source) ? source : undefined;
      timeline.push({ kind: "discussion", role: "user", text, episode_ref: null,
        refs: { event_ref, ...(chart_source_ref && { chart_source_ref }) }, seq: row.seq, at_ms, known_at_ms: at_ms,
        ...(attachment && { discussion: attachment }), ...(chart && { chart_viewport: chart }) });
      if (attachment) chart_sources.add(event_ref);
    }
    if (current && row.eligible && row.channel === "http" && row.status === "sent" && row.delivery === "api_available"
      && typeof row.finished_at === "number" && row.finished_at <= cutoff && typeof row.text === "string" && current(event_ref)) {
      timeline.push({ kind: "discussion", role: "assistant", text: row.text, episode_ref: null,
        refs: { event_ref, message_ref: String(row.message_ref) }, seq: row.seq, at_ms: row.finished_at,
        known_at_ms: Math.max(at_ms, row.finished_at) });
    }
  }
}

const review_record_columns = `r.id,r.kind,r.revision,r.created_at,r.observed_at,
  r.content_json->>'$.content.event_time.at_ms' event_at,r.content_json->>'$.content.published_time.at_ms' published_at,
  r.content_json->>'$.content.acquired_time.at_ms' acquired_at,r.content_json->>'$.content.verification.kind' verification,
  CASE WHEN r.kind='receipt' THEN r.content_json->>'$.text' ELSE r.content_json->>'$.content.claim' END text,
  CASE WHEN r.source='user' AND e.source='http' AND e.principal_json=?3 AND ${review_input_readable}
    AND json_type(r.content_json,'$.original')='text' THEN r.content_json->>'$.original' END original,
  e.id event_ref,e.received_at origin_at`;
const review_record_origin = `LEFT JOIN conversation_scopes c ON c.session_id=r.session_id
  LEFT JOIN inbox_events e ON e.scope_id=c.id AND e.id=r.content_json->>'$.input_ref' AND e.received_at<=?2`;
const review_record_scope = `r.session_id=?1 AND r.account_id IS NULL AND r.created_at<=?2 AND ${review_input_readable}`;
const replay_record_origin = `(r.content_json->>'$.input_ref' IS NULL OR
  (e.principal_json=?3 AND e.source='http' AND e.kind='user_message'))`;

type ReviewRecordTarget = { item_ref: string; version_ref: string; event_refs: string[]; episode_ref?: string;
  can_read: ReturnType<typeof create_historical_session_record_reader> };

function get_review_record(row: Record<string, SQLOutputValue>, cutoff: number, target?: ReviewRecordTarget) {
  if (typeof row.text !== "string") return;
  const known_at_ms = Math.max(...[row.created_at, row.observed_at, row.event_at, row.published_at, row.acquired_at,
    row.linked_at, target ? row.origin_at : null].filter((value): value is number => typeof value === "number"));
  if (known_at_ms > cutoff) return;
  const record_ref = String(row.id);
  if (target && (typeof row.revision !== "number" || !target.can_read({ record_ref, revision: row.revision }, cutoff))) return;
  const refs: Record<string, string> = { record_ref };
  for (const key of ["event_ref", "item_ref", "version_ref"]) if (typeof row[key] === "string") refs[key] = row[key];
  return { refs, known_at_ms, at_ms: Number(row.event_at ?? row.observed_at ?? row.created_at), text: row.text,
    revision: row.revision, record_kind: row.kind, original: row.original, verification: row.verification ?? "unknown" };
}

function list_review_records({ db, session, cutoff, timeline }: Review, episodes: Set<string>, target?: ReviewRecordTarget) {
  const rows = db.prepare(`SELECT ${review_record_columns},l.target_episode_id,l.relation,l.created_at linked_at,i.id item_ref,v.id version_ref
    FROM context_records r ${review_record_origin}
    LEFT JOIN context_links l ON l.source_record_id=r.id AND l.created_at<=?2
      AND coalesce(l.target_episode_id,l.target_item_id,l.target_version_id) IS NOT NULL
      AND (?4 IS NULL OR l.target_item_id=?4 OR l.target_version_id=?5 OR l.target_episode_id=?7)
    LEFT JOIN proposal_items i ON i.id=l.target_item_id AND i.session_id=r.session_id AND i.created_at<=?2
    LEFT JOIN system_versions v ON v.id=l.target_version_id AND v.created_at<=?2
      AND v.system_id=(SELECT system_id FROM trading_sessions WHERE id=?1)
    WHERE ${review_record_scope}
      AND (r.kind IN ('evidence','correction') OR (r.kind='receipt' AND r.source='discussion'))
      AND (?4 IS NULL OR ((i.id=?4 OR v.id=?5 OR l.target_episode_id=?7 OR e.id IN (SELECT value FROM json_each(?6)))
        AND ${replay_record_origin}))
    ORDER BY r.created_at,r.id,l.id`).all(session, cutoff, client_principal, target?.item_ref ?? null,
      target?.version_ref ?? null, JSON.stringify(target?.event_refs ?? []), target?.episode_ref ?? null);
  const records: Entry[] = [];
  for (const row of rows) {
    const record = get_review_record(row, cutoff, target);
    if (!record) continue;
    const { refs } = record;
    const episode_ref = typeof row.target_episode_id === "string" && episodes.has(row.target_episode_id) ? row.target_episode_id : null;
    records.push({ kind: row.kind === "receipt" ? "discussion" : "basis", ...record, episode_ref,
      relation: episode_ref || refs.item_ref || refs.version_ref ? row.relation : null });
  }
  if (target) list_linked_review_records(db, session, cutoff, records, target);
  timeline.push(...records);
}

function list_linked_review_records(db: DatabaseSync, session: string, cutoff: number, records: Entry[], target: ReviewRecordTarget) {
  const children = db.prepare(`WITH links(id,target_record_id,supersedes_id,linked_at) AS (
    SELECT source_record_id,target_record_id,NULL,created_at FROM context_links
      WHERE target_record_id=?4 AND relation='contradicts' AND created_at<=?2
    UNION ALL SELECT id,NULL,supersedes_id,created_at FROM context_records WHERE supersedes_id=?4 AND kind='correction'
    ) SELECT ${review_record_columns},l.linked_at,l.target_record_id,l.supersedes_id
    FROM links l JOIN context_records r ON r.id=l.id ${review_record_origin}
    WHERE ${review_record_scope} AND ${replay_record_origin} AND r.kind IN ('evidence','correction')
    ORDER BY r.created_at,r.id,l.target_record_id`);
  // Traverse only from readable anchors. Each edge can become known later than its record.
  const known = new Map<string, number>();
  const pending: Entry[] = [];
  const edges = new Map<string, Entry>();
  function queue(entry: Entry) {
    const ref = entry.refs.record_ref!;
    if ((known.get(ref) ?? Infinity) <= entry.known_at_ms) return;
    known.set(ref, entry.known_at_ms);
    pending.push(entry);
  }
  for (const entry of records) queue(entry);
  for (const parent of pending) {
    const parent_ref = parent.refs.record_ref!;
    for (const row of children.all(session, cutoff, client_principal, parent_ref)) {
      const record = get_review_record(row, cutoff, target);
      if (!record) continue;
      const contradicts = row.target_record_id === parent_ref;
      if (contradicts) record.refs.target_record_ref = parent_ref;
      if (row.supersedes_id === parent_ref) record.refs.supersedes_ref = parent_ref;
      const entry: Entry = { kind: "basis", ...record, episode_ref: null, relation: contradicts ? "contradicts" : null,
        known_at_ms: Math.max(record.known_at_ms, parent.known_at_ms) };
      queue(entry);
      const edge = `${record.refs.record_ref}:${parent_ref}:${contradicts}`;
      if ((edges.get(edge)?.known_at_ms ?? Infinity) > entry.known_at_ms) edges.set(edge, entry);
    }
  }
  records.push(...edges.values());
  records.sort((a, b) => a.known_at_ms - b.known_at_ms);
}

// Keep the account grant and binding checks shared with history. The fill's own
// attribution controls episode membership even if its order belongs to another episode.
const review_fills = select_model_facts({
  columns: `f.id fill_ref,f.episode_id,f.price,f.quantity,f.fee,f.fee_asset,f.executed_at,f.attribution_source,
    max(f.executed_at,f.recorded_at,o.created_at,coalesce(o.observed_at,0)) known_at_ms,
    o.revision,o.source,o.content_json fill_json,o.observed_at,o.created_at observation_created,
    o.scope_json->>'attempt_ref' observation_attempt,o.scope_json->>'binding_ref' observation_binding,
    f.account_id,f.exchange_fill_id,f.exchange_namespace,p.id order_ref,p.origin_session_id order_session,
    p.attempt_id,p.recorded_at order_recorded,p.exchange_order_id,p.exchange_namespace order_namespace,
    p.attribution_source order_attribution,p.parent_order_id,p.native_relationship_json->>'role' order_role,
    p.native_relationship_json->>'cloid' order_client_id,
    (permitted.value IS NULL AND f.exchange_namespace='simulator' AND p.exchange_namespace='simulator'
      AND f.attribution_source='submission' AND p.attribution_source='submission'
      AND o.source IN ('simulator:history','simulator:fill_events') AND p.attempt_id=o.scope_json->>'attempt_ref') simulator_submission,
    permitted.value IS NULL demo,(SELECT network FROM accounts WHERE id=f.account_id) network,
    f.attribution_record_id,a.id user_attribution`,
  scope: `${fill_history_query.scope} AND f.origin_session_id=s.id AND o.kind='observation'
    AND f.attribution_source IN ('submission','user','exchange') AND known_at_ms<=?3
    AND (f.attribution_source<>'user' OR a.id IS NOT NULL)`,
});

type FillRow = Record<string, SQLOutputValue>;
const simulator_fill_events = z.object({ order_id: z.int().positive(), fills: found_history.shape.fills });
const native_fill_source = /^hyperliquid:(?:(mainnet|testnet|replay):)?(?:rest_fills|ws_fills)$/;

function get_simulator_fill_trade(row: FillRow, item: FillRow) {
  const request = submission.safeParse(JSON.parse(String(item.request_json))).data;
  if (!request?.trade || request.account_id !== `sim-${row.account_id}` || request.client_order_id !== item.client_order_id) return;
  const content: unknown = JSON.parse(String(row.fill_json));
  const history = row.source === "simulator:history" ? found_history.safeParse(content).data : undefined;
  const events = row.source === "simulator:fill_events" ? simulator_fill_events.safeParse(content).data : undefined;
  if (history && (history.order.client_order_id !== request.client_order_id || history.order.account_id !== request.account_id
    || history.observed_at_ms !== row.observed_at || history.order.accepted_at_ms > Number(row.executed_at))) return;
  if (String(history?.order.order_id ?? events?.order_id) !== row.exchange_order_id) return;
  const captured = (history?.fills ?? events?.fills)?.filter(fill => fill.fill_id === row.exchange_fill_id);
  if (captured?.length === 1 && captured[0]?.price === row.price && captured[0]?.quantity === row.quantity
    && captured[0]?.executed_at_ms === row.executed_at) return request.trade;
}

function is_native_fill_from_place(row: FillRow, item: FillRow, intent: Extract<z.infer<typeof order_intent>, { action: "place" }>) {
  const content: unknown = JSON.parse(String(item.request_json));
  if (row.network === "replay") {
    const replay = replay_request.safeParse(content).data;
    return replay?.operation_key === "place" && replay.account.account_ref === row.account_id
      && replay.asset.coin === intent.market && replay.client_order_id === item.client_order_id && row.order_role === null;
  }
  const request = testnet_request.safeParse(content).data;
  if (request?.operation_key !== "place") return false;
  const [parent] = request.orders;
  return request.scope.account_id === row.account_id && request.scope.network.toUpperCase() === row.network
    && request.read_revision === row.grant_revision && request.market === intent.market && parent?.side === intent.side
    && parent.reduce_only === (intent.position_effect === "reduce") && parent.cloid === item.client_order_id
    && row.order_role === "parent" && row.order_client_id === parent.cloid;
}

function list_review_fills({ db, session, grants, cutoff, timeline }: Review, episodes: Set<string>, target?:
  { fill_ref: string } | { order_ref: string }) {
  const attribution = db.prepare(`SELECT id,source,scope_json->>'episode_ref' episode_ref,
    scope_json->>'binding_ref' binding_ref,content_json->>'fill_ref' fill_ref,
    content_json->>'order_ref' order_ref,content_json->>'$.fact.fill_ref' user_fill_ref,
    content_json->>'$.target.episode_ref' user_episode_ref,
    max(created_at,coalesce(observed_at,0)) known_at_ms FROM context_records
    WHERE id=? AND session_id=? AND kind='attribution' AND (account_id IS NULL OR id=?) AND known_at_ms<=?`);
  const placement = db.prepare(`SELECT i.id item_ref,i.proposal_id,i.approved_view_id,d.id decision_ref,i.intent_json,
    t.request_json,t.client_order_id,t.binding_id
    FROM order_attempts t JOIN proposal_items i ON i.id=t.item_id AND i.kind='order'
    JOIN proposal_decisions d ON d.id=i.approval_decision_id AND d.view_id=i.approved_view_id
      AND d.action='approve' AND d.outcome='accepted'
    WHERE t.id=? AND t.session_id=? AND t.account_id=? AND t.operation_key='place' AND d.created_at<=t.sent_at AND t.sent_at<=?`);
  const filter = target ? `AND ${"fill_ref" in target ? "f.id" : "p.id"}=?4` : "";
  const rows = db.prepare(`${review_fills} ${filter} ORDER BY f.executed_at,f.id`);
  for (const row of (target ? rows.all(session, grants, cutoff, "fill_ref" in target ? target.fill_ref : target.order_ref)
    : rows.all(session, grants, cutoff))) {
    const refs: Record<string, string> = { fill_ref: String(row.fill_ref), record_ref: String(row.source_ref) };
    const proof = attribution.get(row.attribution_record_id!, session, row.user_attribution!, cutoff);
    if (row.attribution_source === "user" && (!proof || (proof.user_fill_ref !== null && proof.user_fill_ref !== row.fill_ref))) continue;
    if (typeof row.observed_at !== "number" || Number(row.executed_at) > row.observed_at
      || row.observed_at > Number(row.observation_created)) continue;
    const source = String(row.source);
    const [native_source, source_network] = native_fill_source.exec(source) ?? [];
    const evidence = row.exchange_namespace === "perp" ? fill_fact.safeParse(JSON.parse(String(row.fill_json))).data : undefined;
    if (row.exchange_namespace === "perp" && (!native_source || (source_network && source_network !== String(row.network).toLowerCase())
      || !evidence || evidence.account_id !== row.account_id || evidence.exchange_fill_id !== row.exchange_fill_id
      || evidence.executed_at !== row.executed_at || evidence.price !== row.price || evidence.quantity !== row.quantity
      || evidence.fee !== row.fee || evidence.fee_asset !== row.fee_asset)) continue;
    const simulated = row.demo || row.exchange_namespace === "simulator" || row.network === "TESTNET" || row.network === "replay";
    const mode = simulated ? "simulated" : evidence && row.network === "MAINNET" ? "mainnet" : "unknown";
    const order_matches = row.order_session === session && row.order_namespace === row.exchange_namespace
      && (evidence ? evidence.exchange_order_id === row.exchange_order_id : row.simulator_submission === 1);
    const item = order_matches && row.attribution_source === "submission" && row.order_attribution === "submission"
      && row.parent_order_id === null && row.observation_attempt === row.attempt_id
      ? placement.get(row.attempt_id!, session, row.account_id!, row.executed_at!) : undefined;
    const intent = item && order_intent.safeParse(JSON.parse(String(item.intent_json))).data;
    const trade = item && row.simulator_submission === 1 ? get_simulator_fill_trade(row, item) : undefined;
    const market = evidence?.market ?? trade?.market ?? null;
    const side = evidence?.side ?? trade?.side ?? null;
    const verified = item && intent?.action === "place" && item.binding_id === row.observation_binding
      && intent.binding_ref === item.binding_id && intent.account_ref === row.account_id && market === intent.market && side === intent.side
      && (evidence ? is_native_fill_from_place(row, item, intent) : trade?.position_effect === intent.position_effect);
    const episode_proof = proof?.source === "episode:participation" && verified && proof.fill_ref === row.fill_ref
      && proof.order_ref === row.order_ref && proof.binding_ref === item.binding_id && proof.episode_ref === row.episode_id
      || proof?.source === "user" && proof.user_fill_ref === row.fill_ref && proof.user_episode_ref === row.episode_id;
    const episode_ref = episode_proof && typeof row.episode_id === "string" && episodes.has(row.episode_id) ? row.episode_id : null;
    if (proof && (episode_proof || row.attribution_source === "user")) refs.attribution_record_ref = String(proof.id);
    if (verified || (evidence && order_matches && row.order_attribution !== "submission" && Number(row.order_recorded) <= cutoff)) {
      refs.order_ref = String(row.order_ref);
    }
    let planned_quantity: string | null = null;
    let deviation = "unknown";
    let adverse_limit_delta: string | null = null;
    let limit_price: string | null = null;
    if (verified) {
      Object.assign(refs, { attempt_ref: row.attempt_id, item_ref: item.item_ref, proposal_ref: item.proposal_id,
        view_ref: item.approved_view_id, decision_ref: item.decision_ref });
      if (intent.quantity.kind === "absolute" && intent.quantity.unit === "base") planned_quantity = intent.quantity.quantity;
      const method = intent.method.kind === "trigger" ? intent.method.execution : intent.method;
      if (method.kind === "limit") {
        limit_price = method.price;
        adverse_limit_delta = get_adverse_limit_delta(intent.side, String(row.price), limit_price);
        deviation = new Amount(adverse_limit_delta).gt(0) ? "outside_limit" : "within_limit";
      }
    }
    const label = simulated ? "模拟成交" : mode === "mainnet" ? "主网成交记录" : "成交来源待核实";
    timeline.push({ kind: "fill", episode_ref, refs, at_ms: Number(row.executed_at),
      known_at_ms: Math.max(Number(row.known_at_ms), refs.attribution_record_ref ? Number(proof?.known_at_ms) : 0),
      text: `${label} ${market ?? "品种未知"} ${side ?? "方向未知"} ${row.quantity} @ ${row.price} · ${deviation === "unknown" ? "价格偏差未知" : deviation === "within_limit" ? "符合限价" : "超出限价"}`,
      price: row.price, quantity: row.quantity, fee: row.fee, fee_asset: row.fee_asset, market, side, mode, source,
      deviation, limit_price, adverse_limit_delta, planned_quantity, revision: row.revision, attribution_source: row.attribution_source,
      submitted_parent: Boolean(verified) });
  }
}

// Absolute order amounts have up to 64 integer and 64 fractional digits.
const Amount = Decimal.clone({ precision: 160 });
export function get_adverse_limit_delta(side: "buy" | "sell", price: string, limit: string) {
  return (side === "buy" ? new Amount(price).minus(limit) : new Amount(limit).minus(price)).toFixed();
}

function add_visible_quantity_deltas(timeline: Entry[], approved_order_target?: string | null) {
  const totals = new Map<string, Decimal>();
  for (const entry of timeline) {
    const item = entry.refs.item_ref;
    const planned = approved_order_target === undefined ? entry.planned_quantity : approved_order_target;
    if (entry.kind !== "fill" || !item || typeof planned !== "string"
      || typeof entry.quantity !== "string" || !/^\d{1,64}(\.\d{1,64})?$/.test(entry.quantity)) continue;
    // A session-wide review must match the episode link. Replay is scoped to one approved parent order.
    const key = `${approved_order_target === undefined ? entry.episode_ref : ""}:${entry.refs.order_ref}:${item}:${entry.attribution_source}`;
    const total = (totals.get(key) ?? new Amount(0)).plus(entry.quantity);
    totals.set(key, total);
    entry.planned_quantity = planned;
    entry.visible_quantity = total.toFixed();
    entry.quantity_delta = total.minus(planned).toFixed();
    entry.text += ` · 可见累计 ${entry.visible_quantity} / 计划 ${planned}，差额 ${entry.quantity_delta}`;
  }
}

const sealed_account_basis = z.object({ items: z.array(z.object({ item_ref: z.uuid(), generation: z.int().positive(),
  account_observation: execution_observation_ref.nullish() })) });

function get_replay_account_check(db: DatabaseSync, session_ref: string, item_ref: string,
  { account_ref, binding_ref, market }: Extract<z.infer<typeof order_intent>, { action: "place" }>, basis_json: string, sealed_at: number) {
  const basis = sealed_account_basis.safeParse(JSON.parse(basis_json)).data?.items.find(item => item.item_ref === item_ref);
  if (!basis?.account_observation) return;
  const saved = get_execution_observation(db, { account_ref, binding_ref, session_ref, generation: basis.generation },
    { kind: "pinned", reference: basis.account_observation });
  if (saved.kind !== "observation" || saved.source.observed_at > saved.source.created_at || saved.source.created_at > sealed_at) return;
  return { source: "synthetic", ...saved.source, margin: saved.facts.margin.value,
    positions: parse_market_positions(saved.facts.positions, market) ?? null, frozen: saved.facts.execution.frozen,
    combination: saved.facts.execution.combination };
}

function list_review_proposals({ db, session, grants, cutoff, timeline }: Review, episodes: Set<string>,
  target?: { item_ref: string; view_ref: string }) {
  const readable_accounts = z.record(z.string(), z.number().nullable()).parse(JSON.parse(grants));
  const rows = db.prepare(`SELECT i.id,i.kind,i.proposal_id,i.episode_id,i.intent_json,v.id view_ref,v.sealed_at,v.revision,
    d.id decision_ref,d.action,d.outcome,d.created_at,e.id event_ref,origin.id proposed_event_ref,
    source.id source_event_ref,v.calculation_basis_json,
    v.calculation_basis_json->>'$.expires_at' expires_at,
    v.calculation_basis_json->>'$.simulation' simulation
    FROM proposal_items i JOIN proposal_view_items m ON m.item_id=i.id
    JOIN proposal_views v ON v.id=m.view_id AND v.sealed_at<=?2
    LEFT JOIN inbox_events origin ON origin.id=v.calculation_basis_json->>'$.input_ref' AND origin.received_at<=v.sealed_at
      AND origin.scope_id=(SELECT id FROM conversation_scopes WHERE session_id=?1)
    LEFT JOIN inbox_events source ON source.scope_id=(SELECT id FROM conversation_scopes WHERE session_id=?1)
      AND source.received_at<=i.created_at AND source.id=(SELECT first.calculation_basis_json->>'$.input_ref'
        FROM proposal_view_items member JOIN proposal_views first ON first.id=member.view_id
        WHERE member.item_id=i.id AND first.sealed_at<=v.sealed_at ORDER BY first.revision LIMIT 1)
    LEFT JOIN proposal_decision_items x ON x.item_id=i.id AND x.view_id=v.id
    LEFT JOIN proposal_decisions d ON d.id=x.decision_id AND d.created_at<=?2
    LEFT JOIN inbox_events e ON e.id=d.input_id AND e.received_at<=?2
      AND e.scope_id=(SELECT id FROM conversation_scopes WHERE session_id=?1)
    WHERE i.session_id=?1 AND i.created_at<=?2 AND (?3 IS NULL OR (i.id=?3 AND v.id=?4))
    ORDER BY v.sealed_at,v.revision,v.id,m.ordinal,d.created_at,d.rowid`).all(session, cutoff, target?.item_ref ?? null, target?.view_ref ?? null);
  const seen = new Set<string>();
  for (const row of rows) {
    const refs = { item_ref: String(row.id), proposal_ref: String(row.proposal_id), view_ref: String(row.view_ref) };
    const episode_ref = typeof row.episode_id === "string" && episodes.has(row.episode_id) ? row.episode_id : null;
    const mode = row.simulation === 1 ? "simulated" : "unknown";
    const label = mode === "simulated" ? "模拟 · " : "";
    const key = `${row.view_ref}:${row.id}`;
    if (!seen.has(key)) {
      seen.add(key);
      const intent = row.kind === "order" ? order_intent.safeParse(JSON.parse(String(row.intent_json))).data : undefined;
      const plan = intent?.action === "place" ? { system_version_ref: intent.system_version_ref,
        market: intent.market, side: intent.side, position_effect: intent.position_effect,
        quantity: intent.quantity, method: intent.method, protections: intent.protections, account_impact: intent.account_impact,
        ...(intent.decision_plan && { decision_plan: intent.decision_plan }) } : null;
      const position_basis = intent?.action === "place" && readable_accounts[intent.account_ref] === null
        && (target || intent.position_effect === "reduce" || intent.decision_plan)
        ? get_order_position_basis(db, session, String(row.id), intent, String(row.calculation_basis_json), Number(row.sealed_at)) : null;
      const account_check = target && intent?.action === "place" && readable_accounts[intent.account_ref] === null
        ? get_replay_account_check(db, session, target.item_ref, intent, String(row.calculation_basis_json), Number(row.sealed_at)) : undefined;
      const arrangement = row.kind === "arrangement" ? z.object({ judgment: z.string(), capital: z.string(), risk: z.string() })
        .safeParse(JSON.parse(String(row.intent_json))).data : undefined;
      const size = plan?.quantity;
      const text = plan && size ? `${plan.market} ${plan.side} ${size.kind === "absolute" ? `${size.quantity} ${size.unit}` : `比例 ${size.ratio}`} · ${plan.account_impact}`
        : arrangement ? Object.values(arrangement).join("\n")
        : intent?.action === "cancel" ? `撤单 · ${intent.reason}` : `提案 · ${row.kind}`;
      timeline.push({ kind: "proposal", episode_ref, mode, text: label + text, plan, item_kind: row.kind,
        refs: { ...refs, ...(row.proposed_event_ref && { event_ref: String(row.proposed_event_ref) }),
          ...(row.source_event_ref && { source_event_ref: String(row.source_event_ref) }) },
        view_revision: row.revision, approval_expires_at_ms: row.expires_at, position_basis, ...(account_check && { account_check }),
        at_ms: Number(row.sealed_at), known_at_ms: Number(row.sealed_at) });
    }
    if (!row.decision_ref) continue;
    const action = row.action === "approve" ? "批准" : row.action === "reject" ? "拒绝" : "暂缓";
    timeline.push({ kind: "decision", episode_ref, action: row.action, outcome: row.outcome, item_kind: row.kind,
      mode, text: `${label}${row.kind} · ${action}${row.outcome === "accepted" ? "已受理" : "未受理"}`,
      refs: { ...refs, decision_ref: String(row.decision_ref), ...(row.event_ref && { event_ref: String(row.event_ref) }) },
      at_ms: Number(row.created_at), known_at_ms: Number(row.created_at) });
  }
}

function build_decision_review(db: DatabaseSync, { session_ref, episode_ref, as_of_ms }: z.infer<typeof request>, scope: "full" | "entries") {
  if (!can_read_client_session(db, session_ref)) return null;
  const review: Review = { db, session: session_ref, cutoff: as_of_ms ?? Number.MAX_SAFE_INTEGER,
    grants: get_episode_history_grants(db, session_ref), timeline: [] };
  const rounds = list_review_episodes(review);
  const ids = new Set<string>(rounds.map(round => round.episode_ref));
  if (episode_ref && !ids.has(episode_ref)) return null;
  const versions = list_review_versions(review, new Set(rounds.map(round => round.pinned_version_ref)));
  list_review_dialogue(review, scope);
  list_review_records(review, ids);
  list_review_proposals(review, ids);
  list_review_fills(review, ids);
  const episodes = rounds.filter(round => !episode_ref || episode_ref === round.episode_ref).map(round => ({
    ...round, system_version: versions.get(round.pinned_version_ref) ?? null,
  }));
  const linked = new Map<string, Set<string>>();
  for (const { kind, episode_ref, refs } of review.timeline) {
    if (kind !== "fill" || !episode_ref || !refs.item_ref) continue;
    const targets = linked.get(refs.item_ref) ?? new Set<string>();
    targets.add(episode_ref);
    linked.set(refs.item_ref, targets);
  }
  // Follow the sealed view's source and its explicit chart citation.
  const chart_citations = new Map(review.timeline.flatMap(({ kind, role, refs }) =>
    kind === "discussion" && role === "user" && refs.event_ref && refs.chart_source_ref ? [[refs.event_ref, refs.chart_source_ref]] : []));
  const events = new Map<string, Set<string>>();
  const version_items = new Set<string>();
  for (const entry of review.timeline) {
    const { item_ref, event_ref, version_ref } = entry.refs;
    if (entry.kind === "system_version" && item_ref && version_ref === episodes[0]?.pinned_version_ref) version_items.add(item_ref);
    if (entry.kind !== "proposal" && entry.kind !== "decision") continue;
    const targets = entry.episode_ref ? [entry.episode_ref] : [...(linked.get(item_ref!) ?? [])];
    if (targets.length === 1) entry.episode_ref = targets[0]!;
    const source = entry.refs.source_event_ref;
    for (const source_ref of [event_ref, source, source && chart_citations.get(source)]) {
      if (!source_ref) continue;
      const related = events.get(source_ref) ?? new Set<string>();
      for (const target of targets) related.add(target);
      events.set(source_ref, related);
    }
  }
  review.timeline.sort((a, b) => a.known_at_ms - b.known_at_ms || a.at_ms - b.at_ms);
  const { reviews, terminal_orders } = list_order_reviews(db, session_ref, review.grants, review.cutoff, review.timeline, episode_ref);
  const order_item_reviews = list_order_item_reviews(db, session_ref, review.grants, review.cutoff, review.timeline,
    reviews, terminal_orders, episode_ref);
  const order_reviews = reviews.filter(row => !episode_ref || row.executions.some(fill => fill.episode_ref === episode_ref));
  const related_items = new Set(order_item_reviews.map(row => row.refs.item_ref));
  const related_events = new Set(order_item_reviews.flatMap(({ refs }) => [refs.event_ref, refs.source_event_ref,
    refs.source_event_ref && chart_citations.get(refs.source_event_ref)]));
  const timeline = review.timeline.filter(entry => {
    if (entry.kind === "fill" || entry.episode_ref) return !episode_ref || entry.episode_ref === episode_ref;
    const { item_ref, event_ref, version_ref } = entry.refs;
    if ((item_ref && related_items.has(item_ref)) || (event_ref && related_events.has(event_ref))) return true;
    const targets = item_ref ? linked.get(item_ref) : event_ref ? events.get(event_ref) : undefined;
    if (targets?.size === 1) entry.episode_ref = [...targets][0]!;
    return !episode_ref || targets?.has(episode_ref) || (item_ref && version_items.has(item_ref))
      || version_ref === episodes[0]?.pinned_version_ref;
  });
  add_visible_quantity_deltas(timeline);
  const observed = new Set(timeline.map(entry => entry.kind));
  const unknown = (["system_version", "basis", "discussion", "proposal", "decision", "fill"] as const)
    .filter(kind => !observed.has(kind));
  return { session_ref, as_of_ms: as_of_ms ?? null, episodes, timeline, unknown, order_reviews, order_item_reviews };
}

const replay_target = z.strictObject({ fill_ref: z.uuid(), reveal: z.boolean(), input_ref: z.uuid() });
const fill_approval = z.object({ account_ref: z.string(), binding_ref: z.uuid(), order_ref: z.uuid(), item_ref: z.uuid(),
  view_ref: z.uuid(), decision_ref: z.uuid(), approved_at: z.int().nonnegative() });

function build_fill_decision_review(db: DatabaseSync, session: string, cutoff: number, { fill_ref, reveal, input_ref }: z.infer<typeof replay_target>) {
  if (!can_read_client_session(db, session)) return null;
  if (!db.prepare(`SELECT 1 FROM inbox_events e JOIN conversation_scopes c ON c.id=e.scope_id AND c.kind='session'
    WHERE c.session_id=:session AND e.id=:input_ref AND e.received_at=:cutoff
      AND ${client_dialogue_input} AND ${review_input_readable} AND e.payload_json->>'$.text'=:command`)
    .get({ session, input_ref, cutoff, principal: client_principal, command: `${reveal ? "揭晓成交" : "回放成交"} ${fill_ref}` })) return null;
  const anchor = fill_approval.safeParse(db.prepare(`SELECT f.account_id account_ref,t.binding_id binding_ref,p.id order_ref,
    i.id item_ref,i.approved_view_id view_ref,d.id decision_ref,d.created_at approved_at
    FROM fills f JOIN orders p ON p.id=f.order_id AND p.origin_session_id=f.origin_session_id AND p.account_id=f.account_id
    JOIN order_attempts t ON t.id=p.attempt_id AND t.session_id=f.origin_session_id AND t.account_id=f.account_id
    JOIN account_bindings b ON b.id=t.binding_id AND b.session_id=t.session_id AND b.account_id=t.account_id
      AND t.sent_at>=b.opened_at AND (b.closed_at IS NULL OR t.sent_at<=b.closed_at)
    JOIN proposal_items i ON i.id=t.item_id AND i.session_id=t.session_id AND i.kind='order'
    JOIN proposal_decisions d ON d.id=i.approval_decision_id AND d.view_id=i.approved_view_id
      AND d.action='approve' AND d.outcome='accepted'
    WHERE f.id=? AND f.origin_session_id=? AND f.recorded_at<=?`).get(fill_ref, session, cutoff)).data;
  if (!anchor) return null;
  const { item_ref, view_ref, decision_ref, order_ref, approved_at } = anchor;
  const current: Review = { db, session, cutoff, grants: get_episode_history_grants(db, session, anchor.account_ref), timeline: [] };
  const rounds = reveal ? list_review_episodes(current, fill_ref) : [];
  const episode_ids = new Set(rounds.map(round => round.episode_ref));
  list_review_fills(current, episode_ids, reveal ? { order_ref } : { fill_ref });
  const executions = current.timeline.filter(({ refs }) => refs.item_ref === item_ref && refs.view_ref === view_ref
    && refs.decision_ref === decision_ref && refs.order_ref === order_ref);
  const selected = executions.find(entry => entry.refs.fill_ref === fill_ref);
  if (!selected) return null;

  const approval: Review = { ...current, cutoff: approved_at, timeline: [] };
  list_review_proposals(approval, new Set(), { item_ref, view_ref });
  const proposal = approval.timeline.find(entry => entry.kind === "proposal");
  const decision = approval.timeline.find(entry => entry.kind === "decision" && entry.refs.decision_ref === decision_ref);
  const plan = review_order_plan.safeParse(proposal?.plan).data;
  if (!proposal || !decision || !plan || plan.market !== selected.market || plan.side !== selected.side) return null;
  const version_ref = plan.system_version_ref;
  const versions = new Set<string>([version_ref]);
  approval.timeline = [proposal, decision];
  list_review_versions(approval, versions, { version_ref });
  const events = [proposal.refs.source_event_ref, proposal.refs.event_ref, decision.refs.event_ref].filter((ref): ref is string => !!ref);
  const read_record = create_historical_session_record_reader(db, session, input_ref);
  const withdrawn_source = db.prepare(`WITH RECURSIVE sources(id) AS (
    SELECT ?1 UNION SELECT l.target_record_id FROM sources s JOIN context_links l ON l.source_record_id=s.id
      WHERE l.target_record_id IS NOT NULL AND l.relation='derived_from' AND l.created_at<=?2
    ) SELECT 1 FROM sources s JOIN context_records r ON r.id=s.id
    JOIN inbox_events e ON e.id=r.content_json->>'$.input_ref' WHERE NOT ${review_input_readable} LIMIT 1`);
  const can_read: typeof read_record = (source, through_ms) =>
    read_record(source, through_ms) && !withdrawn_source.get(source.record_ref, through_ms);
  list_review_records(approval, new Set(), { item_ref, version_ref, event_refs: events, can_read });
  const timeline = approval.timeline;
  const episode = rounds.find(round => round.episode_ref === selected.episode_ref);
  const revealed: Review = { ...current, timeline: [] };
  if (reveal) {
    const pinned = episode?.pinned_version_ref;
    const target_version = pinned ?? version_ref;
    if (pinned) versions.add(pinned);
    const later_versions = list_review_versions(revealed, versions, { version_ref: target_version, after: approved_at });
    list_review_records(revealed, new Set(episode ? [episode.episode_ref] : []), { item_ref, version_ref,
      event_refs: events, can_read, ...(episode && { episode_ref: episode.episode_ref }) });
    const position_basis = order_position_basis.safeParse(proposal.position_basis).data ?? null;
    add_visible_quantity_deltas(executions, get_target_quantity(plan, position_basis));
    timeline.push(...revealed.timeline.filter(e => e.known_at_ms > approved_at), ...executions);
    return { session_ref: session, as_of_ms: approved_at, timeline, unknown: [], order_reviews: [], order_item_reviews: [],
      episodes: episode ? [{ ...episode, system_version: later_versions.get(target_version) ?? null }] : [] };
  }
  return { session_ref: session, as_of_ms: approved_at, timeline, unknown: [], order_reviews: [], order_item_reviews: [], episodes: [] };
}

export const get_decision_review = define_operation("read", request, (db, args) => build_decision_review(db, args, "full"));
export const get_decision_review_for_entries = define_operation("read", request.extend({ replay: replay_target.optional() }),
  (db, args) => args.replay ? build_fill_decision_review(db, args.session_ref, args.as_of_ms ?? Number.MAX_SAFE_INTEGER, args.replay)
    : build_decision_review(db, args, "entries"));

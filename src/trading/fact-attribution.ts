import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { found_history, published_order_snapshot, submission_reply } from "../adapters/exchanges/simulator/protocol.js";
import { Finance } from "../adapters/exchanges/wire.js";
import { get_current_recap_evidence } from "../context/recap-evidence.js";
import { fact_attribution_args, type SessionTool } from "../contracts/conversation.js";
import { account_observation, decimal, get_freshness, source_version } from "../contracts/facts.js";
import type { FactAttributionArgs } from "../contracts/protocols.js";
import type { SessionInput } from "../contracts/session.js";
import { parse_json_with_unique_keys } from "../contracts/strict-json.js";
import { instant } from "../contracts/watch.js";
import { get_available_read_grant_revision } from "./account-read.js";
import { has_demo_account } from "./bindings.js";
import { parse_fact_json } from "./episode-facts.js";
import { is_fresh_execution_observation, parse_market_positions } from "./synthetic-execution-facts.js";

type AttributionTool = Extract<SessionTool, { tool_name: "record_fact_attribution" }>;
type FactRef = FactAttributionArgs["fact"];
type NewEpisode = Extract<FactAttributionArgs["target"], { kind: "new_episode" }>;
const binding_row = z.object({ binding_ref: z.uuid(), generation: z.int().positive(), opened_at: instant,
  account_ref: z.string(), exchange: z.enum(["backpack", "hyperliquid"]), network: z.string(),
  credential_config_ref: z.string(), capabilities_json: z.string(), read_authorization_json: z.string() });

function get_attribution_binding(db: DatabaseSync, session_ref: string) {
  const parsed = binding_row.safeParse(db.prepare(`SELECT b.id binding_ref,b.binding_generation generation,b.opened_at,
    a.id account_ref,a.exchange,a.network,a.credential_config_ref,a.capabilities_json,a.read_authorization_json
    FROM account_bindings b JOIN accounts a ON a.id=b.account_id
    JOIN proposal_items i ON i.id=b.approval_item_id AND i.kind='account_bind' AND i.status='completed'
    JOIN proposal_decisions d ON d.id=i.approval_decision_id AND d.outcome='accepted' AND d.action='approve'
    WHERE b.session_id=? AND b.status='active' AND b.closed_at IS NULL`).get(session_ref));
  if (!parsed.success) return;
  const binding = parsed.data;
  const demo = has_demo_account(db, binding.account_ref);
  const read_grant_revision = get_available_read_grant_revision(db, binding);
  if (demo || read_grant_revision !== undefined) return { ...binding, demo, read_grant_revision };
}

type AttributionBinding = NonNullable<ReturnType<typeof get_attribution_binding>>;
const fact_row = z.object({ revision: z.int().positive(), origin_session_id: z.string().nullable(), episode_id: z.uuid().nullable(),
  attribution_source: z.enum(["submission", "user", "exchange", "unresolved"]), attribution_record_id: z.uuid().nullable(),
  attempt_id: z.string().nullable(), order_id: z.string().nullable(), order_origin: z.string().nullable(),
  observation_ref: z.uuid(), observation_revision: z.int().positive(), observation_source: z.string(),
  observation_kind: z.enum(["receipt", "observation"]), observation_session: z.string().nullable(),
  binding_ref: z.uuid().nullable(), generation: z.int().positive().nullable(), grant_revision: z.int().nonnegative().nullable(),
  observed_at: instant.nullable(), created_at: instant, recorded_at: instant,
  occurred_at: instant.nullable(), quantity: decimal.nullable(), price: decimal.nullable(), market: z.string().min(1),
  native_id: z.string().min(1), native_order_id: z.string().nullable(), content_json: z.string() });
const simulator_fills = z.object({ order_id: z.int().positive(), fills: found_history.shape.fills });

function has_simulator_fact(fact: z.infer<typeof fact_row>, ref: FactRef) {
  const content: unknown = JSON.parse(fact.content_json);
  if (ref.kind === "order") {
    if (fact.observation_source === "simulator:submission") {
      const receipt = submission_reply.safeParse(content);
      return receipt.success && receipt.data.kind === "accepted" && String(receipt.data.order_id) === fact.native_id;
    }
    const parser = fact.observation_source === "simulator:history" ? found_history
      : fact.observation_source === "simulator:order_event" ? published_order_snapshot : undefined;
    const observation = parser?.safeParse(content);
    return observation?.success === true && String(observation.data.order.order_id) === fact.native_id;
  }
  const history = fact.observation_source === "simulator:history" ? found_history.safeParse(content) : undefined;
  const events = fact.observation_source === "simulator:fill_events" ? simulator_fills.safeParse(content) : undefined;
  const observation = history?.success ? { order_id: history.data.order.order_id, fills: history.data.fills }
    : events?.success ? events.data : undefined;
  return observation !== undefined && (fact.native_order_id === null || String(observation.order_id) === fact.native_order_id)
    && observation.fills.some(fill => fill.fill_id === fact.native_id && fill.executed_at_ms === fact.occurred_at
      && fill.quantity === fact.quantity && fill.price === fact.price);
}

function get_attribution_fact(db: DatabaseSync, input: Pick<SessionInput, "session_ref" | "now">, binding: AttributionBinding, ref: FactRef) {
  const order = ref.kind === "order";
  const id = order ? ref.order_ref : ref.fill_ref;
  const native = order ? `orders f JOIN context_records r ON r.id=f.last_observation_id
    LEFT JOIN order_attempts a ON a.id=f.attempt_id` : `fills f JOIN context_records r ON r.id=f.observation_id
    LEFT JOIN orders o ON o.id=f.order_id AND o.account_id=f.account_id
    LEFT JOIN order_attempts a ON a.id=o.attempt_id`;
  const detail = order ? `f.attempt_id,NULL order_id,NULL order_origin,f.exchange_order_id native_id,NULL native_order_id,
    coalesce(f.exchange_updated_at,CASE WHEN r.source IN ('simulator:history','simulator:order_event')
      AND CAST(json_extract(r.content_json,'$.order.order_id') AS TEXT)=f.exchange_order_id
      THEN json_extract(r.content_json,'$.order.accepted_at_ms') END) occurred_at`
    : `o.attempt_id,f.order_id,o.origin_session_id order_origin,f.exchange_fill_id native_id,o.exchange_order_id native_order_id,
      f.executed_at occurred_at`;
  const parsed = fact_row.safeParse(db.prepare(`SELECT f.revision,f.origin_session_id,f.episode_id,f.attribution_source,f.attribution_record_id,
    ${detail},f.quantity,f.price,f.recorded_at,
    coalesce(json_extract(a.request_json,'$.trade.market'),f.exchange_namespace) market,
    r.id observation_ref,r.revision observation_revision,r.source observation_source,r.kind observation_kind,
    r.session_id observation_session,r.observed_at,r.created_at,r.content_json,
    coalesce(a.binding_id,json_extract(r.scope_json,'$.binding_ref')) binding_ref,
    coalesce(b.binding_generation,json_extract(r.scope_json,'$.binding_generation'),json_extract(r.scope_json,'$.generation')) generation,
    json_extract(r.scope_json,'$.read_grant_revision') grant_revision
    FROM ${native} LEFT JOIN account_bindings b ON b.id=a.binding_id
    LEFT JOIN context_records prior ON prior.id=f.attribution_record_id
    WHERE f.id=:id AND f.account_id=:account AND r.account_id=f.account_id
      AND (prior.session_id IS NULL OR prior.session_id=:session) AND (prior.account_id IS NULL OR prior.account_id=:account)
      AND (prior.source IS NOT 'user' OR (prior.scope_json->>'binding_ref'=:binding AND prior.scope_json->>'generation'=:generation))
      AND NOT EXISTS (SELECT 1 FROM context_records n WHERE n.supersedes_id=r.id)
      AND (a.id IS NULL OR (r.session_id=a.session_id AND r.scope_json->>'attempt_ref'=a.id
        AND r.scope_json->>'client_order_id'=a.client_order_id AND r.scope_json->>'binding_ref'=a.binding_id
        AND r.scope_json->>'binding_generation'=b.binding_generation))
      AND (r.scope_json->>'generation' IS NULL OR r.scope_json->>'binding_generation' IS NULL
        OR r.scope_json->>'generation'=r.scope_json->>'binding_generation')`)
    .get({ id, account: binding.account_ref, session: input.session_ref, binding: binding.binding_ref, generation: binding.generation }));
  if (!parsed.success) return;
  const fact = parsed.data;
  const { session_ref, now } = input;
  const origin_is_foreign = [fact.origin_session_id, fact.order_origin, fact.observation_session]
    .some(session => session !== null && session !== session_ref);
  const native_source = fact.observation_source.startsWith(binding.demo ? "simulator:" : `${binding.exchange}:`);
  if (origin_is_foreign || !native_source || fact.created_at > now || fact.recorded_at > now
    || (fact.observation_kind === "receipt" && (!order || fact.attempt_id === null))
    || (fact.occurred_at !== null && (fact.occurred_at > fact.recorded_at
      || (fact.observed_at !== null && fact.occurred_at > fact.observed_at)))
    || (!order && (!fact.quantity || !fact.price || !new Finance(fact.quantity).gt(0) || !new Finance(fact.price).gt(0)))) return;
  if ((binding.demo && !has_simulator_fact(fact, ref))
    || (fact.grant_revision !== null && fact.grant_revision !== binding.read_grant_revision)) return;
  if (fact.binding_ref !== null || fact.generation !== null) {
    if (fact.binding_ref !== binding.binding_ref || fact.generation !== binding.generation) return;
  } else if (db.prepare(`SELECT 1 FROM account_bindings WHERE account_id=? AND session_id<>?
    AND opened_at<=? AND (closed_at IS NULL OR closed_at>=?)`)
    .get(binding.account_ref, session_ref, fact.occurred_at ?? fact.recorded_at, fact.occurred_at ?? fact.recorded_at)) return;
  if (order && db.prepare(`SELECT 1 FROM fills WHERE order_id=? AND account_id=?
    AND origin_session_id IS NOT NULL AND origin_session_id<>?`).get(id, binding.account_ref, session_ref)) return;
  return { ...fact, id };
}

type AttributionFact = NonNullable<ReturnType<typeof get_attribution_fact>>;
const participation_row = z.object({ observed_at: instant, created_at: instant, content_json: z.string() });
const observed_account = z.object({ data: account_observation, conflict: z.literal(false) });

function get_participation_observation(db: DatabaseSync, input: SessionInput, binding: AttributionBinding,
  fact: AttributionFact, start: NewEpisode["start"]) {
  if (start.fact.kind !== "participation_observation") return;
  const { record_ref, revision } = start.fact.source;
  const scope = `r.session_id=:session AND r.account_id=:account AND r.kind='observation' AND r.source=:source
    AND json_extract(r.scope_json,'$.binding_ref')=:binding AND json_extract(r.scope_json,'$.generation')=:generation
    AND json_extract(r.scope_json,'$.read_grant_revision') IS :grant`;
  const parsed = participation_row.safeParse(db.prepare(`SELECT r.observed_at,r.created_at,r.content_json FROM context_records r
    WHERE ${scope} AND r.id=:record AND r.revision=:revision
    AND NOT EXISTS (SELECT 1 FROM context_records n WHERE n.supersedes_id=r.id)
    AND r.id=(SELECT r.id FROM context_records r WHERE ${scope} ORDER BY r.observed_at DESC,r.rowid DESC LIMIT 1)`)
    .get({ session: input.session_ref, account: binding.account_ref, source: binding.demo ? "synthetic" : `${binding.exchange}:${binding.network}:account`,
      binding: binding.binding_ref, generation: binding.generation, grant: binding.read_grant_revision ?? null,
      record: record_ref, revision }));
  if (!parsed.success || !is_fresh_execution_observation(parsed.data, input.now)
    || parsed.data.observed_at !== start.started_at_ms || start.started_at_ms < binding.opened_at) return;
  const raw: unknown = JSON.parse(parsed.data.content_json);
  if (binding.demo) {
    const content = z.object({ positions: z.unknown() }).safeParse(raw);
    if (content.success && parse_market_positions(content.data.positions, fact.market)?.some(position => new Finance(position.quantity).gt(0))) {
      return record_ref;
    }
  } else {
    const snapshot = observed_account.safeParse(raw);
    if (snapshot.success && snapshot.data.data.observed_at_ms === start.started_at_ms
      && get_freshness(snapshot.data.data.source_time_us, start.started_at_ms, input.now) === "current") {
      const { positions } = snapshot.data.data;
      if (positions.kind === "known" && positions.value.some(position => position.market === fact.market
        && new Finance(position.quantity).gt(0))) return record_ref;
    }
  }
}

const frozen_closure = z.object({ participation: z.array(source_version) });

function get_previous_closure(db: DatabaseSync, input: SessionInput, binding: AttributionBinding, target: NewEpisode) {
  const { session_ref, now } = input;
  if (db.prepare("SELECT 1 FROM trading_episodes WHERE session_id=? AND status='ongoing'").get(session_ref)) return;
  const latest = db.prepare(`SELECT e.id,e.finished_at,r.id closure_ref,r.revision,r.source,r.content_json FROM trading_episodes e
    LEFT JOIN context_records p ON p.id=e.attribution_record_id AND p.session_id=e.session_id AND p.source='core'
    LEFT JOIN context_records r ON r.id=e.closure_record_id AND r.session_id=e.session_id AND r.created_at<=?
      AND (r.account_id IS NULL OR r.account_id=?) AND NOT EXISTS (SELECT 1 FROM context_records n WHERE n.supersedes_id=r.id)
      AND ((r.source='core' AND r.kind='observation' AND p.id IS NOT NULL) OR
        (r.source='episode:closure' AND r.kind='attribution' AND r.observed_at=e.finished_at))
    WHERE e.session_id=? AND e.status='ended' ORDER BY e.finished_at DESC,e.started_at DESC,e.rowid DESC LIMIT 1`)
    .get(now, binding.account_ref, session_ref);
  if (target.previous.kind === "first_episode") return latest ? undefined : null;
  const { episode_ref, closure } = target.previous;
  if (latest?.id !== episode_ref || typeof latest.finished_at !== "number" || latest.finished_at >= target.start.started_at_ms
    || latest.closure_ref !== closure.record_ref || latest.revision !== closure.revision) return;
  if (latest.source === "core") return closure.record_ref;
  if (typeof latest.content_json !== "string") return;
  const frozen = frozen_closure.safeParse(parse_fact_json(latest.content_json));
  if (frozen.success && get_current_recap_evidence(db, { session_ref, episode_ref, sources: [closure, ...frozen.data.participation] })) {
    return closure.record_ref;
  }
}

function get_new_episode_sources(db: DatabaseSync, input: SessionInput, binding: AttributionBinding,
  fact: AttributionFact, ref: FactRef, target: NewEpisode) {
  const { started_at_ms, fact: start } = target.start;
  if (target.system_version_ref !== input.version_ref || started_at_ms > input.now
    || !db.prepare("SELECT 1 FROM system_versions WHERE id=? AND system_id=? AND created_at<=?")
      .get(target.system_version_ref, input.system_ref, started_at_ms)) return;
  const closure = get_previous_closure(db, input, binding, target);
  if (closure === undefined) return;
  if (start.kind === "fill") {
    const participation = ref.kind === "fill" && ref.fill_ref === start.fill_ref ? fact : get_attribution_fact(db, input, binding, start);
    if (!participation || (ref.kind === "fill" ? ref.fill_ref !== start.fill_ref : participation.order_id !== ref.order_ref)
      || participation.occurred_at !== started_at_ms) return;
    return { participation: participation.observation_ref, closure };
  }
  const participation = get_participation_observation(db, input, binding, fact, target.start);
  if (participation && fact.occurred_at !== null && fact.occurred_at >= started_at_ms) return { participation, closure };
}

const attribution_command = /^\/attribute(?=\s|$)/u;
export function is_fact_attribution_input(text: unknown): text is string {
  return typeof text === "string" && attribution_command.test(text.trimStart());
}

function has_attribution_intent(db: DatabaseSync, input: SessionInput, { args, host }: AttributionTool) {
  const row = db.prepare(`SELECT json_extract(e.payload_json,'$.text') text FROM inbox_events e
    WHERE e.id=? AND e.run_id=? AND e.scope_id=? AND e.kind='user_message' AND e.principal_json IS NOT NULL
      AND e.semantic_status='pending' AND e.received_at<=?
      AND NOT EXISTS (SELECT 1 FROM inbox_events later WHERE later.scope_id=e.scope_id AND later.seq>e.seq
        AND later.kind='user_message' AND later.semantic_status IN ('pending','needs_clarification'))`)
    .get(input.input_ref, host.run_ref, input.scope_ref, input.now);
  const directive = is_fact_attribution_input(row?.text) ? row.text.trim().replace(attribution_command, "").trimStart() : undefined;
  if (!directive) return false;
  try {
    const requested = fact_attribution_args.safeParse(parse_json_with_unique_keys(directive));
    return requested.success && isDeepStrictEqual(requested.data, args);
  } catch { return false; }
}

const attribution_receipt_target = z.discriminatedUnion("kind", [z.strictObject({ kind: z.literal("unresolved") }),
  z.strictObject({ kind: z.literal("episode"), episode_ref: z.uuid(), disposition: z.enum(["created", "existing"]) })]);
const attribution_receipt = z.strictObject({ fact: fact_attribution_args.shape.fact, target: attribution_receipt_target,
  input_ref: z.uuid(), attribution_record_ref: z.uuid(), revision: z.int().positive() });
const attribution_record_content = attribution_receipt.omit({ attribution_record_ref: true }).strip();

export function get_current_fact_attribution_receipt(db: DatabaseSync, session_ref: string, input_ref: string,
  tool_call_ref: string, value: unknown) {
  const parsed = attribution_receipt.safeParse(value);
  const binding = get_attribution_binding(db, session_ref);
  if (!parsed.success || parsed.data.input_ref !== input_ref || !binding) return;
  const receipt = parsed.data;
  const fact = get_attribution_fact(db, { session_ref, now: Date.now() }, binding, receipt.fact);
  const episode_ref = receipt.target.kind === "episode" ? receipt.target.episode_ref : null;
  if (!fact || fact.revision !== receipt.revision || fact.attribution_record_id !== receipt.attribution_record_ref
    || fact.episode_id !== episode_ref) return;
  const row = db.prepare(`SELECT r.content_json FROM context_records r WHERE r.id=? AND r.kind='attribution' AND r.source='user'
    AND r.session_id=? AND r.account_id=? AND r.scope_json->>'$.binding_ref'=? AND r.scope_json->>'$.generation'=?
    AND r.scope_json->>'$.read_grant_revision' IS ? AND r.content_json->>'$.tool_call_ref'=?
    AND NOT EXISTS (SELECT 1 FROM context_records n WHERE n.supersedes_id=r.id)
    AND NOT EXISTS (SELECT 1 FROM context_links l JOIN context_records n ON n.supersedes_id=l.target_record_id
      WHERE l.source_record_id=r.id AND l.relation='derived_from')`)
    .get(receipt.attribution_record_ref, session_ref, binding.account_ref, binding.binding_ref, binding.generation,
      binding.read_grant_revision ?? null, tool_call_ref);
  if (typeof row?.content_json !== "string") return;
  const saved = attribution_record_content.safeParse(JSON.parse(row.content_json));
  if (!saved.success || !isDeepStrictEqual(saved.data, { fact: receipt.fact, target: receipt.target, input_ref, revision: receipt.revision })) return;
  if (receipt.target.kind === "episode" && !db.prepare(`SELECT 1 FROM trading_episodes WHERE id=? AND session_id=?
    AND (?='existing' OR attribution_record_id=?)`).get(receipt.target.episode_ref, session_ref,
    receipt.target.disposition, receipt.attribution_record_ref)) return;
  return receipt;
}

export function list_attribution_facts(db: DatabaseSync, input: Pick<SessionInput, "session_ref" | "now">) {
  const binding = get_attribution_binding(db, input.session_ref);
  if (!binding) return [];
  return db.prepare(`SELECT id,'order' kind,recorded_at FROM orders WHERE account_id=?
    UNION ALL SELECT id,'fill',recorded_at FROM fills WHERE account_id=? ORDER BY recorded_at DESC LIMIT 24`)
    .all(binding.account_ref, binding.account_ref).flatMap(row => {
      const ref = fact_attribution_args.shape.fact.safeParse(row.kind === "fill"
        ? { kind: "fill", fill_ref: row.id } : { kind: "order", order_ref: row.id });
      if (!ref.success) return [];
      const fact = get_attribution_fact(db, input, binding, ref.data);
      return fact ? [{ fact: ref.data, expected_revision: fact.revision, market: fact.market, quantity: fact.quantity,
        price: fact.price, occurred_at_ms: fact.occurred_at, episode_ref: fact.episode_id, binding_ref: binding.binding_ref,
        ...(binding.read_grant_revision !== undefined && { read_grant_revision: binding.read_grant_revision }) }] : [];
    });
}

export function record_fact_attribution(db: DatabaseSync, input: SessionInput, request: AttributionTool) {
  if (input.channel !== "http" || !has_attribution_intent(db, input, request)) return null;
  return apply_fact_attribution(db, input, request);
}

// The Telegram callback binds the exact draft to its original tool call before applying it.
export function apply_fact_attribution(db: DatabaseSync, input: SessionInput,
  request: { args: FactAttributionArgs; host: { tool_call_ref: string } }) {
  const { session_ref, scope_ref, input_ref, system_ref, now } = input;
  const { fact: ref, target, expected_revision, basis } = request.args;
  const binding = get_attribution_binding(db, session_ref);
  if (!binding) return null;
  const fact = get_attribution_fact(db, input, binding, ref);
  if (!fact || fact.revision !== expected_revision) return null;
  const sources = new Set([fact.observation_ref]);
  const record_ref = randomUUID();
  let episode_ref = null;
  if (target.kind === "episode") {
    if (fact.occurred_at === null || !db.prepare(`SELECT 1 FROM trading_episodes e JOIN context_records r ON r.id=e.attribution_record_id
        AND r.session_id=e.session_id AND (r.account_id IS NULL OR r.account_id=:account)
        WHERE e.id=:episode AND e.session_id=:session AND e.started_at<=:at AND (e.finished_at IS NULL OR e.finished_at>=:at)
          AND ((r.scope_json->>'binding_ref'=:binding AND r.scope_json->>'generation'=:generation)
            OR (r.source='core' AND r.kind='observation' AND r.scope_json->>'binding_ref' IS NULL AND r.scope_json->>'generation' IS NULL))
          AND NOT EXISTS (SELECT 1 FROM context_records n WHERE n.supersedes_id=r.id)`)
        .get({ episode: target.episode_ref, session: session_ref, at: fact.occurred_at, account: binding.account_ref,
          binding: binding.binding_ref, generation: binding.generation })) return null;
    episode_ref = target.episode_ref;
  } else if (target.kind === "new_episode") {
    // An order can retain its original episode while a later fill starts another one.
    if (fact.episode_id !== null || (ref.kind === "order" && db.prepare(`SELECT 1 FROM fills
      WHERE order_id=? AND account_id=? AND episode_id IS NOT NULL LIMIT 1`).get(fact.id, binding.account_ref))) return null;
    const start = get_new_episode_sources(db, input, binding, fact, ref, target);
    if (!start) return null;
    sources.add(start.participation);
    if (start.closure) sources.add(start.closure);
    episode_ref = randomUUID();
  }
  const scope = { scope_ref, binding_ref: binding.binding_ref, generation: binding.generation, read_grant_revision: binding.read_grant_revision };
  const receipt_target = episode_ref ? { kind: "episode" as const, episode_ref,
    disposition: target.kind === "new_episode" ? "created" as const : "existing" as const } : { kind: "unresolved" as const };
  const revision = expected_revision + 1;
  const prior = { episode_ref: fact.episode_id, attribution_record_ref: fact.attribution_record_id, revision: expected_revision };
  db.prepare(`INSERT INTO context_records (id,kind,session_id,account_id,scope_json,source,revision,content_json,schema_version,created_at)
    VALUES (?,'attribution',?,?,?,'user',1,?,1,?)`).run(record_ref, session_ref, binding.account_ref, JSON.stringify(scope),
    JSON.stringify({ fact: ref, target: receipt_target, input_ref, tool_call_ref: request.host.tool_call_ref, basis, prior, revision,
      observation: { record_ref: fact.observation_ref, revision: fact.observation_revision },
      ...(target.kind === "new_episode" ? { start: target.start, previous: target.previous, system_version_ref: target.system_version_ref } : {}) }), now);
  for (const source of sources) db.prepare(`INSERT INTO context_links (id,source_record_id,relation,target_record_id,created_at)
    VALUES (?,?,'derived_from',?,?)`).run(randomUUID(), record_ref, source, now);
  if (target.kind === "new_episode") {
    db.prepare(`INSERT INTO trading_episodes (id,session_id,system_id,pinned_version_id,status,attribution_record_id,started_at)
      VALUES (?,?,?,?,'ongoing',?,?)`).run(episode_ref, session_ref, system_ref, target.system_version_ref, record_ref, target.start.started_at_ms);
  }
  const changed = db.prepare(`UPDATE ${ref.kind === "order" ? "orders" : "fills"}
    SET origin_session_id=coalesce(origin_session_id,?),episode_id=?,attribution_source=?,attribution_record_id=?,revision=revision+1
    WHERE id=? AND account_id=? AND revision=? AND origin_session_id IS ?`)
    .run(episode_ref ? session_ref : null, episode_ref, fact.attribution_source === "submission" ? "submission" : "user", record_ref,
      fact.id, binding.account_ref, expected_revision, fact.origin_session_id);
  if (changed.changes !== 1) throw new Error("Fact attribution revision changed");
  return { fact: ref, target: receipt_target, input_ref, attribution_record_ref: record_ref, revision };
}

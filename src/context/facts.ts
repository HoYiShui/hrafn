import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { simulator_account } from "../adapters/exchanges/simulator/protocol.js";
import { account_facts, account_observation, get_freshness, get_receipt_freshness, market_facts, missing,
  session_facts, source_version, type Observation } from "../contracts/facts.js";
import { read_grant_revision } from "../contracts/account-read.js";
import { define_operation } from "../store/db-operation.js";
import { exchange_network, wallet_address } from "../contracts/exchange-connections.js";
import { get_exchange_account_ownership, has_imported_hyperliquid } from "../store/exchange-ownership.js";
import { get_read_grant_revision } from "../trading/account-read.js";
import { binding_identity, has_demo_account, type BindingIdentity } from "../trading/bindings.js";
import { record_position_review } from "./position-review.js";

const account_scope = binding_identity.extend({ exchange: z.enum(["backpack", "hyperliquid"]), network: z.string(),
  external_account_id: z.string(), credential_config_ref: z.string(), read_authorization_json: z.string(),
  capabilities_json: z.string(), demo: z.boolean(), read_source: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("disabled") }),
    z.strictObject({ kind: z.literal("connection"), connection_ref: z.uuid(), address: wallet_address, network: exchange_network }),
  ]).optional() });
export type AccountScope = z.infer<typeof account_scope>;
const scope = z.strictObject({ session_ref: z.uuid(), account: account_scope.nullable() });

function get_scope(db: DatabaseSync, session_ref: string) {
  if (!db.prepare("SELECT 1 FROM trading_sessions WHERE id=? AND status='active'").get(session_ref)) return null;
  const row = db.prepare(`SELECT b.id binding_ref,b.account_id account_ref,b.session_id session_ref,
    b.binding_generation generation,a.exchange,a.network,a.external_account_id,a.credential_config_ref,
    a.read_authorization_json,a.capabilities_json FROM account_bindings b JOIN accounts a ON a.id=b.account_id
    JOIN proposal_items i ON i.id=b.approval_item_id AND i.kind='account_bind' AND i.status='completed'
    JOIN proposal_decisions d ON d.id=i.approval_decision_id AND d.outcome='accepted' AND d.action='approve'
    WHERE b.session_id=? AND b.status='active' AND b.closed_at IS NULL`).get(session_ref);
  if (!row) return { session_ref, account: null };
  const account_ref = z.string().parse(row.account_ref);
  const owner = row.exchange === "hyperliquid" ? get_exchange_account_ownership(db, account_ref) : null;
  const read_source = owner?.available
    ? { kind: "connection", connection_ref: owner.connection_ref, address: owner.address, network: owner.network }
    : owner || (row.exchange === "hyperliquid" && has_imported_hyperliquid(db)) ? { kind: "disabled" } : undefined;
  return { session_ref, account: account_scope.parse({ ...row, demo: has_demo_account(db, account_ref), ...(read_source && { read_source }) }) };
}

export function is_session_account_facts_readable(db: DatabaseSync, session_ref: string, facts: z.output<typeof account_facts>) {
  const account = get_scope(db, session_ref)?.account;
  if (!account || account.account_ref !== facts.account_ref || account.binding_ref !== facts.binding_ref
    || account.generation !== facts.generation || account.exchange !== facts.exchange || account.network !== facts.network) return false;
  const grant = get_read_grant_revision(account);
  if (!account.demo && (grant === undefined || account.read_source?.kind === "disabled")) return false;
  return !!db.prepare(`SELECT 1 FROM context_records r WHERE id=? AND revision=? AND kind='observation'
    AND session_id=? AND account_id=? AND source=? AND observed_at=?
    AND scope_json->>'$.binding_ref'=? AND scope_json->>'$.generation'=? AND scope_json->>'$.read_grant_revision' IS ?
    AND NOT EXISTS (SELECT 1 FROM context_records n WHERE n.supersedes_id=r.id)`)
    .get(facts.source.record_ref, facts.source.revision, session_ref, account.account_ref,
      account.demo ? "synthetic" : `${account.exchange}:${account.network}:account`, facts.observed_at_ms,
      account.binding_ref, account.generation, account.demo ? null : grant ?? null);
}

const input = z.strictObject({ scope, market: market_facts.extend({ network: z.string() }).nullable(), account_only: z.literal(true).optional(),
  account: z.discriminatedUnion("kind", [z.strictObject({ kind: z.literal("unavailable"), reason: z.string() }),
    z.strictObject({ kind: z.literal("stored") }), z.strictObject({ kind: z.literal("simulated") }),
    z.strictObject({ kind: z.literal("observed"), data: account_observation })]) });
export type FactRequest = z.input<typeof input>;
const unavailable = (reason: string) => ({ status: "unknown" as const, reason });

function record(db: DatabaseSync, session_ref: string, account: (BindingIdentity & { read_grant_revision: number }) | null,
  source: string, source_revision: string | null, observed_at_ms: number, content: object, now: number) {
  const record_ref = randomUUID();
  const binding = account ? { binding_ref: account.binding_ref, generation: account.generation,
    read_grant_revision: account.read_grant_revision } : {};
  db.prepare(`INSERT INTO context_records (id,kind,session_id,account_id,scope_json,source,source_revision,revision,
    content_json,schema_version,observed_at,created_at) VALUES (?,'observation',?,?,?,?,?,1,?,1,?,?)`)
    .run(record_ref, session_ref, account?.account_ref ?? null, JSON.stringify(binding), source, source_revision,
      JSON.stringify(content), observed_at_ms, now);
  return source_version.parse({ record_ref, revision: 1 });
}

const stored = z.object({ record_ref: z.uuid(), revision: z.int(), content_json: z.string(), source_revision: z.string().nullable(),
  session_ref: z.uuid().nullable(), binding_ref: z.uuid(), generation: z.int().positive().nullable(),
  read_grant_revision: read_grant_revision.nullable(), created_at_ms: z.int().nonnegative(), superseded: z.literal([0, 1]) });
const content = z.strictObject({ data: account_observation, conflict: z.boolean() });

function get_review_snapshot(record_ref: string, clock: string | null, { data, conflict }: z.infer<typeof content>, saved_at_ms: number) {
  const { source_time_us, observed_at_ms, positions, additional } = data;
  if (!clock || clock !== source_time_us || conflict || positions.kind !== "known" || additional?.kind === "positionQuery"
    || get_freshness(clock, observed_at_ms, saved_at_ms) !== "current") return;
  return { record_ref, time_us: BigInt(clock), positions: positions.value };
}

function get_primary_account_fields(data: Observation, mainnet: boolean) {
  // Mainnet spot balances have their own observation time.
  return JSON.stringify([mainnet ? null : data.balances, data.positions, data.margin, data.reported]);
}

type MainnetRead = NonNullable<Observation["hyperliquid_mainnet"]>;
function get_mainnet_account_field<T>(field: T, time: NonNullable<MainnetRead["spot"]>, requested_at_ms: number, now: number) {
  const { observed_at_ms, source_time_us } = time;
  const status = observed_at_ms < requested_at_ms ? "unknown" : source_time_us === null
    ? get_receipt_freshness(observed_at_ms, now) : get_freshness(source_time_us, observed_at_ms, now);
  return status === "current" ? field : missing(status === "unknown" ? "invalid_time" : status);
}

const simulated_content = z.object({ positions: simulator_account.shape.positions, open_orders: simulator_account.shape.open_orders,
  execution: z.object({ reducible: simulator_account.shape.execution.shape.reducible }) });
const simulated_observation = source_version.extend({ observed_at_ms: z.int().nonnegative(), content_json: z.string() });

function get_simulated_account_facts(db: DatabaseSync, account: AccountScope) {
  const { account_ref, session_ref, exchange, network, binding_ref, generation } = account;
  const row = simulated_observation.safeParse(db.prepare(`SELECT id record_ref, revision, observed_at observed_at_ms, content_json
    FROM context_records WHERE kind='observation' AND source='synthetic' AND account_id=? AND session_id=?
      AND json_extract(scope_json,'$.binding_ref')=? AND json_extract(scope_json,'$.generation')=?
      AND json_type(scope_json,'$.simulator')='true'
      AND NOT EXISTS (SELECT 1 FROM context_records n WHERE n.supersedes_id=context_records.id)
    ORDER BY observed_at DESC, created_at DESC, rowid DESC LIMIT 1`).get(account_ref, session_ref, binding_ref, generation));
  if (!row.success) return unavailable("not_observed");
  const { record_ref, revision, observed_at_ms, content_json } = row.data;
  const source_time_us = String(BigInt(observed_at_ms) * 1000n);
  const now = Date.now();
  const status = get_freshness(source_time_us, observed_at_ms, now);
  const data = simulated_content.safeParse(JSON.parse(content_json));
  if (!data.success) return unavailable("incomplete_account_observation");
  const not_reported = missing("not_reported");
  const known = <T>(value: T) => ({ kind: "known" as const, value });
  const { positions, execution: { reducible }, open_orders } = data.data;
  const current = status === "current";
  const facts = account_facts.safeParse({ account_ref, binding_ref, generation, exchange, network, observed_at_ms, source_time_us,
    source: { record_ref, revision }, status, reason: status, balances: not_reported, margin: missing("incomplete_margin"),
    positions: current ? known(positions.map(p => ({ ...p, entry_price: not_reported, unrealized_pnl: not_reported })))
      : missing(status),
    reducible: current ? known(reducible) : missing(status),
    open_orders: current ? (open_orders ? known(open_orders.map(order => ({ ...order, price: not_reported }))) : not_reported)
      : missing(status) });
  if (!facts.success) return unavailable("incomplete_account_observation");
  return facts.data;
}

function get_account_facts(db: DatabaseSync, account: AccountScope, request: FactRequest["account"], account_only: boolean) {
  if (request.kind === "simulated") return account.demo ? get_simulated_account_facts(db, account) : unavailable("no_read_authorization");
  if (account.demo && request.kind === "unavailable") return unavailable(request.reason);
  const grant_revision = get_read_grant_revision(account);
  if (grant_revision === undefined || account.read_source?.kind === "disabled") return unavailable("no_read_authorization");
  if (request.kind === "unavailable") return unavailable(request.reason);
  const { account_ref, session_ref, exchange, network, binding_ref, generation } = account;
  const now = Date.now();
  const mainnet = exchange === "hyperliquid" && network === "MAINNET";
  const name = `${exchange}:${network}:account`;
  const latest = db.prepare(`SELECT r.id record_ref,r.revision,r.content_json,r.source_revision,r.session_id session_ref,
    json_extract(r.scope_json,'$.binding_ref') binding_ref,json_extract(r.scope_json,'$.generation') generation,
    json_extract(r.scope_json,'$.read_grant_revision') read_grant_revision,r.created_at created_at_ms,
    EXISTS (SELECT 1 FROM context_records n WHERE n.supersedes_id=r.id) superseded
    FROM context_records r WHERE r.account_id=? AND r.kind='observation' AND r.source=?
    AND (?=0 OR r.source_revision IS NOT NULL) ORDER BY r.rowid DESC LIMIT 1`);
  const last = stored.optional().parse(latest.get(account_ref, name, 0));
  const previous = last?.binding_ref === binding_ref && last.read_grant_revision === grant_revision ? last : undefined;
  let sample = previous && content.parse(JSON.parse(previous.content_json));
  let source = previous && source_version.parse({ record_ref: previous.record_ref, revision: previous.revision });
  if (request.kind === "observed") {
    const data = request.data;
    const clock = get_freshness(data.source_time_us, data.observed_at_ms, now) === "unknown" ? null : data.source_time_us;
    const watermark = stored.optional().parse(latest.get(account_ref, name, 1));
    let conflict = false, append = true;
    if (clock && watermark?.source_revision && clock <= watermark.source_revision) {
      if (watermark.binding_ref !== binding_ref) return unavailable("old_binding_observation");
      if (watermark.read_grant_revision !== grant_revision) return unavailable("old_authorization_observation");
      const prior = content.parse(JSON.parse(watermark.content_json));
      const same_clock = clock === watermark.source_revision;
      conflict = same_clock && !prior.conflict && get_primary_account_fields(prior.data, mainnet) !== get_primary_account_fields(data, mainnet);
      // Perp state can keep the same exchange timestamp while spot balances or orders change.
      append = same_clock && !prior.conflict && (conflict || (mainnet && !!data.hyperliquid_mainnet));
    }
    const incoming = mainnet ? data.hyperliquid_mainnet : undefined;
    const saved = sample?.data.hyperliquid_mainnet;
    if (!conflict && incoming && saved && incoming.requested_at_ms < saved.requested_at_ms) append = false;
    if (append) {
      const before = sample && previous?.session_ref === session_ref && previous.generation === generation
        && previous.superseded === 0 && previous.created_at_ms <= now
        ? get_review_snapshot(previous.record_ref, previous.source_revision, sample, previous.created_at_ms) : undefined;
      sample = { data, conflict };
      source = record(db, session_ref, { ...account, read_grant_revision: grant_revision }, name, clock, data.observed_at_ms, sample, now);
      // An interactive account tool persists its observation without a separate position-review notification.
      if (!account_only && before) {
        const after = get_review_snapshot(source.record_ref, clock, sample, now);
        if (after) record_position_review(db, { scope: account, previous: before, current: after, now });
      }
    }
  }
  if (!sample || !source) return unavailable("not_observed");
  const { data, conflict } = sample;
  const { observed_at_ms, source_time_us, additional } = data;
  const status = conflict ? "unknown" : get_freshness(source_time_us, observed_at_ms, now);
  const reason = conflict ? "source_conflict" : !source_time_us ? "missing_source_time" : status === "unknown" ? "invalid_time" : status;
  const current = status === "current";
  const read = mainnet ? data.hyperliquid_mainnet : undefined;
  let balances = current ? data.balances : missing(reason);
  if (current && read?.spot) balances = get_mainnet_account_field(data.balances, read.spot, read.requested_at_ms, now);
  let open_orders = current && !additional ? data.open_orders
    : missing(additional?.kind === "openOrders" && !read ? "missing_source_time" : reason);
  if (current && read && additional?.kind === "openOrders") {
    open_orders = get_mainnet_account_field(data.open_orders, additional, read.requested_at_ms, now);
    if (open_orders.kind !== "unknown" && open_orders.value.length) {
      const owned = db.prepare(`SELECT o.id FROM orders o JOIN order_attempts a ON a.id=o.attempt_id
        WHERE o.account_id=? AND o.origin_session_id=? AND a.binding_id=? AND o.exchange_namespace='perp'
          AND o.attribution_source='submission' AND o.status IN ('open','partially_filled') AND o.exchange_order_id=?
          AND a.request_json->>'mode'='hyperliquid_mainnet' AND a.request_json->>'market'=?`);
      open_orders = { ...open_orders, value: open_orders.value.map(order => {
        const row = owned.get(account_ref, session_ref, binding_ref, order.exchange_order_id, order.market);
        return row ? { ...order, order_ref: z.uuid().parse(row.id) } : order;
      }) };
    }
  }
  return account_facts.parse({ account_ref, binding_ref, generation, exchange, network, observed_at_ms, source_time_us,
    source, status, reason, balances, positions: current ? data.positions : missing(reason),
    margin: current ? data.margin : missing(reason), open_orders });
}

export function record_market(db: DatabaseSync, session_ref: string, sample: FactRequest["market"]) {
  if (!sample) return unavailable("not_configured");
  if (sample.observed_at_ms == null || !sample.source_time_us) return unavailable(sample.reason);
  const name = `${sample.exchange}:${sample.network}:${sample.market}:depth`;
  const row = db.prepare(`SELECT id record_ref,revision,content_json,source_revision FROM context_records
    WHERE session_id=? AND kind='observation' AND source=? ORDER BY rowid DESC LIMIT 1`).get(session_ref, name);
  const time = sample.source_time_us;
  const fresh = get_freshness(time, sample.observed_at_ms, Date.now());
  let status = sample.status === "current" ? fresh : sample.status;
  let reason = status === sample.status ? sample.reason : status;
  let source;
  if (row && typeof row.source_revision === "string") {
    if (time < row.source_revision) return unavailable("older_source");
    if (sample.update_id !== null || time === row.source_revision) {
      const prior = market_facts.parse(JSON.parse(z.string().parse(row.content_json)));
      if (sample.update_id !== null && prior.update_id !== null && BigInt(sample.update_id) < BigInt(prior.update_id)) {
        return unavailable("older_source");
      }
      if (sample.update_id === prior.update_id) {
        if (status === "current" && (prior.quote || sample.update_id === null) && !isDeepStrictEqual(prior.quote, sample.quote)) {
          return unavailable("source_conflict");
        }
        if (time === row.source_revision) {
          if (status === "current" && (!prior.quote || sample.observed_at_ms !== prior.observed_at_ms)) {
            status = "stale";
            reason = "duplicate";
          }
          source = source_version.parse({ record_ref: row.record_ref, revision: row.revision });
        }
      }
    }
  }
  if (!source) {
    const { network, ...book } = sample;
    source = record(db, session_ref, null, name, time, sample.observed_at_ms, book, Date.now());
  }
  return { ...sample, status, reason, source, quote: status === "current" ? sample.quote : null };
}

export const fact_operations = {
  is_active_session: define_operation("read", z.uuid(), (db, session_ref) =>
    !!db.prepare("SELECT 1 FROM trading_sessions WHERE id=? AND status='active'").get(session_ref)),
  get_fact_scope: define_operation("read", z.uuid(), get_scope),
  record_session_facts: define_operation("write", input, (db, request) => {
    const { session_ref } = request.scope;
    const current = get_scope(db, session_ref);
    if (!current) return null;
    const account = !isDeepStrictEqual(current, request.scope) ? unavailable("binding_or_grant_changed")
      : !current.account ? unavailable("no_active_binding") : get_account_facts(db, current.account, request.account, request.account_only === true);
    const market = record_market(db, session_ref, request.market);
    const mark = missing("offline_replay_only");
    return session_facts.parse({ kind: "session_facts", session_ref, account, market, monitoring: false,
      backpack_mark: { BTC: mark, ETH: mark, SOL: mark }, sol_spot_hedge: missing("no_verified_spot_and_perp_snapshot") });
  }),
};

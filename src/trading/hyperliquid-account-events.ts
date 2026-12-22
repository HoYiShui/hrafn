import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { fill_fact, parse_exchange_observation, type FillFact, type Observation, type OrderObservation } from "../adapters/exchanges/hyperliquid/observations.js";
import { parse_native_json } from "../adapters/exchanges/hyperliquid/native.js";
import { account_scope, address, type AccountScope } from "../adapters/exchanges/hyperliquid/scope.js";
import { mainnet_job, testnet_read_access } from "../contracts/hl-testnet.js";
import { get_testnet_read_revision } from "./hl-testnet-grant.js";
import type { TestnetAttemptScope } from "./hl-testnet-records.js";

export const mainnet_access = testnet_read_access.extend({ network: z.literal("MAINNET") });
export const mainnet_subscription = z.object({ access: mainnet_access, binding_ref: z.uuid() });
export const mainnet_account_event = mainnet_subscription.extend({ channel: z.enum(["userFills", "orderUpdates"]),
  raw: z.string().max(8 * 1024 * 1024), observed_at_ms: z.int().nonnegative(), notify_telegram: z.boolean() });
type MainnetEvent = z.output<typeof mainnet_account_event>;

const subscription_binding = z.object({ binding_ref: z.uuid(), session_ref: z.uuid(), opened_at: z.int().nonnegative() });
type SubscriptionBinding = z.output<typeof subscription_binding>;

export function get_mainnet_account_binding(db: DatabaseSync, access: z.output<typeof mainnet_access>) {
  if (get_testnet_read_revision(db, access.account_ref, access.account_address, "MAINNET") !== access.read_revision) return;
  const row = db.prepare(`SELECT b.id binding_ref,b.session_id session_ref,b.opened_at FROM account_bindings b
    JOIN trading_sessions s ON s.id=b.session_id AND s.status='active'
    JOIN trading_systems t ON t.id=s.system_id AND t.status<>'archived'
    WHERE b.account_id=? AND b.status='active'`).get(access.account_ref);
  return row && subscription_binding.parse(row);
}

const stream_attempts = `FROM order_attempts a JOIN jobs j ON j.attempt_id=a.id AND j.kind='reconcile_order'
    AND j.dedupe_key='reconcile_order:'||a.id AND j.payload_json=?
    WHERE a.account_id=? AND a.session_id=? AND a.binding_id=?
      AND a.sent_at IS NOT NULL AND a.status<>'prepared' AND a.request_json->>'mode'='hyperliquid_mainnet'
      AND a.request_json->>'$.scope.network'='mainnet'`;

export function wake_mainnet_reconciliation_if_current(db: DatabaseSync, { access, binding_ref }: z.output<typeof mainnet_subscription>) {
  const binding = get_mainnet_account_binding(db, access);
  if (binding?.binding_ref !== binding_ref) return undefined;
  const now = Date.now();
  db.prepare(`UPDATE jobs SET available_at=? WHERE id IN (SELECT j.id ${stream_attempts} AND j.status='queued' AND j.available_at>?)`)
    .run(now, mainnet_job, access.account_ref, binding.session_ref, binding_ref, now);
  return undefined;
}

const fills_frame = z.object({ channel: z.literal("userFills"), data: z.object({ user: address, isSnapshot: z.boolean().optional() }) });
const source = "hyperliquid:mainnet:ws_fill_candidate";
const candidate = z.object({ id: z.uuid(), observed_at_ms: z.int(), content_json: z.string().transform(text => fill_fact.parse(JSON.parse(text))) });
export type MainnetFillCandidate = { fact: FillFact; observed_at_ms: number; evidence_ref: string };
export type MainnetOrderUpdate = Extract<OrderObservation, { source: "ws_order_updates" }>;

export function record_mainnet_stream_evidence(db: DatabaseSync, row: TestnetAttemptScope, channel: "ws_fills" | "ws_order_updates",
  content: object, observed_at: number, now: number, parent_ref?: string) {
  const ref = randomUUID();
  db.prepare(`INSERT INTO context_records (id,kind,session_id,account_id,parent_id,scope_json,source,revision,content_json,
    observed_at,schema_version,created_at) VALUES (?,'observation',?,?,?,?,?,1,?,?,1,?)`)
    .run(ref, row.session_ref, row.account_ref, parent_ref ?? null,
      JSON.stringify({ attempt_ref: row.attempt_ref, binding_ref: row.binding_ref }), `hyperliquid:mainnet:${channel}`,
      JSON.stringify(content), observed_at, now);
  return ref;
}

function record_mainnet_fill_candidate_if_new(db: DatabaseSync, scope: AccountScope, binding: SubscriptionBinding,
  fact: FillFact, observed_at: number, now: number, snapshot: boolean) {
  const content = JSON.stringify(fact);
  const binding_scope = JSON.stringify({ binding_ref: binding.binding_ref, external_account_id: scope.external_account_id });
  db.prepare(`INSERT INTO context_records (id,kind,account_id,session_id,scope_json,source,source_revision,revision,content_json,
      observed_at,schema_version,created_at) SELECT ?,'observation',?,?,?,?,?,1,?,?,1,?
    WHERE NOT EXISTS (SELECT 1 FROM context_records WHERE account_id=? AND session_id=? AND scope_json=? AND source=? AND content_json=?)`)
    .run(randomUUID(), scope.account_id, binding.session_ref, binding_scope, source, snapshot ? "snapshot" : "incremental", content,
      observed_at, now, scope.account_id, binding.session_ref, binding_scope, source, content);
}

export function list_mainnet_fill_candidates(db: DatabaseSync, row: TestnetAttemptScope & { sent_at: number }, scope: AccountScope,
  market: string, fills_since: number, oids: ReadonlySet<string>): MainnetFillCandidate[] {
  if (scope.network !== "mainnet" || oids.size === 0) return [];
  const rows = db.prepare(`SELECT id,observed_at observed_at_ms,content_json FROM context_records
    WHERE account_id=? AND session_id=? AND scope_json=? AND source=? AND observed_at>=? AND content_json->>'market'=?
      AND content_json->>'executed_at'>=? AND content_json->>'exchange_order_id' IN (SELECT value FROM json_each(?)) ORDER BY rowid`)
    .all(row.account_ref, row.session_ref, JSON.stringify({ binding_ref: row.binding_ref, external_account_id: scope.external_account_id }),
      source, row.sent_at, market, fills_since, JSON.stringify([...oids]));
  return rows.map(record => {
    const { id, observed_at_ms, content_json: fact } = candidate.parse(record);
    return { fact, observed_at_ms, evidence_ref: id };
  });
}

export function record_mainnet_account_event(db: DatabaseSync, event: MainnetEvent, now: number) {
  const { access, binding_ref, channel, raw, observed_at_ms } = event;
  const binding = get_mainnet_account_binding(db, access);
  if (binding?.binding_ref !== binding_ref || observed_at_ms < binding.opened_at || observed_at_ms > now) return [];
  const scope = account_scope.parse({ account_id: access.account_ref, external_account_id: access.account_address,
    network: "mainnet", exchange: "hyperliquid" });
  const attempts = db.prepare(`SELECT a.id attempt_ref,a.sent_at,a.request_json->>'market' market ${stream_attempts}
    AND a.operation_key='place' AND j.status='queued' AND a.sent_at<=?`).all(mainnet_job, access.account_ref, binding.session_ref, binding_ref, observed_at_ms)
    .map(row => z.object({ attempt_ref: z.uuid(), sent_at: z.int(), market: z.string() }).parse(row));
  if (attempts.length === 0) return [];
  let snapshot = false;
  if (channel === "userFills") {
    try {
      const { data } = fills_frame.parse(parse_native_json(raw));
      if (data.user !== scope.external_account_id) return [];
      snapshot = data.isSnapshot === true;
    } catch { return []; }
  }
  const by_market = new Map<string, Observation>();
  for (const market of new Set(attempts.map(attempt => attempt.market))) {
    const metadata = { scope, market, observed_at_ms, text: raw };
    try {
      by_market.set(market, parse_exchange_observation(scope, channel === "userFills"
        ? { ...metadata, source: "ws_fills", aggregate_by_time: false } : { ...metadata, source: "ws_order_updates" }));
    } catch { /* A malformed or unsupported frame is recovered by the REST scan. */ }
  }
  for (const [market, observation] of by_market) {
    if (observation.kind !== "fills") continue;
    const earliest = Math.min(...attempts.filter(attempt => attempt.market === market).map(attempt => attempt.sent_at));
    for (const fact of observation.fills) {
      if (fact.executed_at >= Math.max(binding.opened_at, earliest - 2000)) {
        record_mainnet_fill_candidate_if_new(db, scope, binding, fact, observed_at_ms, now, snapshot);
      }
    }
  }
  return attempts.flatMap(({ attempt_ref, market }) => {
    const observation = by_market.get(market);
    if (!observation || observation.kind === "unknown_order") return [];
    return [{ attempt_ref, observation }];
  });
}

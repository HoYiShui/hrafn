import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { simulator_order_impacts } from "../adapters/exchanges/simulator/protocol.js";
import { Finance } from "../adapters/exchanges/wire.js";
import { decimal } from "../contracts/facts.js";
import { demo_account } from "../contracts/session.js";
import { parse_json_with_unique_keys } from "../contracts/strict-json.js";
import { binding_identity, has_demo_account } from "./bindings.js";

const max_observation_age_ms = 30_000;
const timestamp = z.int().min(0).max(8_640_000_000_000_000);
const nonnegative = decimal.refine(value => new Finance(value).gte(0));
const position = z.object({ market: z.string().min(1), side: z.enum(["long", "short"]), quantity: nonnegative });
const positions = z.array(position).refine(entries => new Set(entries.map(p => `${p.market}:${p.side}`)).size === entries.length);
const known_positions = z.union([positions, z.object({ kind: z.literal("known"), value: positions })])
  .transform(value => Array.isArray(value) ? value : value.value);
const snapshot = z.looseObject({ positions: known_positions, margin: z.object({ kind: z.literal("known"), value: z.object({
  asset: z.literal("USDC"), available: nonnegative,
}) }), execution: z.strictObject({ frozen: z.boolean(), combination: z.enum(["independent", "unresolved"]),
  reducible: positions, accounted_attempt_refs: z.array(z.uuid()).refine(refs => new Set(refs).size === refs.length).default([]),
  order_impacts: simulator_order_impacts.optional() }) })
  .refine(data => data.execution.reducible.every(reducible => {
    const held = data.positions.find(p => p.market === reducible.market && p.side === reducible.side);
    return held !== undefined && new Finance(reducible.quantity).lte(held.quantity);
  }));
const observation = z.object({ record_ref: z.uuid(), revision: z.int().positive(), observed_at: timestamp,
  created_at: timestamp, content_json: z.string() });
const scope_schema = binding_identity.extend({ account_ref: demo_account });
export const execution_observation_ref = observation.pick({ record_ref: true, revision: true });
const observation_input = scope_schema.extend({ observed_at: timestamp, now: timestamp, content: z.unknown(),
  supersedes: execution_observation_ref.optional() });

export type ExecutionScope = z.input<typeof binding_identity>;
export type ObservedPosition = z.infer<typeof position>;
type ObservationSource = Omit<z.infer<typeof observation>, "content_json">;
type RecordObservationResult = { kind: "recorded"; record_ref: string; revision: number } | { kind: "blocked"; reason: string };

function parse_observation_json(json: string): unknown {
  try {
    return parse_json_with_unique_keys(json);
  } catch { return undefined; }
}

export function is_fresh_execution_observation(source: Pick<ObservationSource, "observed_at" | "created_at">, now: number) {
  return source.observed_at <= source.created_at && source.created_at <= now
    && now - source.observed_at <= max_observation_age_ms;
}

export function parse_market_positions(raw: unknown, market: string) {
  const envelope = z.union([z.array(z.looseObject({ market: z.string() })),
    z.object({ kind: z.literal("known"), value: z.array(z.looseObject({ market: z.string() })) })]).safeParse(raw);
  if (!envelope.success) return;
  const all = Array.isArray(envelope.data) ? envelope.data : envelope.data.value;
  const parsed = positions.safeParse(all.filter(entry => entry.market === market));
  if (parsed.success) return parsed.data;
}

type ObservationLookup = { kind: "current" } | { kind: "seal" | "legacy"; at: number }
  | { kind: "pinned"; reference: z.infer<typeof execution_observation_ref> };

export function get_execution_observation(db: DatabaseSync, scope: ExecutionScope, lookup: ObservationLookup = { kind: "current" }) {
  const { account_ref, session_ref, binding_ref, generation } = scope;
  const columns = "r.id record_ref,r.revision,r.observed_at,r.created_at,r.content_json";
  const scoped = `r.kind='observation' AND r.source='synthetic' AND r.account_id=? AND r.session_id=?
    AND json_extract(r.scope_json,'$.binding_ref')=? AND json_extract(r.scope_json,'$.generation')=?`;
  const at = "at" in lookup ? lookup.at : null;
  const comparison = lookup.kind === "legacy" ? "<" : "<=";
  const row = lookup.kind === "pinned"
    ? db.prepare(`SELECT ${columns},0 superseded FROM context_records r WHERE ${scoped} AND r.id=? AND r.revision=?`)
      .get(account_ref, session_ref, binding_ref, generation, lookup.reference.record_ref, lookup.reference.revision)
    : db.prepare(`SELECT ${columns},EXISTS (SELECT 1 FROM context_records n WHERE n.supersedes_id=r.id
        AND (? IS NULL OR n.created_at${comparison}?)) superseded
      FROM context_records r WHERE ${scoped} AND (? IS NULL OR r.created_at${comparison}?)
      ORDER BY r.observed_at DESC,r.created_at DESC,r.rowid DESC LIMIT 1`)
      .get(at, at, account_ref, session_ref, binding_ref, generation, at, at);
  const result = observation.extend({ superseded: z.literal(0) }).safeParse(row);
  if (!result.success) return { kind: "blocked", reason: "missing_account_observation" } as const;
  const { content_json, superseded: _, ...source } = result.data;
  const facts = snapshot.safeParse(parse_observation_json(content_json));
  if (!facts.success) return { kind: "blocked", reason: "incomplete_account_observation" } as const;
  return { kind: "observation" as const, source, facts: facts.data };
}

export function get_ratio_observation(db: DatabaseSync, scope: ExecutionScope, basis: z.infer<typeof execution_observation_ref>) {
  const { account_ref, session_ref, binding_ref, generation } = scope;
  const result = observation.safeParse(db.prepare(`SELECT r.id record_ref,r.revision,r.observed_at,r.created_at,r.content_json
    FROM context_records r WHERE r.id=? AND r.revision=? AND r.kind='observation' AND r.source='synthetic' AND r.account_id=?
      AND ((r.session_id=? AND json_extract(r.scope_json,'$.binding_ref')=? AND json_extract(r.scope_json,'$.generation')=?)
        OR (r.session_id IS NULL AND json_type(r.scope_json)='object' AND NOT EXISTS (SELECT 1 FROM json_each(r.scope_json))))
      AND NOT EXISTS (SELECT 1 FROM context_records n WHERE n.supersedes_id=r.id)`)
    .get(basis.record_ref, basis.revision, account_ref, session_ref, binding_ref, generation));
  if (!result.success) return;
  const { content_json, ...source } = result.data;
  const content = z.object({ positions: z.unknown() }).safeParse(parse_observation_json(content_json));
  if (content.success) return { ...source, positions: content.data.positions };
}

export function record_synthetic_execution_observation(db: DatabaseSync, input: unknown): RecordObservationResult {
  const parsed = observation_input.safeParse(input);
  if (!parsed.success) return { kind: "blocked", reason: "invalid_synthetic_observation" };
  const { account_ref, session_ref, binding_ref, generation, observed_at, now, content, supersedes } = parsed.data;
  let content_json: string;
  try {
    const encoded = JSON.stringify(content);
    if (encoded === undefined) return { kind: "blocked", reason: "invalid_synthetic_observation" };
    content_json = encoded;
  } catch {
    return { kind: "blocked", reason: "invalid_synthetic_observation" };
  }
  const facts = snapshot.safeParse(parse_observation_json(content_json));
  if (!facts.success || facts.data.execution.order_impacts !== undefined
    || !is_fresh_execution_observation({ observed_at, created_at: now }, now)) {
    return { kind: "blocked", reason: "invalid_synthetic_observation" };
  }
  if (!has_demo_account(db, account_ref) || !db.prepare(`SELECT 1 FROM account_bindings
    WHERE id=? AND account_id=? AND session_id=? AND binding_generation=? AND status='active'`)
    .get(binding_ref, account_ref, session_ref, generation)) return { kind: "blocked", reason: "invalid_synthetic_binding" };
  if (supersedes && !db.prepare(`SELECT 1 FROM context_records r WHERE r.id=? AND r.revision=? AND r.kind='observation'
    AND r.source='synthetic' AND r.account_id=? AND r.session_id=? AND json_extract(r.scope_json,'$.binding_ref')=?
    AND json_extract(r.scope_json,'$.generation')=? AND r.observed_at<=? AND r.created_at<=?
    AND NOT EXISTS (SELECT 1 FROM context_records n WHERE n.supersedes_id=r.id)`)
    .get(supersedes.record_ref, supersedes.revision, account_ref, session_ref, binding_ref, generation, observed_at, now)) {
    return { kind: "blocked", reason: "invalid_synthetic_predecessor" };
  }
  const accounted_attempt = db.prepare(`SELECT 1 FROM order_attempts WHERE id=? AND account_id=? AND session_id=? AND binding_id=?
    AND status IN ('succeeded','failed') AND finished_at<=?`);
  if (facts.data.execution.accounted_attempt_refs.some(ref =>
    !accounted_attempt.get(ref, account_ref, session_ref, binding_ref, observed_at))) {
    return { kind: "blocked", reason: "invalid_accounted_attempt" };
  }
  const record_ref = randomUUID();
  const revision = (supersedes?.revision ?? 0) + 1;
  db.prepare(`INSERT INTO context_records (id,kind,session_id,account_id,scope_json,source,revision,supersedes_id,
    content_json,schema_version,observed_at,created_at) VALUES (?,'observation',?,?,?,'synthetic',?,?,?,1,?,?)`)
    .run(record_ref, session_ref, account_ref, JSON.stringify({ binding_ref, generation }), revision,
      supersedes?.record_ref ?? null, content_json, observed_at, now);
  return { kind: "recorded", record_ref, revision };
}

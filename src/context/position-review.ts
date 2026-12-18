import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { Finance } from "../adapters/exchanges/wire.js";
import { telegram_target } from "../adapters/telegram/protocol.js";
import type { Observation } from "../contracts/facts.js";
import { get_available_read_grant_revision } from "../trading/account-read.js";
import { has_demo_account, type BindingIdentity } from "../trading/bindings.js";

type ObservedPosition = Extract<Observation["positions"], { kind: "known" }>["value"][number];
type ReviewPosition = Pick<ObservedPosition, "market" | "side" | "quantity">;
export type PositionDelta = Omit<ReviewPosition, "quantity"> & { quantity: InstanceType<typeof Finance> };
type Snapshot = { record_ref: string; time_us: bigint; positions: readonly ReviewPosition[] };
const zero = new Finance(0);
const source = "position_review";
const text = "最新账户事实显示仓位发生变化，原因待核对。请查看本会话的账户事实，说明这次变化与当前系统及交易轮次的关系，或告知暂留待定。";
const route = z.discriminatedUnion("channel", [z.strictObject({ channel: z.literal("http") }), telegram_target]);
export const position_review_prefix = "position-review:";

function position_key({ market, side }: Pick<ReviewPosition, "market" | "side">) {
  return `${market}:${side}`;
}

function get_quantities(positions: Snapshot["positions"]) {
  const quantities = new Map<string, InstanceType<typeof Finance>>();
  for (const position of positions) {
    const key = position_key(position);
    const quantity = new Finance(position.quantity);
    if (quantities.has(key) || quantity.lt(0)) return;
    quantities.set(key, quantity);
  }
  return quantities;
}

export function record_position_review(db: DatabaseSync, args: {
  scope: BindingIdentity; previous: Snapshot; current: Snapshot; now: number; explain?: () => PositionDelta[];
}) {
  const { scope, previous, current, now, explain } = args;
  if (current.time_us <= previous.time_us) return;
  const before = get_quantities(previous.positions);
  const after = get_quantities(current.positions);
  if (!before || !after) return;
  const keys = new Set([...before.keys(), ...after.keys()]);
  if ([...keys].every(key => (after.get(key) ?? zero).eq(before.get(key) ?? zero))) return;
  for (const delta of explain?.() ?? []) {
    const key = position_key(delta);
    keys.add(key);
    before.set(key, (before.get(key) ?? zero).plus(delta.quantity));
  }
  if ([...keys].every(key => (after.get(key) ?? zero).eq(before.get(key) ?? zero))) return;

  const { session_ref, account_ref, binding_ref, generation } = scope;
  const destination = z.object({ scope_id: z.uuid(), route_json: z.string() }).safeParse(db.prepare(`
    SELECT c.id scope_id,s.route_json FROM account_bindings b
    JOIN trading_sessions s ON s.id=b.session_id AND s.status='active'
    JOIN conversation_scopes c ON c.session_id=s.id AND c.kind='session'
    WHERE b.id=? AND b.account_id=? AND b.session_id=? AND b.binding_generation=?
      AND b.status='active' AND b.closed_at IS NULL AND b.opened_at<=?`)
    .get(binding_ref, account_ref, session_ref, generation, previous.time_us / 1000n));
  if (!destination.success) return;
  const target = route.safeParse(JSON.parse(destination.data.route_json));
  if (!target.success) return;

  const recorded = db.prepare(`INSERT INTO context_records (id,kind,session_id,parent_id,scope_json,source,revision,
    content_json,schema_version,observed_at,created_at)
    SELECT ?,'summary',?,?,?,?,1,?,1,?,? WHERE NOT EXISTS (
      SELECT 1 FROM context_records WHERE session_id=? AND kind='summary' AND source=? AND parent_id=?)`)
    .run(randomUUID(), session_ref, current.record_ref, JSON.stringify({ previous_record_ref: previous.record_ref }), source,
      JSON.stringify({ kind: source, text }), current.time_us / 1000n, now, session_ref, source, current.record_ref);
  if (recorded.changes !== 1 || (target.data.channel === "telegram" && target.data.topic.kind !== "topic")) return;
  const http = target.data.channel === "http";
  db.prepare(`INSERT INTO outbox_messages (id,scope_id,dedupe_key,target_snapshot_json,content_json,schema_version,
    status,next_attempt_at,created_at,finished_at,delivery_result_json)
    VALUES (?,?,?,?,?,1,?,?,?,?,?) ON CONFLICT(dedupe_key) DO NOTHING`)
    .run(randomUUID(), destination.data.scope_id, `${position_review_prefix}${current.record_ref}`, destination.data.route_json,
      JSON.stringify({ text }), http ? "sent" : "queued", now, now, http ? now : null, http ? '{"kind":"api_available"}' : null);
}

const review_account = z.object({ account_ref: z.string(), exchange: z.enum(["backpack", "hyperliquid"]),
  credential_config_ref: z.string(), capabilities_json: z.string(), read_authorization_json: z.string(),
  source: z.string(), grant_revision: z.int().nonnegative().nullable() });

export function is_position_review_current(db: DatabaseSync, args: { session_ref: string; record_ref: string; text: string }): boolean {
  return args.text === text && is_review_basis_current(db, args.session_ref, { kind: "observation", record_ref: args.record_ref });
}

export function can_reference_position_review(db: DatabaseSync, session_ref: string, record_ref: string): boolean {
  return is_review_basis_current(db, session_ref, { kind: "review", record_ref });
}

function is_review_basis_current(db: DatabaseSync, session_ref: string, ref: { kind: "observation" | "review"; record_ref: string }): boolean {
  const id = ref.kind === "review" ? "review.id" : "observed.id";
  const account = review_account.safeParse(db.prepare(`SELECT a.id account_ref,a.exchange,a.credential_config_ref,
      a.capabilities_json,a.read_authorization_json,observed.source,observed.scope_json->>'read_grant_revision' grant_revision
    FROM context_records review
    JOIN context_records observed ON observed.id=review.parent_id AND observed.session_id=review.session_id
      AND observed.kind='observation'
    JOIN context_records prior ON prior.id=review.scope_json->>'previous_record_ref' AND prior.session_id=review.session_id
      AND prior.kind='observation' AND prior.account_id=observed.account_id AND prior.source=observed.source
      AND prior.scope_json->>'binding_ref'=observed.scope_json->>'binding_ref'
      AND prior.scope_json->>'generation'=observed.scope_json->>'generation'
      AND prior.scope_json->>'read_grant_revision' IS observed.scope_json->>'read_grant_revision'
    JOIN account_bindings b ON b.id=observed.scope_json->>'binding_ref' AND b.session_id=review.session_id
      AND b.account_id=observed.account_id AND b.binding_generation=observed.scope_json->>'generation'
      AND b.status='active' AND b.closed_at IS NULL
    JOIN accounts a ON a.id=b.account_id
    WHERE ${id}=? AND review.session_id=? AND prior.id<>observed.id
      AND review.kind='summary' AND review.source=? AND review.content_json=?
      AND NOT EXISTS (SELECT 1 FROM context_records newer WHERE newer.supersedes_id IN (review.id,observed.id,prior.id))`)
    .get(ref.record_ref, session_ref, source, JSON.stringify({ kind: source, text })));
  if (!account.success) return false;
  const basis = account.data;
  if (basis.source === "synthetic") return basis.grant_revision === null && has_demo_account(db, basis.account_ref);
  return basis.grant_revision !== null && get_available_read_grant_revision(db, basis) === basis.grant_revision;
}

import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { Finance } from "../adapters/exchanges/wire.js";
import type { Observation } from "../contracts/facts.js";
import type { BindingIdentity } from "../trading/bindings.js";

type ObservedPosition = Extract<Observation["positions"], { kind: "known" }>["value"][number];
type ReviewPosition = Pick<ObservedPosition, "market" | "side" | "quantity">;
export type PositionDelta = Omit<ReviewPosition, "quantity"> & { quantity: InstanceType<typeof Finance> };
type Snapshot = { record_ref: string; time_us: bigint; positions: readonly ReviewPosition[] };
const zero = new Finance(0);
const source = "position_review";
const text = "最新账户事实显示仓位发生变化，原因待核对。请查看本会话的账户事实，说明这次变化与当前系统及交易轮次的关系，或告知暂留待定。";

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
  const destination = z.object({ scope_id: z.uuid(), channel: z.enum(["http", "telegram"]) }).safeParse(db.prepare(`
    SELECT c.id scope_id,json_extract(s.route_json,'$.channel') channel FROM account_bindings b
    JOIN trading_sessions s ON s.id=b.session_id AND s.status='active'
    JOIN conversation_scopes c ON c.session_id=s.id AND c.kind='session'
    WHERE b.id=? AND b.account_id=? AND b.session_id=? AND b.binding_generation=?
      AND b.status='active' AND b.closed_at IS NULL AND b.opened_at<=?`)
    .get(binding_ref, account_ref, session_ref, generation, previous.time_us / 1000n));
  if (!destination.success) return;

  const recorded = db.prepare(`INSERT INTO context_records (id,kind,session_id,parent_id,scope_json,source,revision,
    content_json,schema_version,observed_at,created_at)
    SELECT ?,'summary',?,?,?,?,1,?,1,?,? WHERE NOT EXISTS (
      SELECT 1 FROM context_records WHERE session_id=? AND kind='summary' AND source=? AND parent_id=?)`)
    .run(randomUUID(), session_ref, current.record_ref, JSON.stringify({ previous_record_ref: previous.record_ref }), source,
      JSON.stringify({ kind: source, text }), current.time_us / 1000n, now, session_ref, source, current.record_ref);
  if (recorded.changes !== 1 || destination.data.channel !== "http") return;
  db.prepare(`INSERT INTO outbox_messages (id,scope_id,dedupe_key,target_snapshot_json,content_json,schema_version,
    status,next_attempt_at,created_at,finished_at,delivery_result_json)
    VALUES (?,?,?,'{"channel":"http"}',?,1,'sent',?,?,?,'{"kind":"api_available"}') ON CONFLICT(dedupe_key) DO NOTHING`)
    .run(randomUUID(), destination.data.scope_id, `position-review:${current.record_ref}`, JSON.stringify({ text }), now, now, now);
}

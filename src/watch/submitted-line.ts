import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { z } from "zod";
import { Decimal } from "decimal.js";
import { api_principal, restore_user_message } from "../adapters/http/protocol.js";
import type { SessionInput } from "../contracts/session.js";
import { chart_retest_trigger, price_cross_trigger, type PriceCross } from "../contracts/watch.js";

const chart_line_trigger = z.union([price_cross_trigger, chart_retest_trigger]);

// Link only to the user's own, immutable submission. A current chart, an Agent drawing
// with the same price or a nearby message cannot establish which level the user meant.
export function get_watch_chart_line(input_text: string, trigger_json: SQLOutputValue | undefined) {
  if (typeof trigger_json !== "string") return;
  const trigger = chart_line_trigger.safeParse(JSON.parse(trigger_json)).data;
  return trigger && get_submitted_line(input_text, trigger);
}

function get_submitted_line(input_text: string, trigger: z.infer<typeof chart_line_trigger>) {
  const discussion = restore_user_message(input_text).discussion;
  if (!discussion || discussion.instrument !== trigger.instrument || trigger.price === undefined) return;
  const price = trigger.price;
  const matches = discussion.annotations.flatMap((mark, annotation_index) => {
    if (trigger.line && trigger.line.annotation_index !== annotation_index) return [];
    if (!("kind" in mark) || mark.kind !== "horizontal_line" || !new Decimal(price).eq(mark.price)) return [];
    return [{ annotation_index, instrument: discussion.instrument, interval: discussion.interval,
      as_of_ms: discussion.as_of_ms, start_ms: mark.start_ms, price: mark.price, direction: trigger.direction }];
  });
  return matches.length === 1 ? matches[0] : undefined;
}

export function is_price_cross_line_valid(db: DatabaseSync, input: SessionInput, trigger: PriceCross) {
  if (!trigger.line) return true;
  if (input.channel !== "http") return false;
  const source = db.prepare(`SELECT e.payload_json->>'$.text' input_text FROM inbox_events e
    JOIN conversation_scopes c ON c.id=e.scope_id AND c.kind='session'
    WHERE c.session_id=? AND e.id=? AND e.seq<=? AND e.kind='user_message' AND e.source='http' AND e.principal_json=?`)
    .get(input.session_ref, trigger.line.event_ref, input.seq, JSON.stringify(api_principal));
  const line = typeof source?.input_text === "string" && get_submitted_line(source.input_text, trigger);
  return !!line && line.start_ms <= line.as_of_ms && line.as_of_ms <= input.now;
}

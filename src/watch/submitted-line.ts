import type { SQLOutputValue } from "node:sqlite";
import { z } from "zod";
import { Decimal } from "decimal.js";
import { restore_user_message } from "../adapters/http/protocol.js";
import { chart_retest_trigger, price_cross_trigger } from "../contracts/watch.js";

// Link only to the user's own, immutable submission. A current chart, an Agent drawing
// with the same price or a nearby message cannot establish which level the user meant.
export function get_watch_chart_line(input_text: string, trigger_json: SQLOutputValue | undefined) {
  if (typeof trigger_json !== "string") return;
  const trigger = z.union([price_cross_trigger, chart_retest_trigger]).safeParse(JSON.parse(trigger_json)).data;
  if (!trigger) return;
  const discussion = restore_user_message(input_text).discussion;
  if (!discussion || discussion.instrument !== trigger.instrument) return;
  const matches = discussion.annotations.flatMap((mark, annotation_index) => {
    if (trigger.kind === "chart_retest" && trigger.line && trigger.line.annotation_index !== annotation_index) return [];
    if (!("kind" in mark) || mark.kind !== "horizontal_line" || !new Decimal(trigger.price).eq(mark.price)) return [];
    return [{ annotation_index, instrument: discussion.instrument, interval: discussion.interval,
      as_of_ms: discussion.as_of_ms, start_ms: mark.start_ms, price: mark.price, direction: trigger.direction }];
  });
  return matches.length === 1 ? matches[0] : undefined;
}

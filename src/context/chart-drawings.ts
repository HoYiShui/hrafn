import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { Decimal } from "decimal.js";
import { z } from "zod";
import { chart_drawing, chart_drawing_result, type ChartDrawing } from "../contracts/chart.js";
import { is_same_chart_market, type ChartAnnotation, type ChartMarket, type DiscussionAttachment } from "../contracts/session-dialogue.js";

const drawing_writes = `t.tool_name IN ('draw_chart','update_drawing','remove_drawing') AND t.status='succeeded'
  AND t.canonical_call_id IS NULL AND t.host_call_id=t.id`;
const revoked = `r.error_json->>'$.kind' IS 'access_denied' AND r.error_json->>'$.model_call_ref' IS t.model_call_id`;

export function has_original_chart_reply(db: DatabaseSync, input_ref: string) {
  return !!db.prepare(`SELECT 1 FROM inbox_events e JOIN agent_runs r ON r.id=e.run_id AND r.scope_id=e.scope_id
    JOIN tool_calls t ON t.id=e.processing_json->>'$.tool_call_ref' AND t.input_id=e.id
    JOIN outbox_messages o ON o.id=e.processing_json->>'$.message_ref' AND o.scope_id=e.scope_id AND o.operation='send'
      AND o.dedupe_key=(CASE WHEN e.source='http' THEN 'http:reply:' ELSE 'telegram:reply:' END)||e.id
    WHERE e.id=? AND e.processing_json->>'$.kind'='session' AND e.processing_json->>'$.outcome.kind'='reply'
      AND NOT (${revoked}) AND NOT (o.status='sent' AND o.delivery_result_json->>'$.kind' IS 'sent'
        AND o.result_remote_message_id IS NOT NULL AND json_type(o.delivery_result_json,'$.replacement_text') IS 'text')`).get(input_ref);
}

export function list_input_chart_drawings(db: DatabaseSync, input_ref: string) {
  return db.prepare(`SELECT t.result_json FROM inbox_events e JOIN agent_runs r ON r.id=e.run_id AND r.scope_id=e.scope_id
    JOIN tool_calls t ON t.input_id=e.id AND ${drawing_writes} WHERE e.id=? AND NOT (${revoked}) ORDER BY t.rowid`)
    .all(input_ref).flatMap(row => chart_drawing_result.parse(JSON.parse(z.string().parse(row.result_json))).chart_drawings);
}

const owned_drawing_writes = `FROM inbox_events a JOIN inbox_events e ON e.scope_id=a.scope_id AND e.seq<=a.seq
    AND e.source=a.source AND e.principal_json=a.principal_json AND e.kind='user_message'
    AND e.payload_json->'$.target' IS a.payload_json->'$.target'
    AND (e.id=a.id OR (e.processing_json->>'$.kind'='session' AND e.processing_json->>'$.outcome.kind'='reply'
      AND json_type(e.processing_json,'$.message_ref')='text'))
  JOIN agent_runs r ON r.id=e.run_id AND r.scope_id=e.scope_id
  JOIN tool_calls t ON t.input_id=e.id AND ${drawing_writes}
  JOIN json_each(t.result_json,'$.chart_drawings') d`;
const revision_columns = `d.value,e.seq,t.rowid call_order,d.key ordinal,
  row_number() OVER (PARTITION BY d.value->>'$.drawing_ref' ORDER BY e.seq DESC,t.rowid DESC) latest,
  group_concat(e.id) OVER drawing_history AS input_refs, max(${revoked}) OVER drawing_history AS revoked`;
const drawing_history = `WINDOW drawing_history AS (PARTITION BY d.value->>'$.drawing_ref')`;

function parse_readable_drawing(row: Record<string, SQLOutputValue>, is_input_readable: (ref: string) => boolean) {
  if (row.revoked === 1 || !z.string().parse(row.input_refs).split(",").every(is_input_readable)) return;
  return chart_drawing.parse(JSON.parse(z.string().parse(row.value)));
}

export function create_chart_reply_reader(db: DatabaseSync, input_ref: string, is_reply_current: (ref: string) => boolean) {
  const readable = new Map<string, boolean>([[input_ref, true]]);
  return (ref: string) => {
    const saved = readable.get(ref);
    if (saved !== undefined) return saved;
    const current = has_original_chart_reply(db, ref) && is_reply_current(ref);
    readable.set(ref, current);
    return current;
  };
}

export function get_owned_chart_drawing(db: DatabaseSync, input_ref: string, drawing_ref: string, is_input_readable: (ref: string) => boolean,
  through_revision = Number.MAX_SAFE_INTEGER) {
  const row = db.prepare(`WITH revisions AS (SELECT ${revision_columns} ${owned_drawing_writes}
    WHERE a.id=? AND d.value->>'$.drawing_ref'=? AND d.value->>'$.revision'<=? ${drawing_history})
    SELECT * FROM revisions WHERE latest=1`).get(input_ref, drawing_ref, through_revision);
  return row ? parse_readable_drawing(row, is_input_readable) : undefined;
}

function get_price_deltas(original: ChartDrawing["annotation"], adjusted: ChartAnnotation) {
  function delta(before: string, after: string) {
    // Integer annotations have no significant-digit limit. Allow four fractional places and a carry.
    const Price = Decimal.clone({ precision: Math.max(before.length, after.length) + 5 });
    return new Price(after).minus(before).toFixed();
  }
  if ("direction" in original || "direction" in adjusted) {
    if ("direction" in original && "direction" in adjusted) return {
      entry: delta(original.entry, adjusted.entry), take_profit: delta(original.take_profit, adjusted.take_profit),
      stop_loss: delta(original.stop_loss, adjusted.stop_loss),
    };
    return;
  }
  if (original.kind === "horizontal_line" || adjusted.kind === "horizontal_line") {
    if (original.kind === "horizontal_line" && adjusted.kind === "horizontal_line") return { price: delta(original.price, adjusted.price) };
    return;
  }
  if (original.kind === adjusted.kind) return {
    start_price: delta(original.start_price, adjusted.start_price), end_price: delta(original.end_price, adjusted.end_price),
  };
}

const fibonacci_ratios = ["0", "0.236", "0.382", "0.5", "0.618", "0.786", "1"] as const;

export function get_discussion_fibonacci_levels(discussion: DiscussionAttachment) {
  return discussion.annotations.flatMap((mark, annotation_index) => {
    if (!("kind" in mark) || mark.kind !== "fibonacci_retracement") return [];
    const Price = Decimal.clone({ precision: Math.max(mark.start_price.length, mark.end_price.length) + 5 });
    const start = new Price(mark.start_price);
    const end = new Price(mark.end_price);
    const distance = start.minus(end);
    return [{
      annotation_index, direction: start.lt(end) ? "low_to_high" : "high_to_low",
      levels: fibonacci_ratios.map(ratio => ({ ratio, price: end.plus(distance.times(ratio)).toFixed() })),
    }];
  });
}

export function get_discussion_position_metrics(discussion: DiscussionAttachment) {
  return discussion.annotations.flatMap((mark, annotation_index) => {
    if (!("direction" in mark)) return [];
    const entry = new Decimal(mark.entry);
    const sign = mark.direction === "long" ? "1" : "-1";
    const risk = entry.minus(mark.stop_loss).times(sign);
    const reward = new Decimal(mark.take_profit).minus(entry).times(sign);
    if (!risk.gt(0) || !reward.gt(0)) return [];
    return [{ annotation_index, risk_per_unit: risk.toFixed(), reward_per_unit: reward.toFixed(),
      reward_to_risk: reward.div(risk).toFixed(2) }];
  });
}

export function get_verified_adjustments(db: DatabaseSync, input_ref: string, discussion: DiscussionAttachment,
  is_reply_current: (ref: string) => boolean, historical?: (drawing_ref: string, refs: string[]) => void) {
  const readable = create_chart_reply_reader(db, input_ref, is_reply_current);
  return discussion.adjustments?.flatMap(({ annotation_index, drawing_ref, revision }) => {
    const adjusted = discussion.annotations[annotation_index];
    const sources = new Set<string>();
    const original = get_owned_chart_drawing(db, input_ref, drawing_ref, ref => {
      if (ref === input_ref || !readable(ref)) return false;
      if (historical) sources.add(ref);
      return true;
    }, historical ? revision : undefined);
    if (!adjusted || !original || original.removed || original.revision !== revision || original.as_of_ms > discussion.as_of_ms
      || !is_same_chart_market(original, discussion)) return [];
    const price_delta = get_price_deltas(original.annotation, adjusted);
    if (!price_delta) return [];
    historical?.(drawing_ref, [...sources]);
    return [{ annotation_index, original_author: "agent", original, adjusted_author: "user", adjusted, price_delta }];
  }) ?? [];
}

export function list_owned_chart_drawings(db: DatabaseSync, input_ref: string, { instrument, interval }: ChartMarket, offset: number,
  is_input_readable: (ref: string) => boolean) {
  const page_size = 32;
  const drawings: ChartDrawing[] = [];
  let skipped = 0;
  const rows = db.prepare(`WITH revisions AS (SELECT ${revision_columns} ${owned_drawing_writes}
    WHERE a.id=? ${drawing_history}) SELECT * FROM revisions
    WHERE latest=1 AND value->>'$.instrument'=? AND value->>'$.interval'=? AND value->>'$.removed'=0
    ORDER BY seq DESC,call_order DESC,ordinal`);
  for (const row of rows.iterate(input_ref, instrument, interval)) {
    const drawing = parse_readable_drawing(row, is_input_readable);
    if (!drawing) continue;
    if (skipped < offset) { skipped++; continue; }
    if (drawings.length === page_size) return { drawings, next_drawing_offset: offset + page_size };
    drawings.push(drawing);
  }
  return { drawings, next_drawing_offset: null };
}

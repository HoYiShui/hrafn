import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { chart_context, is_same_chart_market, watch_layer } from "../contracts/session-dialogue.js";
import { market_watch_reply } from "../contracts/watch.js";
import { client_principal } from "./dialogue-evidence.js";
import { list_watch_chart_drawings, readable_http_market_reply } from "./watch-charts.js";

// A viewport is a client report. Geometry and labels must come from the published Watch receipt.
export function get_reported_watch_layer(db: DatabaseSync, session: string, active: string, is_readable: (ref: string) => boolean) {
  const row = db.prepare(`SELECT e.id,e.seq,a.payload_json
    FROM inbox_events a JOIN conversation_scopes c ON c.id=a.scope_id AND c.kind='session'
    JOIN trading_sessions s ON s.id=c.session_id AND s.id=?
    JOIN outbox_messages m ON m.id=a.payload_json->>'$.watch_layer.message_ref' AND m.scope_id=a.scope_id
    JOIN inbox_events e ON e.id=substr(m.dedupe_key, length('${market_watch_reply}')+1)
      AND m.dedupe_key='${market_watch_reply}'||e.id AND e.scope_id=a.scope_id AND e.seq<a.seq
    WHERE a.id=? AND a.source='http' AND a.kind='user_message' AND a.principal_json=?
      AND m.finished_at<=a.received_at AND ${readable_http_market_reply}`).get(session, active, client_principal);
  if (!row) return;
  const input_ref = z.uuid().parse(row.id);
  if (!is_readable(input_ref)) return;
  const hint = z.object({ chart_context, watch_layer }).safeParse(JSON.parse(z.string().parse(row.payload_json)));
  if (!hint.success) return;
  const { chart_context: viewport, watch_layer: layer } = hint.data;
  const drawings = list_watch_chart_drawings(db, session, input_ref).filter(drawing =>
    layer.drawing_refs.includes(drawing.drawing_ref) && !drawing.removed && is_same_chart_market(viewport, drawing)
    && drawing.as_of_ms <= viewport.as_of_ms);
  if (drawings.length !== layer.drawing_refs.length) return;
  return { seq: row.seq, drawings };
}

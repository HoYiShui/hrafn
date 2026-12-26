import { z } from "zod";
import { fill_fact } from "../adapters/exchanges/hyperliquid/observations.js";
import { market_instrument } from "../contracts/market.js";
import { define_operation } from "../store/db-operation.js";
import { fill_history_query, get_episode_history_grants, select_model_facts } from "./episode-history.js";
import { can_read_client_session } from "./session-dialogue.js";

export const chart_fill_query = z.strictObject({ instrument: market_instrument,
  from_ms: z.string().regex(/^\d+$/).transform(Number).pipe(z.int().nonnegative()),
  through_ms: z.string().regex(/^\d+$/).transform(Number).pipe(z.int().nonnegative()),
}).refine(({ from_ms, through_ms }) => from_ms <= through_ms);

const fill_page_limit = 500;
const chart_fill_row = z.object({ fill_ref: z.uuid(), source_ref: z.uuid(), source_revision: z.int().positive(),
  executed_at_ms: z.int().nonnegative(), content_json: z.string() });

// The chart uses Hyperliquid mainnet perpetual candles. The market and direction
// come from the fill's own observation, never the session default or a later order snapshot.
const select_chart_fills = select_model_facts({
  columns: `f.id fill_ref,o.revision source_revision,o.content_json,f.executed_at executed_at_ms`,
  scope: `${fill_history_query.scope}
    AND f.origin_session_id=s.id AND f.attribution_source IN ('submission','user','exchange')
    AND (f.attribution_source<>'user' OR a.id IS NOT NULL)
    AND f.exchange_namespace='perp' AND permitted.value IS NOT NULL
    AND EXISTS (SELECT 1 FROM accounts ac WHERE ac.id=f.account_id AND ac.exchange='hyperliquid' AND ac.network='MAINNET')
    AND o.kind='observation' AND o.source LIKE 'hyperliquid:%'
    AND o.content_json->>'$.market'=?3 AND f.executed_at BETWEEN ?4 AND ?5
    AND o.content_json->>'$.account_id'=f.account_id
    AND o.content_json->>'$.exchange_namespace'=f.exchange_namespace
    AND o.content_json->>'$.exchange_fill_id'=f.exchange_fill_id
    AND o.content_json->>'$.executed_at'=f.executed_at
    AND o.content_json->>'$.price'=f.price AND o.content_json->>'$.quantity'=f.quantity
    AND o.content_json->>'$.fee' IS f.fee AND o.content_json->>'$.fee_asset' IS f.fee_asset`,
});

export const list_chart_fills = define_operation("read", z.strictObject({ session_ref: z.uuid(),
  instrument: market_instrument, from_ms: z.int().nonnegative(), through_ms: z.int().nonnegative(),
}), (db, { session_ref, instrument, from_ms, through_ms }) => {
  if (!can_read_client_session(db, session_ref)) return null;
  const rows = db.prepare(`${select_chart_fills} ORDER BY f.executed_at DESC,f.id DESC LIMIT ${fill_page_limit + 1}`)
    .all(session_ref, get_episode_history_grants(db, session_ref), instrument, from_ms, through_ms);
  const fills = rows.slice(0, fill_page_limit).reverse().flatMap(raw => {
    const row = chart_fill_row.safeParse(raw);
    if (!row.success) return [];
    const { fill_ref, source_ref, source_revision, executed_at_ms, content_json } = row.data;
    const evidence = fill_fact.safeParse(JSON.parse(content_json));
    if (!evidence.success) return [];
    const { price, quantity, side, fee, fee_asset } = evidence.data;
    return [{ fill_ref, executed_at_ms, price, quantity, side, fee, fee_asset,
      source: { record_ref: source_ref, revision: source_revision } }];
  });
  return { fills, truncated: rows.length > fill_page_limit };
});

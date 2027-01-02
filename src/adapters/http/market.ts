import { live_candle_args, type HyperliquidLiveMarket } from "../exchanges/hyperliquid/public-live.js";
import type { PublicMarketReader } from "../exchanges/hyperliquid/public-market.js";
import { candle_interval_ms, candles_args, parse_market_result, type MarketResultByName } from "../../contracts/market.js";
import { reject_http, type ApiRequest, type ApiResponse } from "./server.js";

export const market_candles_path = "/v1/market/candles";
export const market_live_path = "/v1/market/live";

export function route_market_live(market: Pick<HyperliquidLiveMarket, "read_live_candle">, request: ApiRequest): ApiResponse {
  if (request.method !== "GET") reject_http(404, "NOT_FOUND");
  const { search_params } = request;
  if (search_params.size !== 2) reject_http(400, "INVALID_QUERY");
  const args = live_candle_args.safeParse({ instrument: search_params.get("instrument"), interval: search_params.get("interval") });
  if (!args.success) reject_http(400, "INVALID_QUERY");
  return { status: 200, body: { ...market.read_live_candle(args.data), schema_version: undefined } };
}

function parse_query_integer(value: string | null): number {
  return value !== null && /^[0-9]+$/.test(value) ? Number(value) : NaN;
}

const history_cache_limit = 32;
const history_cache_ms = 60_000;

export function create_market_candles_route(market: Pick<PublicMarketReader, "read_market">, shutdown: AbortSignal) {
  type CandlePage = MarketResultByName["get_candles"];
  const history = new Map<string, { expires_at: number; page: Promise<CandlePage> }>();

  return async function route_market_candles(request: ApiRequest): Promise<ApiResponse> {
    if (request.method !== "GET") reject_http(404, "NOT_FOUND");

    const { search_params, signal } = request;
    const as_of_ms = search_params.get("as_of_ms");
    if (search_params.size !== (as_of_ms === null ? 3 : 4)) reject_http(400, "INVALID_QUERY");
    const args = candles_args.safeParse({
      instrument: search_params.get("instrument"),
      interval: search_params.get("interval"),
      limit: parse_query_integer(search_params.get("limit")),
      ...(as_of_ms !== null && { as_of_ms: parse_query_integer(as_of_ms) }),
    });
    if (!args.success) reject_http(400, "INVALID_QUERY");

    const query = { tool_name: "get_candles", args: args.data } as const;
    const read_candles = async (read_signal: AbortSignal) => {
      const result = parse_market_result(query, await market.read_market(query, read_signal));
      if (result.kind !== "candles") throw new Error("Expected candle page");
      return result;
    };
    const { instrument, interval, limit, as_of_ms: cutoff } = args.data;
    const duration = candle_interval_ms[interval];
    // Reuse explicit, aligned history pages after a full interval has elapsed since the cutoff.
    const reusable = cutoff !== undefined && cutoff % duration === 0 && cutoff <= Date.now() - duration;
    let result: CandlePage;
    if (reusable) {
      const key = `${instrument}:${interval}:${limit}:${cutoff}`;
      const now = performance.now();
      let cached = history.get(key);
      if (!cached || now >= cached.expires_at) {
        history.delete(key);
        // The shared upstream read is bounded by the adapter and Core shutdown.
        const entry = { expires_at: now + history_cache_ms, page: read_candles(shutdown) };
        history.set(key, entry);
        const oldest = history.keys().next().value;
        if (history.size > history_cache_limit && oldest !== undefined) history.delete(oldest);
        const remove_entry = () => { if (history.get(key) === entry) history.delete(key); };
        void entry.page.then(page => {
          if (page.status !== "current" || page.missing_count !== 0) remove_entry();
        }, remove_entry);
        cached = entry;
      }
      result = await cached.page;
    } else result = await read_candles(signal);

    // Omit the HTTP server's default schema_version so the wire body is exactly candles_result.
    return { status: 200, body: { ...result, schema_version: undefined } };
  };
}

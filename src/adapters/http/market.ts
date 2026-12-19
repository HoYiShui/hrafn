import type { PublicMarketReader } from "../exchanges/hyperliquid/public-market.js";
import { candles_args, parse_market_result } from "../../contracts/market.js";
import { reject_http, type ApiRequest, type ApiResponse } from "./server.js";

export const market_candles_path = "/v1/market/candles";

function parse_query_integer(value: string | null): number {
  return value !== null && /^[0-9]+$/.test(value) ? Number(value) : NaN;
}

export async function route_market_candles(market: Pick<PublicMarketReader, "read_market">,
  request: ApiRequest): Promise<ApiResponse> {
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
  const result = parse_market_result(query, await market.read_market(query, signal));
  // Omit the HTTP server's default schema_version so the wire body is exactly candles_result.
  return { status: 200, body: { ...result, schema_version: undefined } };
}

import { Decimal } from "decimal.js";
import { z } from "zod";
import { public_market_result, ticker, type PublicMarketRequest } from "../contracts/public-market.js";

export const public_market_feeds = {
  tickers: "https://api.bybit.com/v5/market/tickers?category=linear",
  blocks: "https://blockstream.info/api/blocks",
};
const time = z.int().positive();
const envelope = z.object({ retCode: z.literal(0), time });
const tickers = envelope.extend({ result: z.object({ category: z.literal("linear"), list: z.array(z.looseObject({ symbol: z.string() })).min(1) }) });
const book = envelope.extend({ result: z.object({ s: z.string(), ts: time, cts: time.optional(), b: z.unknown(), a: z.unknown() }) });
const blocks = z.array(z.object({ id: z.string(), height: z.int(), timestamp: time, tx_count: z.int(), size: z.int(), weight: z.int() }));

function get_ticker(row: z.infer<typeof tickers>["result"]["list"][number]) {
  const next = row.nextFundingTime;
  const field = (value: unknown) => value === "" || value == null ? null : value;
  return ticker.parse({ symbol: row.symbol, funding_rate: field(row.fundingRate),
    funding_interval_hours: field(row.fundingIntervalHour),
    next_funding_at_ms: next == null || next === "" || next === "0" ? null : Number(z.string().regex(/^\d+$/).parse(next)),
    open_interest_base: field(row.openInterest), open_interest_value_usdt: field(row.openInterestValue),
    price_change_24h_fraction: field(row.price24hPcnt) });
}

export async function read_public_market(request: PublicMarketRequest, signal: AbortSignal,
  read: (url: string, signal: AbortSignal) => Promise<string>): Promise<z.infer<typeof public_market_result>> {
  const { tool_name: research_tool, args } = request;
  const attempted_at_ms = Date.now();
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(8000)]);
  const known_at_ms = args.known_at_ms ?? null;
  let url = research_tool === "get_bitcoin_blocks" ? public_market_feeds.blocks : public_market_feeds.tickers;
  let reading = false;
  async function read_json() {
    deadline.throwIfAborted();
    reading = true;
    const body = await read(url, deadline);
    deadline.throwIfAborted();
    reading = false;
    return JSON.parse(body);
  }
  function observation(source_time_ms?: number) {
    const retrieved_at_ms = Date.now();
    return { research_tool, url, retrieved_at_ms, known_at_ms, untrusted: true,
      observed_after_cutoff: known_at_ms !== null && retrieved_at_ms > known_at_ms,
      source_after_cutoff: known_at_ms === null || source_time_ms === undefined ? null : source_time_ms > known_at_ms };
  }
  try {
    if (research_tool === "get_bitcoin_blocks") {
      const rows = blocks.parse(await read_json());
      return public_market_result.parse({ ...observation(), source: "blockstream_bitcoin_mainnet",
        blocks: rows.map(row => ({ hash: row.id, height: row.height, header_time_ms: row.timestamp * 1000,
          transaction_count: row.tx_count, size_bytes: row.size, weight_units: row.weight })) });
    }
    const feed = tickers.parse(await read_json());
    const listed = new Map(feed.result.list.filter(row => row.deliveryTime === "0" && /^[A-Z0-9]+USDT$/.test(row.symbol))
      .map(row => [row.symbol, row]));
    if (!listed.size) throw new Error("Missing perpetuals");
    const source = "bybit_linear";
    if ("symbols" in args) {
      const symbols = [...new Set(args.symbols)];
      const rows = symbols.flatMap(symbol => {
        const row = listed.get(symbol);
        return row ? [get_ticker(row)] : [];
      });
      rows.sort(({ price_change_24h_fraction: a }, { price_change_24h_fraction: b }) =>
        a === null ? (b === null ? 0 : 1) : b === null ? -1 : new Decimal(b).cmp(a));
      return public_market_result.parse({ ...observation(feed.time), source, server_time_ms: feed.time,
        ranked_by_24h_change_desc: rows, missing_symbols: symbols.filter(symbol => !listed.has(symbol)) });
    }
    // Only exchange-listed public identifiers may leave the host. Never interpolate free-form model input.
    const symbol = listed.get(args.symbol)?.symbol;
    if (!symbol) return { research_tool, url, attempted_at_ms, error: "symbol_unavailable" };
    url = `https://api.bybit.com/v5/market/orderbook?category=linear&symbol=${symbol}&limit=5`;
    const { result } = book.parse(await read_json());
    if (result.s !== symbol) throw new Error("Unexpected symbol");
    return public_market_result.parse({ ...observation(result.ts), source, symbol, generated_at_ms: result.ts,
      matching_engine_at_ms: result.cts ?? null, bids: result.b, asks: result.a });
  } catch {
    signal.throwIfAborted();
    return { research_tool, url, attempted_at_ms, error: deadline.aborted ? "timeout" : reading ? "source_unavailable" : "invalid_response" };
  }
}

import { Decimal } from "decimal.js";
import { public_source_read_timeout_ms } from "../contracts/research.js";
import { z } from "zod";
import { order_book_levels, public_market_result, ticker, type PublicMarketRequest } from "../contracts/public-market.js";

export const public_market_feeds = {
  tickers: "https://api.bybit.com/v5/market/tickers?category=linear",
  binance_spot_tickers: "https://data-api.binance.vision/api/v3/ticker/price",
  binance_spot_depth: "https://data-api.binance.vision/api/v3/depth",
  blocks: "https://blockstream.info/api/blocks",
};
const time = z.int().positive();
const envelope = z.object({ retCode: z.literal(0), time });
const tickers = envelope.extend({ result: z.object({ category: z.literal("linear"), list: z.array(z.looseObject({ symbol: z.string() })).min(1) }) });
const book = envelope.extend({ result: z.object({ s: z.string(), ts: time, cts: time.optional(), b: z.unknown(), a: z.unknown() }) });
const spot_tickers = z.array(z.object({ symbol: z.string() })).min(1);
const spot_book = z.object({ lastUpdateId: z.int().nonnegative(), bids: order_book_levels, asks: order_book_levels });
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

function get_spot_spread({ bids, asks }: z.infer<typeof spot_book>) {
  if (bids.some(([price], i) => i > 0 && new Decimal(bids[i - 1]![0]).lte(price))
    || asks.some(([price], i) => i > 0 && new Decimal(asks[i - 1]![0]).gte(price))) throw new Error("Unsorted spot book");
  const bid = bids[0]?.[0];
  const ask = asks[0]?.[0];
  if (bid === undefined || ask === undefined) return null;
  if (new Decimal(ask).lt(bid)) throw new Error("Crossed spot book");
  // The combined input lengths cover all integer and fractional digits in the difference.
  const QuotePrice = Decimal.clone({ precision: bid.length + ask.length });
  return new QuotePrice(ask).minus(bid).toFixed();
}

export async function read_public_market(request: PublicMarketRequest, signal: AbortSignal,
  read: (url: string, signal: AbortSignal) => Promise<string>): Promise<z.infer<typeof public_market_result>> {
  const { tool_name: research_tool, args } = request;
  const attempted_at_ms = Date.now();
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(public_source_read_timeout_ms)]);
  const known_at_ms = args.known_at_ms ?? null;
  let url = research_tool === "get_bitcoin_blocks" ? public_market_feeds.blocks
    : research_tool === "get_spot_order_book" ? public_market_feeds.binance_spot_tickers : public_market_feeds.tickers;
  let retrieved_at_ms = attempted_at_ms;
  let reading = false;
  async function read_json() {
    deadline.throwIfAborted();
    reading = true;
    const body = await read(url, deadline);
    retrieved_at_ms = Date.now();
    deadline.throwIfAborted();
    reading = false;
    return JSON.parse(body);
  }
  function observation(source_time_ms?: number) {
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
    if (request.tool_name === "get_spot_order_book") {
      const listed = spot_tickers.parse(await read_json());
      // Only a symbol that the public feed listed can select the depth request.
      const symbol = listed.find(row => row.symbol === request.args.symbol)?.symbol;
      if (!symbol) return { research_tool, url, attempted_at_ms, error: "symbol_unavailable" };
      url = `${public_market_feeds.binance_spot_depth}?symbol=${encodeURIComponent(symbol)}&limit=5`;
      const result = spot_book.parse(await read_json());
      return public_market_result.parse({ ...observation(), source: "binance_spot", symbol, generated_at_ms: null,
        last_update_id: result.lastUpdateId, bids: result.bids, asks: result.asks, spread_quote: get_spot_spread(result) });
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

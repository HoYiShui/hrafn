import { LosslessNumber, parse } from "lossless-json";
import { Decimal } from "decimal.js";
import { public_source_read_timeout_ms } from "../contracts/research.js";
import { z } from "zod";
import { market_candle, market_timestamp } from "../contracts/market.js";
import { get_candle_page, get_missing_candle_opens, order_book_levels, public_market_result, ticker,
  type CandleReadError, type PublicMarketRequest } from "../contracts/public-market.js";

export const public_market_feeds = {
  tickers: "https://api.bybit.com/v5/market/tickers?category=linear",
  binance_spot_tickers: "https://data-api.binance.vision/api/v3/ticker/price",
  binance_spot_depth: "https://data-api.binance.vision/api/v3/depth",
  binance_spot_klines: "https://data-api.binance.vision/api/v3/klines",
  backpack_markets: "https://api.backpack.exchange/api/v1/markets",
  backpack_klines: "https://api.backpack.exchange/api/v1/klines",
  blocks: "https://blockstream.info/api/blocks",
  mempool: "https://blockstream.info/api/mempool",
  fees: "https://blockstream.info/api/fee-estimates",
};
const time = z.int().positive();
const envelope = z.object({ retCode: z.literal(0), time });
const tickers = envelope.extend({ result: z.object({ category: z.literal("linear"), list: z.array(z.looseObject({ symbol: z.string() })).min(1) }) });
const book = envelope.extend({ result: z.object({ s: z.string(), ts: time, cts: time.optional(), b: z.unknown(), a: z.unknown() }) });
const spot_tickers = z.array(z.object({ symbol: z.string() })).min(1);
const spot_book = z.object({ lastUpdateId: z.int().nonnegative(), bids: order_book_levels, asks: order_book_levels });
const fee_rate = z.instanceof(LosslessNumber).transform(rate => rate.toString());
const fee_estimates = z.object({ "1": fee_rate, "3": fee_rate, "6": fee_rate });
const mempool = z.object({ count: z.int(), vsize: z.int(), total_fee: z.int() });
const blocks = z.array(z.object({ id: z.string(), height: z.int(), timestamp: time, tx_count: z.int(), size: z.int(), weight: z.int() }));
const fields = market_candle.shape;
const spot_klines = z.array(z.tuple([fields.open_time_ms, fields.open, fields.high, fields.low,
  fields.close, fields.volume, fields.close_time_ms, z.unknown(), z.unknown(), z.unknown(), z.unknown(), z.unknown()]));

const backpack_markets = z.array(z.object({ symbol: z.string(), marketType: z.string(),
  quoteSymbol: z.string().min(1), baseSymbol: z.string().min(1) })).min(1);
const backpack_time = z.string().regex(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/).transform(value => {
  const iso = `${value.replace(" ", "T")}.000Z`;
  const timestamp = market_timestamp.parse(Date.parse(iso));
  if (new Date(timestamp).toISOString() !== iso) throw new Error("Invalid Backpack candle timestamp");
  return timestamp;
});
const backpack_klines = z.array(z.object({ start: backpack_time, end: backpack_time,
  open: fields.open, high: fields.high, low: fields.low, close: fields.close, volume: fields.volume }));

function parse_spot_candles(value: unknown) {
  return spot_klines.parse(value).map(([open_time_ms, open, high, low, close, volume, inclusive_end]) =>
    ({ open_time_ms, open, high, low, close, volume, close_time_ms: market_timestamp.parse(inclusive_end + 1) }));
}

function parse_mark_candles(value: unknown) {
  return backpack_klines.parse(value).map(({ start, end, ...prices }) => ({ ...prices, open_time_ms: start, close_time_ms: end }));
}

type CandleRequest = Extract<PublicMarketRequest, { tool_name: "get_spot_candles" | "get_mark_candles" }>;
function get_candle_identity({ tool_name, args }: CandleRequest) {
  const window = { ...args, end_time_ms: args.end_time_ms ?? args.known_at_ms };
  return tool_name === "get_spot_candles"
    ? { ...window, research_tool: tool_name, source: "binance_spot", basis: "spot_trade_ohlcv" } as const
    : { ...window, research_tool: tool_name, source: "backpack_perpetual", basis: "perpetual_mark_ohlc" } as const;
}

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
    : research_tool === "get_bitcoin_mempool" ? public_market_feeds.mempool
    : research_tool === "get_bitcoin_fees" ? public_market_feeds.fees
    : research_tool === "get_spot_candles" ? public_market_feeds.binance_spot_klines
    : research_tool === "get_mark_candles" ? public_market_feeds.backpack_klines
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
    return research_tool === "get_bitcoin_fees" ? parse(body) : JSON.parse(body);
  }
  function observation(source_time_ms?: number) {
    return { research_tool, url, retrieved_at_ms, known_at_ms, untrusted: true,
      observed_after_cutoff: known_at_ms !== null && retrieved_at_ms > known_at_ms,
      source_after_cutoff: known_at_ms === null || source_time_ms === undefined ? null : source_time_ms > known_at_ms };
  }
  function candle_failure(request: CandleRequest, error: CandleReadError) {
    return public_market_result.parse({ ...get_candle_identity(request), url, attempted_at_ms, error });
  }
  function candle_observation(request: CandleRequest, page: ReturnType<typeof get_candle_page>, candles: z.infer<typeof market_candle>[]) {
    for (const { low, high, open, close } of candles) {
      const floor = new Decimal(low);
      const ceiling = new Decimal(high);
      if (floor.gt(open) || floor.gt(close) || ceiling.lt(open) || ceiling.lt(close)) throw new Error("Invalid candle prices");
    }
    return { ...observation(), ...get_candle_identity(request), source_after_cutoff: false, candles,
      coverage: { start_time_ms: page.start, end_time_ms: page.page_end, next_start_time_ms: page.next_start_time_ms,
        missing_open_times_ms: get_missing_candle_opens(page, candles) } };
  }
  try {
    if (request.tool_name === "get_spot_candles" || request.tool_name === "get_mark_candles") {
      const args = request.args;
      signal.throwIfAborted();
      if (args.known_at_ms > attempted_at_ms) return candle_failure(request, "future_cutoff");
      const page = get_candle_page(args);
      if (!page.boundaries.size) return candle_failure(request, "no_closed_bars");
      if (request.tool_name === "get_mark_candles") {
        url = public_market_feeds.backpack_markets;
        const listed = backpack_markets.parse(await read_json());
        const market = listed.find(row => row.symbol === args.symbol && row.marketType === "PERP");
        if (!market) return candle_failure(request, "symbol_unavailable");
        const query = new URLSearchParams({ symbol: market.symbol, interval: args.interval, startTime: String(page.start / 1000),
          endTime: String(page.page_end / 1000), priceType: "Mark" });
        url = `${public_market_feeds.backpack_klines}?${query}`;
        const candles = parse_mark_candles(await read_json());
        return public_market_result.parse({ ...candle_observation(request, page, candles),
          quote_asset: market.quoteSymbol, base_asset: market.baseSymbol, volume_basis: "perpetual_trades" });
      }
      url = public_market_feeds.binance_spot_tickers;
      const listed = spot_tickers.parse(await read_json());
      const symbol = listed.find(row => row.symbol === args.symbol)?.symbol;
      if (!symbol) return candle_failure(request, "symbol_unavailable");
      const query = new URLSearchParams({ symbol, interval: args.interval, startTime: String(page.start),
        endTime: String(page.page_end - 1), limit: String(page.boundaries.size) });
      url = `${public_market_feeds.binance_spot_klines}?${query}`;
      const candles = parse_spot_candles(await read_json());
      return public_market_result.parse(candle_observation(request, page, candles));
    }
    if (research_tool === "get_bitcoin_mempool") {
      const pool = mempool.parse(await read_json());
      return public_market_result.parse({ ...observation(), source: "blockstream_bitcoin_mainnet", generated_at_ms: null,
        unconfirmed_transactions: pool.count, virtual_size_vbytes: pool.vsize, total_fee_sat: pool.total_fee });
    }
    if (research_tool === "get_bitcoin_fees") {
      const rates = fee_estimates.parse(await read_json());
      return public_market_result.parse({ ...observation(), source: "blockstream_bitcoin_mainnet", generated_at_ms: null,
        estimated_sat_per_vbyte_by_target_blocks: rates });
    }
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
      if (!symbol) return { research_tool: request.tool_name, url, attempted_at_ms, error: "symbol_unavailable" };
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
    if (!symbol) return { research_tool: request.tool_name, url, attempted_at_ms, error: "symbol_unavailable" };
    url = `https://api.bybit.com/v5/market/orderbook?category=linear&symbol=${symbol}&limit=5`;
    const { result } = book.parse(await read_json());
    if (result.s !== symbol) throw new Error("Unexpected symbol");
    return public_market_result.parse({ ...observation(result.ts), source, symbol, generated_at_ms: result.ts,
      matching_engine_at_ms: result.cts ?? null, bids: result.b, asks: result.a });
  } catch {
    signal.throwIfAborted();
    const error = deadline.aborted ? "timeout" : reading ? "source_unavailable" : "invalid_response";
    if (request.tool_name === "get_spot_candles" || request.tool_name === "get_mark_candles") return candle_failure(request, error);
    return { research_tool: request.tool_name, url, attempted_at_ms, error };
  }
}

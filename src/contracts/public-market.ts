import { z } from "zod";

const symbol = z.string().regex(/^[A-Z0-9]+USDT$/).describe("Public Bybit linear perpetual symbol, e.g. BTCUSDT.");
const time = z.int().positive();
const known_at_ms = z.int().nonnegative().optional().describe("Decision cutoff in Unix ms. Reads latest data only. Later retrieval is hindsight.");
export const public_market_catalog = {
  compare_perpetuals: [z.strictObject({ symbols: z.array(symbol).min(1), known_at_ms }),
    "Compare Bybit USDT perpetuals in one ticker response. Current funding rate as a fraction per stated interval (not settled), open interest in base units and USDT value as reported, ranked by 24h fractional price change. Check missing symbols, null fields and server time."],
  get_order_book: [z.strictObject({ symbol, known_at_ms }),
    "Read Bybit USDT perpetual order book depth. Up to five bid and ask levels [USDT price, base quantity]. Snapshot only, not executable liquidity."],
  get_bitcoin_blocks: [z.strictObject({ known_at_ms }),
    "Read recent Bitcoin mainnet block transaction counts, sizes and weights from Blockstream. Header times are miner timestamps, not observation times."],
} as const;

type Catalog = typeof public_market_catalog;
export type PublicMarketRequest = { [K in keyof Catalog]: { tool_name: K, args: z.infer<Catalog[K][0]> } }[keyof Catalog];
const decimal = z.string().regex(/^-?\d+(?:\.\d+)?$/);
const unsigned = z.string().regex(/^\d+(?:\.\d+)?$/);
const positive = unsigned.refine(value => /[1-9]/.test(value));
export const ticker = z.strictObject({ symbol, funding_rate: decimal.nullable(), funding_interval_hours: positive.nullable(),
  next_funding_at_ms: time.nullable(), open_interest_base: unsigned.nullable(), open_interest_value_usdt: unsigned.nullable(),
  price_change_24h_fraction: decimal.nullable() });
const levels = z.array(z.tuple([positive, positive])).min(1).max(5);
const observation = z.strictObject({ url: z.url(), retrieved_at_ms: time, known_at_ms: known_at_ms.unwrap().nullable(),
  observed_after_cutoff: z.boolean(), source_after_cutoff: z.boolean().nullable(), untrusted: z.literal(true) });
export const public_market_result = z.union([
  observation.extend({ research_tool: z.literal("compare_perpetuals"), source: z.literal("bybit_linear"), server_time_ms: time,
    ranked_by_24h_change_desc: z.array(ticker), missing_symbols: z.array(symbol) }),
  observation.extend({ research_tool: z.literal("get_order_book"), source: z.literal("bybit_linear"), symbol,
    generated_at_ms: time, matching_engine_at_ms: time.nullable(), bids: levels, asks: levels }),
  observation.extend({ research_tool: z.literal("get_bitcoin_blocks"), source: z.literal("blockstream_bitcoin_mainnet"),
    blocks: z.array(z.strictObject({ hash: z.string().regex(/^[a-f0-9]{64}$/), height: z.int().nonnegative(),
      header_time_ms: time, transaction_count: z.int().positive(), size_bytes: z.int().positive(), weight_units: z.int().positive() })).min(1) }),
  z.strictObject({ research_tool: z.enum(Object.keys(public_market_catalog) as (keyof Catalog)[]), url: z.url(), attempted_at_ms: time,
    error: z.enum(["source_unavailable", "invalid_response", "symbol_unavailable", "timeout"]) }),
]);

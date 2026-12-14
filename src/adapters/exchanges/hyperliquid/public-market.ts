import { isLosslessNumber, parse, type LosslessNumber } from "lossless-json";
import { z } from "zod";
import type { MarketWatchSource } from "../../../contracts/market-watch.js";
import { book_stale_after_ms, candles_result, default_candle_count, get_candle_window, market_context_fields,
  market_instrument, market_snapshot_result, market_timestamp, nonnegative_market_decimal, positive_market_decimal,
  public_market_identity, type MarketArgsByName, type MarketTool } from "../../../contracts/market.js";
import { check_json_keys } from "../../../contracts/strict-json.js";
import { Finance } from "../wire.js";

const info_url = "https://api.hyperliquid.xyz/info";
const response_limit = 512 * 1024;
const transient_network_codes = new Set([
  "EAI_AGAIN", "ECONNABORTED", "ECONNREFUSED", "ECONNRESET", "EHOSTUNREACH", "ENETUNREACH", "EPIPE", "ETIMEDOUT",
  "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT", "UND_ERR_SOCKET",
]);
const native_number = z.custom<LosslessNumber>(isLosslessNumber);
const native_time = native_number.transform(value => value.value)
  .pipe(z.string().regex(/^\d{1,16}$/)).transform(Number).pipe(market_timestamp);
const native_bar = z.object({ s: market_instrument, i: z.string(), t: native_time, T: native_time,
  o: positive_market_decimal, h: positive_market_decimal, l: positive_market_decimal, c: positive_market_decimal,
  v: nonnegative_market_decimal });
const native_candle_rows = z.array(z.unknown()).max(200);
const native_bars = native_candle_rows.pipe(z.array(native_bar));
const native_candle_open = z.object({ t: native_number });
const native_context = z.tuple([z.object({ universe: z.array(z.object({ name: z.string() })).max(1024) }),
  z.array(z.unknown()).max(1024)]);
const asset_fields = z.object({ markPx: positive_market_decimal.nullish(), oraclePx: positive_market_decimal.nullish(),
  funding: market_context_fields.shape.funding_rate.nullish(), openInterest: nonnegative_market_decimal.nullish() });
const native_level = z.object({ px: positive_market_decimal, sz: positive_market_decimal });
const side = z.array(native_level).max(20);
const native_book = z.object({ coin: market_instrument, time: native_time, levels: z.tuple([side, side]) });

type PublicQuery = { type: "metaAndAssetCtxs" }
  | { type: "l2Book"; coin: MarketArgsByName["get_market_snapshot"]["instrument"] }
  | { type: "candleSnapshot"; req: { coin: MarketArgsByName["get_candles"]["instrument"];
      interval: MarketArgsByName["get_candles"]["interval"]; startTime: number; endTime: number } };

async function read_body_bounded(body: ReadableStream<Uint8Array>) {
  const stream = body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await stream.read();
      if (done) return Buffer.concat(chunks, bytes);
      bytes += value.byteLength;
      if (bytes > response_limit) return null;
      chunks.push(value);
    }
  } finally {
    void stream.cancel().catch(() => {});
    stream.releaseLock();
  }
}

function is_transient_network_error(error: unknown): boolean {
  if (!(error instanceof Error) || error.name === "AbortError") return false;
  if (error instanceof AggregateError) {
    return error.errors.length > 0 && error.errors.every(is_transient_network_error);
  }
  if ("code" in error && typeof error.code === "string") return transient_network_codes.has(error.code);
  return is_transient_network_error(error.cause);
}

async function request_public_info(query: PublicQuery, signal: AbortSignal) {
  try {
    signal.throwIfAborted();
    const response = await fetch(info_url, { method: "POST", redirect: "error", credentials: "omit",
      headers: { "content-type": "application/json" }, body: JSON.stringify(query), signal });
    if (response.status !== 200) {
      void response.body?.cancel().catch(() => {});
      return { kind: "request_failed" } as const;
    }
    const bytes = response.body && await read_body_bounded(response.body);
    return bytes ? { kind: "body", bytes } as const : { kind: "invalid_response" } as const;
  } catch (error) {
    return { kind: "request_failed", retry: is_transient_network_error(error) } as const;
  }
}

async function query_public_info<T>(query: PublicQuery, caller: AbortSignal, decode: (raw: unknown) => T) {
  const signal = AbortSignal.any([caller, AbortSignal.timeout(2000)]);
  let result = await request_public_info(query, signal);
  if (result.kind === "request_failed" && result.retry && !signal.aborted) {
    result = await request_public_info(query, signal);
  }
  caller.throwIfAborted();
  if (signal.aborted) return { kind: "request_failed" } as const;
  if (result.kind !== "body") return { kind: result.kind } as const;
  try {
    const body = new TextDecoder("utf-8", { fatal: true }).decode(result.bytes);
    const raw: unknown = parse(body);
    check_json_keys(body, "__proto__");
    return { kind: "data", value: decode(raw) } as const;
  } catch {
    return { kind: "invalid_response" } as const;
  }
}

function decode_candles(raw: unknown, args: MarketArgsByName["get_candles"], window: ReturnType<typeof get_candle_window>) {
  const { start, end, duration } = window;
  const selected = new Map<number, z.infer<typeof native_bar>>();
  for (const bar of native_bars.parse(raw)) {
    if (bar.s !== args.instrument || bar.i !== args.interval || bar.t % duration !== 0 || bar.T - bar.t !== duration - 1) {
      throw new Error("Unexpected candle identity or interval");
    }
    if (bar.t < start || bar.T >= end) continue;
    const low = new Finance(bar.l);
    const high = new Finance(bar.h);
    if (selected.has(bar.t) || low.gt(high) || low.gt(bar.o) || low.gt(bar.c) || high.lt(bar.o) || high.lt(bar.c)) {
      throw new Error("Invalid closed candle");
    }
    selected.set(bar.t, bar);
  }
  return [...selected.values()].sort((a, b) => a.t - b.t).map(bar => ({
    open_time_ms: bar.t, close_time_ms: bar.T + 1, open: bar.o, high: bar.h, low: bar.l, close: bar.c, volume: bar.v,
  }));
}

function decode_watch_candles(raw: unknown, args: MarketArgsByName["get_candles"], window: ReturnType<typeof get_candle_window>) {
  const { start, end, duration } = window;
  const buckets = new Map<number, unknown[]>();
  for (const row of native_candle_rows.parse(raw)) {
    // A row without an exact open time could belong to the current bucket.
    const { t } = native_candle_open.parse(row);
    const time = new Finance(t.value);
    // A nonzero significand can underflow to zero at extreme exponents.
    if (!time.isInteger() || (time.isZero() && /^[^e]*[1-9]/i.test(t.value))) {
      throw new Error("Unlocatable candle open time");
    }
    const open_time_ms = market_timestamp.parse(time.toNumber());
    if (open_time_ms < start || open_time_ms >= end) continue;
    const open = open_time_ms - open_time_ms % duration;
    const bucket = buckets.get(open);
    if (bucket) bucket.push(row);
    else buckets.set(open, [row]);
  }
  const candles: ReturnType<typeof decode_candles> = [];
  for (let open = end - duration; open >= start; open -= duration) {
    const bucket = buckets.get(open);
    if (!bucket) break;
    try {
      candles.unshift(...decode_candles(bucket, args, window));
    } catch (error) {
      if (open === end - duration) throw error;
      break;
    }
  }
  return candles;
}

function decode_asset_context(raw: unknown, { instrument }: MarketArgsByName["get_market_snapshot"]) {
  const [{ universe }, contexts] = native_context.parse(raw);
  const names = universe.map(asset => asset.name);
  if (names.length !== contexts.length || new Set(names).size !== names.length) throw new Error("Mismatched perpetual universe");
  const index = names.indexOf(instrument);
  if (index < 0) return null;
  const { markPx, oraclePx, funding, openInterest } = asset_fields.parse(contexts[index]);
  const fields = { mark_price: markPx ?? null, oracle_price: oraclePx ?? null,
    funding_rate: funding ?? null, open_interest: openInterest ?? null };
  return Object.values(fields).some(value => value !== null) ? fields : null;
}

function decode_book(raw: unknown, { instrument }: MarketArgsByName["get_market_snapshot"]) {
  const { coin, time, levels: [[bid], [ask]] } = native_book.parse(raw);
  if (coin !== instrument || time > Date.now() || (bid && ask && new Finance(bid.px).gt(ask.px))) {
    throw new Error("Invalid book identity, time or prices");
  }
  return { source_time_ms: time, best_bid: bid ? { price: bid.px, quantity: bid.sz } : null,
    best_ask: ask ? { price: ask.px, quantity: ask.sz } : null };
}

export function create_hyperliquid_market(enabled: boolean) {
  async function get_candles(args: MarketArgsByName["get_candles"], signal: AbortSignal, decode = decode_candles) {
    const started = Date.now();
    const { instrument, interval, as_of_ms = started, limit = default_candle_count } = args;
    const common = { ...public_market_identity, kind: "candles", basis: "perpetual_trade_ohlcv",
      instrument, interval, as_of_ms, requested_count: limit };
    if (!enabled || as_of_ms > started) {
      return candles_result.parse({ ...common, observed_at_ms: started, status: "unavailable", source_time_ms: null,
        reason: enabled ? "future_cutoff" : "disabled" });
    }
    const window = get_candle_window(as_of_ms, interval, limit);
    const { start, end } = window;
    const result = end === 0 ? { kind: "data", value: [] } as const : await query_public_info({ type: "candleSnapshot",
      req: { coin: instrument, interval, startTime: start, endTime: end - 1 } }, signal, raw => decode(raw, args, window));
    const observed_at_ms = Math.max(started, Date.now());
    if (result.kind !== "data") return candles_result.parse({ ...common, status: "unavailable", reason: result.kind,
      source_time_ms: null, observed_at_ms });
    const candles = result.value;
    const latest = candles.at(-1)?.close_time_ms ?? null;
    return candles_result.parse({ ...common, status: latest === null ? "missing" : latest === end ? "current" : "stale",
      observed_at_ms, source_time_ms: latest, forming_excluded: as_of_ms !== end, missing_count: limit - candles.length, candles });
  }

  function get_watch_candles(args: Parameters<MarketWatchSource["get_candles"]>[0], signal: AbortSignal) {
    return get_candles(args, signal, decode_watch_candles);
  }

  async function get_market_snapshot(args: MarketArgsByName["get_market_snapshot"], signal: AbortSignal) {
    const common = { ...public_market_identity, kind: "market_snapshot", basis: "perpetual_asset_context_and_l2", instrument: args.instrument };
    if (!enabled) return market_snapshot_result.parse({ ...common, status: "unavailable", reason: "disabled", observed_at_ms: Date.now() });
    const [context, levels] = await Promise.all([
      query_public_info({ type: "metaAndAssetCtxs" }, signal, raw => decode_asset_context(raw, args))
        .then(result => ({ result, observed_at_ms: Date.now() })),
      query_public_info({ type: "l2Book", coin: args.instrument }, signal, raw => decode_book(raw, args))
        .then(result => ({ result, observed_at_ms: Date.now() })),
    ]);
    const observed_at_ms = Math.max(context.observed_at_ms, levels.observed_at_ms);
    const asset = context.result;
    const depth = levels.result;
    return market_snapshot_result.parse({ ...common, status: "observed", observed_at_ms,
      asset_context: asset.kind === "data" && asset.value
        ? { ...asset.value, status: "source_time_unknown", source_time_ms: null, observed_at_ms: context.observed_at_ms }
        : { status: "missing", reason: asset.kind === "data" ? "no_data" : asset.kind,
            source_time_ms: null, observed_at_ms: context.observed_at_ms },
      book: depth.kind === "data" && (depth.value.best_bid || depth.value.best_ask)
        ? { ...depth.value, status: observed_at_ms - depth.value.source_time_ms > book_stale_after_ms ? "stale" : "current",
            observed_at_ms: levels.observed_at_ms }
        : { status: "missing", reason: depth.kind === "data" ? "no_data" : depth.kind,
            source_time_ms: null, observed_at_ms: levels.observed_at_ms },
    });
  }

  function read_market(request: MarketTool, signal: AbortSignal) {
    return request.tool_name === "get_candles" ? get_candles(request.args, signal) : get_market_snapshot(request.args, signal);
  }
  return { enabled, read_market, get_watch_candles };
}
export type PublicMarketReader = ReturnType<typeof create_hyperliquid_market>;

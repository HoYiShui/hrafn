import { setTimeout as wait } from "node:timers/promises";
import { book_stale_after_ms } from "../contracts/market.js";
import { market_watch_slot_ms } from "../contracts/market-watch.js";
import { get_market_watch_slot, get_query_key, market_request_timeout_ms, read_market_watch_samples } from "./market.js";

type Inputs = Parameters<typeof read_market_watch_samples>;
const retry_delay_ms = 3_000;

// Keep one atomic evaluation per session. Only re-read missing closes, never sample a second bid.
export async function sample_with_late_closes(source: Inputs[0], tickets: Inputs[1], slot: number, signal: AbortSignal) {
  const readings = await read_market_watch_samples(source, tickets, slot, signal);
  const pending = readings.filter(({ query, sample }) => query.kind === "candle_close" && query.as_of_ms === slot
    && sample.status === "unknown" && (sample.reason === "no_fresh_data" || sample.reason === "request_failed"));
  if (!pending.length || !source) return readings;
  const deadline = readings.reduce((end, { sample }) => sample.status === "current" && sample.kind === "best_bid"
    ? Math.min(end, sample.source_time_ms + book_stale_after_ms) : end, slot + market_watch_slot_ms);
  function time_left(delay: number) {
    const now = Date.now();
    return get_market_watch_slot(now) === slot && now + delay + market_request_timeout_ms < deadline;
  }
  if (!time_left(retry_delay_ms)) return readings;
  await wait(retry_delay_ms, undefined, { signal });
  if (!time_left(0)) return readings;
  const missing = new Set(pending.map(({ query }) => get_query_key(query)));
  const retry = await read_market_watch_samples(source, tickets.filter(({ query }) => missing.has(get_query_key(query))), slot, signal);
  const recovered = new Map(retry.filter(({ sample }) => sample.status === "current").map(row => [get_query_key(row.query), row]));
  return readings.map(row => recovered.get(get_query_key(row.query)) ?? row);
}

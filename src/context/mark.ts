import { z } from "zod";
import { Finance, parse_exchange_json, positive } from "../adapters/exchanges/wire.js";
import { missing } from "../contracts/facts.js";

const hour = 3_600_000, day = 24 * hour;
const periods = { "1h": hour, "5m": 300_000 };
const symbol = z.enum(["BTC_USDC_PERP", "ETH_USDC_PERP", "SOL_USDC_PERP"]);
const epoch = z.string().regex(/^[1-9]\d{12}$/).transform(Number);
const bar = z.strictObject({ symbol, interval: z.enum(["1h", "5m"]), open_at_ms: epoch, observed_at_ms: epoch,
  open: positive, high: positive, low: positive, close: positive }).refine(b =>
    b.open_at_ms % periods[b.interval] === 0 && b.observed_at_ms >= b.open_at_ms + periods[b.interval]
    && new Finance(b.high).gte(b.open) && new Finance(b.high).gte(b.close)
    && new Finance(b.low).lte(b.open) && new Finance(b.low).lte(b.close));
const replay = z.strictObject({ exchange: z.literal("backpack"), price_type: z.literal("Mark"),
  source: z.literal("synthetic"), bars: z.array(bar).max(5000) });
type Bar = z.output<typeof bar>;
const known = <T>(value: T) => ({ kind: "known" as const, value });

function same_prices(a: Pick<Bar, "open" | "high" | "low" | "close">, b: typeof a) {
  return (["open", "high", "low", "close"] as const).every(key => new Finance(a[key]).eq(b[key]));
}

function aggregate(bars: Bar[], interval: Bar["interval"], start: number, end: number) {
  const rows = new Map<number, Bar>();
  for (const b of bars) {
    if (b.interval !== interval || b.open_at_ms < start || b.open_at_ms >= end) continue;
    const existing = rows.get(b.open_at_ms);
    if (existing && !same_prices(existing, b)) return missing("source_conflict");
    if (!existing || b.observed_at_ms < existing.observed_at_ms) rows.set(b.open_at_ms, b);
  }
  const first = rows.get(start), last = rows.get(end - periods[interval]);
  if (!first || !last || rows.size !== (end - start) / periods[interval]) return missing("incomplete_period");
  let low = first.low, high = first.high, visible_at_ms = end;
  for (const b of rows.values()) {
    if (new Finance(b.low).lt(low)) low = b.low;
    if (new Finance(b.high).gt(high)) high = b.high;
    visible_at_ms = Math.max(visible_at_ms, b.observed_at_ms);
  }
  return known({ open_at_ms: start, close_at_ms: end, visible_at_ms, interval, count: rows.size,
    open: first.open, high, low, close: last.close });
}

function get_periods(bars: Bar[], as_of_ms: number) {
  const end = as_of_ms - as_of_ms % hour;
  const midnight = as_of_ms - as_of_ms % day;
  const previous = aggregate(bars, "1h", midnight - day, midnight);
  const five = aggregate(bars, "5m", end - hour, end);
  const one = aggregate(bars, "1h", end - hour, end);
  const conflict = (five.kind === "unknown" && five.reason === "source_conflict")
    || (one.kind === "unknown" && one.reason === "source_conflict")
    || (five.kind === "known" && one.kind === "known" && !same_prices(five.value, one.value));
  const current = conflict ? missing("source_conflict") : five.kind === "known" ? five : one;
  return {
    hour: current.kind === "unknown" ? current : known({ ...current.value,
      rebound_percent: new Finance(current.value.close).div(current.value.low).minus(1).times(100).toFixed(2, Finance.ROUND_HALF_EVEN) }),
    previous_utc_day_low: previous,
    reclaimed_previous_low: current.kind === "known" && previous.kind === "known"
      ? known(new Finance(current.value.low).lt(previous.value.low) && new Finance(current.value.close).gt(previous.value.low))
      : missing("incomplete_comparison"),
  };
}

function parse_mark_replay(text: string, as_of_ms: number) {
  z.int().nonnegative().parse(as_of_ms);
  const data = replay.parse(parse_exchange_json(text));
  return { ...data, bars: data.bars.filter(b => b.observed_at_ms <= as_of_ms) };
}

export function get_mark_facts_at(text: string, as_of_ms: number) {
  return get_visible_mark(parse_mark_replay(text, as_of_ms), as_of_ms);
}

export function create_mark_replay_reader() {
  const recent: { session_ref: string; record_ref: string; cutoff: number; data: z.output<typeof replay> }[] = [];
  return function get_mark_replay(session_ref: string, as_of_ms: number, input: { text: string } | { record_ref: string }) {
    if ("record_ref" in input) {
      const entry = recent.find(r => r.session_ref === session_ref && r.record_ref === input.record_ref);
      if (!entry || as_of_ms > entry.cutoff) return null;
      return { evidence: input, facts: get_visible_mark(entry.data, as_of_ms) };
    }
    let data;
    try { data = parse_mark_replay(input.text, as_of_ms); } catch { return "invalid" as const; }
    const record_ref = crypto.randomUUID();
    recent.push({ session_ref, record_ref, cutoff: as_of_ms, data });
    if (recent.length > 32) recent.shift();
    return { evidence: { record_ref }, facts: get_visible_mark(data, as_of_ms) };
  };
}

function get_visible_mark({ bars, ...origin }: z.output<typeof replay>, as_of_ms: number) {
  const for_market = (market: Bar["symbol"]) => ({ symbol: market, ...get_periods(bars.filter(b =>
    b.symbol === market && b.open_at_ms + periods[b.interval] <= as_of_ms && b.observed_at_ms <= as_of_ms), as_of_ms) });
  return { ...origin, as_of_ms, monitoring: false, BTC: for_market("BTC_USDC_PERP"), ETH: for_market("ETH_USDC_PERP"),
    SOL: for_market("SOL_USDC_PERP"), sol_spot_hedge: missing("requires_account_snapshot"),
    volume: missing("mark_is_not_trade_volume") };
}

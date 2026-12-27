import { z } from "zod";
import { account_observation, decimal, missing, type Observation } from "../../contracts/facts.js";
import type { DecimalString } from "../../contracts/protocols.js";
import { read_exchange, type Target } from "./transport.js";
import { Finance, milliseconds, parse_exchange_json, positive } from "./wire.js";

export type ReadAccess = { exchange: "hyperliquid"; address: string }
  | { exchange: "backpack"; key: string; secret: string };
const symbol = z.string().regex(/^[A-Za-z0-9_.:-]{1,80}$/);
const known = <T>(value: T) => ({ kind: "known" as const, value });
const optional_amount = (value: DecimalString | null | undefined) => value == null ? missing("missing") : known(value);

function parse_rows<T>(raw: unknown, schema: z.ZodType<T>, identity: (row: T) => string) {
  if (!Array.isArray(raw)) return missing("missing");
  const ids = new Set<string>();
  const value: T[] = [];
  const invalid: string[] = [];
  for (const [i, row] of raw.entries()) {
    const parsed = schema.safeParse(row);
    if (!parsed.success) { invalid.push(`row_${i}`); continue; }
    const id = identity(parsed.data);
    if (ids.has(id)) return missing("duplicate_id");
    ids.add(id);
    value.push(parsed.data);
  }
  const [first, ...rest] = invalid;
  if (!first) return known(value);
  if (!value.length) return missing("invalid_rows");
  return { kind: "partial" as const, value, missing: [first, ...rest] };
}

function build_position(market: string, size: DecimalString, price?: DecimalString | null, pnl?: DecimalString | null) {
  return { market, side: size.startsWith("-") ? "short" as const : "long" as const,
    quantity: positive.parse(size.replace(/^-/, "")), entry_price: optional_amount(price), unrealized_pnl: optional_amount(pnl) };
}
const nonzero = decimal.refine(v => !new Finance(v).isZero());
const hl_position = z.object({ position: z.object({ coin: symbol, szi: nonzero, entryPx: positive.nullish(),
  unrealizedPnl: decimal.nullish(), positionValue: positive.optional().catch(undefined),
  liquidationPx: positive.optional().catch(undefined) }) }).transform(({ position: p }) => ({
    ...build_position(p.coin, p.szi, p.entryPx, p.unrealizedPnl),
    liquidation: p.positionValue && p.liquidationPx ? { market: p.coin, position_value: p.positionValue,
      liquidation_price: p.liquidationPx } : undefined,
  }));
const hl_order = z.object({ oid: z.string().regex(/^\d+$/), coin: symbol, side: z.enum(["B", "A"]), sz: positive,
  limitPx: positive.nullish() }).transform(row => ({ exchange_order_id: row.oid, market: row.coin,
  side: row.side === "B" ? "buy" : "sell", remaining_quantity: row.sz, price: optional_amount(row.limitPx) }));
const clearinghouse = z.object({ time: milliseconds.nullish(), assetPositions: z.unknown().optional(), withdrawable: decimal.optional(),
  marginSummary: z.object({ accountValue: decimal.optional(), totalMarginUsed: decimal.optional() }).optional(),
  crossMaintenanceMarginUsed: decimal.optional() });

export function parse_clearinghouse(text: string, observed_at_ms = Date.now()): Observation {
  const data = clearinghouse.parse(parse_exchange_json(text));
  const rows = parse_rows(data.assetPositions, hl_position, p => p.market);
  const liquidation = rows.kind === "unknown" ? [] : rows.value.flatMap(row => row.liquidation ?? []);
  return account_observation.parse({ observed_at_ms, source_time_us: data.time ?? null,
    positions: rows.kind === "unknown" ? rows : { ...rows, value: rows.value.map(({ liquidation, ...position }) => position) },
    open_orders: missing("not_observed"), balances: missing("not_reported"), margin: missing("incomplete_margin"),
    reported: { ...(liquidation.length && { liquidation }), account_value: data.marginSummary?.accountValue, total_margin_used: data.marginSummary?.totalMarginUsed,
      cross_maintenance_margin_used: data.crossMaintenanceMarginUsed, withdrawable: data.withdrawable } });
}

const bp_position = z.object({ symbol, netQuantity: nonzero, entryPrice: positive.nullish(), unrealizedPnlMark: decimal.nullish() })
  .transform(p => build_position(p.symbol, p.netQuantity, p.entryPrice, p.unrealizedPnlMark));
const balance = z.tuple([symbol, z.object({ available: decimal, locked: decimal, staked: decimal })])
  .transform(([asset, { available, locked, staked }]) => ({ asset, available,
    total: new Finance(available).plus(locked).plus(staked).toFixed() }));

export async function read_account(target: Target, access: ReadAccess, caller: AbortSignal): Promise<Observation> {
  const signal = AbortSignal.any([caller, AbortSignal.timeout(2000)]);
  const read = async (query: Parameters<typeof read_exchange>[1]) => {
    const text = await read_exchange(target, query, signal);
    return { text, observed_at_ms: Date.now() };
  };
  if (access.exchange === "hyperliquid") {
    const [state, orders] = await Promise.allSettled([read({ ...access, kind: "clearinghouseState" }),
      read({ ...access, kind: "openOrders" })]);
    signal.throwIfAborted();
    if (state.status === "rejected") throw new Error("Account state unavailable");
    const data = parse_clearinghouse(state.value.text, state.value.observed_at_ms);
    if (orders.status === "rejected") return data;
    return account_observation.parse({ ...data, open_orders: parse_rows(parse_exchange_json(orders.value.text), hl_order,
      order => order.exchange_order_id), additional: { kind: "openOrders", source_time_us: null,
      observed_at_ms: orders.value.observed_at_ms } });
  }
  const [capital, positions] = await Promise.allSettled([read({ ...access, kind: "balanceQuery" }),
    read({ ...access, kind: "positionQuery" })]);
  signal.throwIfAborted();
  if (capital.status === "rejected" && positions.status === "rejected") throw new Error("Account state unavailable");
  const assets = capital.status === "fulfilled"
    ? z.record(symbol, z.unknown()).parse(parse_exchange_json(capital.value.text)) : undefined;
  const data = account_observation.parse({ source_time_us: null,
    observed_at_ms: capital.status === "fulfilled" ? capital.value.observed_at_ms : Date.now(),
    balances: assets ? parse_rows(Object.entries(assets), balance, b => b.asset) : missing("request_failed"),
    positions: positions.status === "fulfilled"
      ? parse_rows(parse_exchange_json(positions.value.text), bp_position, p => p.market) : missing("request_failed"),
    ...(positions.status === "fulfilled" && { additional: { kind: "positionQuery", source_time_us: null,
      observed_at_ms: positions.value.observed_at_ms } }), open_orders: missing("not_observed"), margin: missing("not_reported") });
  const observation = JSON.stringify(data);
  if ([access.key, access.secret].some(value => observation.includes(value.replace(/=$/u, "")))) {
    throw new Error("Account state unavailable");
  }
  return data;
}

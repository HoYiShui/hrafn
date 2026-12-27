import { z } from "zod";
import { wallet_address } from "../../contracts/exchange-connections.js";
import { account_observation, decimal, live_account_read_timeout_ms, missing, order_market, type Observation } from "../../contracts/facts.js";
import type { DecimalString, TimestampMs } from "../../contracts/protocols.js";
import { nonnegative_decimal, parse_native_json, wire_time } from "./hyperliquid/native.js";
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
  const invalid_rows: [string, ...string[]] = [first, ...rest];
  return { kind: "partial" as const, value, missing: invalid_rows };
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
const hl_order = z.object({ oid: z.string().regex(/^\d{1,80}$/), coin: order_market, side: z.enum(["B", "A"]), sz: positive,
  limitPx: positive.nullish() }).transform(row => ({ exchange_order_id: row.oid, market: row.coin,
  side: row.side === "B" ? "buy" as const : "sell" as const, remaining_quantity: row.sz, price: optional_amount(row.limitPx) }));
const clearinghouse = z.object({ time: milliseconds.nullish(), user: z.unknown().optional(), assetPositions: z.unknown().optional(),
  withdrawable: decimal.optional(), marginSummary: z.object({ accountValue: decimal.optional(), totalMarginUsed: decimal.optional() }).optional(),
  crossMaintenanceMarginUsed: decimal.optional() });

export function parse_clearinghouse(text: string, observed_at_ms = Date.now(), address?: string): Observation {
  const data = clearinghouse.parse(parse_exchange_json(text));
  if (address !== undefined && data.user !== undefined && wallet_address.parse(data.user) !== address.toLowerCase()) {
    throw new Error("Hyperliquid account state identity mismatch");
  }
  const rows = parse_rows(data.assetPositions, hl_position, p => p.market);
  const liquidation = rows.kind === "unknown" ? [] : rows.value.flatMap(row => row.liquidation ?? []);
  return account_observation.parse({ observed_at_ms, source_time_us: data.time ?? null,
    positions: rows.kind === "unknown" ? rows : { ...rows, value: rows.value.map(({ liquidation, ...position }) => position) },
    open_orders: missing("not_observed"), balances: missing("not_reported"), margin: missing("incomplete_margin"),
    reported: { ...(liquidation.length && { liquidation }), account_value: data.marginSummary?.accountValue, total_margin_used: data.marginSummary?.totalMarginUsed,
      cross_maintenance_margin_used: data.crossMaintenanceMarginUsed, withdrawable: data.withdrawable } });
}

const account_mode = z.enum(["default", "dexAbstraction", "unifiedAccount"]);
const spot_state = z.object({ time: wire_time.optional(), user: wallet_address.optional(),
  balances: z.array(z.object({ coin: z.string(), token: wire_time, total: nonnegative_decimal, hold: nonnegative_decimal })),
  tokenToAvailableAfterMaintenance: z.array(z.tuple([wire_time, nonnegative_decimal])) });

type HyperliquidMainnet = NonNullable<Observation["hyperliquid_mainnet"]>;
type SpotBalances = { balances: Observation["balances"]; spot?: HyperliquidMainnet["spot"] };
type ReadSpotInfo = (kind: "userAbstraction" | "spotClearinghouseState") => Promise<{ text: string; observed_at_ms: TimestampMs }>;

function parse_unified_balances(text: string, address: string, observed_at_ms: TimestampMs): SpotBalances {
  const { time, user, balances, tokenToAvailableAfterMaintenance } = spot_state.parse(parse_native_json(text));
  const usdc = balances.filter(row => row.token === 0 || row.coin === "USDC");
  const maintenance = tokenToAvailableAfterMaintenance.filter(([token]) => token === 0);
  const [balance] = usdc;
  const [available] = maintenance;
  if ((user !== undefined && user !== address.toLowerCase()) || usdc.length !== 1 || balance?.coin !== "USDC"
    || balance.token !== 0 || new Finance(balance.hold).gt(balance.total) || maintenance.length !== 1 || !available
    || new Set(balances.map(row => row.token)).size !== balances.length
    || new Set(tokenToAvailableAfterMaintenance.map(([token]) => token)).size !== tokenToAvailableAfterMaintenance.length) {
    return { balances: missing("invalid_spot_state") };
  }
  return { balances: known([{ asset: "USDC", total: balance.total, available: available[1] }]),
    spot: { observed_at_ms, source_time_us: time === undefined ? null : milliseconds.parse(String(time)) } };
}

async function read_mainnet_balances(read: ReadSpotInfo, address: string): Promise<SpotBalances> {
  const mode = await read("userAbstraction").then(reply => account_mode.parse(parse_native_json(reply.text))).catch(() => undefined);
  if (mode === undefined) return { balances: missing("account_mode_unavailable") };
  if (mode !== "unifiedAccount") return { balances: missing("not_reported") };
  const spot = await read("spotClearinghouseState").catch(() => undefined);
  if (!spot) return { balances: missing("request_failed") };
  try { return parse_unified_balances(spot.text, address, spot.observed_at_ms); }
  catch { return { balances: missing("invalid_spot_state") }; }
}

const bp_position = z.object({ symbol, netQuantity: nonzero, entryPrice: positive.nullish(), unrealizedPnlMark: decimal.nullish() })
  .transform(p => build_position(p.symbol, p.netQuantity, p.entryPrice, p.unrealizedPnlMark));
const balance = z.tuple([symbol, z.object({ available: decimal, locked: decimal, staked: decimal })])
  .transform(([asset, { available, locked, staked }]) => ({ asset, available,
    total: new Finance(available).plus(locked).plus(staked).toFixed() }));

export async function read_account(target: Target, access: ReadAccess, caller: AbortSignal): Promise<Observation> {
  const live_mainnet = target.kind === "exchange" && target.network === "MAINNET" && access.exchange === "hyperliquid";
  const signal = AbortSignal.any([caller, AbortSignal.timeout(live_mainnet ? live_account_read_timeout_ms : 2000)]);
  const timestamp = account_observation.shape.observed_at_ms;
  const read = async (query: Parameters<typeof read_exchange>[1]) => {
    const text = await read_exchange(target, query, signal).catch(error => {
      if (!live_mainnet || signal.aborted) throw error;
      return read_exchange(target, query, signal);
    });
    return { text, observed_at_ms: timestamp.parse(Date.now()) };
  };
  if (access.exchange === "hyperliquid") {
    const mainnet = target.network === "MAINNET";
    const requested_at_ms = timestamp.parse(Date.now());
    const [[state, orders], unified] = await Promise.all([
      Promise.allSettled([read({ ...access, kind: "clearinghouseState" }), read({ ...access, kind: "openOrders" })]),
      mainnet ? read_mainnet_balances(kind => read({ ...access, kind }), access.address) : undefined,
    ]);
    signal.throwIfAborted();
    if (state.status === "rejected") throw new Error("Account state unavailable");
    const data = parse_clearinghouse(state.value.text, state.value.observed_at_ms, mainnet ? access.address : undefined);
    if (unified) {
      data.balances = unified.balances;
      data.hyperliquid_mainnet = { requested_at_ms, ...(unified.spot && { spot: unified.spot }) };
    }
    if (orders.status === "rejected") {
      if (mainnet) data.open_orders = missing("request_failed");
    } else {
      try {
        data.open_orders = account_observation.shape.open_orders.parse(
          parse_rows(parse_exchange_json(orders.value.text), hl_order, order => order.exchange_order_id));
        data.additional = { kind: "openOrders", source_time_us: null, observed_at_ms: orders.value.observed_at_ms };
      } catch (error) {
        if (!mainnet) throw error;
        data.open_orders = missing("invalid_open_orders");
      }
    }
    return account_observation.parse(data);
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

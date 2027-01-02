import { z } from "zod";
import type { AccountFacts, AccountRef, ContextRecordRef, DecimalString, Revision, TimestampMs } from "./protocols.js";
import { parse_decimal_string, parse_revision, parse_timestamp_ms } from "./parsers.js";

export const live_account_read_timeout_ms = 8000;

export const decimal = z.custom<DecimalString>(value => typeof value === "string" && value.length <= 130
  && /^-?\d{1,64}(?:\.\d{1,64})?$/.test(value) && parse_decimal_string(value).kind === "ok");
const timestamp = z.custom<TimestampMs>(value => parse_timestamp_ms(value).kind === "ok");
const source_time = z.string().regex(/^[1-9]\d{15}$/).nullable();
const exchange = z.enum(["hyperliquid", "backpack"]);
const identifier = z.string().regex(/^[A-Za-z0-9_.:-]{1,80}$/);
const status = z.enum(["current", "stale", "unknown"]);
export const missing = (reason: string) => ({ kind: "unknown" as const, reason });
function field<T extends z.ZodType>(schema: T) {
  return z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("known"), value: schema }),
    z.strictObject({ kind: z.literal("partial"), value: schema, missing: z.tuple([identifier], identifier) }),
    z.strictObject({ kind: z.literal("unknown"), reason: identifier }),
  ]);
}
const balances = field(z.array(z.strictObject({ asset: identifier, total: decimal, available: decimal })));
const position_quantity = z.strictObject({ market: identifier, side: z.enum(["long", "short"]), quantity: decimal });
const positions = field(z.array(position_quantity.extend({ entry_price: field(decimal), unrealized_pnl: field(decimal) })));
const reducible = field(z.array(position_quantity));
export const order_market = z.string().max(80).regex(/^(?:@\d+|[A-Za-z0-9_.:-]+(?:\/[A-Za-z0-9_.:-]+)?)$/);
const open_order = z.strictObject({ exchange_order_id: identifier, market: order_market, side: z.enum(["buy", "sell"]),
  remaining_quantity: decimal, price: field(decimal) });
const orders = field(z.array(open_order));
const session_orders = field(z.array(open_order.extend({ order_ref: z.uuid().optional() })));
const margin = field(z.strictObject({ asset: identifier, equity: decimal, used: decimal, available: decimal, maintenance: decimal }));
const fields = { balances, positions, open_orders: orders, margin };
export const account_observation = z.strictObject({ ...fields, source_time_us: source_time, observed_at_ms: timestamp,
  reported: z.strictObject({ liquidation: z.array(z.strictObject({ market: identifier,
      position_value: decimal, liquidation_price: decimal })).optional(), account_value: decimal.optional(), total_margin_used: decimal.optional(),
    cross_maintenance_margin_used: decimal.optional(), withdrawable: decimal.optional() }).optional(),
  additional: z.strictObject({ observed_at_ms: timestamp, source_time_us: z.null(),
    kind: z.enum(["openOrders", "positionQuery"]) }).optional(),
  hyperliquid_mainnet: z.strictObject({ requested_at_ms: timestamp,
    spot: z.strictObject({ observed_at_ms: timestamp, source_time_us: source_time }).optional() }).optional(),
});
export type Observation = z.output<typeof account_observation>;
export const source_version = z.strictObject({ record_ref: z.custom<ContextRecordRef>(v => z.uuid().safeParse(v).success),
  revision: z.custom<Revision>(v => parse_revision(v).kind === "ok") });
export const account_facts = z.strictObject({ ...fields, open_orders: session_orders, reducible: reducible.optional(), account_ref: z.custom<AccountRef>(v => z.uuid().safeParse(v).success
    || v === "demo-open" || v === "demo-empty"), observed_at_ms: timestamp, source: source_version,
  source_time_us: source_time, status, reason: identifier, exchange, network: identifier,
  binding_ref: z.uuid(), generation: z.int().positive() }) satisfies z.ZodType<AccountFacts>;
const level = z.strictObject({ price: decimal, quantity: decimal });
export const market_facts = z.strictObject({ exchange, market: z.enum(["BTC", "BTC_USDC"]), status, reason: identifier,
  transport: z.enum(["rest", "ws"]).nullable(), observed_at_ms: timestamp.nullable(), source_time_us: source_time,
  update_id: z.string().regex(/^\d{1,30}$/).nullable(), quote: z.strictObject({ bid: level, ask: level }).nullable() });
const unavailable = z.strictObject({ kind: z.literal("unknown"), reason: identifier });
export const session_facts = z.strictObject({ kind: z.literal("session_facts"), session_ref: z.uuid(),
  monitoring: z.literal(false), backpack_mark: z.strictObject({ BTC: unavailable, ETH: unavailable, SOL: unavailable }),
  sol_spot_hedge: unavailable,
  account: z.union([account_facts, z.strictObject({ status: z.literal("unknown"), reason: identifier })]),
  market: z.union([market_facts.extend({ source: source_version, network: identifier }),
    z.strictObject({ status: z.literal("unknown"), reason: identifier })]) });

const freshness_ms = 30_000;

export function get_freshness(source_time_us: string | null, observed_at_ms: number, now: number) {
  if (source_time_us === null || now < observed_at_ms || BigInt(source_time_us) > BigInt(observed_at_ms) * 1000n) {
    return "unknown";
  }
  return BigInt(now) * 1000n - BigInt(source_time_us) > BigInt(freshness_ms) * 1000n ? "stale" : "current";
}

export function get_receipt_freshness(observed_at_ms: number, now: number) {
  if (now < observed_at_ms) return "unknown";
  return now - observed_at_ms > freshness_ms ? "stale" : "current";
}

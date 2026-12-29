import { z } from "zod";
import { account_facts, decimal } from "./facts.js";

const session = z.strictObject({ session_ref: z.uuid() });
const observation = session.extend({ ...account_facts.pick({ exchange: true, network: true, observed_at_ms: true }).shape,
  source_time_us: account_facts.shape.source_time_us.unwrap() });
const exposure = z.strictObject({ market: z.string().regex(/^[A-Za-z0-9_.:-]{1,80}$/), side: z.enum(["long", "short"]) });
export const personal_account_risk = z.discriminatedUnion("status", [
  session.extend({ status: z.literal("unknown") }),
  observation.extend({ status: z.literal("stale") }),
  observation.extend({ status: z.literal("current"), positions: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("known"), value: z.array(exposure) }),
    z.strictObject({ kind: z.literal("partial"), value: z.array(exposure).min(1) }),
  ]) }),
]);
const amount = z.string().regex(/^-?\d+(?:\.\d+)?$/);
const count = z.int().nonnegative();
const group = observation.pick({ exchange: true, network: true }).extend({ asset: z.string().nullable(),
  net: z.array(z.strictObject({ market: exposure.shape.market, quantity: amount })),
  margin_used: amount.nullable(), unrealized_pnl: amount.nullable(),
  distances: z.array(session.extend({ market: exposure.shape.market, percent: amount })),
});
export const portfolio = z.strictObject({ accounts: count, current: count, stale: count, unknown: count, duplicates: count,
  gaps: z.strictObject({ positions: count, margin: count, pnl: count, liquidation: count }),
  oldest_source_us: z.string().regex(/^\d{16}$/).nullable(), latest_observed_ms: count.nullable(), groups: z.array(group) });
const account_detail = observation.extend({ ...account_facts.pick({ balances: true, positions: true, margin: true }).shape,
  withdrawable: decimal.optional(),
});
export const personal_overview = z.strictObject({ account_risk: z.array(personal_account_risk), portfolio: portfolio.optional(),
  account_details: z.array(account_detail).optional() });
const leg = observation.extend({ ...exposure.shape, source: account_facts.shape.source, asset: group.shape.asset,
  quantity: amount, entry_price: amount.nullable(), unrealized_pnl: amount.nullable(),
  position_value: amount.nullable(), implied_mark_price: amount.nullable(), liquidation_price: amount.nullable(),
  liquidation_distance_percent: amount.nullable() });
export const missing_account_read_access = z.enum(["not_authorized", "revoked"]);
export const personal_position_risk = personal_overview.extend({ portfolio, legs: z.array(leg),
  unavailable_accounts: z.array(session.extend({ access: missing_account_read_access })) });

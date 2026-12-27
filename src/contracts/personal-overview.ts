import { z } from "zod";
import { account_facts } from "./facts.js";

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
export const personal_overview = z.strictObject({ account_risk: z.array(personal_account_risk), portfolio: portfolio.optional() });

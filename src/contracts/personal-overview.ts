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
export const personal_overview = z.strictObject({ account_risk: z.array(personal_account_risk) });

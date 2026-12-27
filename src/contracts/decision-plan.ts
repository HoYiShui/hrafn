import { z } from "zod";

const statement = z.string().trim().min(1).refine(text => text.isWellFormed() && !/\x00/u.test(text));
const price = z.string().regex(/^\d{1,64}(?:\.\d{1,64})?$/u).refine(text => /[1-9]/u.test(text));

// Advisory terms from the source discussion. The executable terms stay on the order.
export const decision_plan = z.strictObject({
  objective: statement,
  risk: statement.optional(),
  invalidation: statement.optional(),
  protection_line: z.strictObject({
    market: statement, purpose: z.enum(["take_profit", "stop_loss"]),
    trigger_basis: z.enum(["mark", "last", "index"]), trigger_price: price,
  }).optional(),
});
export type DecisionPlan = z.infer<typeof decision_plan>;

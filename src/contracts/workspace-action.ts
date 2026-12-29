import { z } from "zod";
import { candle_interval } from "./market.js";
import { instant } from "./watch.js";

export const workspace_epoch = z.uuidv4();
export const workspace_action = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("set_chart_interval"), interval: candle_interval }),
  z.strictObject({ kind: z.literal("open_workspace"), tab: z.enum([
    "chart", "research", "watch", "plans", "review", "accounts", "outputs", "agents", "side_chat", "browser",
  ]) }),
  z.strictObject({ kind: z.literal("set_chart_viewport"), start_ms: instant, end_ms: instant })
    .refine(({ start_ms, end_ms }) => start_ms < end_ms, { path: ["end_ms"], message: "Must follow start_ms" })
    .describe("Use UTC epoch milliseconds with start_ms strictly before end_ms."),
  z.strictObject({ kind: z.literal("set_indicator"), indicator: z.enum(["ema", "volume"]), enabled: z.boolean() }),
]);
export type WorkspaceAction = z.infer<typeof workspace_action>;

import { z } from "zod";
import { candle_interval, market_instrument } from "./market.js";
import { instant } from "./watch.js";

export const workspace_epoch = z.uuidv4();
const research_target = { source_input_ref: z.uuid(), url: z.url({ protocol: /^https?$/ }).max(512) };
export const workspace_action = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("open_watch"), watch_ref: z.uuid(), expected_revision: z.int().positive() }),
  z.strictObject({ kind: z.literal("open_plan"), view_ref: z.uuid() }),
  z.strictObject({ kind: z.literal("open_decision_review"), episode_ref: z.uuid() }),
  z.strictObject({ kind: z.literal("open_research_report"), ...research_target }),
  z.strictObject({ kind: z.literal("open_browser_page"), ...research_target }),
  z.strictObject({ kind: z.literal("set_chart_instrument"), instrument: market_instrument }),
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

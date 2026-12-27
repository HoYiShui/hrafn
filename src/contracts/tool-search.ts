import { z } from "zod";

export const tool_search_args = z.strictObject({
  query: z.string().min(1).max(120).regex(/\S/).optional()
    .describe("Tool name, parameter or short keywords such as EMA20, funding, 相似形态 or 复盘. Space-separated terms must all match. Omit to browse available methods."),
});

// Search terms describe methods. Only the tools offered on the bound model call can match.
const keywords = {
  get_candles: "EMA20 moving average historical bars OHLCV K线 均线 收盘 成交量 历史行情",
  get_market_snapshot: "snapshot book bid ask mark oracle funding open interest 行情 快照 盘口 标记价格 资金费率 持仓量",
  get_chart_context: "chart rectangle viewport drawings 图表 标注 矩形 选区",
  start_market_study: "historical study similar patterns price volume 历史研究 相似形态 量价 矩形",
  read_market_studies: "historical study results progress 历史研究 研究结果 进度 样本",
  search_context: "evidence discussion hypothesis 历史讨论 证据 观点",
  list_episodes: "episodes history 交易阶段 复盘",
  get_episode: "episode evidence 交易阶段 复盘 证据",
  read_recap: "recap review 复盘",
};
const research_tool = z.enum(Object.keys(keywords) as (keyof typeof keywords)[]);
export const tool_search_result = z.strictObject({ matches: z.array(research_tool) });

export function list_research_tools(tools: readonly { name: string }[]) {
  return research_tool.options.filter(name => tools.some(tool => tool.name === name));
}

export function search_research_tools(request_json: string, { query }: z.infer<typeof tool_search_args>) {
  const definition = z.object({ name: z.string(), description: z.string(), input_schema: z.object({
    properties: z.record(z.string(), z.unknown()).optional(),
  }) });
  const { tools } = z.object({ tools: z.array(definition) }).parse(JSON.parse(request_json));
  if (!tools.some(tool => tool.name === "tool_search")) return null;
  const terms = query?.trim().toLowerCase().split(/\s+/) ?? [];
  return { matches: list_research_tools(tools).filter(name => {
    const tool = tools.find(candidate => candidate.name === name)!;
    const fields = Object.keys(tool.input_schema.properties ?? {});
    const text = [name, keywords[name], tool.description, ...fields].join(" ").toLowerCase();
    return terms.every(term => text.includes(term));
  }) };
}

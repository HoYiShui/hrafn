import { z } from "zod";
import { skill_summary } from "./research.js";

export const tool_search_args = z.strictObject({
  query: z.string().min(1).max(120).regex(/\S/).optional()
    .describe("Tool name, parameter or short keywords such as EMA20, funding, 相似形态 or 复盘. Space-separated terms must all match. Omit to browse available methods."),
});

// Search terms describe methods. Only the tools offered on the bound model call can match.
const keywords = {
  compare_perpetuals: "derivatives funding rate funding_rate open interest open_interest OI cross coin comparison 衍生品 永续 资金费率 未平仓量 持仓量 跨币比较 跨币对比 涨跌幅 排名",
  get_order_book: "orderbook depth bids asks derivatives 永续 盘口深度 订单簿 买卖盘",
  get_spot_order_book: "Binance spot orderbook depth best bid ask spread 币安 现货 盘口深度 订单簿 买卖盘 买一 卖一 价差",
  get_mark_candles: "Backpack perpetual historical mark price candle klines OHLC BTC_USDC_PERP 永续 标记价格 标记价 历史 K线 蜡烛 收盘",
  get_spot_candles: "Binance spot candle klines historical trade OHLCV BTCUSDT 币安 现货 历史 K线 蜡烛 收盘 成交量 六万美元 60000 承接",
  get_bitcoin_blocks: "BTC on-chain onchain chain statistics 比特币 链上统计 最近区块时间 交易数 交易笔数 出块时间",
  get_bitcoin_mempool: "BTC on-chain onchain mempool backlog congestion fees 比特币链上手续费 链上费用 现在拥堵吗 拥堵 交易池 内存池 待确认 未确认 积压 手续费 费用",
  get_bitcoin_fees: "BTC on-chain onchain mempool congestion fees sat/vB 比特币链上手续费 链上费用 现在拥堵吗 拥堵 手续费 费用 费率 矿工费",
  web_search: "websearch news Fed FOMC exchange announcements events status 新闻 搜索 市场公告 事件 美联储 交易所 状态 欧央行 欧洲央行 加拿大央行 加拿大银行 利率决议 BoC Bank of Canada BEA Bureau of Economic Analysis 美国经济分析局 PCE 通胀 GDP 国内生产总值 BLS Bureau of Labor Statistics CPI Consumer Price Index Employment Situation payrolls NFP 美国劳工统计局 消费者价格指数 非农 就业公告 FRASER 圣路易斯联储 馆藏",
  web_fetch: "webfetch source read article 读取 原文 来源 网页 公告正文",
  read_web_fetch: "continue next page coverage 续读 下一页 覆盖",
  load_skill: "skills 交易研究 方法 技能",
  get_candles: "EMA20 moving average historical bars OHLCV K线 均线 收盘 成交量 历史行情",
  get_market_snapshot: "snapshot book bid ask mark oracle funding open interest 行情 快照 盘口 标记价格 资金费率 持仓量",
  get_chart_context: "chart rectangle viewport drawings 图表 标注 矩形 选区",
  start_market_study: "historical study similar patterns price volume 历史研究 相似形态 量价 矩形",
  read_market_studies: "historical study results progress 历史研究 研究结果 进度 样本",
  read_study_analysis: "Desktop Python statistics run report provenance receipts samples 统计 跑完 样本数 依据 分析结果 执行收据",
  search_context: "evidence discussion hypothesis 历史讨论 证据 观点",
  read_attachment: "document file lines 附件 文件 研报 资料 行号 按行",
  list_episodes: "episodes history 交易阶段 复盘",
  get_episode: "episode evidence 交易阶段 复盘 证据",
  read_recap: "recap review 复盘",
};
const research_tool = z.enum(Object.keys(keywords) as (keyof typeof keywords)[]);
export const tool_search_result = z.strictObject({ matches: z.array(research_tool), skills: z.array(skill_summary).optional() });

export function list_research_tools(tools: readonly { name: string }[]) {
  return research_tool.options.filter(name => tools.some(tool => tool.name === name));
}

export function search_research_tools(request_json: string, { query }: z.infer<typeof tool_search_args>,
  list_skills?: () => z.infer<typeof skill_summary>[]) {
  const definition = z.object({ name: z.string(), description: z.string(), input_schema: z.object({
    properties: z.record(z.string(), z.unknown()).optional(),
  }) });
  const { tools } = z.object({ tools: z.array(definition) }).parse(JSON.parse(request_json));
  if (!tools.some(tool => tool.name === "tool_search")) return null;
  const terms = query?.trim().toLowerCase().split(/\s+/) ?? [];
  let skills: z.infer<typeof skill_summary>[] = [];
  const matches = list_research_tools(tools).filter(name => {
    const tool = tools.find(candidate => candidate.name === name)!;
    const fields = Object.keys(tool.input_schema.properties ?? {});
    // Unqualified 原文 and 续读 are web operations. Keep explicit file requests discoverable.
    const file_terms = name === "read_attachment" && terms.some(term => /附件|文件|研报|资料|行号|按行|attachment|file|document/u.test(term))
      ? "原文 续读 附件原文 续读附件 文件原文 续读文件 研报原文 续读研报" : "";
    const text = [name, keywords[name], tool.description, ...fields, file_terms].join(" ").toLowerCase();
    if (name === "load_skill" && list_skills) {
      skills = list_skills().filter(({ skill, summary }) => {
        const method = `${skill} ${summary}`.toLowerCase();
        return terms.every(term => text.includes(term) || method.includes(term));
      });
      if (skills.length) return true;
    }
    const aliases = name === "load_skill" && !list_skills ? "event_analysis price_volume 事件分析 量价分析" : "";
    return terms.every(term => text.includes(term) || aliases.includes(term));
  });
  return { matches, ...(skills.length && { skills }) };
}

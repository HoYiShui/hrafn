import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { candle_interval_ms } from "../src/contracts/market.js";
import { fetch_study_data, replay_study } from "../src/research/study.js";

const duration = candle_interval_ms["4h"];
const source = z.enum(["BTC", "ETH"]);
const cutoff = z.int().positive().refine(ms => ms % duration === 0 && ms <= Date.now(), "Expected a closed 4h boundary");
const pages = z.strictObject({ instrument: source, cutoff_ms: cutoff, pages: z.array(z.unknown()).min(1).max(22) });
type Dataset = z.infer<typeof pages>;

function get_spec(instrument: Dataset["instrument"], cutoff_ms: number) {
  return { instrument: source.parse(instrument), interval: "4h" as const, as_of_ms: cutoff.parse(cutoff_ms),
    start_ms: cutoff_ms - 6 * duration, end_ms: cutoff_ms - duration, lookback_days: 365, include_volume: false };
}

export async function get_study_candles(instrument: Dataset["instrument"], cutoff_ms: number, signal: AbortSignal) {
  const data = await fetch_study_data(get_spec(instrument, cutoff_ms), signal, () => {});
  return { instrument, cutoff_ms, pages: data.pages };
}

export function build_market_study(input: unknown, limit = 20) {
  const data = pages.parse(input);
  const { spec, reference_volume, reference_volume_changes, matches, ...report } = replay_study({
    spec: get_spec(data.instrument, data.cutoff_ms), pages: data.pages,
  }, limit);
  return { ...report, method: "4h-return-rmse-v1",
    matches: matches.map(({ start_ms, distance, ...row }) => ({ ...row, rmse_pp: distance })) };
}

// Render only validated measurements. Ignore any cached report or other text alongside the raw pages.
export function build_study_brief(inputs: unknown[]) {
  if (inputs.length < 1 || inputs.length > 2) throw Error("Expected one or two studies");
  const reports = inputs.map(input => build_market_study(input));
  const first = reports[0]!;
  if (new Set(reports.map(row => row.instrument)).size !== reports.length
    || reports.some(row => row.cutoff_ms !== first.cutoff_ms)) throw Error("Expected distinct instruments at one common cutoff");
  const utc = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace("T", " ") + " UTC";
  const summary = (d: typeof first.after_7d) =>
    `上涨 ${d.positive}/${d.count}，持平 ${d.flat} 次，均值 ${d.mean_pct}%，最低、下四分位、中位、上四分位、最高依次为 ${[d.min_pct, d.p25_pct, d.median_pct, d.p75_pct, d.max_pct].join("%、")}%。`;
  return ["请只根据以下样本解释 24 小时和 7 天的收益分布，核对最近邻是否支持典型结果，指出反例和局限。不要另查行情、下单或登记观察。",
    `Hyperliquid 主网永续成交价，截至 ${utc(first.cutoff_ms)}。每个品种独立使用过去 365 天完整的 ${first.bars} 根已收盘四小时 K 线。`,
    `用最近六段四小时收盘收益率，按均方根差从 ${first.candidates} 个历史窗口依次选择最相近样本。各样本含一天形态和后续七天，不共享收益区间，且均结束于参考区间开始或之前。`,
    "事后取数，简单价格收益未扣交易成本和资金费。不同品种的匹配日期不一定相同。两个期限都相对形态结束价，不能由终点推断期间持续涨跌。",
    "对照为同一时期所有合格窗口，彼此重叠且包含匹配样本，仅作描述。方向矩阵按 24 小时跌、平、涨分行，按 7 天跌、平、涨分列。",
    ...reports.flatMap(row => {
      const closest = row.matches[0]!;
      return [`${row.instrument} 后 24 小时${summary(row.after_24h)}`, `${row.instrument} 后 7 天${summary(row.after_7d)}`,
        `${row.instrument} 最近邻形态结束于 ${utc(closest.end_ms)}，距离 ${closest.rmse_pp} 个百分点。后 24 小时 ${closest.return_24h_pct}%，后 7 天 ${closest.return_7d_pct}%。`,
        `${row.instrument} 匹配样本方向矩阵 ${JSON.stringify(row.joint.counts)}。`,
        `${row.instrument} 全体窗口 24 小时${summary(row.baseline.after_24h)}7 天${summary(row.baseline.after_7d)}`];
    })].join(" ");
}

async function run_study(args: string[]) {
  const [mode, first, second, output] = args;
  if (mode === "brief" && first && args.length <= 3) {
    return build_study_brief(args.slice(1).map(path => JSON.parse(readFileSync(path, "utf8")).data));
  }
  if (mode === "replay" && first && args.length === 2) {
    const saved = JSON.parse(readFileSync(first, "utf8"));
    return build_market_study(saved.data);
  }
  if (mode !== "fetch" || !first || !second || !output || args.length !== 4 || !/^\d{4}-\d\d-\d\dT\d\d:00:00Z$/.test(second)) {
    throw Error("Expected fetch BTC|ETH YYYY-MM-DDTHH:00:00Z output.json or replay output.json");
  }
  const end = cutoff.parse(Date.parse(second));
  if (new Date(end).toISOString().replace(".000Z", "Z") !== second) throw Error("Invalid UTC cutoff");
  const data = await get_study_candles(source.parse(first), end, AbortSignal.timeout(180_000));
  const report = build_market_study(data);
  writeFileSync(output, JSON.stringify({ data, report }) + "\n", { flag: "wx", mode: 0o600 });
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const result = await run_study(process.argv.slice(2));
  console.log(typeof result === "string" ? result : JSON.stringify(result, null, 2));
}

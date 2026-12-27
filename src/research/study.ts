import { setImmediate as yield_turn, setTimeout as wait } from "node:timers/promises";
import { Decimal } from "decimal.js";
import { z } from "zod";
import { create_hyperliquid_market } from "../adapters/exchanges/hyperliquid/public-market.js";
import { candle_interval, candle_interval_ms, candles_result, market_instrument, market_timestamp } from "../contracts/market.js";

const Price = Decimal.clone({ precision: 40 });
const study_spec = z.strictObject({ instrument: market_instrument, interval: candle_interval,
  start_ms: market_timestamp, end_ms: market_timestamp, as_of_ms: market_timestamp,
  lookback_days: z.int().positive(), include_volume: z.boolean() });
export type StudySpec = z.input<typeof study_spec>;
const evidence = z.strictObject({ spec: study_spec, pages: z.array(candles_result).min(1).max(50) });
type Dataset = z.output<typeof evidence>;

export class StudyError extends Error {
  constructor(readonly code: "invalid_spec" | "unclosed" | "insufficient_history" | "unavailable" | "invalid_data", message: string) {
    super(message);
    this.name = "StudyError";
  }
}

function get_window(spec: StudySpec) {
  const { interval, start_ms, end_ms, as_of_ms, lookback_days } = spec;
  const step = candle_interval_ms[interval];
  const day = candle_interval_ms["1d"] / step;
  const length = (end_ms - start_ms) / step + 1;
  const count = lookback_days * day;
  const cutoff_ms = end_ms + step;
  if (start_ms % step || end_ms % step || start_ms > end_ms) throw new StudyError("invalid_spec", "首尾开盘时间必须按 UTC 周期对齐且顺序正确");
  if (cutoff_ms > as_of_ms) throw new StudyError("unclosed", "截止时选区末根尚未收盘，未移动选区");
  if (lookback_days > Math.floor(5000 / day)) throw new StudyError("insufficient_history",
    `Hyperliquid 仅提供最近约 5000 根，${interval} 无法覆盖 ${lookback_days} 天。请缩短回看期或重新选择周期（全年可用 4h）。`);
  const candidates = count - 2 * length - 7 * day;
  if (candidates < 1 || cutoff_ms < count * step) throw new StudyError("insufficient_history", "回看期需容纳前收、历史形态、后续七天及完整选区");
  return { step, day, length, count, cutoff_ms, candidates };
}

type Progress = (done: number, total: number, page?: Dataset["pages"][number]) => unknown;

export async function fetch_study_data(input: StudySpec, signal: AbortSignal, on_progress: Progress, saved: unknown = []) {
  signal.throwIfAborted();
  const parsed = study_spec.safeParse(input);
  if (!parsed.success || parsed.data.as_of_ms > Date.now()) throw new StudyError("invalid_spec", "研究参数无效或截止时间在未来");
  const spec = parsed.data;
  const { step, count, cutoff_ms } = get_window(spec);
  const { instrument, interval } = spec;
  const reader = create_hyperliquid_market(true);
  const pages = z.array(candles_result).max(50).parse(saved);
  const total = Math.ceil(count / 100) + 1;
  if (pages.length >= total || pages.some((page, i) => page.instrument !== instrument || page.interval !== interval
    || page.status !== "current" || page.missing_count || page.forming_excluded || page.observed_at_ms < spec.as_of_ms
    || page.as_of_ms !== cutoff_ms - i * 100 * step || page.requested_count !== Math.min(100, count - i * 100))) {
    throw new StudyError("invalid_data", "已保存的行情页与研究截面不符");
  }
  await on_progress(pages.length, total);
  for (let offset = pages.length * 100; offset < count; offset += 100) {
    const args = { instrument, interval, limit: Math.min(100, count - offset), as_of_ms: cutoff_ms - offset * step };
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      const result = await reader.read_market({ tool_name: "get_candles", args }, signal);
      signal.throwIfAborted();
      if (result.kind === "candles" && result.status === "current" && !result.missing_count) {
        pages.push(result);
        await on_progress(pages.length, total, result);
        signal.throwIfAborted();
        break;
      }
      const context = `${instrument} ${interval} 截至 ${new Date(args.as_of_ms).toISOString()}`;
      if (result.kind === "candles" && result.status !== "unavailable") {
        throw new StudyError("insufficient_history", `${context} 缺少 ${result.missing_count} 根，可能超出最近约 5000 根范围，未补齐或换周期`);
      }
      if (attempt === 2) throw new StudyError("unavailable", `${context} 公开行情不可用`);
      await wait(800 * (attempt + 1), undefined, { signal });
    }
  }
  return { spec, pages };
}

function get_return(start: Decimal, end: Decimal) {
  return end.div(start).minus(1).times(100);
}

function summarize_returns(values: Decimal[]) {
  const ordered = values.toSorted((a, b) => a.cmp(b));
  function percentile(q: number) {
    const numerator = (values.length - 1) * q;
    const i = Math.floor(numerator / 100);
    const low = ordered[i]!;
    return low.plus((ordered[i + 1] ?? low).minus(low).times(numerator % 100).div(100)).toFixed(6);
  }
  return { count: values.length, positive: values.filter(x => x.gt(0)).length, flat: values.filter(x => x.isZero()).length,
    mean_pct: values.reduce((a, b) => a.plus(b), new Price(0)).div(values.length).toFixed(6),
    min_pct: percentile(0), p25_pct: percentile(25), median_pct: percentile(50), p75_pct: percentile(75), max_pct: percentile(100) };
}

function joint(a: Decimal[], b: Decimal[]) {
  const signs = ["down", "flat", "up"] as const;
  const counts = Array.from({ length: 3 }, () => [0, 0, 0]);
  for (const [i, value] of a.entries()) {
    const row = counts[value.cmp(0) + 1]!;
    const column = b[i]!.cmp(0) + 1;
    row[column] = row[column]! + 1;
  }
  return { day_rows: signs, week_columns: signs, counts };
}

// One scoring loop for synchronous replay and cooperative cancellation during live studies.
function* calculate_study({ spec, pages }: Dataset, limit: number) {
  const { instrument, interval, include_volume } = spec;
  const { step, day, length, count, cutoff_ms, candidates } = get_window(spec);
  const week = 7 * day;
  let cursor = cutoff_ms;
  const bars = pages.flatMap(page => {
    if (page.instrument !== instrument || page.interval !== interval || page.status !== "current" || page.missing_count
      || page.forming_excluded || page.as_of_ms !== cursor || page.observed_at_ms < spec.as_of_ms) {
      throw new StudyError("invalid_data", "行情页与选区、截止时间或连续性不符");
    }
    cursor -= step * page.requested_count;
    return page.candles.toReversed();
  }).reverse();
  if (bars.length !== count) throw new StudyError("invalid_data", "行情根数与回看期不符");
  const closes = bars.map(bar => {
    const low = new Price(bar.low);
    const high = new Price(bar.high);
    if (low.gt(bar.open) || low.gt(bar.close) || high.lt(bar.open) || high.lt(bar.close)) {
      throw new StudyError("invalid_data", "行情高低价未覆盖开收盘价");
    }
    return new Price(bar.close);
  });
  const volumes = bars.map(bar => new Price(bar.volume));
  const changes = closes.slice(1).map((end, i) => get_return(closes[i]!, end));
  const volume_changes = include_volume ? volumes.slice(1).map((end, i) => {
    const start = volumes[i]!;
    const sum = end.plus(start);
    return sum.isZero() ? new Price(0) : end.minus(start).div(sum);
  }) : [];
  const reference = changes.slice(-length);
  const reference_volume = volume_changes.slice(-length);
  const ranked: { index: number; squared_distance: Decimal }[] = [];
  // index is the last close of the candidate. Its week endpoint can touch the reference open.
  const batch = Math.max(1, Math.floor(4096 / length));
  for (let start = 0; start < candidates; start++) {
    if (start % batch === 0) yield;
    let squared_distance = new Price(0);
    for (let i = 0; i < length; i++) {
      const delta = reference[i]!.minus(changes[start + i]!);
      squared_distance = squared_distance.plus(delta.times(delta));
      if (include_volume) {
        const difference = reference_volume[i]!.minus(volume_changes[start + i]!);
        squared_distance = squared_distance.plus(difference.times(difference));
      }
    }
    ranked.push({ index: start + length, squared_distance });
  }
  ranked.sort((a, b) => a.squared_distance.cmp(b.squared_distance) || a.index - b.index);
  const selected: typeof ranked = [];
  for (const candidate of ranked) {
    if (selected.every(prior => Math.abs(candidate.index - prior.index) >= length + week)) selected.push(candidate);
    if (selected.length === limit) break;
  }
  yield;
  const all_returns = (offset: number) => Array.from({ length: candidates }, (_, i) =>
    get_return(closes[i + length]!, closes[i + length + offset]!));
  const by_day = all_returns(day);
  const by_week = all_returns(week);
  const after_day = selected.map(({ index }) => by_day[index - length]!);
  const after_week = selected.map(({ index }) => by_week[index - length]!);
  return { method: include_volume ? "return-pp-volume-delta-over-sum-rmse-v1" : "return-pp-rmse-v1",
    spec, instrument, venue: "hyperliquid", network: "MAINNET", basis: "perpetual_trade_ohlcv", interval,
    start_ms: bars[0]!.open_time_ms, cutoff_ms, bars: bars.length, candidates, requested_matches: limit,
    reference_returns_pct: reference.map(r => r.toFixed(8)), reference_volume_changes: reference_volume.map(r => r.toFixed(8)),
    reference_volume: volumes.slice(-length).reduce((a, b) => a.plus(b), new Price(0)).toFixed(),
    after_24h: summarize_returns(after_day), after_7d: summarize_returns(after_week), joint: joint(after_day, after_week),
    baseline: { overlapping: true, after_24h: summarize_returns(by_day), after_7d: summarize_returns(by_week), joint: joint(by_day, by_week) },
    matches: selected.map(({ index, squared_distance }, i) => ({
      start_ms: bars[index - length + 1]!.open_time_ms, end_ms: bars[index]!.close_time_ms,
      distance: squared_distance.div(length).sqrt().toFixed(8), close: bars[index]!.close,
      close_24h: bars[index + day]!.close, return_24h_pct: after_day[i]!.toFixed(6),
      close_7d: bars[index + week]!.close, return_7d_pct: after_week[i]!.toFixed(6),
    })) };
}

export function replay_study(input: unknown, limit = 20) {
  const parsed = evidence.safeParse(input);
  if (!parsed.success) throw new StudyError("invalid_data", "研究参数或行情证据格式无效");
  const study = calculate_study(parsed.data, z.int().min(1).max(20).parse(limit));
  let result = study.next();
  while (!result.done) result = study.next();
  return result.value;
}

function build_summary(report: ReturnType<typeof replay_study>) {
  const { spec, matches, after_24h, after_7d, baseline } = report;
  const closest = matches[0]!;
  const utc = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace("T", " ");
  const compact = (value: string) => value.length <= 18 ? value : new Price(value).toExponential(8);
  const stats = (d: typeof after_24h) => `中位数 ${compact(d.median_pct)}%，上涨 ${d.positive}/${d.count}，持平 ${d.flat}。均值 ${compact(d.mean_pct)}%，中间一半落在 ${compact(d.p25_pct)}% 至 ${compact(d.p75_pct)}%。`;
  const direction = report.joint.counts.map((row, i) => `${["跌", "平", "涨"][i]}后 ${row.join("/")}`).join("，");
  return [
    `${spec.instrument} ${spec.interval} · ${matches.length} 个相似样本 · ${spec.include_volume ? "量价" : "仅价格"}`,
    `24小时　${stats(after_24h)}`,
    `7天　${stats(after_7d)}`,
    `按首日方向分组，第 7 天跌/平/涨的样本数分别为${direction}。均与形态末收比较。`,
    `\n全体 ${report.candidates} 个窗口基准（含近邻，可重叠）`,
    `24小时　${stats(baseline.after_24h)}`,
    `7天　${stats(baseline.after_7d)}`,
    `\n最相似窗口收于 ${utc(closest.end_ms)} UTC，距离 ${compact(closest.distance)}。24 小时收益 ${compact(closest.return_24h_pct)}%，7 天收益 ${compact(closest.return_7d_pct)}%。`,
    `Hyperliquid 主网永续，选区首尾开盘 ${utc(spec.start_ms)} 至 ${utc(spec.end_ms)} UTC，共 ${report.reference_returns_pct.length} 根。末收 ${utc(report.cutoff_ms)} UTC，回看 ${spec.lookback_days} 天，始于 ${utc(report.start_ms)} UTC。图表截面 ${new Date(spec.as_of_ms).toISOString()}。`,
    spec.include_volume ? `逐根比较前收收益率（百分点）和量变（量差除以两量之和，双零记 0），按每根两项差平方和的均值开方排序。选区总量 ${compact(report.reference_volume)} ${spec.instrument}。` : "按逐根前收收益率（百分点）的均方根差排序，未用成交量。",
    "各入选形态及后续 7 天互不重叠，最迟止于选区开始时。样本有限且可能相关，未扣费用和资金费。终点收益不能说明期间路径或未来概率。",
  ].join("\n");
}

export async function run_study(spec: StudySpec, signal: AbortSignal, on_progress: Progress, saved?: unknown):
Promise<{ summary: string; report: unknown; data: unknown }> {
  const data = await fetch_study_data(spec, signal, on_progress, saved);
  const study = calculate_study(data, 20);
  let result = study.next();
  while (!result.done) {
    await yield_turn();
    signal.throwIfAborted();
    result = study.next();
  }
  const report = result.value;
  const total = data.pages.length + 1;
  await on_progress(total, total);
  signal.throwIfAborted();
  return { summary: build_summary(report), report, data };
}

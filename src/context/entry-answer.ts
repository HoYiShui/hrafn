import { personal_memory, personal_source_path } from "../contracts/personal-memory.js";

const reasons: Record<string, string> = {
  unknown_close: "收盘时间不明", unknown_source: "成交来源不明", missing_entry_fill: "缺入场成交",
  unverified_entry: "无法验证入场归属", late_plan: "计划未事先确认", ambiguous_market: "标的不明确",
  inconsistent_evidence: "证据冲突", simulation: "模拟成交", unlinked_commitment: "承诺未关联交易",
};
const labels = { early: "提前", fulfilled: "反例·未提前", insufficient: "证据不足", simulated: "模拟", conflict: "冲突" };
const kinds = { inference: "待核实推断", preference: "偏好", judgment: "当次判断" };

// Only answer a standalone frequency question. Compound requests still need the model's other answers.
export function build_entry_frequency_answer(text: string, snapshot: unknown) {
  if (!/^(?:(?:最近|过去|近)[一二两三四五六七八九十\d]+个?[月周天日年])?我(?:是不是|是否)?(?:经常|常常|常|总是|通常|往往)(?:会)?(?:提前|过早)(?:入场|进场|开仓)(?:吗|么|呢)?[?？。]*$/.test(text.replaceAll(/\s/g, ""))) return;
  const memory = personal_memory.safeParse(snapshot).data;
  const review = memory?.entry_timing;
  if (!memory || !review) return;
  const { counts, evaluated, from_ms, through_ms, cases } = review;
  const iso = (ms: number) => new Date(ms).toISOString();
  const lines = [evaluated ? `可核对的 ${evaluated} 笔中，提前 ${counts.early}/${evaluated}，未提前 ${counts.fulfilled} 笔。`
    : "可判定的入场为 0 笔，提前频率未知。",
    `${iso(from_ms)} 至 ${iso(through_ms)}，跨会话仅统计有明确收盘承诺且能归属的非模拟入场，按起始成交时间判断。无法据此推断其他交易、动机或长期偏好。`,
    `未计入分母的记录包括证据不足 ${counts.insufficient}、冲突 ${counts.conflict}、模拟 ${counts.simulated}。未关联的承诺不代表成交。`,
    `/v1/personal/entry-review?from_ms=${from_ms}&through_ms=${through_ms}`];
  for (const status of ["early", "fulfilled", "insufficient", "conflict", "simulated"] as const) {
    const item = cases.find(c => c.status === status);
    if (!item) continue;
    const refs = item.commitments.map(({ refs }) => refs.version_ref ?? refs.event_ref ?? refs.view_ref ?? refs.item_ref).filter(Boolean);
    const detail = [labels[status], reasons[item.reason], item.reason.startsWith("user_selected_start") && "用户指定起点",
      item.close_at_ms !== null && `收盘 ${iso(item.close_at_ms)}`, item.fill && `成交 ${iso(item.fill.at_ms)} ${item.fill.refs.fill_ref}`,
      refs.length && `承诺 ${refs[0]}`].filter(Boolean).join(" · ");
    lines.push(`${detail}\n${item.review_url}`);
  }
  if (review.more || Object.values(counts).some(count => count > 1)) lines.push("每类仅列一例，完整记录见上方回顾。");
  const source = (id: string) => `${personal_source_path}?event_ref=${id}`;
  for (const note of memory.memories) {
    const links = [note.sources[0] && `原话 ${source(note.sources[0].event_ref)}`,
      note.counterexamples[0] && `反例 ${source(note.counterexamples[0].event_ref)}`,
      note.correction && `更正 ${source(note.correction.event_ref)}`].filter(Boolean);
    const line = [`${kinds[note.kind]}（不计入样本）「${note.text}」 ${note.record_ref} v${note.revision}`, ...links].join("\n");
    if (lines.join("\n").length + line.length > 4050) {
      lines.push("部分笔记未展开，请在个人记忆中核对。");
      break;
    }
    lines.push(line);
  }
  const linked = new Set(memory.memories.flatMap(note => [note.sources[0]?.event_ref, note.counterexamples[0]?.event_ref, note.correction?.event_ref]));
  for (const record of memory.records) {
    if (linked.has(record.event_ref)) continue;
    const line = `自述${record.partial ? "节选" : ""}（不计入样本）「${record.text}」\n${source(record.event_ref)}`;
    if (lines.join("\n").length + line.length > 4050) {
      lines.push("部分自述未展开，请在个人记忆中核对。");
      break;
    }
    lines.push(line);
  }
  return lines.join("\n");
}

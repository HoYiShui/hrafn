import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { request_id } from "../adapters/http/protocol.js";
import { skill, skill_edit, skill_result, skill_summary, type load_skill_args } from "../contracts/research.js";
import { define_operation } from "../store/db-operation.js";

const methods = {
  event_analysis: {
    version: 5,
    instructions: "Keep the user's original question, instrument, venue and decision cutoff. Search the relevant public feed (fed, ecb, boc for Bank of Canada policy rate decisions, bea for U.S. PCE inflation and GDP, bls with bls_series cpi or employment for U.S. CPI and payroll archives, kraken for Kraken Status, or coinbase for Coinbase Status). For cross-venue comparisons, search the relevant feeds separately and attribute each incident to its publisher. Fetch the exact hits with the same known_at_ms and follow read_web_fetch through end_of_body or disclose gaps. Treat boc item dc:date as a feed claim only. For BEA, check the feed publication claim against the page embargo time and report the page modification date separately. For BLS, compare the Eastern embargo converted to UTC and preserve the archive date, page modification, data revision statements and retrieval as separate evidence. A current feed summary or revised page does not establish what was known at the cutoff. Check page dates and availability separately. For venue incidents compare the event start, incident publication claim, and each update's publication and modification with the cutoff. Record the source URL and distinguish publication, effective time, updates and retrieval in UTC. Isolate later revisions and unknown timing from contemporaneous evidence. Compare closed candles before and after the event on the requested venue if available. Check competing explanations and report gaps, contradictory evidence and what would falsify the hypothesis. Timing alone cannot establish causation.",
  },
  price_volume: {
    version: 3,
    instructions: "Restate the requested venue, market type, interval, window, cutoff and hypothesis. Use closed candles only. Use get_spot_candles for Binance spot and get_mark_candles for Backpack perpetual Mark when offered. For a cross-venue comparison use the same UTC window and cutoff, align close times and retain each instrument, price basis, quote asset and source. Define the pre-move baseline, compare range, close and volume, and distinguish wick tests from closes. Preserve venue trade volume separately from Mark OHLC. Candles cannot verify resting orders. Preserve missing bars and retrieval times and attribute user claims to the user. Separate later confirmation from the original signal and give an invalidation condition.",
  },
};

const builtins = [
  { skill: "event_analysis", version: methods.event_analysis.version, summary: "事件研究与事件分析，核对宏观公告（如 PCE、GDP）或市场事件的发布时间、市场反应与竞争解释。" },
  { skill: "price_volume", version: methods.price_volume.version, summary: "技术分析与量价分析，比较已收盘 K 线的价格、成交量与失效条件。" },
];

export function load_research_skill(skill: keyof typeof methods) {
  return skill_result.parse({ research_tool: "load_skill", skill, ...methods[skill] });
}

export function list_research_skills(db: DatabaseSync) {
  const rows = db.prepare(`SELECT skill,version,summary FROM research_skill_versions
    JOIN (SELECT skill,max(version) version FROM research_skill_versions GROUP BY skill) USING(skill,version)
    WHERE summary IS NOT NULL ORDER BY skill`).all();
  return [...builtins, ...z.array(skill_summary).parse(rows)];
}

export function get_research_skill(db: DatabaseSync, { skill, version }: z.infer<typeof load_skill_args>) {
  const row = Object.hasOwn(methods, skill) ? load_research_skill(skill as keyof typeof methods)
    : db.prepare(`SELECT skill,version,instructions FROM research_skill_versions WHERE skill=? ORDER BY version DESC LIMIT 1`).get(skill);
  if (!row?.instructions || (version !== undefined && version !== row.version)) return null;
  return skill_result.parse({ ...row, research_tool: "load_skill" });
}

const update = z.strictObject({ request_id, edit: skill_edit });
function update_research_skill(db: DatabaseSync, { request_id, edit }: z.infer<typeof update>) {
  const { skill, expected_version } = edit;
  const version = expected_version + 1;
  const enabled = edit.action === "save";
  const summary = enabled ? edit.summary : null;
  const instructions = enabled ? edit.instructions : null;
  const receipt = { kind: "saved" as const, skill, version, enabled, request_id };
  const saved = db.prepare("SELECT * FROM research_skill_versions WHERE request_id=?").get(request_id);
  if (saved) return saved.skill === skill && saved.version === version && saved.summary === summary && saved.instructions === instructions
    ? receipt : { kind: "idempotency_conflict" as const };
  const current = db.prepare("SELECT version,summary FROM research_skill_versions WHERE skill=? ORDER BY version DESC LIMIT 1").get(skill);
  if (Object.hasOwn(methods, skill) || (current?.version ?? 0) !== expected_version || (!enabled && !current?.summary)) {
    return { kind: "revision_conflict" as const };
  }
  db.prepare(`INSERT INTO research_skill_versions(skill,version,summary,instructions,request_id,created_at)
    VALUES(?,?,?,?,?,?)`).run(skill, version, summary, instructions, request_id, Date.now());
  return receipt;
}

export const research_skill_operations = {
  list_research_skills: define_operation("read", z.undefined(), list_research_skills),
  get_research_skill: define_operation("read", z.strictObject({ skill }), get_research_skill),
  update_research_skill: define_operation("write", update, update_research_skill),
};

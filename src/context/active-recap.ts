import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { Finance } from "../adapters/exchanges/wire.js";
import { stored_recap_authorization } from "../contracts/recap.js";
import { combined_recap_result, recap_result, type CombinedRecapResult, type ReadRecap, type RecapResult } from "../contracts/session.js";
import { get_recap_content } from "./episode-history.js";
import type { RecapFill } from "./recap-evidence.js";

export const telegram_text_limit = 4096;
const episode = z.object({ id: z.uuid(), status: z.enum(["ongoing", "ended"]), pinned_version_id: z.uuid(),
  attribution_record_id: z.uuid(), closure_record_id: z.uuid().nullable() });
type Episode = z.output<typeof episode>;

type RecapScope = { session_ref: string; scope_ref: string };
type RecapReader = RecapScope & { channel: "http" | "telegram" };
type RecapRead = { recap: RecapResult; fills?: RecapFill[] };

function get_verified_recap(db: DatabaseSync, session_ref: string, ended: Episode, requested_record: string | undefined,
  include_fees: boolean) {
  const records = db.prepare(`SELECT id,content_json FROM context_records r
    WHERE session_id=? AND account_id IS NULL AND kind='recap' AND source='recap'
      AND scope_json->>'episode_ref'=? AND scope_json->>'system_version_ref'=? AND (? IS NULL OR id=?)
      AND NOT EXISTS (SELECT 1 FROM context_records successor WHERE successor.supersedes_id=r.id)
    ORDER BY created_at DESC,rowid DESC`);
  for (const row of records.iterate(session_ref, ended.id, ended.pinned_version_id, requested_record ?? null, requested_record ?? null)) {
    const record_ref = z.uuid().safeParse(row.id);
    if (!record_ref.success || typeof row.content_json !== "string") continue;
    const visible = get_recap_content(db, session_ref, undefined, record_ref.data, row.content_json, false, include_fees);
    if (visible) return { record_ref: record_ref.data, text: visible.content, fills: "fills" in visible ? visible.fills : undefined };
  }
  return null;
}

function get_episode_recap(db: DatabaseSync, { session_ref, scope_ref }: RecapScope, requested_ref?: string,
  record_ref?: string, include_fees = false): RecapRead {
  const columns = "SELECT id,status,pinned_version_id,attribution_record_id,closure_record_id FROM trading_episodes WHERE session_id=?";
  const row = requested_ref === undefined
    ? db.prepare(`${columns} AND status='ended' ORDER BY finished_at DESC,started_at DESC,id DESC LIMIT 1`).get(session_ref)
    : db.prepare(`${columns} AND id=?`).get(session_ref, requested_ref);
  if (!row) return { recap: requested_ref === undefined
    ? { state: "recap_unavailable", reason: "no_ended_episode", text: "本会话暂无已结束的交易轮次。" }
    : { state: "recap_unavailable", reason: "episode_not_found", text: "在本会话中未找到该轮次。" } };
  const ended = episode.parse(row);
  const episode_ref = ended.id;
  if (ended.status === "ongoing") return { recap: { state: "recap_unavailable", reason: "episode_ongoing", episode_ref,
    text: "该交易轮次仍在进行，结束后才会生成回顾。" } };

  const job = db.prepare("SELECT status,payload_json FROM jobs WHERE scope_id=? AND kind='recap' AND dedupe_key=?")
    .get(scope_ref, `recap:${episode_ref}`);
  if (!job) return { recap: { state: "recap_unavailable", reason: "not_generated", episode_ref, text: "该轮次尚未生成回顾。" } };
  const unavailable = { state: "recap_unavailable", reason: "no_verified_recap", episode_ref,
    text: "该轮次暂无可核验的回顾资料。" } satisfies RecapResult;
  const parsed = stored_recap_authorization.safeParse(JSON.parse(z.string().parse(job.payload_json)));
  if (!parsed.success || parsed.data.authorized.episode_refs[0] !== episode_ref) return { recap: unavailable };
  const basis = parsed.data.authorized;
  const refs = new Set<string>(basis.sources.map(source => source.record_ref));
  if (!refs.has(ended.attribution_record_id) || !ended.closure_record_id || !refs.has(ended.closure_record_id)) return { recap: unavailable };
  const evidence = db.prepare(`SELECT 1 FROM context_records r WHERE r.session_id=? AND r.id=? AND r.revision=?
    AND r.account_id IS NULL AND r.kind='attribution' AND r.scope_json->>'episode_ref'=? AND r.source=?
    AND NOT EXISTS (SELECT 1 FROM context_records WHERE supersedes_id=r.id)`);
  if (!basis.sources.every(({ record_ref, revision }) => evidence.get(session_ref, record_ref, revision, episode_ref,
    record_ref === ended.closure_record_id ? "episode:closure" : "episode:participation"))) return { recap: unavailable };

  if (job.status === "queued" || job.status === "running") return { recap: { state: "recap_pending", episode_ref, progress: job.status,
    text: job.status === "queued" ? "该轮次的回顾正在排队。" : "该轮次的回顾正在处理，暂未完成。" } };
  if (job.status !== "succeeded") return { recap: { state: "recap_unavailable", reason: "not_generated", episode_ref,
    text: "该轮次的回顾任务已结束，未生成回顾。" } };
  const verified = get_verified_recap(db, session_ref, ended, record_ref, include_fees);
  if (!verified) return { recap: unavailable };
  const { fills, ...recap } = verified;
  return { recap: { state: "recap_available", episode_ref, ...recap }, ...(fills && { fills }) };
}

export function read_episode_recap(db: DatabaseSync, scope: RecapScope, episode_ref?: string, record_ref?: string): RecapResult {
  return get_episode_recap(db, scope, episode_ref, record_ref).recap;
}

function format_recap_reference(recap: RecapResult) {
  const episode = "episode_ref" in recap ? `轮次 ${recap.episode_ref}` : "轮次未知";
  return recap.state === "recap_available" ? `${episode}\n回顾记录 ${recap.record_ref}` : episode;
}

function format_combined_recap(recaps: RecapResult[], omit_body = false) {
  return recaps.map((recap, index) => {
    const text = omit_body && recap.state === "recap_available" ? "已核验回顾，正文请单查。" : recap.text;
    return `第 ${index + 1} 项 · ${format_recap_reference(recap)}\n${text}`;
  }).join("\n\n");
}

function format_recap_fees(reads: RecapRead[], combined: boolean) {
  const fees = new Map<string, InstanceType<typeof Finance>>();
  // Each verified native participation record identifies exactly one fill, even across receipt replays.
  const seen = new Set<string>();
  const items: number[] = [];
  let reported_fees = 0;
  for (const [index, { recap, fills }] of reads.entries()) {
    if (recap.state !== "recap_available" || !fills?.length) continue;
    const previous = seen.size;
    for (const { source, fee } of fills) {
      if (seen.has(source.record_ref)) continue;
      seen.add(source.record_ref);
      if (!fee) continue;
      const { fee_asset, fee: amount } = fee;
      fees.set(fee_asset, (fees.get(fee_asset) ?? new Finance(0)).plus(amount));
      reported_fees++;
    }
    if (seen.size > previous) items.push(index + 1);
  }
  if (!seen.size) return { full: "", omitted: "" };
  const amounts = [...fees].map(([asset, fee]) => `${fee.toFixed()} ${asset}`).join("、") || "未报告";
  const label = combined ? `累计成交费（依据第 ${items.join("、")} 项）` : "成交费 ";
  const coverage = `（${reported_fees}/${seen.size} 笔有记录）。`;
  const gap = reported_fees < seen.size ? "缺失金额未知。" : "";
  const suffix = "资金费及净损益未核实。";
  return { full: label + amounts + coverage + (combined || !reported_fees ? gap : "") + suffix,
    omitted: label + "明细超出消息长度上限，金额未展示" + coverage + gap + suffix };
}

function single_recap(read: RecapRead, limit: number): RecapResult {
  const { recap } = read;
  const fees = format_recap_fees([read], false);
  // Keep the stored review intact. Older products can lack a cost section or a coverage count.
  const text = !fees.full || recap.text.includes(fees.full) ? recap.text
    : recap.text.includes("成交费 未报告。资金费及净损益未核实。")
      ? recap.text.replace("成交费 未报告。资金费及净损益未核实。", fees.full)
      : `${fees.full}\n\n${recap.text}`;
  if (text.length <= limit) return { ...recap, text };
  const compact = `${format_recap_reference(recap)}\n这份回顾太长，可以分开问入场、出场或风险。`;
  const summary = fees.full.length + 1 + compact.length <= limit ? fees.full : fees.omitted;
  return { ...recap, text: summary ? `${summary}\n${compact}` : compact };
}

// Existing short notices must still compare byte for byte with the stored product at dispatch.
export function read_telegram_recap_notice(db: DatabaseSync, scope: RecapScope, episode_ref: string) {
  const read = get_episode_recap(db, scope, episode_ref, undefined, true);
  return read.recap.text.length <= telegram_text_limit ? read.recap : single_recap(read, telegram_text_limit);
}

function combine_recaps(reads: RecapRead[], limit: number, omit_body = false): CombinedRecapResult {
  const recaps = reads.map(({ recap }) => recap);
  const fees = format_recap_fees(reads, true);
  const prefix = fees.full ? `${fees.full}\n\n` : "";
  const full_text = prefix + format_combined_recap(recaps);
  const text_omitted = omit_body || full_text.length > limit;
  if (!text_omitted) return { state: "recap_combined", recaps, text_omitted, text: full_text };
  const compact = `一次放不下所有回顾。可以直接说「展开第 1 项」。\n\n${format_combined_recap(recaps, true)}`;
  const text = prefix.length + compact.length <= limit ? prefix + compact : `${fees.omitted}\n\n${compact}`;
  return { state: "recap_combined", recaps, text_omitted, text };
}

export function read_session_recap(db: DatabaseSync, input: RecapReader, command: ReadRecap): RecapResult | CombinedRecapResult {
  const limit = input.channel === "telegram" ? telegram_text_limit : Infinity;
  return "episode_refs" in command
    ? combine_recaps(command.episode_refs.map(ref => get_episode_recap(db, input, ref, undefined, true)), limit)
    : single_recap(get_episode_recap(db, input, command.episode_ref, undefined, true), limit);
}

const recap_receipt = z.object({ kind: z.literal("session_command"), message_ref: z.uuid(), result: z.intersection(
  z.object({ session_ref: z.uuid(), system_ref: z.uuid(), input_ref: z.uuid() }),
  z.union([recap_result, combined_recap_result])) });

export const recap_receipt_unavailable = "当前无法查看这条回顾回执。请重新查询回顾。";

export function get_recap_command_receipt(db: DatabaseSync, input_ref: string) {
  const row = db.prepare(`SELECT s.id session_ref,e.scope_id scope_ref,e.processing_json,
      e.source='http' is_http,s.status='active' AND t.status<>'archived' AND
      (e.source='http' OR e.payload_json->>'target'=s.route_json) is_current
    FROM inbox_events e JOIN conversation_scopes c ON c.id=e.scope_id AND c.kind='session'
    JOIN trading_sessions s ON s.id=c.session_id JOIN trading_systems t ON t.id=s.system_id
    WHERE e.id=? AND e.payload_json->>'$.operation.command.kind'='read_recap'`).get(input_ref);
  if (!row) return undefined;
  if (row.is_current !== 1 || typeof row.processing_json !== "string") return null;
  const saved = recap_receipt.safeParse(JSON.parse(row.processing_json));
  if (!saved.success || saved.data.result.input_ref !== input_ref || saved.data.result.session_ref !== row.session_ref) return null;
  const scope = { session_ref: saved.data.result.session_ref, scope_ref: z.uuid().parse(row.scope_ref) };
  const limit = row.is_http === 1 ? Infinity : telegram_text_limit;
  const refresh = (recap: RecapResult): RecapRead => recap.state === "recap_available"
    ? get_episode_recap(db, scope, recap.episode_ref, recap.record_ref, true) : { recap };
  const { session_ref, system_ref, ...recap } = saved.data.result;
  const visible = recap.state === "recap_combined"
    ? combine_recaps(recap.recaps.map(refresh), limit, recap.text_omitted)
    : single_recap(refresh(recap), limit);
  return { ...saved.data, result: { session_ref, system_ref, input_ref, ...visible } };
}

import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { source_version } from "../contracts/facts.js";
import type { CombinedRecapResult, ReadRecap, RecapResult, Session, SessionInput } from "../contracts/session.js";

const telegram_text_limit = 4096;
const episode = z.object({ id: z.uuid(), status: z.enum(["ongoing", "ended"]), pinned_version_id: z.uuid(),
  attribution_record_id: z.uuid(), closure_record_id: z.uuid().nullable() });
const recap_basis = z.strictObject({ kind: z.literal("recap"), episode_refs: z.tuple([z.uuid()]),
  sources: z.array(source_version).min(2), target: z.strictObject({ kind: z.literal("create") }) });
const authorization = z.strictObject({ job_kind: z.literal("recap"), product_kind: z.literal("recap"),
  authorized: recap_basis.extend({ kind: z.literal("recap").optional() }) });
const recap_product = recap_basis.extend({ content: z.string().refine(text => text.trim().length > 0) });

type RecapBasis = z.output<typeof authorization>["authorized"];
type Episode = z.output<typeof episode>;

function get_verified_recap(db: DatabaseSync, session_ref: string, ended: Episode, basis: RecapBasis) {
  const records = db.prepare(`SELECT id,content_json FROM context_records
    WHERE session_id=? AND account_id IS NULL AND kind='recap' AND source='recap'
      AND scope_json->>'episode_ref'=? AND scope_json->>'system_version_ref'=?
    ORDER BY created_at DESC,rowid DESC`);
  const link = db.prepare("SELECT 1 FROM context_links WHERE source_record_id=? AND relation='derived_from' AND target_record_id=?");
  const episode_link = db.prepare("SELECT 1 FROM context_links WHERE source_record_id=? AND relation='derived_from' AND target_episode_id=?");
  const authorized_versions = new Map(basis.sources.map(source => [source.record_ref, source.revision]));
  for (const row of records.iterate(session_ref, ended.id, ended.pinned_version_id)) {
    const record_ref = z.uuid().safeParse(row.id);
    if (!record_ref.success || typeof row.content_json !== "string") continue;
    const product = recap_product.safeParse(JSON.parse(row.content_json));
    if (!product.success || product.data.episode_refs[0] !== ended.id || !episode_link.get(record_ref.data, ended.id)) continue;
    const versions = new Map(product.data.sources.map(source => [source.record_ref, source.revision]));
    if (versions.size !== product.data.sources.length || versions.size !== authorized_versions.size) continue;
    if (![...versions].every(([ref, revision]) => authorized_versions.get(ref) === revision && link.get(record_ref.data, ref))) continue;
    return { record_ref: record_ref.data, text: product.data.content };
  }
  return null;
}

export function read_episode_recap(db: DatabaseSync, { session_ref, scope_ref }: Session, requested_ref?: string): RecapResult {
  const columns = "SELECT id,status,pinned_version_id,attribution_record_id,closure_record_id FROM trading_episodes WHERE session_id=?";
  const row = requested_ref === undefined
    ? db.prepare(`${columns} AND status='ended' ORDER BY finished_at DESC,started_at DESC,id DESC LIMIT 1`).get(session_ref)
    : db.prepare(`${columns} AND id=?`).get(session_ref, requested_ref);
  if (!row) return requested_ref === undefined
    ? { state: "recap_unavailable", reason: "no_ended_episode", text: "本会话暂无已结束的交易轮次。" }
    : { state: "recap_unavailable", reason: "episode_not_found", text: "在本会话中未找到该轮次。" };
  const ended = episode.parse(row);
  const episode_ref = ended.id;
  if (ended.status === "ongoing") return { state: "recap_unavailable", reason: "episode_ongoing", episode_ref,
    text: "该交易轮次仍在进行，结束后才会生成回顾。" };

  const job = db.prepare("SELECT status,payload_json FROM jobs WHERE scope_id=? AND kind='recap' AND dedupe_key=?")
    .get(scope_ref, `recap:${episode_ref}`);
  if (!job) return { state: "recap_unavailable", reason: "not_generated", episode_ref, text: "该轮次尚未生成回顾。" };
  const unavailable = { state: "recap_unavailable", reason: "no_verified_recap", episode_ref,
    text: "该轮次暂无可核验的回顾资料。" } satisfies RecapResult;
  const parsed = authorization.safeParse(JSON.parse(z.string().parse(job.payload_json)));
  if (!parsed.success || parsed.data.authorized.episode_refs[0] !== episode_ref) return unavailable;
  const basis = parsed.data.authorized;
  const refs = new Set<string>(basis.sources.map(source => source.record_ref));
  if (refs.size !== basis.sources.length || !refs.has(ended.attribution_record_id)
    || !ended.closure_record_id || !refs.has(ended.closure_record_id)) return unavailable;
  const evidence = db.prepare(`SELECT 1 FROM context_records r WHERE r.session_id=? AND r.id=? AND r.revision=?
    AND r.account_id IS NULL AND r.kind='attribution' AND r.scope_json->>'episode_ref'=? AND r.source=?
    AND NOT EXISTS (SELECT 1 FROM context_records WHERE supersedes_id=r.id)`);
  if (!basis.sources.every(({ record_ref, revision }) => evidence.get(session_ref, record_ref, revision, episode_ref,
    record_ref === ended.closure_record_id ? "episode:closure" : "episode:participation"))) return unavailable;

  if (job.status === "queued" || job.status === "running") return { state: "recap_pending", episode_ref, progress: job.status,
    text: job.status === "queued" ? "该轮次的回顾正在排队。" : "该轮次的回顾正在处理，暂未完成。" };
  if (job.status !== "succeeded") return { state: "recap_unavailable", reason: "not_generated", episode_ref,
    text: "该轮次的回顾任务已结束，未生成回顾。" };
  const recap = get_verified_recap(db, session_ref, ended, basis);
  return recap ? { state: "recap_available", episode_ref, ...recap } : unavailable;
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

export function read_session_recap(db: DatabaseSync, input: SessionInput, command: ReadRecap): RecapResult | CombinedRecapResult {
  const text_limit = input.channel === "telegram" ? telegram_text_limit : Infinity;
  if (!("episode_refs" in command)) {
    const recap = read_episode_recap(db, input, command.episode_ref);
    return recap.text.length <= text_limit ? recap : { ...recap,
      text: `${format_recap_reference(recap)}\n回顾正文超过 Telegram 字数限制。请通过 CLI 或 HTTP 单查。` };
  }

  const recaps = command.episode_refs.map(ref => read_episode_recap(db, input, ref));
  const full_text = format_combined_recap(recaps);
  const text_omitted = full_text.length > text_limit;
  const text = text_omitted
    ? `合并回顾超过 Telegram 字数限制。请逐个发送 /recap <轮次 UUID> 查看完整回顾。\n\n${format_combined_recap(recaps, true)}`
    : full_text;
  return { state: "recap_combined", recaps, text_omitted, text };
}

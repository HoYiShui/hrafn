import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { entry_window, type EntryReview } from "../contracts/entry-review.js";
import { define_operation } from "../store/db-operation.js";
import { get_decision_review } from "./decision-review.js";
import { operator_sessions } from "./dialogue-access.js";
import { client_principal } from "./dialogue-evidence.js";

type Review = NonNullable<ReturnType<typeof get_decision_review.run>>;
type Entry = Review["timeline"][number];
type Case = EntryReview["cases"][number];

function get_month_start(end: number, months: number) {
  const date = new Date(end);
  const day = date.getUTCDate();
  date.setUTCMonth(date.getUTCMonth() - months + 1, 0);
  date.setUTCDate(Math.min(day, date.getUTCDate()));
  return Math.max(0, date.getTime());
}

export function get_entry_window(text: string, through_ms: number) {
  if (!/收盘|收线/.test(text) || !/进场|入场|开仓|提前|履行|遵守/.test(text)
    || !/最近|过去|近\d|多少|几次|几笔|统计|复盘|以前|历史|有没有|是否曾|遵守|履行|总是|经常/.test(text)) return;
  const duration = /(?:最近|过去|近)\s*([一二两三四五六七八九十]|\d+)\s*个?(月|周|天|日|年)/.exec(text);
  if (!duration) return { from_ms: get_month_start(through_ms, 3), through_ms };
  const n = Number(duration[1]) || "零一二三四五六七八九十".indexOf(duration[1]!.replace("两", "二"));
  if (!Number.isSafeInteger(n) || n <= 0) return;
  const unit = duration[2];
  const from_ms = unit === "月" || unit === "年" ? get_month_start(through_ms, n * (unit === "年" ? 12 : 1))
    : Math.max(0, through_ms - n * (unit === "周" ? 7 : 1) * 86400000);
  if (Number.isFinite(from_ms)) return { from_ms, through_ms };
}

// Only a prospective entry constraint can supply a deadline. A price condition
// cannot be verified from elapsed time, even after its candle has closed.
function get_commitment(text: string, at: number, standing: boolean) {
  if (/[?？“”「」]|是否|要不要|比如|举例|假如|他说|你说|之前|曾经|已经|复盘|统计|平仓|止盈|止损|出场|离场|不进场|不开仓|没有等|没等|忘了等|本来|据说|提醒我|观察一下|模拟|假设/.test(text)) return;
  const normalized = text.replaceAll(/\s+/g, "");
  const close = /收盘|收线/;
  if (!close.test(normalized)) return;
  if (/不(?:用|必|再|需要|想|打算|会|能|要)?等|无需等|取消等待|别等|放弃等/.test(normalized)) return { negative: true, deadline: null };
  const wait = /(?:等待?|待)[^。；]{0,48}(?:收盘|收线)(?:确认|后|再|才|$)/.test(normalized);
  const entry = /进场|入场|开仓|做多|做空|开多|开空/.test(normalized);
  if (!wait && !(entry && /(?:收盘|收线)(?:确认)?(?:后|再|才)/.test(normalized))) return;
  if (!entry && !/(?:收盘|收线)(?:确认)?[！!，,]?$/.test(normalized)) return;
  const unknown = { negative: false, deadline: null };
  if (/站上|突破|跌破|高于|低于|收在|站稳|回踩|[<>]|连续|如果|或者|且/.test(text)) return unknown;
  const absolute = [...text.matchAll(/\d{4}-\d\d-\d\d[T ]\d\d:\d\d(?::\d\d(?:\.\d{1,3})?)?\s*(?:Z|UTC|[+-]\d\d:\d\d)/gi)];
  if (absolute.length === 1) {
    const timestamp = absolute[0]![0];
    if (!/^(?:的)?(?:K线)?(?:收盘|收线)/i.test(text.slice(absolute[0]!.index + timestamp.length).trim())) return unknown;
    const iso = timestamp.replace(/^(\d{4}-\d\d-\d\d) /, "$1T").replace(/\s*(UTC|Z)$/i, "Z").replace(/\s+/g, "");
    if (!z.iso.datetime({ offset: true }).safeParse(iso).success) return unknown;
    const deadline = Date.parse(iso);
    if (deadline > at) return { negative: false, deadline };
    return unknown;
  }
  if (standing || absolute.length || /\d[:：]|明天|下下|\d点/.test(text)) return unknown;
  const periods = [...normalized.matchAll(/(\d+)(分钟|小时|[mh])(?:K线|线)?(?:收盘|收线)/gi)];
  if (periods.length !== 1) return unknown;
  const [, count, unit] = periods[0]!;
  const minutes = Number(count) * (/小时|h/i.test(unit!) ? 60 : 1);
  if (![1, 3, 5, 15, 30, 60, 120, 240, 480, 720].includes(minutes)) return unknown;
  const span = minutes * 60000;
  return { negative: false, deadline: (Math.floor(at / span) + 1) * span };
}

function get_evidence({ kind, at_ms, known_at_ms, text, refs, revision }: Entry) {
  return { kind, at_ms, known_at_ms, text, refs, ...(typeof revision === "number" && { revision }) };
}

function list_session_entries(db: DatabaseSync, review: Review, from_ms: number, through_ms: number) {
  const { session_ref, timeline } = review;
  const cases: Case[] = [];
  const url = `/v1/sessions/${session_ref}/review?as_of_ms=${through_ms}`;
  const used = new Set<Entry>();
  const decisions = timeline.filter(e => e.kind === "decision" && e.action === "approve" && e.outcome === "accepted");
  const readable = db.prepare(`SELECT 1 FROM inbox_events WHERE id=? AND processing_json->>'kind' IS NOT 'withdrawn_text'
    AND json_type(payload_json,'$.target') IS NULL AND semantic_status IN ('processed','resolved','needs_clarification')`);
  const inputs = timeline.filter(e => e.kind === "discussion" && e.role === "user" && e.refs.event_ref && readable.get(e.refs.event_ref));
  const proposals = timeline.filter(e => e.kind === "proposal" && decisions.some(d => d.refs.item_ref === e.refs.item_ref
    && d.refs.view_ref === e.refs.view_ref));
  const increasing = z.object({ position_effect: z.literal("increase"), market: z.string(), side: z.string(), account_impact: z.string() });
  const sources = new Map<Entry, string>();
  for (const input of inputs) sources.set(input, input.text);
  for (const p of proposals) {
    const plan = increasing.safeParse(p.plan).data;
    if (plan) sources.set(p, plan.account_impact);
    if (p.item_kind === "arrangement") sources.set(p, p.text);
  }
  for (const version of timeline.filter(e => e.kind === "system_version")) {
    const content = z.object({ entry_exit_conditions: z.string(), trading_logic: z.string() }).parse(version.content);
    sources.set(version, `${content.entry_exit_conditions}\n${content.trading_logic}`);
  }
  const claims = [...sources].flatMap(([entry, text]) => text.split(/[。；;\n]/).flatMap(line => {
    const claim = get_commitment(line, entry.at_ms, entry.kind === "system_version");
    return claim ? [{ entry, line, ...claim }] : [];
  }));
  for (const episode of review.episodes) {
    const { episode_ref, started_at_ms: start, pinned_version_ref, attribution_record_ref } = episode;
    const fill = timeline.find(e => e.kind === "fill" && e.episode_ref === episode_ref && e.at_ms === start
      && e.refs.attribution_record_ref === attribution_record_ref);
    const order = fill && proposals.find(p => p.episode_ref === episode_ref && p.refs.item_ref === fill.refs.item_ref
      && p.refs.view_ref === fill.refs.view_ref && decisions.some(d => d.refs.decision_ref === fill.refs.decision_ref
        && d.refs.item_ref === p.refs.item_ref && d.refs.view_ref === p.refs.view_ref && d.at_ms <= start));
    const plan = increasing.safeParse(order?.plan).data;
    const related = claims.filter(({ entry }) => {
      if (entry.kind === "system_version") return entry.refs.version_ref === pinned_version_ref;
      if (!order || !plan || entry.episode_ref !== episode_ref) return false;
      return entry === order || (entry.role === "user" && entry.refs.event_ref === order.refs.event_ref);
    });
    for (const { entry } of related) used.add(entry);
    if (start < from_ms || !related.some(c => !c.negative)) continue;
    const deadlines = new Set(related.flatMap(c => c.deadline === null ? [] : [c.deadline]));
    const close_at_ms = deadlines.size === 1 ? [...deadlines][0]! : null;
    const row: Case = { session_ref, episode_ref, review_url: `${url}&episode_ref=${episode_ref}`,
      status: "insufficient", reason: "missing_entry_fill", close_at_ms,
      commitments: [...new Set(related.map(c => c.entry))].map(get_evidence), fill: fill ? get_evidence(fill) : null };
    cases.push(row);
    if (!fill) continue;
    // A manual assignment to an existing episode says nothing about entry.
    // Require the exact fill selected as its start, not a citation or an order.
    const manual = fill.attribution_source === "user" && db.prepare(`SELECT 1 FROM context_records r
      WHERE r.id=? AND r.source='user' AND r.kind='attribution' AND r.session_id=?
        AND r.content_json->>'$.target.kind'='episode' AND r.content_json->>'$.target.disposition'='created'
        AND r.content_json->>'$.target.episode_ref'=? AND r.content_json->>'$.observation.record_ref'=?
        AND r.content_json->>'$.observation.revision'=?
        AND r.content_json->>'$.fact.kind'='fill' AND r.content_json->>'$.fact.fill_ref'=?
        AND r.content_json->>'$.start.fact.kind'='fill' AND r.content_json->>'$.start.fact.fill_ref'=?
        AND r.content_json->>'$.start.started_at_ms'=? AND r.content_json->>'$.system_version_ref'=?
        AND NOT EXISTS (SELECT 1 FROM context_records n WHERE n.supersedes_id=r.id)`)
      .get(attribution_record_ref, session_ref, episode_ref, fill.refs.record_ref!, Number(fill.revision),
        fill.refs.fill_ref!, fill.refs.fill_ref!, start, pinned_version_ref);
    const approved = plan && fill.attribution_source === "submission" && db.prepare(`SELECT 1 FROM context_records r
      JOIN orders o ON o.id=r.content_json->>'$.order_ref' AND o.origin_session_id=r.session_id AND o.episode_id=?
      WHERE r.id=? AND r.source='episode:participation' AND r.session_id=? AND r.scope_json->>'$.episode_ref'=?
        AND r.content_json->>'$.fill_ref'=? AND r.content_json->>'$.order_ref'=? AND r.content_json->>'$.item_ref'=?
        AND r.content_json->>'$.pinned_version_ref'=? AND r.content_json->>'$.position_effect'='increase'`)
      .get(episode_ref, attribution_record_ref, session_ref, episode_ref, fill.refs.fill_ref!, fill.refs.order_ref!,
        fill.refs.item_ref!, pinned_version_ref);
    if ((!manual && !approved) || (order && !plan)) {
      row.reason = "unverified_entry";
      row.fill = null;
      continue;
    }
    if (fill.mode === "simulated" || order?.mode === "simulated") {
      row.status = "simulated"; row.reason = "simulation"; continue;
    }
    if (fill.mode !== "mainnet") { row.reason = "unknown_source"; continue; }
    if (related.some(c => c.entry.at_ms >= start)) { row.reason = "late_plan"; continue; }
    const symbols = related.flatMap(c => c.line.match(/\b[A-Z]{2,10}\b/g) ?? []).filter(s => s !== "UTC");
    if (symbols.some(s => s !== fill.market)) { row.reason = "ambiguous_market"; continue; }
    if (deadlines.size > 1 || related.some(c => c.negative) || (plan && (plan.market !== fill.market || plan.side !== fill.side))
      || related.some(c => /做多|开多/.test(c.line) && fill.side !== "buy" || /做空|开空/.test(c.line) && fill.side !== "sell")) {
      row.status = "conflict"; row.reason = "inconsistent_evidence"; continue;
    }
    if (close_at_ms === null) { row.reason = "unknown_close"; continue; }
    row.status = start < close_at_ms ? "early" : "fulfilled";
    row.reason = `${manual ? "user_selected_start" : "approved_increase"}_${row.status === "early" ? "before_close" : "at_or_after_close"}`;
  }
  // Keep unlinked inputs auditable without guessing which nearby episode they concern.
  for (const { entry, negative, deadline } of claims) {
    if (negative || used.has(entry) || entry.at_ms < from_ms) continue;
    used.add(entry);
    cases.push({ session_ref, episode_ref: null, review_url: url, status: "insufficient", reason: "unlinked_commitment",
      commitments: [get_evidence(entry)], close_at_ms: deadline, fill: null });
  }
  return cases;
}

export function get_entry_review(db: DatabaseSync, { through_ms = Date.now(), from_ms = get_month_start(through_ms, 3) }:
  z.infer<typeof entry_window>, personal = false): EntryReview {
  const counts = { early: 0, fulfilled: 0, insufficient: 0, simulated: 0, conflict: 0 };
  const cases: Case[] = [];
  const sessions = db.prepare(`SELECT s.id ${operator_sessions} AND s.status='active' AND t.status<>'archived'
    AND s.created_at<=:end ORDER BY s.id`).all({ principal: client_principal, end: through_ms });
  for (const row of sessions) {
    const review = get_decision_review.run(db, { session_ref: row.id, as_of_ms: through_ms });
    if (!review) continue;
    for (const item of list_session_entries(db, review, from_ms, through_ms)) {
      counts[item.status]++;
      if (!personal || counts[item.status] <= 2) cases.push(item);
    }
  }
  return { from_ms, through_ms, counts, evaluated: counts.early + counts.fulfilled, cases,
    more: cases.length < Object.values(counts).reduce((a, b) => a + b, 0) };
}

export const review_entries = define_operation("read", entry_window, (db, args) => get_entry_review(db, args));

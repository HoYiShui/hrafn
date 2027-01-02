import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { entry_window, type EntryReview } from "../contracts/entry-review.js";
import { define_operation } from "../store/db-operation.js";
import { get_decision_review_for_entries } from "./decision-review.js";
import { operator_sessions } from "./dialogue-access.js";
import { client_principal } from "./dialogue-evidence.js";
import { build_entry_periods, get_entry_period_time_zone, is_entry_period_query, type EntryPeriodSample } from "./entry-periods.js";

type Review = NonNullable<ReturnType<typeof get_decision_review_for_entries.run>>;
type Entry = Review["timeline"][number];
type Case = EntryReview["cases"][number];

function get_month_start(end: number, months: number) {
  const date = new Date(end);
  const day = date.getUTCDate();
  date.setUTCMonth(date.getUTCMonth() - months + 1, 0);
  date.setUTCDate(Math.min(day, date.getUTCDate()));
  return Math.max(0, date.getTime());
}

const review_history = /最近|过去|近[\d一二两三四五六七八九十]|多少|几次|几笔|统计|复盘|以前|历史|有没有|是否曾|遵守|履行|总是|经常|常常|通常|一贯|往往|(?:^|我|是|会)常/;

function duration_count(raw: string) {
  if (/^\d+$/.test(raw)) return Number(raw);
  const digits = "零一二三四五六七八九";
  if (raw.length === 1 && raw !== "十") return digits.indexOf(raw.replace("两", "二"));
  const tens = /^([一二三四五六七八九]?)十([一二三四五六七八九]?)$/.exec(raw);
  if (!tens) return NaN;
  return 10 * (tens[1] ? digits.indexOf(tens[1]) : 1) + (tens[2] ? digits.indexOf(tens[2]) : 0);
}

export function is_entry_timing_review_query(text: string) {
  return review_history.test(text) && (
    /(?:提前|过早)(?:进场|入场|开仓)|(?:进场|入场|开仓)(?:太早|过早)/.test(text)
    || (/收盘|收线/.test(text) && /进场|入场|开仓|提前|履行|遵守|抢跑/.test(text)));
}

export function get_entry_window(text: string, through_ms: number) {
  const execution = (/成交|进场|开仓|入场|执行/.test(text)
    && /偏差|滑点|偏离|事前|原计划|批准时间|成交差额|计划.{0,12}(差|比较|对比|一致)|对比.{0,12}计划/.test(text))
    || (/减仓|解除套保|解套保|保护线/.test(text) && /复盘|对比|偏差|事前|批准时|原计划/.test(text));
  const period_query = is_entry_period_query(text);
  if (!execution && !period_query && !is_entry_timing_review_query(text)) return;
  const time_zone = period_query ? get_entry_period_time_zone(text) : undefined;
  if (period_query && !time_zone) return;
  const period = time_zone ? { time_zone } : {};
  // Parse the whole count so an unsupported explicit duration cannot silently become three months.
  const duration = /(?:最近|过去|近)\s*([\d零〇一二两三四五六七八九十百千万半.点]+)\s*个?\s*(月|周|天|日|年|小时)/.exec(text);
  if (!duration) return { from_ms: get_month_start(through_ms, 3), through_ms, ...period };
  const n = duration_count(duration[1]!);
  if (!Number.isSafeInteger(n) || n <= 0) return;
  const unit = duration[2];
  const hours = unit === "小时" ? 1 : unit === "周" ? 7 * 24 : 24;
  const from_ms = unit === "月" || unit === "年" ? get_month_start(through_ms, n * (unit === "年" ? 12 : 1))
    : Math.max(0, through_ms - n * hours * 3600000);
  if (Number.isFinite(from_ms)) return { from_ms, through_ms, ...period };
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

function list_session_entries(db: DatabaseSync, review: Review, from_ms: number, through_ms: number,
  period_samples?: EntryPeriodSample[]) {
  const { session_ref, timeline } = review;
  const cases: Case[] = [];
  const comparisons: EntryReview["comparisons"] = [];
  const url = `/v1/sessions/${session_ref}/review?as_of_ms=${through_ms}`;
  const used = new Set<Entry>();
  const decisions = timeline.filter(e => e.kind === "decision" && e.action === "approve" && e.outcome === "accepted");
  const readable = db.prepare(`SELECT 1 FROM inbox_events WHERE id=? AND processing_json->>'kind' IS NOT 'withdrawn_text'
    AND json_type(payload_json,'$.target') IS NULL AND semantic_status IN ('processed','resolved','needs_clarification')`);
  const inputs = timeline.filter(e => e.kind === "discussion" && e.role === "user" && e.refs.event_ref && readable.get(e.refs.event_ref));
  const proposals = timeline.filter(e => e.kind === "proposal" && decisions.some(d => d.refs.item_ref === e.refs.item_ref
    && d.refs.view_ref === e.refs.view_ref));
  const increasing = z.object({ system_version_ref: z.uuid(), position_effect: z.literal("increase"), market: z.string(), side: z.string(), account_impact: z.string() });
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
    const decision = fill && decisions.find(d => d.refs.decision_ref === fill.refs.decision_ref
      && d.refs.item_ref === fill.refs.item_ref && d.refs.view_ref === fill.refs.view_ref && d.at_ms <= start);
    const order = decision && proposals.find(p => p.episode_ref === episode_ref && p.refs.item_ref === decision.refs.item_ref
      && p.refs.view_ref === decision.refs.view_ref && p.at_ms <= decision.at_ms);
    const version = timeline.find(e => e.kind === "system_version" && e.refs.version_ref === pinned_version_ref
      && e.known_at_ms <= (decision?.at_ms ?? start) && decisions.some(d => d.refs.item_ref === e.refs.item_ref
        && d.refs.view_ref === e.refs.view_ref && d.refs.decision_ref === e.refs.decision_ref && d.at_ms <= e.at_ms));
    const plan = increasing.safeParse(order?.plan).data;
    const related = claims.filter(({ entry }) => {
      if (entry.kind === "system_version") return entry === version;
      if (!order || !plan || entry.episode_ref !== episode_ref) return false;
      return entry === order || (entry.role === "user" && entry.refs.event_ref === order.refs.event_ref);
    });
    for (const { entry } of related) used.add(entry);
    if (start < from_ms) continue;
    const deadlines = new Set(related.flatMap(c => c.deadline === null ? [] : [c.deadline]));
    const close_at_ms = deadlines.size === 1 ? [...deadlines][0]! : null;
    const row: Case = { session_ref, episode_ref, review_url: `${url}&episode_ref=${episode_ref}`,
      status: "insufficient", reason: "missing_entry_fill", close_at_ms,
      commitments: [...new Set(related.map(c => c.entry))].map(get_evidence), fill: fill ? get_evidence(fill) : null };
    const has_commitment = related.some(c => !c.negative);
    if (has_commitment) cases.push(row);
    if (!fill) {
      // The timeline keeps an authorized fill but drops an unproven episode link.
      // Use its attribution only to explain the exclusion, never as entry evidence.
      if (timeline.some(e => e.kind === "fill" && e.at_ms === start && e.episode_ref !== episode_ref
        && e.refs.attribution_record_ref === attribution_record_ref)) {
        row.reason = "unverified_entry";
        period_samples?.push({ example: row, fill_source: null, eligibility: "unverified_entry" });
      } else if (period_samples && !db.prepare(`SELECT 1 FROM fills WHERE attribution_record_id=?
        AND origin_session_id=? AND executed_at=?`).get(attribution_record_ref, session_ref, start)) {
        // A recorded start missing from the authorized timeline can be revoked. Do not retain its case.
        period_samples.push({ example: row, fill_source: null, eligibility: "missing_entry_fill" });
      }
      continue;
    }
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
    const approved = version && decision && order && plan?.system_version_ref === pinned_version_ref && fill.attribution_source === "submission" && db.prepare(`SELECT 1 FROM context_records r
      JOIN orders o ON o.id=r.content_json->>'$.order_ref' AND o.origin_session_id=r.session_id AND o.episode_id=?
      WHERE r.id=? AND r.source='episode:participation' AND r.session_id=? AND r.scope_json->>'$.episode_ref'=?
        AND r.content_json->>'$.fill_ref'=? AND r.content_json->>'$.order_ref'=? AND r.content_json->>'$.item_ref'=?
        AND r.content_json->>'$.pinned_version_ref'=? AND r.content_json->>'$.position_effect'='increase'
        AND r.content_json->>'$.decision_ref'=? AND r.content_json->>'$.attempt_ref'=o.attempt_id`)
      .get(episode_ref, attribution_record_ref, session_ref, episode_ref, fill.refs.fill_ref!, fill.refs.order_ref!,
        fill.refs.item_ref!, pinned_version_ref, decision.refs.decision_ref!);
    if ((!manual && !approved) || (order && !plan)) {
      row.reason = "unverified_entry";
      row.fill = null;
      period_samples?.push({ example: row, fill_source: null, eligibility: "unverified_entry" });
      continue;
    }
    const simulated = fill.mode === "simulated" || order?.mode === "simulated";
    if (period_samples) {
      const fill_source = typeof fill.source === "string" ? fill.source : null;
      if (simulated) period_samples.push({ example: { ...row, reason: "simulation" }, fill_source, eligibility: "simulated" });
      else if (fill.mode !== "mainnet") period_samples.push({ example: { ...row, reason: "unknown_source" }, fill_source, eligibility: "unknown_source" });
      else period_samples.push({ example: row, fill_source, eligibility: "actual", has_commitment });
    }
    const matches = approved && plan.market === fill.market && plan.side === fill.side;
    const approval = matches ? decision : undefined;
    const cutoff = approval?.at_ms ?? version?.at_ms;
    const prior = timeline.filter(e => {
      if (cutoff === undefined || e.known_at_ms > cutoff) return false;
      if (e === version || e === approval || (matches && e === order)) return true;
      if (e.kind === "decision" && e.refs.decision_ref === version?.refs.decision_ref && e.refs.item_ref === version?.refs.item_ref) return true;
      if (e.kind === "discussion") return matches && inputs.includes(e) && e.refs.event_ref === order.refs.event_ref;
      return e.kind === "basis" && (e.refs.version_ref === pinned_version_ref || (version && e.refs.item_ref === version.refs.item_ref)
        || (matches && e.refs.item_ref === order.refs.item_ref));
    });
    const executions = matches ? timeline.filter(e => e.kind === "fill" && e.episode_ref === episode_ref
      && e.refs.order_ref === fill.refs.order_ref && e.refs.decision_ref === fill.refs.decision_ref
      && e.refs.item_ref === fill.refs.item_ref && e.refs.view_ref === fill.refs.view_ref
      && e.market === plan.market && e.side === plan.side && e.attribution_source === "submission") : [fill];
    const unknown = ["slippage"];
    if (!version) unknown.push("system_version");
    if (!approval) unknown.push("order_decision");
    if (!prior.some(e => e.kind === "discussion")) unknown.push("original_input");
    if (!prior.some(e => e.kind === "basis")) unknown.push("basis");
    if (!matches || !fill.limit_price) unknown.push("limit_price");
    if (!matches || !fill.planned_quantity) unknown.push("planned_quantity");
    const comparison: EntryReview["comparisons"][number] = {
      session_ref, episode_ref, pinned_version_ref, review_url: row.review_url, unknown,
      mode: simulated ? "simulated" : fill.mode === "mainnet" ? "mainnet" : "unknown",
      decision_at_ms: approval?.at_ms ?? null, decision_to_fill_ms: approval ? start - approval.at_ms : null,
      close_at_ms: null, decision_minus_close_ms: null, fill_minus_close_ms: null,
      timeline: prior.map(e => ({ ...get_evidence(e),
        original: e.kind === "discussion" ? e.text : typeof e.original === "string" ? e.original : null,
        relation: typeof e.relation === "string" ? e.relation : null,
        verification: typeof e.verification === "string" ? e.verification : null })),
      executions: executions.map(e => {
        const amount = (value: unknown) => matches && typeof value === "string" ? value : null;
        return { ...get_evidence(e), price: String(e.price), quantity: String(e.quantity),
          limit_price: amount(e.limit_price), adverse_limit_delta: amount(e.adverse_limit_delta),
          planned_quantity: amount(e.planned_quantity), visible_quantity: amount(e.visible_quantity), quantity_delta: amount(e.quantity_delta) };
      }),
    };
    comparisons.push(comparison);
    if (simulated) {
      row.status = "simulated"; row.reason = "simulation";
    } else if (fill.mode !== "mainnet") { row.reason = "unknown_source"; continue; }
    if (related.some(c => c.entry.at_ms >= start || c.entry.known_at_ms > (approval?.at_ms ?? start))) {
      row.reason = "late_plan"; continue;
    }
    const symbols = related.flatMap(c => c.line.match(/\b[A-Z]{2,10}\b/g) ?? []).filter(s => s !== "UTC");
    if (symbols.some(s => s !== fill.market)) { row.reason = "ambiguous_market"; continue; }
    if (deadlines.size > 1 || related.some(c => c.negative) || (plan && (plan.market !== fill.market || plan.side !== fill.side))
      || related.some(c => /做多|开多/.test(c.line) && fill.side !== "buy" || /做空|开空/.test(c.line) && fill.side !== "sell")) {
      row.status = "conflict"; row.reason = "inconsistent_evidence"; continue;
    }
    if (close_at_ms === null) { row.reason = "unknown_close"; continue; }
    comparison.close_at_ms = close_at_ms;
    comparison.fill_minus_close_ms = start - close_at_ms;
    if (approval) comparison.decision_minus_close_ms = approval.at_ms - close_at_ms;
    if (simulated) continue;
    row.status = start < close_at_ms ? "early" : "fulfilled";
    row.reason = `${manual ? "user_selected_start" : "approved_increase"}_${row.status === "early" ? "before_close" : "at_or_after_close"}`;
  }
  // Keep unlinked inputs auditable without guessing which nearby episode they concern.
  for (const { entry, negative, deadline } of claims) {
    if (negative || used.has(entry) || entry.at_ms < from_ms) continue;
    used.add(entry);
    const example: Case = { session_ref, episode_ref: null, review_url: url, status: "insufficient", reason: "unlinked_commitment",
      commitments: [get_evidence(entry)], close_at_ms: deadline, fill: null };
    cases.push(example);
    // A standing system version has no independent trade instance after its entry is no longer readable.
    if (entry.kind !== "system_version") period_samples?.push({ example, fill_source: null, eligibility: "unlinked_commitment" });
  }
  return { cases, comparisons };
}

export function get_entry_review(db: DatabaseSync, { through_ms = Date.now(), from_ms = get_month_start(through_ms, 3), time_zone }:
  z.infer<typeof entry_window>, personal = false): EntryReview {
  const period_samples: EntryPeriodSample[] | undefined = time_zone ? [] : undefined;
  const counts = { early: 0, fulfilled: 0, insufficient: 0, simulated: 0, conflict: 0 };
  const cases: Case[] = [];
  const comparisons: EntryReview["comparisons"] = [];
  const order_reviews: NonNullable<EntryReview["order_reviews"]> = [];
  const sessions = db.prepare(`SELECT s.id ${operator_sessions} AND s.status='active' AND t.status<>'archived'
    AND s.created_at<=:end ORDER BY s.id`).all({ principal: client_principal, end: through_ms });
  for (const row of sessions) {
    const review = get_decision_review_for_entries.run(db, { session_ref: row.id, as_of_ms: through_ms });
    if (!review) continue;
    const entries = list_session_entries(db, review, from_ms, through_ms, period_samples);
    comparisons.push(...entries.comparisons);
    order_reviews.push(...review.order_reviews.filter(row => row.approved_at_ms >= from_ms
      || row.executions.some(fill => fill.at_ms >= from_ms)
      || (row.cancellation && row.cancellation.observed_at_ms >= from_ms)));
    for (const item of entries.cases) {
      counts[item.status]++;
      if (!personal || counts[item.status] <= 2) cases.push(item);
    }
  }
  comparisons.sort((a, b) => b.executions[0]!.at_ms - a.executions[0]!.at_ms);
  order_reviews.sort((a, b) => b.approved_at_ms - a.approved_at_ms);
  const entry_periods = time_zone && period_samples ? build_entry_periods(period_samples, from_ms, through_ms, time_zone, personal) : undefined;
  return { from_ms, through_ms, counts, comparisons, ...(order_reviews.length > 0 && { order_reviews }), evaluated: counts.early + counts.fulfilled, cases,
    ...(entry_periods && { entry_periods }), more: cases.length < Object.values(counts).reduce((a, b) => a + b, 0) };
}

export const review_entries = define_operation("read", entry_window, (db, args) => get_entry_review(db, args));

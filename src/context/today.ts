import { createHash } from "node:crypto";
import { session_navigation_request } from "../contracts/session-dialogue.js";
import { effective_ordinary_reminders } from "../delivery/ordinary-reminders.js";
import { current_follow_up } from "../watch/lifecycle.js";
import { project_desktop_episode, project_desktop_follow_up } from "./desktop-history.js";
import { analysis_operations } from "../research/analysis-store.js";
import { list_personal_studies, study_operations } from "../research/tasks.js";
import { study_source } from "../contracts/study.js";
import { z } from "zod";
import { define_operation } from "../store/db-operation.js";
import { get_episode_history_grants } from "./episode-history.js";
import { execution_notification_query } from "./execution-notifications.js";
import { list_historical_watch_items, list_operator_observations, watch_sample_source, type WatchSampleSource } from "./personal-watch.js";
import { list_session_navigation, session_dialogue_operations, type SessionApproval } from "./session-dialogue.js";

export type TodayItem = {
  incomplete?: boolean; important?: boolean; muted?: boolean; reminder_topic?: string; message_ref?: string;
  kind: string; title: string; detail: string; session_ref: string; task_ref?: string; revision?: number; run_ref?: string;
  view_ref?: string; deadline_at_ms?: number; observed_at_ms?: number; source_time_us?: string; research_todo?: string;
  watch_ref?: string; watch_revision?: number; watch_purpose?: string; stage?: string;
  watch_sample?: { as_of_ms: number; price: string };
  record_ref?: string; touch_ref?: string; close_ref?: string; interruption_ref?: string;
};

type WatchConclusion = { subject: string; conclusion: string };

function format_recap_excerpt(text: string) {
  // Prefer the execution section in the standard format. Preserve the original words in legacy recaps.
  const execution = "\n执行事实\n";
  const start = text.indexOf(execution);
  const body = start < 0 ? text : text.slice(start + execution.length);
  const excerpt = body.slice(0, 240).toWellFormed();
  return start >= 0 || excerpt.length < text.length
    ? `复盘节选 · ${excerpt}${body.length > excerpt.length ? "…（已截断）" : ""}` : `复盘摘要 · ${excerpt}`;
}

export const get_today_with_study_sources = define_operation("read", z.strictObject({ mode: session_navigation_request,
  sources: z.array(study_source).max(6400), watch_sources: z.array(watch_sample_source).max(6400).optional() }),
(db, { mode, sources, watch_sources }) => ({
  ...get_today.run(db, mode),
  historical_watches: watch_sources?.length ? list_historical_watch_items(db, watch_sources) : [],
  readable_studies: sources.filter(({ session_ref, task_ref, revision, run_ref }) => run_ref
    ? !!analysis_operations.read_study_analysis.run(db, { session_ref, task_ref, revision, run_ref })
    : !!study_operations.read_market_study.run(db, { session_ref, task_ref, revision })),
}));

// One private HTTP snapshot. Never load a Telegram binding here, refresh an
// exchange account, or use the resulting list as approval authority.
export const get_today = define_operation("read", session_navigation_request, (db, mode) => {
  const now = Date.now();
  const approvals = new Map<string, SessionApproval[]>();
  const { sessions } = list_session_navigation(db, mode, approvals, now);
  const { account_risk, portfolio } = session_dialogue_operations.get_personal_overview.run(db, {});
  const names = new Map(sessions.map(s => [s.session_ref, s.name]));
  const items: TodayItem[] = [];
  const updates: (string | null)[] = [];
  const watch_conclusions: (WatchConclusion | null)[] = [];
  const add = (item: TodayItem, key?: string, watch_conclusion?: WatchConclusion) => {
    if (!names.has(item.session_ref)) return;
    items.push(item);
    updates.push(key ? createHash("sha256").update(key).digest("hex") : null);
    watch_conclusions.push(watch_conclusion ?? null);
  };
  for (const { session_ref, name } of sessions) {
    for (const { view_ref, deadline_at_ms, expired } of approvals.get(session_ref) ?? []) {
      const stage = expired ? "expired" : deadline_at_ms !== undefined && deadline_at_ms - now <= 30 * 60000 ? "due" : "pending";
      const label = { expired: "确认已到期", due: "确认即将到期", pending: "待确认" }[stage];
      const deadline = deadline_at_ms === undefined ? "" : ` · 截止 ${new Date(deadline_at_ms).toISOString()}`;
      add({ kind: "approval", session_ref, view_ref, stage, title: `${name} · ${label}`,
        ...(deadline_at_ms !== undefined && { deadline_at_ms }),
        detail: `提案展示 ${view_ref.slice(0, 8)}${deadline} · ${expired ? "回原会话核对并重新展示" : "回原会话核对适用范围"}` },
      `proposal:${session_ref}:${view_ref}:${stage}:${deadline_at_ms ?? "open"}`);
    }
  }
  // Use the same immutable, currently authorized HTTP receipts as Desktop history.
  const follow_ups = db.prepare(`SELECT c.session_id, e.payload_json, m.id message_ref, m.created_at,
      ${effective_ordinary_reminders} enabled, r.content_json->>'$.correction.kind' correction_kind
    FROM inbox_events e JOIN conversation_scopes c ON c.id=e.scope_id AND c.kind='session'
    JOIN outbox_messages m ON m.scope_id=e.scope_id AND m.dedupe_key='follow:'||e.id
    LEFT JOIN context_records r ON r.id=e.payload_json->>'record_ref' AND r.revision=e.payload_json->>'revision'
      AND r.kind='correction' AND r.session_id=c.session_id
    WHERE e.source='core:follow' AND e.kind='watch' AND (${current_follow_up})
      AND m.created_at BETWEEN ? AND ? AND m.status='sent' AND m.target_snapshot_json='{"channel":"http"}'
    ORDER BY m.created_at DESC,m.rowid DESC`).iterate(now, now - 7 * 86400000, now);
  for (const row of follow_ups) {
    const session_ref = String(row.session_id);
    if (!names.has(session_ref)) continue;
    const event = project_desktop_follow_up(db, session_ref, row, String(row.payload_json));
    if (!event) continue;
    const kind = event.kind;
    const change = row.correction_kind === "replace" ? "证据已更正" : row.correction_kind === "counterevidence" ? "新增独立反证" : "请复核相关观察";
    const label = kind === "evidence" ? `证据变化 · ${change}`
      : kind === "discussion_timer" ? "复议到期 · 仍需原会话确认" : "观察提醒";
    const message_ref = String(row.message_ref);
    add({ kind, session_ref, message_ref, title: `${names.get(session_ref)} · ${label}`,
      muted: kind === "observation" && row.enabled !== 1,
      detail: `${new Date(Number(row.created_at)).toISOString()} · 回到原会话核对依据` }, `follow:${message_ref}`);
  }
  const query = execution_notification_query;
  const receipts = db.prepare(`SELECT ${query.columns} ${query.scope}
    AND s.status='active' AND EXISTS (SELECT 1 FROM trading_systems t WHERE t.id=s.system_id AND t.status<>'archived')
    AND m.delivery_result_json->>'kind'='api_available' AND m.created_at BETWEEN ?3 AND ?4
    ORDER BY m.created_at DESC, m.rowid DESC LIMIT 101`);
  for (const { session_ref, name, activity } of sessions) {
    if (activity.dialogue_only) continue;
    for (const row of receipts.all(session_ref, get_episode_history_grants(db, session_ref), now - 7 * 86400000, now)) {
      const receipt = query.parse(row);
      add({ kind: "execution", session_ref, message_ref: receipt.message_ref, title: `${name} · 执行回执`,
        detail: `${new Date(receipt.created_at_ms).toISOString()} · ${receipt.text}` }, `execution:${receipt.message_ref}`);
    }
  }
  const authority = db.prepare(`SELECT b.id, a.read_authorization_json->>'revision' revision
    FROM account_bindings b JOIN accounts a ON a.id=b.account_id
    WHERE b.session_id=? AND b.status='active' AND b.closed_at IS NULL`);
  for (const risk of account_risk) {
    const { session_ref } = risk;
    const grant = authority.get(session_ref);
    if (!grant) continue;
    const positions = risk.status === "current" ? risk.positions.value : [];
    const distances = new Map(portfolio?.groups.flatMap(group => group.distances)
      .filter(row => row.session_ref === session_ref).map(row => [row.market, row.percent]));
    const exposure = positions.slice(0, 5).map(({ market, side }) => {
      const distance = distances.get(market);
      return `${market} ${side === "long" ? "多" : "空"}（${distance === undefined ? "强平距离未知" : `强平距离 ${distance}%`}）`;
    });
    const partial = risk.status === "current" && risk.positions.kind === "partial";
    const detail = risk.status === "stale" ? "观察已过期 · 持仓未确认"
      : risk.status === "unknown" ? "尚无有效持仓观察"
      : positions.length === 0 ? "该快照观察到空仓"
      : `${partial ? "仅部分可见 · " : ""}${positions.length} 条持仓 · ${exposure.join("、")}${positions.length > exposure.length ? "…" : ""}`;
    const observation = risk.status === "unknown" ? {} : { observed_at_ms: risk.observed_at_ms, source_time_us: risk.source_time_us };
    const timestamps = risk.status === "unknown" ? "" :
      ` · ${risk.exchange}/${risk.network} · 交易所 ${new Date(Number(BigInt(risk.source_time_us) / 1000n)).toISOString().slice(0, -1)}${risk.source_time_us.slice(-3)}Z · Core 观察 ${new Date(risk.observed_at_ms).toISOString()}`;
    add({ kind: "account", session_ref, stage: risk.status, title: `${names.get(session_ref)} · 持仓风险`,
      detail: detail + timestamps, ...observation, important: positions.length > 0,
      incomplete: risk.status !== "current" || partial },
    JSON.stringify(["account", grant.id, grant.revision, risk.status, partial, positions.map(p => `${p.market}:${p.side}`).sort()]));
  }
  const watch_samples = new Map<string, WatchSampleSource>();
  const watch = list_operator_observations(db, undefined, watch_samples);
  const source = db.prepare(`SELECT w.session_id, w.pinned_version_id, w.intent_json, w.intent_json->>'purpose' purpose,
    ${effective_ordinary_reminders} enabled, w.registration_json->>'paused' paused, w.registration_json->>'resumed_at_ms' resumed_at_ms
    FROM watches w JOIN conversation_scopes c ON c.session_id=w.session_id AND c.kind='session' WHERE w.id=?`);
  for (const row of watch.observations) {
    if (row.stage === "expired") continue;
    const origin = source.get(row.watch_ref);
    if (!origin || typeof origin.session_id !== "string") continue;
    const { session_id: session_ref } = origin;
    const check = row.last_check;
    const hit = check && check.kind !== "unknown" && check.disposition === "triggered"
      && (row.trigger.kind !== "chart_retest" || row.stage === "retested");
    const stage = row.stage && { waiting: "等待触碰", touched: "已触碰，待收盘", confirmed: "收盘已确认，待回踩",
      interrupted: "采样中断，条件未知", paused: "已暂停", expired: "已到期", unsampled: "暂无采样",
      invalidated: "条件已失效", retested: "已回踩触发" }[row.stage];
    const state = row.status === "pending" ? "待生效" : stage ?? (row.status === "interrupted" ? "已中断"
      : row.capability !== "available" ? "监测能力未确认" : "观察中");
    const line = row.trigger.kind === "chart_retest" ? `${row.trigger.direction === "up" ? "↑" : "↓"}${row.trigger.price ?? "趋势线"} · ${row.trigger.interval}` : "";
    const evidence = !check ? line || "暂无采样" : check.kind === "unknown" ? "采样缺失"
      : `${hit ? "最近采样已触发" : check.kind === "close" ? "收盘价" : "最近采样"} · ${check.price}`;
    const gap = row.stage === "interrupted" || row.stage === "invalidated" || (row.status === "interrupted" && origin?.paused !== 1);
    const next = gap ? "研究待办：复核原条件与中断或失效证据"
      : hit ? "研究待办：回看触发样本与原条件"
      : row.stage === "confirmed" || row.stage === "touched" ? "研究待办：回看已记录证据和待验证条件" : undefined;
    add({ kind: "watch", session_ref, watch_ref: row.watch_ref, watch_revision: row.revision, muted: origin.enabled !== 1,
      ...(typeof origin.purpose === "string" && { watch_purpose: origin.purpose }),
      ...(hit && { watch_sample: { as_of_ms: check.as_of_ms, price: check.price } }),
      reminder_topic: `${row.trigger.kind}:${row.trigger.instrument}`,
      ...(gap && { incomplete: true }), ...(row.stage && { stage: row.stage }), ...(next && { research_todo: next }),
      ...(row.record_ref && { record_ref: row.record_ref }), ...(row.touch_ref && { touch_ref: row.touch_ref }),
      ...(row.close_ref && { close_ref: row.close_ref }), ...(row.interruption_ref && { interruption_ref: row.interruption_ref }),
      title: `${row.trigger.instrument}${line && check ? ` ${line}` : ""} · ${state}`,
      detail: [next, row.session, evidence, check && new Date(check.as_of_ms).toISOString(),
        check?.skipped_slots && `缺 ${check.skipped_slots} 次`].filter(Boolean).join(" · ") },
    gap ? `gap:${row.watch_ref}:${row.revision}:${row.interruption_ref ?? row.record_ref ?? row.status}`
      : hit ? `watch:${row.watch_ref}:${row.revision}:${check.as_of_ms}`
      : next && (row.close_ref || row.touch_ref) ? `watch-review:${row.watch_ref}:${row.revision}:${row.stage}:${row.close_ref ?? row.touch_ref}` : undefined,
    // Watch revision advances on a trigger. The registration and basis define
    // the same observation while individual receipt fingerprints keep their revisions.
    { subject: createHash("sha256").update(JSON.stringify([row.watch_ref, origin.pinned_version_id, origin.intent_json,
        origin.resumed_at_ms])).digest("hex"),
      conclusion: createHash("sha256").update(JSON.stringify([row.stage ?? row.status, gap, !!hit])).digest("hex") });
  }
  const research = list_personal_studies(db);
  const status = { completed: "研究完成", failed: "研究失败", running: "研究中", queued: "排队中", cancelled: "已取消" };
  for (const s of research.studies) {
    const { session_ref, task_ref, revision } = s;
    const next = s.status === "failed" ? "研究待办：查看失败原因并决定是否重试"
      : s.status === "completed" ? "研究待办：核对结果与样本覆盖" : undefined;
    add({ kind: "study", session_ref, task_ref, revision, stage: s.status, incomplete: s.status === "failed",
      ...(next && { research_todo: next }),
      title: `${s.instruments.join(" / ")} · ${s.interval} · ${status[s.status]}`,
      detail: [next, names.get(session_ref), `第 ${revision} 版`,
        s.total_pages > 0 && `${s.completed_pages}/${s.total_pages} 步`,
        `图表截至 ${new Date(s.as_of_ms).toISOString()}`].filter(Boolean).join(" · ") },
    s.status === "completed" || s.status === "failed" ? `study:${task_ref}:${revision}:${s.status}` : undefined);
    if (s.status !== "completed") continue;
    const job = analysis_operations.read_study_analysis.run(db, { task_ref, revision, session_ref })?.analysis;
    if (!job) continue;
    const phase = { queued: "排队中", generating: "生成代码中", running: "计算中", completed: "已完成", cancelled: "已取消", failed: "失败" };
    add({ kind: "study", session_ref, task_ref, revision, run_ref: job.run_ref, reminder_topic: "analysis", incomplete: job.status === "failed", title: `自定义分析 · ${phase[job.status]}`,
      detail: job.question.slice(0, 160).toWellFormed() },
    job.status === "completed" || job.status === "failed" ? `analysis:${job.run_ref}:${job.status}` : undefined);
  }
  const ended = db.prepare(`SELECT e.id episode_ref,e.session_id,e.pinned_version_id pinned_version_ref,e.status,
      e.started_at started_at_ms,e.finished_at finished_at_ms,a.id attribution_record_ref,c.id closure_record_ref,
      j.status recap_status,s.route_json->>'channel' channel,m.target_snapshot_json->>'channel' recap_channel,
      m.id IS NOT NULL has_delivery
    FROM trading_episodes e JOIN trading_sessions s ON e.session_id=s.id JOIN trading_systems t ON t.id=s.system_id
    JOIN conversation_scopes scope ON scope.session_id=e.session_id AND scope.kind='session'
    LEFT JOIN jobs j ON j.scope_id=scope.id AND j.kind='recap' AND j.dedupe_key='recap:'||e.id
    LEFT JOIN outbox_messages m ON m.scope_id=scope.id AND m.dedupe_key=j.dedupe_key
    LEFT JOIN context_records a ON a.id=e.attribution_record_id AND a.session_id=e.session_id AND a.account_id IS NULL
    LEFT JOIN context_records c ON c.id=e.closure_record_id AND c.session_id=e.session_id AND c.account_id IS NULL
    WHERE e.status='ended' AND e.finished_at BETWEEN ? AND ? AND s.status='active' AND t.status<>'archived'
    AND e.session_id IN (SELECT value FROM json_each(?)) ORDER BY e.finished_at DESC,e.id LIMIT 21`)
    .all(now - 7 * 86400000, now, JSON.stringify([...names.keys()]));
  const resolved_review_events: string[] = [];
  for (const row of ended.slice(0, 20)) {
    const { session_id, episode_ref, recap_status, channel, recap_channel } = row;
    const session_ref = String(session_id);
    const name = names.get(session_ref);
    const item = { kind: "review", session_ref, title: `${name} · 轮次已结束` };
    const time = new Date(Number(row.finished_at_ms)).toISOString();
    if (channel !== "http" || (row.has_delivery === 1 && recap_channel !== "http")) {
      add({ ...item, detail: `${time} · 回看原计划与实际执行` }, `review:${episode_ref}`);
      continue;
    }
    const origin = `${time} · 轮次 ${episode_ref}`;
    if (recap_status === null || recap_status === "queued" || recap_status === "running") {
      add({ ...item, detail: `${origin} · ${recap_status === null ? "暂无自动复盘" : "自动复盘尚未完成"}` });
      continue;
    }
    const recap = project_desktop_episode(db, session_ref, get_episode_history_grants(db, session_ref), row)?.recap;
    const unverified_event = `review:${episode_ref}:unverified`;
    if (recap?.state === "recap_available") {
      resolved_review_events.push(createHash("sha256").update(unverified_event).digest("hex"));
      // An older Today check may already have seen this episode's closure event.
      add({ ...item, record_ref: recap.record_ref,
        detail: `${time} · 复盘已就绪。${format_recap_excerpt(recap.text)}\n原会话轮次 ${episode_ref}` }, `review:${episode_ref}:ready`);
    } else if (recap?.state === "recap_unavailable") {
      const reason = recap_status === "succeeded" ? "复盘依据当前不可核验，可能涉及依据更正或读取权限变化"
        : "自动复盘未生成可核验结果";
      add({ ...item, important: true, incomplete: true, title: `${name} · 复盘待核实`,
        detail: `${origin} · ${reason}，请回原会话核对。` }, unverified_event);
    }
  }
  return { items: items.slice(0, 100), more: items.length > 100 || ended.length > 20 || watch.more || research.more.length > 0,
    resolved_review_events, updates: updates.slice(0, 100), watch_conclusions: watch_conclusions.slice(0, 100), watch_samples: Object.fromEntries(watch_samples) };
});

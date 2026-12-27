import { createHash } from "node:crypto";
import { session_navigation_request } from "../contracts/session-dialogue.js";
import { effective_ordinary_reminders } from "../delivery/ordinary-reminders.js";
import { current_follow_up } from "../watch/lifecycle.js";
import { project_desktop_follow_up } from "./desktop-history.js";
import { analysis_operations } from "../research/analysis-store.js";
import { list_personal_studies } from "../research/tasks.js";
import { define_operation } from "../store/db-operation.js";
import { get_episode_history_grants } from "./episode-history.js";
import { execution_notification_query } from "./execution-notifications.js";
import { list_operator_observations } from "./personal-watch.js";
import { list_session_navigation, session_dialogue_operations } from "./session-dialogue.js";

export type TodayItem = {
  incomplete?: boolean; muted?: boolean; reminder_topic?: string; message_ref?: string;
  kind: string; title: string; detail: string; session_ref: string; task_ref?: string; revision?: number;
  watch_ref?: string; stage?: string; record_ref?: string; touch_ref?: string; close_ref?: string; interruption_ref?: string;
};

// One private HTTP snapshot. Never load a Telegram binding here, refresh an
// exchange account, or use the resulting list as approval authority.
export const get_today = define_operation("read", session_navigation_request, (db, mode) => {
  const approvals = new Map<string, string[]>();
  const { sessions } = list_session_navigation(db, mode, approvals);
  const { account_risk } = session_dialogue_operations.get_personal_overview.run(db, {});
  const names = new Map(sessions.map(s => [s.session_ref, s.name]));
  const items: TodayItem[] = [];
  const updates: (string | null)[] = [];
  const add = (item: TodayItem, key?: string) => {
    if (!names.has(item.session_ref)) return;
    items.push(item);
    updates.push(key ? createHash("sha256").update(key).digest("hex") : null);
  };
  for (const { session_ref, name } of sessions) {
    for (const ref of approvals.get(session_ref) ?? []) add({ kind: "approval", session_ref, title: `${name} · 待确认`,
      detail: `提案展示 ${ref.slice(0, 8)} · 回到原会话核对最新提案和适用范围` }, `proposal:${session_ref}:${ref}`);
  }
  // Use the same immutable, currently authorized HTTP receipts as Desktop history.
  const now = Date.now();
  const follow_ups = db.prepare(`SELECT c.session_id, e.payload_json, m.id message_ref, m.created_at,
      ${effective_ordinary_reminders} enabled
    FROM inbox_events e JOIN conversation_scopes c ON c.id=e.scope_id AND c.kind='session'
    JOIN outbox_messages m ON m.scope_id=e.scope_id AND m.dedupe_key='follow:'||e.id
    WHERE e.source='core:follow' AND e.kind='watch' AND (${current_follow_up})
      AND m.created_at BETWEEN ? AND ? AND m.status='sent' AND m.target_snapshot_json='{"channel":"http"}'
    ORDER BY m.created_at DESC,m.rowid DESC`).iterate(now, now - 7 * 86400000, now);
  for (const row of follow_ups) {
    const session_ref = String(row.session_id);
    if (!names.has(session_ref)) continue;
    const event = project_desktop_follow_up(db, session_ref, row, String(row.payload_json));
    if (!event) continue;
    const kind = event.kind;
    const label = kind === "evidence" ? "证据变化 · 请复核相关观察"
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
    const current = risk.status === "current";
    const detail = current ? `已有记录 · ${risk.positions.kind === "partial" ? "部分可见 · " : ""}${risk.positions.value.length} 条持仓 · ${new Date(risk.observed_at_ms).toISOString()}`
      : risk.status === "stale" ? "观察已过期 · 持仓未确认" : "尚无有效持仓观察";
    add({ kind: "account", session_ref, title: `${names.get(session_ref)} · 账户`, detail,
      incomplete: !current || risk.positions.kind === "partial" },
    `account:${grant.id}:${grant.revision}:${current ? risk.positions.kind : risk.status}`);
  }
  const watch = list_operator_observations(db);
  const source = db.prepare(`SELECT w.session_id, ${effective_ordinary_reminders} enabled, w.registration_json->>'paused' paused
    FROM watches w JOIN conversation_scopes c ON c.session_id=w.session_id AND c.kind='session' WHERE w.id=?`);
  for (const row of watch.observations) {
    if (row.stage === "expired") continue;
    const origin = source.get(row.watch_ref);
    const session_ref = origin?.session_id;
    if (typeof session_ref !== "string") continue;
    const check = row.last_check;
    const hit = check && check.kind !== "unknown" && check.disposition === "triggered"
      && (row.trigger.kind !== "chart_retest" || row.stage === "retested");
    const stage = row.stage && { waiting: "等待触碰", touched: "已触碰，待收盘", confirmed: "收盘已确认，待回踩",
      interrupted: "采样中断，条件未知", paused: "已暂停", expired: "已到期", unsampled: "暂无采样",
      invalidated: "条件已失效", retested: "已回踩触发" }[row.stage];
    const state = row.status === "pending" ? "待生效" : stage ?? (row.status === "interrupted" ? "已中断"
      : row.capability !== "available" ? "监测能力未确认" : "观察中");
    const line = row.trigger.kind === "chart_retest" ? `${row.trigger.direction === "up" ? "↑" : "↓"}${row.trigger.price} · ${row.trigger.interval}` : "";
    const evidence = !check ? line || "暂无采样" : check.kind === "unknown" ? "采样缺失"
      : `${hit ? "最近采样已触发" : check.kind === "close" ? "收盘价" : "最近采样"} · ${check.price}`;
    const gap = row.stage === "interrupted" || row.stage === "invalidated" || (row.status === "interrupted" && origin?.paused !== 1);
    add({ kind: "watch", session_ref, watch_ref: row.watch_ref, muted: origin?.enabled !== 1,
      reminder_topic: `${row.trigger.kind}:${row.trigger.instrument}`,
      ...(gap && { incomplete: true }), ...(row.stage && { stage: row.stage }),
      ...(row.record_ref && { record_ref: row.record_ref }), ...(row.touch_ref && { touch_ref: row.touch_ref }),
      ...(row.close_ref && { close_ref: row.close_ref }), ...(row.interruption_ref && { interruption_ref: row.interruption_ref }),
      title: `${row.trigger.instrument}${line && check ? ` ${line}` : ""} · ${state}`,
      detail: `${row.session} · ${evidence}${check ? ` · ${new Date(check.as_of_ms).toISOString()}` : ""}${check?.skipped_slots ? ` · 缺 ${check.skipped_slots} 次` : ""}` },
    gap ? `gap:${row.watch_ref}:${row.revision}:${row.interruption_ref ?? row.record_ref ?? row.status}`
      : hit ? `watch:${row.watch_ref}:${row.revision}:${check.as_of_ms}` : undefined);
  }
  const research = list_personal_studies(db);
  const status = { completed: "研究完成", failed: "研究失败", running: "研究中", queued: "排队中", cancelled: "已取消" };
  for (const s of research.studies) {
    const { session_ref, task_ref, revision } = s;
    add({ kind: "study", session_ref, task_ref, revision, incomplete: s.status === "failed", title: `${s.instruments.join(" / ")} · ${s.interval} · ${status[s.status]}`,
      detail: `${names.get(session_ref)} · 第 ${revision} 版 · ${s.completed_pages}/${s.total_pages} 页` },
    s.status === "completed" || s.status === "failed" ? `study:${task_ref}:${revision}:${s.status}` : undefined);
    if (s.status !== "completed") continue;
    const job = analysis_operations.read_study_analysis.run(db, { task_ref, revision, session_ref })?.analysis;
    if (!job) continue;
    const phase = { queued: "排队中", generating: "生成代码中", running: "计算中", completed: "已完成", cancelled: "已取消", failed: "失败" };
    add({ kind: "study", session_ref, task_ref, revision, reminder_topic: "analysis", incomplete: job.status === "failed", title: `自定义分析 · ${phase[job.status]}`,
      detail: job.question.slice(0, 160).toWellFormed() },
    job.status === "completed" || job.status === "failed" ? `analysis:${job.run_ref}:${job.status}` : undefined);
  }
  const ended = db.prepare(`SELECT e.id, e.session_id, e.finished_at FROM trading_episodes e
    JOIN trading_sessions s ON e.session_id=s.id JOIN trading_systems t ON t.id=s.system_id
    WHERE e.status='ended' AND e.finished_at BETWEEN ? AND ? AND s.status='active' AND t.status<>'archived'
    AND e.session_id IN (SELECT value FROM json_each(?)) ORDER BY e.finished_at DESC,e.id LIMIT 21`)
    .all(now - 7 * 86400000, now, JSON.stringify([...names.keys()]));
  for (const row of ended.slice(0, 20)) {
    const session_ref = String(row.session_id);
    add({ kind: "review", session_ref, title: `${names.get(session_ref)} · 轮次已结束`,
      detail: `${new Date(Number(row.finished_at)).toISOString()} · 回看原计划与实际执行` }, `review:${row.id}`);
  }
  return { items: items.slice(0, 100), more: items.length > 100 || ended.length > 20 || watch.more || research.more.length > 0,
    updates: updates.slice(0, 100) };
});

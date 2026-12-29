import { createHash } from "node:crypto";
import type { TodayItem } from "../context/today.js";
import { get_watch_sample_key, watch_sample_source, type WatchSampleSource } from "../context/personal-watch.js";
import { study_source, type StudySource } from "../contracts/study.js";
import { z } from "zod";

const time = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/);
const seq = z.int().nonnegative();
const feedback = z.enum(["useful", "irrelevant"]);
const source_key = z.hash("sha256");
const keys = z.array(source_key).max(100);
const study_selector = z.strictObject({ key: source_key, source: study_source });
const watch_selector = z.strictObject({ key: source_key, source: watch_sample_source });
export const settings = z.strictObject({ enabled: z.boolean(), morning: time, evening: time,
  updates: z.boolean().optional(), proactive: z.boolean().optional(), system: z.boolean().optional(), quiet_important: z.boolean().optional(),
  weekly_day: z.int().min(1).max(7), quiet_start: time, quiet_end: time, utc_offset: z.int().min(-720).max(840) });
export const briefing_change = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("feedback"), id: seq, feedback }),
  z.strictObject({ action: z.literal("undo_feedback"), id: seq, feedback_revision: z.int().positive() }),
  z.strictObject({ action: z.literal("read"), through: seq }),
  z.strictObject({ action: z.literal("configure"), revision: seq, settings }),
]);
const scheduled_kinds = ["morning", "evening", "weekly"] as const;
const kind = z.enum([...scheduled_kinds, "update", "catchup"]);
const titles = { morning: "早间简报", evening: "晚间回顾", weekly: "周复盘", update: "进展记录", catchup: "恢复检查 · 合并补报" };
const schedule_counts = z.strictObject({ morning: seq, evening: seq, weekly: seq });
const reduction = z.union([seq, z.strictObject({ until: seq, level: z.int().min(1).max(3), notice_id: seq.optional() })]);
export const briefing_state = z.strictObject({ revision: seq, settings, checked_at_ms: seq.nullable(), through: seq,
  latest: seq, known: z.array(z.string().regex(/^[a-f0-9]{64}$/)).max(512), deferred: z.array(kind).max(5),
  pending: keys.optional(), backlog: schedule_counts.optional(),
  watch_conclusions: z.record(source_key, z.strictObject({ conclusion: source_key, event: source_key.nullable() })).optional(),
  reduced: z.record(source_key, reduction).optional(),
  notices: z.array(z.strictObject({ id: seq, kind, created_at_ms: seq, sources: keys.optional(),
    studies: z.array(study_selector).max(100).optional(), watches: z.array(watch_selector).max(100).optional(),
    important: z.boolean().optional(), partial: z.boolean().optional(),
    missed: schedule_counts.optional(), feedback: feedback.optional(), feedback_revision: z.int().positive().optional() })).max(64) });
type State = z.infer<typeof briefing_state>;
export function create_briefing_state(): State {
  return { revision: 0, settings: { enabled: false, morning: "08:30", evening: "20:30", weekly_day: 7,
    quiet_start: "23:00", quiet_end: "07:00", utc_offset: 480 }, checked_at_ms: null, through: 0,
  latest: 0, known: [], deferred: [], notices: [] };
}

const minute = 60000;
const day = 1440 * minute;
const week = 7 * day;
const reduction_days = [1, 2, 7] as const;
const minutes = (text: string) => Number(text.slice(0, 2)) * 60 + Number(text.slice(3));

function count_due_briefings(config: State["settings"], last: number, now: number) {
  const offset = config.utc_offset * minute;
  const count = (first: number, period: number) => Math.floor((now - first) / period) - Math.floor((last - first) / period);
  const morning = minutes(config.morning) * minute - offset;
  const evening = minutes(config.evening) * minute - offset;
  // January 5, 1970 was a Monday. Count each occurrence in (last, now].
  const weekly = Date.UTC(1970, 0, 4 + config.weekly_day) + evening;
  return { morning: count(morning, day), evening: count(evening, day), weekly: count(weekly, week) };
}

// Keep schedule metadata, deduplication keys and immutable source references.
// Source text is reconstructed under current permissions on a private GET.
type View = { items: TodayItem[]; more: boolean; resolved_review_events?: string[]; watch_samples?: Record<string, WatchSampleSource>;
  watch_conclusions?: ({ subject: string; conclusion: string } | null)[] };
type Notice = State["notices"][number];

function are_progress_reminders_enabled(config: State["settings"]) {
  // Legacy settings use the schedule as the opt-in. Their ordinary update
  // toggle still leaves important changes eligible for the quiet-hours policy.
  return config.proactive ?? config.enabled;
}

export function is_briefing_active(config: State["settings"]) {
  return config.enabled || are_progress_reminders_enabled(config);
}
function get_source_key(item: TodayItem, event: string | null | undefined) {
  // Keep the pre-upgrade fingerprint. The follow event still identifies the exact authorized message.
  const title = item.kind === "evidence" && event && item.message_ref
    ? item.title.replace(/ · 证据变化 · (?:证据已更正|新增独立反证)$/u, " · 证据变化 · 请复核相关观察") : item.title;
  const source = [event, item.kind, item.session_ref, item.task_ref, item.revision, title, item.detail];
  // Watch events already bind the registration and its evidence. Without an
  // event, identical snapshot text can belong to a different registration.
  if (event == null && item.kind === "watch" && item.watch_ref) source.push(item.watch_ref, item.watch_revision);
  return createHash("sha256").update(JSON.stringify(source)).digest("hex");
}

function is_current_briefing_source(view: View, item: TodayItem, source: WatchSampleSource | undefined) {
  if (!source) return true;
  const current = item.watch_ref && view.watch_samples?.[item.watch_ref];
  return !!current && get_watch_sample_key(current) === get_watch_sample_key(source);
}

function is_important(item: TodayItem) {
  return ["approval", "execution", "evidence", "discussion_timer"].includes(item.kind) || item.important === true || item.incomplete === true
    || item.stage === "interrupted" || item.stage === "invalidated";
}

function get_frequency_key(item: TodayItem) {
  return createHash("sha256").update(JSON.stringify([item.session_ref, item.kind, item.reminder_topic])).digest("hex");
}

function get_reduction_end(value: z.infer<typeof reduction> | undefined) {
  return typeof value === "number" ? value : value?.until ?? 0;
}

export function record_briefing_feedback(state: State, id: number, value: z.infer<typeof feedback>, now: number,
  view: View, events: (string | null)[]) {
  const notice = state.notices.find(n => n.id === id);
  if (!notice) return false;
  if (notice.kind === "update") {
    // Bind feedback to the original lead. Never silently transfer it to a surviving sibling.
    const lead = notice.sources?.[0];
    const source = notice.watches?.find(({ key }) => key === lead)?.source;
    const item = view.items.find((row, i) => get_source_key(row, events[i]) === lead && is_current_briefing_source(view, row, source));
    if (!item) return false;
    if (notice.feedback !== value && !notice.important && !is_important(item)) {
      const key = get_frequency_key(item);
      state.reduced ??= {};
      if (value === "useful") delete state.reduced[key];
      else {
        const prior = state.reduced[key];
        const previous_level = prior !== undefined && get_reduction_end(prior) + week > now
          ? (typeof prior === "number" ? 1 : prior.level) : 0;
        const level = Math.min(previous_level + 1, reduction_days.length);
        state.reduced[key] = { until: now + reduction_days[level - 1]! * day, level, notice_id: id };
      }
    }
  }
  if (notice.feedback !== value) {
    notice.feedback = value;
    notice.feedback_revision = (notice.feedback_revision ?? 0) + 1;
  }
  return true;
}

export function undo_briefing_feedback(state: State, id: number, revision: number) {
  const notice = state.notices.find(n => n.id === id);
  if (!notice?.feedback || notice.feedback_revision !== revision) return false;
  // This reverses the user's own reduction even when the original evidence
  // is gone. A later reduction in the same scope has a different notice ID.
  for (const [key, value] of Object.entries(state.reduced ?? {})) {
    if (typeof value !== "number" && value.notice_id === id) delete state.reduced![key];
  }
  delete notice.feedback;
  notice.feedback_revision++;
  return true;
}

export function record_briefing_check(state: State, now: number, events: (string | null)[], view?: View, start_schedule = false) {
  const updates = events.filter(key => key !== null);
  const config = state.settings;
  if (!is_briefing_active(config) || (state.checked_at_ms !== null && now < state.checked_at_ms)) return;
  const last = state.checked_at_ms ?? now;
  const offset = config.utc_offset * minute;
  const local = now + offset;
  const start = Math.floor(local / day) * day;
  const clock = Math.floor((local - start) / minute);
  const from = minutes(config.quiet_start), to = minutes(config.quiet_end);
  const quiet = from < to ? clock >= from && clock < to : from > to && (clock >= from || clock < to);
  const due = new Set(config.enabled && !start_schedule ? state.deferred : []);
  const backlog = count_due_briefings(config, config.enabled && !start_schedule ? last : now, now);
  if (config.enabled && !start_schedule) {
    // Evening and weekly can share one time. A single check that crossed
    // distinct times needs recovery even when the gap is shorter than a day.
    const missed_multiple_slots = config.morning !== config.evening && backlog.morning > 0 && backlog.evening > 0;
    // Older state records at most one of each deferred slot.
    for (const slot of scheduled_kinds) backlog[slot] += state.backlog?.[slot] ?? Number(due.has(slot));
    if (missed_multiple_slots || now - last >= day || due.has("catchup") || scheduled_kinds.some(slot => backlog[slot] > 1)) {
      due.clear();
      due.add("catchup");
    } else {
      for (const slot of scheduled_kinds) if (backlog[slot]) due.add(slot);
    }
  }
  const has_backlog = scheduled_kinds.some(slot => backlog[slot] > 0);
  const pending = new Set(are_progress_reminders_enabled(config) && (config.updates !== false || view) ?
    updates.filter(key => state.pending?.includes(key) || (state.checked_at_ms !== null && !state.known.includes(key))) : []);
  for (const [key, value] of Object.entries(state.reduced ?? {})) {
    if (get_reduction_end(value) + week <= now) delete state.reduced![key];
  }
  const rows = view?.items.map((item, i) => ({ item, event: events[i], key: get_source_key(item, events[i]) }));
  const study_sources = rows?.flatMap(({ item, key, event }) => {
    const { session_ref, task_ref, revision, run_ref } = item;
    return event && item.kind === "study" && task_ref && revision
      ? [{ key, source: { session_ref, task_ref, revision, ...(run_ref && { run_ref }) } }] : [];
  }) ?? [];
  const watch_sources = rows?.flatMap(({ item, key }) => {
    const source = item.watch_ref && view?.watch_samples?.[item.watch_ref];
    return source && item.watch_sample?.as_of_ms === source.as_of_ms ? [{ key, source }] : [];
  }) ?? [];
  const add_notice = (kind: Notice["kind"], sources?: string[], important?: boolean) => {
    const studies = study_sources.filter(({ key }) => sources?.includes(key));
    const watches = sources && sources.length > 1 ? watch_sources.filter(({ key }) => sources.includes(key)) : [];
    state.notices.push({ id: ++state.latest, kind, created_at_ms: now, sources,
      ...(studies.length && { studies }), ...(watches.length && { watches }), ...(important ? { important } : { partial: view?.more }),
      ...(kind === "catchup" && has_backlog && { missed: backlog }) });
  };
  const important = new Map<string, string>();
  const ordinary = new Map<string, string>();
  const conclusions: NonNullable<State["watch_conclusions"]> = {};
  for (const [index, { item, event, key }] of (rows ?? []).entries()) {
    const watch = config.proactive === true ? view?.watch_conclusions?.[index] : undefined;
    if (watch) {
      const previous = state.watch_conclusions?.[watch.subject];
      conclusions[watch.subject] = { conclusion: watch.conclusion, event: event ?? null };
      if (event && !is_important(item) && state.watch_conclusions === undefined && !state.pending?.includes(event)) pending.delete(event);
      if (event && !is_important(item) && previous?.conclusion === watch.conclusion) {
        // A newer sample can refresh a deferred conclusion while quiet, but
        // cannot publish the same conclusion a second time.
        if (previous.event && state.pending?.includes(previous.event)) pending.add(event);
        else pending.delete(event);
      }
    }
    if (!event) continue;
    if (config.proactive === true && state.checked_at_ms === null && item.kind === "approval" && item.stage !== "expired"
      && !state.notices.some(notice => notice.important && notice.sources?.includes(key))) pending.add(event);
    if (!pending.has(event)) continue;
    if (is_important(item)) {
      if (!quiet || config.quiet_important === true) important.set(event, key);
    } else if (config.updates !== false && !item.muted && get_reduction_end(state.reduced?.[get_frequency_key(item)]) <= now) {
      ordinary.set(event, key);
    } else pending.delete(event);
  }
  state.watch_conclusions = config.proactive === true ? conclusions : undefined;
  for (const event of important.keys()) pending.delete(event);
  if (pending.size) due.add("update");
  else due.delete("update");
  state.pending = quiet ? [...pending] : [];
  // Only a verified recovery ends an incident. Absence from this page does not.
  const resolved = new Set(view?.resolved_review_events);
  state.known = [...new Set([...updates, ...state.known])].filter(event => !resolved.has(event)).slice(0, 512);
  state.checked_at_ms = now;
  state.deferred = quiet ? [...due] : [];
  state.backlog = quiet && has_backlog ? backlog : undefined;
  const important_sources = new Set(important.values());
  if (!quiet) for (const entry of due) {
    let sources = rows?.map(row => row.key);
    if (entry === "update") {
      if (due.has("catchup") || (rows && !ordinary.size)) continue;
      if (rows) sources = [...ordinary.values()];
    } else if (entry === "catchup") {
      if (config.proactive === true && rows) {
        // Merge the same eligible changes that would have been sent as an update.
        // The schedule counts still matter when nothing is eligible.
        sources = [...ordinary.values()];
      } else {
        const reported = new Set([...important_sources, ...state.notices.flatMap(notice => notice.important ? notice.sources ?? [] : [])]);
        sources = sources?.filter(key => !reported.has(key));
      }
    }
    add_notice(entry, sources);
  }
  for (const key of important_sources) add_notice("update", [key], true);
  state.notices = state.notices.slice(-64);
}

const priorities = {
  morning: ["approval", "account", "watch", "study", "review"],
  evening: ["review", "study", "watch", "approval", "account"],
  weekly: ["review", "study", "watch", "approval", "account"],
  update: ["approval", "watch", "study", "review"],
  catchup: ["approval", "watch", "study", "account", "review"],
};
const questions = new Map([
  ["approval", "要回原会话核对提案范围吗？"], ["account", "要核对账户观察时间和覆盖范围吗？"],
  ["watch", "要回看采样与触发条件吗？"], ["study", "要检查研究进度和样本覆盖吗？"],
  ["review", "这轮执行与原计划有哪些偏差？"], ["evidence", "要复核依据变化对原观察的影响吗？"],
  ["execution", "要回原会话核对执行记录吗？"], ["discussion_timer", "要重看暂缓的提案吗？"],
  ["observation", "要核对原观察和触发依据吗？"],
]);

function get_study_source_url({ session_ref, task_ref, revision, run_ref }: StudySource) {
  const path = `/v1/sessions/${session_ref}/studies/${task_ref}`;
  return run_ref ? `${path}/analysis?revision=${revision}&run_ref=${run_ref}` : `${path}?revision=${revision}`;
}

export function list_briefing_studies(state: State) {
  return [...new Map(state.notices.flatMap(notice => (notice.studies ?? []).map(({ source }) =>
    [get_study_source_url(source), source] as const))).values()];
}

export function list_briefing_watch_sources(state: State) {
  const sources = new Map<string, WatchSampleSource>();
  for (const notice of state.notices) for (const { key, source } of notice.watches ?? []) {
    if (notice.sources?.includes(key)) sources.set(get_watch_sample_key(source), source);
  }
  return [...sources.values()];
}

export function get_briefing_inbox(state: State, view?: View, events: (string | null)[] = [], readable_studies: StudySource[] = [],
  historical_watches: { source: WatchSampleSource; item: TodayItem }[] = []) {
  const { revision, settings, checked_at_ms, through, notices } = state;
  const rows = view?.items.map((item, index) => ({ item, index, key: get_source_key(item, events[index]) })) ?? [];
  const readable_urls = new Set(readable_studies.map(get_study_source_url));
  const readable_watches = new Map(historical_watches.map(({ source, item }) => [get_watch_sample_key(source), item]));
  const historical_items: TodayItem[] = [];
  const historical_indices = new Map<string, number>();
  return { revision, settings, checked_at_ms, through, historical_items,
    notices: notices.map(({ sources, studies, watches, partial, missed, ...notice }) => {
      const order = priorities[notice.kind];
      const bindings = new Map(watches?.map(({ key, source }) => [key, source]));
      const matched = view ? rows.filter(row => sources?.includes(row.key) && is_current_briefing_source(view, row.item, bindings.get(row.key))) : [];
      const historical = (sources ?? []).flatMap(key => {
        const source = bindings.get(key);
        if (!source || matched.some(row => row.key === key)) return [];
        const sample_key = get_watch_sample_key(source);
        const item = readable_watches.get(sample_key);
        if (!item) return [];
        let index = historical_indices.get(sample_key);
        if (index === undefined) {
          index = rows.length + historical_items.length;
          historical_indices.set(sample_key, index);
          historical_items.push(item);
        }
        return [{ item, index, key }];
      });
      const focus = (notice.kind === "update" ? matched.find(row => row.key === sources?.[0]) ?? matched[0]
        : order.flatMap(kind => matched.filter(row => row.item.kind === kind))[0] ?? matched[0]) ?? historical[0];
      const study_urls = (studies ?? []).flatMap(({ key, source }) => {
        const url = get_study_source_url(source);
        return sources?.includes(key) && (readable_urls.has(url) || matched.some(row => row.key === key)) ? [url] : [];
      });
      const base = { ...notice, title: notice.important ? "重要变化 · 请核对" : titles[notice.kind],
        ...(notice.kind === "update" && { feedback_available: matched.some(row => row.key === sources?.[0]) }),
        ...(study_urls.length && { study_urls }) };
      const missed_line = missed && scheduled_kinds.map(slot => `${titles[slot]} ${missed[slot]} 次`).join(" · ");
      if (!focus) {
        const unavailable = study_urls.length ? "历史通知 · 可回查当时的研究版本。" : sources?.length === 0
          ? notice.kind === "catchup" ? "补报没有额外可核对的来源。可查看下方当前来源。离线期间变化可能遗漏。"
            : "检查时没有可核对的来源，无法判断是否有变化。要查看当前来源吗？"
          : "历史通知 · 原始来源无法复核，请查看下方当前来源。";
        return { ...base, summary: [missed_line, unavailable].filter(Boolean).join("\n") };
      }
      const count = (kind: string) => matched.filter(row => row.item.kind === kind).length;
      const expired = matched.filter(({ item }) => item.kind === "approval" && item.stage === "expired").length;
      const approvals = `待确认 ${count("approval") - expired}${expired ? ` · 确认已到期 ${expired}` : ""}`;
      const lead = matched.length ? {
        morning: `${approvals} · 观察 ${count("watch")} · 账户记录 ${count("account")}`,
        evening: `研究及分析 ${count("study")} · ${approvals} · 观察 ${count("watch")}`,
        weekly: `近七天可复核结束轮次 ${count("review")} · 未统计盈亏`,
        update: `本次新增 ${matched.length} 条可复核进展`,
        catchup: `恢复时可复核 ${matched.length} 条 · 离线期间变化可能遗漏`,
      }[notice.kind] : "历史通知 · 可回查当时的观察采样。";
      const gaps = [];
      if (partial || view?.more || matched.length + historical.length !== sources?.length) gaps.push("仅部分来源可复核");
      if (historical.length && matched.length) gaps.push("含历史观察来源");
      const todo = matched.filter(({ item }) => item.research_todo).length;
      if (notice.kind !== "update" && todo) gaps.push(`研究待办 ${todo} 条`);
      if (notice.kind !== "update" && (!count("account") || matched.some(({ item }) => item.kind === "account"
        && item.incomplete))) gaps.push("账户观察缺失或不完整");
      if (notice.kind === "update" && matched.length) gaps.push("仅含本次检查新发现的来源，未核对其他变化");
      const critical = matched.filter(row => row !== focus && is_important(row.item));
      if (notice.kind !== "update" && critical.length) {
        gaps.push(`另需核对来源 ${critical.map(row => row.index + 1).join("、")}`);
      }
      const { item, index } = focus;
      const evidence = `${item.title} · ${item.detail}`;
      const excerpt = evidence.length > 130 ? `${evidence.slice(0, 130).toWellFormed()}…` : evidence;
      const source_indices = [index, ...[...matched, ...historical].filter(row => row !== focus).map(row => row.index)];
      if (notice.kind === "update" && source_indices.length > 1) {
        gaps.push(`全部来源编号 ${source_indices.map(i => i + 1).join("、")} · ${historical.length ? "可逐条核对" : "可在当前来源逐条核对"}`);
      }
      if (notice.kind === "update" && !notice.important && !is_important(item) && matched.includes(focus) && focus.key === sources?.[0]) {
        const until = get_reduction_end(state.reduced?.[get_frequency_key(item)]);
        gaps.push(until > (checked_at_ms ?? 0)
          ? `首条来源同类进展降频至 ${new Date(until).toISOString().slice(0, 16).replace("T", " ")} UTC · 选「有用」恢复`
          : "选「不相关」会对首条来源同会话同类普通进展降频，首次 24 小时，近期反复反馈最长七天");
      }
      if (notice.important) gaps.push("反馈只记录感受，重要变化仍按静默设置提醒");
      return { ...base, source_index: index, source_indices, summary: [missed_line, lead, `来源 ${index + 1} · ${excerpt}`, ...gaps,
        questions.get(item.kind) ?? "要回原会话核对执行记录吗？"].filter(Boolean).join("\n") };
    }).reverse() };
}

import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { telegram_form, type SessionTool, type TelegramForm } from "../contracts/conversation.js";
import type { TelegramTarget } from "../contracts/protocols.js";
import { refuse_session_command, session_draft, type SessionInput, type SessionResult } from "../contracts/session.js";
import { mark_scope, observation } from "../contracts/watch.js";
import { get_text_barrier } from "../runtime/session-text.js";
import { apply_fact_attribution, list_attribution_facts } from "../trading/fact-attribution.js";
import { present_session_proposal, telegram_card_lifetime_ms } from "../trading/session-proposals.js";
import { format_reclaim_condition } from "../watch/candle-reclaim.js";
import { format_close_conditions } from "../watch/combined-close.js";
import { format_cross_interval_condition } from "../watch/cross-interval-close.js";
import { format_streak_condition } from "../watch/close-streak.js";
import { applicable, apply_watch_command } from "../watch/lifecycle.js";

const card = z.object({ session_view: z.uuid(), text: z.string(), draft: z.union([session_draft, telegram_form]),
  expires_at: z.int(), version_ref: z.uuid().nullable(), replaces_view_ref: z.uuid().optional(),
  binding_ref: z.uuid().optional(), read_grant_revision: z.int().optional() });
type Presentation = Extract<SessionTool, { tool_name: "present_session_proposal" }>;
type Button = { view_ref: string; message_id: number; decision: "approve" | "reject" | "defer"; ordinal?: number | undefined };

// Immutable cards are consumed by the callback receipt in the same Core transaction as the change.
const pending_card = `FROM outbox_messages m JOIN inbox_events e ON m.dedupe_key='telegram:reply:'||e.id AND e.scope_id=m.scope_id
  JOIN inbox_events current ON current.scope_id=m.scope_id AND current.source=e.source AND current.principal_json=e.principal_json
  WHERE current.id=? AND m.scope_id=? AND m.operation='send' AND m.status IN ('queued','sending','sent')
    AND e.kind='user_message' AND e.semantic_status='processed' AND e.processing_json->>'message_ref'=m.id
    AND m.content_json->>'session_view'=coalesce(m.view_id,m.id) AND m.content_json->>'draft' IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM outbox_messages newer WHERE newer.scope_id=m.scope_id
      AND newer.content_json->>'replaces_view_ref'=m.content_json->>'session_view')
    AND NOT EXISTS (SELECT 1 FROM inbox_events d WHERE d.scope_id=m.scope_id AND d.kind='user_callback'
      AND d.payload_json->>'$.operation.view_ref'=m.content_json->>'session_view'
      AND d.processing_json->>'$.result.state' IN ('registered','cancelled','attributed','form_rejected','confirmed','active','closing','scheduled','rejected'))`;

export function list_telegram_drafts(db: DatabaseSync, input: SessionInput, kind?: string) {
  return db.prepare(`SELECT m.content_json ${pending_card} AND (? IS NULL OR m.content_json->>'$.draft.kind'=?)
    ORDER BY m.rowid DESC LIMIT 12`)
    .all(input.input_ref, input.scope_ref, kind ?? null, kind ?? null).map(row => {
      const { session_view, draft, expires_at } = card.parse(JSON.parse(String(row.content_json)));
      return { view_ref: session_view, draft, expires_at };
    });
}

function describe_observation({ trigger, purpose, condition, basis }: Extract<TelegramForm, { kind: "register_watch" }>["draft"]) {
  const when = trigger.kind === "review" ? `${new Date(trigger.due_at_ms).toISOString()}${trigger.interval_ms ? `，每 ${trigger.interval_ms / 1000} 秒重复` : "，仅一次"}`
    : trigger.kind === "mark_replay" ? mark_scope
    : trigger.kind === "unsupported" ? `暂不支持 ${trigger.source}`
    : trigger.kind === "btc_bid_below" ? `${trigger.exchange} ${trigger.network} BTC 买一价低于 ${trigger.price}`
    : trigger.kind === "chart_retest" ? `Hyperliquid 主网 ${trigger.instrument} 买一价${trigger.direction === "up" ? "向上" : "向下"}触碰 ${trigger.price}，${trigger.interval} 收盘确认后回踩`
      + (trigger.min_close_volume ? `，收盘成交量至少 ${trigger.min_close_volume}` : "")
      + (trigger.invalidation_price ? `，失效价 ${trigger.invalidation_price}` : "")
      + (trigger.expires_at_ms !== undefined ? `，到期 ${new Date(trigger.expires_at_ms).toISOString()}` : "")
    : trigger.kind === "candle_close" ? `Hyperliquid 主网 ${trigger.instrument} ${trigger.interval} K 线收盘`
    : trigger.kind === "candle_close_all" ? `Hyperliquid 主网 ${trigger.interval} 同一收盘 · ${format_close_conditions(trigger)}`
    : trigger.kind === "cross_interval_close" ? format_cross_interval_condition(trigger)
    : trigger.kind === "candle_close_streak" ? `Hyperliquid 主网 ${format_streak_condition(trigger)}`
    : trigger.kind === "channel_close" ? "仅支持桌面用户原图"
    : trigger.kind === "candle_reclaim" ? format_reclaim_condition(trigger)
    : `Hyperliquid 主网 ${trigger.instrument} 采样买一价${trigger.direction === "up" ? "上穿" : "下穿"} ${trigger.price}，冷却 ${trigger.cooldown_ms / 1000} 秒`;
  return [`触发　${when}`, condition && `条件　${condition}`, `用途　${purpose}`,
    basis && `依据　${basis.map(ref => `${ref.record_ref.slice(0, 8)} 第 ${ref.revision} 版`).join("、")}`].filter(Boolean).join("\n");
}

function build_form(db: DatabaseSync, input: SessionInput, form: TelegramForm) {
  if (form.kind === "attribute_fact") {
    const { fact, expected_revision, target, basis } = form.args;
    const row = list_attribution_facts(db, input).find(item => isDeepStrictEqual(item.fact, fact) && item.expected_revision === expected_revision);
    if (!row) return;
    const id = fact.kind === "order" ? fact.order_ref : fact.fill_ref;
    const destination = target.kind === "unresolved" ? "暂不归属"
      : target.kind === "episode" ? `已有轮次 ${target.episode_ref.slice(0, 8)}`
      : `新轮次，开始于 ${new Date(target.start.started_at_ms).toISOString()}，系统 ${target.system_version_ref.slice(0, 8)}`;
    return { binding_ref: row.binding_ref, read_grant_revision: row.read_grant_revision,
      text: [`确认事实归因 · ${row.market} ${fact.kind === "order" ? "订单" : "成交"} ${id.slice(0, 8)}`,
        `时间　${row.occurred_at_ms === null ? "未知" : new Date(row.occurred_at_ms).toISOString()}`,
        `数量　${row.quantity ?? "未知"}　价格　${row.price ?? "未知"}`, `归属　${destination}`, `依据　${basis}`,
        "仅改变本会话的事实归属，保留交易所原始记录。"].join("\n") };
  }
  if ("draft" in form && (!input.version_ref || (form.draft.trigger.kind === "review" && form.draft.trigger.due_at_ms <= input.now))) return;
  if (form.kind === "register_watch") return { text: `创建观察\n${describe_observation(form.draft)}\n确认后提交注册申请。` };
  const timer = form.kind === "cancel_discussion_timer";
  const row = db.prepare(`SELECT intent_json FROM watches w WHERE session_id=? AND id=? AND revision=? AND kind=?
    AND finished_at IS NULL AND ${applicable}`).get(input.session_ref, form.watch_ref, form.expected_revision, timer ? "discussion_timer" : "observation");
  if (!row) return;
  const intent = JSON.parse(String(row.intent_json));
  const previous = timer ? `${intent.purpose} · ${new Date(intent.due_at_ms).toISOString()}` : describe_observation(observation.parse(intent));
  return { text: [form.kind === "replace_watch" ? "替换观察" : timer ? "取消复议提醒" : "取消观察",
    `原安排　${previous}`, `原因　${form.reason}`, form.kind === "replace_watch" && `新安排\n${describe_observation(form.draft)}`].filter(Boolean).join("\n") };
}

export function present_telegram_card(db: DatabaseSync, input: SessionInput, target: TelegramTarget, { args, host }: Presentation) {
  const { draft } = args;
  if (input.channel !== "telegram") return null;
  const clarify = (question: string) => ({ session_data: { state: "needs_clarification", question } });
  if (!input.version_ref && (draft.kind === "register_watch" || draft.kind === "replace_watch" || draft.kind === "discussion_timer")) {
    return clarify("现在可以直接看行情。持续观察需要先确认交易系统，你希望按什么逻辑判断、何时进出、怎样控制仓位？我可以先帮你拟一版。");
  }
  const candidates = list_telegram_drafts(db, input, draft.kind);
  let replaces_view_ref = args.replaces_view_ref;
  if (replaces_view_ref && (args.independent || !candidates.some(prior => prior.view_ref === replaces_view_ref))) {
    return clarify("原卡已失效或内容不匹配，请重新核对要修改的安排。");
  }
  if (!replaces_view_ref && !args.independent) {
    const active = candidates.filter(prior => prior.expires_at > input.now);
    if (active.length > 1) return clarify("有多张待确认卡，请说明要改哪一项，还是另加一项？");
    replaces_view_ref = active[0]?.view_ref;
  }
  const message_ref = randomUUID();
  const base = session_draft.safeParse(draft);
  const result = base.success ? present_session_proposal(db, input, base.data, replaces_view_ref) : undefined;
  if (result && result.state !== "presented") return clarify(result.text);
  const view = result?.approve.args.view_ref;
  const form = result ? { text: result.text } : build_form(db, input, telegram_form.parse(draft));
  if (!form) return clarify("请核对要调整的对象和时间。定时提醒需要未来的时间，取消或修改需要仍然有效的安排。");
  const text = view ? form.text : `${form.text}\n不授权交易。请在 30 分钟内点按钮，要修改直接告诉我。`;
  if (text.length > 4096) return null;
  const view_ref = view ?? message_ref;
  const content = { ...form, text, session_view: view_ref, draft, replaces_view_ref,
    expires_at: input.now + telegram_card_lifetime_ms, version_ref: input.version_ref };
  db.prepare(`INSERT INTO outbox_messages (id,scope_id,view_id,dedupe_key,target_snapshot_json,content_json,
    schema_version,status,next_attempt_at,created_at) VALUES (?,?,?,?,?,?,1,'queued',?,?)`)
    .run(message_ref, input.scope_ref, view ?? null, `telegram:reply:${input.input_ref}`, JSON.stringify(target), JSON.stringify(content), input.now, input.now);
  const progress = { kind: "session", result: { session_ref: input.session_ref }, message_ref, tool_call_ref: host.tool_call_ref, outcome: { kind: "reply" } };
  const changed = db.prepare(`UPDATE inbox_events SET semantic_status='processed',processed_at=max(received_at,?),processing_json=?
    WHERE id=? AND scope_id=? AND run_id=? AND semantic_status='pending' AND processing_json IS NULL`)
    .run(input.now, JSON.stringify(progress), input.input_ref, input.scope_ref, host.run_ref);
  if (changed.changes !== 1) throw new Error("Session card input changed");
  return { state: "presented", message_ref, view_ref };
}

export function apply_telegram_form_if_present(db: DatabaseSync, input: SessionInput, action: Button, route: TelegramTarget, source: string): SessionResult | null {
  if (input.channel !== "telegram" || action.ordinal !== undefined) return null;
  const row = db.prepare(`SELECT m.content_json,e.processing_json->>'tool_call_ref' tool_call_ref ${pending_card}
    AND m.id=? AND m.view_id IS NULL AND m.status='sent' AND m.result_remote_message_id=? AND m.target_snapshot_json=?
    AND m.delivery_result_json->>'kind'='sent' AND m.delivery_result_json->>'replacement_text' IS NULL
    AND current.kind='user_callback' AND current.source=? AND current.semantic_status='pending'
    AND current.payload_json->>'$.operation.kind'='button' AND current.payload_json->>'$.operation.view_ref'=m.id
    AND current.payload_json->>'$.operation.message_id'=? AND current.payload_json->>'$.operation.decision'=?`)
    .get(input.input_ref, input.scope_ref, action.view_ref, String(action.message_id), JSON.stringify(route), source, action.message_id, action.decision);
  if (!row) {
    const prior = db.prepare(`SELECT 1 FROM outbox_messages m JOIN inbox_events e ON m.dedupe_key='telegram:reply:'||e.id
      JOIN inbox_events current ON current.id=? AND current.scope_id=e.scope_id AND current.principal_json=e.principal_json
      WHERE m.id=? AND m.scope_id=? AND e.source=? AND m.view_id IS NULL AND m.operation='send' AND m.status='sent'
        AND m.target_snapshot_json=? AND m.result_remote_message_id=? AND m.content_json->>'session_view'=m.id
        AND m.content_json->>'draft' IS NOT NULL`).get(input.input_ref, action.view_ref, input.scope_ref, source,
          JSON.stringify(route), String(action.message_id));
    return prior ? refuse_session_command("stale_view", "这张卡已处理或被替换，没有重复执行。可以直接问我当前状态。") : null;
  }
  const saved = card.parse(JSON.parse(String(row.content_json)));
  if (input.now >= saved.expires_at) return refuse_session_command("expired", "确认卡已过期，可以让我重新出卡。");
  if (action.decision === "reject") return { state: "form_rejected", text: "已拒绝，未做更改。" };
  if (action.decision === "defer") return { state: "form_deferred", text: "已暂缓，未做更改。有效期内仍可点原卡确认。" };
  const barrier = get_text_barrier(db, input);
  if (barrier) return barrier;
  const form = telegram_form.parse(saved.draft);
  const current = build_form(db, input, form);
  const stale = refuse_session_command("stale_view", "安排、权限或时间已变化，请让我重新核对后出卡。");
  if (!current || saved.version_ref !== input.version_ref) return stale;
  if (form.kind === "attribute_fact") {
    if (!("binding_ref" in current) || current.binding_ref !== saved.binding_ref || current.read_grant_revision !== saved.read_grant_revision) return stale;
    const receipt = apply_fact_attribution(db, input, { args: form.args, host: { tool_call_ref: z.uuid().parse(row.tool_call_ref) } });
    return receipt ? { state: "attributed", text: "已记录事实归属，交易所原始记录未变。" } : stale;
  }
  const draft = "draft" in form ? observation.parse({ ...form.draft, scope: { kind: "session", session_ref: input.session_ref },
    system_version_ref: input.version_ref }) : undefined;
  const result = form.kind === "register_watch" && draft ? apply_watch_command(db, input, { kind: form.kind, args: { kind: "create", draft } })
    : form.kind === "replace_watch" && draft ? apply_watch_command(db, input, { kind: form.kind, args: { ...form, kind: "observation", draft } })
    : form.kind === "cancel_discussion_timer" ? apply_watch_command(db, input, { kind: form.kind, args: { ...form, kind: "discussion_timer" } })
    : form.kind === "cancel_watch" ? apply_watch_command(db, input, { kind: form.kind, args: { ...form, kind: "observation" } }) : stale;
  if (result.state === "registered") return { ...result, text: "已提交观察注册申请。可以直接问我注册进度。" };
  return result.state === "cancelled" ? { ...result, text: "已取消这项安排，其他安排不变。" } : stale;
}

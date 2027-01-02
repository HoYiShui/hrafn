import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { binding_account, demo_account, refuse_session_command, session_confirmation, system_content,
  type SessionConfirmation, type SessionDraft, type SessionInput, type SessionResult } from "../contracts/session.js";
import { build_discussion_intent, can_schedule_discussion, discussion_time, has_current_discussion_target,
  schedule_discussion, stored_timer_intent } from "../watch/timer.js";
import { get_text_barrier } from "../runtime/session-text.js";
import { get_preferences } from "../store/preferences.js";
import { get_proposal_view, record_proposal_decision, seal_proposal_view } from "./proposal-views.js";
import { apply_binding_decision, binding_intent, can_bind_account, get_binding_refusal, get_binding_snapshot, get_binding_account_label, has_binding_account } from "./bindings.js";

const version_intent = z.object({ system_ref: z.uuid(), content: system_content,
  change: z.discriminatedUnion("kind", [z.object({ kind: z.literal("initial") }),
    z.object({ kind: z.literal("upgrade"), previous_version_ref: z.uuid(), completed_episode_refs: z.array(z.uuid()).min(1) })]),
  applicability: z.object({ kind: z.literal("future_episodes") }) });
const member = z.object({ id: z.uuid(), kind: z.enum(["system_version", "arrangement", "account_bind", "account_unbind", "discussion_timer"]),
  account_id: z.string().nullable(), intent_json: z.string(), status: z.string() });

type Member = z.infer<typeof member>;
type DraftItem = { kind: Member["kind"]; intent: object; account?: string };
type ApprovalContext = Pick<SessionInput, "session_ref" | "system_ref" | "version_ref" | "now">;

function has_completed_episodes(db: DatabaseSync, session: string, refs: string[]) {
  return refs.every(id => db.prepare("SELECT 1 FROM trading_episodes WHERE id=? AND session_id=? AND status='ended'").get(id, session));
}

export const telegram_card_lifetime_ms = 30 * 60_000;

export function format_card_time(db: DatabaseSync, session_ref: string, instant: number) {
  const preferences = get_preferences(db, { kind: "session", session_ref });
  const timeZone = preferences.kind === "preferences" ? preferences.effective.timezone.value : "UTC";
  return new Intl.DateTimeFormat("zh-CN", { timeZone, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23", timeZoneName: "shortOffset" }).format(instant);
}

export function present_session_proposal(db: DatabaseSync, input: SessionInput, draft: SessionDraft, replaces_view_ref?: string): SessionResult {
  const { system_ref, session_ref, version_ref, now } = input;
  const telegram = input.channel === "telegram";
  const prior = replaces_view_ref && telegram ? get_proposal_view(db, session_ref, replaces_view_ref) : null;
  if (replaces_view_ref && (!prior?.current || prior.items[0]?.kind !== draft.kind || !prior.items.every(is_undecided))) {
    return refuse_session_command("stale_view", "原确认卡已变化，请重新查看后再修改。");
  }
  const items: DraftItem[] = [];
  const lines = [telegram ? "请核对以下安排" : `Session ${session_ref}`];
  if (draft.kind === "system_version" || draft.kind === "arrangement") {
    if (draft.kind === "system_version") {
      const refs = draft.completed_episode_refs;
      if (version_ref ? !refs || !has_completed_episodes(db, session_ref, refs) : refs) {
        return refuse_session_command("invalid_basis", "首次确认无需轮次，升级须指定本会话已结束的轮次。");
      }
      const content = draft.content;
      const change = version_ref && refs ? { kind: "upgrade", previous_version_ref: version_ref, completed_episode_refs: refs }
        : { kind: "initial" };
      items.push({ kind: draft.kind, intent: { system_ref, content, change, applicability: { kind: "future_episodes" } } });
      lines.push(version_ref ? telegram ? `更新交易系统，依据 ${refs?.length} 个已结束轮次` : `升级 ${version_ref}，依据 ${refs?.join(", ")}` : "首次确认系统",
        `交易逻辑　${content.trading_logic}`, `进出条件　${content.entry_exit_conditions}`,
        `仓位管理　${content.position_management}`, "仅适用于后续轮次。");
    }
    if (draft.arrangement) {
      const { judgment, capital, risk } = draft.arrangement;
      items.push({ kind: "arrangement", intent: { ...draft.arrangement, scope: { kind: "session", session_ref } } });
      lines.push(`本次判断　${judgment}`, `资金　${capital}`, `风险　${risk}`);
    }
  } else if (draft.kind === "discussion_timer") {
    const { kind, ...args } = draft;
    const intent = build_discussion_intent(db, input, args);
    if (!intent) {
      return refuse_session_command("invalid_timer", "请选择本会话仍暂缓的提案和未来时刻，已有复议请先取消。");
    }
    items.push({ kind, intent });
    lines.push(`复议暂缓提案 ${intent.proposal_ref}，仅重开讨论。`,
      `暂缓项 ${intent.deferred_items.map(item => item.item_ref).join(", ")}`, intent.purpose, discussion_time(intent));
  } else {
    const account = draft.kind === "account_bind" ? draft.account_ref : db.prepare(`SELECT account_id FROM account_bindings
      WHERE session_id=? AND id=? AND status='active'`).get(session_ref, draft.binding_ref)?.account_id;
    const can_use_account = draft.kind === "account_bind" ? can_bind_account : has_binding_account;
    if (typeof account !== "string" || !can_use_account(db, account)) {
      return refuse_session_command("invalid_binding", "未找到本会话的有效账户或绑定。");
    }
    const snapshot = get_binding_snapshot(db, account, session_ref);
    if (draft.kind === "account_bind" && !demo_account.safeParse(account).success) {
      items.push({ kind: draft.kind, account, intent: { action: "bind", account_ref: account, snapshot } });
      lines.push(telegram ? `绑定只读账户　${get_binding_account_label(db, account)}` : `绑定只读账户 ${account}，当前代次 ${snapshot.account_generation}。`,
        "持仓和挂单尚未核实，可能影响可用资金与风险。绑定不授予读取权限或交易批准。",
        "保留已有持仓与挂单，不清仓、不撤单。空仓不会自动解绑。");
      if (snapshot.account_owner || snapshot.session_owner) lines.push("已有占用。释放后请重新选择，本次请求不会自动生效。");
    } else if (draft.kind === "account_bind") {
      const simulator_history = input.simulate === true;
      const observation = db.prepare(`SELECT observed_at,
        CASE WHEN json_type(content_json,'$.positions')='array' THEN json_array_length(content_json,'$.positions') END positions,
        CASE WHEN json_type(content_json,'$.open_orders')='array' THEN json_array_length(content_json,'$.open_orders') END orders
        FROM context_records WHERE account_id=? AND kind='observation' AND source='synthetic'
        AND ((?=0 AND session_id IS NULL AND scope_json='{}') OR (?=1 AND session_id=?
          AND json_type(scope_json,'$.simulator')='true' AND json_extract(scope_json,'$.generation')=?))
        ORDER BY observed_at DESC, rowid DESC LIMIT 1`).get(account, Number(simulator_history), Number(simulator_history),
        session_ref, snapshot.account_generation);
      if (!observation && !simulator_history) return refuse_session_command("missing_snapshot", "缺少合成账户快照。");
      items.push({ kind: draft.kind, account, intent: { action: "bind", account_ref: account, snapshot } });
      lines.push(telegram ? `绑定模拟账户　${account}` : `绑定合成账户 ${account}，当前代次 ${snapshot.account_generation}。`);
      if (observation) {
        const timestamp = z.int().parse(observation.observed_at);
        const time = telegram ? format_card_time(db, session_ref, timestamp) : new Date(timestamp).toISOString();
        const positions = observation.positions === null ? "未知" : `${observation.positions} 项`;
        const orders = observation.orders === null ? "未知" : `${observation.orders} 项`;
        lines.push(`${simulator_history ? "本会话上一代" : ""}合成数据采集于 ${time}，持仓 ${positions}，挂单 ${orders}。`);
      } else {
        lines.push("持仓和挂单尚未核实，绑定后可查询本代观测。");
      }
      lines.push(observation?.positions === 0 && observation.orders === 0 ? "合成快照为空。空仓不会自动解绑。"
        : `${simulator_history ? "" : "合成快照有"}持仓和挂单，会影响可用资金与风险。保留原状，不清仓、不撤单、不继承批准。`);
      if (snapshot.account_owner || snapshot.session_owner) lines.push("已有占用。释放后请重新选择，本次请求不会自动生效。");
    } else {
      items.push({ kind: draft.kind, account, intent: { action: "unbind", binding_ref: draft.binding_ref, snapshot } });
      lines.push(telegram ? `解除本话题与 ${get_binding_account_label(db, account)} 的绑定。`
        : `解除 ${account} 第 ${snapshot.account_generation} 代绑定 ${draft.binding_ref}。`,
        "关闭新入场，等待本地执行和重试退出。保留持仓、挂单、未决结果与核对责任，不迁移批准。");
    }
  }
  const proposal = prior?.proposal_ref ?? randomUUID();
  const view_ref = randomUUID();
  if (prior) db.prepare("UPDATE proposals SET status='presented' WHERE id=?").run(proposal);
  else db.prepare("INSERT INTO proposals (id,session_id,status,created_at) VALUES (?,?,'presented',?)").run(proposal, session_ref, now);
  const members = items.map(({ kind, intent, account }) => {
    const item_ref = randomUUID();
    db.prepare(`INSERT INTO proposal_items (id,proposal_id,session_id,system_id,account_id,kind,intent_json,schema_version,status,created_at)
      VALUES (?,?,?,?,?,?,?,1,'proposed',?)`).run(item_ref, proposal, session_ref, system_ref, account ?? null, kind, JSON.stringify(intent), now);
    return { kind, item_ref };
  });
  const approve = session_confirmation.parse(draft.kind === "system_version" || draft.kind === "arrangement"
    ? { kind: "record_system_confirmation", args: { view_ref, decision: "approve", items: members } }
    : { kind: draft.kind === "discussion_timer" ? "record_timer_confirmation" : "record_binding_confirmation", args: { view_ref, decision: "approve", item_refs: members.map(item => item.item_ref) } });
  if (telegram) lines.push("确认后不授权交易。请在 30 分钟内点按钮，要修改直接告诉我。");
  else lines.push("仅确认本展示全部内容，不授权交易。", `展示 ${view_ref}`);
  const display = { state: "presented", text: lines.join("\n"), approve } as const;
  const refs = members.map(item => item.item_ref);
  seal_proposal_view(db, input, proposal, view_ref, (prior?.revision ?? 0) + 1, display, refs,
    { input_ref: input.input_ref, ...(telegram && { expires_at: now + telegram_card_lifetime_ms }) },
    prior ? [{ old_item_refs: prior.items.map(item => item.item_ref), new_item_refs: refs }] : []);
  if (prior) for (const item of prior.items) db.prepare(`UPDATE proposal_items SET status='superseded',superseded_by_view_id=? WHERE id=?`)
    .run(view_ref, item.item_ref);
  return display;
}

function get_session_approval(db: DatabaseSync, input: ApprovalContext, items: Member[], command: SessionConfirmation) {
  const { session_ref } = input;
  if (command.kind === "record_system_confirmation") {
    const version = items.find(item => item.kind === "system_version");
    if (!version) return { kind: "arrangement" } as const;
    const { change, system_ref } = version_intent.parse(JSON.parse(version.intent_json));
    if (system_ref !== input.system_ref || (change.kind === "initial" ? input.version_ref !== null
      : change.previous_version_ref !== input.version_ref || !has_completed_episodes(db, session_ref, change.completed_episode_refs))) {
      return refuse_session_command("version_changed", "系统版本或依据已变化，请重新展示。");
    }
    return { kind: "system_version" } as const;
  }
  const item = items[0];
  if (!item) throw new Error("Missing proposal item");
  if (command.kind === "record_timer_confirmation") {
    const intent = stored_timer_intent.parse(JSON.parse(item.intent_json));
    if (!can_schedule_discussion(db, input, intent)) {
      return refuse_session_command("invalid_timer", "时刻、系统版本或暂缓状态已变化，请重新展示。");
    }
    return { kind: "discussion_timer", intent } as const;
  }
  const account = binding_account.parse(item.account_id);
  const intent = binding_intent.parse(JSON.parse(item.intent_json));
  const refusal = get_binding_refusal(db, session_ref, account, intent);
  return refusal ?? { kind: "binding", account, intent } as const;
}

function is_undecided(item: Pick<Member, "status">) {
  return item.status === "proposed" || item.status === "deferred";
}

function evaluate_decision(db: DatabaseSync, input: SessionInput, items: Member[], command: SessionConfirmation,
  decision_ref: string, proposal_ref: string): SessionResult {
  if (!items.every(is_undecided)) {
    const hint = input.channel === "telegram" && command.kind === "record_binding_confirmation"
      ? "你可以直接问我当前绑定情况。" : "";
    return refuse_session_command("already_decided", `本展示已处理。${hint}`);
  }
  const barrier = get_text_barrier(db, input);
  if (barrier) return barrier;
  if (command.args.decision === "reject") return { state: "rejected", proposal_ref, text: "已拒绝。", decision_ref };
  if (command.args.decision === "defer") return { state: "deferred", proposal_ref, text: input.channel === "telegram"
    ? "已暂缓，未批准。想稍后再聊，可以告诉我提醒时间。" : `已暂缓提案 ${proposal_ref}，未批准。复议时间需另行确认。`, decision_ref };
  const approval = get_session_approval(db, input, items, command);
  if ("state" in approval) return approval;
  if (approval.kind === "arrangement") return { state: "confirmed", decision_ref, version_ref: null, text: "已记录本次安排，未授权交易。" };
  if (approval.kind === "system_version") {
    const version_ref = randomUUID();
    return { state: "confirmed", decision_ref, version_ref, text: input.channel === "telegram"
      ? "已确认系统版本，适用于后续轮次。没有授权交易。" : `已确认系统版本 ${version_ref}，适用于后续轮次，未授权交易。` };
  }
  if (approval.kind === "discussion_timer") {
    const watch_ref = randomUUID();
    return { state: "scheduled", decision_ref, watch_ref, revision: 1,
      text: `已确认复议 ${watch_ref}，第 1 版。${discussion_time(approval.intent)}。到期只重开讨论，不批准交易。` };
  }
  const { account, intent } = approval;
  const generation = intent.snapshot.account_generation;
  if (intent.action === "unbind") return { state: "closing", binding_ref: intent.binding_ref, generation, decision_ref,
    text: input.channel === "telegram" ? `解绑处理中，${get_binding_account_label(db, account)}（第 ${generation} 次绑定）仍由本话题占用。`
      : `解绑处理中，${account} 第 ${generation} 代仍占用。` };
  const binding_ref = randomUUID();
  return { state: "active", binding_ref, generation: generation + 1, decision_ref,
    text: input.channel === "telegram" ? `本话题已独占 ${get_binding_account_label(db, account)}（第 ${generation + 1} 次绑定）。未授权交易。`
      : `Session ${input.session_ref} 已独占 ${account} 第 ${generation + 1} 代，绑定 ${binding_ref}。未授权交易。` };
}

function apply_system_version(db: DatabaseSync, input: SessionInput, item: Member, version: string) {
  const { session_ref, system_ref, now } = input;
  const intent = version_intent.parse(JSON.parse(item.intent_json));
  db.prepare(`INSERT INTO system_versions (id,system_id,revision,schema_version,definition_json,applicability_json,approval_item_id,created_at)
    SELECT ?,?,coalesce(max(revision),0)+1,1,?,?,?,? FROM system_versions WHERE system_id=?`)
    .run(version, system_ref, JSON.stringify(intent.content), JSON.stringify(intent.applicability), item.id, now, system_ref);
  db.prepare("UPDATE trading_systems SET status='active',updated_at=? WHERE id=?").run(now, system_ref);
  db.prepare("UPDATE trading_sessions SET default_version_id=? WHERE id=?").run(version, session_ref);
  db.prepare(`INSERT INTO context_records (id,kind,session_id,scope_json,source,revision,content_json,schema_version,created_at)
    VALUES (?,'receipt',?,?,'core',1,?,1,?)`).run(randomUUID(), session_ref, JSON.stringify(intent.applicability),
      JSON.stringify({ version_ref: version, input_ref: input.input_ref, item_ref: item.id, change: intent.change }), now);
}

function get_session_confirmation_items(view: NonNullable<ReturnType<typeof get_proposal_view>>, command: SessionConfirmation) {
  const items = view.items.map(row => member.parse({ ...row, id: row.item_ref }));
  const first = items[0];
  if (!first) return;
  if (command.kind === "record_system_confirmation") {
    if (!isDeepStrictEqual(items.map(item => ({ kind: item.kind, item_ref: item.id })), command.args.items)) return;
  } else if (items.length !== 1 || command.args.item_refs[0] !== first.id
      || (command.kind === "record_timer_confirmation" ? first.kind !== "discussion_timer"
        : first.kind !== "account_bind" && first.kind !== "account_unbind")) return;
  return items;
}

export function get_session_approval_status(db: DatabaseSync, input: ApprovalContext, view_ref: string) {
  const view = get_proposal_view(db, input.session_ref, view_ref);
  if (!view?.current) return;
  const command = session_confirmation.safeParse(view.display.approve);
  if (!command.success || command.data.args.view_ref !== view_ref || command.data.args.decision !== "approve") return;
  const items = get_session_confirmation_items(view, command.data);
  if (!items?.length || !items.every(is_undecided)) return;
  const card_deadline = z.int().positive().safeParse(view.calculation_basis.expires_at).data;
  if (command.data.kind === "record_timer_confirmation") {
    const intent = stored_timer_intent.parse(JSON.parse(items[0]!.intent_json));
    if (!has_current_discussion_target(db, input, intent)) return;
    const deadline_at_ms = Math.min(card_deadline ?? intent.due_at_ms, intent.due_at_ms);
    return { expired: input.now >= deadline_at_ms, deadline_at_ms };
  }
  if (card_deadline !== undefined && input.now >= card_deadline) return;
  if ("state" in get_session_approval(db, input, items, command.data)) return;
  return { expired: false, deadline_at_ms: card_deadline };
}

export function record_session_confirmation(db: DatabaseSync, input: SessionInput, command: SessionConfirmation): SessionResult {
  const { view_ref, decision } = command.args;
  const { session_ref } = input;
  const invalid = refuse_session_command("invalid_selection", "请选择本会话中的完整原展示。");
  const view = get_proposal_view(db, session_ref, view_ref);
  if (!view) return invalid;
  if (view.calculation_basis.expires_at !== undefined) {
    if (input.channel !== "telegram" || !db.prepare(`SELECT 1 FROM inbox_events e JOIN inbox_events original
      ON original.id=? AND original.scope_id=e.scope_id AND original.source=e.source AND original.principal_json=e.principal_json
      WHERE e.id=? AND e.kind='user_callback' AND e.payload_json->>'$.operation.kind'='button'
        AND e.payload_json->>'$.operation.view_ref'=? AND e.payload_json->>'$.operation.decision'=?`)
      .get(view.calculation_basis.input_ref, input.input_ref, view_ref, decision)) return invalid;
    if (input.now >= view.calculation_basis.expires_at) {
      return refuse_session_command("expired", "确认卡已过期，请告诉我是否重新出卡。");
    }
  }
  const { proposal_ref: proposal_id } = view;
  const original = session_confirmation.safeParse(view.display.approve);
  if (!original.success || !isDeepStrictEqual(original.data, { kind: command.kind, args: { ...command.args, decision: "approve" } })) return invalid;
  const items = get_session_confirmation_items(view, command);
  if (!items) return invalid;
  const decision_ref = randomUUID();
  const result = { ...(view.current ? evaluate_decision(db, input, items, command, decision_ref, proposal_id)
    : refuse_session_command("stale_view", "这张卡已被替换，请用最新的确认卡。")), decision_ref };
  const item_refs = items.map(item => item.id);
  record_proposal_decision(db, input, { view_ref, decision, item_refs }, proposal_id, item_refs, result);
  if (result.state === "refused") return result;
  db.prepare("UPDATE proposals SET status=? WHERE id=?").run(decision === "defer" ? "deferred" : "decided", proposal_id);
  for (const item of items) {
    if (decision !== "approve") {
      db.prepare("UPDATE proposal_items SET status=? WHERE id=?").run(result.state, item.id);
      continue;
    }
    db.prepare(`UPDATE proposal_items SET approval_decision_id=?,approved_view_id=?,status=?,execution_json=? WHERE id=?`)
      .run(decision_ref, view_ref, result.state === "closing" ? "executing" : "completed", JSON.stringify(result), item.id);
    if (result.state === "confirmed" && result.version_ref && item.kind === "system_version") {
      apply_system_version(db, input, item, result.version_ref);
    } else if (result.state === "scheduled") {
      schedule_discussion(db, input, result.watch_ref, proposal_id, item.id, item.intent_json);
    } else if (result.state === "active" || result.state === "closing") {
      apply_binding_decision(db, input, item.id, binding_intent.parse(JSON.parse(item.intent_json)), result);
    }
  }
  return result;
}

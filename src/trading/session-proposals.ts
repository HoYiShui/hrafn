import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { binding_account, demo_account, refuse_session_command, session_confirmation, system_content,
  type SessionConfirmation, type SessionDraft, type SessionInput, type SessionResult } from "../contracts/session.js";
import { timer_intent } from "../contracts/watch.js";
import { can_schedule_discussion, schedule_discussion } from "../watch/timer.js";
import { get_text_barrier } from "../runtime/session-text.js";
import { apply_binding_decision, binding_intent, get_binding_refusal, get_binding_snapshot, has_binding_account } from "./bindings.js";

const version_intent = z.object({ system_ref: z.uuid(), content: system_content,
  change: z.discriminatedUnion("kind", [z.object({ kind: z.literal("initial") }),
    z.object({ kind: z.literal("upgrade"), previous_version_ref: z.uuid(), completed_episode_refs: z.array(z.uuid()).min(1) })]),
  applicability: z.object({ kind: z.literal("future_episodes") }) });
const member = z.object({ id: z.uuid(), kind: z.enum(["system_version", "arrangement", "account_bind", "account_unbind", "discussion_timer"]),
  account_id: z.string().nullable(), intent_json: z.string(), status: z.string() });
const view_row = z.object({ proposal_id: z.uuid(), display_json: z.string() });

type Member = z.infer<typeof member>;
type DraftItem = { kind: Member["kind"]; intent: object; account?: string };

function has_completed_episodes(db: DatabaseSync, session: string, refs: string[]) {
  return refs.every(id => db.prepare("SELECT 1 FROM trading_episodes WHERE id=? AND session_id=? AND status='ended'").get(id, session));
}

export function present_session_proposal(db: DatabaseSync, input: SessionInput, draft: SessionDraft): SessionResult {
  const { system_ref, session_ref, version_ref, now } = input;
  const items: DraftItem[] = [];
  const lines = [`Session ${session_ref}`];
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
      lines.push(version_ref ? `升级 ${version_ref}，依据 ${refs?.join(", ")}` : "首次确认系统",
        `交易逻辑　${content.trading_logic}`, `进出条件　${content.entry_exit_conditions}`,
        `仓位管理　${content.position_management}`, "仅适用于后续轮次。");
    }
    if (draft.arrangement) {
      const { judgment, capital, risk } = draft.arrangement;
      items.push({ kind: "arrangement", intent: { ...draft.arrangement, scope: { kind: "session", session_ref } } });
      lines.push(`本次判断　${judgment}`, `资金　${capital}`, `风险　${risk}`);
    }
  } else if (draft.kind === "discussion_timer") {
    const { kind, ...intent } = draft;
    if (!can_schedule_discussion(db, input, intent)) {
      return refuse_session_command("invalid_timer", "请选择本会话仍暂缓的提案和未来时刻，已有复议请先取消。");
    }
    items.push({ kind, intent: { ...intent, system_version_ref: version_ref } });
    lines.push(`复议暂缓提案 ${intent.proposal_ref}，仅重开讨论。`, intent.purpose,
      `${new Date(intent.due_at_ms).toISOString()}（${intent.time_zone} 当地时间 ${new Date(intent.due_at_ms).toLocaleString("zh-CN", { timeZone: intent.time_zone })}）`);
  } else {
    const account = draft.kind === "account_bind" ? draft.account_ref : db.prepare(`SELECT account_id FROM account_bindings
      WHERE session_id=? AND id=? AND status='active'`).get(session_ref, draft.binding_ref)?.account_id;
    if (typeof account !== "string" || !has_binding_account(db, account)) {
      return refuse_session_command("invalid_binding", "未找到本会话的有效账户或绑定。");
    }
    const snapshot = get_binding_snapshot(db, account, session_ref);
    if (draft.kind === "account_bind" && !demo_account.safeParse(account).success) {
      items.push({ kind: draft.kind, account, intent: { action: "bind", account_ref: account, snapshot } });
      lines.push(`绑定只读账户 ${account}，当前代次 ${snapshot.account_generation}。`,
        "持仓和挂单尚未核实，可能影响可用资金与风险。绑定不授予读取权限或交易批准。",
        "保留已有持仓与挂单，不清仓、不撤单。空仓不会自动解绑。");
      if (snapshot.account_owner || snapshot.session_owner) lines.push("已有占用。释放后请重新选择，本次请求不会自动生效。");
    } else if (draft.kind === "account_bind") {
      const observation = db.prepare(`SELECT id,observed_at,json_array_length(content_json,'$.positions') positions,
        json_array_length(content_json,'$.open_orders') orders FROM context_records
        WHERE account_id=? AND kind='observation' AND source='synthetic' ORDER BY rowid DESC LIMIT 1`).get(account);
      if (!observation) return refuse_session_command("missing_snapshot", "缺少合成账户快照。");
      items.push({ kind: draft.kind, account, intent: { action: "bind", account_ref: account, snapshot, observation_ref: observation.id } });
      lines.push(`绑定合成账户 ${account}，当前代次 ${snapshot.account_generation}。`,
        `合成数据采集于 ${new Date(z.int().parse(observation.observed_at)).toISOString()}，持仓 ${observation.positions} 项，挂单 ${observation.orders} 项。`,
        observation.positions === 0 && observation.orders === 0 ? "合成快照为空。空仓不会自动解绑。"
          : "合成快照有持仓和挂单，会影响可用资金与风险。保留原状，不清仓、不撤单、不继承批准。");
      if (snapshot.account_owner || snapshot.session_owner) lines.push("已有占用。释放后请重新选择，本次请求不会自动生效。");
    } else {
      items.push({ kind: draft.kind, account, intent: { action: "unbind", binding_ref: draft.binding_ref, snapshot } });
      lines.push(`解除 ${account} 第 ${snapshot.account_generation} 代绑定 ${draft.binding_ref}。`,
        "关闭新入场，等待本地执行和重试退出。保留持仓、挂单、未决结果与核对责任，不迁移批准。");
    }
  }
  const proposal = randomUUID();
  const view_ref = randomUUID();
  db.prepare("INSERT INTO proposals (id,session_id,status,created_at) VALUES (?,?,'presented',?)").run(proposal, session_ref, now);
  const members = items.map(({ kind, intent, account }) => {
    const item_ref = randomUUID();
    db.prepare(`INSERT INTO proposal_items (id,proposal_id,session_id,system_id,account_id,kind,intent_json,schema_version,status,created_at)
      VALUES (?,?,?,?,?,?,?,1,'proposed',?)`).run(item_ref, proposal, session_ref, system_ref, account ?? null, kind, JSON.stringify(intent), now);
    return { kind, item_ref };
  });
  const approve = session_confirmation.parse(draft.kind === "system_version" || draft.kind === "arrangement"
    ? { kind: "record_system_confirmation", args: { view_ref, decision: "approve", items: members } }
    : { kind: draft.kind === "discussion_timer" ? "record_timer_confirmation" : "record_binding_confirmation", args: { view_ref, decision: "approve", item_refs: members.map(item => item.item_ref) } });
  lines.push("仅确认本展示全部内容，不授权交易。", `展示 ${view_ref}`);
  const display = { state: "presented", text: lines.join("\n"), approve } as const;
  db.prepare(`INSERT INTO proposal_views (id,proposal_id,session_id,revision,display_json,calculation_basis_json,
    replacement_map_json,schema_version,created_at) VALUES (?,?,?,1,?,?,'[]',1,?)`)
    .run(view_ref, proposal, session_ref, JSON.stringify(display), JSON.stringify({ input_ref: input.input_ref }), now);
  members.forEach(({ item_ref }, index) => db.prepare(`INSERT INTO proposal_view_items
    (view_id,item_id,proposal_id,session_id,ordinal) VALUES (?,?,?,?,?)`).run(view_ref, item_ref, proposal, session_ref, index));
  db.prepare("UPDATE proposal_views SET sealed_at=? WHERE id=?").run(now, view_ref);
  return display;
}

function evaluate_decision(db: DatabaseSync, input: SessionInput, items: Member[], command: SessionConfirmation,
  decision_ref: string, proposal_ref: string): SessionResult {
  const { session_ref } = input;
  if (items.some(item => item.status !== "proposed" && item.status !== "deferred")) {
    const hint = input.channel === "telegram" && command.kind === "record_binding_confirmation"
      ? "发送 /binding 查看本话题当前绑定和解绑方式。" : "";
    return refuse_session_command("already_decided", `本展示已处理。${hint}`);
  }
  const barrier = get_text_barrier(db, input);
  if (barrier) return barrier;
  if (command.args.decision === "reject") return { state: "rejected", proposal_ref, text: "已拒绝。", decision_ref };
  if (command.args.decision === "defer") return { state: "deferred", proposal_ref, text: `已暂缓提案 ${proposal_ref}，未批准。复议时间需另行确认。`, decision_ref };
  if (command.kind === "record_system_confirmation") {
    const version = items.find(item => item.kind === "system_version");
    if (!version) return { state: "confirmed", decision_ref, version_ref: null, text: "已记录本次安排，未授权交易。" };
    const { change, system_ref } = version_intent.parse(JSON.parse(version.intent_json));
    if (system_ref !== input.system_ref || (change.kind === "initial" ? input.version_ref !== null
      : change.previous_version_ref !== input.version_ref || !has_completed_episodes(db, session_ref, change.completed_episode_refs))) {
      return refuse_session_command("version_changed", "系统版本或依据已变化，请重新展示。");
    }
    const version_ref = randomUUID();
    return { state: "confirmed", decision_ref, version_ref, text: `已确认系统版本 ${version_ref}，适用于后续轮次，未授权交易。` };
  }
  const item = items[0];
  if (!item) throw new Error("Missing proposal item");
  if (command.kind === "record_timer_confirmation") {
    const intent = timer_intent.extend({ system_version_ref: z.uuid() }).parse(JSON.parse(item.intent_json));
    if (intent.system_version_ref !== input.version_ref || !can_schedule_discussion(db, input, intent)) {
      return refuse_session_command("invalid_timer", "时刻、系统版本或暂缓状态已变化，请重新展示。");
    }
    const watch_ref = randomUUID();
    return { state: "scheduled", decision_ref, watch_ref, revision: 1,
      text: `已确认复议 ${watch_ref}，第 1 版。到期只重开讨论，不批准交易。` };
  }
  const account = binding_account.parse(item.account_id);
  const intent = binding_intent.parse(JSON.parse(item.intent_json));
  const refusal = get_binding_refusal(db, session_ref, account, intent);
  if (refusal) return refusal;
  const generation = intent.snapshot.account_generation;
  if (intent.action === "unbind") return { state: "closing", binding_ref: intent.binding_ref, generation, decision_ref,
    text: `解绑处理中，${account} 第 ${generation} 代仍占用。` };
  const binding_ref = randomUUID();
  return { state: "active", binding_ref, generation: generation + 1, decision_ref,
    text: `Session ${session_ref} 已独占 ${account} 第 ${generation + 1} 代，绑定 ${binding_ref}。未授权交易。` };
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

export function record_session_confirmation(db: DatabaseSync, input: SessionInput, command: SessionConfirmation): SessionResult {
  const { view_ref, decision } = command.args;
  const { session_ref, input_ref, now } = input;
  const invalid = refuse_session_command("invalid_selection", "请选择本会话中的完整原展示。");
  const view = view_row.safeParse(db.prepare(`SELECT proposal_id,display_json FROM proposal_views
    WHERE id=? AND session_id=? AND sealed_at IS NOT NULL`).get(view_ref, session_ref));
  if (!view.success) return invalid;
  const { proposal_id, display_json } = view.data;
  const original = session_confirmation.safeParse(JSON.parse(display_json).approve);
  if (!original.success || !isDeepStrictEqual(original.data, { kind: command.kind, args: { ...command.args, decision: "approve" } })) return invalid;
  const items = db.prepare(`SELECT i.id,i.kind,i.status,i.account_id,i.intent_json FROM proposal_view_items m
    JOIN proposal_items i ON i.id=m.item_id WHERE m.view_id=? ORDER BY m.ordinal`).all(view_ref).map(row => member.parse(row));
  const first = items[0];
  if (!first) return invalid;
  if (command.kind === "record_system_confirmation") {
    if (!isDeepStrictEqual(items.map(item => ({ kind: item.kind, item_ref: item.id })), command.args.items)) return invalid;
  } else if (items.length !== 1 || command.args.item_refs[0] !== first.id
      || (command.kind === "record_timer_confirmation" ? first.kind !== "discussion_timer"
        : first.kind !== "account_bind" && first.kind !== "account_unbind")) return invalid;
  const decision_ref = randomUUID();
  const result = { ...evaluate_decision(db, input, items, command, decision_ref, proposal_id), decision_ref };
  db.prepare(`INSERT INTO proposal_decisions (id,request_id,view_id,proposal_id,session_id,input_id,action,outcome,
    selection_count,first_selected_item_id,principal_json,result_json,schema_version,created_at)
    SELECT ?,json_array(source,source_event_id),?,?,?,id,?,?,?,?,principal_json,?,1,? FROM inbox_events WHERE id=?`)
    .run(decision_ref, view_ref, proposal_id, session_ref, decision, result.state === "refused" ? "rejected" : "accepted",
      items.length, first.id, JSON.stringify(result), now, input_ref);
  items.forEach((item, index) => db.prepare(`INSERT INTO proposal_decision_items
    (decision_id,view_id,item_id,proposal_id,session_id,ordinal,selection_count) VALUES (?,?,?,?,?,?,?)`)
    .run(decision_ref, view_ref, item.id, proposal_id, session_ref, index, items.length));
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

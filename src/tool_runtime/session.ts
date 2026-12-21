import { testnet_grants } from "../contracts/hl-testnet.js";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { api_principal, request_id } from "../adapters/http/protocol.js";
import { telegram_target, telegram_user_id } from "../adapters/telegram/protocol.js";
import { get_recap_command_receipt, read_session_recap } from "../context/active-recap.js";
import { record_discussion, memory_operations } from "../context/discussion.js";
import { record_evidence } from "../context/evidence.js";
import { fact_operations } from "../context/facts.js";
import { get_session_history, get_session_history_page } from "../context/session.js";
import { create_session, decision, demo_account, refuse_session_command, session_command, session_confirmation,
  type Session, type SessionInput, type SessionResult } from "../contracts/session.js";
import { mark_scope, mark_signal } from "../contracts/watch.js";
import { finish_idle_session_driver } from "../runtime/ingress.js";
import { close_session_text } from "../runtime/session-text.js";
import { define_operation } from "../store/db-operation.js";
import { can_accept_telegram, get_telegram_permission } from "../store/telegram-config.js";
import { replay_session_mark } from "../watch/replay.js";
import { watch_operations } from "../watch/events.js";
import { order_confirmation, order_view_request } from "../contracts/order-proposals.js";
import { invalidate_orders_for_unbinding, present_order_proposal, read_http_proposal_view, record_order_confirmation,
  replace_order_proposal_items } from "../trading/order-proposals.js";
import { enqueue_proposal_message, get_delivered_topic_proposal } from "../trading/proposal-views.js";
import { apply_watch_command, registration_operations } from "../watch/lifecycle.js";
import { account_read_operations } from "../trading/account-read.js";
import { binding_identity, get_topic_binding_status, has_demo_account, list_closing_bindings, release_binding } from "../trading/bindings.js";
import { present_session_proposal, record_session_confirmation } from "../trading/session-proposals.js";

import { conversation_operations } from "./conversation.js";
import { get_order_display_target, session_target } from "./order-proposals.js";

const origin = z.discriminatedUnion("channel", [z.strictObject({ channel: z.literal("http") }),
  z.strictObject({ channel: z.literal("telegram"), source: z.string().regex(/^telegram:[1-9]\d*$/), user_id: telegram_user_id,
    target: telegram_target.refine(target => target.topic.kind === "topic"), raw: z.string() })]);
const operation = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("create"), args: create_session }),
  z.strictObject({ kind: z.literal("command"), session_ref: z.uuid(), command: session_command }),
  z.strictObject({ kind: z.literal("binding_status"), session_ref: z.uuid() }),
  z.strictObject({ kind: z.literal("invalid"), session_ref: z.uuid() }),
  z.strictObject({ kind: z.literal("invalid_watch"), session_ref: z.uuid() }),
  z.strictObject({ kind: z.literal("invalid_discussion"), session_ref: z.uuid() }),
  z.strictObject({ kind: z.literal("invalid_recap"), session_ref: z.uuid() }),
  z.strictObject({ kind: z.literal("button"), session_ref: z.uuid(), view_ref: z.uuid(), decision,
    message_id: z.int().positive(), ordinal: z.int().min(1).max(8).optional() }),
  z.strictObject({ kind: z.literal("order_selection"), session_ref: z.uuid(), decision,
    message_id: z.int().positive(), ordinals: z.array(z.int().min(1).max(8)).min(1).max(8)
      .refine(values => new Set(values).size === values.length) }),
]);
const request = z.strictObject({ origin, operation, request_id, now: z.int().nonnegative() });
const session = z.object({ session_ref: z.uuid(), scope_ref: z.uuid(), system_ref: z.uuid(), version_ref: z.uuid().nullable() });
const named_session = session.extend({ name: z.string() });
type Target = z.infer<typeof session_target>;
export type SessionRequest = z.input<typeof request>;

function start_session(db: DatabaseSync, name: string, route: Target, now: number): Session {
  const system_ref = randomUUID();
  const session_ref = randomUUID();
  const scope_ref = randomUUID();
  db.prepare("INSERT INTO trading_systems (id,name,status,created_at,updated_at) VALUES (?,?,'draft',?,?)")
    .run(system_ref, name, now, now);
  db.prepare(`INSERT INTO trading_sessions (id,system_id,status,route_json,schema_version,created_at)
    VALUES (?,?,'active',?,1,?)`).run(session_ref, system_ref, JSON.stringify(route), now);
  db.prepare("INSERT INTO conversation_scopes (id,kind,session_id,created_at) VALUES (?,'session',?,?)")
    .run(scope_ref, session_ref, now);
  for (const account of demo_account.options) {
    db.prepare(`INSERT INTO accounts (id,exchange,network,external_account_id,credential_config_ref,
      capabilities_json,read_authorization_json,schema_version,created_at)
      VALUES (?,'backpack','synthetic',?,'disabled','{}','{}',1,?) ON CONFLICT DO NOTHING`).run(account, account, now);
    if (!has_demo_account(db, account)) throw new Error("Synthetic account identity collision");
    const facts = account === "demo-open" ? { positions: [{ market: "DEMO", quantity: "1" }],
      open_orders: [{ market: "DEMO", quantity: "0.25" }] } : { positions: [], open_orders: [] };
    db.prepare(`INSERT INTO context_records (id,kind,account_id,scope_json,source,revision,content_json,schema_version,observed_at,created_at)
      SELECT ?,'observation',?,'{}','synthetic',1,?,1,?,? WHERE NOT EXISTS (SELECT 1 FROM context_records
        WHERE account_id=? AND source='synthetic' AND kind='observation')`)
      .run(randomUUID(), account, JSON.stringify(facts), now, now, account);
  }
  return { system_ref, session_ref, scope_ref, version_ref: null };
}

function get_active_session_for_topic(db: DatabaseSync, route: Target) {
  if (route.channel !== "telegram" || route.topic.kind !== "topic") return null;
  const row = db.prepare(`SELECT s.id session_ref,c.id scope_ref,s.system_id system_ref,s.default_version_id version_ref,t.name
    FROM trading_sessions s JOIN conversation_scopes c ON c.session_id=s.id JOIN trading_systems t ON t.id=s.system_id
    WHERE s.status='active' AND json_extract(s.route_json,'$.channel')='telegram' AND json_extract(s.route_json,'$.chat_id')=?
      AND json_extract(s.route_json,'$.topic.kind')='topic' AND json_extract(s.route_json,'$.topic.topic_id')=?`)
    .get(route.chat_id, route.topic.topic_id);
  return row ? named_session.parse(row) : null;
}

function get_active_session(db: DatabaseSync, session_ref: string, route: Target) {
  const row = db.prepare(`SELECT s.id session_ref,s.route_json,c.id scope_ref,s.system_id system_ref,s.default_version_id version_ref
    FROM trading_sessions s JOIN conversation_scopes c ON c.session_id=s.id JOIN trading_systems t ON t.id=s.system_id
    WHERE s.id=? AND s.status='active' AND t.status<>'archived'`).get(session_ref);
  if (!row || (route.channel === "telegram" && row.route_json !== JSON.stringify(route))) return null;
  return session.parse(row);
}

function enqueue_session_reply(db: DatabaseSync, scope: string, destination: Target, key: string, now: number,
  text: string, view_ref?: string) {
  const http = destination.channel === "http";
  const id = randomUUID();
  db.prepare(`INSERT INTO outbox_messages (id,scope_id,view_id,dedupe_key,target_snapshot_json,content_json,
    schema_version,status,next_attempt_at,created_at,finished_at,delivery_result_json) VALUES (?,?,?,?,?,?,1,?,?,?,?,?)`)
    .run(id, scope, view_ref ?? null, key, JSON.stringify(destination), JSON.stringify({ text, session_view: view_ref }),
      http ? "sent" : "queued", now, now, http ? now : null, http ? JSON.stringify({ kind: "api_available" }) : null);
  return id;
}

function apply_session_command(db: DatabaseSync, input: SessionInput, action: z.output<typeof operation>,
  route: Target, source: string): SessionResult | ReturnType<typeof get_topic_binding_status> | ReturnType<typeof replay_session_mark> {
  if (action.kind === "binding_status") return get_topic_binding_status(db, input.session_ref);
  if (action.kind === "create") {
    const hint = route.channel === "telegram" ? "\n发送 /bind 账户编号 绑定已接入的账户，或发送 /bind demo-open 或 /bind demo-empty 体验模拟账户。发送 /binding 查看当前绑定和解绑方式。" : "";
    return { state: "created", text: `已建立 ${action.args.name}，Session ${input.session_ref}。\n可先确认系统。请选择要绑定的账户并单独确认。绑定本身不授权交易。${hint}` };
  }
  if (action.kind === "invalid") return refuse_session_command("invalid_command", "格式有误，请检查 /system、/bind、/unbind 或 /withdraw 的参数。用 /binding 查询本话题，无需参数。放弃误发文本须指定一个输入编号。");
  if (action.kind === "invalid_recap") return refuse_session_command("invalid_command",
    "请发送 /recap 查看最近已结束轮次，或在 /recap 后附上 1 至 10 个不同的轮次 UUID，以空格分隔。");
  if (action.kind === "invalid_discussion") return refuse_session_command("invalid_command",
    "未记录观点。请发送 /discuss 正文，或 /discuss 提醒编号 正文。正文限单行 1 至 300 字。");
  if (action.kind === "invalid_watch") return refuse_session_command("invalid_watch",
    `未登记，请检查 /watch 的 JSON。${mark_scope}。trigger 使用 {"kind":"mark_replay","signal":"${mark_signal}"}，省略 condition。其他来源可选 unsupported，按时复查可选 review。`);
  if (action.kind === "button" || action.kind === "order_selection") {
    const row = get_delivered_topic_proposal(db, { scope_ref: input.scope_ref, source, remote_id: String(action.message_id),
      target_json: JSON.stringify(route) });
    if (route.channel !== "telegram" || row?.kind !== "original" || (action.kind === "button" && row.view_ref !== action.view_ref)) {
      return refuse_session_command("invalid_display", "请使用本话题中已送达的原展示。");
    }
    const original = JSON.parse(row.display_json).approve;
    const order = order_confirmation.safeParse(original);
    const ordinals = action.kind === "order_selection" ? action.ordinals : action.ordinal === undefined ? [] : [action.ordinal];
    if (order.success) {
      const refs = order.data.args.item_refs;
      const selected = ordinals.length ? ordinals.map(ordinal => refs[ordinal - 1]) : refs;
      if (!selected.every(ref => ref !== undefined)) return refuse_session_command("invalid_selection", "请选择原展示中的项。");
      return record_order_confirmation(db, input, { view_ref: row.view_ref, item_refs: selected, decision: action.decision });
    }
    if (ordinals.length) return refuse_session_command("invalid_selection", "该展示不支持按项选择。");
    const command = session_confirmation.parse(original);
    command.args.decision = action.decision;
    return record_session_confirmation(db, input, command);
  }
  const { command } = action;
  if (command.kind === "read_recap") return read_session_recap(db, input, command);
  if (command.kind === "withdraw_text" || command.kind === "finish_text") {
    return close_session_text(db, input, command.input_ref, command.kind);
  }
  if (command.kind === "record_binding_confirmation" || command.kind === "record_system_confirmation"
    || command.kind === "record_timer_confirmation") {
    if (route.channel !== "http") return refuse_session_command("button_required", "请使用原展示按钮。");
    return record_session_confirmation(db, input, command);
  }
  if (command.kind === "order") return present_order_proposal(db, input, command.items);
  if (command.kind === "replace_proposal_items") return replace_order_proposal_items(db, input, command.args);
  if (command.kind === "record_order_confirmation") {
    if (route.channel !== "http") return refuse_session_command("button_required", "请使用原展示按钮。");
    return record_order_confirmation(db, input, command.args);
  }
  if (command.kind === "replay_mark") return replay_session_mark(db, input, command);
  if (command.kind === "record_evidence") return record_evidence(db, input, command.args);
  if (command.kind === "discuss") return record_discussion(db, input, command);
  if ("args" in command || command.kind === "list_watches") return apply_watch_command(db, input, command);
  return present_session_proposal(db, input, command);
}

export const session_operations = {
  ...conversation_operations,
  ...account_read_operations,
  ...fact_operations,
  ...registration_operations,
  ...watch_operations,
  ...memory_operations,
  get_session_history,
  get_session_history_page,
  get_proposal_view: define_operation("read", order_view_request.extend({ simulate: z.boolean().optional(), testnet: testnet_grants.optional() }),
    read_http_proposal_view),
  record_session_command: define_operation("write", request.extend({ simulate: z.boolean().optional(), testnet: testnet_grants.optional() }), (db, args) => {
    const { origin, operation, request_id, now } = args;
    if (origin.channel === "telegram" && (!can_accept_telegram(db, origin.source, origin.target.chat_id, origin.user_id)
        || (operation.kind === "create" && get_telegram_permission(db)))) return { kind: "not_found" } as const;
    const source = origin.channel === "http" ? "http" : origin.source;
    const route = origin.channel === "http" ? origin : origin.target;
    const principal = origin.channel === "http" ? api_principal : { kind: "user", id: origin.user_id };
    const payload = JSON.stringify({ operation, target: route, raw: origin.channel === "telegram" ? origin.raw : undefined });
    const user = JSON.stringify(principal);
    const prior = db.prepare(`SELECT id,payload_json,principal_json,processing_json FROM inbox_events
      WHERE source=? AND source_event_id=?`).get(source, request_id);
    if (prior) {
      if (prior.payload_json !== payload || prior.principal_json !== user || typeof prior.processing_json !== "string") {
        return { kind: "conflict" } as const;
      }
      const recap = get_recap_command_receipt(db, z.uuid().parse(prior.id));
      if (recap === null) return { kind: "not_found" } as const;
      return { kind: "receipt", json: recap === undefined ? prior.processing_json : JSON.stringify(recap) } as const;
    }
    const existing = operation.kind === "create" ? get_active_session_for_topic(db, route) : null;
    const active = operation.kind === "create" ? existing ?? start_session(db, operation.args.name, route, now)
      : get_active_session(db, operation.session_ref, route);
    if (!active) return { kind: "not_found" } as const;
    const input_ref = randomUUID();
    const row = db.prepare(`INSERT INTO inbox_events (id,scope_id,source,source_event_id,kind,seq,payload_json,
      principal_json,schema_version,received_at,semantic_status) VALUES (?,?,?,?,?,
      (SELECT coalesce(max(seq),0)+1 FROM inbox_events WHERE scope_id=?),?,?,1,?,'pending') RETURNING seq`)
      .get(input_ref, active.scope_ref, source, request_id, operation.kind === "button" || (operation.kind === "command"
        && "args" in operation.command && "decision" in operation.command.args) ? "user_callback" : "user_message", active.scope_ref, payload, user, now);
    const input = { ...active, input_ref, now, channel: origin.channel, seq: z.int().parse(row?.seq), simulate: args.simulate === true, testnet: args.testnet };
    const result = existing
      ? refuse_session_command("session_exists", `本话题已存在 Session：${existing.name}（${existing.session_ref}）。发送 /binding 查看当前绑定和解绑方式。`)
      : apply_session_command(db, input, operation, route, source);
    if (result.state === "closing") invalidate_orders_for_unbinding(db, result.binding_ref, active.session_ref, now);
    const order = result.state === "presented" && result.approve.kind === "record_order_confirmation" ? result.approve.args : null;
    const destination = order ? get_order_display_target(db, active.session_ref) : route;
    const message_ref = enqueue_proposal_message(db, input, destination, `${route.channel}:reply:${input_ref}`, result.text,
      result.state === "presented" ? result.approve.args.view_ref : undefined,
      order?.item_refs.map((_, index) => String(index + 1)));
    const json = JSON.stringify({ kind: "session_command", message_ref, result: { session_ref: active.session_ref,
      system_ref: active.system_ref, input_ref, ...result } });
    db.prepare("UPDATE inbox_events SET semantic_status='processed',processed_at=?,processing_json=? WHERE id=?")
      .run(now, json, input_ref);
    if (operation.kind !== "invalid_recap" && !(operation.kind === "command" && operation.command.kind === "read_recap")) {
      finish_idle_session_driver(db, active.scope_ref, now);
    }
    return { kind: "receipt", json } as const;
  }),
  list_closing_bindings: define_operation("read", z.undefined(), list_closing_bindings),
  admit_binding_work: define_operation("write", binding_identity, (db, binding) => !!db.prepare(`SELECT 1 FROM account_bindings b
    JOIN trading_sessions s ON s.id=b.session_id AND s.status='active'
    JOIN proposal_items i ON i.id=b.approval_item_id AND i.kind='account_bind' AND i.status='completed'
    JOIN proposal_decisions d ON d.id=i.approval_decision_id AND d.outcome='accepted' AND d.action='approve'
    WHERE b.id=? AND b.session_id=? AND b.account_id=? AND b.binding_generation=? AND b.status='active'`)
    .get(binding.binding_ref, binding.session_ref, binding.account_ref, binding.generation)),
  release_binding: define_operation("write", z.strictObject({ binding: binding_identity, exited: z.int().nonnegative(),
    instance: z.uuid(), now: z.int() }), (db, { binding, exited, instance, now }) => {
    const result = release_binding(db, binding, exited, instance, now);
    if (!result) return null;
    const route = session_target.parse(JSON.parse(result.payload_json).target);
    return enqueue_session_reply(db, result.scope_ref, route, `binding:closed:${result.item}`, result.at,
      `已释放 ${binding.account_ref} 第 ${binding.generation} 代绑定 ${binding.binding_ref}。持仓和挂单保留，重新绑定需要另行确认。`);
  }),
};

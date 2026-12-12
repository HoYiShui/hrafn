import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { order_intent, order_publication, order_receipt, type OrderIntentFields, type OrderReplacement,
  type OrderSelection } from "../contracts/order-proposals.js";
import { refuse_session_command, type SessionInput } from "../contracts/session.js";
import { decimal } from "../contracts/facts.js";
import { parse_timestamp_ms } from "../contracts/parsers.js";
import { get_text_barrier } from "../runtime/session-text.js";
import { has_demo_account } from "./bindings.js";
import { get_proposal_view, record_proposal_decision, seal_proposal_view } from "./proposal-views.js";

type Place = Extract<OrderIntentFields, { action: "place" }>;
type Quantity = Place["quantity"];
const order_basis = z.object({ item_ref: z.uuid(), generation: z.int().positive(), version_ref: z.uuid(),
  quantities: z.array(z.string()), cancellation: z.string().nullable() });
type OrderBasis = z.infer<typeof order_basis>;
type DisplayItem = OrderBasis & { intent: OrderIntentFields };
type NewItem = Omit<DisplayItem, "item_ref">;
const position = z.object({ market: z.string(), side: z.enum(["long", "short"]), quantity: decimal });
const positions = z.union([z.array(position), z.object({ value: z.array(position), kind: z.literal("known") })]);

function get_order_binding(db: DatabaseSync, input: SessionInput, intent: OrderIntentFields) {
  // HR-10 records orders for the two synthetic accounts. Configured accounts currently have read-only grants.
  if (!has_demo_account(db, intent.account_ref)) return;
  return db.prepare(`SELECT b.binding_generation generation FROM account_bindings b
    JOIN proposal_items i ON i.id=b.approval_item_id AND i.kind='account_bind' AND i.status='completed'
    JOIN proposal_decisions d ON d.id=i.approval_decision_id AND d.action='approve' AND d.outcome='accepted'
    WHERE b.session_id=? AND b.account_id=? AND b.id=? AND b.status='active' AND b.closed_at IS NULL`)
    .get(input.session_ref, intent.account_ref, intent.binding_ref);
}

function get_order_version(db: DatabaseSync, input: SessionInput) {
  const episode = db.prepare("SELECT pinned_version_id FROM trading_episodes WHERE session_id=? AND status='ongoing'")
    .get(input.session_ref);
  return episode ? z.uuid().parse(episode.pinned_version_id) : input.version_ref;
}

function get_quantity_basis(db: DatabaseSync, input: SessionInput, intent: Place, quantity: Quantity, generation: number) {
  if (quantity.kind === "absolute") return `${quantity.quantity} ${quantity.unit}`;
  const row = db.prepare(`SELECT content_json,observed_at FROM context_records r WHERE r.id=? AND r.revision=?
    AND r.kind='observation' AND r.account_id=? AND r.observed_at IS NOT NULL
    AND (r.session_id=? OR (r.session_id IS NULL AND r.source='synthetic'))
    AND NOT EXISTS (SELECT 1 FROM context_records n WHERE n.supersedes_id=r.id)
    AND (r.source='synthetic' OR (json_extract(r.scope_json,'$.binding_ref')=? AND json_extract(r.scope_json,'$.generation')=?))`)
    .get(quantity.basis.record_ref, quantity.basis.revision, intent.account_ref, input.session_ref, intent.binding_ref, generation);
  if (!row || typeof row.content_json !== "string") return;
  const timestamp = parse_timestamp_ms(row.observed_at);
  if (timestamp.kind !== "ok" || timestamp.value > input.now) return;
  const date = new Date(timestamp.value);
  if (Number.isNaN(date.getTime())) return;
  const facts = positions.safeParse(JSON.parse(row.content_json).positions);
  if (!facts.success) return;
  const observed = Array.isArray(facts.data) ? facts.data : facts.data.value;
  const matches = observed.filter(p => p.market === intent.market && p.side === (intent.side === "buy" ? "short" : "long"));
  const [entry] = matches;
  if (intent.position_effect !== "reduce" || matches.length !== 1 || !entry
    || entry.quantity.startsWith("-") || !/[1-9]/u.test(entry.quantity)) return;
  const { record_ref, revision } = quantity.basis;
  return `比例 ${quantity.ratio} × ${entry.side === "short" ? "空仓" : "多仓"} ${entry.quantity}（${record_ref} v${revision}，${date.toISOString()}）；${quantity.basis_description}；${quantity.rounding_policy}`;
}

function build_order_item(db: DatabaseSync, input: SessionInput, intent: OrderIntentFields): NewItem | null {
  const binding = get_order_binding(db, input, intent);
  const version_ref = get_order_version(db, input);
  if (!binding || !version_ref) return null;
  const generation = z.int().positive().parse(binding.generation);
  if (intent.action === "cancel") {
    const row = db.prepare(`SELECT exchange_namespace,quantity,price,status FROM orders
      WHERE id=? AND account_id=? AND origin_session_id=? AND status IN ('open','partially_filled')`)
      .get(intent.order_ref, intent.account_ref, input.session_ref);
    return row ? { intent, generation, version_ref, quantities: [],
      cancellation: `${row.exchange_namespace} 数量 ${row.quantity ?? "未知"} 价格 ${row.price ?? "未知"}（${row.status}）` } : null;
  }
  if (intent.system_version_ref !== version_ref) return null;
  const quantities = [];
  for (const value of [intent.quantity, ...intent.protections.map(p => p.quantity)]) {
    const basis = get_quantity_basis(db, input, intent, value, generation);
    if (basis === undefined) return null;
    quantities.push(basis);
  }
  return { intent, generation, version_ref, quantities, cancellation: null };
}

function render_order(item: DisplayItem, ordinal: number) {
  const { intent, generation, version_ref, quantities, item_ref } = item;
  const details = `${intent.account_ref} 第 ${generation} 代 · 绑定 ${intent.binding_ref}\n系统版本 ${version_ref} · 项 ${item_ref}`;
  if (intent.action === "cancel") return `${ordinal}. 撤销 ${item.cancellation} ${intent.order_ref}\n${details}\n理由 ${intent.reason}。剩余数量、资金与风险影响须核实。`;
  const { method } = intent;
  const execution = method.kind === "market" ? "市价" : method.kind === "limit" ? `限价 ${method.price} ${method.time_in_force}`
    : `触发 ${method.trigger_basis} ${method.trigger_price} → ${method.execution.kind === "market" ? "市价" : `限价 ${method.execution.price}`}`;
  const protection = intent.protections.map((p, i) => `${p.purpose === "take_profit" ? "止盈" : "止损"} ${p.trigger_basis} ${p.trigger_price} ${quantities[i + 1]}`);
  return `${ordinal}. ${intent.market} ${intent.side === "buy" ? "买入" : "卖出"}${intent.position_effect === "reduce" ? "减仓" : "增仓"} · ${execution}\n${details}\n数量 ${quantities[0]}\n保护 ${protection.join("；") || "未要求"}\n预期影响 ${intent.account_impact}。实际成交、资金与保证金影响未知。`;
}

function publish_order_view(db: DatabaseSync, input: SessionInput, proposal_ref: string, revision: number,
  items: DisplayItem[], replacement_map: readonly object[]) {
  const view_ref = randomUUID();
  const text = [`订单提案 ${proposal_ref} · 第 ${revision} 版`, ...items.map((item, i) => render_order(item, i + 1)),
    `展示 ${view_ref}。确认只登记待办。需多选时，回复本消息 /choose approve 1,3（按需填写项号）。`].join("\n\n");
  if (text.length > 4096) return refuse_session_command("display_too_large", "展示超过渠道限制，请分成较小的提案。");
  if (revision === 1) db.prepare("INSERT INTO proposals (id,session_id,status,created_at) VALUES (?,?,'presented',?)")
    .run(proposal_ref, input.session_ref, input.now);
  const item_refs = items.map(i => i.item_ref);
  const display = order_publication.parse({ state: "presented", text, proposal_ref, revision,
    approve: { kind: "record_order_confirmation", args: { view_ref, item_refs, decision: "approve" } } });
  const insert = db.prepare(`INSERT INTO proposal_items (id,proposal_id,session_id,system_id,pinned_version_id,account_id,kind,
    intent_json,schema_version,status,created_at) VALUES (?,?,?,?,?,?,'order',?,1,'proposed',?) ON CONFLICT(id) DO NOTHING`);
  const basis = items.map(({ intent, ...item }) => {
    insert.run(item.item_ref, proposal_ref, input.session_ref, input.system_ref, item.version_ref, intent.account_ref,
      JSON.stringify(intent), input.now);
    return item;
  });
  seal_proposal_view(db, input, proposal_ref, view_ref, revision, display, item_refs, { input_ref: input.input_ref, items: basis }, replacement_map);
  return display;
}

export function present_order_proposal(db: DatabaseSync, input: SessionInput, intents: OrderIntentFields[]) {
  const items = intents.map(intent => build_order_item(db, input, intent));
  if (!items.every(item => item !== null)) return refuse_session_command("invalid_order_basis", "账户授权、绑定、系统版本或计算依据不适用。");
  return publish_order_view(db, input, randomUUID(), 1, items.map(item => ({ ...item, item_ref: randomUUID() })), []);
}

function get_order_items(db: DatabaseSync, input: SessionInput, view_ref: string) {
  const view = get_proposal_view(db, input.session_ref, view_ref);
  if (!view || !view.items.every(item => item.kind === "order")) return null;
  const { items } = z.object({ items: z.array(order_basis) }).parse(view.calculation_basis);
  const by_item = new Map(items.map(item => [item.item_ref, item]));
  return { ...view, items: view.items.map(item => {
    const basis = order_basis.parse(by_item.get(item.item_ref));
    return { ...item, ...basis, intent: order_intent.parse(JSON.parse(item.intent_json)) };
  }) };
}

function has_order_attempt(db: DatabaseSync, item_ref: string) {
  return !!db.prepare("SELECT 1 FROM order_attempts WHERE item_id=?").get(item_ref);
}

function cancel_order_job(db: DatabaseSync, item_ref: string, now: number) {
  db.prepare(`UPDATE jobs SET status='cancelled',finished_at=max(created_at,?) WHERE item_id=? AND kind='submit_order' AND status='queued'`)
    .run(now, item_ref);
}

function update_order_proposal_status(db: DatabaseSync, proposal_ref: string, view_ref: string) {
  db.prepare(`UPDATE proposals SET status=CASE WHEN EXISTS (SELECT 1 FROM proposal_view_items m JOIN proposal_items i ON i.id=m.item_id
    WHERE m.view_id=? AND i.status='proposed') THEN 'presented' WHEN EXISTS (SELECT 1 FROM proposal_view_items m
    JOIN proposal_items i ON i.id=m.item_id WHERE m.view_id=? AND i.status='deferred') THEN 'deferred' ELSE 'decided' END WHERE id=?`)
    .run(view_ref, view_ref, proposal_ref);
}

export function replace_order_proposal_items(db: DatabaseSync, input: SessionInput, args: OrderReplacement) {
  const view = get_order_items(db, input, args.expected_view_ref);
  if (!view?.current || view.proposal_ref !== args.proposal_ref) return refuse_session_command("stale_view", "请重新读取当前展示。");
  const { retained_item_refs, replacements } = args;
  const old_refs = [...retained_item_refs, ...replacements.flatMap(group => group.old_item_refs)];
  const old_set = new Set(old_refs);
  if (old_set.size !== old_refs.length || old_set.size !== view.items.length || view.items.some(item => !old_set.has(item.item_ref))) {
    return refuse_session_command("invalid_replacement", "保留、替换及移除须各自独立，完整列出原展示项。");
  }
  const retained = new Set(retained_item_refs);
  const affected = view.items.filter(item => !retained.has(item.item_ref));
  if (affected.some(item => !["proposed", "deferred", "approved"].includes(item.status) || has_order_attempt(db, item.item_ref))) {
    return refuse_session_command("item_not_applicable", "已拒绝或进入发送流程的项不能修改。已发订单须另行确认撤单。");
  }
  const groups = replacements.map(group => ({ ...group,
    items: group.kind === "replace" ? group.new_items.map(intent => build_order_item(db, input, intent)) : [] }));
  if (groups.some(group => group.items.includes(null))) return refuse_session_command("invalid_order_basis", "替换项缺少有效账户或计算依据。");
  const added = groups.map(group => ({ ...group, items: group.items.flatMap(item => item ? [{ ...item, item_ref: randomUUID() }] : []) }));
  const group_by_first_item = new Map(added.map(group => [view.items.find(item => group.old_item_refs.includes(item.item_ref))?.item_ref,
    group.items]));
  const next = view.items.flatMap<DisplayItem>(item => retained.has(item.item_ref) ? [item] : group_by_first_item.get(item.item_ref) ?? []);
  if (next.length === 0 || next.length > 8) return refuse_session_command("invalid_replacement", "新展示须有 1 至 8 项。全部拒绝须明确确认拒绝。");
  const result = publish_order_view(db, input, view.proposal_ref, view.revision + 1, next,
    added.map(group => ({ kind: group.kind, old_item_refs: group.old_item_refs, new_item_refs: group.items.map(i => i.item_ref) })));
  if (result.state !== "presented") return result;
  const view_ref = result.approve.args.view_ref;
  for (const item of affected) {
    db.prepare("UPDATE proposal_items SET status='superseded',superseded_by_view_id=? WHERE id=?").run(view_ref, item.item_ref);
    cancel_order_job(db, item.item_ref, input.now);
  }
  update_order_proposal_status(db, view.proposal_ref, view_ref);
  return result;
}

export function record_order_confirmation(db: DatabaseSync, input: SessionInput, selection: OrderSelection,
  options: { refusal?: ReturnType<typeof refuse_session_command>; request_id?: string } = {}) {
  const { decision, view_ref } = selection;
  const view = get_order_items(db, input, view_ref);
  const wanted = new Set(selection.item_refs);
  const items = view?.items.filter(item => wanted.has(item.item_ref)) ?? [];
  if (!view || !wanted.size || wanted.size !== selection.item_refs.length || items.length !== wanted.size) {
    return refuse_session_command("invalid_selection", "请选择本会话原展示中明确的订单项。");
  }
  const decision_ref = randomUUID();
  const item_refs = items.map(item => item.item_ref);
  const barrier = options.refusal ?? get_text_barrier(db, input);
  const refusal = barrier ?? (!view.current ? refuse_session_command("stale_view", "原展示已替换，请从当前展示重新选择。") : undefined)
    ?? (decision === "approve" && items.some(item => item.status === "deferred" && item.approval_decision_id !== null)
      ? refuse_session_command("needs_new_item", "先前批准的待办已取消。若要继续，请生成替换项并从新展示确认。") : undefined)
    ?? (items.some(item => !["proposed", "deferred", "approved"].includes(item.status)
      || (decision === "approve" ? item.approval_decision_id !== null : has_order_attempt(db, item.item_ref)))
      ? refuse_session_command("already_decided", "所选项已处理或已进入发送流程，请重新选择。") : undefined)
    ?? (decision === "approve" && items.some(item => get_order_binding(db, input, item.intent)?.generation !== item.generation
      || get_order_version(db, input) !== item.version_ref
      || !build_order_item(db, input, item.intent))
      ? refuse_session_command("binding_or_basis_changed", "账户授权、绑定代次、版本或计算依据已变化。") : undefined);
  const state = decision === "approve" ? "approved" : decision === "reject" ? "rejected" : "deferred";
  const text = state === "approved" ? "已批准所选项并登记待办，尚未发送订单。"
    : state === "rejected" ? "已拒绝所选项。" : "已暂缓所选项。复议时间须另行确认。";
  const result = refusal ? { ...refusal, decision_ref } : order_receipt.parse({ state, proposal_ref: view.proposal_ref,
    view_ref, item_refs, decision_ref, text });
  record_proposal_decision(db, input, selection, view.proposal_ref, item_refs, result, options.request_id);
  if (result.state === "refused") return result;
  for (const item_ref of item_refs) {
    if (state === "approved") {
      db.prepare("UPDATE proposal_items SET status='approved',approval_decision_id=?,approved_view_id=? WHERE id=?")
        .run(decision_ref, view_ref, item_ref);
      db.prepare(`INSERT INTO jobs (id,kind,scope_id,item_id,dedupe_key,payload_json,schema_version,status,available_at,max_attempts,created_at)
        VALUES (?,'submit_order',?,?,?,'{}',1,'queued',?,1,?)`)
        .run(randomUUID(), input.scope_ref, item_ref, `submit_order:${item_ref}`, input.now, input.now);
    } else {
      db.prepare("UPDATE proposal_items SET status=? WHERE id=?").run(state, item_ref);
      cancel_order_job(db, item_ref, input.now);
    }
  }
  update_order_proposal_status(db, view.proposal_ref, view_ref);
  return result;
}

export function invalidate_orders_for_unbinding(db: DatabaseSync, binding_ref: string, session_ref: string, now: number) {
  const rows = db.prepare(`UPDATE proposal_items SET status='failed',execution_json='{"reason":"binding_closed"}'
    WHERE session_id=? AND kind='order' AND status='approved' AND json_extract(intent_json,'$.binding_ref')=?
      AND NOT EXISTS (SELECT 1 FROM order_attempts a WHERE a.item_id=proposal_items.id) RETURNING id`).all(session_ref, binding_ref);
  for (const row of rows) cancel_order_job(db, z.uuid().parse(row.id), now);
}

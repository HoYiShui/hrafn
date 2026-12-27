import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { nonnegative_decimal } from "../adapters/exchanges/hyperliquid/native.js";
import { Finance } from "../adapters/exchanges/wire.js";
import { order_confirmation, order_intent, order_publication, order_receipt, type OrderIntentFields, type OrderReplacement,
  type OrderSelection } from "../contracts/order-proposals.js";
import { build_testnet_basis, get_hl_job, get_hl_mode, get_testnet_grant, testnet_basis, type HlNetwork, type TestnetGrant, type TestnetGrants,
  type TestnetReadAccess } from "../contracts/hl-testnet.js";
import { refuse_session_command, type SessionInput } from "../contracts/session.js";
import { decimal } from "../contracts/facts.js";
import { parse_timestamp_ms } from "../contracts/parsers.js";
import { unresolved_session_text } from "../runtime/session-queue.js";
import { get_text_barrier } from "../runtime/session-text.js";
import { is_testnet_grant_active, is_testnet_intent_allowed, TestnetDecimal } from "./hl-testnet-grant.js";
import { get_previous_testnet_cancel, get_protected_cancel_target, get_protected_cancel_warning, get_saved_protected_cancel_blocker,
  protected_parent_cancel_warning, testnet_target_status } from "./hl-testnet-protected-cancel.js";
import { hyperliquid_approval_joins, hyperliquid_approval_where, get_hl_account_network, protected_cancel_basis, require_testnet_update, type ProtectedCancelBasis, type TestnetAttemptScope } from "./hl-testnet-records.js";
import { has_demo_account } from "./bindings.js";
import { get_actionable_order_item_refs, get_proposal_view, read_proposal_view, record_proposal_decision, seal_proposal_view } from "./proposal-views.js";
import { execution_observation_ref, get_execution_observation } from "./synthetic-execution-facts.js";

export const simulation_payload = JSON.stringify({ simulation: true });

type OrderContext = Pick<SessionInput, "session_ref" | "version_ref" | "now" | "testnet" | "simulate">;
type Place = Extract<OrderIntentFields, { action: "place" }>;
type Quantity = Place["quantity"];
const cancellation_basis = z.object({ exchange_namespace: z.string(), exchange_order_id: z.string(),
  quantity: z.string().nullable(), price: z.string().nullable(), status: z.enum(["open", "partially_filled"]),
  filled_quantity: nonnegative_decimal.optional(), protection: protected_cancel_basis.optional(),
  failed_attempt_ref: z.uuid().optional() });
type CancellationBasis = z.output<typeof cancellation_basis>;
const cancellable_status = cancellation_basis.shape.status;
const order_basis = z.object({ item_ref: z.uuid(), generation: z.int().positive(), version_ref: z.uuid(),
  quantities: z.array(z.string()), quantity_target: z.string().optional(), cancellation: z.union([cancellation_basis, z.string()]).nullable(),
  testnet: testnet_basis.optional(), account_observation: execution_observation_ref.nullable().optional() });
type OrderBasis = z.infer<typeof order_basis>;
type CurrentBasis = Omit<OrderBasis, "item_ref" | "cancellation" | "account_observation"> & { cancellation: CancellationBasis | null };
type OrderAvailability = { kind: "actionable"; status?: string } | { kind: "approved" }
  | { kind: "inactive" | "approval_invalidated"; status: string };
type DisplayItem = { basis: OrderBasis; intent: OrderIntentFields; availability: OrderAvailability };
const position = z.object({ market: z.string(), side: z.enum(["long", "short"]), quantity: decimal });
const positions = z.union([z.array(position), z.object({ value: z.array(position), kind: z.literal("known") })]);

function get_order_binding(db: DatabaseSync, input: OrderContext, intent: OrderIntentFields) {
  const binding = db.prepare(`SELECT b.account_id account_ref,b.id binding_ref,b.binding_generation generation FROM account_bindings b
    JOIN proposal_items i ON i.id=b.approval_item_id AND i.kind='account_bind' AND i.status='completed'
    JOIN proposal_decisions d ON d.id=i.approval_decision_id AND d.action='approve' AND d.outcome='accepted'
    WHERE b.session_id=? AND b.status='active' AND b.closed_at IS NULL`).get(input.session_ref);
  if (!binding || binding.account_ref !== intent.account_ref || binding.binding_ref !== intent.binding_ref) return;
  const grant = get_testnet_grant(input.testnet, binding.account_ref);
  const testnet = !input.simulate && grant && (grant.network !== "MAINNET" || has_telegram_order_route(db, input.session_ref))
    && is_testnet_intent_allowed(intent, grant)
    && is_testnet_grant_active(db, grant, input.now) ? build_testnet_basis(grant) : undefined;
  if (!testnet && (!has_demo_account(db, binding.account_ref)
    || (intent.action === "place" && intent.protections.some(order => order.limit_price !== undefined)))) return;
  return { generation: z.int().positive().parse(binding.generation), testnet };
}

function get_order_version(db: DatabaseSync, input: OrderContext) {
  const episode = db.prepare("SELECT pinned_version_id FROM trading_episodes WHERE session_id=? AND status='ongoing'")
    .get(input.session_ref);
  return episode ? z.uuid().parse(episode.pinned_version_id) : input.version_ref;
}

function get_quantity_basis(db: DatabaseSync, input: OrderContext, intent: Place, quantity: Quantity, generation: number) {
  if (quantity.kind === "absolute") return { display: `${quantity.quantity} ${quantity.unit}` };
  const row = db.prepare(`SELECT content_json,observed_at FROM context_records r WHERE r.id=? AND r.revision=?
    AND r.kind='observation' AND r.account_id=? AND r.observed_at IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM context_records n WHERE n.supersedes_id=r.id)
    AND ((r.session_id=? AND json_extract(r.scope_json,'$.binding_ref')=? AND json_extract(r.scope_json,'$.generation')=?)
      OR (r.session_id IS NULL AND r.source='synthetic' AND json_type(r.scope_json)='object'
        AND NOT EXISTS (SELECT 1 FROM json_each(r.scope_json))))`)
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
  return {
    display: `比例 ${quantity.ratio} × ${entry.side === "short" ? "空仓" : "多仓"} ${entry.quantity}（${record_ref} v${revision}，${date.toISOString()}）；${quantity.basis_description}；${quantity.rounding_policy}`,
    target: new Finance(entry.quantity).times(quantity.ratio).toFixed(),
  };
}

function get_testnet_order_placement(db: DatabaseSync, intent: Extract<OrderIntentFields, { action: "cancel" }>, session_ref: string, network?: HlNetwork) {
  return db.prepare(`SELECT a.request_json->>'market' market,json_array_length(a.request_json,'$.orders') order_count
    FROM orders o JOIN order_attempts a ON a.id=o.attempt_id
    WHERE o.id=? AND o.account_id=? AND o.origin_session_id=? AND a.binding_id=? AND a.operation_key='place'
      AND a.request_json->>'mode'=? AND o.attribution_source='submission' AND o.exchange_namespace='perp'`)
    .get(intent.order_ref, intent.account_ref, session_ref, intent.binding_ref, get_hl_mode(network));
}

function build_order_basis(db: DatabaseSync, input: OrderContext, intent: OrderIntentFields,
  terminal_target_basis?: CancellationBasis): CurrentBasis | null {
  const binding = get_order_binding(db, input, intent);
  const version_ref = get_order_version(db, input);
  if (!binding || !version_ref) return null;
  const generation = z.int().positive().parse(binding.generation);
  const testnet = binding.testnet;
  if (intent.action === "cancel") {
    const row = db.prepare(`SELECT exchange_namespace,exchange_order_id,quantity,price,status,filled_quantity FROM orders
      WHERE id=? AND account_id=? AND origin_session_id=? AND (status IN ('open','partially_filled')
        OR (? AND status IN ('filled','cancelled','rejected')))`)
      .get(intent.order_ref, intent.account_ref, input.session_ref, terminal_target_basis ? 1 : 0);
    if (!row) return null;
    const grant = get_testnet_grant(input.testnet, intent.account_ref);
    let protection;
    if (testnet && grant) {
      const placement = get_testnet_order_placement(db, intent, input.session_ref, grant.network);
      if (placement?.market !== grant.market || placement.order_count !== 1) {
        if (grant.allow_protection !== true) return null;
        protection = get_protected_cancel_target(db, grant, { ...intent, session_ref: input.session_ref }, grant.market, input.now,
          terminal_target_basis?.protection)?.protection;
        if (!protection) return null;
      }
    }
    const { filled_quantity, ...order } = row;
    const status = cancellable_status.safeParse(order.status);
    // A terminal target can only settle an unsent cancel. Check its identity against the approval.
    const settled = !status.success && terminal_target_basis;
    const cancellation = settled
      ? cancellation_basis.parse({ ...order, status: settled.status, ...("filled_quantity" in settled && { filled_quantity: settled.filled_quantity }) })
      : cancellation_basis.parse(order);
    if (protection) {
      cancellation.protection = settled && settled.protection && protection.updated_at >= settled.protection.updated_at
        ? { ...protection, updated_at: settled.protection.updated_at } : protection;
      const previous = settled ? undefined : get_previous_testnet_cancel(db, intent.account_ref, intent.order_ref);
      if (previous?.failed_attempt_ref === null) return null;
      const failed_attempt_ref = settled ? settled.failed_attempt_ref : previous?.failed_attempt_ref;
      if (failed_attempt_ref) cancellation.failed_attempt_ref = failed_attempt_ref;
    }
    if (testnet && !settled) {
      const fill = nonnegative_decimal.safeParse(filled_quantity);
      if (!fill.success) return null;
      cancellation.filled_quantity = fill.data;
    }
    return { generation, version_ref, quantities: [], cancellation, testnet };
  }
  if (intent.system_version_ref !== version_ref) return null;
  const primary = get_quantity_basis(db, input, intent, intent.quantity, generation);
  if (!primary) return null;
  const quantities = [primary.display];
  for (const protection of intent.protections) {
    const basis = get_quantity_basis(db, input, intent, protection.quantity, generation);
    if (!basis) return null;
    quantities.push(basis.display);
  }
  return { generation, version_ref, quantities, cancellation: null, testnet,
    ...(primary.target !== undefined && { quantity_target: primary.target }) };
}

function build_order_item(db: DatabaseSync, input: OrderContext, intent: OrderIntentFields): DisplayItem | null {
  const basis = build_order_basis(db, input, intent);
  if (!basis) return null;
  const observation = intent.action === "place" && !basis.testnet ? get_execution_observation(db, {
    account_ref: intent.account_ref, session_ref: input.session_ref, binding_ref: intent.binding_ref, generation: basis.generation,
  }, { kind: "seal", at: input.now }) : undefined;
  const account_observation = observation?.kind === "observation" ? execution_observation_ref.parse(observation.source) : null;
  return { intent, basis: { item_ref: randomUUID(), ...basis, ...(observation && { account_observation }) },
    availability: { kind: "actionable" } };
}

function render_cancellation_basis(basis: CancellationBasis) {
  const filled = basis.filled_quantity === undefined ? "" : ` · 累计成交 ${basis.filled_quantity}`;
  return `${basis.exchange_namespace} 数量 ${basis.quantity ?? "未知"} 价格 ${basis.price ?? "未知"}（${basis.status}）${filled}`;
}

function has_current_order_basis(db: DatabaseSync, input: OrderContext, item: { intent: OrderIntentFields; basis: OrderBasis },
  allow_terminal_cancel_target = false) {
  const { generation, version_ref, quantities, cancellation } = item.basis;
  const terminal_target_basis = allow_terminal_cancel_target && cancellation && typeof cancellation === "object" ? cancellation : undefined;
  const current = build_order_basis(db, input, item.intent, terminal_target_basis);
  if (!current) return false;
  const current_cancellation = typeof cancellation === "string" && current.cancellation
    ? render_cancellation_basis(current.cancellation) : current.cancellation;
  return isDeepStrictEqual(current.testnet, item.basis.testnet)
    && current.generation === generation && current.version_ref === version_ref
    && isDeepStrictEqual(current.quantities, quantities) && isDeepStrictEqual(current_cancellation, cancellation);
}

const testnet_http_confirmation = "通过 HTTP 提交 record_order_confirmation";

function has_telegram_order_route(db: DatabaseSync, session_ref: string) {
  return !!db.prepare(`SELECT 1 FROM trading_sessions WHERE id=?
    AND route_json->>'channel'='telegram' AND route_json->>'$.topic.kind'='topic'`).get(session_ref);
}

function render_testnet_order_approval(telegram: boolean) {
  if (telegram) return "请在最新订单卡片上点击对应项的确认按钮。";
  return `${testnet_http_confirmation}，填写当前展示的 view_ref、decision=approve 和所选项的 item_refs。`;
}

function render_order(item: DisplayItem, ordinal: number, telegram: boolean, grant?: TestnetGrant) {
  const { intent, basis, availability } = item;
  const { generation, version_ref, quantities, item_ref, cancellation } = basis;
  const withdrawal = telegram ? `发送前可点「撤回第 ${ordinal} 项」` : `发送前可撤回。${testnet_http_confirmation}（当前 view_ref，decision=reject，item_refs 选本项）`;
  const status = availability.kind === "approved" ? ` · 已批准，尚未发送。${withdrawal}`
    : availability.status ? ` · ${availability.status}` : "";
  const network = basis.testnet && grant ? grant.network === "MAINNET"
    ? `Hyperliquid Mainnet（主网实盘） · 子账户 ${grant.account_address} · 授权 ${grant.grant_ref} · 单项上限 ${grant.max_order_usdc} USDC · 截止 ${new Date(grant.expires_at_ms).toISOString()}\n`
    : `Hyperliquid Testnet · 授权 ${grant.grant_ref} · 单项上限 ${grant.max_order_usdc} USDC · 截止 ${new Date(grant.expires_at_ms).toISOString()}\n` : "";
  const details = telegram && !basis.testnet ? `账户 ${intent.account_ref} · 第 ${generation} 代绑定`
    : `${network}${intent.account_ref} 第 ${generation} 代 · 绑定 ${intent.binding_ref}\n系统版本 ${version_ref} · 项 ${item_ref}`;
  if (intent.action === "cancel") {
    const order = typeof cancellation === "object" && cancellation
      ? `${render_cancellation_basis(cancellation)} · 外部订单 ${cancellation.exchange_order_id}` : cancellation;
    const protection = typeof cancellation === "object" ? cancellation?.protection : undefined;
    let label = "撤销";
    if (cancellation && typeof cancellation === "object" && protection) {
      if (protection.version === 2) label = "撤销已触发的仅减仓 GTC 限价子单余量";
      else if (protection.identity.role !== "parent") label = "撤销单个保护子单";
      else label = cancellation.filled_quantity === "0" ? "撤销零成交父单" : "撤销部分成交父单余量";
    }
    const target = cancellation && typeof cancellation === "object" && protection
      ? `\n${protection.identity.role === "parent" ? "父单" : protection.identity.role === "take_profit" ? "止盈" : "止损"} · ${protection.identity.side === "buy" ? "买入" : "卖出"} · cloid ${protection.identity.cloid} · 余量 ${new TestnetDecimal(protection.identity.quantity).minus(cancellation.filled_quantity ?? "0").toFixed()} · 状态时间 ${new Date(protection.updated_at).toISOString()}\n${get_protected_cancel_warning(protection, cancellation.filled_quantity)}` : "";
    const failed_attempt_ref = typeof cancellation === "object" ? cancellation?.failed_attempt_ref : undefined;
    const failure = failed_attempt_ref ? `\n先前撤单已核对为失败（提交记录 ${failed_attempt_ref}）。` : "";
    return `${ordinal}. ${label} ${order} ${intent.order_ref}${status}\n${details}${target}${failure}\n理由 ${intent.reason}。剩余数量、资金与风险影响须核实。`;
  }
  const { method } = intent;
  const execution = method.kind === "market" ? "市价" : method.kind === "limit" ? `限价 ${method.price} ${method.time_in_force}`
    : `触发 ${method.trigger_basis} ${method.trigger_price} → ${method.execution.kind === "market" ? "市价" : `限价 ${method.execution.price}`}`;
  const protection = intent.protections.map((p, i) => `${p.purpose === "take_profit" ? "止盈" : "止损"} ${p.trigger_basis} ${p.trigger_price}`
    + `${p.limit_price ? ` → 限价 ${p.limit_price}` : ""} ${quantities[i + 1]}`);
  const warning = basis.testnet && protection.length > 0 ? `\n${protected_parent_cancel_warning}` : "";
  const plan = intent.decision_plan;
  const line = plan?.protection_line;
  const advisory = plan ? [`\n计划 ${plan.objective}`, plan.risk && `风险判据 ${plan.risk}`,
    plan.invalidation && `失效条件 ${plan.invalidation}`, line && `参考线 ${line.market} ${line.trigger_basis} ${line.trigger_price}（${line.purpose === "stop_loss" ? "止损" : "止盈"}讨论依据）`]
    .filter(Boolean).join("\n") : "";
  const target = basis.quantity_target === undefined ? ""
    : `\n理论减仓量 ${basis.quantity_target} ${intent.market}（步长换算前）`;
  return `${ordinal}. ${intent.market} ${intent.side === "buy" ? "买入" : "卖出"}${intent.position_effect === "reduce" ? "减仓" : "增仓"} · ${execution}${status}\n${details}\n数量 ${quantities[0]}${target}\n保护 ${protection.join("；") || "未要求"}${warning}${advisory}\n预期影响 ${intent.account_impact.trimEnd().replace(/[。]+$/u, "")}。实际成交、资金与保证金影响未知。`;
}

function render_order_view_choices({ view_ref, ordinals, simulate, testnet, mainnet, telegram }: {
  view_ref: string; ordinals: readonly number[]; simulate: boolean; testnet: boolean; mainnet: boolean; telegram: boolean;
}) {
  const view = telegram ? "" : `展示 ${view_ref}。`;
  if (!ordinals.length) return `${view}当前没有可批准项。`;
  const choices = `${view}可确认第 ${ordinals.join("、")} 项。`;
  if (mainnet) return `${choices}请在原 Telegram 展示逐项点击批准。批准后 Core 会重新核对主网子账户与市场，再尝试提交实盘订单。`;
  const effect = testnet ? "确认后将重新核对测试网账户与市场，再尝试提交。"
    : simulate ? "确认后会核对账户并尝试提交到本机模拟交易所。"
    : telegram ? "确认只登记待办，不会发送订单。" : "确认只登记待办。不会发送订单。";
  const instructions = telegram ? "\n按下方项号确认、拒绝或暂缓。要修改，请回复这张卡说明改动，收到新卡后再确认。"
    : testnet ? render_testnet_order_approval(false) : "";
  return `${choices}${effect}${instructions}`;
}

function publish_order_view(db: DatabaseSync, input: SessionInput, proposal_ref: string, revision: number,
  items: DisplayItem[], replacement_map: readonly object[]) {
  if (items.length !== 1 && items.some(({ basis }) => typeof basis.cancellation === "object" && basis.cancellation?.protection)) {
    return refuse_session_command("invalid_order_basis", "Hyperliquid 保护组撤单须单独展示并确认一个目标。");
  }
  const view_ref = randomUUID();
  const item_refs = items.map(item => item.basis.item_ref);
  const actionable = items.flatMap((item, index) => item.availability.kind === "actionable" ? [index + 1] : []);
  const actionable_item_refs = items.filter(item => item.availability.kind === "actionable").map(item => item.basis.item_ref);
  const telegram = has_telegram_order_route(db, input.session_ref);
  const withdrawal_item_refs = items.filter(item => item.availability.kind === "approved").map(item => item.basis.item_ref);
  const testnet = items.some(item => item.availability.kind === "actionable" && !!item.basis.testnet);
  const mainnet = items.some(item => item.availability.kind === "actionable" && item.basis.testnet?.network === "MAINNET");
  const title = telegram ? `订单提案 ${proposal_ref.slice(0, 8)} · 第 ${revision} 版${revision > 1 ? "（旧卡已失效）" : ""}`
    : `订单提案 ${proposal_ref} · 第 ${revision} 版`;
  const text = [title, ...items.map((item, i) =>
    render_order(item, i + 1, telegram, get_testnet_grant(input.testnet, item.intent.account_ref))),
    render_order_view_choices({ view_ref, ordinals: actionable, simulate: input.simulate === true, testnet, mainnet, telegram })].join("\n\n");
  if (text.length > 4096) return refuse_session_command("display_too_large", "展示超过渠道限制，请分成较小的提案。");
  if (revision === 1) db.prepare("INSERT INTO proposals (id,session_id,status,created_at) VALUES (?,?,'presented',?)")
    .run(proposal_ref, input.session_ref, input.now);
  const publication = order_publication.parse({ state: "presented", text, proposal_ref, revision,
    approve: { kind: "record_order_confirmation", args: { view_ref, item_refs, decision: "approve" } } });
  const display = { ...publication, actionable_item_refs };
  const insert = db.prepare(`INSERT INTO proposal_items (id,proposal_id,session_id,system_id,pinned_version_id,account_id,kind,
    intent_json,schema_version,status,created_at) VALUES (?,?,?,?,?,?,'order',?,1,'proposed',?) ON CONFLICT(id) DO NOTHING`);
  for (const { intent, basis } of items) {
    insert.run(basis.item_ref, proposal_ref, input.session_ref, input.system_ref, basis.version_ref, intent.account_ref,
      JSON.stringify(intent), input.now);
  }
  const sealed = telegram && withdrawal_item_refs.length ? { ...display, withdrawal_item_refs } : display;
  seal_proposal_view(db, input, proposal_ref, view_ref, revision, sealed, item_refs,
    { input_ref: input.input_ref, items: items.map(item => item.basis), ...(input.simulate && { simulation: true }) }, replacement_map);
  return display;
}

export function present_order_proposal(db: DatabaseSync, input: SessionInput, intents: OrderIntentFields[]) {
  const items = intents.map(intent => build_order_item(db, input, intent));
  if (!items.every(item => item !== null)) return refuse_session_command("invalid_order_basis", "账户授权、绑定、系统版本或计算依据不适用。");
  return publish_order_view(db, input, randomUUID(), 1, items, []);
}

export function has_applicable_order_approval(db: DatabaseSync, item_ref: string, now: number) {
  const row = db.prepare(`SELECT i.session_id,i.approved_view_id,s.default_version_id FROM proposal_items i
    JOIN trading_sessions s ON s.id=i.session_id AND s.status='active'
    JOIN trading_systems t ON t.id=s.system_id AND t.status<>'archived'
    JOIN proposal_decisions d ON d.id=i.approval_decision_id AND d.action='approve' AND d.outcome='accepted'
    JOIN inbox_events e ON e.id=d.input_id AND e.semantic_status='processed'
    WHERE i.id=? AND i.kind='order' AND i.status='approved' AND i.superseded_by_view_id IS NULL
      AND EXISTS (SELECT 1 FROM proposal_view_items m WHERE m.item_id=i.id AND m.view_id=(
        SELECT id FROM proposal_views WHERE proposal_id=i.proposal_id AND sealed_at IS NOT NULL ORDER BY revision DESC LIMIT 1))`)
    .get(item_ref);
  if (!row) return false;
  const input = { session_ref: z.uuid().parse(row.session_id), version_ref: z.uuid().nullable().parse(row.default_version_id), now };
  const view = get_order_items(db, input, z.uuid().parse(row.approved_view_id));
  const item = view?.items.find(entry => entry.item_ref === item_ref);
  return !!view?.simulation && !!item && has_current_order_basis(db, input, item);
}

const mainnet_approval_input = `e.kind='user_callback' AND e.source GLOB 'telegram:[0-9]*'
  AND e.principal_json->>'kind'='user' AND e.payload_json->'target'=s.route_json
  AND e.payload_json->>'$.target.channel'='telegram' AND e.payload_json->>'$.target.topic.kind'='topic'
  AND e.payload_json->>'$.operation.kind'='button' AND e.payload_json->>'$.operation.decision'='approve'
  AND e.payload_json->>'$.operation.view_ref'=v.id
  AND EXISTS (SELECT 1 FROM proposal_view_items selected WHERE selected.view_id=v.id AND selected.item_id=i.id
    AND (selected.ordinal+1=e.payload_json->>'$.operation.ordinal' OR (json_type(e.payload_json,'$.operation.ordinal') IS NULL
      AND (SELECT count(*) FROM proposal_view_items WHERE view_id=v.id)=1)))`;

export function get_approved_testnet_item(db: DatabaseSync, item_ref: string, grant: TestnetGrant, now: number,
  options: { allow_terminal_cancel_target?: boolean } = {}) {
  const row = db.prepare(`SELECT i.session_id session_ref,i.approved_view_id view_ref,s.default_version_id version_ref,
    i.approval_decision_id decision_ref,j.id job_ref,c.id scope_ref,latest.view_id latest_view_ref
    ${hyperliquid_approval_joins}
    JOIN proposal_view_items latest ON latest.item_id=i.id AND latest.view_id=(
      SELECT id FROM proposal_views WHERE proposal_id=i.proposal_id AND sealed_at IS NOT NULL ORDER BY revision DESC LIMIT 1)
    JOIN proposal_decision_items m ON m.decision_id=d.id AND m.item_id=i.id AND m.view_id=v.id AND m.session_id=s.id
    ${hyperliquid_approval_where} AND v.proposal_id=i.proposal_id
      AND d.created_at BETWEEN ? AND ? AND v.sealed_at>=?
      AND (?=0 OR (${mainnet_approval_input}))`)
    .get(get_hl_job(grant.network), now, item_ref, grant.account_ref, grant.starts_at_ms, now, grant.starts_at_ms, grant.network === "MAINNET" ? 1 : 0);
  if (!row) return;
  const { session_ref, version_ref, view_ref, scope_ref, job_ref, decision_ref, latest_view_ref } = z.object({
    session_ref: z.uuid(), version_ref: z.uuid().nullable(), view_ref: z.uuid(), scope_ref: z.uuid(), job_ref: z.uuid(),
    decision_ref: z.uuid(), latest_view_ref: z.uuid(),
  }).parse(row);
  const input = { session_ref, version_ref, now, testnet: grant };
  const view = get_order_items(db, input, view_ref);
  const item = view?.items.find(entry => entry.item_ref === item_ref);
  if (!view || view.simulation || !view.actionable_item_refs?.includes(item_ref) || !item?.basis.testnet
    || item.pinned_version_id !== item.basis.version_ref || !has_testnet_order_warning(view, item)
    || !has_current_order_basis(db, input, item, options.allow_terminal_cancel_target)) return;
  if (latest_view_ref !== view_ref) {
    const latest = get_order_items(db, input, latest_view_ref);
    const retained = latest?.items.find(entry => entry.item_ref === item_ref);
    if (!latest || latest.simulation || !retained || !has_protected_cancel_warning(latest, retained.basis)
      || !isDeepStrictEqual(retained.basis, item.basis)) return;
  }
  return { session_ref, scope_ref, job_ref, view_ref, decision_ref, item };
}

function has_testnet_order_warning(view: { display: unknown; items: readonly unknown[] }, item: { basis: OrderBasis; intent: OrderIntentFields }) {
  const { basis, intent } = item;
  if (basis.testnet?.network === "MAINNET") {
    const display = z.object({ text: z.string() }).safeParse(view.display);
    if (!display.success || !display.data.text.includes("Hyperliquid Mainnet（主网实盘）")) return false;
  }
  if (intent.action === "cancel") return has_protected_cancel_warning(view, basis);
  if (!basis.testnet || intent.protections.length === 0) return true;
  const display = z.object({ text: z.string() }).safeParse(view.display);
  if (!display.success) return false;
  const lines = display.data.text.split("\n");
  const details = lines.indexOf(`系统版本 ${basis.version_ref} · 项 ${basis.item_ref}`);
  // Match the warning on this item's protection line, including in multi-item views.
  return details >= 0 && lines[details + 2]?.startsWith("保护 ") === true && lines[details + 3] === protected_parent_cancel_warning;
}

function has_protected_cancel_warning(view: { display: unknown; items: readonly unknown[] }, basis: OrderBasis) {
  const cancellation = typeof basis.cancellation === "object" ? basis.cancellation : undefined;
  if (!cancellation?.protection) return true;
  const display = z.object({ text: z.string() }).safeParse(view.display);
  return view.items.length === 1 && display.success
    && display.data.text.split("\n").includes(get_protected_cancel_warning(cancellation.protection, cancellation.filled_quantity));
}

function has_superseded_order_observation(db: DatabaseSync, input: OrderContext,
  view: { simulation: boolean; sealed_at: number }, item: { intent: OrderIntentFields; basis: OrderBasis }) {
  const { intent, basis } = item;
  if (!view.simulation || intent.action !== "place" || basis.account_observation === null) return false;
  let observation_ref = basis.account_observation?.record_ref;
  if (observation_ref === undefined) {
    const original = get_execution_observation(db, {
      account_ref: intent.account_ref, session_ref: input.session_ref, binding_ref: intent.binding_ref, generation: basis.generation,
    }, { kind: "legacy", at: view.sealed_at });
    if (original.kind === "observation") observation_ref = original.source.record_ref;
  }
  return observation_ref !== undefined && !!db.prepare("SELECT 1 FROM context_records WHERE supersedes_id=?").get(observation_ref);
}

function get_order_items(db: DatabaseSync, input: Pick<SessionInput, "session_ref">, view_ref: string) {
  const view = get_proposal_view(db, input.session_ref, view_ref);
  if (!view || !view.items.every(item => item.kind === "order")) return null;
  const { items, simulation } = z.object({ items: z.array(order_basis), simulation: z.boolean().default(false) })
    .parse(view.calculation_basis);
  const actionable_item_refs = get_actionable_order_item_refs(view.display);
  const by_item = new Map(items.map(item => [item.item_ref, item]));
  return { ...view, simulation, actionable_item_refs, items: view.items.map(item => {
    const basis = order_basis.parse(by_item.get(item.item_ref));
    return { ...item, basis, intent: order_intent.parse(JSON.parse(item.intent_json)) };
  }) };
}

export function list_current_order_choices(db: DatabaseSync, input: OrderContext & { simulate: boolean }, view_ref: string, channel: "http" | "telegram" = "telegram") {
  return list_order_approval_choices(db, input, view_ref, channel).map(choice => choice.ordinal);
}

export function list_order_approval_choices(db: DatabaseSync, input: OrderContext & { simulate: boolean }, view_ref: string, channel: "http" | "telegram" = "telegram") {
  const view = get_order_items(db, input, view_ref);
  if (!view?.current || view.simulation !== input.simulate || db.prepare(`SELECT 1 FROM inbox_events e
    JOIN conversation_scopes c ON c.id=e.scope_id AND c.session_id=?
    WHERE e.kind='user_message' AND ${unresolved_session_text} LIMIT 1`).get(input.session_ref)) return [];
  return view.items.flatMap((item, index) => item.approval_decision_id === null
    && (item.status === "proposed" || item.status === "deferred")
    && (channel === "telegram" || item.basis.testnet?.network !== "MAINNET")
    && view.actionable_item_refs?.includes(item.item_ref) !== false && has_testnet_order_warning(view, item)
    && has_current_order_basis(db, input, item) && !has_superseded_order_observation(db, input, view, item) ? [{
      ordinal: index + 1, deadline_at_ms: item.basis.testnet ? get_testnet_grant(input.testnet, item.intent.account_ref)?.expires_at_ms : undefined,
    }] : []);
}

export function read_http_proposal_view(db: DatabaseSync, args: {
  session_ref: string; view_ref: string; simulate?: boolean | undefined; testnet?: TestnetGrants | undefined;
}) {
  const { session_ref, view_ref } = args;
  const view = read_proposal_view(db, session_ref, view_ref);
  if (!view) return null;
  const approval = order_confirmation.safeParse(view.approve);
  if (!approval.success) return view;
  const version_ref = z.uuid().nullable().parse(db.prepare("SELECT default_version_id FROM trading_sessions WHERE id=?")
    .get(session_ref)?.default_version_id);
  const choices = list_current_order_choices(db, { ...args, version_ref, now: Date.now(), simulate: args.simulate === true }, view_ref, "http");
  const items = z.array(z.object({ item_ref: z.uuid(), status: z.string() })).parse(view.items);
  const actionable_item_refs = items.flatMap(({ item_ref }, index) => choices.includes(index + 1) ? [item_ref] : []);
  const revocable_item_refs = view.current ? items.flatMap(({ item_ref, status }) =>
    status === "approved" && !has_started_submission(db, item_ref) ? [item_ref] : []) : [];
  const decision_receipts = db.prepare(`SELECT result_json FROM proposal_decisions
    WHERE session_id=? AND view_id=? AND outcome='accepted' ORDER BY rowid`).all(session_ref, view_ref)
    .map(row => order_receipt.safeParse(JSON.parse(z.string().parse(row.result_json))))
    .flatMap(receipt => receipt.success ? [receipt.data] : []);
  const { approve: _, ...display } = view;
  return { ...display, actionable_item_refs, revocable_item_refs, decision_receipts, ...(actionable_item_refs.length > 0 && {
    approve: { ...approval.data, args: { ...approval.data.args, item_refs: actionable_item_refs } },
  }) };
}

const invalidated_approval_status = "原批准已失效，须替换后重新批准";

function get_retained_order_availability(db: DatabaseSync, input: SessionInput, view: NonNullable<ReturnType<typeof get_order_items>>,
  item: typeof view.items[number]): OrderAvailability {
  switch (item.status) {
    case "rejected": return { kind: "inactive", status: "已拒绝" };
    case "approved":
      if (has_started_submission(db, item.item_ref)) return { kind: "inactive", status: "已进入发送流程" };
      if (view.simulation !== (input.simulate === true) || !has_current_order_basis(db, input, item)) {
        return { kind: "approval_invalidated", status: invalidated_approval_status };
      }
      return { kind: "approved" };
    case "superseded": return { kind: "inactive", status: invalidated_approval_status };
    case "executing": return { kind: "inactive", status: "已进入发送流程" };
    case "completed": return { kind: "inactive", status: "已完成" };
    case "failed": return { kind: "inactive", status: "执行失败" };
    case "deferred":
      if (item.approval_decision_id !== null) return { kind: "inactive", status: "已暂缓，原批准已取消，不可再次批准" };
      if (!has_current_order_basis(db, input, item) || has_superseded_order_observation(db, input, view, item)) {
        return { kind: "inactive", status: "已暂缓，原依据已变化" };
      }
      return { kind: "actionable", status: "已暂缓" };
    case "proposed": return has_current_order_basis(db, input, item) && !has_superseded_order_observation(db, input, view, item)
      ? { kind: "actionable" } : { kind: "inactive", status: "原依据已变化" };
    default: return { kind: "inactive", status: "当前不可确认" };
  }
}

function has_started_submission(db: DatabaseSync, item_ref: string) {
  return !!db.prepare(`SELECT 1 FROM order_attempts WHERE item_id=?
    AND (sent_at IS NOT NULL OR status IN ('running','response_lost','succeeded'))`).get(item_ref);
}

export function cancel_order_job(db: DatabaseSync, item_ref: string, now: number) {
  db.prepare(`UPDATE order_attempts SET status='failed',revision=revision+1,finished_at=max(created_at,?)
    WHERE item_id=? AND status='prepared'`).run(now, item_ref);
  db.prepare(`UPDATE jobs SET status='cancelled',finished_at=max(created_at,?),lease_owner=NULL,lease_expires_at=NULL
    WHERE item_id=? AND kind='submit_order' AND status IN ('queued','running')`).run(now, item_ref);
}

export function settle_unsent_testnet_cancel(db: DatabaseSync, item_ref: string, { order_ref }: { order_ref: string },
  target_status: z.output<typeof testnet_target_status> | "unknown", observation_ref: string,
  reason: "target_already_terminal" | "target_already_triggered" | "cancel_basis_changed", now: number) {
  const network = get_hl_account_network(db, z.uuid().parse(db.prepare("SELECT account_id FROM proposal_items WHERE id=?").get(item_ref)?.account_id));
  const execution = { network, state: "failed", reason, order_ref, target_status, observation_ref,
    ...(reason === "cancel_basis_changed" && { requires_confirmation: true }) };
  require_testnet_update(db.prepare("UPDATE proposal_items SET status='failed',execution_json=? WHERE id=? AND status='approved'")
    .run(JSON.stringify(execution), item_ref));
  cancel_order_job(db, item_ref, now);
  return { kind: "settled" } as const;
}

type ApprovedProtectedCancel = Pick<TestnetAttemptScope, "session_ref" | "binding_ref"> & { order_ref: string; oid: string;
  filled_quantity: string | null; protection: ProtectedCancelBasis };

function settle_testnet_cancel_if_saved_blocker(db: DatabaseSync, item_ref: string, access: TestnetReadAccess, market: string,
  basis: ApprovedProtectedCancel, now: number, preflight_ref?: string) {
  const evidence = get_saved_protected_cancel_blocker(db, access, basis, market, basis.protection, preflight_ref);
  if (evidence) return settle_unsent_testnet_cancel(db, item_ref, basis, evidence.status, evidence.observation_ref, evidence.reason, now);
}

export function settle_testnet_cancels_if_saved_blocker(db: DatabaseSync, access: TestnetReadAccess, market: string,
  { attempt_ref, session_ref, binding_ref }: Pick<TestnetAttemptScope, "attempt_ref" | "session_ref" | "binding_ref">, now: number,
  preflight_ref?: string) {
  const pending = db.prepare(`SELECT i.id item_ref,o.id order_ref,o.exchange_order_id oid,
    basis.value->'$.cancellation.protection' protection,basis.value->>'$.cancellation.filled_quantity' filled_quantity
    FROM orders o JOIN proposal_items i ON i.intent_json->>'order_ref'=o.id
    JOIN proposal_views v ON v.id=i.approved_view_id AND v.proposal_id=i.proposal_id
    JOIN json_each(v.calculation_basis_json,'$.items') basis ON basis.value->>'item_ref'=i.id
    WHERE o.attempt_id=? AND o.account_id=? AND o.origin_session_id=?
      AND i.account_id=o.account_id AND i.session_id=o.origin_session_id AND i.intent_json->>'binding_ref'=?
      AND i.kind='order' AND i.status='approved' AND i.superseded_by_view_id IS NULL AND i.intent_json->>'action'='cancel'
      AND basis.value->>'$.cancellation.exchange_namespace'='perp'
      AND basis.value->>'$.cancellation.exchange_order_id'=o.exchange_order_id
      AND NOT EXISTS (SELECT 1 FROM order_attempts a WHERE a.item_id=i.id)`)
    .all(attempt_ref, access.account_ref, session_ref, binding_ref);
  for (const row of pending) {
    if (typeof row.protection !== "string") continue;
    const protection = protected_cancel_basis.safeParse(JSON.parse(row.protection));
    const filled_quantity = nonnegative_decimal.nullable().safeParse(row.filled_quantity);
    if (!protection.success || !filled_quantity.success) continue;
    settle_testnet_cancel_if_saved_blocker(db, z.uuid().parse(row.item_ref), access, market, {
      order_ref: z.uuid().parse(row.order_ref), session_ref, binding_ref, oid: z.string().parse(row.oid),
      protection: protection.data, filled_quantity: filled_quantity.data,
    }, now, preflight_ref);
  }
}

export function settle_testnet_cancel_approval_if_saved_blocker(db: DatabaseSync, item_ref: string, access: TestnetReadAccess, market: string,
  basis: Omit<ApprovedProtectedCancel, "protection"> & { protection?: ProtectedCancelBasis | undefined }, now: number) {
  const { protection } = basis;
  if (!protection) return;
  const settled = settle_testnet_cancel_if_saved_blocker(db, item_ref, access, market, { ...basis, protection }, now);
  if (settled) settle_testnet_cancels_if_saved_blocker(db, access, market, { ...basis, attempt_ref: protection.attempt_ref }, now);
  return settled;
}

export function settle_testnet_approval_if_legacy(db: DatabaseSync, item_ref: string, account_ref: string, now: number) {
  const network = get_hl_account_network(db, account_ref);
  const row = db.prepare(`SELECT i.session_id session_ref,i.approved_view_id view_ref FROM proposal_items i
    JOIN jobs j ON j.item_id=i.id AND j.kind='submit_order' AND j.dedupe_key='submit_order:'||i.id
      AND j.status='queued' AND j.payload_json=? AND j.attempts=0 AND j.available_at<=?
    WHERE i.id=? AND i.account_id=? AND i.kind='order' AND i.status='approved' AND i.superseded_by_view_id IS NULL
      AND NOT EXISTS (SELECT 1 FROM order_attempts a WHERE a.item_id=i.id)`)
    .get(get_hl_job(network), now, item_ref, account_ref);
  if (!row) return false;
  const session_ref = z.uuid().parse(row.session_ref);
  const view = get_order_items(db, { session_ref }, z.uuid().parse(row.view_ref));
  const item = view?.items.find(entry => entry.item_ref === item_ref);
  if (!view || view.simulation || !item?.basis.testnet) return false;
  const { intent, basis: { cancellation } } = item;
  const protection = typeof cancellation === "object" ? cancellation?.protection : undefined;
  const placement = intent.action === "cancel" && !protection ? get_testnet_order_placement(db, intent, session_ref, network) : undefined;
  const missing_protection = typeof placement?.order_count === "number" && placement.order_count > 1;
  if (!missing_protection && has_testnet_order_warning(view, item)) return false;

  const execution = { network, state: "failed", reason: "binding_or_basis_changed", requires_confirmation: true };
  require_testnet_update(db.prepare("UPDATE proposal_items SET status='failed',execution_json=? WHERE id=? AND status='approved'")
    .run(JSON.stringify(execution), item_ref));
  cancel_order_job(db, item_ref, now);
  return true;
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
  if (affected.some(item => !["proposed", "deferred", "approved", "superseded"].includes(item.status)
    || has_started_submission(db, item.item_ref))) {
    return refuse_session_command("item_not_applicable", "已拒绝或进入发送流程的项不能修改。已发订单须另行确认撤单。");
  }
  const groups = replacements.map(group => ({ ...group,
    items: group.kind === "replace" ? group.new_items.map(intent => build_order_item(db, input, intent)) : [] }));
  if (groups.some(group => group.items.includes(null))) return refuse_session_command("invalid_order_basis", "替换项缺少有效账户或计算依据。");
  const added = groups.map(group => ({ ...group, items: group.items.filter(item => item !== null) }));
  const group_by_first_item = new Map(added.map(group => [view.items.find(item => group.old_item_refs.includes(item.item_ref))?.item_ref,
    group.items]));
  const next = view.items.flatMap<DisplayItem>(item => retained.has(item.item_ref)
    ? [{ intent: item.intent, basis: item.basis, availability: get_retained_order_availability(db, input, view, item) }]
    : group_by_first_item.get(item.item_ref) ?? []);
  if (next.length === 0 || next.length > 8) return refuse_session_command("invalid_replacement", "新展示须有 1 至 8 项。全部拒绝须明确确认拒绝。");
  const result = publish_order_view(db, input, view.proposal_ref, view.revision + 1, next,
    added.map(group => ({ kind: group.kind, old_item_refs: group.old_item_refs, new_item_refs: group.items.map(i => i.basis.item_ref) })));
  if (result.state !== "presented") return result;
  const view_ref = result.approve.args.view_ref;
  const superseded = [...affected.filter(item => item.status !== "superseded").map(item => item.item_ref),
    ...next.filter(item => item.availability.kind === "approval_invalidated").map(item => item.basis.item_ref)];
  for (const item_ref of superseded) {
    db.prepare("UPDATE proposal_items SET status='superseded',superseded_by_view_id=? WHERE id=?").run(view_ref, item_ref);
    cancel_order_job(db, item_ref, input.now);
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
  const testnet = items.some(item => !!item.basis.testnet);
  const mainnet = items.some(item => item.basis.testnet?.network === "MAINNET");
  const barrier = options.refusal ?? get_text_barrier(db, input);
  const refusal = barrier ?? (!view.current ? refuse_session_command("stale_view", "原展示已替换，请从当前展示重新选择。") : undefined)
    ?? (decision === "approve" && mainnet && (items.length !== 1 || !db.prepare(`SELECT 1 FROM inbox_events e
      JOIN trading_sessions s ON s.id=? JOIN proposal_views v ON v.id=? JOIN proposal_items i ON i.id=?
      WHERE e.id=? AND e.scope_id=? AND (${mainnet_approval_input})`).get(input.session_ref, view_ref, item_refs[0]!, input.input_ref, input.scope_ref))
      ? refuse_session_command("button_required", "主网实盘订单须使用原 Telegram 展示中的批准按钮。") : undefined)
    ?? (decision === "approve" && (testnet || input.channel === "telegram")
      && !db.prepare("SELECT 1 FROM inbox_events WHERE id=? AND scope_id=? AND kind='user_callback'").get(input.input_ref, input.scope_ref)
      ? refuse_session_command("invalid_selection", `${testnet ? "测试网" : ""}订单须由用户独立确认，文字不能批准。${render_testnet_order_approval(has_telegram_order_route(db, input.session_ref))}`) : undefined)
    ?? (decision === "defer" && items.every(item => item.status === "deferred")
      ? refuse_session_command("already_decided", "所选项已暂缓，无需重复操作。") : undefined)
    ?? (decision === "approve" && view.simulation !== (input.simulate === true)
      ? refuse_session_command("binding_or_basis_changed", "执行模式已变化，请重新生成展示后确认。") : undefined)
    ?? (decision === "approve" && items.some(item => ["deferred", "superseded"].includes(item.status) && item.approval_decision_id !== null)
      ? refuse_session_command("needs_new_item", "先前批准的待办已取消。若要继续，请生成替换项并从新展示确认。") : undefined)
    ?? (items.some(item => !["proposed", "deferred", "approved"].includes(item.status)
      || (decision === "approve" ? item.approval_decision_id !== null : has_started_submission(db, item.item_ref)))
      ? refuse_session_command("already_decided", "所选项已处理或已进入发送流程，请重新选择。") : undefined)
    ?? (decision === "approve" && items.some(item => !has_testnet_order_warning(view, item)
      || !has_current_order_basis(db, input, item) || view.actionable_item_refs?.includes(item.item_ref) === false
      || has_superseded_order_observation(db, input, view, item))
      ? refuse_session_command("binding_or_basis_changed", "账户授权、绑定代次、版本或计算依据已变化。") : undefined);
  const state = decision === "approve" ? "approved" : decision === "reject" ? "rejected" : "deferred";
  const approved = view.simulation ? "已批准所选项，等待账户核验和模拟提交。受理及成交以核对结果为准。"
    : mainnet ? "已批准所选主网实盘订单，等待子账户与市场核验。受理及成交以核对结果为准。"
    : testnet ? "已批准所选项，等待测试网账户与市场核验。受理及成交以核对结果为准。"
    : "已批准所选项并登记待办，尚未发送订单。";
  const withdrawn = items.some(item => item.status === "approved");
  const outcome = state === "approved" ? approved
    : state === "rejected" ? "已拒绝所选项。" : "已暂缓所选项。复议时间须另行确认。";
  const ordinals = view.items.flatMap((item, index) => wanted.has(item.item_ref) ? [index + 1] : []);
  const heading = input.channel === "telegram" ? `订单提案 ${view.proposal_ref.slice(0, 8)} · 第 ${view.revision} 版 · 第 ${ordinals.join("、")} 项\n` : "";
  const text = heading + outcome + (withdrawn ? "已撤回尚未发送的批准。" : "");
  const result = refusal ? { ...refusal, text: heading + refusal.text, decision_ref } : order_receipt.parse({ state, proposal_ref: view.proposal_ref,
    view_ref, item_refs, decision_ref, text });
  record_proposal_decision(db, input, selection, view.proposal_ref, item_refs, result, options.request_id);
  if (result.state === "refused") return result;
  for (const { item_ref, basis } of items) {
    if (state === "approved") {
      db.prepare("UPDATE proposal_items SET status='approved',approval_decision_id=?,approved_view_id=? WHERE id=?")
        .run(decision_ref, view_ref, item_ref);
      db.prepare(`INSERT INTO jobs (id,kind,scope_id,item_id,dedupe_key,payload_json,schema_version,status,available_at,max_attempts,created_at)
        VALUES (?,'submit_order',?,?,?,?,1,'queued',?,1,?)`)
        .run(randomUUID(), input.scope_ref, item_ref, `submit_order:${item_ref}`, basis.testnet ? get_hl_job(basis.testnet.network) : input.simulate ? simulation_payload : "{}",
          input.now, input.now);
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
      AND NOT EXISTS (SELECT 1 FROM order_attempts a WHERE a.item_id=proposal_items.id AND a.status<>'prepared') RETURNING id`).all(session_ref, binding_ref);
  for (const row of rows) cancel_order_job(db, z.uuid().parse(row.id), now);
}

import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { found_history, published_order_snapshot, submission } from "../adapters/exchanges/simulator/protocol.js";
import { Finance } from "../adapters/exchanges/wire.js";
import { order_position_basis, type OrderReview } from "../contracts/entry-review.js";
import { review_order_plan, type OrderIntentFields } from "../contracts/order-proposals.js";
import { testnet_request } from "../trading/hl-testnet-records.js";
import { execution_observation_ref, get_execution_observation, get_ratio_observation,
  parse_market_positions } from "../trading/synthetic-execution-facts.js";
import type { DecisionReviewEntry as Entry } from "./decision-review.js";

type Place = Extract<OrderIntentFields, { action: "place" }>;
type Plan = OrderReview["plan"];
const sealed_basis = z.object({ items: z.array(z.object({ item_ref: z.uuid(), generation: z.int().positive(),
  account_observation: execution_observation_ref.nullable().optional() })) });
const positive_decimal = z.string().regex(/^\d{1,64}(?:\.\d{1,64})?$/u).refine(q => /[1-9]/u.test(q));

export function get_order_position_basis(db: DatabaseSync, session_ref: string, item_ref: string,
  order: Place, basis_json: string, sealed_at_ms: number): OrderReview["position_basis"] {
  const basis = sealed_basis.safeParse(JSON.parse(basis_json)).data?.items.find(item => item.item_ref === item_ref);
  if (!basis) return null;
  const { account_ref, binding_ref, market, quantity } = order;
  const scope = { account_ref, binding_ref, session_ref, generation: basis.generation };
  // Proportions use the observation the user approved as the denominator, even if a fresher one was displayed.
  const ratio = quantity.kind === "proportion" ? get_ratio_observation(db, scope, quantity.basis, sealed_at_ms) : undefined;
  const snapshot = quantity.kind === "absolute" && basis.account_observation
    ? get_execution_observation(db, scope, { kind: "pinned", reference: basis.account_observation }) : undefined;
  const observed = snapshot?.kind === "observation" ? snapshot : undefined;
  const source = ratio ?? observed?.source;
  if (!source || source.observed_at > source.created_at || source.created_at > sealed_at_ms) return null;
  const positions = parse_market_positions(ratio?.positions ?? observed?.facts.positions, market);
  return positions ? { record_ref: source.record_ref, revision: source.revision, observed_at_ms: source.observed_at,
    known_at_ms: source.created_at, positions: positions.map(({ side, quantity }) => ({ side, quantity })) } : null;
}

export function get_target_quantity(plan: Plan, basis: OrderReview["position_basis"]) {
  if (plan.quantity.kind === "absolute") return plan.quantity.unit === "base" ? plan.quantity.quantity : null;
  const held = basis?.positions.find(p => p.side === (plan.side === "buy" ? "short" : "long"));
  return plan.position_effect === "reduce" && held && new Finance(held.quantity).gt(0)
    ? new Finance(held.quantity).times(plan.quantity.ratio).toFixed() : null;
}

// Keep the unrounded notional for both divisions, including near-limit fills.
const ReviewAmount = Finance.clone({ precision: 288 });
function get_execution_comparison(plan: Plan, target: string | null, executions: OrderReview["executions"],
  cancellation: OrderReview["cancellation"], volume: InstanceType<typeof ReviewAmount> | null) {
  const method = plan.method.kind === "trigger" ? plan.method.execution : plan.method;
  const planned_limit = method.kind === "limit" ? method.price : null;
  const unfilled_base_quantity = cancellation ? cancellation.cancelled_base_quantity
    : target && volume && volume.lte(target) ? new ReviewAmount(target).minus(volume).toFixed() : null;
  if (!volume || executions.some(fill => !fill.price)) {
    return { planned_limit, unfilled_base_quantity, visible_average: null, adverse_delta: null };
  }
  const notional = executions.reduce((sum, fill) =>
    sum.plus(new ReviewAmount(fill.price).times(fill.quantity)), new ReviewAmount(0));
  const difference = planned_limit ? notional.minus(volume.times(planned_limit)) : null;
  const adverse = plan.side === "sell" ? difference?.negated() : difference;
  return { planned_limit, unfilled_base_quantity,
    visible_average: notional.div(volume).toSignificantDigits(24).toFixed(),
    adverse_delta: adverse ? adverse.div(volume).toSignificantDigits(24).toFixed() : null };
}

function get_protection_comparison(plan: Plan): OrderReview["protection_comparison"] {
  const line = plan.decision_plan?.protection_line;
  if (!line) return null;
  if (line.market !== plan.market) return { status: "different_market", approved_minus_plan_trigger: null };
  const leg = plan.protections.find(p => p.purpose === line.purpose);
  if (!leg) return { status: "no_approved_leg", approved_minus_plan_trigger: null };
  if (leg.trigger_basis !== line.trigger_basis) return { status: "different_price_basis", approved_minus_plan_trigger: null };
  const delta = new Finance(leg.trigger_price).minus(line.trigger_price);
  return { status: delta.isZero() ? "same_level" : "different_level", approved_minus_plan_trigger: delta.toFixed() };
}

export function get_evidence({ kind, at_ms, known_at_ms, text, refs, revision }: Entry) {
  return { kind, at_ms, known_at_ms, text, refs, ...(typeof revision === "number" && { revision }) };
}

function get_text(value: unknown) {
  return typeof value === "string" ? value : null;
}

export function get_review_mode(entry: Entry): OrderReview["mode"] {
  if (entry.mode === "simulated") return "simulated";
  if (entry.mode === "mainnet") return "mainnet";
  return "unknown";
}

function get_approval_evidence(timeline: Entry[], proposal: Entry, approval: Entry, version_ref: string) {
  const version = timeline.find(e => e.kind === "system_version" && e.refs.version_ref === version_ref
    && e.known_at_ms <= approval.at_ms);
  return timeline.filter(e => {
    if (e.known_at_ms > approval.at_ms) return false;
    if (e === version || e === proposal || e === approval) return true;
    if (e.kind === "discussion") return e.role === "user" && !!e.refs.event_ref && e.refs.event_ref === proposal.refs.source_event_ref;
    return e.kind === "basis" && (e.refs.item_ref === approval.refs.item_ref || e.refs.version_ref === version_ref
      || (!!version?.refs.item_ref && e.refs.item_ref === version.refs.item_ref));
  }).map(e => ({ ...get_evidence(e), original: e.kind === "discussion" ? e.text : get_text(e.original),
    relation: get_text(e.relation), verification: get_text(e.verification) }));
}

type Cancellation = NonNullable<OrderReview["cancellation"]>;

export type TerminalOrder = Omit<Cancellation, "cancelled_base_quantity" | "fills_match_report"> & { status: "filled" | "cancelled" };

function list_simulator_terminal_orders(db: DatabaseSync, session_ref: string, grants: string, cutoff: number) {
  const terminals = new Map<string, TerminalOrder>();
  // orders only stores the latest snapshot. Read the immutable observation and
  // bind it to the exact place attempt rather than using the current order state.
  const rows = db.prepare(`SELECT r.id record_ref,r.source,r.content_json,r.observed_at,
    max(r.observed_at,r.created_at) known_at_ms,t.id attempt_ref,t.item_id,t.account_id,t.client_order_id,
    t.sent_at,t.request_json,o.id order_ref
    FROM context_records r JOIN order_attempts t ON t.id=r.scope_json->>'attempt_ref'
      AND t.session_id=r.session_id AND t.account_id=r.account_id AND t.operation_key='place'
      AND t.binding_id=r.scope_json->>'binding_ref' AND t.client_order_id=r.scope_json->>'client_order_id'
    JOIN account_bindings b ON b.id=t.binding_id AND b.binding_generation=r.scope_json->>'binding_generation'
    JOIN orders o ON o.attempt_id=t.id AND o.account_id=t.account_id AND o.origin_session_id=t.session_id
      AND o.exchange_namespace='simulator' AND o.attribution_source='submission' AND o.parent_order_id IS NULL
      AND o.exchange_order_id=CAST(r.content_json->>'$.order.order_id' AS TEXT)
    JOIN json_each(?2) permitted ON permitted.key=t.account_id AND permitted.value IS NULL
    WHERE r.session_id=?1 AND r.kind='observation' AND r.source IN ('simulator:history','simulator:order_event')
      AND r.content_json->>'$.order.status' IN ('filled','cancelled') AND t.sent_at<=r.observed_at AND known_at_ms<=?3
      AND NOT EXISTS (SELECT 1 FROM context_records n WHERE n.supersedes_id=r.id AND n.created_at<=?3)
    ORDER BY known_at_ms,r.observed_at,r.id`).all(session_ref, grants, cutoff);
  for (const row of rows) {
    const item_ref = String(row.item_id);
    if (terminals.has(item_ref)) continue;
    const schema = row.source === "simulator:history" ? found_history : published_order_snapshot;
    const snapshot = schema.safeParse(JSON.parse(String(row.content_json))).data;
    const request = submission.safeParse(JSON.parse(String(row.request_json))).data;
    if (!snapshot || !request) continue;
    const { order, observed_at_ms } = snapshot;
    const submitted = new Finance(order.quantity);
    const filled = new Finance(order.cumulative_filled);
    if (order.account_id !== `sim-${row.account_id}` || order.account_id !== request.account_id
      || order.client_order_id !== row.client_order_id || order.client_order_id !== request.client_order_id
      || observed_at_ms !== row.observed_at || order.accepted_at_ms < Number(row.sent_at) || order.accepted_at_ms > observed_at_ms
      || !submitted.eq(request.quantity) || !new Finance(order.remaining_quantity).isZero()) continue;
    if (order.status !== "filled" && order.status !== "cancelled") continue;
    if (order.status === "filled" ? !filled.eq(submitted) : !filled.lt(submitted)) continue;
    terminals.set(item_ref, { status: order.status, refs: { record_ref: String(row.record_ref), order_ref: String(row.order_ref),
      attempt_ref: String(row.attempt_ref) }, observed_at_ms, known_at_ms: Number(row.known_at_ms),
      submitted_base_quantity: submitted.toFixed(), reported_filled_base_quantity: filled.toFixed() });
  }
  return terminals;
}

const native_terminal = z.object({ fact: z.object({ account_id: z.uuid(), exchange_namespace: z.literal("perp"),
  exchange_order_id: z.string(), status: z.literal("filled"), market: z.string(), side: z.enum(["buy", "sell"]),
  client_order_id: z.string().nullable(), quantity: positive_decimal, filled_quantity: positive_decimal,
  remaining_quantity: z.literal("0"), created_at_ms: z.int(), exchange_updated_at: z.int() }) });

function list_hyperliquid_terminal_orders(db: DatabaseSync, session_ref: string, grants: string, cutoff: number) {
  const terminals = new Map<string, TerminalOrder>();
  // A live cancellation need not report final cumulative fills. Only a full-fill observation proves a terminal total here.
  const rows = db.prepare(`SELECT r.id record_ref,r.content_json,r.observed_at,max(r.observed_at,r.created_at) known_at_ms,
    t.id attempt_ref,t.item_id,t.account_id,t.client_order_id,t.sent_at,t.request_json,g.value grant_revision,
    o.id order_ref,o.exchange_order_id,a.network
    FROM context_records r JOIN order_attempts t ON t.id=r.scope_json->>'attempt_ref'
      AND t.session_id=r.session_id AND t.account_id=r.account_id AND t.operation_key='place'
      AND t.binding_id=r.scope_json->>'binding_ref'
    JOIN accounts a ON a.id=t.account_id AND a.exchange='hyperliquid' AND a.network IN ('MAINNET','TESTNET')
    JOIN orders o ON o.attempt_id=t.id AND o.account_id=t.account_id AND o.origin_session_id=t.session_id
      AND o.exchange_namespace='perp' AND o.attribution_source='submission' AND o.parent_order_id IS NULL
      AND o.native_relationship_json->>'role'='parent' AND o.native_relationship_json->>'cloid'=t.client_order_id
      AND o.exchange_order_id=r.content_json->>'$.fact.exchange_order_id'
    JOIN json_each(?2) g ON g.key=t.account_id AND g.value IS NOT NULL
    WHERE r.session_id=?1 AND r.kind='observation' AND r.source IN (
      'hyperliquid:'||lower(a.network)||':rest_order_status','hyperliquid:'||lower(a.network)||':ws_order_updates')
      AND r.content_json->>'$.fact.status'='filled' AND t.sent_at<=r.observed_at AND known_at_ms<=?3
      AND NOT EXISTS (SELECT 1 FROM context_records n WHERE n.supersedes_id=r.id AND n.created_at<=?3)
    ORDER BY known_at_ms,r.observed_at,r.id`).all(session_ref, grants, cutoff);
  for (const row of rows) {
    const item_ref = String(row.item_id);
    if (terminals.has(item_ref)) continue;
    const fact = native_terminal.safeParse(JSON.parse(String(row.content_json))).data?.fact;
    const request = testnet_request.safeParse(JSON.parse(String(row.request_json))).data;
    if (!fact || request?.operation_key !== "place") continue;
    const [parent] = request.orders;
    if (request.scope.account_id !== row.account_id || request.scope.network.toUpperCase() !== row.network
      || request.read_revision !== row.grant_revision || fact.account_id !== row.account_id
      || fact.market !== request.market || fact.side !== parent?.side || parent.cloid !== row.client_order_id
      || (fact.client_order_id !== null && fact.client_order_id !== parent.cloid)
      || fact.created_at_ms < Number(row.sent_at) || fact.exchange_updated_at < fact.created_at_ms
      || fact.exchange_updated_at > Number(row.observed_at) || !new Finance(parent.quantity).eq(fact.quantity)
      || !new Finance(fact.quantity).eq(fact.filled_quantity)) continue;
    terminals.set(item_ref, { status: "filled", refs: { record_ref: String(row.record_ref), order_ref: String(row.order_ref),
      attempt_ref: String(row.attempt_ref) }, observed_at_ms: Number(row.observed_at), known_at_ms: Number(row.known_at_ms),
      submitted_base_quantity: new Finance(parent.quantity).toFixed(), reported_filled_base_quantity: new Finance(fact.filled_quantity).toFixed() });
  }
  return terminals;
}

export function list_order_reviews(db: DatabaseSync, session_ref: string, grants: string, cutoff: number, timeline: Entry[], episode_ref?: string) {
  const terminal_orders = new Map([...list_simulator_terminal_orders(db, session_ref, grants, cutoff),
    ...list_hyperliquid_terminal_orders(db, session_ref, grants, cutoff)]);
  const entries = !episode_ref ? timeline : timeline.filter(entry => {
    if (entry.kind !== "fill" || entry.episode_ref === episode_ref) return true;
    if (entry.refs.item_ref) terminal_orders.delete(entry.refs.item_ref);
    return false;
  });
  const cancellations = new Map<string, Omit<Cancellation, "fills_match_report">>();
  for (const [item_ref, { status, ...report }] of terminal_orders) {
    if (status !== "cancelled") continue;
    cancellations.set(item_ref, { ...report,
      cancelled_base_quantity: new Finance(report.submitted_base_quantity).minus(report.reported_filled_base_quantity).toFixed() });
  }
  return { reviews: build_order_reviews(session_ref, cutoff, entries, cancellations), terminal_orders };
}

export function list_multi_order_views(timeline: Entry[]) {
  const groups = Map.groupBy(timeline.filter(e => e.kind === "proposal" && e.item_kind === "order" && e.plan && e.refs.view_ref),
    e => e.refs.view_ref!);
  return new Set([...groups].filter(([, members]) => members.length > 1).map(([view]) => view));
}

export function build_order_reviews(session_ref: string, cutoff: number, entries: Entry[],
  cancellations: ReadonlyMap<string, Omit<Cancellation, "fills_match_report">>): OrderReview[] {
  const timeline = entries.filter(e => e.at_ms <= e.known_at_ms && e.known_at_ms <= cutoff);
  const multi_order_views = list_multi_order_views(timeline);
  const proposals = new Map<string, Entry>();
  const fills = Map.groupBy(timeline.filter(e => e.kind === "fill" && e.refs.decision_ref && e.refs.item_ref),
    e => `${e.refs.decision_ref}:${e.refs.item_ref}`);
  for (const e of timeline) if (e.kind === "proposal" && e.item_kind === "order") {
    proposals.set(`${e.refs.view_ref}:${e.refs.item_ref}`, e);
  }
  const rows: OrderReview[] = [];
  for (const decision of timeline) {
    if (decision.kind !== "decision" || decision.item_kind !== "order" || decision.action !== "approve" || decision.outcome !== "accepted") continue;
    const { view_ref, item_ref, decision_ref } = decision.refs;
    if (!view_ref || !item_ref || !decision_ref) continue;
    const proposal = proposals.get(`${view_ref}:${item_ref}`);
    if (!proposal || proposal.known_at_ms > decision.at_ms || typeof proposal.view_revision !== "number") continue;
    const plan = review_order_plan.safeParse(proposal.plan).data;
    if (!plan || (plan.position_effect !== "reduce" && !plan.decision_plan && !multi_order_views.has(view_ref))) continue;
    const position_basis = order_position_basis.safeParse(proposal.position_basis).data ?? null;
    const target_base_quantity = get_target_quantity(plan, position_basis);
    let cumulative = new ReviewAmount(0);
    let complete = true;
    const seen = new Map<string, Entry>();
    const executions = (fills.get(`${decision_ref}:${item_ref}`) ?? []).flatMap(e => {
      if (e.refs.view_ref !== view_ref || !e.refs.order_ref || !e.refs.attempt_ref
        || e.attribution_source !== "submission" || e.submitted_parent !== true || e.at_ms < decision.at_ms
        || e.market !== plan.market || e.side !== plan.side) return [];
      const quantity = positive_decimal.safeParse(e.quantity).data;
      if (!quantity || !e.refs.fill_ref) {
        complete = false;
        return [];
      }
      const prior = seen.get(e.refs.fill_ref);
      if (prior) {
        if (prior.quantity !== quantity || prior.price !== e.price) complete = false;
        return [];
      }
      seen.set(e.refs.fill_ref, e);
      const price = positive_decimal.safeParse(e.price).data ?? "";
      cumulative = cumulative.plus(quantity);
      return [{ ...get_evidence(e), episode_ref: e.episode_ref, mode: get_review_mode(e), price, quantity,
        ...(typeof e.source === "string" && { source: e.source }),
        limit_price: get_text(e.limit_price), adverse_limit_delta: get_text(e.adverse_limit_delta),
        visible_base_quantity: cumulative.toFixed(),
        quantity_delta: target_base_quantity === null ? null : cumulative.minus(target_base_quantity).toFixed() }];
    });
    const episode_refs = new Set(executions.map(fill => fill.episode_ref));
    const episode_ref = episode_refs.size === 1 ? executions[0]!.episode_ref : null;
    const total = complete && executions.length ? cumulative : null;
    const mode = executions.length && executions.every(e => e.mode === executions[0]!.mode)
      ? executions[0]!.mode : get_review_mode(proposal);
    const report = cancellations.get(item_ref);
    const cancellation = report && report.observed_at_ms >= decision.at_ms
      && report.observed_at_ms <= report.known_at_ms && report.known_at_ms <= cutoff ? { ...report,
      fills_match_report: complete && cumulative.eq(report.reported_filled_base_quantity) && executions.every(fill =>
        fill.refs.order_ref === report.refs.order_ref && fill.refs.attempt_ref === report.refs.attempt_ref
        && fill.at_ms <= report.observed_at_ms) } : null;
    const known_at_approval = get_approval_evidence(timeline, proposal, decision, plan.system_version_ref);
    const unknown = ["final_position", "slippage"];
    if (!cancellation?.fills_match_report) unknown.push("execution_coverage");
    if (!position_basis) unknown.push("position_basis");
    if (target_base_quantity === null) unknown.push("target_base_quantity");
    if (!executions.length) unknown.push("execution");
    if (!episode_ref) unknown.push("episode_attribution");
    if (!known_at_approval.some(e => e.kind === "discussion")) unknown.push("original_input");
    if (!known_at_approval.some(e => e.kind === "system_version")) unknown.push("system_version");
    if (plan.decision_plan?.invalidation) unknown.push("invalidation_outcome");
    if (plan.decision_plan?.protection_line || plan.protections.length) unknown.push("actual_protection");
    rows.push({ session_ref, episode_ref, review_url: `/v1/sessions/${session_ref}/review${episode_ref ? `?episode_ref=${episode_ref}` : ""}`,
      refs: { ...proposal.refs, ...decision.refs, ...(proposal.refs.event_ref && { proposed_event_ref: proposal.refs.event_ref }) },
      view_revision: proposal.view_revision, approved_at_ms: decision.at_ms,
      approval_expires_at_ms: typeof proposal.approval_expires_at_ms === "number" ? proposal.approval_expires_at_ms : null,
      plan, known_at_approval, position_basis, mode, target_base_quantity, visible_base_quantity: total?.toFixed() ?? null,
      quantity_delta: total && target_base_quantity !== null ? total.minus(target_base_quantity).toFixed() : null,
      visible_signed_base_change: total ? (plan.side === "buy" ? total : total.negated()).toFixed() : null,
      execution_comparison: get_execution_comparison(plan, target_base_quantity, executions, cancellation, total),
      protection_comparison: get_protection_comparison(plan), executions, cancellation, unknown });
  }
  return rows;
}

import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { z } from "zod";
import { submission, submission_rejection } from "../adapters/exchanges/simulator/protocol.js";
import { Finance } from "../adapters/exchanges/wire.js";
import { order_item_review, order_position_basis, type OrderItemReview, type OrderReview } from "../contracts/entry-review.js";
import { review_order_plan } from "../contracts/order-proposals.js";
import type { DecisionReviewEntry as Entry } from "./decision-review.js";
import { get_missing_read_access } from "../trading/account-read.js";
import { testnet_request } from "../trading/hl-testnet-records.js";
import { get_evidence, get_review_mode, get_target_quantity, list_multi_order_views, type TerminalOrder } from "./order-review.js";

type Submission = OrderItemReview["submission"];
type Plan = OrderItemReview["plan"];
const action = order_item_review.shape.decisions.element.shape.action;

function list_item_execution_records(db: DatabaseSync, session_ref: string, grants: string, cutoff: number) {
  // Attempt status and order snapshots can advance after the selected cutoff.
  // Join only dated transitions. A saved request alone is a prepared quantity.
  return new Map(db.prepare(`SELECT i.id item_ref,j.id job_ref,j.status job_status,j.finished_at job_finished_at,
    i.account_id plan_account,i.intent_json->>'binding_ref' plan_binding,ac.read_authorization_json,
    pg.key IS NOT NULL account_readable,
    v.id replacement_view_ref,a.id attempt_ref,a.sent_at,a.status attempt_status,a.account_id,a.client_order_id,
    a.request_json,pg.value grant_revision,c.id calculation_ref,r.id receipt_ref,r.source receipt_source,r.content_json receipt_json
    FROM proposal_items i JOIN conversation_scopes s ON s.session_id=i.session_id
    JOIN accounts ac ON ac.id=i.account_id LEFT JOIN json_each(?2) pg ON pg.key=i.account_id
    LEFT JOIN proposal_views v ON v.id=i.superseded_by_view_id AND v.sealed_at<=?3
    LEFT JOIN jobs j ON j.dedupe_key='submit_order:'||i.id AND j.item_id=i.id AND j.scope_id=s.id
      AND j.kind='submit_order' AND j.created_at<=?3
    LEFT JOIN order_attempts a ON a.item_id=i.id AND a.session_id=i.session_id AND a.account_id=i.account_id
      AND a.binding_id=i.intent_json->>'binding_ref' AND a.operation_key='place' AND a.sent_at<=?3 AND pg.key IS NOT NULL
    LEFT JOIN json_each(?2) permitted ON permitted.key=a.account_id
    LEFT JOIN context_records c ON c.id=a.calculation_record_id AND c.session_id=i.session_id AND c.account_id=a.account_id
      AND c.kind='calculation' AND c.source='core' AND c.scope_json->>'attempt_ref'=a.id AND c.created_at<=a.sent_at
      AND permitted.key IS NOT NULL AND permitted.value IS NULL
    LEFT JOIN context_records r ON r.id=a.receipt_record_id AND a.finished_at<=?3
      AND r.session_id=a.session_id AND r.account_id=a.account_id AND r.scope_json->>'attempt_ref'=a.id
      AND r.scope_json->>'binding_ref'=a.binding_id AND r.scope_json->>'client_order_id'=a.client_order_id
      AND max(r.created_at,coalesce(r.observed_at,0))<=?3 AND permitted.key IS NOT NULL AND permitted.value IS NULL
    WHERE i.session_id=?1 AND i.kind='order' AND i.created_at<=?3`).all(session_ref, grants, cutoff)
    .map(row => [String(row.item_ref), row] as const));
}

type ExecutionRecord = Record<string, SQLOutputValue>;

function get_item_submission(record: ExecutionRecord | undefined, cutoff: number, plan: Plan, approval: Entry | undefined,
  executions: OrderReview["executions"]): Submission {
  const refs: Submission["refs"] = {};
  if (typeof record?.job_ref === "string") refs.job_ref = record.job_ref;
  if (!approval || typeof record?.sent_at !== "number" || record.sent_at < approval.at_ms || typeof record.attempt_ref !== "string") {
    const stopped = typeof record?.job_finished_at === "number" && record.job_finished_at <= cutoff
      && (record.job_status === "cancelled" || record.job_status === "dead_letter");
    return { state: stopped ? "stopped_before_send" : "not_sent", refs, sent_at_ms: null, submitted_base_quantity: null };
  }
  refs.attempt_ref = record.attempt_ref;
  const content: unknown = JSON.parse(String(record.request_json));
  if (typeof record.grant_revision === "number") {
    const native = testnet_request.safeParse(content).data;
    const parent = native?.operation_key === "place" ? native.orders[0] : undefined;
    const verified = native?.scope.account_id === record.account_id && native?.read_revision === record.grant_revision
      && native.market === plan.market && parent?.cloid === record.client_order_id && parent?.side === plan.side
      && parent.reduce_only === (plan.position_effect === "reduce");
    return { state: verified && executions.length ? "accepted" : "send_started", refs, sent_at_ms: record.sent_at,
      submitted_base_quantity: verified ? parent.quantity : null };
  }
  const request = submission.safeParse(content).data;
  const verified = request?.account_id === `sim-${record.account_id}` && request.client_order_id === record.client_order_id
    && request.trade?.market === plan.market && request.trade.side === plan.side && request.trade.position_effect === plan.position_effect;
  if (verified && typeof record.calculation_ref === "string") refs.calculation_ref = record.calculation_ref;
  let state: Submission["state"] = "send_started";
  if (verified && typeof record.receipt_ref === "string") {
    if (record.attempt_status === "succeeded") state = "accepted";
    if (record.attempt_status === "failed" && record.receipt_source === "simulator:submission"
      && typeof record.receipt_json === "string" && submission_rejection.safeParse(JSON.parse(record.receipt_json)).success) state = "rejected";
    if (state !== "send_started") refs.receipt_ref = record.receipt_ref;
  }
  return { state, refs, sent_at_ms: record.sent_at, submitted_base_quantity: verified ? request.quantity : null };
}

function get_terminal_order(report: TerminalOrder | undefined, sent: Submission, approved: OrderReview | undefined): OrderItemReview["terminal_order"] {
  if (!report || !approved || report.refs.attempt_ref !== sent.refs.attempt_ref || sent.sent_at_ms === null
    || report.observed_at_ms < sent.sent_at_ms || report.submitted_base_quantity !== sent.submitted_base_quantity) return null;
  const { status, refs, observed_at_ms, known_at_ms, reported_filled_base_quantity } = report;
  const { executions, visible_base_quantity } = approved;
  const fills_match_report = (visible_base_quantity === reported_filled_base_quantity
    || (!executions.length && reported_filled_base_quantity === "0")) && executions.every(fill =>
    fill.refs.order_ref === refs.order_ref && fill.refs.attempt_ref === refs.attempt_ref && fill.at_ms <= observed_at_ms);
  return { status, refs, observed_at_ms, known_at_ms, reported_filled_base_quantity, fills_match_report };
}

export function list_order_item_reviews(db: DatabaseSync, session_ref: string, grants: string, cutoff: number, timeline: Entry[],
  approved_reviews: OrderReview[], terminals: ReadonlyMap<string, TerminalOrder>, episode_ref?: string): OrderItemReview[] {
  const records = list_item_execution_records(db, session_ref, grants, cutoff);
  const approved = new Map(approved_reviews.map(review => [review.refs.item_ref, review]));
  const multi_order_views = list_multi_order_views(timeline);
  const proposals = Map.groupBy(timeline.filter(e => e.kind === "proposal" && e.item_kind === "order" && e.refs.item_ref), e => e.refs.item_ref!);
  const decisions = Map.groupBy(timeline.filter(e => e.kind === "decision" && e.outcome === "accepted" && e.refs.item_ref), e => e.refs.item_ref!);
  const executions = Map.groupBy(timeline.filter(e => e.kind === "fill" && e.refs.item_ref), e => e.refs.item_ref!);
  const view_episodes = Map.groupBy(timeline.filter(e => e.kind === "proposal" && e.episode_ref && e.refs.view_ref), e => e.refs.view_ref!);
  const items: OrderItemReview[] = [];
  for (const [item_ref, views] of proposals) {
    const choices = decisions.get(item_ref) ?? [];
    const latest = choices.at(-1);
    const approval = choices.find(e => e.action === "approve");
    const chosen_view = (approval ?? latest)?.refs.view_ref;
    const proposal = chosen_view ? views.find(e => e.refs.view_ref === chosen_view) : views.at(-1);
    const plan = review_order_plan.safeParse(proposal?.plan).data;
    if (!plan || !proposal || typeof proposal.view_revision !== "number"
      || (plan.position_effect !== "reduce" && !plan.decision_plan && !multi_order_views.has(proposal.refs.view_ref!))) continue;
    const record = records.get(item_ref);
    const comparison = approved.get(item_ref);
    const item_episode = comparison?.episode_ref ?? proposal.episode_ref;
    if (episode_ref && item_episode !== episode_ref) {
      // Group membership can surface an unfilled sibling from the same binding.
      const siblings = (view_episodes.get(proposal.refs.view_ref!) ?? []).filter(sibling => {
        const scope = records.get(sibling.refs.item_ref!);
        return record && scope?.plan_account === record.plan_account && scope?.plan_binding === record.plan_binding;
      });
      if (item_episode || executions.has(item_ref) || !siblings.length || siblings.some(sibling => sibling.episode_ref !== episode_ref)) continue;
    }
    const account_access = record?.account_readable === 1 ? "authorized" : get_missing_read_access(String(record?.read_authorization_json));
    const replacement_view_ref = typeof record?.replacement_view_ref === "string" ? record.replacement_view_ref : null;
    const decision_state = replacement_view_ref ? "superseded" : latest?.action === "approve" ? "approved"
      : approval ? "withdrawn" : latest?.action === "reject" ? "rejected" : latest?.action === "defer" ? "deferred" : "proposed";
    const sent: Submission = account_access !== "authorized" && approval
      ? { state: "unavailable", refs: {}, sent_at_ms: null, submitted_base_quantity: null }
      : get_item_submission(record, cutoff, plan, approval, comparison?.executions ?? []);
    const terminal_order = get_terminal_order(terminals.get(item_ref), sent, comparison);
    const position_basis = order_position_basis.safeParse(proposal.position_basis).data ?? null;
    const target_base_quantity = get_target_quantity(plan, position_basis);
    const actual_base_quantity = terminal_order?.fills_match_report ? terminal_order.reported_filled_base_quantity : null;
    const visible_base_quantity = comparison?.visible_base_quantity ?? null;
    items.push({ refs: { ...proposal.refs, ...(approval && { approval_decision_ref: approval.refs.decision_ref! }),
      ...(replacement_view_ref && { replacement_view_ref }) }, view_revision: proposal.view_revision, episode_ref: item_episode,
      mode: comparison?.mode ?? get_review_mode(proposal), plan, position_basis, decision_state, account_access,
      decisions: choices.flatMap(choice => {
        const parsed = action.safeParse(choice.action);
        return parsed.success ? [{ ...get_evidence(choice), action: parsed.data }] : [];
      }), submission: sent, target_base_quantity, visible_base_quantity, quantity_delta: comparison?.quantity_delta ?? null,
      execution_state: sent.state === "unavailable" ? "unavailable" : actual_base_quantity !== null ? "confirmed"
        : visible_base_quantity !== null ? "observed" : sent.sent_at_ms === null ? "not_sent" : "unknown",
      actual_base_quantity, actual_quantity_delta: actual_base_quantity !== null && target_base_quantity !== null
        ? new Finance(actual_base_quantity).minus(target_base_quantity).toFixed() : null,
      executions: comparison?.executions ?? [], terminal_order });
  }
  return items;
}
